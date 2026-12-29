import { createDiscordClient } from "./discord-api.ts";
import { buildCustomId, sanitizeLabel, validateAvatarHash } from "./discord-security.ts";
import { buildIgnRequiredPayload, buildLauncherPayload } from "./format.ts";
import type { RoomCommand, RoomCommandResponse } from "./room-do.ts";
import {
  DISCORD_EPHEMERAL,
  type DiscordInteraction,
  type DiscordOption,
  type Env,
  type PresetSpot,
  type RoomState,
  type UserProfile,
  type UserRef,
  type World
} from "./types.ts";
import {
  buildDiscordWebRoomCode,
  buildSignedWebRoomUrl,
  lookupDirectoryEntry,
  upsertDirectoryEntry,
  WEB_TOKEN_TTL_MS
} from "./web-api.ts";

export function ephemeralReply(content: string, components?: unknown[]): Response {
  return Response.json({
    type: 4, // CHANNEL_MESSAGE_WITH_SOURCE
    data: {
      content,
      ...(components ? { components } : {}),
      flags: DISCORD_EPHEMERAL,
      allowed_mentions: { parse: [] }
    }
  });
}

export function managerEntryReply(roomId: string, expired = false): Response {
  return ephemeralReply(expired
    ? "Manager access ended. Ask the Party Leader for the current code."
    : "Link an IGN or enter the private code from your Party Leader.", [
    { type: 1, components: [{ type: 2, style: 2, label: "Enter Manager Code", custom_id: buildCustomId(roomId, "manager_enter") }] }
  ]);
}

export function ignRequiredReply(autoJoinRoomId?: string): Response {
  return Response.json({
    type: 4,
    data: buildIgnRequiredPayload(autoJoinRoomId)
  });
}

export function deferredEphemeralReply(): Response {
  return Response.json({
    type: 5, // DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE
    data: {
      flags: DISCORD_EPHEMERAL
    }
  });
}

export function extractActor(interaction: DiscordInteraction): UserRef | null {
  const user = interaction.member?.user ?? interaction.user;
  if (!user) return null;
  const rawName = interaction.member?.nick || user.global_name || user.username;
  return {
    id: user.id,
    name: sanitizeLabel(rawName, 32) || "Player",
    avatar: validateAvatarHash(user.avatar)
  };
}

export function getSubcommand(options?: DiscordOption[]): {
  name: string;
  options: DiscordOption[];
} | null {
  const first = options?.[0];
  if (!first || first.type !== 1) return null;
  return { name: first.name, options: first.options ?? [] };
}

export function getOptionValue(options: DiscordOption[], name: string): string | number | undefined {
  const found = options.find((o) => o.name === name);
  if (!found || typeof found.value === "boolean") return undefined;
  return found.value;
}

export function extractModalField(interaction: DiscordInteraction, customId: string): string {
  for (const row of interaction.data?.components ?? []) {
    if (row.component?.custom_id === customId && typeof row.component.value === "string") {
      return row.component.value;
    }
    for (const child of row.components ?? []) {
      if (child.custom_id === customId && typeof child.value === "string") {
        return child.value;
      }
    }
  }
  return "";
}

export function parseWorldInput(raw: string): World | null {
  const normalized = raw.trim().toLowerCase();
  if (!normalized || normalized === "windia" || normalized === "w") return "Windia";
  if (normalized === "zenith" || normalized === "z") return "Zenith";
  return null;
}

export function getRoomStub(env: Env, guildId: string, channelId: string): DurableObjectStub {
  const id = env.MAP_ROOMS.idFromName(`${guildId}:${channelId}`);
  return env.MAP_ROOMS.get(id);
}

export function getRoomStubForId(
  env: Env,
  guildId: string,
  channelId: string,
  roomId?: string | null
): DurableObjectStub {
  if (roomId && /^w_[a-z0-9_-]{4,24}$/i.test(roomId)) {
    const code = roomId.slice(2);
    return env.MAP_ROOMS.get(env.MAP_ROOMS.idFromName(`web:${code}`));
  }
  return getRoomStub(env, guildId, channelId);
}

export function getProfileStub(env: Env, guildId: string): DurableObjectStub {
  const id = env.MAP_ROOMS.idFromName(`${guildId}:profiles`);
  return env.MAP_ROOMS.get(id);
}

export async function fetchUserProfile(
  env: Env,
  guildId: string,
  userId: string
): Promise<UserProfile | null> {
  try {
    const stub = getProfileStub(env, guildId);
    const res = await stub.fetch(
      `https://room.internal/profile?userId=${encodeURIComponent(userId)}`
    );
    if (!res.ok) return null;
    const data = (await res.json()) as { profile?: UserProfile | null };
    return data.profile ?? null;
  } catch {
    return null;
  }
}

export async function saveUserProfile(env: Env, guildId: string, profile: UserProfile): Promise<void> {
  const stub = getProfileStub(env, guildId);
  const res = await stub.fetch("https://room.internal/profile", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(profile)
  });
  if (!res.ok) throw new Error(`Profile save failed: ${res.status}`);
}

export async function deleteUserProfile(env: Env, guildId: string, userId: string): Promise<void> {
  const stub = getProfileStub(env, guildId);
  const res = await stub.fetch(
    `https://room.internal/profile?userId=${encodeURIComponent(userId)}`,
    { method: "DELETE" }
  );
  if (!res.ok) throw new Error(`Profile delete failed: ${res.status}`);
}

export async function fetchLauncherMessageId(
  env: Env,
  guildId: string,
  channelId: string
): Promise<string | null> {
  try {
    const stub = getProfileStub(env, guildId);
    const res = await stub.fetch(
      `https://room.internal/launcher?channelId=${encodeURIComponent(channelId)}`
    );
    if (!res.ok) return null;
    const data = (await res.json()) as { messageId?: string | null };
    return data.messageId ?? null;
  } catch {
    return null;
  }
}

export async function saveLauncherMessageId(
  env: Env,
  guildId: string,
  channelId: string,
  messageId: string
): Promise<void> {
  try {
    const stub = getProfileStub(env, guildId);
    await stub.fetch("https://room.internal/launcher", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ channelId, messageId })
    });
  } catch {
    // Best-effort sticky launcher tracking
  }
}

export async function fetchMapTemplate(
  env: Env,
  guildId: string,
  mapSlug: string
): Promise<PresetSpot[] | null> {
  if (!mapSlug || mapSlug === "custom") return null;
  try {
    const stub = getProfileStub(env, guildId);
    const res = await stub.fetch(
      `https://room.internal/template?mapSlug=${encodeURIComponent(mapSlug)}`
    );
    if (!res.ok) return null;
    const data = (await res.json()) as { spots?: PresetSpot[] | null };
    return Array.isArray(data.spots) && data.spots.length > 0 ? data.spots : null;
  } catch {
    return null;
  }
}

export async function saveMapTemplate(
  env: Env,
  guildId: string,
  mapSlug: string,
  spots: PresetSpot[]
): Promise<boolean> {
  if (!mapSlug || mapSlug === "custom") return false;
  try {
    const stub = getProfileStub(env, guildId);
    const res = await stub.fetch("https://room.internal/template", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mapSlug, spots })
    });
    return res.ok;
  } catch {
    return false;
  }
}

export async function repostStickyLauncher(
  env: Env,
  guildId: string,
  channelId: string,
  discord: ReturnType<typeof createDiscordClient>
): Promise<string> {
  const prevId = await fetchLauncherMessageId(env, guildId, channelId);
  const posted = await discord.createChannelMessage(channelId, buildLauncherPayload());
  await saveLauncherMessageId(env, guildId, channelId, posted.id);
  if (prevId && prevId !== posted.id) {
    await discord.deleteChannelMessage(channelId, prevId);
  }
  return posted.id;
}

export async function fetchRoomState(stub: DurableObjectStub): Promise<RoomState | null> {
  const res = await stub.fetch("https://room.internal/state");
  if (!res.ok) throw new Error(`Room state fetch failed: ${res.status}`);
  const data = (await res.json()) as { state: RoomState | null };
  return data.state;
}

export async function sendRoomCommand(
  stub: DurableObjectStub,
  cmd: RoomCommand
): Promise<RoomCommandResponse> {
  const res = await stub.fetch("https://room.internal/command", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(cmd)
  });
  if (!res.ok) throw new Error(`Room command failed: ${res.status}`);
  return (await res.json()) as RoomCommandResponse;
}

export async function attachWebRoomToDiscord(
  env: Env,
  code: string,
  guildId: string,
  channelId: string,
  interactionId: string,
  canAttachFiles: boolean
): Promise<string> {
  const dirEntry = await lookupDirectoryEntry(env, code);
  if (dirEntry && dirEntry.source === "discord") {
    return "This room is already live in Discord.";
  }
  const doName = dirEntry?.doName ?? `web:${code}`;
  if (!doName.startsWith("web:")) {
    return "This room is already live in Discord.";
  }
  const webStub = env.MAP_ROOMS.get(env.MAP_ROOMS.idFromName(doName));
  const res = await sendRoomCommand(webStub, {
    type: "attach_discord",
    interactionId,
    guildId,
    channelId,
    canAttachFiles
  });
  if (res.ok && res.state) {
    await upsertDirectoryEntry(env, res.state, code, doName, false).catch(() => {});
  }
  return res.reply;
}

export async function buildSignedDiscordWebLink(
  env: Env,
  state: RoomState,
  actor: UserRef,
  isMod: boolean,
  verifyPassToken?: string
): Promise<string> {
  const isWeb = state.source === "web" && Boolean(state.webCode);
  const code = state.webCode || buildDiscordWebRoomCode(state.guildId, state.channelId);
  const doName = isWeb ? `web:${state.webCode}` : `${state.guildId}:${state.channelId}`;
  await upsertDirectoryEntry(env, state, code, doName, false);
  return buildSignedWebRoomUrl(
    {
      code,
      doName,
      r: state.roomId,
      u: actor.id,
      name: actor.ign || actor.name,
      ign: actor.ign ?? null,
      photo: actor.maplePhotoUrl ?? null,
      v: actor.verified && actor.verifiedWorld === state.world ? 1 : 0,
      m: isMod ? 1 : 0,
      exp: Date.now() + WEB_TOKEN_TTL_MS
    },
    env.DISCORD_BOT_TOKEN,
    verifyPassToken
  );
}

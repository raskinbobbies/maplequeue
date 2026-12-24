import type {
  DiscordInteraction,
  DiscordOption,
  Env,
  PresetSpot,
  RoomState,
  UserProfile,
  UserRef,
  World
} from "./types.ts";
import { DISCORD_EPHEMERAL } from "./types.ts";
import { autocompletePresets, parseCustomPlatforms, resolvePreset } from "./presets.ts";
import {
  hasBotAttachPermission,
  hasBotCreateThreadPermission,
  hasBotPostPermission,
  hasModPermission,
  isThreadChannel,
  parseCustomId,
  sanitizeLabel,
  validateAvatarHash,
  verifyDiscordSignature
} from "./discord-security.ts";
import {
  buildEditChannelModal,
  buildEditSpotsModal,
  buildLauncherOpenModal,
  buildLauncherPayload,
  buildLinkIgnModal,
  buildManageAssignTargetPayload,
  buildManagePanelPayload,
  formatMapleChat
} from "./format.ts";
import { canManageRoom } from "./state.ts";
import { createDiscordClient, DiscordApiError } from "./discord-api.ts";
import { lookupClassicRankCharacter } from "./classicrank.ts";
import type { RoomCommand, RoomCommandResponse } from "./room-do.ts";

export { MapRoomDO } from "./room-do.ts";

function ephemeralReply(content: string): Response {
  return Response.json({
    type: 4, // CHANNEL_MESSAGE_WITH_SOURCE
    data: {
      content,
      flags: DISCORD_EPHEMERAL,
      allowed_mentions: { parse: [] }
    }
  });
}

function deferredEphemeralReply(): Response {
  return Response.json({
    type: 5, // DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE
    data: {
      flags: DISCORD_EPHEMERAL
    }
  });
}

function extractActor(interaction: DiscordInteraction): UserRef | null {
  const user = interaction.member?.user ?? interaction.user;
  if (!user) return null;
  const rawName = interaction.member?.nick || user.global_name || user.username;
  return {
    id: user.id,
    name: sanitizeLabel(rawName, 32) || "Player",
    avatar: validateAvatarHash(user.avatar)
  };
}

function getSubcommand(options?: DiscordOption[]): {
  name: string;
  options: DiscordOption[];
} | null {
  const first = options?.[0];
  if (!first || first.type !== 1) return null;
  return { name: first.name, options: first.options ?? [] };
}

function getOptionValue(options: DiscordOption[], name: string): string | number | undefined {
  const found = options.find((o) => o.name === name);
  if (!found || typeof found.value === "boolean") return undefined;
  return found.value;
}

function extractModalField(interaction: DiscordInteraction, customId: string): string {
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

function getRoomStub(env: Env, guildId: string, channelId: string): DurableObjectStub {
  const id = env.MAP_ROOMS.idFromName(`${guildId}:${channelId}`);
  return env.MAP_ROOMS.get(id);
}

function getProfileStub(env: Env, guildId: string): DurableObjectStub {
  const id = env.MAP_ROOMS.idFromName(`${guildId}:profiles`);
  return env.MAP_ROOMS.get(id);
}

async function fetchUserProfile(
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

async function saveUserProfile(env: Env, guildId: string, profile: UserProfile): Promise<void> {
  const stub = getProfileStub(env, guildId);
  const res = await stub.fetch("https://room.internal/profile", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(profile)
  });
  if (!res.ok) throw new Error(`Profile save failed: ${res.status}`);
}

async function deleteUserProfile(env: Env, guildId: string, userId: string): Promise<void> {
  const stub = getProfileStub(env, guildId);
  const res = await stub.fetch(
    `https://room.internal/profile?userId=${encodeURIComponent(userId)}`,
    { method: "DELETE" }
  );
  if (!res.ok) throw new Error(`Profile delete failed: ${res.status}`);
}

async function fetchLauncherMessageId(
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

async function saveLauncherMessageId(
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

async function fetchMapTemplate(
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

async function saveMapTemplate(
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

async function repostStickyLauncher(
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

async function enrichActorWithProfile(
  actor: UserRef,
  env: Env,
  guildId: string
): Promise<UserRef> {
  const profile = await fetchUserProfile(env, guildId, actor.id);
  if (!profile) return actor;
  return {
    ...actor,
    ign: profile.ign,
    maplePhotoUrl: profile.photoUrl
  };
}

async function handleIgnUpdate(
  env: Env,
  guildId: string,
  channelId: string,
  interactionId: string,
  baseActor: UserRef,
  rawIgn: string,
  world: World
): Promise<string> {
  const trimmed = rawIgn.trim();
  const roomStub = getRoomStub(env, guildId, channelId);

  if (!trimmed) {
    await deleteUserProfile(env, guildId, baseActor.id);
    await sendRoomCommand(roomStub, {
      type: "refresh_user",
      interactionId: `${interactionId}:refresh`,
      actor: baseActor
    }).catch(() => {});
    return "Unlinked your MapleStory IGN. Boards will now show your Discord avatar.";
  }

  const lookup = await lookupClassicRankCharacter(trimmed, world);
  if (!lookup.ok) {
    switch (lookup.reason) {
      case "invalid_ign":
        return "IGN must be 2–13 letters or numbers (no spaces or symbols).";
      case "not_found":
        return `Could not find **${sanitizeLabel(trimmed, 16)}** on **${world}** in ClassicRank. Check spelling/world and try again.`;
      case "no_photo":
        return `Found **${sanitizeLabel(trimmed, 16)}** on **${world}**, but ClassicRank doesn't have a character portrait for them yet.`;
      case "rate_limited":
        return "ClassicRank is temporarily rate-limiting lookups. Please try again in a minute.";
      default:
        return "Could not reach ClassicRank right now. Please try again shortly.";
    }
  }

  const c = lookup.character;
  await saveUserProfile(env, guildId, {
    userId: baseActor.id,
    ign: c.ign,
    world: c.world,
    job: c.job,
    level: c.level,
    photoUrl: c.photoUrl,
    updatedAt: Date.now()
  });

  const enriched: UserRef = {
    ...baseActor,
    ign: c.ign,
    maplePhotoUrl: c.photoUrl
  };
  await sendRoomCommand(roomStub, {
    type: "refresh_user",
    interactionId: `${interactionId}:refresh`,
    actor: enriched
  }).catch(() => {});

  const metaParts: string[] = [];
  if (c.level !== null) metaParts.push(`Lv.${c.level}`);
  if (c.job) metaParts.push(c.job);
  const meta = metaParts.length > 0 ? ` (${metaParts.join(" ")})` : "";
  return `Linked **${c.ign}**${meta} · ${c.world}! Your MapleStory character avatar will now show on map boards.`;
}

async function fetchRoomState(stub: DurableObjectStub): Promise<RoomState | null> {
  const res = await stub.fetch("https://room.internal/state");
  if (!res.ok) throw new Error(`Room state fetch failed: ${res.status}`);
  const data = (await res.json()) as { state: RoomState | null };
  return data.state;
}

async function sendRoomCommand(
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

function handleAutocomplete(interaction: DiscordInteraction): Response {
  const sub = getSubcommand(interaction.data?.options);
  const focused = sub?.options.find((o) => o.focused);
  const query = typeof focused?.value === "string" ? focused.value : "";
  return Response.json({
    type: 8, // APPLICATION_COMMAND_AUTOCOMPLETE_RESULT
    data: { choices: autocompletePresets(query) }
  });
}

async function handleSlashCommand(
  interaction: DiscordInteraction,
  env: Env,
  ctx?: ExecutionContext
): Promise<Response> {
  if (!interaction.guild_id || !interaction.channel_id) {
    return ephemeralReply("Use `/map` inside a server channel or thread.");
  }
  const actor = extractActor(interaction);
  if (!actor) return ephemeralReply("Could not resolve your Discord user.");

  const sub = getSubcommand(interaction.data?.options);
  if (!sub) return ephemeralReply("Unknown subcommand.");

  const stub = getRoomStub(env, interaction.guild_id, interaction.channel_id);
  const isMod = hasModPermission(interaction.member?.permissions);

  if (sub.name === "close") {
    const res = await sendRoomCommand(stub, {
      type: "close",
      interactionId: interaction.id,
      actorId: actor.id,
      isMod
    });
    return ephemeralReply(res.reply);
  }

  if (sub.name === "ign") {
    const rawName = String(getOptionValue(sub.options, "name") ?? "").trim();
    const rawWorld = String(getOptionValue(sub.options, "world") ?? "Windia");
    const world = parseWorldInput(rawWorld) ?? "Windia";
    const guildId = interaction.guild_id;
    const channelId = interaction.channel_id;
    const appId = interaction.application_id ?? env.DISCORD_APPLICATION_ID;

    if (ctx && appId && interaction.token) {
      const discord = createDiscordClient(env.DISCORD_BOT_TOKEN);
      ctx.waitUntil(
        (async () => {
          let replyText = "Something went wrong while linking your IGN. Please try again.";
          try {
            replyText = await handleIgnUpdate(
              env,
              guildId,
              channelId,
              interaction.id,
              actor,
              rawName,
              world
            );
          } catch (err) {
            console.error("Deferred /map ign failed:", err);
          }
          try {
            await discord.editInteractionOriginal(appId, interaction.token, replyText);
          } catch (err) {
            console.error("Failed to edit deferred /map ign reply:", err);
          }
        })()
      );
      return deferredEphemeralReply();
    }

    return ephemeralReply(
      await handleIgnUpdate(env, guildId, channelId, interaction.id, actor, rawName, world)
    );
  }

  if (sub.name === "panel") {
    if (!isMod) {
      return ephemeralReply("Only a server Mod (Manage Channels / Manage Messages) can post a Party Launcher.");
    }
    const channelType = interaction.channel?.type;
    if (isThreadChannel(channelType)) {
      return ephemeralReply("Run `/map panel` in a regular queue text channel, not inside a thread.");
    }
    if (!hasBotPostPermission(interaction.app_permissions, channelType)) {
      return ephemeralReply("I need **View Channel** and **Send Messages** permissions in this channel.");
    }
    if (!hasBotCreateThreadPermission(interaction.app_permissions)) {
      return ephemeralReply(
        "I need **View Channel**, **Create Public Threads**, and **Send Messages in Threads** permissions in this channel."
      );
    }

    const discord = createDiscordClient(env.DISCORD_BOT_TOKEN);
    const guildId = interaction.guild_id;
    const channelId = interaction.channel_id;
    const postPanel = async (): Promise<string> => {
      try {
        await repostStickyLauncher(env, guildId, channelId, discord);
        return "Posted the **MapleQueue Party Launcher** at the bottom of this channel. It will stay sticky at the bottom whenever threads are opened.";
      } catch (err) {
        if (err instanceof DiscordApiError && err.status === 403) {
          return "Missing Discord permissions to post the Party Launcher in this channel.";
        }
        console.error("Failed to post launcher panel:", err);
        return "Failed to post the Party Launcher. Please try again.";
      }
    };

    const appId = interaction.application_id ?? env.DISCORD_APPLICATION_ID;
    if (ctx && appId && interaction.token) {
      ctx.waitUntil(
        (async () => {
          const replyText = await postPanel();
          try {
            await discord.editInteractionOriginal(appId, interaction.token, replyText);
          } catch (err) {
            console.error("Failed to edit deferred /map panel reply:", err);
          }
        })()
      );
      return deferredEphemeralReply();
    }

    return ephemeralReply(await postPanel());
  }

  if (sub.name === "open") {
    const channelType = interaction.channel?.type;
    if (!hasBotPostPermission(interaction.app_permissions, channelType)) {
      const sendPerm = isThreadChannel(channelType) ? "Send Messages in Threads" : "Send Messages";
      return ephemeralReply(
        `I need **View Channel** and **${sendPerm}** permissions in this channel.`
      );
    }
    const canAttachFiles = hasBotAttachPermission(interaction.app_permissions);
    const rawMap = String(getOptionValue(sub.options, "map") ?? "").trim();
    const rawCh = Number(getOptionValue(sub.options, "ch"));
    const rawWorld = String(getOptionValue(sub.options, "world") ?? "Windia");
    const rawPlatforms = String(getOptionValue(sub.options, "platforms") ?? "").trim();

    if (!Number.isInteger(rawCh) || rawCh < 1 || rawCh > 99) {
      return ephemeralReply("`ch` must be a whole number between 1 and 99.");
    }
    const world: World = rawWorld === "Zenith" ? "Zenith" : "Windia";
    const preset = resolvePreset(rawMap);
    const customSpots = rawPlatforms ? parseCustomPlatforms(rawPlatforms, preset) : [];
    const spots = customSpots.length > 0 ? customSpots : preset?.spots ?? [];

    if (spots.length === 0) {
      return ephemeralReply(
        "Unknown map preset. Pick a preset from autocomplete or provide `platforms` (e.g. `Top, Mid, Bot`)."
      );
    }

    const mapName = preset ? preset.name : sanitizeLabel(rawMap, 56) || "Custom Map";
    const shortName = preset ? preset.shortName : sanitizeLabel(rawMap, 14) || "Map";
    const guildId = interaction.guild_id;
    const channelId = interaction.channel_id;
    const openBase = {
      type: "open" as const,
      interactionId: interaction.id,
      roomId: interaction.id,
      guildId,
      channelId,
      mapSlug: preset ? preset.slug : "custom",
      mapName,
      shortName,
      ch: rawCh,
      world,
      canAttachFiles
    };

    const resolveEffectiveSpots = async (): Promise<PresetSpot[]> => {
      if (customSpots.length > 0) return customSpots;
      if (preset) {
        const saved = await fetchMapTemplate(env, guildId, preset.slug);
        if (saved) return saved;
      }
      return spots;
    };

    // Defer immediately so Discord REST POST never risks the 3-second interaction deadline
    const appId = interaction.application_id ?? env.DISCORD_APPLICATION_ID;
    if (ctx && appId && interaction.token) {
      const discord = createDiscordClient(env.DISCORD_BOT_TOKEN);
      ctx.waitUntil(
        (async () => {
          let replyText = "Something went wrong while opening the map board. Please try again.";
          try {
            const [creator, effectiveSpots] = await Promise.all([
              enrichActorWithProfile(actor, env, guildId),
              resolveEffectiveSpots()
            ]);
            const res = await sendRoomCommand(stub, { ...openBase, spots: effectiveSpots, creator });
            replyText = res.reply;
          } catch (err) {
            console.error("Deferred /map open failed:", err);
          }
          try {
            await discord.editInteractionOriginal(appId, interaction.token, replyText);
          } catch (err) {
            console.error("Failed to edit deferred /map open reply:", err);
          }
        })()
      );
      return deferredEphemeralReply();
    }

    const [creator, effectiveSpots] = await Promise.all([
      enrichActorWithProfile(actor, env, guildId),
      resolveEffectiveSpots()
    ]);
    const res = await sendRoomCommand(stub, { ...openBase, spots: effectiveSpots, creator });
    return ephemeralReply(res.reply);
  }

  return ephemeralReply("Unsupported subcommand.");
}

async function handleComponent(interaction: DiscordInteraction, env: Env): Promise<Response> {
  if (!interaction.guild_id || !interaction.channel_id) {
    return ephemeralReply("This action only works inside a server channel.");
  }
  const actor = extractActor(interaction);
  if (!actor) return ephemeralReply("Could not resolve your Discord user.");

  const parsed = parseCustomId(interaction.data?.custom_id);
  if (!parsed) return ephemeralReply("Invalid button payload.");

  if (parsed.roomId === "launcher") {
    if (parsed.action === "pick") {
      const slug = interaction.data?.values?.[0] ?? "";
      const preset = resolvePreset(slug);
      if (!preset) return ephemeralReply("Unknown map preset.");
      return Response.json(buildLauncherOpenModal(preset));
    }
    if (parsed.action === "custom") {
      return Response.json(buildLauncherOpenModal(null));
    }
    if (parsed.action === "ign") {
      return Response.json(buildLinkIgnModal());
    }
    return ephemeralReply("Unknown action.");
  }

  if (parsed.action === "pick" || parsed.action === "custom" || parsed.action === "ign") {
    return ephemeralReply("Invalid button payload.");
  }

  const stub = getRoomStub(env, interaction.guild_id, interaction.channel_id);
  const isMod = hasModPermission(interaction.member?.permissions);
  const sourceMessageId = interaction.message?.id;

  if (parsed.action === "maple") {
    const state = await fetchRoomState(stub);
    if (
      !state ||
      state.status !== "active" ||
      state.roomId !== parsed.roomId ||
      (sourceMessageId && state.messageId && state.messageId !== sourceMessageId)
    ) {
      return ephemeralReply("That map board is no longer active.");
    }
    const line = formatMapleChat(state);
    return ephemeralReply(`MapleStory Chat (${line.length}/88 chars):\n\`\`\`\n${line}\n\`\`\``);
  }

  if (parsed.action === "manage" || parsed.action === "manage_back") {
    const state = await fetchRoomState(stub);
    if (
      !state ||
      state.status !== "active" ||
      state.roomId !== parsed.roomId ||
      (parsed.action === "manage" && sourceMessageId && state.messageId && state.messageId !== sourceMessageId)
    ) {
      return ephemeralReply("That map queue is no longer active.");
    }
    if (!canManageRoom(state, actor.id, isMod)) {
      return ephemeralReply("Only the current Leader or a Mod can open Manage.");
    }
    return Response.json({
      type: parsed.action === "manage_back" ? 7 : 4,
      data: buildManagePanelPayload(state)
    });
  }

  if (parsed.action === "assign_user") {
    const state = await fetchRoomState(stub);
    if (!state || state.status !== "active" || state.roomId !== parsed.roomId) {
      return ephemeralReply("That map queue is no longer active.");
    }
    if (!canManageRoom(state, actor.id, isMod)) {
      return ephemeralReply("Only the current Leader or a Mod can move or assign players.");
    }
    const targetUserId = interaction.data?.values?.[0];
    if (!targetUserId) return ephemeralReply("No player selected.");
    const subPanel = buildManageAssignTargetPayload(state, targetUserId);
    if (!subPanel) return ephemeralReply("That player is no longer in this room.");
    return Response.json({
      type: 7, // UPDATE_MESSAGE on the ephemeral Manage panel
      data: subPanel
    });
  }

  if (parsed.action === "offer_to" || parsed.action === "seat_to") {
    const spotRaw = interaction.data?.values?.[0];
    const spotIndex = spotRaw !== undefined && /^\d+$/.test(spotRaw) ? Number(spotRaw) : NaN;
    if (!Number.isInteger(spotIndex) || !parsed.arg) {
      return ephemeralReply("Invalid spot selection.");
    }
    const res =
      parsed.action === "offer_to"
        ? await sendRoomCommand(stub, {
            type: "fill",
            interactionId: interaction.id,
            roomId: parsed.roomId,
            spotIndex,
            targetUserId: parsed.arg,
            actor,
            isMod
          })
        : await sendRoomCommand(stub, {
            type: "seat_move",
            interactionId: interaction.id,
            roomId: parsed.roomId,
            spotIndex,
            targetUserId: parsed.arg,
            actorId: actor.id,
            isMod
          });
    return ephemeralReply(res.reply);
  }

  if (parsed.action === "bump") {
    const res = await sendRoomCommand(stub, {
      type: "bump",
      interactionId: interaction.id,
      roomId: parsed.roomId,
      actorId: actor.id,
      isMod
    });
    return ephemeralReply(res.reply);
  }

  if (parsed.action === "editch") {
    const state = await fetchRoomState(stub);
    if (!state || state.status !== "active" || state.roomId !== parsed.roomId) {
      return ephemeralReply("That map queue is no longer active.");
    }
    if (!canManageRoom(state, actor.id, isMod)) {
      return ephemeralReply("Only the current Leader or a Mod can change the channel.");
    }
    // Modals MUST be the immediate response (no defer)
    return Response.json(buildEditChannelModal(state.roomId, state.ch));
  }

  if (parsed.action === "editspots") {
    const state = await fetchRoomState(stub);
    if (!state || state.status !== "active" || state.roomId !== parsed.roomId) {
      return ephemeralReply("That map queue is no longer active.");
    }
    if (!canManageRoom(state, actor.id, isMod)) {
      return ephemeralReply("Only the current Leader or a Mod can edit platform spots.");
    }
    return Response.json(buildEditSpotsModal(state));
  }

  if (parsed.action === "join") {
    const enriched = await enrichActorWithProfile(actor, env, interaction.guild_id);
    const res = await sendRoomCommand(stub, {
      type: "join",
      interactionId: interaction.id,
      roomId: parsed.roomId,
      sourceMessageId,
      actor: enriched
    });
    return ephemeralReply(res.reply);
  }

  if (parsed.action === "leave") {
    const res = await sendRoomCommand(stub, {
      type: "leave",
      interactionId: interaction.id,
      roomId: parsed.roomId,
      sourceMessageId,
      actorId: actor.id
    });
    return ephemeralReply(res.reply);
  }

  if (parsed.action === "fill" || parsed.action === "claim") {
    const spotIndex = Number(parsed.arg);
    const enriched = await enrichActorWithProfile(actor, env, interaction.guild_id);
    const res = await sendRoomCommand(stub, {
      type: parsed.action,
      interactionId: interaction.id,
      roomId: parsed.roomId,
      sourceMessageId,
      spotIndex,
      actor: enriched,
      isMod
    });
    return ephemeralReply(res.reply);
  }

  if (parsed.action === "take") {
    return ephemeralReply("Click **+ Join Queue** — the Party Leader assigns players into spots.");
  }

  if (parsed.action === "rmseat" || parsed.action === "rmq") {
    const targetUserId = interaction.data?.values?.[0];
    if (!targetUserId) return ephemeralReply("No player selected.");
    const res = await sendRoomCommand(stub, {
      type: "remove",
      interactionId: interaction.id,
      roomId: parsed.roomId,
      targetUserId,
      scope: parsed.action === "rmseat" ? "seat" : "queue",
      actorId: actor.id,
      isMod
    });
    return ephemeralReply(res.reply);
  }

  if (parsed.action === "leadsel") {
    const targetUserId = interaction.data?.values?.[0];
    if (!targetUserId) return ephemeralReply("No player selected.");
    const res = await sendRoomCommand(stub, {
      type: "pass_leader",
      interactionId: interaction.id,
      roomId: parsed.roomId,
      targetUserId,
      actorId: actor.id,
      isMod
    });
    return ephemeralReply(res.reply);
  }

  if (parsed.action === "close") {
    const res = await sendRoomCommand(stub, {
      type: "close",
      interactionId: interaction.id,
      roomId: parsed.roomId,
      actorId: actor.id,
      isMod
    });
    return ephemeralReply(res.reply);
  }

  return ephemeralReply("Unknown action.");
}

function parseWorldInput(raw: string): World | null {
  const normalized = raw.trim().toLowerCase();
  if (!normalized || normalized === "windia" || normalized === "w") return "Windia";
  if (normalized === "zenith" || normalized === "z") return "Zenith";
  return null;
}

async function handleModalSubmit(
  interaction: DiscordInteraction,
  env: Env,
  ctx?: ExecutionContext
): Promise<Response> {
  if (!interaction.guild_id || !interaction.channel_id) {
    return ephemeralReply("This action only works inside a server channel.");
  }
  const actor = extractActor(interaction);
  if (!actor) return ephemeralReply("Could not resolve your Discord user.");

  const parsed = parseCustomId(interaction.data?.custom_id);
  if (!parsed) {
    return ephemeralReply("Unknown modal submission.");
  }

  if (parsed.roomId === "launcher" && parsed.action === "ign_modal") {
    const rawIgn = extractModalField(interaction, "ign").trim();
    const world = parseWorldInput(extractModalField(interaction, "world"));
    if (!world) {
      return ephemeralReply("World must be **Windia** or **Zenith**.");
    }
    const guildId = interaction.guild_id;
    const channelId = interaction.channel_id;
    const appId = interaction.application_id ?? env.DISCORD_APPLICATION_ID;

    if (ctx && appId && interaction.token) {
      const discord = createDiscordClient(env.DISCORD_BOT_TOKEN);
      ctx.waitUntil(
        (async () => {
          let replyText = "Something went wrong while linking your IGN. Please try again.";
          try {
            replyText = await handleIgnUpdate(
              env,
              guildId,
              channelId,
              interaction.id,
              actor,
              rawIgn,
              world
            );
          } catch (err) {
            console.error("Deferred IGN modal failed:", err);
          }
          try {
            await discord.editInteractionOriginal(appId, interaction.token, replyText);
          } catch (err) {
            console.error("Failed to edit deferred IGN modal reply:", err);
          }
        })()
      );
      return deferredEphemeralReply();
    }

    return ephemeralReply(
      await handleIgnUpdate(env, guildId, channelId, interaction.id, actor, rawIgn, world)
    );
  }

  if (parsed.roomId === "launcher" && parsed.action === "open_modal") {
    if (isThreadChannel(interaction.channel?.type)) {
      return ephemeralReply("Use the Party Launcher from the main queue channel, not inside a thread.");
    }
    if (!hasBotCreateThreadPermission(interaction.app_permissions)) {
      return ephemeralReply(
        "I need **View Channel**, **Create Public Threads**, and **Send Messages in Threads** permissions in this channel."
      );
    }

    const rawCh = extractModalField(interaction, "ch").trim();
    const ch = /^\d{1,2}$/.test(rawCh) ? Number(rawCh) : NaN;
    if (!Number.isInteger(ch) || ch < 1 || ch > 99) {
      return ephemeralReply("Channel number must be a whole number between 1 and 99.");
    }

    const world = parseWorldInput(extractModalField(interaction, "world"));
    if (!world) {
      return ephemeralReply("World must be **Windia** or **Zenith**.");
    }

    const rawPlatforms = extractModalField(interaction, "platforms").trim();
    const isCustomModal = parsed.arg === "custom";
    const rawMapName = isCustomModal ? extractModalField(interaction, "map").trim() : (parsed.arg ?? "");
    const preset = resolvePreset(rawMapName);
    const customSpots = rawPlatforms ? parseCustomPlatforms(rawPlatforms, preset) : [];
    const spots = customSpots.length > 0 ? customSpots : preset?.spots ?? [];

    if (spots.length === 0) {
      return ephemeralReply(
        "Provide 1–8 comma-separated platform spots (e.g. `Top, Mid, Bot`) or pick a map preset."
      );
    }

    const mapName = preset && !isCustomModal
      ? preset.name
      : sanitizeLabel(rawMapName, 56) || preset?.name || "Custom Map";
    const shortName = preset && !isCustomModal
      ? preset.shortName
      : sanitizeLabel(rawMapName, 14) || preset?.shortName || "Map";
    const mapSlug = preset ? preset.slug : "custom";
    const canAttachFiles = hasBotAttachPermission(interaction.app_permissions);
    const guildId = interaction.guild_id;
    const parentChannelId = interaction.channel_id;
    const threadName = `${mapName} — Ch.${ch} (${world})`;

    const discord = createDiscordClient(env.DISCORD_BOT_TOKEN);
    const launchThread = async (): Promise<string> => {
      let threadId: string;
      try {
        const created = await discord.createPublicThread(parentChannelId, threadName, 1440);
        threadId = created.id;
      } catch (err) {
        if (err instanceof DiscordApiError && err.status === 403) {
          return "Missing Discord permissions to create a thread here (**Create Public Threads** and **Send Messages in Threads**).";
        }
        console.error("Failed to create queue thread:", err);
        return "Failed to create a queue thread. Please try again.";
      }

      const threadStub = getRoomStub(env, guildId, threadId);
      const [creator, savedTemplate] = await Promise.all([
        enrichActorWithProfile(actor, env, guildId),
        customSpots.length === 0 && preset ? fetchMapTemplate(env, guildId, preset.slug) : Promise.resolve(null)
      ]);
      const effectiveSpots = savedTemplate ?? spots;
      const openCmd: RoomCommand = {
        type: "open",
        interactionId: interaction.id,
        roomId: interaction.id,
        guildId,
        channelId: threadId,
        mapSlug,
        mapName,
        shortName,
        ch,
        world,
        spots: effectiveSpots,
        creator,
        canAttachFiles
      };

      try {
        const res = await sendRoomCommand(threadStub, openCmd);
        if (!res.ok) {
          await discord.archiveThread(threadId);
          return res.reply;
        }
      } catch (err) {
        await discord.archiveThread(threadId);
        console.error("Failed to open board in queue thread:", err);
        return "Created a thread, but failed to post the queue board. Please try again.";
      }

      await discord.addThreadMember(threadId, actor.id);
      // Keep the Party Launcher sticky at the bottom of the queue channel below the new thread notice
      if (hasBotPostPermission(interaction.app_permissions, interaction.channel?.type)) {
        await repostStickyLauncher(env, guildId, parentChannelId, discord).catch(() => {});
      }
      return `Opened **${mapName} (Ch. ${ch} · ${world})** in <#${threadId}>`;
    };

    const appId = interaction.application_id ?? env.DISCORD_APPLICATION_ID;
    if (ctx && appId && interaction.token) {
      ctx.waitUntil(
        (async () => {
          const replyText = await launchThread();
          try {
            await discord.editInteractionOriginal(appId, interaction.token, replyText);
          } catch (err) {
            console.error("Failed to edit deferred launcher modal reply:", err);
          }
        })()
      );
      return deferredEphemeralReply();
    }

    return ephemeralReply(await launchThread());
  }

  if (parsed.action === "editspots_modal" && parsed.roomId !== "launcher") {
    const stub = getRoomStub(env, interaction.guild_id, interaction.channel_id);
    const current = await fetchRoomState(stub);
    if (!current || current.status !== "active" || current.roomId !== parsed.roomId) {
      return ephemeralReply("That map queue is no longer active.");
    }
    const rawSpots = extractModalField(interaction, "spots").trim();
    const preset = resolvePreset(current.mapSlug);
    const parsedSpots = parseCustomPlatforms(rawSpots, preset);
    if (parsedSpots.length === 0) {
      return ephemeralReply("Provide 1–8 platform spots (e.g. `Top@36/21` one per line).");
    }
    const res = await sendRoomCommand(stub, {
      type: "edit_spots",
      interactionId: interaction.id,
      roomId: parsed.roomId,
      spots: parsedSpots,
      actorId: actor.id,
      isMod: hasModPermission(interaction.member?.permissions)
    });
    if (!res.ok) return ephemeralReply(res.reply);

    const saveRaw = extractModalField(interaction, "save_default").trim().toLowerCase();
    const wantsSave = saveRaw === "yes" || saveRaw === "y" || saveRaw === "true" || saveRaw === "1";
    if (wantsSave && current.mapSlug !== "custom") {
      const saved = await saveMapTemplate(env, interaction.guild_id, current.mapSlug, parsedSpots);
      if (saved) {
        return ephemeralReply(
          `${res.reply} Saved as this server's default layout for **${current.mapName}**!`
        );
      }
    }
    return ephemeralReply(res.reply);
  }

  if (parsed.action !== "editch_modal" || parsed.roomId === "launcher") {
    return ephemeralReply("Unknown modal submission.");
  }

  const rawCh = extractModalField(interaction, "ch").trim();
  const newCh = /^\d{1,2}$/.test(rawCh) ? Number(rawCh) : NaN;
  const stub = getRoomStub(env, interaction.guild_id, interaction.channel_id);
  const res = await sendRoomCommand(stub, {
    type: "edit_ch",
    interactionId: interaction.id,
    roomId: parsed.roomId,
    newCh,
    actorId: actor.id,
    isMod: hasModPermission(interaction.member?.permissions)
  });
  return ephemeralReply(res.reply);
}

export default {
  async fetch(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") {
      return Response.json({ ok: true, service: "maplequeue" });
    }
    if (request.method !== "POST" || url.pathname !== "/interactions") {
      return new Response("Not Found", { status: 404 });
    }

    const rawBody = new Uint8Array(await request.arrayBuffer());
    const valid = await verifyDiscordSignature(
      rawBody,
      request.headers.get("X-Signature-Ed25519"),
      request.headers.get("X-Signature-Timestamp"),
      env.DISCORD_PUBLIC_KEY
    );
    if (!valid) {
      return new Response("Invalid request signature", { status: 401 });
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(new TextDecoder().decode(rawBody));
    } catch {
      return new Response("Invalid JSON", { status: 400 });
    }
    if (!parsedJson || typeof parsedJson !== "object" || Array.isArray(parsedJson)) {
      return new Response("Invalid JSON", { status: 400 });
    }
    const interaction = parsedJson as DiscordInteraction;

    try {
      switch (interaction.type) {
        case 1: // PING
          return Response.json({ type: 1 });
        case 4: // APPLICATION_COMMAND_AUTOCOMPLETE
          return handleAutocomplete(interaction);
        case 2: // APPLICATION_COMMAND
          return await handleSlashCommand(interaction, env, ctx);
        case 3: // MESSAGE_COMPONENT
          return await handleComponent(interaction, env);
        case 5: // MODAL_SUBMIT
          return await handleModalSubmit(interaction, env, ctx);
        default:
          return ephemeralReply("Unsupported interaction type.");
      }
    } catch (err) {
      console.error("Unhandled interaction error:", err);
      return ephemeralReply("Something went wrong handling that action. Please try again.");
    }
  }
};

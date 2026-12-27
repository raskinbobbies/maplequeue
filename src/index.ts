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
import { DISCORD_EPHEMERAL, MAX_CHANNEL, MAX_SPOTS } from "./types.ts";
import { autocompletePresets, parseCustomPlatforms, resolvePreset } from "./presets.ts";
import {
  buildCustomId,
  hasBotAttachPermission,
  hasBotCreateThreadPermission,
  hasBotPostPermission,
  hasModPermission,
  isThreadChannel,
  parseCustomId,
  sanitizeLabel,
  sanitizeNote,
  validateAvatarHash,
  verifyDiscordSignature
} from "./discord-security.ts";
import {
  buildAddGuestModal,
  buildAttachWebModal,
  buildEditChannelModal,
  buildEditSpotsModal,
  buildIgnRequiredPayload,
  buildLauncherOpenModal,
  buildLauncherPayload,
  buildDiscordHelpText,
  buildLinkIgnModal,
  buildLeaveChoicePayload,
  buildPlayerListPayload,
  buildPlayerPanelPayload,
  buildManagePanelPayload,
  buildQueuePreferencePayload,
  buildEtaPanelPayload,
  buildLeaderRequestPayload,
  buildPassIgnModal,
  TYPE_IGN_VALUE
} from "./format.ts";
import { canManageRoom, findVerifiedTwin, resolveRealRoomUserId } from "./state.ts";
import { createDiscordClient, DiscordApiError } from "./discord-api.ts";
import {
  IGN_RE,
  lookupClassicRankCharacter,
  lookupClassicRankDiscordVerified,
  pollClassicRankVerify,
  startClassicRankVerify,
  swapClassicRankVerify,
  type ClassicRankVerification,
  type ClassicRankVerifyFailure
} from "./classicrank.ts";
import { HANDOFF_TOKEN_TTL_MS, isVerifiedOwner, signVerifyHandoffToken } from "./verify.ts";
import {
  EDITOR_TOKEN_TTL_MS,
  editorHeaders,
  renderEditorErrorHtml,
  renderVisualPinEditorHtml,
  signEditorToken,
  verifyEditorToken
} from "./editor.ts";
import {
  buildDiscordWebRoomCode,
  buildSignedWebRoomUrl,
  buildWebSyncPassUrl,
  claimVerifiedIgn,
  extractWebRoomCode,
  handleWebApiRequest,
  lookupDirectoryEntry,
  lookupVerifiedIgn,
  releaseAllVerifiedIgnsForOwner,
  releaseVerifiedIgn,
  resolveLeaderTarget,
  upsertDirectoryEntry,
  WEB_TOKEN_TTL_MS
} from "./web-api.ts";
import type { RoomCommand, RoomCommandResponse } from "./room-do.ts";

export { MapRoomDO } from "./room-do.ts";

function ephemeralReply(content: string, components?: unknown[]): Response {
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

function ignRequiredReply(autoJoinRoomId?: string): Response {
  return Response.json({
    type: 4,
    data: buildIgnRequiredPayload(autoJoinRoomId)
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

function getRoomStubForId(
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

async function requireLinkedActor(
  actor: UserRef,
  env: Env,
  guildId: string
): Promise<UserRef | null> {
  const profile = await fetchUserProfile(env, guildId, actor.id);
  if (!profile || !profile.ign) return null;
  // The saved flag can be stale: another account may have proven the character since
  const rec = await lookupVerifiedIgn(env, profile.ign, profile.world);
  const owns = isVerifiedOwner(rec, `discord:${actor.id}`);
  const verified = profile.verified && owns;
  return {
    ...actor,
    ign: profile.ign,
    maplePhotoUrl: profile.photoUrl,
    ...(profile.level != null ? { level: profile.level } : {}),
    // Never recognised by an IGN someone else has proven
    ...(!rec || owns ? { world: profile.world } : {}),
    ...(verified ? { verified: true, verifiedWorld: profile.world } : {})
  };
}

function handoffToken(env: Env, discordId: string, ign: string, world: World): Promise<string> {
  return signVerifyHandoffToken(
    { d: discordId, ign, w: world, exp: Date.now() + HANDOFF_TOKEN_TTL_MS },
    env.DISCORD_BOT_TOKEN
  );
}

/** Handoff pass for an Open in Web link; `linkedActor` comes from requireLinkedActor, which re-checks ownership. */
async function handoffForVerifiedActor(env: Env, guildId: string, linkedActor: UserRef): Promise<string | undefined> {
  if (!linkedActor.verified) return undefined;
  const profile = await fetchUserProfile(env, guildId, linkedActor.id).catch(() => null);
  return profile ? handoffToken(env, linkedActor.id, profile.ign, profile.world) : undefined;
}

const SYNC_PASS_NOTE = "\nKeep this link private (expires in 5m).";

/** Personal link button: only ever attach it to ephemeral replies. */
async function syncPassRows(env: Env, discordId: string, ign: string, world: World): Promise<unknown[]> {
  const url = buildWebSyncPassUrl(await handoffToken(env, discordId, ign, world));
  return [{ type: 1, components: [{ type: 2, style: 5, label: "🌐 Sync ✓ to Website", url }] }];
}

async function handleIgnUpdate(
  env: Env,
  guildId: string,
  channelId: string,
  interactionId: string,
  baseActor: UserRef,
  rawIgn: string,
  world: World
): Promise<VerifyReply & { blocked?: boolean }> {
  const trimmed = rawIgn.trim();
  const roomStub = getRoomStub(env, guildId, channelId);
  const discordOwnerId = `discord:${baseActor.id}`;
  const prevProfile = await fetchUserProfile(env, guildId, baseActor.id);

  if (!trimmed) {
    if (prevProfile?.verified) {
      await releaseVerifiedIgn(env, prevProfile.ign, prevProfile.world, discordOwnerId);
    }
    await deleteUserProfile(env, guildId, baseActor.id);
    await sendRoomCommand(roomStub, {
      type: "refresh_user",
      interactionId: `${interactionId}:refresh`,
      actor: baseActor
    }).catch(() => {});
    return {
      content: "Unlinked your MapleStory IGN. Link an IGN again anytime before joining queues or managing parties."
    };
  }

  const lookup = await lookupClassicRankCharacter(trimmed, world, fetch, env.CLASSICRANK_API_KEY);
  if (!lookup.ok) {
    return { content: lookupFailureText(lookup.reason, trimmed, world) };
  }

  const c = lookup.character;
  const verifiedRec = await lookupVerifiedIgn(env, c.ign, c.world);
  const alreadyOwnedVerified = isVerifiedOwner(verifiedRec, discordOwnerId);

  let verifiedAt = alreadyOwnedVerified ? verifiedRec!.verifiedAt : null;
  let autoVerified = false;
  if (!alreadyOwnedVerified) {
    const onClassicRank = await lookupClassicRankDiscordVerified(baseActor.id, env.CLASSICRANK_API_KEY);
    if (onClassicRank.some((v) => v.world === c.world && v.name.toLowerCase() === c.ign.toLowerCase())) {
      // Linking must still succeed if the claim cannot be stored
      const claimed = await claimVerifiedIgn(env, c.ign, c.world, discordOwnerId).catch(() => null);
      if (claimed?.ok) {
        autoVerified = true;
        verifiedAt = claimed.record.verifiedAt;
      }
    }
  }
  const verified = alreadyOwnedVerified || autoVerified;

  // Never link an unproven profile to a verified character
  if (verifiedRec && !verified) {
    return blockedLinkReply(env, c.ign, c.world);
  }

  if (
    prevProfile?.verified &&
    (prevProfile.ign.toLowerCase() !== c.ign.toLowerCase() || prevProfile.world !== c.world)
  ) {
    await releaseVerifiedIgn(env, prevProfile.ign, prevProfile.world, discordOwnerId);
  }

  await saveUserProfile(env, guildId, {
    userId: baseActor.id,
    ign: c.ign,
    world: c.world,
    job: c.job,
    level: c.level,
    photoUrl: c.photoUrl,
    verified,
    verifiedAt,
    updatedAt: Date.now()
  });

  const enriched: UserRef = {
    ...baseActor,
    ign: c.ign,
    maplePhotoUrl: c.photoUrl,
    ...(c.level != null ? { level: c.level } : {}),
    ...(verified ? { verified: true, verifiedWorld: c.world } : {})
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
  const verifyTip = autoVerified
    ? "\n**✓ Auto-verified via ClassicRank!**"
    : alreadyOwnedVerified
      ? " Your **✓ Verified** badge is active!"
      : "\nWant a **✓ Verified** badge and 1-to-1 IGN lock? Run `/map verify` (a quick in-game whisper).";
  return {
    content: `Linked **${c.ign}**${meta} · ${c.world}! Your MapleStory character avatar will now show on map boards.${verifyTip}${verified ? SYNC_PASS_NOTE : ""}`,
    ...(verified ? { components: await syncPassRows(env, baseActor.id, c.ign, c.world) } : {})
  };
}

function lookupFailureText(
  reason: Extract<Awaited<ReturnType<typeof lookupClassicRankCharacter>>, { ok: false }>["reason"],
  ign: string,
  world: World
): string {
  switch (reason) {
    case "invalid_ign":
      return "IGN must be 2–13 letters or numbers (no spaces or symbols).";
    case "not_found":
      return `Could not find **${sanitizeLabel(ign, 16)}** on **${world}** in ClassicRank. Check spelling/world and try again.`;
    case "no_photo":
      return `Found **${sanitizeLabel(ign, 16)}** on **${world}**, but ClassicRank doesn't have a character portrait for them yet.`;
    case "rate_limited":
      return "ClassicRank is temporarily rate-limiting lookups. Please try again in a minute.";
    default:
      return "Could not reach ClassicRank right now. Please try again shortly.";
  }
}

function blockedLinkReply(env: Env, ign: string, world: World): VerifyReply & { blocked: boolean } {
  const taken = `**${ign}** (${world}) is already **✓ Verified** on another device or account.`;
  if (!env.CLASSICRANK_API_KEY?.trim()) {
    return { content: `${taken} It cannot be linked here right now.`, blocked: true };
  }
  const label = `✓ Verify & Link ${ign}`;
  return {
    content: `${taken} If it's your character, press **${label}** to prove it with a quick in-game whisper.`,
    components: [
      {
        type: 1,
        components: [
          {
            type: 2,
            style: 3,
            label,
            custom_id: buildCustomId("verify", "claim", `${world === "Zenith" ? "z" : "w"}_${ign}`)
          }
        ]
      }
    ],
    blocked: true
  };
}

interface VerifyReply {
  content: string;
  /** Omitted = keep the buttons already on the message; [] = remove them. */
  components?: unknown[];
}

function verifyPendingReply(
  ign: string,
  world: World,
  data: ClassicRankVerification,
  code: string,
  notice?: string | null
): VerifyReply {
  const expiry = `\n_(Code expires <t:${Math.floor(data.expiresAt / 1000)}:R>.)_`;
  return {
    content:
      `**Verify ${ign} (${world}) — in-game whisper**\n` +
      `From **${ign}** in game, send these as **two separate lines** (copy each box + Enter):\n` +
      `1.\n\`\`\`\n/w ${data.scanner}\n\`\`\`\n` +
      `2.\n\`\`\`\n${code}\n\`\`\`\n` +
      `Then press **Check Verification**.${expiry}` +
      (notice ? `\n⚠️ ${notice}` : ""),
    components: [
      {
        type: 1,
        components: [
          { type: 2, style: 3, label: "✓ Check Verification", custom_id: buildCustomId("verify", "check", code) },
          { type: 2, style: 2, label: "↻ Try Another Scanner", custom_id: buildCustomId("verify", "swap", code) }
        ]
      }
    ]
  };
}

function noScannerText(world: World): string {
  return `No ClassicRank Scanner is online on ${world} right now (likely maintenance or a patch). Please try again shortly.`;
}

async function completeDiscordVerification(
  env: Env,
  guildId: string,
  channelId: string,
  interactionId: string,
  actor: UserRef,
  profile: UserProfile
): Promise<{ ok: true } | { ok: false; error: string }> {
  const ownerId = `discord:${actor.id}`;
  const prev = await fetchUserProfile(env, guildId, actor.id);
  const claimed = await claimVerifiedIgn(env, profile.ign, profile.world, ownerId);
  if (!claimed.ok) return claimed;
  // Release the old character only once the new one is held
  if (
    prev?.verified &&
    (prev.ign.toLowerCase() !== profile.ign.toLowerCase() || prev.world !== profile.world)
  ) {
    await releaseVerifiedIgn(env, prev.ign, prev.world, ownerId);
  }
  await saveUserProfile(env, guildId, {
    ...profile,
    verified: true,
    verifiedAt: claimed.record.verifiedAt,
    updatedAt: Date.now()
  });
  await sendRoomCommand(getRoomStub(env, guildId, channelId), {
    type: "refresh_user",
    interactionId: `${interactionId}:verified`,
    actor: {
      ...actor,
      ign: profile.ign,
      maplePhotoUrl: profile.photoUrl,
      ...(profile.level != null ? { level: profile.level } : {}),
      verified: true,
      verifiedWorld: profile.world
    }
  }).catch(() => {});
  return { ok: true };
}

async function startDiscordVerification(
  env: Env,
  guildId: string,
  channelId: string,
  interactionId: string,
  actor: UserRef,
  profile: UserProfile
): Promise<VerifyReply> {
  const started = await startClassicRankVerify(
    { world: profile.world, name: profile.ign, ref: `discord:${actor.id}`, discordId: actor.id },
    env.CLASSICRANK_API_KEY
  );
  if (!started.ok) {
    return {
      content:
        started.reason === "no_scanner"
          ? noScannerText(profile.world)
          : "Could not reach ClassicRank right now. Please try `/map verify` again shortly."
    };
  }
  const data = started.data;
  if (data.status === "pending") {
    return verifyPendingReply(profile.ign, profile.world, data, data.code!);
  }
  if (data.status !== "verified") {
    return { content: "That check expired. Run `/map verify` again." };
  }
  const done = await completeDiscordVerification(env, guildId, channelId, interactionId, actor, profile);
  if (!done.ok) return { content: done.error };
  return {
    content: `✓ **${profile.ign}** (${profile.world}) verified instantly via ClassicRank!${SYNC_PASS_NOTE}`,
    components: await syncPassRows(env, actor.id, profile.ign, profile.world)
  };
}

/** Link the proven character to this Discord user and mark it verified. */
async function linkProvenCharacter(
  env: Env,
  guildId: string,
  channelId: string,
  interactionId: string,
  actor: UserRef,
  ign: string,
  world: World
): Promise<VerifyReply> {
  let profile = await fetchUserProfile(env, guildId, actor.id);
  if (profile?.ign?.toLowerCase() !== ign.toLowerCase() || profile.world !== world) {
    // Store the proof first, so a failed portrait lookup cannot lose it
    const claimed = await claimVerifiedIgn(env, ign, world, `discord:${actor.id}`);
    if (!claimed.ok) return { content: claimed.error, components: [] };
    const lookup = await lookupClassicRankCharacter(ign, world, fetch, env.CLASSICRANK_API_KEY);
    if (!lookup.ok) {
      return {
        content: `**${ign}** (${world}) is now **✓ Verified** to your Discord account, but it isn't linked yet. ${lookupFailureText(lookup.reason, ign, world)}\nRun \`/map ign\` once ClassicRank has the character portrait and is available.${SYNC_PASS_NOTE}`,
        components: await syncPassRows(env, actor.id, ign, world)
      };
    }
    const c = lookup.character;
    profile = {
      userId: actor.id,
      ign: c.ign,
      world: c.world,
      job: c.job,
      level: c.level,
      photoUrl: c.photoUrl,
      updatedAt: Date.now()
    };
  }
  const done = await completeDiscordVerification(env, guildId, channelId, interactionId, actor, profile);
  return {
    content: done.ok
      ? `**✓ Verified ${profile.ign} (${profile.world})!** Your IGN is now locked to your account and displays a **✓** badge on boards.${SYNC_PASS_NOTE}`
      : done.error,
    components: done.ok ? await syncPassRows(env, actor.id, profile.ign, profile.world) : []
  };
}

/** "Verify & Link" on a character that is verified elsewhere; `arg` is <w|z>_<IGN>. */
async function handleClaimButton(
  env: Env,
  guildId: string,
  channelId: string,
  interactionId: string,
  actor: UserRef,
  arg: string
): Promise<VerifyReply> {
  const world: World = arg.startsWith("z_") ? "Zenith" : "Windia";
  const ign = arg.slice(2);
  // Omitted components keep the button for a retry
  const unavailable = { content: "Could not reach ClassicRank right now. Press the button again shortly." };
  if (!env.CLASSICRANK_API_KEY?.trim()) return unavailable;
  const started = await startClassicRankVerify(
    { world, name: ign, ref: `discord:${actor.id}`, discordId: actor.id },
    env.CLASSICRANK_API_KEY
  );
  if (!started.ok) {
    return started.reason === "no_scanner" ? { content: noScannerText(world) } : unavailable;
  }
  const data = started.data;
  if (data.status === "pending") {
    return verifyPendingReply(data.name ?? ign, world, data, data.code!);
  }
  if (data.status !== "verified") return { content: "That check expired. Press the button again." };
  return linkProvenCharacter(env, guildId, channelId, interactionId, actor, data.name ?? ign, world);
}

async function handleVerifyButton(
  env: Env,
  guildId: string,
  channelId: string,
  interactionId: string,
  actor: UserRef,
  action: string,
  code: string,
  shown: string | undefined
): Promise<VerifyReply> {
  if (action === "claim") {
    return handleClaimButton(env, guildId, channelId, interactionId, actor, code);
  }
  const retry = "Could not reach ClassicRank right now. Press the button again shortly.";
  const expired: VerifyReply = {
    content: "Verification code expired. Run `/map verify` or link your IGN again to get a fresh code.",
    components: []
  };
  const failed = (failure: ClassicRankVerifyFailure, world?: World): VerifyReply => {
    if (failure.reason === "not_found") return expired;
    const notice = failure.reason === "no_scanner" && world ? noScannerText(world) : retry;
    return keepInstructions(shown, notice, code);
  };
  const polled = await pollClassicRankVerify(code, env.CLASSICRANK_API_KEY);
  if (!polled.ok) return failed(polled);
  const { data } = polled;
  const ign = data.name;
  if (
    data.ref !== `discord:${actor.id}` ||
    !ign ||
    !IGN_RE.test(ign) ||
    (data.world !== "windia" && data.world !== "zenith")
  ) {
    return {
      content: "That code doesn't belong to your check. Run `/map verify` to start a new one.",
      components: []
    };
  }
  const world: World = data.world === "zenith" ? "Zenith" : "Windia";

  // A swap can find that the check finished or expired meanwhile
  let current = data;
  if (action === "swap" && data.status === "pending") {
    const swapped = await swapClassicRankVerify(code, env.CLASSICRANK_API_KEY);
    if (!swapped.ok) return failed(swapped, world);
    current = swapped.data;
  }

  if (current.status === "expired") return expired;
  if (current.status === "verified") {
    return linkProvenCharacter(env, guildId, channelId, interactionId, actor, ign, world);
  }
  if (action === "swap") {
    return verifyPendingReply(ign, world, current, current.code ?? code);
  }
  const notice = sanitizeNote(data.heard?.message ?? data.note, 300) ?? "No whisper received yet.";
  // Without a scanner name the instructions cannot be rebuilt
  return data.scanner
    ? verifyPendingReply(ign, world, data, code, notice)
    : keepInstructions(shown, notice, code);
}

/** Add a warning under the instructions already on screen; omitted components keep the buttons. */
function keepInstructions(shown: string | undefined, notice: string, code: string): VerifyReply {
  const instructions = shown?.split("\n⚠️")[0];
  return {
    content: instructions ? `${instructions}\n⚠️ ${notice}` : `${notice}\nYour code is \`${code}\`.`
  };
}

/** Reply now, or defer and edit the reply when ClassicRank may outlast Discord's 3 second window. */
async function respondVerify(
  interaction: DiscordInteraction,
  env: Env,
  ctx: ExecutionContext | undefined,
  run: () => Promise<VerifyReply>,
  onButton: boolean,
  onError: VerifyReply = { content: "Verification failed unexpectedly. Please try again." }
): Promise<Response> {
  const appId = interaction.application_id ?? env.DISCORD_APPLICATION_ID;
  if (ctx && appId && interaction.token) {
    const discord = createDiscordClient(env.DISCORD_BOT_TOKEN);
    ctx.waitUntil(
      (async () => {
        let reply = onError;
        try {
          reply = await run();
        } catch (err) {
          console.error("Deferred verification failed:", err);
        }
        try {
          await discord.editInteractionOriginal(appId, interaction.token, reply.content, reply.components);
        } catch (err) {
          console.error("Failed to edit deferred verification reply:", err);
        }
      })()
    );
    // 6 = DEFERRED_UPDATE_MESSAGE: keep editing the message that holds the button
    return onButton ? Response.json({ type: 6 }) : deferredEphemeralReply();
  }
  const reply = await run();
  return Response.json({
    type: onButton ? 7 : 4,
    data: { ...reply, allowed_mentions: { parse: [] }, ...(onButton ? {} : { flags: DISCORD_EPHEMERAL }) }
  });
}

/** Component actions whose first step is reading the live room state. */
const STATE_PANEL_ACTIONS = new Set([
  "open_web", "manage_players", "move_menu", "remove_menu", "mp_back", "move_back", "manage",
  "manage_back", "eta_menu", "eta_pick", "eta_set", "editch", "editspots", "editspots_text", "addign",
  "mp_pick", "mp_more", "assign_user"
]);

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
    const linked = await requireLinkedActor(actor, env, interaction.guild_id);
    if (!linked) return ignRequiredReply();
    const res = await sendRoomCommand(stub, {
      type: "close",
      interactionId: interaction.id,
      actorId: linked.id,
      actor: linked,
      isMod
    });
    return ephemeralReply(res.reply);
  }

  if (sub.name === "verify") {
    const guildId = interaction.guild_id;
    const profile = await fetchUserProfile(env, guildId, actor.id);
    if (!profile || !profile.ign) {
      return ignRequiredReply();
    }
    const ownerId = `discord:${actor.id}`;
    const existingVerified = await lookupVerifiedIgn(env, profile.ign, profile.world);
    if (isVerifiedOwner(existingVerified, ownerId)) {
      return ephemeralReply(
        `**${profile.ign}** (${profile.world}) is already **✓ Verified** and locked to your Discord account!${SYNC_PASS_NOTE}`,
        await syncPassRows(env, actor.id, profile.ign, profile.world)
      );
    }

    if (!env.CLASSICRANK_API_KEY?.trim()) {
      return ephemeralReply(
        `Automated IGN verification for **${profile.ign}** (${profile.world}) is temporarily unavailable. You can still use MapleQueue normally with your linked IGN.`
      );
    }
    const channelId = interaction.channel_id;
    return respondVerify(
      interaction,
      env,
      ctx,
      () => startDiscordVerification(env, guildId, channelId, interaction.id, actor, profile),
      false
    );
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
          let reply: VerifyReply = {
            content: "Something went wrong while linking your IGN. Please try again."
          };
          try {
            reply = await handleIgnUpdate(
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
            await discord.editInteractionOriginal(appId, interaction.token, reply.content, reply.components);
          } catch (err) {
            console.error("Failed to edit deferred /map ign reply:", err);
          }
        })()
      );
      return deferredEphemeralReply();
    }

    const reply = await handleIgnUpdate(env, guildId, channelId, interaction.id, actor, rawName, world);
    return ephemeralReply(reply.content, reply.components);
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

  if (sub.name === "deletedata") {
    const guildId = interaction.guild_id;
    const channelId = interaction.channel_id;
    const failedSteps: string[] = [];
    try {
      await deleteUserProfile(env, guildId, actor.id);
    } catch (err) {
      console.error("Failed to delete Discord user profile:", err);
      failedSteps.push("server IGN profile");
    }
    try {
      await releaseAllVerifiedIgnsForOwner(env, `discord:${actor.id}`);
    } catch (err) {
      console.error("Failed to release verified IGN claims:", err);
      failedSteps.push("verified IGN claims");
    }
    await sendRoomCommand(getRoomStub(env, guildId, channelId), {
      type: "refresh_user",
      interactionId: `${interaction.id}:deldata`,
      actor
    }).catch(() => {});
    if (failedSteps.length > 0) {
      return ephemeralReply(
        `Could not delete your ${failedSteps.join(" and ")} right now. Please try \`/map deletedata\` again in a moment.`
      );
    }
    return ephemeralReply(
      "Deleted your saved MapleQueue IGN profile in **this server** and released all Discord-verified IGN claims globally. (If you linked an IGN in other Discord servers, run `/map deletedata` in each server. Active queue seats stay until you click Leave or the room closes and purges after 24h.)"
    );
  }

  if (sub.name === "open") {
    const linkedCreator = await requireLinkedActor(actor, env, interaction.guild_id);
    if (!linkedCreator) return ignRequiredReply();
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

    if (!Number.isInteger(rawCh) || rawCh < 1 || rawCh > MAX_CHANNEL) {
      return ephemeralReply(`\`ch\` must be a whole number between 1 and ${MAX_CHANNEL}.`);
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
            const effectiveSpots = await resolveEffectiveSpots();
            const res = await sendRoomCommand(stub, {
              ...openBase,
              spots: effectiveSpots,
              creator: linkedCreator
            });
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

    const effectiveSpots = await resolveEffectiveSpots();
    const res = await sendRoomCommand(stub, {
      ...openBase,
      spots: effectiveSpots,
      creator: linkedCreator
    });
    return ephemeralReply(res.reply);
  }

  if (sub.name === "attach") {
    const linkedActor = await requireLinkedActor(actor, env, interaction.guild_id);
    if (!linkedActor) return ignRequiredReply();
    const channelType = interaction.channel?.type;
    if (!hasBotPostPermission(interaction.app_permissions, channelType)) {
      const sendPerm = isThreadChannel(channelType) ? "Send Messages in Threads" : "Send Messages";
      return ephemeralReply(
        `I need **View Channel** and **${sendPerm}** permissions in this channel.`
      );
    }
    const rawCode = String(getOptionValue(sub.options, "code") ?? "").trim();
    const code = extractWebRoomCode(rawCode);
    if (!code) {
      return ephemeralReply("Enter a valid MapleLounge room code or link (e.g. `kmprxq`).");
    }
    const guildId = interaction.guild_id;
    const channelId = interaction.channel_id;
    const canAttachFiles = hasBotAttachPermission(interaction.app_permissions);
    const appId = interaction.application_id ?? env.DISCORD_APPLICATION_ID;

    if (ctx && appId && interaction.token) {
      const discord = createDiscordClient(env.DISCORD_BOT_TOKEN);
      ctx.waitUntil(
        (async () => {
          let replyText = "Could not sync that web room. Please try again.";
          try {
            replyText = await attachWebRoomToDiscord(
              env,
              code,
              guildId,
              channelId,
              interaction.id,
              canAttachFiles
            );
          } catch (err) {
            console.error("Deferred /map attach failed:", err);
          }
          try {
            await discord.editInteractionOriginal(appId, interaction.token, replyText);
          } catch (err) {
            console.error("Failed to edit deferred /map attach reply:", err);
          }
        })()
      );
      return deferredEphemeralReply();
    }

    return ephemeralReply(
      await attachWebRoomToDiscord(env, code, guildId, channelId, interaction.id, canAttachFiles)
    );
  }

  return ephemeralReply("Unsupported subcommand.");
}

async function attachWebRoomToDiscord(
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

async function buildSignedDiscordWebLink(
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

async function handleComponent(
  interaction: DiscordInteraction,
  env: Env,
  origin: string,
  ctx?: ExecutionContext
): Promise<Response> {
  if (!interaction.guild_id || !interaction.channel_id) {
    return ephemeralReply("This action only works inside a server channel.");
  }
  const actor = extractActor(interaction);
  if (!actor) return ephemeralReply("Could not resolve your Discord user.");

  const parsed = parseCustomId(interaction.data?.custom_id);
  if (!parsed) return ephemeralReply("Invalid button payload.");

  // Help works for everyone: no linked IGN or live room needed
  if (parsed.action === "help") return ephemeralReply(buildDiscordHelpText());

  // Always allow linking IGN and leaving a queue/spot even before linking an IGN
  if (parsed.roomId === "launcher" && parsed.action === "ign") {
    return Response.json(buildLinkIgnModal(parsed.arg));
  }

  if (parsed.roomId === "verify") {
    const guildId = interaction.guild_id;
    const channelId = interaction.channel_id;
    const code = parsed.arg!;
    const shown = interaction.message?.content;
    return respondVerify(
      interaction,
      env,
      ctx,
      () => handleVerifyButton(env, guildId, channelId, interaction.id, actor, parsed.action, code, shown),
      true,
      // A claim button carries no code to repeat back
      parsed.action === "claim"
        ? { content: "Verification failed unexpectedly. Please try again." }
        : keepInstructions(shown, "Verification failed unexpectedly. Please try again.", code)
    );
  }

  const stub = getRoomStubForId(env, interaction.guild_id, interaction.channel_id, parsed.roomId);
  const isMod = hasModPermission(interaction.member?.permissions);
  const sourceMessageId = interaction.message?.id;

  if (parsed.roomId !== "launcher" && parsed.action === "leave") {
    // A verified IGN may also leave the entry it made on the Web
    const linked = (await requireLinkedActor(actor, env, interaction.guild_id)) ?? undefined;
    const scope = (["all", "queue", "offer"] as const).find((s) => s === parsed.arg);
    if (parsed.arg && !scope) return ephemeralReply("Invalid button payload.");
    if (!scope) {
      // A failed read throws, so a spot is never dropped on a guess
      const state = await fetchRoomState(stub);
      if (state && state.status === "active" && state.roomId === parsed.roomId) {
        const own =
          state.queue.some((q) => q.user.id === actor.id) ||
          state.spots.some((s) => s.occupant?.id === actor.id || s.pendingOffer?.user.id === actor.id);
        const userId = own || !linked ? actor.id : (findVerifiedTwin(state, linked)?.id ?? actor.id);
        const choice = buildLeaveChoicePayload(state, userId);
        if (choice) return Response.json({ type: 4, data: choice });
      }
    }
    const res = await sendRoomCommand(stub, {
      type: "leave",
      interactionId: interaction.id,
      roomId: parsed.roomId,
      // A choice button sits on the private panel, not on the board message
      ...(scope ? { scope } : { sourceMessageId }),
      actorId: actor.id,
      actor: linked
    });
    if (!scope) return ephemeralReply(res.reply);
    return Response.json({
      type: 7,
      data: { flags: DISCORD_EPHEMERAL, content: res.reply, allowed_mentions: { parse: [] }, components: [] }
    });
  }

  // Read the room while the identity check runs; it is only looked at once that passes
  const earlyState =
    parsed.roomId !== "launcher" && STATE_PANEL_ACTIONS.has(parsed.action)
      ? fetchRoomState(stub)
      : null;
  earlyState?.catch(() => {});
  const panelState = () => earlyState ?? fetchRoomState(stub);

  // Require a linked ClassicRank IGN for all other actions (opening maps, joining, managing, claiming)
  const linkedActor = await requireLinkedActor(actor, env, interaction.guild_id);
  if (!linkedActor) {
    const autoJoinRoomId =
      parsed.roomId !== "launcher" && parsed.action === "join" ? parsed.roomId : undefined;
    return ignRequiredReply(autoJoinRoomId);
  }

  if (parsed.roomId !== "launcher" && parsed.action === "open_web") {
    const state = await panelState();
    if (
      !state ||
      state.status !== "active" ||
      state.roomId !== parsed.roomId ||
      (sourceMessageId && state.messageId && state.messageId !== sourceMessageId)
    ) {
      return ephemeralReply("That map queue is no longer active.");
    }
    const verifyPass = await handoffForVerifiedActor(env, interaction.guild_id, linkedActor);
    const webUrl = await buildSignedDiscordWebLink(env, state, linkedActor, isMod, verifyPass);
    return Response.json({
      type: 4,
      data: {
        flags: DISCORD_EPHEMERAL,
        content: `Open **${state.mapName} (Ch. ${state.ch} · ${state.world})** in MapleLounge Web (signed in as **${linkedActor.ign || linkedActor.name}** — keep this personal link private):`,
        allowed_mentions: { parse: [] },
        components: [
          {
            type: 1,
            components: [
              {
                type: 2,
                style: 5, // Link
                label: "🌐 Open in MapleLounge Web",
                url: webUrl
              }
            ]
          }
        ]
      }
    });
  }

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
    if (parsed.action === "attach") {
      return Response.json(buildAttachWebModal());
    }
    return ephemeralReply("Unknown action.");
  }

  if (parsed.action === "pick" || parsed.action === "custom" || parsed.action === "ign" || parsed.action === "attach") {
    return ephemeralReply("Invalid button payload.");
  }

  // Old posted boards and ephemerals still send the move/remove ids
  const opensPlayerList = ["manage_players", "move_menu", "remove_menu"].includes(parsed.action);
  if (opensPlayerList || parsed.action === "mp_back" || parsed.action === "move_back") {
    const state = await panelState();
    if (
      !state ||
      state.status !== "active" ||
      state.roomId !== parsed.roomId ||
      (opensPlayerList && sourceMessageId && state.messageId && state.messageId !== sourceMessageId)
    ) {
      return ephemeralReply("That map queue is no longer active.");
    }
    if (!canManageRoom(state, linkedActor, isMod)) {
      return ephemeralReply("Only the current Leader or a Mod can manage players.");
    }
    return Response.json({ type: opensPlayerList ? 4 : 7, data: buildPlayerListPayload(state) });
  }

  if (parsed.action === "manage" || parsed.action === "manage_back") {
    const state = await panelState();
    if (
      !state ||
      state.status !== "active" ||
      state.roomId !== parsed.roomId ||
      (parsed.action === "manage" && sourceMessageId && state.messageId && state.messageId !== sourceMessageId)
    ) {
      return ephemeralReply("That map queue is no longer active.");
    }
    if (!canManageRoom(state, linkedActor, isMod)) {
      return Response.json({ type: 4, data: buildLeaderRequestPayload(state, linkedActor) });
    }
    const verifyPass = await handoffForVerifiedActor(env, interaction.guild_id, linkedActor);
    const webUrl = await buildSignedDiscordWebLink(env, state, linkedActor, isMod, verifyPass).catch(
      () => undefined
    );
    return Response.json({
      type: parsed.action === "manage_back" ? 7 : 4,
      data: buildManagePanelPayload(state, { isMod, actor: linkedActor, webUrl })
    });
  }

  if (parsed.action === "eta_menu" || parsed.action === "eta_pick" || parsed.action === "eta_set") {
    const fromBoard = parsed.action === "eta_menu";
    const isActive = (s: RoomState | null): s is RoomState =>
      Boolean(s && s.status === "active" && s.roomId === parsed.roomId);
    let state = await panelState();
    // Only the board button carries the board's message id; panel clicks come from the ephemeral
    if (
      !isActive(state) ||
      (fromBoard && sourceMessageId && state.messageId && state.messageId !== sourceMessageId)
    ) {
      return ephemeralReply("That map queue is no longer active.");
    }

    let selected: number | undefined;
    let notice = "";
    if (parsed.action === "eta_pick") {
      selected = Number(interaction.data?.values?.[0]);
    } else if (parsed.action === "eta_set") {
      // The occupant id may itself contain underscores
      const [spot, mins, ...occupant] = (parsed.arg ?? "").split("_");
      const spotIndex = Number(spot);
      selected = spotIndex;
      const res = await sendRoomCommand(stub, {
        type: "set_eta",
        interactionId: interaction.id,
        roomId: parsed.roomId,
        spotIndex,
        minutes: Number(mins),
        expectedOccupantId: occupant.join("_"),
        actorId: linkedActor.id,
        actor: linkedActor,
        isMod
      });
      notice = res.reply;
      state = await fetchRoomState(stub).catch(() => null);
    }

    const panel = isActive(state)
      ? buildEtaPanelPayload(state, linkedActor, isMod, selected)
      : "That map queue is no longer active.";
    if (fromBoard) {
      return typeof panel === "string" ? ephemeralReply(panel) : Response.json({ type: 4, data: panel });
    }
    return Response.json({
      type: 7,
      data:
        typeof panel === "string"
          ? { flags: DISCORD_EPHEMERAL, content: notice || panel, allowed_mentions: { parse: [] }, components: [] }
          : { ...panel, content: notice ? `${notice}\n\n${panel.content}` : panel.content }
    });
  }

  if (parsed.action === "claim_leader") {
    const res = await sendRoomCommand(stub, {
      type: "claim_leader",
      interactionId: interaction.id,
      roomId: parsed.roomId,
      actor: linkedActor,
      isMod
    });
    return ephemeralReply(res.reply);
  }

  if (parsed.action === "cancel_leader_claim") {
    const res = await sendRoomCommand(stub, {
      type: "cancel_leader_claim",
      interactionId: interaction.id,
      roomId: parsed.roomId,
      actorId: linkedActor.id,
      actor: linkedActor,
      isMod
    });
    return ephemeralReply(res.reply);
  }

  /** Guests and placeholders need resolving to whoever really holds that IGN. */
  const leaderTarget = async (userId: string) => {
    const state = await fetchRoomState(stub);
    const target =
      state && canManageRoom(state, linkedActor, isMod)
        ? await resolveLeaderTarget(env, state, { userId })
        : null;
    // Picking by ID never fails to resolve; only a typed IGN can be refused
    return target && !("error" in target) ? target : { targetUserId: userId };
  };

  if (parsed.action === "mp_pick" || parsed.action === "mp_more" || parsed.action === "assign_user") {
    const state = await panelState();
    if (!state || state.status !== "active" || state.roomId !== parsed.roomId) {
      return ephemeralReply("That map queue is no longer active.");
    }
    if (!canManageRoom(state, linkedActor, isMod)) {
      return ephemeralReply("Only the current Leader or a Mod can manage players.");
    }
    const selected = interaction.data?.values?.[0];
    if (!selected) return ephemeralReply("No player selected.");
    const subPanel = buildPlayerPanelPayload(state, resolveRealRoomUserId(state, selected));
    if (!subPanel) return ephemeralReply("That player is no longer in this room.");
    return Response.json({ type: 7, data: subPanel });
  }

  if (["mp_seat", "mp_hand", "mp_queue", "mp_eta", "mp_off", "mp_unoffer", "mp_lead", "mp_remove"].includes(parsed.action)) {
    const targetUserId = parsed.arg;
    if (!targetUserId) return ephemeralReply("Invalid button payload.");
    const base = {
      interactionId: interaction.id,
      roomId: parsed.roomId,
      targetUserId,
      actorId: linkedActor.id,
      actor: linkedActor,
      isMod
    };
    const value = interaction.data?.values?.[0];
    const spotIndex = value !== undefined && /^\d+$/.test(value) ? Number(value) : null;
    let cmd: RoomCommand;
    if (parsed.action === "mp_eta") {
      if (spotIndex === null) return ephemeralReply("Invalid leave time selection.");
      // The room resolves the player's seat in the same step as the write
      cmd = { type: "set_eta", ...base, minutes: spotIndex };
    } else if (parsed.action === "mp_seat") {
      if (spotIndex === null) return ephemeralReply("Invalid spot selection.");
      cmd = { type: "seat_move", spotIndex, ...base };
    } else if (parsed.action === "mp_hand") {
      // Only waitlisted players can be offered a spot; the room rejects anyone else
      if (spotIndex === null) return ephemeralReply("Invalid spot selection.");
      cmd = { type: "fill", spotIndex, ...base };
    } else if (parsed.action === "mp_queue") {
      if (spotIndex === null && value !== "any") return ephemeralReply("Invalid spot selection.");
      cmd = { type: "move_to_queue", preferredSpots: spotIndex === null ? [] : [spotIndex], ...base };
    } else if (parsed.action === "mp_off") {
      cmd = { type: "remove", scope: "seat", ...base };
    } else if (parsed.action === "mp_unoffer") {
      cmd = { type: "remove", scope: "offer", ...base };
    } else if (parsed.action === "mp_lead") {
      const { targetUserId: _picked, ...rest } = base;
      cmd = { type: "pass_leader", ...rest, ...(await leaderTarget(targetUserId)) };
    } else {
      cmd = { type: "remove", ...base };
    }
    const res = await sendRoomCommand(stub, cmd);

    // Refresh the panel in place; fall back to the player list once the target is gone
    const state = await fetchRoomState(stub).catch(() => null);
    const panel =
      state && state.status === "active" && canManageRoom(state, linkedActor, isMod)
        ? (buildPlayerPanelPayload(state, resolveRealRoomUserId(state, targetUserId)) ??
          buildPlayerListPayload(state))
        : null;
    return Response.json({
      type: 7,
      data: panel
        ? { ...panel, content: `${res.reply}\n\n${panel.content}` }
        : { flags: DISCORD_EPHEMERAL, content: res.reply, allowed_mentions: { parse: [] }, components: [] }
    });
  }

  if (parsed.action === "step_down_leader") {
    const res = await sendRoomCommand(stub, {
      type: "step_down_leader",
      interactionId: interaction.id,
      roomId: parsed.roomId,
      actorId: linkedActor.id,
      actor: linkedActor,
      isMod
    });
    return ephemeralReply(res.reply);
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
            actor: linkedActor,
            isMod
          })
        : await sendRoomCommand(stub, {
            type: "seat_move",
            interactionId: interaction.id,
            roomId: parsed.roomId,
            spotIndex,
            targetUserId: parsed.arg,
            actorId: actor.id,
            actor: linkedActor,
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
      actor: linkedActor,
      isMod
    });
    return ephemeralReply(res.reply);
  }

  if (parsed.action === "editch") {
    const state = await panelState();
    if (!state || state.status !== "active" || state.roomId !== parsed.roomId) {
      return ephemeralReply("That map queue is no longer active.");
    }
    if (!canManageRoom(state, linkedActor, isMod)) {
      return ephemeralReply("Only the current Leader or a Mod can change the channel.");
    }
    // Modals MUST be the immediate response (no defer)
    return Response.json(buildEditChannelModal(state.roomId, state.ch));
  }

  if (parsed.action === "editspots") {
    const state = await panelState();
    if (!state || state.status !== "active" || state.roomId !== parsed.roomId) {
      return ephemeralReply("That map queue is no longer active.");
    }
    if (!canManageRoom(state, linkedActor, isMod)) {
      return ephemeralReply("Only the current Leader or a Mod can edit platform spots.");
    }
    const token = await signEditorToken(
      {
        g: interaction.guild_id,
        c: interaction.channel_id,
        r: state.roomId,
        u: actor.id,
        m: isMod ? 1 : 0,
        exp: Date.now() + EDITOR_TOKEN_TTL_MS
      },
      env.DISCORD_BOT_TOKEN
    );
    const editorUrl = `${origin}/editor?token=${encodeURIComponent(token)}`;
    return Response.json({
      type: 4,
      data: {
        flags: DISCORD_EPHEMERAL,
        content: `Drag pins directly onto **${state.mapName}**'s minimap (expires in 10 min):`,
        allowed_mentions: { parse: [] },
        components: [
          {
            type: 1,
            components: [
              {
                type: 2,
                style: 5, // Link button
                label: "Open Visual Pin Editor",
                url: editorUrl
              },
              {
                type: 2,
                style: 2,
                label: "Text Edit (Label@X/Y)",
                custom_id: buildCustomId(state.roomId, "editspots_text")
              }
            ]
          }
        ]
      }
    });
  }

  if (parsed.action === "editspots_text") {
    const state = await panelState();
    if (!state || state.status !== "active" || state.roomId !== parsed.roomId) {
      return ephemeralReply("That map queue is no longer active.");
    }
    if (!canManageRoom(state, linkedActor, isMod)) {
      return ephemeralReply("Only the current Leader or a Mod can edit platform spots.");
    }
    return Response.json(buildEditSpotsModal(state));
  }

  if (parsed.action === "addign") {
    const state = await panelState();
    if (!state || state.status !== "active" || state.roomId !== parsed.roomId) {
      return ephemeralReply("That map queue is no longer active.");
    }
    if (!canManageRoom(state, linkedActor, isMod)) {
      return ephemeralReply("Only the current Leader or a Mod can add in-game players.");
    }
    return Response.json(buildAddGuestModal(state));
  }

  if (parsed.action === "join") {
    const res = await sendRoomCommand(stub, {
      type: "join",
      interactionId: interaction.id,
      roomId: parsed.roomId,
      sourceMessageId,
      actor: linkedActor
    });
    const state = await fetchRoomState(stub).catch(() => null);
    const inQueue = state?.queue.find((q) => q.user.id === linkedActor.id);
    if (state && state.status === "active" && state.roomId === parsed.roomId && inQueue) {
      const verifyPass = await handoffForVerifiedActor(env, interaction.guild_id, linkedActor);
      const webUrl = await buildSignedDiscordWebLink(env, state, linkedActor, isMod, verifyPass).catch(
        () => undefined
      );
      const seated = state.spots.some((s) => s.occupant?.id === linkedActor.id);
      return Response.json({
        type: 4,
        data: buildQueuePreferencePayload(
          state,
          `${res.reply}\nOptional: pick preferred spot(s) or how long you want to train below (or leave as **${seated ? "Any Other Spot" : "Any Spot"}**):`,
          inQueue.preferredSpots,
          webUrl,
          Date.now(),
          linkedActor.id
        )
      });
    }
    return ephemeralReply(res.reply);
  }

  if (parsed.action === "qpref") {
    const values = interaction.data?.values ?? [];
    const preferredSpots = values.includes("any")
      ? []
      : values
          .filter((v) => /^\d+$/.test(v))
          .map((v) => Number(v));
    const res = await sendRoomCommand(stub, {
      type: "set_pref",
      interactionId: interaction.id,
      roomId: parsed.roomId,
      actorId: linkedActor.id,
      preferredSpots
    });
    return ephemeralReply(res.reply);
  }

  if (parsed.action === "qtrain") {
    const raw = interaction.data?.values?.[0] ?? "none";
    const trainMinutes =
      raw === "none" ? null : /^\d+$/.test(raw) ? Number(raw) : null;
    const res = await sendRoomCommand(stub, {
      type: "set_pref",
      interactionId: interaction.id,
      roomId: parsed.roomId,
      actorId: linkedActor.id,
      trainMinutes
    });
    return ephemeralReply(res.reply);
  }

  if (parsed.action === "fill" || parsed.action === "fill_next" || parsed.action === "claim") {
    const spotIndex = Number(parsed.arg);
    const res = await sendRoomCommand(stub, {
      type: parsed.action === "claim" ? "claim" : "fill",
      interactionId: interaction.id,
      roomId: parsed.roomId,
      sourceMessageId,
      spotIndex,
      ...(parsed.action === "fill_next" ? { allowOccupied: true } : {}),
      actor: linkedActor,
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
      actor: linkedActor,
      isMod
    });
    return ephemeralReply(res.reply);
  }

  if (parsed.action === "leadsel") {
    const targetUserId = interaction.data?.values?.[0];
    if (!targetUserId) return ephemeralReply("No player selected.");
    if (targetUserId === TYPE_IGN_VALUE) {
      const state = await fetchRoomState(stub);
      if (!state || state.status !== "active" || state.roomId !== parsed.roomId) {
        return ephemeralReply("That map queue is no longer active.");
      }
      if (!canManageRoom(state, linkedActor, isMod)) {
        return ephemeralReply("Only the current Leader or a Mod can pass leadership.");
      }
      // Modals MUST be the immediate response (no defer)
      return Response.json(buildPassIgnModal(state.roomId));
    }
    const res = await sendRoomCommand(stub, {
      type: "pass_leader",
      interactionId: interaction.id,
      roomId: parsed.roomId,
      ...(await leaderTarget(targetUserId)),
      actorId: actor.id,
      actor: linkedActor,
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
      actor: linkedActor,
      isMod
    });
    return ephemeralReply(res.reply);
  }

  if (parsed.action === "reopen") {
    const res = await sendRoomCommand(stub, {
      type: "reopen",
      interactionId: interaction.id,
      roomId: parsed.roomId,
      sourceMessageId,
      actorId: actor.id,
      actor: linkedActor,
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

/** `+ Add Player` spot field: blank/`any` queue anywhere, `q2`/`queue top` queue for one, `2`/`top` seat. */
function parseGuestSpotInput(
  raw: string,
  spots: RoomState["spots"]
): { spotIndex: number | null; preferredSpots: number[] } | { error: string } {
  const input = raw.trim().toLowerCase();
  if (!input || /^(any|q|queue|wait|waitlist)$/.test(input)) {
    return { spotIndex: null, preferredSpots: [] };
  }
  const find = (text: string): number | null => {
    if (/^\d{1,2}$/.test(text)) return spots[Number(text) - 1]?.index ?? null;
    const match =
      spots.find((s) => s.label.toLowerCase() === text) ??
      spots.find((s) => s.label.toLowerCase().startsWith(text));
    return match?.index ?? null;
  };
  const direct = find(input);
  if (direct !== null) return { spotIndex: direct, preferredSpots: [] };
  const queueFor = input.match(/^(?:(?:queue|q)\s+|q(?=\d))(.+)$/)?.[1];
  const queued = queueFor ? find(queueFor.trim()) : null;
  if (queued !== null) return { spotIndex: null, preferredSpots: [queued] };
  return {
    error: `Unknown spot "${sanitizeLabel(raw, 24)}". Enter 1–${spots.length} or a spot name to seat, \`q2\` to queue for one, or leave blank.`
  };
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
    const autoJoinRoomId = parsed.arg;
    const appId = interaction.application_id ?? env.DISCORD_APPLICATION_ID;

    const linkAndMaybeJoin = async (): Promise<VerifyReply> => {
      const linkReply = await handleIgnUpdate(
        env,
        guildId,
        channelId,
        interaction.id,
        actor,
        rawIgn,
        world
      );
      // A blocked link must not auto-join with a previously linked IGN
      if (!autoJoinRoomId || !rawIgn || linkReply.blocked) return linkReply;
      const linked = await requireLinkedActor(actor, env, guildId);
      if (!linked) return linkReply;
      const roomStub = getRoomStubForId(env, guildId, channelId, autoJoinRoomId);
      const joinRes = await sendRoomCommand(roomStub, {
        type: "join",
        interactionId: `${interaction.id}:autojoin`,
        roomId: autoJoinRoomId,
        actor: linked
      }).catch(() => null);
      if (joinRes?.ok) {
        return { ...linkReply, content: `${linkReply.content}\n${joinRes.reply}` };
      }
      return linkReply;
    };

    if (ctx && appId && interaction.token) {
      const discord = createDiscordClient(env.DISCORD_BOT_TOKEN);
      ctx.waitUntil(
        (async () => {
          let reply: VerifyReply = {
            content: "Something went wrong while linking your IGN. Please try again."
          };
          try {
            reply = await linkAndMaybeJoin();
          } catch (err) {
            console.error("Deferred IGN modal failed:", err);
          }
          try {
            await discord.editInteractionOriginal(appId, interaction.token, reply.content, reply.components);
          } catch (err) {
            console.error("Failed to edit deferred IGN modal reply:", err);
          }
        })()
      );
      return deferredEphemeralReply();
    }

    const reply = await linkAndMaybeJoin();
    return ephemeralReply(reply.content, reply.components);
  }

  // All non-IGN modals require a linked IGN
  const linkedActor = await requireLinkedActor(actor, env, interaction.guild_id);
  if (!linkedActor) {
    return ignRequiredReply();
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
    if (!Number.isInteger(ch) || ch < 1 || ch > MAX_CHANNEL) {
      return ephemeralReply(`Channel number must be a whole number between 1 and ${MAX_CHANNEL}.`);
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
      const savedTemplate =
        customSpots.length === 0 && preset ? await fetchMapTemplate(env, guildId, preset.slug) : null;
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
        creator: linkedActor,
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

  if (parsed.roomId === "launcher" && parsed.action === "attach_modal") {
    const rawCode = extractModalField(interaction, "code").trim();
    const code = extractWebRoomCode(rawCode);
    if (!code) {
      return ephemeralReply("Enter a valid MapleLounge room code or link (e.g. `kmprxq`).");
    }
    const guildId = interaction.guild_id;
    const parentChannelId = interaction.channel_id;
    const canAttachFiles = hasBotAttachPermission(interaction.app_permissions);
    const inThread = isThreadChannel(interaction.channel?.type);
    const canCreateThread = !inThread && hasBotCreateThreadPermission(interaction.app_permissions);
    if (!canCreateThread && !hasBotPostPermission(interaction.app_permissions, interaction.channel?.type)) {
      return ephemeralReply(
        "I need **View Channel** and **Send Messages** (or **Create Public Threads**) permissions here."
      );
    }

    const discord = createDiscordClient(env.DISCORD_BOT_TOKEN);
    const runAttach = async (): Promise<string> => {
      const dirEntry = await lookupDirectoryEntry(env, code);
      if (dirEntry && dirEntry.source === "discord") {
        return "This room is already live in Discord.";
      }
      const doName = dirEntry?.doName ?? `web:${code}`;
      if (!doName.startsWith("web:")) return "This room is already live in Discord.";
      const webStub = env.MAP_ROOMS.get(env.MAP_ROOMS.idFromName(doName));
      const state = await fetchRoomState(webStub);
      if (!state || state.status !== "active") {
        return "That MapleLounge web room was not found or is no longer active.";
      }
      if (state.messageId && state.channelId && state.channelId !== "web") {
        return "This room is already synced to a Discord channel.";
      }

      if (canCreateThread) {
        const threadName = `${state.mapName} — Ch.${state.ch} (${state.world})`;
        let threadId: string;
        try {
          const created = await discord.createPublicThread(parentChannelId, threadName, 1440);
          threadId = created.id;
        } catch (err) {
          if (err instanceof DiscordApiError && err.status === 403) {
            return "Missing Discord permissions to create a thread here (**Create Public Threads** and **Send Messages in Threads**).";
          }
          console.error("Failed to create synced thread:", err);
          return "Failed to create a thread for the synced queue. Please try again.";
        }
        const reply = await attachWebRoomToDiscord(
          env,
          code,
          guildId,
          threadId,
          interaction.id,
          canAttachFiles
        );
        const latest = await fetchRoomState(webStub);
        if (!latest?.messageId || latest.channelId !== threadId) {
          await discord.archiveThread(threadId).catch(() => {});
          return reply;
        }
        await discord.addThreadMember(threadId, actor.id);
        if (hasBotPostPermission(interaction.app_permissions, interaction.channel?.type)) {
          await repostStickyLauncher(env, guildId, parentChannelId, discord).catch(() => {});
        }
        return `Synced **${state.mapName} (Ch. ${state.ch} · ${state.world})** into <#${threadId}>`;
      }

      return attachWebRoomToDiscord(
        env,
        code,
        guildId,
        parentChannelId,
        interaction.id,
        canAttachFiles
      );
    };

    const appId = interaction.application_id ?? env.DISCORD_APPLICATION_ID;
    if (ctx && appId && interaction.token) {
      ctx.waitUntil(
        (async () => {
          let replyText = "Could not sync that web room. Please try again.";
          try {
            replyText = await runAttach();
          } catch (err) {
            console.error("Deferred attach_modal failed:", err);
          }
          try {
            await discord.editInteractionOriginal(appId, interaction.token, replyText);
          } catch (err) {
            console.error("Failed to edit deferred attach_modal reply:", err);
          }
        })()
      );
      return deferredEphemeralReply();
    }

    return ephemeralReply(await runAttach());
  }

  if (parsed.action === "addign_modal" && parsed.roomId !== "launcher") {
    const rawIgn = extractModalField(interaction, "ign").trim();
    const rawSpot = extractModalField(interaction, "spot").trim();
    if (!IGN_RE.test(rawIgn)) {
      return ephemeralReply("IGN must be 2–13 letters or numbers (no spaces or symbols).");
    }
    const isMod = hasModPermission(interaction.member?.permissions);
    const guildId = interaction.guild_id;
    const channelId = interaction.channel_id;
    const roomId = parsed.roomId;
    const stub = getRoomStubForId(env, guildId, channelId, roomId);

    const resolveGuestAndAdd = async (): Promise<string> => {
      const current = await fetchRoomState(stub);
      if (!current || current.status !== "active" || current.roomId !== roomId) {
        return "That map queue is no longer active.";
      }
      if (!canManageRoom(current, linkedActor, isMod)) {
        return "Only the current Leader or a Mod can add in-game players.";
      }

      const target = parseGuestSpotInput(rawSpot, current.spots);
      if ("error" in target) return target.error;
      let { spotIndex, preferredSpots } = target;
      let queuedNote = "";
      const wanted = spotIndex === null ? undefined : current.spots[spotIndex];
      if (wanted && (wanted.occupant || wanted.pendingOffer)) {
        queuedNote = ` **${wanted.index + 1} · ${wanted.label}** is taken, so they're queued for it.`;
        preferredSpots = [wanted.index];
        spotIndex = null;
      }

      const lookup = await lookupClassicRankCharacter(rawIgn, current.world, fetch, env.CLASSICRANK_API_KEY);
      const resolvedIgn = lookup.ok ? lookup.character.ign : rawIgn;
      const guest: UserRef = {
        id: `guest_${resolvedIgn.toLowerCase()}`,
        name: resolvedIgn,
        avatar: null,
        ign: resolvedIgn,
        maplePhotoUrl: lookup.ok ? lookup.character.photoUrl : null,
        ...(lookup.ok && lookup.character.level != null ? { level: lookup.character.level } : {})
      };

      const res = await sendRoomCommand(stub, {
        type: "add_guest",
        interactionId: interaction.id,
        roomId,
        guest,
        spotIndex,
        preferredSpots,
        actorId: actor.id,
        actor: linkedActor,
        isMod
      });
      if (!res.ok) return res.reply;
      const reply = `${res.reply}${queuedNote}`;

      if (lookup.ok) {
        const metaParts: string[] = [];
        if (lookup.character.level !== null) metaParts.push(`Lv.${lookup.character.level}`);
        if (lookup.character.job) metaParts.push(lookup.character.job);
        const meta = metaParts.length > 0 ? ` (${metaParts.join(" ")})` : "";
        return `${reply} ClassicRank portrait loaded${meta}.`;
      }
      return `${reply} *(Not found on ClassicRank ${current.world} — using fallback icon; check spelling if you expected their portrait.)*`;
    };

    const appId = interaction.application_id ?? env.DISCORD_APPLICATION_ID;
    if (ctx && appId && interaction.token) {
      const discord = createDiscordClient(env.DISCORD_BOT_TOKEN);
      ctx.waitUntil(
        (async () => {
          let replyText = "Something went wrong adding that in-game player. Please try again.";
          try {
            replyText = await resolveGuestAndAdd();
          } catch (err) {
            console.error("Deferred addign_modal failed:", err);
          }
          try {
            await discord.editInteractionOriginal(appId, interaction.token, replyText);
          } catch (err) {
            console.error("Failed to edit deferred addign_modal reply:", err);
          }
        })()
      );
      return deferredEphemeralReply();
    }

    return ephemeralReply(await resolveGuestAndAdd());
  }

  if (parsed.action === "pass_ign_modal" && parsed.roomId !== "launcher") {
    const ign = extractModalField(interaction, "ign").trim();
    if (!IGN_RE.test(ign)) {
      return ephemeralReply("IGN must be 2–13 letters or numbers (no spaces or symbols).");
    }
    const isMod = hasModPermission(interaction.member?.permissions);
    const roomId = parsed.roomId;
    const stub = getRoomStubForId(env, interaction.guild_id, interaction.channel_id, roomId);

    const resolveAndPass = async (): Promise<string> => {
      const current = await fetchRoomState(stub);
      if (!current || current.status !== "active" || current.roomId !== roomId) {
        return "That map queue is no longer active.";
      }
      if (!canManageRoom(current, linkedActor, isMod)) {
        return "Only the current Leader or a Mod can pass leadership.";
      }
      const target = await resolveLeaderTarget(env, current, { ign });
      if ("error" in target) return target.error;
      const res = await sendRoomCommand(stub, {
        type: "pass_leader",
        interactionId: interaction.id,
        roomId,
        ...target,
        actorId: actor.id,
        actor: linkedActor,
        isMod
      });
      return res.reply;
    };

    const appId = interaction.application_id ?? env.DISCORD_APPLICATION_ID;
    if (ctx && appId && interaction.token) {
      const discord = createDiscordClient(env.DISCORD_BOT_TOKEN);
      ctx.waitUntil(
        (async () => {
          let replyText = "Something went wrong passing leadership. Please try again.";
          try {
            replyText = await resolveAndPass();
          } catch (err) {
            console.error("Deferred pass_ign_modal failed:", err);
          }
          try {
            await discord.editInteractionOriginal(appId, interaction.token, replyText);
          } catch (err) {
            console.error("Failed to edit deferred pass_ign_modal reply:", err);
          }
        })()
      );
      return deferredEphemeralReply();
    }

    return ephemeralReply(await resolveAndPass());
  }

  if (parsed.action === "editspots_modal" && parsed.roomId !== "launcher") {
    const stub = getRoomStubForId(env, interaction.guild_id, interaction.channel_id, parsed.roomId);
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
      actor: linkedActor,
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
  const stub = getRoomStubForId(env, interaction.guild_id, interaction.channel_id, parsed.roomId);
  const res = await sendRoomCommand(stub, {
    type: "edit_ch",
    interactionId: interaction.id,
    roomId: parsed.roomId,
    newCh,
    actorId: actor.id,
    actor: linkedActor,
    isMod: hasModPermission(interaction.member?.permissions)
  });
  return ephemeralReply(res.reply);
}

async function editorActor(env: Env, guildId: string, userId: string): Promise<UserRef> {
  const bare: UserRef = { id: userId, name: "Player", avatar: null };
  return (await requireLinkedActor(bare, env, guildId)) ?? bare;
}

async function handleEditorPage(url: URL, env: Env): Promise<Response> {
  const token = url.searchParams.get("token");
  const payload = await verifyEditorToken(token, env.DISCORD_BOT_TOKEN);
  if (!payload || !token) {
    return new Response(
      renderEditorErrorHtml(
        "Link Expired or Invalid",
        "Click Manage → Edit Spots in Discord to generate a fresh 10-minute Visual Pin Editor link."
      ),
      { status: 401, headers: editorHeaders() }
    );
  }

  const stub = getRoomStubForId(env, payload.g, payload.c, payload.r);
  const state = await fetchRoomState(stub);
  if (!state || state.status !== "active" || state.roomId !== payload.r) {
    return new Response(
      renderEditorErrorHtml("Map Queue Ended", "This map queue is no longer active."),
      { status: 404, headers: editorHeaders() }
    );
  }
  if (!canManageRoom(state, await editorActor(env, payload.g, payload.u), payload.m === 1)) {
    return new Response(
      renderEditorErrorHtml(
        "Leader or Mod Required",
        "Leadership has changed — only the current Party Leader or a Mod can edit spots."
      ),
      { status: 403, headers: editorHeaders() }
    );
  }

  return new Response(renderVisualPinEditorHtml(state, token), {
    status: 200,
    headers: editorHeaders()
  });
}

async function handleEditorSave(request: Request, env: Env): Promise<Response> {
  const jsonHeaders = { "Content-Type": "application/json", "Cache-Control": "no-store" };
  let body: {
    token?: string;
    saveDefault?: boolean;
    spots?: Array<{ label?: unknown; x?: unknown; y?: unknown }>;
  };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return Response.json({ ok: false, error: "Invalid JSON body." }, { status: 400, headers: jsonHeaders });
  }

  const payload = await verifyEditorToken(body?.token, env.DISCORD_BOT_TOKEN);
  if (!payload) {
    return Response.json(
      { ok: false, error: "Editor link expired. Click Manage → Edit Spots in Discord for a new link." },
      { status: 401, headers: jsonHeaders }
    );
  }

  if (!Array.isArray(body.spots) || body.spots.length === 0 || body.spots.length > MAX_SPOTS) {
    return Response.json(
      { ok: false, error: `Provide between 1 and ${MAX_SPOTS} spots.` },
      { status: 400, headers: jsonHeaders }
    );
  }

  const cleanSpots: PresetSpot[] = [];
  for (let i = 0; i < body.spots.length; i++) {
    const raw = body.spots[i];
    const x = Number(raw?.x);
    const y = Number(raw?.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      return Response.json({ ok: false, error: "Invalid spot coordinates." }, { status: 400, headers: jsonHeaders });
    }
    const label = sanitizeLabel(String(raw?.label ?? ""), 24) || `Spot ${i + 1}`;
    cleanSpots.push({
      label,
      x: Math.max(0.05, Math.min(0.95, Number(x.toFixed(3)))),
      y: Math.max(0.05, Math.min(0.95, Number(y.toFixed(3))))
    });
  }

  const stub = getRoomStubForId(env, payload.g, payload.c, payload.r);
  const current = await fetchRoomState(stub);
  if (!current || current.status !== "active" || current.roomId !== payload.r) {
    return Response.json(
      { ok: false, error: "This map queue is no longer active." },
      { status: 404, headers: jsonHeaders }
    );
  }
  const actor = await editorActor(env, payload.g, payload.u);
  if (!canManageRoom(current, actor, payload.m === 1)) {
    return Response.json(
      { ok: false, error: "Only the current Party Leader or a Mod can edit spots." },
      { status: 403, headers: jsonHeaders }
    );
  }

  const res = await sendRoomCommand(stub, {
    type: "edit_spots",
    interactionId: `editor:${Date.now()}:${crypto.randomUUID().slice(0, 8)}`,
    roomId: payload.r,
    spots: cleanSpots,
    actorId: payload.u,
    actor,
    isMod: payload.m === 1
  });
  if (!res.ok) {
    return Response.json({ ok: false, error: res.reply }, { status: 400, headers: jsonHeaders });
  }

  let message = "Saved! Your Discord board is updating now — you can close this tab.";
  if (body.saveDefault && current.mapSlug !== "custom") {
    const saved = await saveMapTemplate(env, payload.g, current.mapSlug, cleanSpots);
    if (saved) {
      message = `Saved & set as your server's default layout for ${current.mapName}! You can close this tab.`;
    }
  }
  return Response.json({ ok: true, message }, { status: 200, headers: jsonHeaders });
}

export default {
  async fetch(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") {
      return Response.json({ ok: true, service: "maplequeue" });
    }
    if (request.method === "GET" && (url.pathname === "/queue" || url.pathname.startsWith("/queue/"))) {
      const codeMatch = url.pathname.match(/^\/queue\/([a-z0-9_-]{4,24})\/?$/i);
      const token = url.searchParams.get("t");
      if (codeMatch) {
        const hash = `#queue/${encodeURIComponent(codeMatch[1]!)}${token ? `?t=${encodeURIComponent(token)}` : ""}`;
        return Response.redirect(`${url.origin}/${hash}`, 302);
      }
      return Response.redirect(`${url.origin}/`, 302);
    }
    if (request.method === "GET" && url.pathname === "/editor") {
      return handleEditorPage(url, env);
    }
    if (request.method === "POST" && url.pathname === "/api/editor/save") {
      return handleEditorSave(request, env);
    }
    if (url.pathname.startsWith("/api/web/")) {
      return handleWebApiRequest(request, url, env, ctx);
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
          return await handleComponent(interaction, env, url.origin, ctx);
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

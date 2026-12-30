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
import { createDiscordClient } from "./discord-api.ts";
import {
  deferredEphemeralReply,
  deleteUserProfile,
  fetchUserProfile,
  getRoomStub,
  saveUserProfile,
  sendRoomCommand
} from "./discord-helpers.ts";
import { buildCustomId, sanitizeLabel, sanitizeNote } from "./discord-security.ts";
import {
  DISCORD_EPHEMERAL,
  type DiscordInteraction,
  type Env,
  type UserProfile,
  type UserRef,
  type World
} from "./types.ts";
import { HANDOFF_TOKEN_TTL_MS, isVerifiedOwner, signVerifyHandoffToken } from "./verify.ts";
import {
  buildWebSyncPassUrl,
  claimVerifiedIgn,
  lookupVerifiedIgn,
  releaseVerifiedIgn
} from "./web-api.ts";

export interface VerifyReply {
  content: string;
  /** Omitted = keep the buttons already on the message; [] = remove them. */
  components?: unknown[];
}

export const SYNC_PASS_NOTE = "\nKeep this link private (expires in 5m).";

export async function requireLinkedActor(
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
export async function handoffForVerifiedActor(
  env: Env,
  guildId: string,
  linkedActor: UserRef
): Promise<string | undefined> {
  if (!linkedActor.verified) return undefined;
  const profile = await fetchUserProfile(env, guildId, linkedActor.id).catch(() => null);
  return profile ? handoffToken(env, linkedActor.id, profile.ign, profile.world) : undefined;
}

/** Personal link button: only ever attach it to ephemeral replies. */
export async function syncPassRows(
  env: Env,
  discordId: string,
  ign: string,
  world: World
): Promise<unknown[]> {
  const url = buildWebSyncPassUrl(await handoffToken(env, discordId, ign, world));
  return [{ type: 1, components: [{ type: 2, style: 5, label: "🌐 Sync ✓ to Website", url }] }];
}

export async function handleIgnUpdate(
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
    return { content: lookupFailureText(lookup.reason, trimmed, world), blocked: true };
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
      : "\nWant a **✓ Verified** badge and 1-to-1 IGN lock? Click **Verify IGN** below (or run `/map verify`).";
  const components = verified
    ? await syncPassRows(env, baseActor.id, c.ign, c.world)
    : env.CLASSICRANK_API_KEY?.trim()
      ? [
          {
            type: 1,
            components: [
              { type: 2, style: 3, label: "✓ Verify IGN", custom_id: buildCustomId("launcher", "verify") }
            ]
          }
        ]
      : undefined;
  return {
    content: `Linked **${c.ign}**${meta} · ${c.world}! Your MapleStory character avatar will now show on map boards.${verifyTip}${verified ? SYNC_PASS_NOTE : ""}`,
    ...(components ? { components } : {})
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
          { type: 2, style: 2, label: "↻ Try Another Scanner", custom_id: buildCustomId("verify", "swap", code) },
          { type: 2, style: 2, label: "Change IGN", custom_id: buildCustomId("launcher", "ign") }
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

export async function startDiscordVerification(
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

export async function handleVerifyButton(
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
export function keepInstructions(shown: string | undefined, notice: string, code: string): VerifyReply {
  const instructions = shown?.split("\n⚠️")[0];
  return {
    content: instructions ? `${instructions}\n⚠️ ${notice}` : `${notice}\nYour code is \`${code}\`.`
  };
}

/** Reply now, or defer and edit the reply when ClassicRank may outlast Discord's 3 second window. */
export async function respondVerify(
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

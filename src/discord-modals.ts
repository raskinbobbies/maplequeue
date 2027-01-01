import { managerAccess, canOperate, discordManager } from "./managers.ts";
import { joinPreferences } from "./format/modals.ts";
import { buildQueuePreferencePayload, buildLeaderToolsPayload } from "./format.ts";
import { IGN_RE, lookupClassicRankCharacter } from "./classicrank.ts";
import { createDiscordClient, DiscordApiError } from "./discord-api.ts";
import {
  attachWebRoomToDiscord,
  deferredEphemeralReply,
  ephemeralReply,
  extractActor,
  extractModalField,
  fetchMapTemplate,
  fetchRoomState,
  getRoomStub,
  getRoomStubForId,
  ignRequiredReply,
  managerEntryReply,
  parseWorldInput,
  repostStickyLauncher,
  saveMapTemplate,
  sendRoomCommand
} from "./discord-helpers.ts";
import {
  hasBotAttachPermission,
  hasBotCreateThreadPermission,
  hasBotPostPermission,
  hasModPermission,
  isThreadChannel,
  parseCustomId,
  sanitizeLabel
} from "./discord-security.ts";
import { handleIgnUpdate, requireLinkedActor, type VerifyReply } from "./discord-verify.ts";
import { parseCustomPlatforms, resolvePreset } from "./presets.ts";
import type { RoomCommand } from "./room-do.ts";
import { canManageRoom } from "./state.ts";
import {
  MAX_CHANNEL,
  TRAIN_DURATION_PRESETS,
  START_DELAY_PRESETS,
  type DiscordInteraction,
  type Env,
  type RoomState,
  type UserRef
} from "./types.ts";
import { extractWebRoomCode, lookupDirectoryEntry, resolveLeaderTarget } from "./web-api.ts";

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

export function modalDelay(interaction: DiscordInteraction): number | null {
  const raw = interaction.data?.components?.find(row => row.component?.custom_id === "start")?.component?.values?.[0];
  return raw ? START_DELAY_PRESETS.find(minutes => String(minutes) === raw) ?? null : 0;
}

export async function handleModalSubmit(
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
    const delay = modalDelay(interaction);
    if (delay === null) return ephemeralReply("Choose a listed start time or leave it blank.");
    const rawIgn = extractModalField(interaction, "ign").trim();
    const target = parsed.arg ? await fetchRoomState(getRoomStubForId(env, interaction.guild_id, interaction.channel_id, parsed.arg)) : null;
    if (parsed.arg && (!target || target.roomId !== parsed.arg || target.status !== "active")) return ephemeralReply("This queue has ended.");
    const choices = interaction.data?.components?.find(c => c.component?.custom_id === "platforms")?.component?.values;
    const preferredSpots = target ? joinPreferences(choices ?? [], target) : undefined;
    if (target && (!rawIgn || !preferredSpots)) return ephemeralReply("Click + Join Queue again. Enter your IGN and choose specific platforms or Any by itself.");
    const world = target?.world ?? parseWorldInput(extractModalField(interaction, "world"));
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
        preferredSpots: preferredSpots ?? undefined,
        ...(delay ? { availableAt: Date.now() + delay * 60_000 } : {}),
        actor: linked
      }).catch(() => null);
      if (joinRes?.ok) {
        const content = `${linkReply.content}\n${joinRes.reply}`;
        const fresh = await fetchRoomState(roomStub).catch(() => null);
        const entry = fresh?.queue.find(q => q.user.id === linked.id);
        if (fresh && fresh.roomId === autoJoinRoomId && entry) {
          const panel = buildQueuePreferencePayload(fresh, content, entry.preferredSpots, undefined, Date.now(), linked.id);
          return { content: panel.content, components: [...panel.components, ...(linkReply.components ?? [])].slice(0, 5) };
        }
        return { ...linkReply, content };
      }
      return { ...linkReply, content: `${linkReply.content}\nCouldn’t join the queue. ${joinRes?.reply ?? "Please try again."}` };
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

  if (parsed.action === "manager_redeem" && parsed.roomId !== "launcher") {
    const stub = getRoomStubForId(env, interaction.guild_id, interaction.channel_id, parsed.roomId);
    const state = await fetchRoomState(stub);
    if (!state || state.roomId !== parsed.roomId) return ephemeralReply("That queue has ended.");
    const result = await managerAccess(stub, state, env.DISCORD_BOT_TOKEN, parsed.action,
      actor, false, extractModalField(interaction, "code"), actor.id);
    if (!result.ok || !result.state) return ephemeralReply(result.reply);
    const viewer = (await requireLinkedActor(actor, env, interaction.guild_id)) ?? actor;
    const limited = !canManageRoom(result.state, viewer, hasModPermission(interaction.member?.permissions));
    return Response.json({ type: 4, data: buildLeaderToolsPayload(result.state, limited, viewer) });
  }
  let linkedActor = await requireLinkedActor(actor, env, interaction.guild_id);
  if (!linkedActor && ["addign_modal", "editch_modal", "editspots_modal"].includes(parsed.action)) {
    const state = await fetchRoomState(getRoomStubForId(env, interaction.guild_id, interaction.channel_id, parsed.roomId));
    if (!state || state.roomId !== parsed.roomId || state.status !== "active") return ephemeralReply("That queue has ended.");
    if (!discordManager(state, actor.id)) return managerEntryReply(parsed.roomId, true);
    linkedActor = actor;
  }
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
    const selection = interaction.data?.components?.find(row => row.component?.custom_id === "train")?.component;
    const delay = modalDelay(interaction);
    if (delay === null) return ephemeralReply("Choose a listed start time or leave it blank.");
    const availableAt = delay ? Date.now() + delay * 60_000 : undefined;
    const rawTrain = selection?.values?.[0];
    const trainMinutes = TRAIN_DURATION_PRESETS.find(minutes => String(minutes) === rawTrain);
    if (rawTrain && !trainMinutes) return ephemeralReply("Choose a listed training duration or leave it blank.");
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
      if (!canOperate(current, linkedActor, isMod)) {
        return "Only the current Leader or a Mod can add in-game players.";
      }

      const target = parseGuestSpotInput(rawSpot, current.spots);
      if ("error" in target) return target.error;
      let { spotIndex, preferredSpots } = target;
      let queuedNote = "";
      const wanted = spotIndex === null ? undefined : current.spots[spotIndex];
      if (wanted && (availableAt || wanted.occupant || wanted.pendingOffer)) {
        if (!availableAt) queuedNote = ` **${wanted.index + 1} · ${wanted.label}** is taken, so they're queued for it.`;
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
        ...(availableAt && spotIndex === null ? { availableAt } : {}),
        ...(trainMinutes ? { trainMinutes } : {}),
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
      const saved = res.state?.queue.find(q => (q.user.ign || q.user.name).toLowerCase() === resolvedIgn.toLowerCase());
      const start = !availableAt ? "" : saved?.availableAt === availableAt
        ? ` Available from <t:${Math.floor(availableAt / 1000)}:f>.`
        : " Their existing availability was kept.";
      const reply = `${res.reply}${queuedNote}${start}`;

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
    if (wantsSave && current.mapSlug !== "custom" && canManageRoom(current, linkedActor, hasModPermission(interaction.member?.permissions))) {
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

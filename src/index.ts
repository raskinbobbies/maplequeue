import { joinFields, joinPreferences } from "./format/modals.ts";
import { selfSeatOptions } from "./format/panels.ts";
import { selectRow, startDelayOptions } from "./format/shared.ts";
import { managerAccess, canOperate, discordManager } from "./managers.ts";
import type {
  DiscordInteraction,
  Env,
  PresetSpot,
  RoomState,
  UserRef,
  World
} from "./types.ts";
import { DISCORD_EPHEMERAL, MAX_CHANNEL, MAX_SPOTS, START_DELAY_PRESETS } from "./types.ts";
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
  verifyDiscordSignature
} from "./discord-security.ts";
import {
  buildAddGuestModal,
  buildAttachWebModal,
  buildEditChannelModal,
  buildEditSpotsModal,
  buildLauncherOpenModal,
  buildDiscordHelpText,
  buildLinkIgnModal,
  buildLeaveChoicePayload,
  buildPlayerListPayload,
  buildPlayerPanelPayload,
  buildManagePanelPayload,
  buildQueuePreferencePayload,
  buildEtaPanelPayload,
  buildLeaderRequestPayload,
  buildLeaderToolsPayload,
  buildPassIgnModal,
  TYPE_IGN_VALUE
} from "./format.ts";
import { canManageRoom, findVerifiedTwin, resolveRealRoomUserId } from "./state.ts";
import { createDiscordClient, DiscordApiError } from "./discord-api.ts";
import { isVerifiedOwner } from "./verify.ts";
import {
  EDITOR_TOKEN_TTL_MS,
  editorHeaders,
  renderEditorErrorHtml,
  renderVisualPinEditorHtml,
  signEditorToken,
  verifyEditorToken
} from "./editor.ts";
import {
  extractWebRoomCode,
  handleWebApiRequest,
  lookupVerifiedIgn,
  releaseAllVerifiedIgnsForOwner,
  resolveLeaderTarget
} from "./web-api.ts";
import type { RoomCommand } from "./room-do.ts";
import {
  attachWebRoomToDiscord,
  buildSignedDiscordWebLink,
  deferredEphemeralReply,
  deleteUserProfile,
  ephemeralReply,
  extractActor,
  fetchMapTemplate,
  fetchRoomState,
  fetchUserProfile,
  getOptionValue,
  getRoomStub,
  getRoomStubForId,
  getSubcommand,
  ignRequiredReply,
  managerEntryReply,
  parseWorldInput,
  repostStickyLauncher,
  saveMapTemplate,
  sendRoomCommand
} from "./discord-helpers.ts";
import {
  SYNC_PASS_NOTE,
  handleIgnUpdate,
  handleVerifyButton,
  handoffForVerifiedActor,
  keepInstructions,
  requireLinkedActor,
  respondVerify,
  startDiscordVerification,
  syncPassRows,
  type VerifyReply
} from "./discord-verify.ts";
import { handleModalSubmit, modalDelay } from "./discord-modals.ts";

export { MapRoomDO } from "./room-do.ts";

// No IGN is needed for delegated controls. Personal actions retain the normal identity checks.
const MANAGER_COMPONENTS = new Set([
  "leader_tools", "lt_back", "lt_players", "lt_eta", "mp_pick", "mp_more", "mp_back",
  "mp_start", "mp_delay", "mp_seat", "mp_hand", "mp_queue", "mp_eta", "mp_off", "mp_unoffer", "mp_remove",
  "eta_menu", "eta_pick", "eta_set", "editch", "editspots", "editspots_text", "addign",
  "seat_to", "offer_to", "fill_named", "next_named", "fill", "fill_next", "claim", "rmseat", "rmq"
]);

/** Component actions whose first step is reading the live room state. */
const STATE_PANEL_ACTIONS = new Set([
  "join", "join_pick", "edit_queue", "seat_menu", "cover_menu", "cover_pick", "open_web", "leader_tools", "lt_back", "lt_players", "lt_eta", "lt_manage",
  "manage_players", "move_menu", "remove_menu", "mp_back", "move_back", "manage",
  "manage_back", "eta_menu", "eta_pick", "eta_set", "editch", "editspots", "editspots_text", "addign",
  "mp_pick", "mp_more", "assign_user"
]);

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
    const rawWorld = String(getOptionValue(sub.options, "world") ?? linkedCreator.world ?? "Windia");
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

  // Always allow linking/verifying IGN and leaving a queue/spot even before linking an IGN
  if (parsed.roomId === "launcher" && parsed.action === "ign") {
    return Response.json(buildLinkIgnModal(parsed.arg));
  }

  if (parsed.roomId === "launcher" && parsed.action === "verify") {
    const guildId = interaction.guild_id;
    const channelId = interaction.channel_id;
    const profile = await fetchUserProfile(env, guildId, actor.id);
    if (!profile || !profile.ign) {
      return Response.json(buildLinkIgnModal());
    }
    const changeIgnBtn = { type: 2, style: 2, label: "Change IGN", custom_id: buildCustomId("launcher", "ign") };
    const ownerId = `discord:${actor.id}`;
    const existingVerified = await lookupVerifiedIgn(env, profile.ign, profile.world);
    if (isVerifiedOwner(existingVerified, ownerId)) {
      const rows = (await syncPassRows(env, actor.id, profile.ign, profile.world)) as Array<{
        type: number;
        components: unknown[];
      }>;
      rows[0]!.components.push(changeIgnBtn);
      return ephemeralReply(
        `**${profile.ign}** (${profile.world}) is already **✓ Verified** and locked to your Discord account!${SYNC_PASS_NOTE}`,
        rows
      );
    }
    if (!env.CLASSICRANK_API_KEY?.trim()) {
      return ephemeralReply(
        `Automated IGN verification for **${profile.ign}** (${profile.world}) is temporarily unavailable. You can still use MapleQueue normally with your linked IGN.`,
        [{ type: 1, components: [changeIgnBtn] }]
      );
    }
    return respondVerify(
      interaction,
      env,
      ctx,
      () => startDiscordVerification(env, guildId, channelId, interaction.id, actor, profile),
      false
    );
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

  if (parsed.action === "manager_enter") {
    return Response.json({ type: 9, data: {
      title: "Enter Manager Code", custom_id: buildCustomId(parsed.roomId, "manager_redeem"),
      components: [{ type: 18, label: "Private code from the Party Leader", component: {
        type: 4, style: 1, custom_id: "code", required: true, max_length: 64
      } }]
    } });
  }
  let linkedActor = await requireLinkedActor(actor, env, interaction.guild_id);
  if (!linkedActor && parsed.roomId !== "launcher" && MANAGER_COMPONENTS.has(parsed.action)) {
    const active = await panelState().catch(() => null);
    if (active && active.roomId === parsed.roomId && discordManager(active, actor.id)) linkedActor = actor;
    else if (parsed.action === "leader_tools" || (active?.roomId === parsed.roomId &&
      active.status === "active" && (!sourceMessageId || sourceMessageId !== active.messageId))) {
      return managerEntryReply(parsed.roomId, parsed.action !== "leader_tools");
    }
  }
  if (!linkedActor) {
    const autoJoinRoomId =
      parsed.roomId !== "launcher" && parsed.action === "join" ? parsed.roomId : undefined;
    if (autoJoinRoomId) {
      const state = await panelState();
      if (!state || state.roomId !== autoJoinRoomId || state.status !== "active" ||
          (sourceMessageId && state.messageId && state.messageId !== sourceMessageId)) return ephemeralReply("That board is no longer active.");
      return Response.json(buildLinkIgnModal(autoJoinRoomId, state));
    }
    return ignRequiredReply();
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
      return Response.json(buildLauncherOpenModal(preset, linkedActor.world));
    }
    if (parsed.action === "custom") {
      return Response.json(buildLauncherOpenModal(null, linkedActor.world));
    }
    if (parsed.action === "attach") {
      return Response.json(buildAttachWebModal());
    }
    return ephemeralReply("Unknown action.");
  }

  if (
    parsed.action === "pick" ||
    parsed.action === "custom" ||
    parsed.action === "ign" ||
    parsed.action === "verify" ||
    parsed.action === "attach"
  ) {
    return ephemeralReply("Invalid button payload.");
  }

  if (parsed.action === "manager_share" || parsed.action === "manager_rotate" || parsed.action === "manager_revoke") {
    const state = await panelState();
    if (!state || state.roomId !== parsed.roomId) return ephemeralReply("That queue has ended.");
    const result = await managerAccess(stub, state, env.DISCORD_BOT_TOKEN, parsed.action, linkedActor, isMod);
    if (!result.ok) return ephemeralReply(result.reply);
    const panel = (content: string, components: unknown[]) => parsed.action === "manager_share"
      ? ephemeralReply(content, components)
      : Response.json({ type: 7, data: { content, components, allowed_mentions: { parse: [] } } });
    if (!result.managerCode) return panel(result.reply, []);
    return panel("Private Manager Code: `" + result.managerCode +
      "`\nShare privately. Anyone with this code can manage players and platforms. Replacing or disabling it revokes all managers.", [
      { type: 1, components: [
        { type: 2, style: 2, label: "Replace Code", custom_id: buildCustomId(state.roomId, "manager_rotate") },
        { type: 2, style: 4, label: "Disable Code", custom_id: buildCustomId(state.roomId, "manager_revoke") }
      ] }
    ]);
  }

  if (parsed.action === "leader_tools" || parsed.action === "lt_back") {
    const fromBoard = parsed.action === "leader_tools";
    const state = await panelState();
    if (
      !state ||
      state.status !== "active" ||
      state.roomId !== parsed.roomId ||
      (fromBoard && sourceMessageId && state.messageId && state.messageId !== sourceMessageId)
    ) {
      return ephemeralReply("That map queue is no longer active.");
    }
    if (!canOperate(state, linkedActor, isMod)) {
      return Response.json({ type: fromBoard ? 4 : 7, data: buildLeaderRequestPayload(state, linkedActor) });
    }
    return Response.json({ type: fromBoard ? 4 : 7, data: buildLeaderToolsPayload(state, !canManageRoom(state, linkedActor, isMod), linkedActor) });
  }

  // Old posted boards and ephemerals still send the move/remove ids
  const opensPlayerList = ["manage_players", "move_menu", "remove_menu"].includes(parsed.action);
  const fromLeaderToolsPlayers = parsed.action === "lt_players" || parsed.action === "mp_back";
  if (opensPlayerList || fromLeaderToolsPlayers || parsed.action === "move_back") {
    const state = await panelState();
    if (
      !state ||
      state.status !== "active" ||
      state.roomId !== parsed.roomId ||
      (opensPlayerList && sourceMessageId && state.messageId && state.messageId !== sourceMessageId)
    ) {
      return ephemeralReply("That map queue is no longer active.");
    }
    if (!canOperate(state, linkedActor, isMod)) {
      return ephemeralReply("Only the current Leader or a Mod can manage players.");
    }
    return Response.json({
      type: opensPlayerList ? 4 : 7,
      data: buildPlayerListPayload(state, { showBack: fromLeaderToolsPlayers })
    });
  }

  if (parsed.action === "manage" || parsed.action === "manage_back" || parsed.action === "lt_manage") {
    const fromBoard = parsed.action === "manage";
    const state = await panelState();
    if (
      !state ||
      state.status !== "active" ||
      state.roomId !== parsed.roomId ||
      (fromBoard && sourceMessageId && state.messageId && state.messageId !== sourceMessageId)
    ) {
      return ephemeralReply("That map queue is no longer active.");
    }
    if (!canManageRoom(state, linkedActor, isMod)) {
      return Response.json({ type: fromBoard ? 4 : 7, data: buildLeaderRequestPayload(state, linkedActor) });
    }
    const verifyPass = await handoffForVerifiedActor(env, interaction.guild_id, linkedActor);
    const webUrl = await buildSignedDiscordWebLink(env, state, linkedActor, isMod, verifyPass).catch(
      () => undefined
    );
    return Response.json({
      type: fromBoard ? 4 : 7,
      data: buildManagePanelPayload(state, { isMod, actor: linkedActor, webUrl, showBack: !fromBoard })
    });
  }

  if (
    parsed.action === "eta_menu" ||
    parsed.action === "lt_eta" ||
    parsed.action === "eta_pick" ||
    parsed.action === "eta_set"
  ) {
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

    const manager = isActive(state) && canOperate(state, linkedActor, isMod);
    const panel = isActive(state)
      ? buildEtaPanelPayload(state, linkedActor, manager, selected, { showBack: !fromBoard && manager })
      : "That map queue is no longer active.";
    if (fromBoard) {
      return typeof panel === "string" ? ephemeralReply(panel) : Response.json({ type: 4, data: panel });
    }
    if (typeof panel === "string") {
      if (isActive(state) && manager) {
        const hub = buildLeaderToolsPayload(state, !canManageRoom(state, linkedActor, isMod), linkedActor);
        return Response.json({
          type: 7,
          data: { ...hub, content: `${notice || panel}\n\n${hub.content}` }
        });
      }
      return Response.json({
        type: 7,
        data: { flags: DISCORD_EPHEMERAL, content: notice || panel, allowed_mentions: { parse: [] }, components: [] }
      });
    }
    return Response.json({
      type: 7,
      data: { ...panel, content: notice ? `${notice}\n\n${panel.content}` : panel.content }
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
    if (!canOperate(state, linkedActor, isMod)) {
      return ephemeralReply("Only the current Leader or a Mod can manage players.");
    }
    const selected = interaction.data?.values?.[0];
    if (!selected) return ephemeralReply("No player selected.");
    const subPanel = buildPlayerPanelPayload(state, resolveRealRoomUserId(state, selected), !canManageRoom(state, linkedActor, isMod));
    if (!subPanel) return ephemeralReply("That player is no longer in this room.");
    return Response.json({ type: 7, data: subPanel });
  }

  if (parsed.action === "mp_start" && parsed.arg) {
    const state = await panelState();
    if (!state || state.roomId !== parsed.roomId || !canOperate(state, linkedActor, isMod)) return ephemeralReply("Open Party Tools again.");
    const guest = state.queue.find(q => q.user.id === parsed.arg && q.user.id.startsWith("guest_"));
    if (!guest) return ephemeralReply("That guest is no longer waiting.");
    return ephemeralReply(`When can **${guest.user.ign || guest.user.name}** start?`, [
      selectRow(buildCustomId(state.roomId, "mp_delay", parsed.arg), "Choose a start time", [
        { label: "Ready now / Clear start time", value: "now" }, ...startDelayOptions()
      ])
    ]);
  }

  if (["mp_delay", "mp_seat", "mp_hand", "mp_queue", "mp_eta", "mp_off", "mp_unoffer", "mp_lead", "mp_remove"].includes(parsed.action)) {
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
    const allowEarly = (parsed.action === "mp_seat" || parsed.action === "mp_hand") && Boolean(value?.startsWith("early_"));
    const index = allowEarly ? value?.slice(6) : value;
    const spotIndex = index !== undefined && /^\d+$/.test(index) ? Number(index) : null;
    let cmd: RoomCommand;
    if (parsed.action === "mp_delay") {
      const delay = START_DELAY_PRESETS.find(m => String(m) === value);
      if (!delay && value !== "now") return ephemeralReply("Choose a listed start time.");
      cmd = { type: "set_guest_train", ...base, availableAt: delay ? Date.now() + delay * 60_000 : null };
    } else if (parsed.action === "mp_eta") {
      if (spotIndex === null) return ephemeralReply("Invalid leave time selection.");
      // The room resolves the player's seat in the same step as the write
      cmd = { type: "set_eta", ...base, minutes: spotIndex };
    } else if (parsed.action === "mp_seat") {
      if (spotIndex === null) return ephemeralReply("Invalid spot selection.");
      cmd = { type: "seat_move", spotIndex, allowEarly, ...base };
    } else if (parsed.action === "mp_hand") {
      // Only waitlisted players can be offered a spot; the room rejects anyone else
      if (spotIndex === null) return ephemeralReply("Invalid spot selection.");
      cmd = { type: "fill", spotIndex, allowEarly, ...base };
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
      state && state.status === "active" && canOperate(state, linkedActor, isMod)
        ? (buildPlayerPanelPayload(state, resolveRealRoomUserId(state, targetUserId), !canManageRoom(state, linkedActor, isMod)) ??
          buildPlayerListPayload(state, { showBack: true }))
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
    if (!canOperate(state, linkedActor, isMod)) {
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
    if (!canOperate(state, linkedActor, isMod)) {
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
    if (!canOperate(state, linkedActor, isMod)) {
      return ephemeralReply("Only the current Leader or a Mod can edit platform spots.");
    }
    return Response.json(buildEditSpotsModal(state, canManageRoom(state, linkedActor, isMod)));
  }

  if (parsed.action === "addign") {
    const state = await panelState();
    if (!state || state.status !== "active" || state.roomId !== parsed.roomId) {
      return ephemeralReply("That map queue is no longer active.");
    }
    if (!canOperate(state, linkedActor, isMod)) {
      return ephemeralReply("Only the current Leader or a Mod can add in-game players.");
    }
    return Response.json(buildAddGuestModal(state));
  }

  if (parsed.action === "join" || parsed.action === "join_pick" || parsed.action === "edit_queue") {
    let state = await panelState();
    if (!state || state.status !== "active" || state.roomId !== parsed.roomId ||
        (parsed.action === "join" && sourceMessageId && state.messageId && sourceMessageId !== state.messageId)) {
      return ephemeralReply("That board is no longer active.");
    }
    let notice = "You’re already queued.";
    const waiting = state.queue.some(q => q.user.id === actor.id);
    if (!waiting && parsed.action === "join") {
      if (state.spots.some(s => s.pendingOffer?.user.id === actor.id)) return ephemeralReply("You already have an offer. Claim or decline it first.");
      return Response.json({ type: 9, data: {
        custom_id: buildCustomId(state.roomId, "join_pick"), title: "Join Queue",
        components: joinFields(state, actor.id)
      } });
    }
    if (!waiting && parsed.action === "join_pick") {
      const delay = modalDelay(interaction);
      if (delay === null) return ephemeralReply("Choose a listed start time or leave it blank.");
      const choices = interaction.data?.components?.find(c => c.component?.custom_id === "platforms")?.component?.values;
      const preferredSpots = joinPreferences(choices ?? interaction.data?.values ?? [], state);
      if (!preferredSpots) return ephemeralReply("Choose Any by itself or select specific platforms.");
      const res = await sendRoomCommand(stub, { type: "join", interactionId: interaction.id,
        roomId: parsed.roomId, preferredSpots, actor: linkedActor,
        ...(delay ? { availableAt: Date.now() + delay * 60_000 } : {}) });
      if (!res.ok) return ephemeralReply(res.reply);
      notice = res.reply;
      state = await fetchRoomState(stub).catch(() => null);
    }
    const inQueue = state?.queue.find((q) => q.user.id === linkedActor.id);
    if (state && state.status === "active" && state.roomId === parsed.roomId && inQueue) {
      const verifyPass = await handoffForVerifiedActor(env, interaction.guild_id, linkedActor);
      const webUrl = await buildSignedDiscordWebLink(env, state, linkedActor, isMod, verifyPass).catch(
        () => undefined
      );
      return Response.json({
        type: parsed.action === "join_pick" && interaction.type === 3 ? 7 : 4,
        data: buildQueuePreferencePayload(
          state,
          `${notice}\nOptional start time keeps your rank. Offer Next skips you until then.`,
          inQueue.preferredSpots,
          webUrl,
          Date.now(),
          linkedActor.id
        )
      });
    }
    return ephemeralReply(waiting || parsed.action === "join_pick" ? notice : "You are no longer queued.");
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

  if (parsed.action === "qstart") {
    const raw = interaction.data?.values?.[0];
    const delay = START_DELAY_PRESETS.find(minutes => String(minutes) === raw);
    if (!delay && raw !== "now") return ephemeralReply("Choose a start time from the menu.");
    const availableAt = delay ? Date.now() + delay * 60_000 : null;
    const res = await sendRoomCommand(stub, {
      type: "set_pref", interactionId: interaction.id, roomId: parsed.roomId,
      actorId: linkedActor.id, availableAt
    });
    return ephemeralReply(res.ok && availableAt
      ? `Available from <t:${Math.floor(availableAt / 1000)}:f>. Your queue position is unchanged.`
      : res.reply);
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

  if (parsed.action === "seat_menu" || parsed.action === "cover_menu") {
    const state = await panelState();
    if (!state || state.roomId !== parsed.roomId || state.status !== "active") return ephemeralReply("This room is closed.");
    const self = parsed.action === "seat_menu";
    const spots = self ? selfSeatOptions(state) : state.spots.filter(s => !s.pendingOffer);
    if (!spots.length) return ephemeralReply("No available platforms right now.");
    return ephemeralReply(self ? "Choose a free platform to take your seat." : "Choose a platform, then confirm the @here ping.", [
      selectRow(buildCustomId(state.roomId, self ? "seat_pick" : "cover_pick"), "Choose platform",
        spots.map(s => ({ label: `${s.index + 1} · ${s.label}`, value: String(s.index) })))
    ]);
  }
  if (parsed.action === "seat_pick") {
    const spotIndex = Number(interaction.data?.values?.[0]);
    if (!Number.isInteger(spotIndex)) return ephemeralReply("Choose a platform first.");
    const res = await sendRoomCommand(stub, { type: "seat_self", roomId: parsed.roomId,
      interactionId: interaction.id, spotIndex, actor: linkedActor, isMod });
    return ephemeralReply(res.reply);
  }
  if (parsed.action === "cover_pick" || parsed.action === "cover") {
    const state = await panelState();
    const spot = state?.spots[Number(parsed.arg ?? interaction.data?.values?.[0])];
    if (!state || state.roomId !== parsed.roomId || !spot || spot.pendingOffer) return ephemeralReply("That platform is unavailable.");
    return ephemeralReply(`Request cover for **${spot.label}** in this Discord thread?`, [
      { type: 1, components: [{ type: 2, style: 4, label: "Ping @here", custom_id: buildCustomId(state.roomId, "ping_cover", spot.index) }] }
    ]);
  }
  if (parsed.action === "ping_cover") {
    const res = await sendRoomCommand(stub, { type: "request_cover", interactionId: interaction.id,
      roomId: parsed.roomId, spotIndex: Number(parsed.arg), actor: linkedActor });
    return Response.json({ type: 7, data: { content: res.reply, components: [], allowed_mentions: { parse: [] } } });
  }

  if (["fill", "fill_next", "claim", "fill_named", "next_named"].includes(parsed.action)) {
    const [index, ...expected] = (parsed.arg ?? "").split("_");
    const spotIndex = Number(index);
    const res = await sendRoomCommand(stub, {
      type: parsed.action === "claim" ? "claim" : "fill",
      interactionId: interaction.id,
      roomId: parsed.roomId,
      sourceMessageId,
      spotIndex,
      ...(parsed.action === "fill_next" || parsed.action === "next_named" ? { allowOccupied: true } : {}),
      ...(expected.length ? { expectedNext: expected.join("_") } : {}),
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
  const actor = await editorActor(env, payload.g, payload.u);
  if (!canOperate(state, actor, payload.m === 1)) {
    return new Response(
      renderEditorErrorHtml(
        "Leader or Mod Required",
        "Leadership has changed — only the current Party Leader or a Mod can edit spots."
      ),
      { status: 403, headers: editorHeaders() }
    );
  }

  return new Response(renderVisualPinEditorHtml(state, token, canManageRoom(state, actor, payload.m === 1)), {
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
  if (!canOperate(current, actor, payload.m === 1)) {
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
  if (body.saveDefault && current.mapSlug !== "custom" && canManageRoom(current, actor, payload.m === 1)) {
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
          if (parseCustomId(interaction.data?.custom_id)?.action === "join_pick") {
            return await handleComponent(interaction, env, url.origin, ctx);
          }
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

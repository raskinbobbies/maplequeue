import { eligibleWaiters, firstReadyWaiter } from "../state/shared.ts";
import { buildCustomId, isGuestUserId, truncateCodePoints } from "../discord-security.ts";
import { MAP_PRESETS } from "../presets.ts";
import { formatTrainDuration, isLeaderPlayer, opaqueRoomUserId } from "../state.ts";
import { DISCORD_IS_COMPONENTS_V2, type RoomState, type Spot } from "../types.ts";
import { buildWebRoomUrl } from "../web-api.ts";
import {
  ACCENT_ACTIVE,
  ACCENT_CLOSED,
  countComponents,
  formatBoardUser,
  formatLeaderHeader,
  formatSpotNote,
  type BoardPayloadOptions,
  type DiscordComponent,
  type DiscordMessagePayload
} from "./shared.ts";

/** Discord's cap on the combined text of a Components V2 message. */
const MAX_BOARD_TEXT = 4000;
const WAITER_LIMITS = [3, 2, 1, 0];

function textLength(value: unknown): number {
  if (Array.isArray(value)) return value.reduce<number>((n, v) => n + textLength(v), 0);
  if (!value || typeof value !== "object") return 0;
  const node = value as Record<string, unknown>;
  const own = node.type === 10 && typeof node.content === "string" ? node.content.length : 0;
  return own + textLength(node.components) + textLength(node.accessory);
}

export function buildBoardPayload(
  state: RoomState,
  opts: BoardPayloadOptions = {},
  now = Date.now()
): DiscordMessagePayload {
  let payload!: DiscordMessagePayload;
  for (const spotLimit of WAITER_LIMITS) {
    payload = renderBoard(state, opts, spotLimit, now);
    if (textLength(payload.components) <= MAX_BOARD_TEXT) break;
  }
  return payload;
}

// The room alarm refreshes future countdowns. Once due, Discord keeps elapsed
// time live even when the room is idle and the alarm has stopped.
function boardTime(at: number, now: number): string {
  const seconds = Math.floor(at / 1000);
  const remaining = at > now ? formatTrainDuration((at - now) / 60_000) : `<t:${seconds}:R>`;
  return `<t:${seconds}:t> (${remaining})`;
}

function renderBoard(
  state: RoomState,
  opts: BoardPayloadOptions,
  spotLimit: number,
  now: number
): DiscordMessagePayload {
  const activeCount = state.spots.filter((s) => s.occupant !== null).length;
  const openCount = state.spots.length - activeCount;
  const statusTag =
    state.status === "closed"
      ? "Closed"
      : openCount > 0
        ? `${openCount} open`
        : "Full party";
  const leaderDisplay = formatLeaderHeader(state);
  const claim = state.status === "active" ? state.pendingLeaderClaim : null;
  const claimLine = claim
    ? `\n⏳ **${claim.requester.ign || claim.requester.name}** requested Leadership — transfers <t:${Math.floor(claim.expiresAt / 1000)}:R> unless Leader clicks **Keep Leader**.`
    : "";
  // A spot already offered to someone isn't an opening for anyone else
  const leaveTimes =
    state.status === "active" && openCount === 0
      ? state.spots.flatMap((s) => (s.occupant && !s.pendingOffer && s.leavingAt != null ? [s.leavingAt] : []))
      : [];
  const nextOpening = leaveTimes.length ? ` · est. opening ${boardTime(Math.min(...leaveTimes), now)}` : "";
  const containerChildren: DiscordComponent[] = [];
  const attachments: Array<{ id: string | number; filename?: string }> = [];
  if (opts.attachmentFilename) {
    attachments.push({ id: 0, filename: opts.attachmentFilename });
    containerChildren.push({
      type: 12, // MediaGallery
      items: [
        {
          media: { url: `attachment://${opts.attachmentFilename}` },
          description: `${state.mapName} Ch. ${state.ch} (${activeCount}/${state.spots.length} active)`
        }
      ]
    });
  } else if (opts.keepAttachmentId && opts.keepAttachmentFilename) {
    attachments.push({ id: opts.keepAttachmentId, filename: opts.keepAttachmentFilename });
    containerChildren.push({
      type: 12, // MediaGallery
      items: [
        {
          media: { url: `attachment://${opts.keepAttachmentFilename}` },
          description: `${state.mapName} Ch. ${state.ch} (${activeCount}/${state.spots.length} active)`
        }
      ]
    });
  }

  const eligible = (spot: Spot) => eligibleWaiters(state, spot.index);
  const interactiveSpotRows =
    state.status === "active"
      ? state.spots.filter((s) => Boolean(s.pendingOffer) || eligible(s).length).length
      : 0;
  // Keep worst-case 8-open-spot custom boards safely within Discord's 40-component cap
  const includeDividers = interactiveSpotRows < 7;

  if (includeDividers && containerChildren.length > 0) {
    containerChildren.push({ type: 14, divider: true, spacing: 1 }); // Separator
  }

  // Angle brackets stop Discord from unfurling a link preview
  const boardInfo = [
    `## ${state.mapName} · Ch. ${state.ch} · ${state.world}`,
    ...(state.webCode ? [`Share room · <${buildWebRoomUrl(state.webCode)}>`] : []),
    `${activeCount}/${state.spots.length} active · **${statusTag}**${nextOpening}`,
    `👑 Leader: ${leaderDisplay}`
  ];
  if (claimLine) boardInfo.push(claimLine.trimStart());
  let occupiedBuffer: string[] = [boardInfo.join("\n")];
  const flushOccupied = () => {
    if (occupiedBuffer.length > 0) {
      containerChildren.push({
        type: 10,
        content: occupiedBuffer.join("\n")
      });
      occupiedBuffer = [];
    }
  };

  const claimSection = (spotIndex: number, content: string): DiscordComponent => ({
    type: 9, // Section
    components: [{ type: 10, content }],
    accessory: {
      type: 2, // Button
      style: 3, // Success (green)
      label: "✓ Claim Spot",
      custom_id: buildCustomId(state.roomId, "claim", spotIndex)
    }
  });

  const waiterLine = (rank: number, entry: RoomState["queue"][number]): string => {
    const start = entry.availableAt && state.status === "active"
      ? entry.availableAt > now ? ` · From <t:${Math.floor(entry.availableAt / 1000)}:f>` : " · Ready now"
      : "";
    const train = entry.trainMinutes ? ` · ${formatTrainDuration(entry.trainMinutes)}` : "";
    const since =
      state.status === "active" ? ` · <t:${Math.floor(entry.joinedAt / 1000)}:R>` : "";
    return `\`#${rank}\` ${formatBoardUser(entry.user)}${start}${train}${since}`;
  };
  for (const spot of state.spots) {
    const waiters = eligible(spot);
    const first = firstReadyWaiter(state, spot.index, now)?.user;
    const lines = waiters.slice(0, spotLimit).map((entry, i) =>
      `> ↳ ${waiterLine(i + 1, entry)}${entry.preferredSpots?.length ? "" : " · Any"}`);
    if (waiters.length > spotLimit) lines.push(`> ↳ _+${waiters.length - spotLimit} waiting_`);
    const queueLine = lines.join("\n");
    const directSeat = first && !spot.occupant && isGuestUserId(first.id) &&
      !state.spots.some(s => s.occupant?.id === first.id);
    const nextButton = first ? {
      type: 2, style: spot.occupant ? 2 : 1,
      label: truncateCodePoints(`${directSeat ? "Seat" : "Offer to"} ${first.ign || first.name}`, 80),
      custom_id: buildCustomId(state.roomId, spot.occupant ? "next_named" : "fill_named",
        `${spot.index}_${opaqueRoomUserId(state, first.id)}`)
    } : null;
    const noteLine = formatSpotNote(spot.note);
    if (spot.occupant) {
      const crown = isLeaderPlayer(state, spot.occupant) ? " 👑" : "";
      const since =
        spot.seatedAt !== null && state.status === "active"
          ? ` · <t:${Math.floor(spot.seatedAt / 1000)}:R>`
          : "";
      const leaving =
        spot.leavingAt != null && state.status === "active"
          ? ` · leave time ${boardTime(spot.leavingAt, now)}`
          : "";
      const seatedLine = `**${spot.index + 1} · ${spot.label}** — ${formatBoardUser(spot.occupant)}${crown}${since}${leaving}`;
      const offer = state.status === "active" ? spot.pendingOffer : null;
      const rest = noteLine + (queueLine ? `\n${queueLine}` : "");
      if (offer) {
        flushOccupied();
        containerChildren.push(
          claimSection(
            spot.index,
            `${seatedLine}\n↳ ⏳ Offered to ${formatBoardUser(offer.user)} · expires <t:${Math.floor(offer.expiresAt / 1000)}:R>${rest}`
          )
        );
      } else if (state.status === "active" && nextButton) {
        flushOccupied();
        containerChildren.push({
          type: 9, // Section
          components: [{ type: 10, content: seatedLine + rest }],
          accessory: nextButton
        });
      } else {
        occupiedBuffer.push(seatedLine + rest);
      }
    } else if (spot.pendingOffer && state.status === "active") {
      flushOccupied();
      containerChildren.push(
        claimSection(
          spot.index,
          `**${spot.index + 1} · ${spot.label}** — ⏳ ${formatBoardUser(spot.pendingOffer.user)} · expires <t:${Math.floor(spot.pendingOffer.expiresAt / 1000)}:R>` +
            noteLine +
            (queueLine ? `\n${queueLine}` : "")
        )
      );
    } else if (state.status === "active" && nextButton) {
      flushOccupied();
      containerChildren.push({
        type: 9, // Section
        components: [
          {
            type: 10,
            content:
              `**${spot.index + 1} · ${spot.label}** — 🟢 Open` +
              noteLine +
              (queueLine ? `\n${queueLine}` : "")
          }
        ],
        accessory: nextButton
      });
    } else if (state.status === "active") {
      occupiedBuffer.push(`**${spot.index + 1} · ${spot.label}** — 🟢 Open${noteLine}${queueLine ? `\n${queueLine}` : ""}`);
    } else {
      occupiedBuffer.push(`**${spot.index + 1} · ${spot.label}** — _Open_${noteLine}`);
    }
  }
  flushOccupied();

  if (includeDividers) {
    containerChildren.push({ type: 14, divider: true, spacing: 1 });
  }

  const summaryText =
    state.queue.length > 0
      ? `**Queued (${state.queue.length})** · ranks by platform · _Unofficial fan tool · Data & avatars by [ClassicRank](<https://classicrank.com>)_`
      : state.status === "active"
        ? "_No one queued — click + Join Queue below · Data & avatars by [ClassicRank](<https://classicrank.com>)_"
        : "_None_";
  const footerText = summaryText;

  containerChildren.push({
    type: 10,
    content: footerText
  });

  if (state.status === "active") {
    const contextButton: DiscordComponent = !state.leaderId
      ? {
          type: 2,
          style: 2, // Secondary
          label: "👑 Claim Leader",
          custom_id: buildCustomId(state.roomId, "claim_leader")
        }
      : state.pendingLeaderClaim
        ? {
            type: 2,
            style: 3, // Success
            label: "✋ Keep Leader",
            custom_id: buildCustomId(state.roomId, "cancel_leader_claim")
          }
        : {
            type: 2,
            style: 2, // Secondary
            label: "? Help",
            custom_id: buildCustomId(state.roomId, "help")
          };

    containerChildren.push({
      type: 1, // ActionRow — single clean row (5 is Discord's row limit)
      components: [
        {
          type: 2,
          style: 3, // Success
          label: "+ Join Queue",
          custom_id: buildCustomId(state.roomId, "join")
        },
        {
          type: 2,
          style: 2, // Secondary
          label: "Leave",
          custom_id: buildCustomId(state.roomId, "leave")
        },
        {
          type: 2,
          style: 2, // Secondary
          label: "🌐 Open in Web",
          custom_id: buildCustomId(state.roomId, "open_web")
        },
        {
          type: 2,
          style: 1, // Primary
          label: "Party Tools",
          custom_id: buildCustomId(state.roomId, "leader_tools")
        },
        contextButton
      ]
    });
  } else {
    containerChildren.push({
      type: 10,
      content: "_This map queue has ended._"
    });
    if (state.status === "closed") {
      containerChildren.push({
        type: 1,
        components: [
          {
            type: 2,
            style: 2, // Secondary
            label: "Reopen Map",
            custom_id: buildCustomId(state.roomId, "reopen")
          }
        ]
      });
    }
  }

  // 8 spot Sections + map image lands at 41: fold the footer into the block above it,
  // a Section or a TextDisplay (the +1 is the Container itself)
  if (countComponents(containerChildren) + 1 > 40) {
    const footerAt = containerChildren.findIndex((c) => c.content === footerText);
    const above = containerChildren[footerAt - 1]!;
    const text = above.type === 9 ? (above.components as DiscordComponent[])[0]! : above;
    text.content = `${text.content}\n${footerText}`;
    containerChildren.splice(footerAt, 1);
  }

  const payload: DiscordMessagePayload = {
    flags: DISCORD_IS_COMPONENTS_V2,
    allowed_mentions: { parse: [] },
    components: [
      {
        type: 17, // Container
        accent_color: state.status === "active" ? ACCENT_ACTIVE : ACCENT_CLOSED,
        components: containerChildren
      }
    ]
  };

  if (opts.clearAttachments) {
    payload.attachments = [];
  } else if (attachments.length > 0) {
    payload.attachments = attachments;
  }

  return payload;
}

export function buildLauncherPayload(): DiscordMessagePayload {
  const options = MAP_PRESETS.slice(0, 25).map((p) => ({
    label: truncateCodePoints(p.name, 100),
    value: p.slug,
    description: truncateCodePoints(p.spots.map((s) => s.label).join(" · "), 100)
  }));

  return {
    flags: DISCORD_IS_COMPONENTS_V2,
    allowed_mentions: { parse: [] },
    components: [
      {
        type: 17, // Container
        accent_color: ACCENT_ACTIVE,
        components: [
          {
            type: 10, // TextDisplay
            content:
              "## MapleQueue — Party Launcher\n" +
              "Link your **Maple IGN** first, then pick a map below to open a live queue thread.\n" +
              "_Unofficial fan tool · Data & avatars by [ClassicRank](<https://classicrank.com>) · [Privacy](<https://maplelounge.app/privacy.html>)_"
          },
          { type: 14, divider: true, spacing: 1 },
          {
            type: 1, // ActionRow
            components: [
              {
                type: 3, // StringSelect
                custom_id: buildCustomId("launcher", "pick"),
                placeholder: "Select a Classic World map...",
                options
              }
            ]
          },
          {
            type: 1, // ActionRow
            components: [
              {
                type: 2, // Button
                style: 2, // Secondary
                label: "+ Custom Map",
                custom_id: buildCustomId("launcher", "custom")
              },
              {
                type: 2, // Button
                style: 2, // Secondary
                label: "Sync Web Room",
                custom_id: buildCustomId("launcher", "attach")
              },
              {
                type: 2, // Button
                style: 1, // Primary
                label: "Link Maple IGN",
                custom_id: buildCustomId("launcher", "ign")
              },
              {
                type: 2, // Button
                style: 2, // Secondary
                label: "? Help",
                custom_id: buildCustomId("launcher", "help")
              }
            ]
          }
        ]
      }
    ]
  };
}

/** Ephemeral quick-guide behind the "? Help" buttons. Button labels must match the cards. */
export function buildDiscordHelpText(): string {
  return [
    "## MapleQueue — Quick Guide",
    "**Join a queue**",
    "1. Click **+ Join Queue**. Enter your IGN if prompted and choose your platforms or Any.",
    "2. Set an optional **start time** to keep your rank while Offer Next skips you until then. Edit it in **Party Tools**. Ranks are per platform.",
    "3. Click **✓ Claim Spot** within **5 minutes** of an offer. If it expires, rejoin at the back.",
    "Use **Open in Web** to sign in privately. Share only the public room link.",
    "",
    "**Verify your IGN (optional)**",
    "Use **Party Tools → Verify IGN** or `/map verify` to lock your IGN and take over a matching guest seat.",
    "",
    "**Party Tools**",
    "• **Request Cover** asks you to confirm before pinging @here.",
    "• Leaders can pick a player to seat, queue, offer, pass Leader or remove. Use **+ Add Player** for guests and **Map Settings** to edit or close the map.",
    "• **Party Tools → Manager Code** lets the Leader share queue and map controls privately. Use **Enter Manager Code** on Discord or web. Replacing the code revokes all managers.",
    "• Seated players can also click **Party Tools → a leave time** to share when they're leaving.",
    "• The Leader stays Leader even after leaving their spot or the queue.",
    "• **Leader AFK?** Seated players use **Party Tools → Request Leadership** (3m unless the Leader keeps it).",
    "",
    "**Sync a web room**",
    "Start a map on [maplelounge.app](<https://maplelounge.app>), copy its room code, then click **Sync Web Room** on the launcher (or `/map attach <code>`).",
    "",
    "**Commands**",
    "`/map open` · `/map close` · `/map ign` · `/map verify` · `/map attach` · `/map panel` · `/map deletedata`"
  ].join("\n");
}

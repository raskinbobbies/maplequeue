import { buildCustomId, truncateCodePoints } from "../discord-security.ts";
import { MAP_PRESETS } from "../presets.ts";
import { formatTrainDuration, isLeaderPlayer } from "../state.ts";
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
/** [waiters listed per platform, Any-Spot waiters listed], from roomiest to tightest. */
const WAITER_LIMITS: ReadonlyArray<readonly [number, number]> = [
  [3, 10],
  [2, 6],
  [1, 4],
  [0, 2]
];

function textLength(value: unknown): number {
  if (Array.isArray(value)) return value.reduce<number>((n, v) => n + textLength(v), 0);
  if (!value || typeof value !== "object") return 0;
  const node = value as Record<string, unknown>;
  const own = node.type === 10 && typeof node.content === "string" ? node.content.length : 0;
  return own + textLength(node.components) + textLength(node.accessory);
}

export function buildBoardPayload(
  state: RoomState,
  opts: BoardPayloadOptions = {}
): DiscordMessagePayload {
  let payload!: DiscordMessagePayload;
  for (const [spotLimit, anyLimit] of WAITER_LIMITS) {
    payload = renderBoard(state, opts, spotLimit, anyLimit);
    if (textLength(payload.components) <= MAX_BOARD_TEXT) break;
  }
  return payload;
}

function renderBoard(
  state: RoomState,
  opts: BoardPayloadOptions,
  spotLimit: number,
  anyLimit: number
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
  const nextOpeningAt = leaveTimes.length ? Math.floor(Math.min(...leaveTimes) / 1000) : null;
  // Discord keeps relative times live as estimates pass, even without a board edit.
  const nextOpening =
    nextOpeningAt != null ? ` · est. opening <t:${nextOpeningAt}:t> (<t:${nextOpeningAt}:R>)` : "";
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

  const hasEligibleWaiter = (spot: Spot): boolean =>
    state.queue.some(
      (q) =>
        q.user.id !== spot.occupant?.id &&
        (!q.preferredSpots?.length || q.preferredSpots.includes(spot.index))
    );

  const interactiveSpotRows =
    state.status === "active"
      ? state.spots.filter((s) => Boolean(s.pendingOffer) || hasEligibleWaiter(s)).length
      : 0;
  // Keep worst-case 8-open-spot custom boards safely within Discord's 40-component cap
  const includeDividers = interactiveSpotRows < 7;

  if (includeDividers && containerChildren.length > 0) {
    containerChildren.push({ type: 14, divider: true, spacing: 1 }); // Separator
  }

  // Angle brackets stop Discord from unfurling a link preview
  const boardInfo = [
    `## ${state.mapName} · Ch. ${state.ch} · ${state.world}`,
    ...(state.webCode ? [`🌐 <${buildWebRoomUrl(state.webCode)}>`] : []),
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
    const train = entry.trainMinutes ? ` · ${formatTrainDuration(entry.trainMinutes)}` : "";
    const since =
      state.status === "active" ? ` · <t:${Math.floor(entry.joinedAt / 1000)}:R>` : "";
    return `\`#${rank}\` ${formatBoardUser(entry.user)}${train}${since}`;
  };
  const ranked = state.queue.map((entry, i) => ({ entry, rank: i + 1 }));
  const anyWaiters = ranked.filter((w) => !w.entry.preferredSpots?.length);

  const formatSpotQueue = (spotIndex: number): string | null => {
    const waiters = ranked.filter((w) => w.entry.preferredSpots?.includes(spotIndex));
    if (waiters.length === 0) return null;
    const lines = waiters
      .slice(0, spotLimit)
      .map((w) => `> ↳ ${waiterLine(w.rank, w.entry)}`);
    if (waiters.length > spotLimit) lines.push(`> ↳ _+${waiters.length - spotLimit} waiting_`);
    return lines.join("\n");
  };

  const coverSection = (spot: RoomState["spots"][number], content: string): DiscordComponent => ({
    type: 9, // Section
    components: [{ type: 10, content }],
    accessory: {
      type: 2, // Button
      style: 2, // Secondary
      label: "Request Cover",
      custom_id: buildCustomId(state.roomId, "cover", spot.index)
    }
  });

  for (const spot of state.spots) {
    const queueLine = formatSpotQueue(spot.index);
    const hasWaiters = anyWaiters.length > 0 || queueLine !== null;
    const noteLine = formatSpotNote(spot.note);
    if (spot.occupant) {
      const crown = isLeaderPlayer(state, spot.occupant) ? " 👑" : "";
      const since =
        spot.seatedAt !== null && state.status === "active"
          ? ` · <t:${Math.floor(spot.seatedAt / 1000)}:R>`
          : "";
      const leaving =
        spot.leavingAt != null && state.status === "active"
          ? ` · leave time <t:${Math.floor(spot.leavingAt / 1000)}:R>`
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
      } else if (state.status === "active" && hasEligibleWaiter(spot)) {
        flushOccupied();
        containerChildren.push({
          type: 9, // Section
          components: [{ type: 10, content: seatedLine + rest }],
          accessory: {
            type: 2, // Button
            style: 2, // Secondary (uniform across all occupied spots)
            label: "↑ Offer Next",
            custom_id: buildCustomId(state.roomId, "fill_next", spot.index)
          }
        });
      } else if (state.status === "active") {
        flushOccupied();
        containerChildren.push(coverSection(spot, seatedLine + rest));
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
    } else if (state.status === "active" && hasWaiters) {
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
        accessory: {
          type: 2, // Button
          style: 1, // Primary (Leader-only offer #1)
          label: "↑ Offer #1",
          custom_id: buildCustomId(state.roomId, "fill", spot.index)
        }
      });
    } else if (state.status === "active") {
      flushOccupied();
      containerChildren.push(coverSection(spot, `**${spot.index + 1} · ${spot.label}** — 🟢 Open${noteLine}`));
    } else {
      occupiedBuffer.push(`**${spot.index + 1} · ${spot.label}** — _Open_${noteLine}`);
    }
  }
  flushOccupied();

  if (includeDividers) {
    containerChildren.push({ type: 14, divider: true, spacing: 1 });
  }

  const anyBlock =
    anyWaiters.length > 0
      ? [
          "**⏳ Any Spot Queue**",
          ...anyWaiters.slice(0, anyLimit).map((w) => `> ${waiterLine(w.rank, w.entry)}`),
          ...(anyWaiters.length > anyLimit ? [`> _+${anyWaiters.length - anyLimit} more_`] : [])
        ].join("\n") + "\n"
      : "";

  const summaryText =
    state.queue.length > 0
      ? `**Queued (${state.queue.length})** · _Unofficial fan tool · Data & avatars by [ClassicRank](<https://classicrank.com>)_`
      : state.status === "active"
        ? "_No one queued — click + Join Queue below · Data & avatars by [ClassicRank](<https://classicrank.com>)_"
        : "_None_";
  const footerText = `${anyBlock}${summaryText}`;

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
          label: "Verify IGN",
          custom_id: buildCustomId("launcher", "verify")
        },
        {
          type: 2,
          style: 1, // Primary
          label: "Leader Tools",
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
    "1. Click **Link Maple IGN** once (or **Verify IGN** on a map board).",
    "2. Click **+ Join Queue** and pick your platform spot(s), or Any.",
    "3. When the Party Leader offers you a spot, click **✓ Claim Spot** within **5 minutes**, or open the MapleLounge link under the map title for live chimes and drag-and-drop.",
    "",
    "**Verify your IGN (optional)**",
    "Click **Verify IGN** on any board (or run `/map verify`). Already verified on [ClassicRank](<https://classicrank.com>)? You verify instantly; otherwise whisper the ClassicRank Scanner in game. A verified IGN is locked to you and takes over a matching in-game guest seat.",
    "",
    "**Leader Tools**",
    "• On the board: **↑ Offer #1** / **↑ Offer Next** / **Request Cover**, plus **Leader Tools**.",
    "• Inside **Leader Tools:** **+ Add Player** (add in-game guests), **Move Players** (seat, queue, offer, pass Leader, remove), **⏰ Leaving in~**, and **Map Settings** (edit channel 1–40 or spots, pass leadership or step down, bump, end map).",
    "• **Leader Tools → Manager Code** lets the Leader share queue and map controls privately. Use **Enter Manager Code** on Discord or web. Replacing the code revokes all managers.",
    "• Seated players can also click **Leader Tools → ⏰ Leaving in~** to share when they're leaving.",
    "• The Leader stays Leader even after leaving their spot or the queue.",
    "• **Leader AFK?** Seated players use **Leader Tools → Request Leadership** (3m unless the Leader keeps it).",
    "",
    "**Sync a web room**",
    "Start a map on [maplelounge.app](<https://maplelounge.app>), copy its room code, then click **Sync Web Room** on the launcher (or `/map attach <code>`).",
    "",
    "**Commands**",
    "`/map open` · `/map close` · `/map ign` · `/map verify` · `/map attach` · `/map panel` · `/map deletedata`"
  ].join("\n");
}

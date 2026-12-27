import {
  actorUserId,
  canManageRoom,
  LEADER_CLAIM_COOLDOWN_ERROR,
  leaderClaimBlocker,
  formatLeavingIn,
  formatTrainDuration,
  isLeaderPlayer,
  isRoomLeader,
  opaqueRoomUserId,
  sameVerifiedUser,
  type LeaderActor
} from "./state.ts";
import type { MapPreset, RoomState, Spot } from "./types.ts";
import {
  DISCORD_EPHEMERAL,
  DISCORD_IS_COMPONENTS_V2,
  ETA_PRESET_MINUTES,
  TRAIN_DURATION_PRESETS
} from "./types.ts";
import { buildCustomId, isGuestUserId, sanitizeNote, truncateCodePoints } from "./discord-security.ts";
import { formatSpotsForEditor, MAP_PRESETS } from "./presets.ts";
import { buildWebRoomUrl } from "./web-api.ts";

function formatBoardUser(user: {
  id: string;
  name: string;
  ign?: string | null;
  level?: number | null;
  verified?: boolean;
}): string {
  const badge = user.verified ? " ✓" : "";
  const lvl = typeof user.level === "number" && user.level > 0 ? ` Lv.${user.level}` : "";
  if (isGuestUserId(user.id)) {
    return `**${user.ign || user.name}**${badge}${lvl}`;
  }
  if (user.ign) {
    return `**${user.ign}**${badge}${lvl}`;
  }
  return user.id.startsWith("web_") ? `**${user.name}**${badge}${lvl}` : `<@${user.id}>${lvl}`;
}

/** Subtext line under a spot row; user text is escaped so it renders literally. */
function formatSpotNote(note: string | null | undefined): string {
  const clean = sanitizeNote(note)?.replace(/`/g, "").trim();
  if (!clean) return "";
  const escaped = clean
    .replace(/[\\*_~|<>[\]()]/g, "\\$&")
    .replace(/@/g, "@\u200b")
    .replace(/:\/\//g, ":\u200b//");
  return `\n-# *${escaped}*`;
}

function formatLeaderHeader(state: RoomState): string {
  if (!state.leaderId) return "_None_";
  if (state.leader?.id === state.leaderId) return formatBoardUser(state.leader);
  const seated = state.spots.find((s) => s.occupant?.id === state.leaderId)?.occupant;
  if (seated) return formatBoardUser(seated);
  const queued = state.queue.find((q) => q.user.id === state.leaderId)?.user;
  if (queued) return formatBoardUser(queued);
  const offered = state.spots.find((s) => s.pendingOffer?.user.id === state.leaderId)?.pendingOffer?.user;
  if (offered) return formatBoardUser(offered);
  if (state.leaderName) return `**${state.leaderName}**`;
  return state.leaderId.startsWith("web_") || isGuestUserId(state.leaderId)
    ? "**Leader**"
    : `<@${state.leaderId}>`;
}

export interface DiscordComponent {
  type: number;
  [key: string]: unknown;
}

export interface BoardPayloadOptions {
  attachmentFilename?: string;
  keepAttachmentId?: string;
  keepAttachmentFilename?: string;
  clearAttachments?: boolean;
}

export interface DiscordMessagePayload {
  flags: number;
  components: DiscordComponent[];
  allowed_mentions: { parse: string[]; users?: string[] };
  attachments?: Array<{ id: string | number; filename?: string }>;
  nonce?: string;
  enforce_nonce?: boolean;
}

function formatPreferredSpots(
  preferredSpots: number[] | undefined,
  spots: RoomState["spots"]
): string {
  if (!preferredSpots || preferredSpots.length === 0) return "Any";
  const labels = preferredSpots
    .filter((idx) => idx >= 0 && idx < spots.length)
    .map((idx) => spots[idx]?.label ?? `#${idx + 1}`);
  return labels.length > 0 ? labels.join(", ") : "Any";
}

export function buildQueuePreferencePayload(
  state: RoomState,
  content: string,
  currentPrefs?: number[],
  webUrl?: string,
  now: number = Date.now(),
  /** The player choosing, so a seated one is not offered their own platform. */
  userId?: string
): {
  flags: number;
  content: string;
  allowed_mentions: { parse: string[] };
  components: DiscordComponent[];
} {
  const own = userId ? state.spots.find((s) => s.occupant?.id === userId) : undefined;
  const qEntry = userId ? state.queue.find((q) => q.user.id === userId) : undefined;
  const others = state.spots.filter((s) => s !== own);
  const chosen = new Set(currentPrefs ?? []);
  const anyChosen = own ? Boolean(qEntry?.anyOtherSpot) : chosen.size === 0;
  const prefSet = anyChosen ? new Set<number>() : chosen;
  const options: Array<{ label: string; value: string; description: string; default?: boolean }> = [
    {
      label: own ? "Any Other Spot (fastest)" : "Any Spot (fastest)",
      value: "any",
      description: "Queue for the first open platform",
      default: false
    },
    ...others.map((s) => ({
      label: truncateCodePoints(`${s.index + 1} · ${s.label}`, 100),
      value: String(s.index),
      description: truncateCodePoints(
        [
          s.occupant
            ? `Occupied by ${s.occupant.ign || s.occupant.name}`
            : s.note
              ? "Open"
              : "Currently open",
          s.occupant && s.leavingAt != null ? formatLeavingIn(s.leavingAt, now) : null,
          sanitizeNote(s.note)
        ]
          .filter(Boolean)
          .join(" · "),
        100
      ),
      default: prefSet.has(s.index)
    }))
  ];

  const currentTrain = qEntry?.trainMinutes ?? null;
  const trainOptions: Array<{ label: string; value: string; description: string; default?: boolean }> = [
    {
      label: "Not sure / Skip",
      value: "none",
      description: "Leave planned training duration unset",
      default: false
    },
    ...TRAIN_DURATION_PRESETS.map((mins) => ({
      label: formatTrainDuration(mins),
      value: String(mins),
      description: `Plan to train for about ${formatTrainDuration(mins).slice(1)}`,
      default: currentTrain === mins
    }))
  ];

  const rows: DiscordComponent[] = [
    {
      type: 1,
      components: [
        {
          type: 3, // StringSelect (multi-select)
          custom_id: buildCustomId(state.roomId, "qpref"),
          placeholder: own
            ? "Which other spot(s) do you prefer? (default: Any)"
            : "Which spot(s) do you prefer? (default: Any spot)",
          min_values: 1,
          max_values: options.length,
          options
        }
      ]
    },
    {
      type: 1,
      components: [
        {
          type: 3, // StringSelect (single-select)
          custom_id: buildCustomId(state.roomId, "qtrain"),
          placeholder: "How long do you want to train? (optional)",
          min_values: 1,
          max_values: 1,
          options: trainOptions
        }
      ]
    }
  ];

  if (webUrl) {
    rows.push({
      type: 1,
      components: [
        {
          type: 2,
          style: 5, // Link
          label: "🌐 Open in MapleLounge Web",
          url: webUrl
        }
      ]
    });
  }

  return {
    flags: DISCORD_EPHEMERAL,
    content,
    allowed_mentions: { parse: [] },
    components: rows
  };
}
const ACCENT_ACTIVE = 0xe0622d;
const ACCENT_CLOSED = 0x585b63;

export function buildIgnRequiredPayload(autoJoinRoomId?: string): {
  flags: number;
  content: string;
  allowed_mentions: { parse: string[] };
  components: DiscordComponent[];
} {
  return {
    flags: DISCORD_EPHEMERAL,
    content: autoJoinRoomId
      ? "Link your **MapleStory Classic IGN** once — we’ll automatically add you to this queue right after!"
      : "You must link your **MapleStory Classic IGN** before joining queues, opening maps, or managing parties.\n" +
        "Click **Link My IGN** below to link your character from ClassicRank.",
    allowed_mentions: { parse: [] },
    components: [
      {
        type: 1,
        components: [
          {
            type: 2,
            style: 3, // Success (green)
            label: autoJoinRoomId ? "Link IGN & Join Queue" : "Link My IGN",
            custom_id: buildCustomId("launcher", "ign", autoJoinRoomId)
          }
        ]
      }
    ]
  };
}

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
  const nextOpening =
    nextOpeningAt != null ? ` · next opening <t:${nextOpeningAt}:t> (<t:${nextOpeningAt}:R>)` : "";
  // Angle brackets stop Discord from unfurling a link preview
  const containerChildren: DiscordComponent[] = [];
  if (state.webCode) {
    containerChildren.push({
      type: 10, // TextDisplay — keep only the shareable web link above the map image
      content: `🌐 <${buildWebRoomUrl(state.webCode)}>`
    });
  }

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

  if (includeDividers) {
    containerChildren.push({ type: 14, divider: true, spacing: 1 }); // Separator
  }

  const boardInfo = [
    `## ${state.mapName} · Ch. ${state.ch} · ${state.world}`,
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
          ? ` · leaving <t:${Math.floor(spot.leavingAt / 1000)}:R>`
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
      occupiedBuffer.push(`**${spot.index + 1} · ${spot.label}** — 🟢 Open${noteLine}`);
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
    containerChildren.push({
      type: 1, // ActionRow — player actions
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
          style: 2,
          label: "My IGN",
          custom_id: buildCustomId("launcher", "ign")
        },
        {
          type: 2,
          style: 2,
          label: "🌐 Open in Web",
          custom_id: buildCustomId(state.roomId, "open_web")
        },
        {
          type: 2,
          style: 2,
          label: "? Help",
          custom_id: buildCustomId(state.roomId, "help")
        }
      ]
    });
    containerChildren.push({
      type: 1, // ActionRow — ETA, leader & admin controls (5 is Discord's row limit)
      components: [
        {
          type: 2,
          style: 1, // Primary
          label: "Manage Players",
          custom_id: buildCustomId(state.roomId, "manage_players")
        },
        {
          type: 2,
          style: 2, // Secondary
          label: "⏰ Leaving in~",
          custom_id: buildCustomId(state.roomId, "eta_menu")
        },
        {
          type: 2,
          style: 2, // Secondary
          label: "Map Settings",
          custom_id: buildCustomId(state.roomId, "manage")
        },
        !state.leaderId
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
                label: "📌 Bump",
                custom_id: buildCustomId(state.roomId, "bump")
              }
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

interface EphemeralPanel {
  flags: number;
  content: string;
  allowed_mentions: { parse: string[] };
  components: DiscordComponent[];
}

function ephemeralPanel(content: string, components: DiscordComponent[]): EphemeralPanel {
  return { flags: DISCORD_EPHEMERAL, content, allowed_mentions: { parse: [] }, components };
}

function selectRow(
  customId: string,
  placeholder: string,
  options: Array<{ label: string; value: string; description?: string; default?: boolean }>
): DiscordComponent {
  return {
    type: 1,
    components: [
      { type: 3, custom_id: customId, placeholder: truncateCodePoints(placeholder, 150), options }
    ]
  };
}

/** Every player in the room: seated, claiming an offer, then waitlisted. */
function listRoomPlayers(state: RoomState) {
  const players: Array<{ user: NonNullable<RoomState["spots"][number]["occupant"]>; where: string }> = [];
  for (const s of state.spots) {
    if (s.occupant) players.push({ user: s.occupant, where: `Seated: Spot ${s.index + 1} · ${s.label}` });
  }
  for (const s of state.spots) {
    if (s.pendingOffer) {
      players.push({ user: s.pendingOffer.user, where: `Claiming: Spot ${s.index + 1} · ${s.label}` });
    }
  }
  state.queue.forEach((q, i) => {
    const train = q.trainMinutes ? ` · ${formatTrainDuration(q.trainMinutes)}` : "";
    players.push({
      user: q.user,
      where: `Waitlist #${i + 1} · Wants: ${formatPreferredSpots(q.preferredSpots, state.spots)}${train}`
    });
  });
  const byId = new Map<string, (typeof players)[number]>();
  for (const p of players) {
    const seen = byId.get(p.user.id);
    if (seen) seen.where = `${seen.where} · ${p.where}`;
    else byId.set(p.user.id, p);
  }
  return [...byId.values()];
}

/** Asks a seated player who is also waiting what "Leave" should drop; null when it is unambiguous. */
export function buildLeaveChoicePayload(state: RoomState, userId: string): EphemeralPanel | null {
  const seated = state.spots.find((s) => s.occupant?.id === userId);
  if (!seated) return null;
  const offered = state.spots.find((s) => s.pendingOffer?.user.id === userId);
  if (!offered && !state.queue.some((q) => q.user.id === userId)) return null;
  const button = (scope: string, label: string, style: number): DiscordComponent => ({
    type: 2,
    style,
    label,
    custom_id: buildCustomId(state.roomId, "leave", scope)
  });
  const waiting = offered
    ? `have an offer for **${offered.index + 1} · ${offered.label}**`
    : "are in the waitlist";
  return ephemeralPanel(`You're on **${seated.index + 1} · ${seated.label}** and ${waiting}. What should you leave?`, [
    {
      type: 1,
      components: offered
        ? [button("offer", "Pass on Offer Only", 2), button("all", "Leave Spot & Offer", 4)]
        : [button("queue", "Leave Queue Only", 2), button("all", "Leave Spot & Queue", 4)]
    }
  ]);
}

/** Step 1 of Manage Players: pick anyone in the room. */
export function buildPlayerListPayload(state: RoomState): EphemeralPanel {
  const options = listRoomPlayers(state).map((p) => ({
    label: truncateCodePoints(p.user.ign || p.user.name, 100),
    value: opaqueRoomUserId(state, p.user.id),
    description: truncateCodePoints(p.where, 100)
  }));
  const rows: DiscordComponent[] = [];
  // A select holds 25 options and a full room can exceed that
  if (options.length > 0) {
    rows.push(selectRow(buildCustomId(state.roomId, "mp_pick"), "Pick a player...", options.slice(0, 25)));
  }
  if (options.length > 25) {
    rows.push(selectRow(buildCustomId(state.roomId, "mp_more"), "More players...", options.slice(25, 50)));
  }
  rows.push({
    type: 1,
    components: [
      { type: 2, style: 1, label: "+ Add Player", custom_id: buildCustomId(state.roomId, "addign") }
    ]
  });
  const empty = options.length === 0 ? "\n_No players in this room or waitlist yet._" : "";
  return ephemeralPanel(`**Manage Players — ${state.mapName} (Ch. ${state.ch})**${empty}`, rows);
}

const MANAGE_ETA_OPTIONS = [
  { label: "15 min", value: "15" },
  { label: "30 min", value: "30" },
  { label: "45 min", value: "45" },
  { label: "1 hour", value: "60" },
  { label: "1.5 hours", value: "90" },
  { label: "2 hours", value: "120" },
  { label: "3 hours", value: "180" },
  { label: "Clear time", value: "0" }
];

function etaButtonLabel(minutes: number): string {
  return minutes < 60 ? `${minutes}m` : `${minutes / 60}h`;
}

/** The "⏰ Set ETA" panel, or the reason this player cannot use it. */
export function buildEtaPanelPayload(
  state: RoomState,
  actor: LeaderActor,
  isMod: boolean,
  selectedSpot?: number
): EphemeralPanel | string {
  const manager = canManageRoom(state, actor, isMod);
  const userId = actorUserId(actor);
  const eligible = state.spots.filter(
    (s): s is Spot & { occupant: NonNullable<Spot["occupant"]> } =>
      s.occupant !== null && (manager || s.occupant.id === userId)
  );
  const target =
    eligible.find((s) => s.index === selectedSpot) ??
    eligible.find((s) => s.occupant.id === userId) ??
    eligible[0];
  if (!target) {
    return manager
      ? "No one is seated on a platform yet."
      : "Only seated players (for their own spot) or the Leader/Mod can set a leave time.";
  }

  const rows: DiscordComponent[] = [];
  if (eligible.length > 1) {
    rows.push(
      selectRow(
        buildCustomId(state.roomId, "eta_pick"),
        "Pick a spot...",
        eligible.map((s) => ({
          label: truncateCodePoints(`${s.index + 1} · ${s.label} (${s.occupant.ign || s.occupant.name})`, 100),
          value: String(s.index),
          description:
            s.leavingAt != null ? formatLeavingIn(s.leavingAt, Date.now()) : "No leave time set",
          default: s === target
        }))
      )
    );
  }
  const occupantId = opaqueRoomUserId(state, target.occupant.id);
  const button = (minutes: number, label: string, style: number): DiscordComponent => ({
    type: 2,
    style,
    label,
    custom_id: buildCustomId(state.roomId, "eta_set", `${target.index}_${minutes}_${occupantId}`)
  });
  rows.push({
    type: 1,
    components: [
      ...ETA_PRESET_MINUTES.map((m) => button(m, etaButtonLabel(m), 1)),
      button(0, "Clear time", 2)
    ]
  });

  const current =
    target.leavingAt != null
      ? `Leaving <t:${Math.floor(target.leavingAt / 1000)}:R>`
      : "No leave time set";
  return ephemeralPanel(
    `**Leaving in~ — Spot ${target.index + 1} · ${target.label}** (${formatBoardUser(target.occupant)})\n${current}`,
    rows
  );
}

/** Step 2 of Manage Players: every action for one player. */
export function buildPlayerPanelPayload(state: RoomState, targetUserId: string): EphemeralPanel | null {
  const seated = state.spots.find((s) => s.occupant?.id === targetUserId);
  const offered = state.spots.find((s) => s.pendingOffer?.user.id === targetUserId);
  const queuedIdx = state.queue.findIndex((q) => q.user.id === targetUserId);
  const target = seated?.occupant ?? offered?.pendingOffer?.user ?? state.queue[queuedIdx]?.user;
  if (!target) return null;

  const arg = opaqueRoomUserId(state, targetUserId);
  const name = truncateCodePoints(target.ign || target.name, 40);
  const rows: DiscordComponent[] = [];

  const staysInRoom = (id: string): boolean =>
    state.queue.some((q) => q.user.id === id) || state.spots.some((s) => s.pendingOffer?.user.id === id);
  const seatOptions = state.spots
    .filter((s) => s !== seated && (!s.pendingOffer || s === offered))
    .map((s) => {
      const holder = s.occupant ? s.occupant.ign || s.occupant.name : s === offered ? "Offered" : "Open";
      return {
        label: truncateCodePoints(`${s.index + 1} · ${s.label} (${holder})`, 100),
        value: String(s.index),
        ...(s.occupant
          ? {
              description: seated
                ? "Swap spots"
                : staysInRoom(s.occupant.id)
                  ? "Replaces occupant"
                  : "Replaces occupant (leaves party)"
            }
          : {})
      };
    });
  if (seatOptions.length > 0) {
    rows.push(
      selectRow(buildCustomId(state.roomId, "mp_seat", arg), `Seat / Replace Spot for ${name}...`, seatOptions)
    );
  }
  rows.push(
    selectRow(buildCustomId(state.roomId, "mp_queue", arg), seated ? "Vacate & queue for…" : "Queue for Spot...", [
      { label: "Any Spot", value: "any" },
      ...state.spots.map((s) => ({
        label: truncateCodePoints(`Queue: ${s.index + 1} · ${s.label}`, 100),
        value: String(s.index)
      }))
    ])
  );

  // Offering an occupied spot lines this player up before the current one leaves
  if (!offered && (!seated || queuedIdx !== -1)) {
    const offerOptions = state.spots
      .filter((s) => !s.pendingOffer && s !== seated)
      .map((s) => ({
        label: truncateCodePoints(
          `${s.index + 1} · ${s.label} (${s.occupant ? s.occupant.ign || s.occupant.name : "Open"})`,
          100
        ),
        value: String(s.index),
        ...(s.occupant ? { description: "Occupant stays until the offer is claimed" } : {})
      }));
    if (offerOptions.length > 0) {
      rows.push(
        selectRow(buildCustomId(state.roomId, "mp_hand", arg), `Offer Spot to ${name} (5 min claim)...`, offerOptions)
      );
    }
  }

  if (seated) {
    rows.push(selectRow(buildCustomId(state.roomId, "mp_eta", arg), "Leaving in~", MANAGE_ETA_OPTIONS));
  }

  const button = (action: string, label: string, style: number): DiscordComponent => ({
    type: 2,
    style,
    label,
    custom_id: buildCustomId(state.roomId, action, arg)
  });
  rows.push({
    type: 1,
    components: [
      ...(seated ? [button("mp_off", "Vacate Spot", 2)] : []),
      ...(offered
        ? [button("mp_unoffer", seated ? "Cancel Offer" : "Cancel Offer (removes player)", 2)]
        : []),
      ...(isLeaderPlayer(state, target) ? [] : [button("mp_lead", "👑 Pass Leader", 1)]),
      button("mp_remove", "Remove from Room", 4),
      { type: 2, style: 2, label: "← Back", custom_id: buildCustomId(state.roomId, "mp_back") }
    ]
  });

  const leaving =
    seated?.leavingAt != null ? ` · leaving <t:${Math.floor(seated.leavingAt / 1000)}:R>` : "";
  const alsoWaiting = offered
    ? ` · claiming **${offered.index + 1} · ${offered.label}**`
    : queuedIdx !== -1
      ? ` · waitlist **#${queuedIdx + 1}**`
      : "";
  const where = seated
    ? `currently on **${seated.index + 1} · ${seated.label}**${leaving}${alsoWaiting}`
    : offered
      ? `currently claiming **${offered.index + 1} · ${offered.label}**`
      : `Waitlist **#${queuedIdx + 1}**`;
  return ephemeralPanel(`**Manage ${formatBoardUser(target)}** (${where})`, rows);
}

export const TYPE_IGN_VALUE = "__type_ign__";

/** Shown to non-managers who open Map Settings: a way out when the Leader is AFK. */
export function buildLeaderRequestPayload(
  state: RoomState,
  actor: LeaderActor,
  now: number = Date.now()
): EphemeralPanel {
  const button = (action: string, label: string, style: number): DiscordComponent[] => [
    {
      type: 1,
      components: [{ type: 2, style, label, custom_id: buildCustomId(state.roomId, action) }]
    }
  ];
  const panel = (detail: string, rows: DiscordComponent[] = []) =>
    ephemeralPanel(`Only the current Leader or a Mod can open Map Settings.\n${detail}`, rows);
  const claim = state.pendingLeaderClaim;
  const isOwnClaim =
    claim &&
    (claim.requester.id === actorUserId(actor) ||
      (typeof actor !== "string" && sameVerifiedUser(claim.requester, actor, state.world)));
  if (claim && isOwnClaim) {
    return panel(
      `Your Leadership request is active — transfers <t:${Math.floor(claim.expiresAt / 1000)}:R>.`,
      button("cancel_leader_claim", "✋ Cancel Request", 2)
    );
  }
  if (!state.leaderId) {
    return panel("There is no Party Leader right now.", button("claim_leader", "👑 Claim Leader", 1));
  }
  const blocker = leaderClaimBlocker(state, actor, now);
  if (blocker === LEADER_CLAIM_COOLDOWN_ERROR) {
    return panel(
      `Leader recently confirmed active — you can request again <t:${Math.ceil(state.leaderClaimCooldownUntil! / 1000)}:R>.`
    );
  }
  if (blocker) return panel(blocker);
  return panel(
    "Leader AFK? Request Leadership — it transfers in 3 min unless they click **Keep Leader**.",
    button("claim_leader", "👑 Request Leadership (3m)", 1)
  );
}

export function buildPassIgnModal(roomId: string): {
  type: number;
  data: { custom_id: string; title: string; components: DiscordComponent[] };
} {
  return {
    type: 9, // MODAL
    data: {
      custom_id: buildCustomId(roomId, "pass_ign_modal"),
      title: "Pass Leader by IGN",
      components: [
        {
          type: 1,
          components: [
            {
              type: 4,
              custom_id: "ign",
              style: 1,
              label: "In-Game Name",
              placeholder: "e.g. Asianeu",
              min_length: 2,
              max_length: 13,
              required: true
            }
          ]
        }
      ]
    }
  };
}

export function buildManagePanelPayload(
  state: RoomState,
  opts: { isMod?: boolean; actor?: LeaderActor; webUrl?: string } = {}
): {
  flags: number;
  content: string;
  allowed_mentions: { parse: string[] };
  components: DiscordComponent[];
} {
  const rows: DiscordComponent[] = [];

  // Pass Leader: the room, then recent IGNs of this map, then any typed IGN
  const roomPlayers = listRoomPlayers(state);
  const ignOf = (user: { ign?: string | null; name: string }) => (user.ign || user.name).toLowerCase();
  const inRoomIds = new Set(roomPlayers.map((p) => p.user.id));
  const inRoomIgns = new Set(roomPlayers.map((p) => ignOf(p.user)));
  const recent = (state.recentPlayers ?? [])
    .filter((u) => !inRoomIds.has(u.id) && !inRoomIgns.has(ignOf(u)) && !isLeaderPlayer(state, u))
    .map((user) => ({ user, where: "Recent on this map" }));
  // A select holds 25 options; a crowded room gives way to the recent and typed entries
  const leadOptions = [
    ...roomPlayers.filter((p) => !isLeaderPlayer(state, p.user)).slice(0, 24 - recent.length),
    ...recent
  ].map((p) => ({
    label: truncateCodePoints(p.user.ign || p.user.name, 100),
    value: opaqueRoomUserId(state, p.user.id),
    description: truncateCodePoints(p.where, 100)
  }));

  rows.push(
    selectRow(buildCustomId(state.roomId, "leadsel"), "Pass Leader to...", [
      ...leadOptions,
      {
        label: "⌨️ Type an IGN...",
        value: TYPE_IGN_VALUE,
        description: "Pass leadership to any MapleStory Classic IGN"
      }
    ])
  );

  const actionButtons: DiscordComponent[] = [];
  const isLeader = opts.actor !== undefined && isRoomLeader(state, opts.actor);
  if (isLeader) {
    actionButtons.push({
      type: 2,
      style: 2, // Secondary
      label: "Step Down",
      custom_id: buildCustomId(state.roomId, "step_down_leader")
    });
  } else if (opts.isMod && opts.actor !== undefined) {
    actionButtons.push({
      type: 2,
      style: 3, // Success (green)
      label: "👑 Claim Leader",
      custom_id: buildCustomId(state.roomId, "claim_leader")
    });
  }
  actionButtons.push(
    {
      type: 2,
      style: 1, // Primary
      label: `Edit Ch (${state.ch})`,
      custom_id: buildCustomId(state.roomId, "editch")
    },
    {
      type: 2,
      style: 2, // Secondary
      label: "Edit Spots",
      custom_id: buildCustomId(state.roomId, "editspots")
    },
    {
      type: 2,
      style: 2, // Secondary
      label: "↓ Bump",
      custom_id: buildCustomId(state.roomId, "bump")
    },
    {
      type: 2,
      style: 4, // Danger
      label: "End Map",
      custom_id: buildCustomId(state.roomId, "close")
    }
  );
  rows.push({
    type: 1,
    components: actionButtons
  });

  if (opts.webUrl) {
    rows.push({
      type: 1,
      components: [
        {
          type: 2,
          style: 5, // Link
          label: "🌐 Open Synced Web Room (MapleLounge)",
          url: opts.webUrl
        }
      ]
    });
  }

  return {
    flags: DISCORD_EPHEMERAL,
    content: `**Map Settings — ${state.mapName} (Ch. ${state.ch})**`,
    allowed_mentions: { parse: [] },
    components: rows
  };
}

export function buildAddGuestModal(state: RoomState): {
  type: number;
  data: {
    custom_id: string;
    title: string;
    components: DiscordComponent[];
  };
} {
  const openSpots = state.spots
    .filter((s) => !s.occupant && !s.pendingOffer)
    .map((s) => `${s.index + 1} (${s.label})`);
  const spotHint =
    openSpots.length > 0
      ? truncateCodePoints(`Open: ${openSpots.join(", ")} · q2 queues for 2 · blank = any`, 100)
      : "All full — q2 or 2 queues for spot 2, blank = any spot";

  return {
    type: 9, // MODAL
    data: {
      custom_id: buildCustomId(state.roomId, "addign_modal"),
      title: "Add In-Game Player (ClassicRank)",
      components: [
        {
          type: 1,
          components: [
            {
              type: 4,
              custom_id: "ign",
              style: 1,
              label: "Exact In-Game Name (ClassicRank)",
              placeholder: "e.g. Asianeu",
              min_length: 2,
              max_length: 13,
              required: true
            }
          ]
        },
        {
          type: 1,
          components: [
            {
              type: 4,
              custom_id: "spot",
              style: 1,
              label: `Spot 1-${state.spots.length}, q# to queue, or blank (any)`,
              placeholder: spotHint,
              max_length: 24,
              required: false
            }
          ]
        }
      ]
    }
  };
}

export function buildEditSpotsModal(state: RoomState): {
  type: number;
  data: {
    custom_id: string;
    title: string;
    components: DiscordComponent[];
  };
} {
  const rows: DiscordComponent[] = [
    {
      type: 1,
      components: [
        {
          type: 4, // TextInput
          custom_id: "spots",
          style: 2, // Paragraph (one spot per line)
          label: "Spots: Label@X/Y (X=left-right, Y=top-bot)",
          value: formatSpotsForEditor(state.spots),
          placeholder: "Top@36/21\nMid-Right@80/42\nBot-Left@30/89\nBot-Right@72/89",
          min_length: 1,
          max_length: 400,
          required: true
        }
      ]
    }
  ];

  if (state.mapSlug !== "custom") {
    rows.push({
      type: 1,
      components: [
        {
          type: 4,
          custom_id: "save_default",
          style: 1,
          label: "Save as server default for this map? (yes/no)",
          value: "no",
          placeholder: "Type yes to save for future parties",
          min_length: 1,
          max_length: 10,
          required: false
        }
      ]
    });
  }

  return {
    type: 9, // MODAL
    data: {
      custom_id: buildCustomId(state.roomId, "editspots_modal"),
      title: truncateCodePoints(`Edit Spots — ${state.shortName}`, 45),
      components: rows
    }
  };
}

export function buildEditChannelModal(roomId: string, currentCh: number): {
  type: number;
  data: {
    custom_id: string;
    title: string;
    components: DiscordComponent[];
  };
} {
  return {
    type: 9, // MODAL
    data: {
      custom_id: buildCustomId(roomId, "editch_modal"),
      title: "Change Game Channel",
      components: [
        {
          type: 1,
          components: [
            {
              type: 4, // TextInput
              custom_id: "ch",
              style: 1, // Short
              label: "Channel number (1-40)",
              value: String(currentCh),
              min_length: 1,
              max_length: 2,
              required: true
            }
          ]
        }
      ]
    }
  };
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
    "1. Click **Link Maple IGN** once (**My IGN** on a map board).",
    "2. Click **+ Join Queue** and pick your platform spot(s), or Any.",
    "3. When the Party Leader offers you a spot, click **✓ Claim Spot** within **5 minutes**, or use **🌐 Open in Web** for live chimes and drag-and-drop.",
    "",
    "**Verify your IGN (optional)**",
    "Already verified on [ClassicRank](<https://classicrank.com>)? Linking your IGN verifies you instantly. Otherwise run `/map verify` and whisper the ClassicRank Scanner in game. A verified IGN is locked to you and takes over a matching in-game guest seat.",
    "",
    "**Party Leader controls**",
    "• On the board: **↑ Offer #1** / **↑ Offer Next**, **Manage Players** (add in-game guests, seat, queue, pass Leader, remove), **📌 Bump**.",
    "• **Map Settings:** edit channel (1–40) or spots, pass leadership or step down, bump or end the map.",
    "• **⏰ Leaving in~:** seated players can share when they're leaving (Leader/Mods can set it for anyone seated).",
    "• The Leader stays Leader even after leaving their spot or the queue.",
    "• **Leader AFK?** Anyone with a linked IGN uses **Map Settings → Request Leadership** (3m unless the Leader keeps it).",
    "• **🌐 Open in Web:** drag-and-drop buddies, move pins, add one-line spot notes (like `Rec. Lv 55+`).",
    "",
    "**Sync a web room**",
    "Start a map on [maplelounge.app](<https://maplelounge.app>), copy its room code, then click **Sync Web Room** on the launcher (or `/map attach <code>`).",
    "",
    "**Commands**",
    "`/map open` · `/map close` · `/map ign` · `/map verify` · `/map attach` · `/map panel` · `/map deletedata`"
  ].join("\n");
}

export function buildAttachWebModal(): {
  type: number;
  data: {
    custom_id: string;
    title: string;
    components: DiscordComponent[];
  };
} {
  return {
    type: 9, // MODAL
    data: {
      custom_id: buildCustomId("launcher", "attach_modal"),
      title: "Sync MapleLounge Web Room",
      components: [
        {
          type: 1,
          components: [
            {
              type: 4,
              custom_id: "code",
              style: 1,
              label: "Room code or MapleLounge link",
              placeholder: "e.g. kmprxq or https://maplelounge.app/queue/kmprxq",
              min_length: 4,
              max_length: 120,
              required: true
            }
          ]
        }
      ]
    }
  };
}

export function buildLauncherOpenModal(preset: MapPreset | null): {
  type: number;
  data: {
    custom_id: string;
    title: string;
    components: DiscordComponent[];
  };
} {
  if (preset) {
    return {
      type: 9, // MODAL
      data: {
        custom_id: buildCustomId("launcher", "open_modal", preset.slug),
        title: truncateCodePoints(`Open ${preset.name}`, 45),
        components: [
          {
            type: 1,
            components: [
              {
                type: 4,
                custom_id: "ch",
                style: 1,
                label: "Channel number (1-40)",
                placeholder: "e.g. 7",
                min_length: 1,
                max_length: 2,
                required: true
              }
            ]
          },
          {
            type: 1,
            components: [
              {
                type: 4,
                custom_id: "world",
                style: 1,
                label: "World (Windia or Zenith)",
                value: "Windia",
                placeholder: "Windia or Zenith",
                min_length: 1,
                max_length: 12,
                required: false
              }
            ]
          },
          {
            type: 1,
            components: [
              {
                type: 4,
                custom_id: "platforms",
                style: 1,
                label: "Custom spots (optional, comma-separated)",
                placeholder: truncateCodePoints(
                  `Default: ${preset.spots.map((s) => s.label).join(", ")}`,
                  100
                ),
                max_length: 150,
                required: false
              }
            ]
          }
        ]
      }
    };
  }

  return {
    type: 9, // MODAL
    data: {
      custom_id: buildCustomId("launcher", "open_modal", "custom"),
      title: "Open Custom Map Queue",
      components: [
        {
          type: 1,
          components: [
            {
              type: 4,
              custom_id: "map",
              style: 1,
              label: "Map name",
              placeholder: "e.g. Zombie Mushroom Cave",
              min_length: 1,
              max_length: 56,
              required: true
            }
          ]
        },
        {
          type: 1,
          components: [
            {
              type: 4,
              custom_id: "ch",
              style: 1,
              label: "Channel number (1-40)",
              placeholder: "e.g. 7",
              min_length: 1,
              max_length: 2,
              required: true
            }
          ]
        },
        {
          type: 1,
          components: [
            {
              type: 4,
              custom_id: "world",
              style: 1,
              label: "World (Windia or Zenith)",
              value: "Windia",
              placeholder: "Windia or Zenith",
              min_length: 1,
              max_length: 12,
              required: false
            }
          ]
        },
        {
          type: 1,
          components: [
            {
              type: 4,
              custom_id: "platforms",
              style: 1,
              label: "Platform spots (1-8, comma-separated)",
              placeholder: "e.g. Top, Mid, Bot, HS",
              min_length: 1,
              max_length: 150,
              required: true
            }
          ]
        }
      ]
    }
  };
}

export function buildLinkIgnModal(autoJoinRoomId?: string): {
  type: number;
  data: {
    custom_id: string;
    title: string;
    components: DiscordComponent[];
  };
} {
  return {
    type: 9, // MODAL
    data: {
      custom_id: buildCustomId("launcher", "ign_modal", autoJoinRoomId),
      title: autoJoinRoomId ? "Link IGN & Join Queue" : "Link MapleStory Classic IGN",
      components: [
        {
          type: 1,
          components: [
            {
              type: 4,
              custom_id: "ign",
              style: 1,
              label: "Exact In-Game Name (blank to unlink)",
              placeholder: "e.g. Asianeu",
              max_length: 13,
              required: false
            }
          ]
        },
        {
          type: 1,
          components: [
            {
              type: 4,
              custom_id: "world",
              style: 1,
              label: "World (Windia or Zenith)",
              value: "Windia",
              placeholder: "Windia or Zenith",
              min_length: 1,
              max_length: 12,
              required: false
            }
          ]
        }
      ]
    }
  };
}

export function countComponents(components: DiscordComponent[]): number {
  let count = 0;
  for (const c of components) {
    count += 1;
    if (Array.isArray(c.components)) {
      count += countComponents(c.components as DiscordComponent[]);
    }
    if (c.accessory && typeof c.accessory === "object") {
      count += countComponents([c.accessory as DiscordComponent]);
    }
    if (Array.isArray(c.items)) {
      count += c.items.length;
    }
  }
  return count;
}

export function countTextChars(components: DiscordComponent[]): number {
  let chars = 0;
  for (const c of components) {
    if (typeof c.content === "string") chars += c.content.length;
    if (typeof c.label === "string") chars += c.label.length;
    if (Array.isArray(c.components)) {
      chars += countTextChars(c.components as DiscordComponent[]);
    }
    if (c.accessory && typeof c.accessory === "object") {
      chars += countTextChars([c.accessory as DiscordComponent]);
    }
  }
  return chars;
}

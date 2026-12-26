import { opaqueRoomUserId } from "./state.ts";
import type { MapPreset, RoomState } from "./types.ts";
import {
  DISCORD_EPHEMERAL,
  DISCORD_IS_COMPONENTS_V2
} from "./types.ts";
import { buildCustomId, isGuestUserId, sanitizeNote, truncateCodePoints } from "./discord-security.ts";
import { formatSpotsForEditor, MAP_PRESETS } from "./presets.ts";

function formatBoardUser(user: {
  id: string;
  name: string;
  ign?: string | null;
  verified?: boolean;
}): string {
  const badge = user.verified ? " ✓" : "";
  if (isGuestUserId(user.id)) {
    return `**${user.ign || user.name}**${badge} _(in-game)_`;
  }
  if (user.ign) {
    return `**${user.ign}**${badge}`;
  }
  return user.id.startsWith("web_") ? `**${user.name}**${badge}` : `<@${user.id}>`;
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
  webUrl?: string
): {
  flags: number;
  content: string;
  allowed_mentions: { parse: string[] };
  components: DiscordComponent[];
} {
  const prefSet = new Set(currentPrefs ?? []);
  const options: Array<{ label: string; value: string; description: string; default?: boolean }> = [
    {
      label: "Any Spot (fastest)",
      value: "any",
      description: "Queue for the first open platform",
      default: prefSet.size === 0
    },
    ...state.spots.map((s) => ({
      label: truncateCodePoints(`${s.index + 1} · ${s.label}`, 100),
      value: String(s.index),
      description: s.occupant ? `Occupied by ${s.occupant.ign || s.occupant.name}` : "Currently open",
      default: prefSet.has(s.index)
    }))
  ];

  const rows: DiscordComponent[] = [
    {
      type: 1,
      components: [
        {
          type: 3, // StringSelect (multi-select)
          custom_id: buildCustomId(state.roomId, "qpref"),
          placeholder: "Choose preferred spot(s)...",
          min_values: 1,
          max_values: options.length,
          options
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

export function buildBoardPayload(
  state: RoomState,
  opts: BoardPayloadOptions = {}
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

  const containerChildren: DiscordComponent[] = [
    {
      type: 10, // TextDisplay
      content:
        `## ${state.mapName}\n` +
        `**Ch. ${state.ch}** · ${state.world} · ${activeCount}/${state.spots.length} active · **${statusTag}** · Leader: ${leaderDisplay}`
    }
  ];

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
    attachments.push({ id: opts.keepAttachmentId });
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

  const interactiveSpotRows =
    state.status === "active"
      ? state.spots.filter(
          (s) => !s.occupant && (Boolean(s.pendingOffer) || state.queue.length > 0)
        ).length
      : 0;
  // Keep worst-case 8-open-spot custom boards safely within Discord's 40-component cap
  const includeDividers = interactiveSpotRows < 7;

  if (includeDividers) {
    containerChildren.push({ type: 14, divider: true, spacing: 1 }); // Separator
  }

  let occupiedBuffer: string[] = [];
  const flushOccupied = () => {
    if (occupiedBuffer.length > 0) {
      containerChildren.push({
        type: 10,
        content: occupiedBuffer.join("\n")
      });
      occupiedBuffer = [];
    }
  };

  const getSpotWaiters = (spotIndex: number) =>
    state.queue.filter(
      (q) => !q.preferredSpots?.length || q.preferredSpots.includes(spotIndex)
    );

  const formatSpotQueueLine = (spotIndex: number): string | null => {
    const waiters = getSpotWaiters(spotIndex);
    if (waiters.length === 0) return null;
    const shown = waiters.slice(0, 3).map((q, idx) => {
      const anyTag = !q.preferredSpots?.length ? " _(Any)_" : "";
      const since =
        state.status === "active" ? ` · <t:${Math.floor(q.joinedAt / 1000)}:R>` : "";
      return `**#${idx + 1}** ${formatBoardUser(q.user)}${anyTag}${since}`;
    });
    const extra = waiters.length > 3 ? ` _+${waiters.length - 3} more_` : "";
    return `↳ Next: ${shown.join(" · ")}${extra}`;
  };

  for (const spot of state.spots) {
    const queueLine = formatSpotQueueLine(spot.index);
    const spotWaiters = getSpotWaiters(spot.index);
    const noteLine = formatSpotNote(spot.note);
    if (spot.occupant) {
      const crown = spot.occupant.id === state.leaderId ? " 👑" : "";
      const since =
        spot.seatedAt !== null && state.status === "active"
          ? ` · <t:${Math.floor(spot.seatedAt / 1000)}:R>`
          : "";
      occupiedBuffer.push(
        `**${spot.index + 1} · ${spot.label}** — ${formatBoardUser(spot.occupant)}${crown}${since}` +
          noteLine +
          (queueLine ? `\n${queueLine}` : "")
      );
    } else if (spot.pendingOffer && state.status === "active") {
      flushOccupied();
      containerChildren.push({
        type: 9, // Section
        components: [
          {
            type: 10,
            content:
              `**${spot.index + 1} · ${spot.label}** — ⏳ ${formatBoardUser(spot.pendingOffer.user)} · expires <t:${Math.floor(spot.pendingOffer.expiresAt / 1000)}:R>` +
              noteLine +
              (queueLine ? `\n${queueLine}` : "")
          }
        ],
        accessory: {
          type: 2, // Button
          style: 3, // Success (green)
          label: "✓ Claim Spot",
          custom_id: buildCustomId(state.roomId, "claim", spot.index)
        }
      });
    } else if (state.status === "active" && spotWaiters.length > 0) {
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

  const footerText =
    state.queue.length > 0
      ? `**Queued (${state.queue.length})** · _Unofficial fan tool · Data & avatars by [ClassicRank](<https://classicrank.com>)_`
      : state.status === "active"
        ? "_No one queued — click + Join Queue below · Data & avatars by [ClassicRank](<https://classicrank.com>)_"
        : "_None_";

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
      type: 1, // ActionRow — leader & admin controls (max 5 buttons)
      components: [
        {
          type: 2,
          style: 1, // Primary
          label: "+ Add Player",
          custom_id: buildCustomId(state.roomId, "addign")
        },
        {
          type: 2,
          style: 1, // Primary
          label: "Move / Assign",
          custom_id: buildCustomId(state.roomId, "move_menu")
        },
        {
          type: 2,
          style: 4, // Danger
          label: "Remove Player",
          custom_id: buildCustomId(state.roomId, "remove_menu")
        },
        {
          type: 2,
          style: 2, // Secondary
          label: "Map Settings",
          custom_id: buildCustomId(state.roomId, "manage")
        },
        {
          type: 2,
          style: 2, // Secondary
          label: "👑 Claim Leader",
          custom_id: buildCustomId(state.roomId, "claim_leader")
        }
      ]
    });
  } else {
    containerChildren.push({
      type: 10,
      content: "_This map queue has ended._"
    });
  }

  // 8 spot Sections + map image lands at 41: fold the footer into the last Section
  // (the +1 is the Container itself)
  if (countComponents(containerChildren) + 1 > 40) {
    const footerAt = containerChildren.findIndex((c) => c.content === footerText);
    const lastSection = containerChildren[footerAt - 1]!;
    const text = (lastSection.components as DiscordComponent[])[0]!;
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

export function buildMovePanelPayload(state: RoomState): {
  flags: number;
  content: string;
  allowed_mentions: { parse: string[] };
  components: DiscordComponent[];
} | null {
  const assignOptions: Array<{ label: string; value: string; description: string }> = [];
  for (const s of state.spots) {
    if (s.occupant) {
      assignOptions.push({
        label: truncateCodePoints(s.occupant.ign || s.occupant.name, 100),
        value: opaqueRoomUserId(state, s.occupant.id),
        description: truncateCodePoints(`Seated: Spot ${s.index + 1} · ${s.label}`, 100)
      });
    } else if (s.pendingOffer) {
      assignOptions.push({
        label: truncateCodePoints(s.pendingOffer.user.ign || s.pendingOffer.user.name, 100),
        value: opaqueRoomUserId(state, s.pendingOffer.user.id),
        description: truncateCodePoints(`Claiming: Spot ${s.index + 1} · ${s.label}`, 100)
      });
    }
  }
  for (let i = 0; i < state.queue.length && assignOptions.length < 25; i++) {
    const q = state.queue[i]!;
    const pref = formatPreferredSpots(q.preferredSpots, state.spots);
    assignOptions.push({
      label: truncateCodePoints(q.user.ign || q.user.name, 100),
      value: opaqueRoomUserId(state, q.user.id),
      description: truncateCodePoints(`Waitlist #${i + 1} · Wants: ${pref}`, 100)
    });
  }
  if (assignOptions.length === 0) return null;

  return {
    flags: DISCORD_EPHEMERAL,
    content: `**Move / Assign Player — ${state.mapName} (Ch. ${state.ch})**`,
    allowed_mentions: { parse: [] },
    components: [
      {
        type: 1,
        components: [
          {
            type: 3, // StringSelect
            custom_id: buildCustomId(state.roomId, "assign_user"),
            placeholder: "Pick a player to move, swap, or assign...",
            options: assignOptions
          }
        ]
      }
    ]
  };
}

export function buildRemovePanelPayload(state: RoomState): {
  flags: number;
  content: string;
  allowed_mentions: { parse: string[] };
  components: DiscordComponent[];
} | null {
  const rows: DiscordComponent[] = [];

  const seatedOrOfferedOptions: Array<{ label: string; value: string; description: string }> = [];
  for (const s of state.spots) {
    if (s.occupant) {
      seatedOrOfferedOptions.push({
        label: truncateCodePoints(s.occupant.ign || s.occupant.name, 100),
        value: opaqueRoomUserId(state, s.occupant.id),
        description: truncateCodePoints(`Spot ${s.index + 1} · ${s.label}`, 100)
      });
    } else if (s.pendingOffer) {
      seatedOrOfferedOptions.push({
        label: truncateCodePoints(s.pendingOffer.user.ign || s.pendingOffer.user.name, 100),
        value: opaqueRoomUserId(state, s.pendingOffer.user.id),
        description: truncateCodePoints(`Cancel offer · Spot ${s.index + 1} · ${s.label}`, 100)
      });
    }
  }
  if (seatedOrOfferedOptions.length > 0) {
    rows.push({
      type: 1,
      components: [
        {
          type: 3, // StringSelect
          custom_id: buildCustomId(state.roomId, "rmseat"),
          placeholder: "Remove seated player / cancel offer...",
          options: seatedOrOfferedOptions
        }
      ]
    });
  }

  const queueOptions = state.queue.slice(0, 25).map((q, i) => ({
    label: truncateCodePoints(q.user.ign || q.user.name, 100),
    value: opaqueRoomUserId(state, q.user.id),
    description: `Waitlist #${i + 1}`
  }));
  if (queueOptions.length > 0) {
    rows.push({
      type: 1,
      components: [
        {
          type: 3,
          custom_id: buildCustomId(state.roomId, "rmq"),
          placeholder: "Remove waitlisted player...",
          options: queueOptions
        }
      ]
    });
  }

  if (rows.length === 0) return null;

  return {
    flags: DISCORD_EPHEMERAL,
    content: `**Remove Player — ${state.mapName} (Ch. ${state.ch})**`,
    allowed_mentions: { parse: [] },
    components: rows
  };
}

export function buildManagePanelPayload(
  state: RoomState,
  opts: { isMod?: boolean; actorId?: string; webUrl?: string } = {}
): {
  flags: number;
  content: string;
  allowed_mentions: { parse: string[] };
  components: DiscordComponent[];
} {
  const rows: DiscordComponent[] = [];

  // Pass Leader (other seated Discord members — never non-Discord guests)
  const leadOptions = state.spots
    .filter(
      (s) => s.occupant !== null && s.occupant.id !== state.leaderId && !isGuestUserId(s.occupant.id)
    )
    .slice(0, 25)
    .map((s) => ({
      label: truncateCodePoints(s.occupant!.ign || s.occupant!.name, 100),
      value: opaqueRoomUserId(state, s.occupant!.id),
      description: truncateCodePoints(`Spot ${s.index + 1} · ${s.label}`, 100)
    }));

  if (leadOptions.length > 0) {
    rows.push({
      type: 1,
      components: [
        {
          type: 3,
          custom_id: buildCustomId(state.roomId, "leadsel"),
          placeholder: "Pass Leader to...",
          options: leadOptions
        }
      ]
    });
  }

  const actionButtons: DiscordComponent[] = [];
  if (opts.isMod && opts.actorId && state.leaderId !== opts.actorId) {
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

export function buildManageAssignTargetPayload(
  state: RoomState,
  targetUserId: string
): {
  flags: number;
  content: string;
  allowed_mentions: { parse: string[] };
  components: DiscordComponent[];
} | null {
  const seatedSpot = state.spots.find((s) => s.occupant?.id === targetUserId);
  const offeredSpot = state.spots.find((s) => s.pendingOffer?.user.id === targetUserId);
  const queuedIdx = state.queue.findIndex((q) => q.user.id === targetUserId);
  const targetUser =
    seatedSpot?.occupant ??
    offeredSpot?.pendingOffer?.user ??
    (queuedIdx !== -1 ? state.queue[queuedIdx]!.user : null);

  if (!targetUser) return null;

  const displayName = targetUser.ign || targetUser.name;
  const rows: DiscordComponent[] = [];

  if (seatedSpot) {
    const moveOptions = state.spots
      .filter((s) => s.index !== seatedSpot.index && !s.pendingOffer)
      .map((s) => ({
        label: truncateCodePoints(`Spot ${s.index + 1} · ${s.label}`, 100),
        value: String(s.index),
        description: truncateCodePoints(
          s.occupant
            ? `Swap with ${s.occupant.ign || s.occupant.name}`
            : "Move to open spot",
          100
        )
      }));
    if (moveOptions.length > 0) {
      rows.push({
        type: 1,
        components: [
          {
            type: 3,
            custom_id: buildCustomId(state.roomId, "seat_to", opaqueRoomUserId(state, targetUserId)),
            placeholder: `Move or swap ${truncateCodePoints(displayName, 40)} to...`,
            options: moveOptions
          }
        ]
      });
    }
  } else if (offeredSpot) {
    const openOptions = state.spots
      .filter((s) => !s.occupant && (!s.pendingOffer || s.index === offeredSpot.index))
      .map((s) => ({
        label: truncateCodePoints(`Spot ${s.index + 1} · ${s.label}`, 100),
        value: String(s.index),
        description: s.index === offeredSpot.index ? "Force-seat on offered spot" : "Force-seat on open spot"
      }));
    if (openOptions.length > 0) {
      rows.push({
        type: 1,
        components: [
          {
            type: 3,
            custom_id: buildCustomId(state.roomId, "seat_to", opaqueRoomUserId(state, targetUserId)),
            placeholder: `Force-seat ${truncateCodePoints(displayName, 40)} (skip claim)...`,
            options: openOptions
          }
        ]
      });
    }
  } else {
    const openOptions = state.spots
      .filter((s) => !s.occupant && !s.pendingOffer)
      .map((s) => ({
        label: truncateCodePoints(`Spot ${s.index + 1} · ${s.label}`, 100),
        value: String(s.index),
        description: "Open platform"
      }));
    if (openOptions.length > 0) {
      if (!isGuestUserId(targetUserId)) {
        rows.push({
          type: 1,
          components: [
            {
              type: 3,
              custom_id: buildCustomId(state.roomId, "offer_to", opaqueRoomUserId(state, targetUserId)),
              placeholder: `⏳ Offer spot (3m claim) to ${truncateCodePoints(displayName, 30)}...`,
              options: openOptions
            }
          ]
        });
      }
      rows.push({
        type: 1,
        components: [
          {
            type: 3,
            custom_id: buildCustomId(state.roomId, "seat_to", opaqueRoomUserId(state, targetUserId)),
            placeholder: `⚡ Seat ${truncateCodePoints(displayName, 30)} immediately...`,
            options: openOptions
          }
        ]
      });
    }
  }

  rows.push({
    type: 1,
    components: [
      {
        type: 2,
        style: 2,
        label: "← Pick Another Player",
        custom_id: buildCustomId(state.roomId, "move_back")
      }
    ]
  });

  const where = seatedSpot
    ? `currently on **${seatedSpot.index + 1} · ${seatedSpot.label}**`
    : offeredSpot
      ? `currently claiming **${offeredSpot.index + 1} · ${offeredSpot.label}**`
      : `Waitlist **#${queuedIdx + 1}**`;

  return {
    flags: DISCORD_EPHEMERAL,
    content: `**Assign / Move ${formatBoardUser(targetUser)}** (${where})${rows.length === 1 ? "\n_No open spots available right now._" : ""}`,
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
      ? truncateCodePoints(`Open: ${openSpots.join(", ")} — or blank for Q`, 100)
      : "All spots full — leave blank to add to Waitlist";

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
              label: `Spot # (1-${state.spots.length}) or leave blank for Waitlist`,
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
    "3. When the Party Leader offers you a spot, click **✓ Claim Spot** within **3 minutes**, or use **🌐 Open in Web** for live chimes and drag-and-drop.",
    "",
    "**Verify your IGN (optional)**",
    "Already verified on [ClassicRank](<https://classicrank.com>)? Linking your IGN verifies you instantly. Otherwise run `/map verify` and whisper the ClassicRank Scanner in game. A verified IGN is locked to you and takes over a matching in-game guest seat.",
    "",
    "**Party Leader controls**",
    "• On the board: **↑ Offer #1**, **+ Add Player** (in-game guests), **Move / Assign**, **Remove Player**.",
    "• **Map Settings:** edit channel (1–40) or spots, pass leadership, bump or end the map.",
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
              placeholder: "e.g. ab12cd34 or https://maplelounge.app/queue/ab12cd34",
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

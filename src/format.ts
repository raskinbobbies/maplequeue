import type { MapPreset, RoomState } from "./types.ts";
import {
  DISCORD_EPHEMERAL,
  DISCORD_IS_COMPONENTS_V2,
  MAX_VISIBLE_QUEUE
} from "./types.ts";
import { buildCustomId, isGuestUserId, truncateCodePoints } from "./discord-security.ts";
import { formatSpotsForEditor, MAP_PRESETS } from "./presets.ts";

function formatBoardUser(user: { id: string; name: string; ign?: string | null }): string {
  if (isGuestUserId(user.id)) {
    return `**${user.ign || user.name}** _(in-game)_`;
  }
  return `<@${user.id}>`;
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

const ACCENT_ACTIVE = 0xe0622d;
const ACCENT_CLOSED = 0x585b63;

function toAscii(text: string): string {
  return text
    .normalize("NFKD")
    .replace(/[^\x20-\x7e]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function compactJoin(items: string[], maxLen: number, delim: string): string {
  if (maxLen <= 0 || items.length === 0) return "";
  const list = items.slice();
  while (list.length > 0) {
    const omitted = items.length - list.length;
    const suffix = omitted > 0 ? `${delim}+${omitted}` : "";
    const candidate = list.join(delim) + suffix;
    if (candidate.length <= maxLen) return candidate;
    list.pop();
  }
  const fallback = `+${items.length}`;
  return fallback.length <= maxLen ? fallback : "";
}

function abbreviateSpotLabel(raw: string, fallbackIndex: number): string {
  const parts = toAscii(raw)
    .split(/[-/ ]+/)
    .filter(Boolean);
  if (parts.length === 0) return `#${fallbackIndex + 1}`;
  const first = parts[0]!.replace(/^Bottom$/i, "Bot").replace(/^Upper$/i, "Up").replace(/^Lower$/i, "Low");
  if (parts.length >= 2) {
    const second = parts[1]!;
    const suffix = second.length <= 2 ? second : second[0]!.toUpperCase();
    return `${first.slice(0, 4)}${suffix}`.slice(0, 6);
  }
  return first.slice(0, 6);
}

export function formatMapleChat(state: RoomState): string {
  const shortMap = toAscii(state.shortName || state.mapName).slice(0, 14) || "Map";
  const head = `Ch${state.ch} ${shortMap} | `;

  // Build unique short labels so e.g. Mid-Left / Mid-Right never collide
  const rawShort = state.spots.map((s) => abbreviateSpotLabel(s.label, s.index));
  const counts = new Map<string, number>();
  for (const lbl of rawShort) {
    const k = lbl.toLowerCase();
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }

  const openFields: string[] = [];
  const filledFields: string[] = [];
  for (const spot of state.spots) {
    const base = rawShort[spot.index]!;
    const label = (counts.get(base.toLowerCase()) ?? 0) > 1 ? `#${spot.index + 1}` : base;
    if (!spot.occupant) {
      openFields.push(`${label}:OPEN`);
    } else {
      const name = toAscii(spot.occupant.ign || spot.occupant.name).slice(0, 12) || "P";
      const lead = spot.occupant.id === state.leaderId ? "(L)" : "";
      filledFields.push(`${label}:${name}${lead}`);
    }
  }

  const leaderIdx = filledFields.findIndex((f) => f.includes("(L)"));
  if (leaderIdx > 0) {
    const [lead] = filledFields.splice(leaderIdx, 1);
    if (lead) filledFields.unshift(lead);
  }
  const allSpots = [...openFields, ...filledFields];
  const queueNames = state.queue.map((q) => toAscii(q.user.ign || q.user.name).slice(0, 12) || "P");

  const queuePrefix = " | Q:";
  const totalBudget = 88 - head.length - queuePrefix.length;
  const reservedForQueue = queueNames.length > 0 ? Math.min(18, queueNames.join(",").length) : 1;
  const spotBudget = Math.max(8, totalBudget - reservedForQueue);

  const spotText = compactJoin(allSpots, spotBudget, " ") || "-";
  const remainingForQueue = Math.max(1, totalBudget - spotText.length);
  const queueText =
    queueNames.length > 0
      ? compactJoin(queueNames, remainingForQueue, ",") || `+${queueNames.length}`
      : "-";

  const result = `${head}${spotText}${queuePrefix}${queueText}`;
  return result.length <= 88 ? result : result.slice(0, 88);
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
  const leaderDisplay = state.leaderId ? `<@${state.leaderId}>` : "_None_";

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

  containerChildren.push({ type: 14, divider: true, spacing: 1 }); // Separator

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

  for (const spot of state.spots) {
    if (spot.occupant) {
      const crown = spot.occupant.id === state.leaderId ? " 👑" : "";
      const since =
        spot.seatedAt !== null && state.status === "active"
          ? ` · <t:${Math.floor(spot.seatedAt / 1000)}:R>`
          : "";
      occupiedBuffer.push(
        `**${spot.index + 1} · ${spot.label}** — ${formatBoardUser(spot.occupant)}${crown}${since}`
      );
    } else if (spot.pendingOffer && state.status === "active") {
      flushOccupied();
      containerChildren.push({
        type: 9, // Section
        components: [
          {
            type: 10,
            content: `**${spot.index + 1} · ${spot.label}** — ⏳ ${formatBoardUser(spot.pendingOffer.user)} · expires <t:${Math.floor(spot.pendingOffer.expiresAt / 1000)}:R>`
          }
        ],
        accessory: {
          type: 2, // Button
          style: 3, // Success (green)
          label: "✓ Claim Spot",
          custom_id: buildCustomId(state.roomId, "claim", spot.index)
        }
      });
    } else if (state.status === "active" && state.queue.length > 0) {
      flushOccupied();
      containerChildren.push({
        type: 9, // Section
        components: [
          {
            type: 10,
            content: `**${spot.index + 1} · ${spot.label}** — 🟢 Open`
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
      occupiedBuffer.push(`**${spot.index + 1} · ${spot.label}** — 🟢 Open`);
    } else {
      occupiedBuffer.push(`**${spot.index + 1} · ${spot.label}** — _Open_`);
    }
  }
  flushOccupied();

  containerChildren.push({ type: 14, divider: true, spacing: 1 });

  const visibleQueue = state.queue.slice(0, MAX_VISIBLE_QUEUE);
  const overflow = state.queue.length - visibleQueue.length;
  const queueLines =
    visibleQueue.length > 0
      ? visibleQueue
          .map((q, i) => {
            const since =
              state.status === "active" ? ` · <t:${Math.floor(q.joinedAt / 1000)}:R>` : "";
            return `**#${i + 1}** ${formatBoardUser(q.user)}${since}`;
          })
          .join("\n") + (overflow > 0 ? `\n_+${overflow} more_` : "")
      : state.status === "active"
        ? "_Empty — click Join Queue below_"
        : "_None_";

  containerChildren.push({
    type: 10,
    content: `**Waitlist (${state.queue.length})**\n${queueLines}`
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
          label: "Maple Chat",
          custom_id: buildCustomId(state.roomId, "maple")
        },
        {
          type: 2,
          style: 2,
          label: "My IGN",
          custom_id: buildCustomId("launcher", "ign")
        }
      ]
    });
    containerChildren.push({
      type: 1, // ActionRow — leader controls
      components: [
        {
          type: 2,
          style: 1, // Primary
          label: "+ Add Player (IGN)",
          custom_id: buildCustomId(state.roomId, "addign")
        },
        {
          type: 2,
          style: 2,
          label: "Manage",
          custom_id: buildCustomId(state.roomId, "manage")
        }
      ]
    });
  } else {
    containerChildren.push({
      type: 10,
      content: "_This map queue has ended._"
    });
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

export function buildManagePanelPayload(state: RoomState): {
  flags: number;
  content: string;
  allowed_mentions: { parse: string[] };
  components: DiscordComponent[];
} {
  const rows: DiscordComponent[] = [];

  // Select 1: Assign / Offer / Move / Swap player (max 25 options)
  const assignOptions: Array<{ label: string; value: string; description: string }> = [];
  for (const s of state.spots) {
    if (s.occupant) {
      assignOptions.push({
        label: truncateCodePoints(s.occupant.ign || s.occupant.name, 100),
        value: s.occupant.id,
        description: truncateCodePoints(`Seated: Spot ${s.index + 1} · ${s.label}`, 100)
      });
    } else if (s.pendingOffer) {
      assignOptions.push({
        label: truncateCodePoints(s.pendingOffer.user.ign || s.pendingOffer.user.name, 100),
        value: s.pendingOffer.user.id,
        description: truncateCodePoints(`Claiming: Spot ${s.index + 1} · ${s.label}`, 100)
      });
    }
  }
  for (let i = 0; i < state.queue.length && assignOptions.length < 25; i++) {
    const q = state.queue[i]!;
    assignOptions.push({
      label: truncateCodePoints(q.user.ign || q.user.name, 100),
      value: q.user.id,
      description: `Waitlist #${i + 1}`
    });
  }
  if (assignOptions.length > 0) {
    rows.push({
      type: 1,
      components: [
        {
          type: 3, // StringSelect
          custom_id: buildCustomId(state.roomId, "assign_user"),
          placeholder: "Assign / Move / Offer player...",
          options: assignOptions
        }
      ]
    });
  }

  // Select 2: Remove seated player or cancel pending offer (max 8 spots <= 25)
  const seatedOrOfferedOptions: Array<{ label: string; value: string; description: string }> = [];
  for (const s of state.spots) {
    if (s.occupant) {
      seatedOrOfferedOptions.push({
        label: truncateCodePoints(s.occupant.ign || s.occupant.name, 100),
        value: s.occupant.id,
        description: truncateCodePoints(`Spot ${s.index + 1} · ${s.label}`, 100)
      });
    } else if (s.pendingOffer) {
      seatedOrOfferedOptions.push({
        label: truncateCodePoints(s.pendingOffer.user.ign || s.pendingOffer.user.name, 100),
        value: s.pendingOffer.user.id,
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

  // Select 3: Remove waitlist player (max 25 queue <= 25)
  const queueOptions = state.queue.slice(0, 25).map((q, i) => ({
    label: truncateCodePoints(q.user.ign || q.user.name, 100),
    value: q.user.id,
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

  // Select 4: Pass Leader (other seated Discord members — never non-Discord guests)
  const leadOptions = state.spots
    .filter(
      (s) => s.occupant !== null && s.occupant.id !== state.leaderId && !isGuestUserId(s.occupant.id)
    )
    .slice(0, 25)
    .map((s) => ({
      label: truncateCodePoints(s.occupant!.ign || s.occupant!.name, 100),
      value: s.occupant!.id,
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

  rows.push({
    type: 1,
    components: [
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
    ]
  });

  return {
    flags: DISCORD_EPHEMERAL,
    content: `**Manage ${state.mapName} (Ch. ${state.ch})**`,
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
            custom_id: buildCustomId(state.roomId, "seat_to", targetUserId),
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
            custom_id: buildCustomId(state.roomId, "seat_to", targetUserId),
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
              custom_id: buildCustomId(state.roomId, "offer_to", targetUserId),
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
            custom_id: buildCustomId(state.roomId, "seat_to", targetUserId),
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
        label: "← Back to Manage",
        custom_id: buildCustomId(state.roomId, "manage_back")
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
              label: "Channel number (1-99)",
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
              "Pick a map below to open a live queue thread. Multiple parties can run at once."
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
                style: 1, // Primary
                label: "Link Maple IGN",
                custom_id: buildCustomId("launcher", "ign")
              }
            ]
          }
        ]
      }
    ]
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
                label: "Channel number (1-99)",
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
              label: "Channel number (1-99)",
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

export function buildLinkIgnModal(): {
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
      custom_id: buildCustomId("launcher", "ign_modal"),
      title: "Link MapleStory Classic IGN",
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

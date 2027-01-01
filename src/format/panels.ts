import { firstReadyWaiter } from "../state/shared.ts";
import { buildCustomId, isGuestUserId, sanitizeNote, truncateCodePoints } from "../discord-security.ts";
import {
  actorUserId,
  canManageRoom,
  formatLeavingIn,
  formatTrainDuration,
  isLeaderPlayer,
  isRoomLeader,
  LEADER_CLAIM_COOLDOWN_ERROR,
  leaderClaimBlocker,
  opaqueRoomUserId,
  sameVerifiedUser,
  type LeaderActor
} from "../state.ts";
import {
  DISCORD_EPHEMERAL,
  ETA_PRESET_MINUTES,
  TRAIN_DURATION_PRESETS,
  type RoomState,
  type Spot
} from "../types.ts";
import {
  ephemeralPanel,
  formatBoardUser,
  formatPreferredSpots,
  selectRow,
  startDelayOptions,
  type DiscordComponent,
  type EphemeralPanel
} from "./shared.ts";

export const TYPE_IGN_VALUE = "__type_ign__";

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

function etaButtons(state: RoomState, target: Spot, userId: string, presets: readonly number[]) {
  const occupantId = opaqueRoomUserId(state, userId);
  const make = (minutes: number) => ({
    type: 2, style: minutes ? 1 : 2, label: minutes ? etaButtonLabel(minutes) : "Clear time",
    custom_id: buildCustomId(state.roomId, "eta_set", `${target.index}_${minutes}_${occupantId}`)
  });
  return { presets: presets.map(make), clear: make(0) };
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
      where: `Waitlist #${i + 1}${q.availableAt && q.availableAt > Date.now() ? ` · Ready in ${Math.ceil((q.availableAt - Date.now()) / 60000)}m` : ""} · Wants: ${formatPreferredSpots(q.preferredSpots, state.spots)}${train}`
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
            ? "Which other spot(s) do you prefer?"
            : "Which spot(s) do you prefer?",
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

  rows.push(selectRow(buildCustomId(state.roomId, "qstart"), "When can you start? (optional)", [
    { label: "Ready now / Clear start time", value: "now" }, ...startDelayOptions()
  ]));
  if (qEntry?.availableAt && qEntry.availableAt > now) {
    content += `\nAvailable from <t:${Math.floor(qEntry.availableAt / 1000)}:f>.`;
  }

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

/** Asks a seated player who is also waiting what "Leave" should drop; null when it is unambiguous. */
export function buildLeaveChoicePayload(state: RoomState, userId: string): EphemeralPanel | null {
  const seated = state.spots.find((s) => s.occupant?.id === userId);
  const offered = state.spots.find((s) => s.pendingOffer?.user.id === userId);
  if (!offered && (!seated || !state.queue.some((q) => q.user.id === userId))) return null;
  const button = (scope: string, label: string, style: number): DiscordComponent => ({
    type: 2,
    style,
    label,
    custom_id: buildCustomId(state.roomId, "leave", scope)
  });
  if (!seated) return offered ? ephemeralPanel(`Decline **${offered.label}**? You will need to rejoin the queue.`,
    [{ type: 1, components: [button("offer", "Decline Offer", 4)] }]) : null;
  const waiting = offered
    ? `have an offer for **${offered.index + 1} · ${offered.label}**`
    : "are in the waitlist";
  return ephemeralPanel(`You're on **${seated.index + 1} · ${seated.label}** and ${waiting}. What should you leave?`, [
    {
      type: 1,
      components: offered
        ? [button("offer", "Decline Offer", 2), button("all", "Leave Spot & Offer", 4)]
        : [button("queue", "Leave Queue Only", 2), button("all", "Leave Spot & Queue", 4)]
    }
  ]);
}

function personalTools(state: RoomState, actor?: LeaderActor): DiscordComponent[] {
  const tools: DiscordComponent[] = [
    { type: 2, style: 2, label: "Request Cover", custom_id: buildCustomId(state.roomId, "cover_menu") },
    { type: 2, style: 2, label: "Verify IGN", custom_id: buildCustomId("launcher", "verify") }
  ];
  if (actor && state.queue.some(q => q.user.id === actorUserId(actor))) {
    tools.unshift({ type: 2, style: 2, label: "Edit queue", custom_id: buildCustomId(state.roomId, "edit_queue") });
  }
  return tools;
}

export function buildLeaderToolsPayload(state: RoomState, limited = false, actor?: LeaderActor): EphemeralPanel {
  const control = (action: string, label: string, style = 2) =>
    ({ type: 2, style, label, custom_id: buildCustomId(state.roomId, action) });
  const admin = limited ? [control("editch", "Edit Ch"), control("editspots", "Edit Spots")]
    : [control("lt_manage", "Map Settings"), control("manager_share", "Manager Code")];
  const personal = personalTools(state, actor);
  if (!limited && actor && !state.spots.some(s => s.occupant?.id === actorUserId(actor) ||
      s.pendingOffer?.user.id === actorUserId(actor)) && !state.queue.some(q => q.user.id === actorUserId(actor)) &&
      selfSeatOptions(state).length) personal.push(control("seat_menu", "Seat myself"));
  const players = buildPlayerListPayload(state).components.slice(0, -1);
  return ephemeralPanel(`**Party Tools — ${state.mapName} (Ch. ${state.ch})** · ${limited ? "Manager" : "Leader"}`, [
    ...players,
    { type: 1, components: [control("addign", "+ Add Player", 1), control("lt_eta", "Set leave time"), ...admin] },
    { type: 1, components: personal },
    ...(limited && actor ? buildLeaderRequestPayload(state, actor, Date.now(), true).components : [])
  ]);
}

export function selfSeatOptions(state: RoomState, now = Date.now()) {
  return state.spots.filter(s => !s.occupant && !s.pendingOffer &&
    !firstReadyWaiter(state, s.index, now));
}

/** Step 1 of Manage/Move Players: pick anyone in the room. */
export function buildPlayerListPayload(
  state: RoomState,
  opts: { showBack?: boolean } = {}
): EphemeralPanel {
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
      { type: 2, style: 1, label: "+ Add Player", custom_id: buildCustomId(state.roomId, "addign") },
      ...(opts.showBack
        ? [{ type: 2, style: 2, label: "← Party Tools", custom_id: buildCustomId(state.roomId, "lt_back") }]
        : [])
    ]
  });
  const empty = options.length === 0 ? "\n_No players in this room or waitlist yet._" : "";
  return ephemeralPanel(`**Move Players — ${state.mapName} (Ch. ${state.ch})**${empty}`, rows);
}

/** The "⏰ Set ETA" panel, or the reason this player cannot use it. */
export function buildEtaPanelPayload(
  state: RoomState,
  actor: LeaderActor,
  isMod: boolean,
  selectedSpot?: number,
  opts: { showBack?: boolean } = {}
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
  const { presets, clear } = etaButtons(state, target, target.occupant.id, ETA_PRESET_MINUTES);
  rows.push({ type: 1, components: [...presets, clear] });
  if (opts.showBack) {
    rows.push({
      type: 1,
      components: [
        { type: 2, style: 2, label: "← Party Tools", custom_id: buildCustomId(state.roomId, "lt_back") }
      ]
    });
  }

  const current =
    target.leavingAt != null
      ? `Leave time <t:${Math.floor(target.leavingAt / 1000)}:t>`
      : "No leave time set";
  return ephemeralPanel(
    `**Leaving in~ — Spot ${target.index + 1} · ${target.label}** (${formatBoardUser(target.occupant)})\n${current}`,
    rows
  );
}

/** Step 2 of Manage Players: every action for one player. */
export function buildPlayerPanelPayload(state: RoomState, targetUserId: string, limited = false): EphemeralPanel | null {
  const seated = state.spots.find((s) => s.occupant?.id === targetUserId);
  const offered = state.spots.find((s) => s.pendingOffer?.user.id === targetUserId);
  const queuedIdx = state.queue.findIndex((q) => q.user.id === targetUserId);
  const target = seated?.occupant ?? offered?.pendingOffer?.user ?? state.queue[queuedIdx]?.user;
  if (!target) return null;

  const start = state.queue[queuedIdx]?.availableAt;
  const later = start && start > Date.now();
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
        value: later && !seated ? `early_${s.index}` : String(s.index),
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
      selectRow(buildCustomId(state.roomId, "mp_seat", arg), later && !seated ? `Seat early / Replace for ${name}...` : `Seat / Replace Spot for ${name}...`, seatOptions)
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
        value: later ? `early_${s.index}` : String(s.index),
        ...(s.occupant ? { description: "Occupant stays until the offer is claimed" } : {})
      }));
    if (offerOptions.length > 0) {
      rows.push(
        selectRow(buildCustomId(state.roomId, "mp_hand", arg),
          `${later ? "Offer early" : "Offer Spot"} to ${name} (${isGuestUserId(targetUserId) ? "no expiry" : "5 min claim"})...`, offerOptions)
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
      ...(queuedIdx !== -1 && isGuestUserId(targetUserId) ? [button("mp_start", "Start time", 2)] : []),
      ...(seated ? [button("mp_off", "Vacate Spot", 2)] : []),
      ...(offered
        ? [button("mp_unoffer", seated ? "Cancel Offer" : "Cancel Offer (removes player)", 2)]
        : []),
      ...(limited || isLeaderPlayer(state, target) ? [] : [button("mp_lead", "👑 Pass Leader", 1)]),
      button("mp_remove", "Remove from Room", 4),
      { type: 2, style: 2, label: "← Back", custom_id: buildCustomId(state.roomId, "mp_back") }
    ]
  });

  const leaving =
    seated?.leavingAt != null ? ` · leave time <t:${Math.floor(seated.leavingAt / 1000)}:t>` : "";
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
  const availability = later ? `\nAvailable from <t:${Math.floor(start / 1000)}:f>. Confirm they’re ready before offering early.` : "";
  return ephemeralPanel(`**Manage ${formatBoardUser(target)}** (${where})${availability}`, rows);
}

/** Shown to non-managers who open Party Tools / Map Settings: a way out when the Leader is AFK. */
export function buildLeaderRequestPayload(
  state: RoomState,
  actor: LeaderActor,
  now: number = Date.now(),
  forManager = false
): EphemeralPanel {
  const uid = actorUserId(actor);
  const seated = state.spots.find(s => s.occupant?.id === uid);
  const time = seated ? `\nSet leave time for **${seated.label}**${seated.leavingAt ? ` · currently <t:${Math.floor(seated.leavingAt / 1000)}:t>` : ""}` : "";
  const actionRow = (btn?: DiscordComponent): DiscordComponent[] => {
    if (forManager) return btn ? [{ type: 1, components: [btn] }] : [];
    const rows: DiscordComponent[] = [];
    const personal = personalTools(state, actor);
    if (seated) {
      const { presets, clear } = etaButtons(state, seated, uid, [15, 30, 45, 60, 120]);
      rows.push({ type: 1, components: presets });
      personal.unshift(clear);
    }
    rows.push({ type: 1, components: personal });
    rows.push({ type: 1, components: [...(btn ? [btn] : []), button("manager_enter", "Enter Manager Code", 2)] });
    return rows;
  };
  const button = (action: string, label: string, style: number): DiscordComponent => ({
    type: 2,
    style,
    label,
    custom_id: buildCustomId(state.roomId, action)
  });
  const panel = (detail: string, btn?: DiscordComponent) =>
    ephemeralPanel(`**Party Tools**${time}\n${detail}`, actionRow(btn));
  const claim = state.pendingLeaderClaim;
  const isOwnClaim =
    claim &&
    (claim.requester.id === uid ||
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

export function buildManagePanelPayload(
  state: RoomState,
  opts: { isMod?: boolean; actor?: LeaderActor; webUrl?: string; showBack?: boolean } = {}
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
      label: "Close Map",
      custom_id: buildCustomId(state.roomId, "close")
    }
  );
  rows.push({
    type: 1,
    components: actionButtons
  });

  const footerButtons: DiscordComponent[] = [];
  if (opts.webUrl) {
    footerButtons.push({
      type: 2,
      style: 5, // Link
      label: "🌐 Open Synced Web Room (MapleLounge)",
      url: opts.webUrl
    });
  }
  if (opts.showBack) {
    footerButtons.push({
      type: 2,
      style: 2, // Secondary
      label: "← Party Tools",
      custom_id: buildCustomId(state.roomId, "lt_back")
    });
  }
  if (footerButtons.length > 0) {
    rows.push({
      type: 1,
      components: footerButtons
    });
  }

  return {
    flags: DISCORD_EPHEMERAL,
    content: `**Map Settings — ${state.mapName} (Ch. ${state.ch})**`,
    allowed_mentions: { parse: [] },
    components: rows
  };
}

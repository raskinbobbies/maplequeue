import { emojiName, platformMonsters } from "../platform-monsters.ts";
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

function offerDeadline(expiresAt: number | null): string {
  return expiresAt === null ? "No expiry" : `expires <t:${Math.floor(expiresAt / 1000)}:R>`;
}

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
    if (textLength(payload.components) <= MAX_BOARD_TEXT) return payload;
    // Preserve the first waiter and offer context ahead of decorative icons.
    if (spotLimit === 1 && opts.monsterIds) {
      opts = { ...opts, monsterIds: undefined };
      payload = renderBoard(state, opts, spotLimit, now);
      if (textLength(payload.components) <= MAX_BOARD_TEXT) return payload;
    }
  }
  return payload;
}

// Discord renders wall times in each viewer's zone. The room clock refreshes
// the elapsed durations, which Discord's relative timestamps round to hours.
function localClock(at: number, now: number): string {
  return `<t:${Math.floor(at / 1000)}:${at - now > 12 * 3600_000 ? "f" : "t"}>`;
}

function elapsed(ms: number): string {
  return ms < 60_000 ? "<1m" : formatTrainDuration(Math.floor(ms / 60_000)).slice(1);
}

function departure(at: number, now: number): string {
  if (at < now) return `🔴 Over by ${elapsed(now - at)}`;
  if (at === now) return "🟠 Due now";
  const left = formatTrainDuration(Math.ceil((at - now) / 60_000)).slice(1);
  return `🟠 Leaving ${localClock(at, now)} · ${left} left`;
}

function renderBoard(
  state: RoomState,
  opts: BoardPayloadOptions,
  spotLimit: number,
  now: number
): DiscordMessagePayload {
  const activeCount = state.spots.filter((s) => s.occupant !== null).length;
  const openCount = state.spots.length - activeCount;
  const capacity = `${activeCount}/${state.spots.length}`;
  const statusTag = state.status === "closed" ? "Closed"
    : openCount > 0 ? `${capacity} active · ${openCount} open` : `${capacity} Full`;
  const leaderDisplay = formatLeaderHeader(state);
  const claim = state.status === "active" ? state.pendingLeaderClaim : null;
  const claimLine = claim
    ? `\n⏳ **${claim.requester.ign || claim.requester.name}** requested Leadership — transfers <t:${Math.floor(claim.expiresAt / 1000)}:R> unless Leader clicks **Keep Leader**.`
    : "";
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
  const boardInfo = [
    `## ${state.mapName} · Ch. ${state.ch} · ${state.world}`,
    `👑 ${state.leaderId ? leaderDisplay : "No leader"} · **${statusTag}** · ${state.queue.length} queued`
  ];
  if (claimLine) boardInfo.push(claimLine.trimStart());
  const header = { type: 10, content: boardInfo.join("\n") };
  const rows: DiscordComponent[] = [];
  const divider = () => ({ type: 14, divider: true, spacing: 1 });

  const waiterLine = (rank: number, entry: RoomState["queue"][number]): string => {
    const active = state.status === "active";
    const since = active ? ` · ${elapsed(now - entry.joinedAt)} waiting` : "";
    const any = entry.preferredSpots?.length ? "" : " · Any";
    const details = [];
    if (active && entry.availableAt) {
      details.push(entry.availableAt > now ? `Starts ${localClock(entry.availableAt, now)}` : "Ready now");
    }
    if (entry.trainMinutes) details.push(`${formatTrainDuration(entry.trainMinutes)} training`);
    const timing = details.length ? `\n> 　 ${details.join(" · ")}` : "";
    return `> ↳ \`#${rank}\` ${formatBoardUser(entry.user)}${since}${any}${timing}`;
  };
  for (const spot of state.spots) {
    const waiters = eligible(spot);
    const first = firstReadyWaiter(state, spot.index, now)?.user;
    const lines = waiters.slice(0, spotLimit).map((entry, i) => waiterLine(i + 1, entry));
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
    const offer = state.status === "active" ? spot.pendingOffer : null;
    const icons = opts.monsterIds ? platformMonsters(state.mapSlug, spot).map(key => {
      const id = opts.monsterIds?.[key];
      return id ? `<:${emojiName(key)}:${id}>` : "";
    }).join("") : "";
    const heading = `**${spot.index + 1} · ${icons ? icons + " " : ""}${spot.label}**`;
    let content: string;
    if (spot.occupant) {
      const crown = isLeaderPlayer(state, spot.occupant) ? " 👑" : "";
      const since = spot.seatedAt !== null && state.status === "active" ? ` · ${elapsed(now - spot.seatedAt)} seated` : "";
      content = `${heading} — ${formatBoardUser(spot.occupant)}${crown}${since}`;
      if (spot.leavingAt != null && state.status === "active") content += `\n　${departure(spot.leavingAt, now)}`;
    } else {
      content = `${heading} — ${offer ? "" : state.status === "active" ? "🟢 Open" : "_Open_"}`;
    }
    if (offer) {
      const prefix = spot.occupant ? "\n↳ ⏳ Offered to " : "⏳ ";
      content += `${prefix}${formatBoardUser(offer.user)} · ${offerDeadline(offer.expiresAt)}`;
    }
    content += formatSpotNote(spot.note);
    if (queueLine && (spot.occupant || state.status === "active")) content += `\n${queueLine}`;

    const accessory = offer ? {
      type: 2, style: 3, label: "✓ Claim Spot", custom_id: buildCustomId(state.roomId, "claim", spot.index)
    } : state.status === "active" ? nextButton : null;
    const text = { type: 10, content };
    if (rows.length) rows.push(divider());
    rows.push(accessory ? { type: 9, components: [text], accessory } : text);
  }

  const roomLink = state.webCode ? `[Share room](<${buildWebRoomUrl(state.webCode)}>) · ` : "";
  const footerText = `-# ${roomLink}Unofficial · Data & avatars by [ClassicRank](<https://classicrank.com>)`;

  const footer = { type: 10, content: footerText };
  const controls: DiscordComponent[] = [];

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

    controls.push({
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
    controls.push({
      type: 10,
      content: "_This map queue has ended._"
    });
    if (state.status === "closed") {
      controls.push({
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

  // Reserve every platform divider and action first. At maximum capacity, share
  // the first and last text blocks with the header and footer to fit Discord's 40.
  const budget = 40 - 1 - countComponents(containerChildren) - countComponents(rows) - countComponents(controls);
  const rowText = (row: DiscordComponent) => row.type === 9 ? (row.components as DiscordComponent[])[0]! : row;
  if (budget >= 5 && containerChildren.length) containerChildren.push(divider());
  if (budget >= 1) containerChildren.push(header);
  else {
    const first = rowText(rows[0]!);
    first.content = `${header.content}\n${first.content}`;
  }
  if (budget >= 4) containerChildren.push(divider());
  containerChildren.push(...rows);
  if (budget >= 3) containerChildren.push(divider());
  if (budget >= 2) containerChildren.push(footer);
  else {
    const last = rowText(rows[rows.length - 1]!);
    last.content = `${last.content}\n${footerText}`;
  }
  containerChildren.push(...controls);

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
    "3. If you joined yourself, click **✓ Claim Spot** within **5 minutes** or rejoin at the back. Offers to manually added guests have no expiry.",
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

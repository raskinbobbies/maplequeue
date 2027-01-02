import type { MonsterIds } from "../platform-monsters.ts";
import { isGuestUserId, sanitizeNote, truncateCodePoints } from "../discord-security.ts";
import { formatTrainDuration } from "../state/queue-ops.ts";
import { DISCORD_EPHEMERAL, START_DELAY_PRESETS, type RoomState } from "../types.ts";

export const ACCENT_ACTIVE = 0xe0622d;
export const ACCENT_CLOSED = 0x585b63;

export interface DiscordComponent {
  type: number;
  [key: string]: unknown;
}

export interface BoardPayloadOptions {
  monsterIds?: MonsterIds;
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

export interface EphemeralPanel {
  flags: number;
  content: string;
  allowed_mentions: { parse: string[] };
  components: DiscordComponent[];
}

export function formatBoardUser(user: {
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
export function formatSpotNote(note: string | null | undefined): string {
  const clean = sanitizeNote(note)?.replace(/`/g, "").trim();
  if (!clean) return "";
  const escaped = clean
    .replace(/[\\*_~|<>[\]()]/g, "\\$&")
    .replace(/@/g, "@\u200b")
    .replace(/:\/\//g, ":\u200b//");
  return `\n-# *${escaped}*`;
}

export function formatLeaderHeader(state: RoomState): string {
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

export function formatPreferredSpots(
  preferredSpots: number[] | undefined,
  spots: RoomState["spots"]
): string {
  if (!preferredSpots || preferredSpots.length === 0) return "Any";
  const labels = preferredSpots
    .filter((idx) => idx >= 0 && idx < spots.length)
    .map((idx) => spots[idx]?.label ?? `#${idx + 1}`);
  return labels.length > 0 ? labels.join(", ") : "Any";
}

export function ephemeralPanel(content: string, components: DiscordComponent[]): EphemeralPanel {
  return { flags: DISCORD_EPHEMERAL, content, allowed_mentions: { parse: [] }, components };
}

export function startDelayOptions() {
  return START_DELAY_PRESETS.map(minutes => ({
    label: `In ${formatTrainDuration(minutes).slice(1)}`, value: String(minutes)
  }));
}

export function selectRow(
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

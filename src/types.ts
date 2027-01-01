export type World = "Windia" | "Zenith";

export interface UserRef {
  id: string;
  name: string;
  avatar: string | null;
  ign?: string | null;
  maplePhotoUrl?: string | null;
  level?: number | null;
  verified?: boolean;
  /** World the verification was proven in; cross-device Leader matching requires it. */
  verifiedWorld?: World;
  /** World of a guild-linked IGN; only set on live Discord actors, for `ign_*` Leader matching. */
  world?: World;
}

export interface LeaderClaim {
  requester: UserRef;
  requestedAt: number;
  expiresAt: number;
}

export interface UserProfile {
  userId: string;
  ign: string;
  world: World;
  job: string | null;
  level: number | null;
  photoUrl: string;
  verified?: boolean;
  verifiedAt?: number | null;
  updatedAt: number;
}

export interface PendingOffer {
  user: UserRef;
  offeredAt: number;
  /** Restore if an early offer is returned to the queue. */
  availableAt?: number;
  /** Offers to manually added guests stay open until resolved. */
  expiresAt: number | null;
  /** Optional planned training duration carried from the queue entry (minutes). */
  trainMinutes?: number | null;
}

export interface Spot {
  index: number;
  label: string;
  x: number;
  y: number;
  note?: string | null;
  occupant: UserRef | null;
  seatedAt: number | null;
  /** When the occupant plans to leave (epoch ms); null/absent when unset. */
  leavingAt?: number | null;
  pendingOffer?: PendingOffer | null;
  /** When the occupant took this spot; `seatedAt` survives moves and swaps, this does not. */
  spotSeatedAt?: number | null;
  /** Last time someone pinged Discord asking for cover on this spot (epoch ms). */
  coverRequestedAt?: number | null;
}

export type SpotHistoryReason =
  | "left"
  | "removed"
  | "replaced"
  | "moved"
  | "swapped"
  | "vacated"
  | "closed";

/** A finished stay on one spot. Holds no user IDs, so it is safe to send to the Web. */
export interface SpotHistoryEntry {
  ign: string;
  maplePhotoUrl: string | null;
  verified?: boolean;
  spotIndex: number;
  spotLabel: string;
  startedAt: number;
  endedAt: number;
  reason: SpotHistoryReason;
}

export interface QueueEntry {
  /** Earliest requested start in Unix milliseconds. Omitted when unspecified. */
  availableAt?: number;
  user: UserRef;
  joinedAt: number;
  preferredSpots?: number[];
  /** A seated player asked for "Any other spot"; `preferredSpots` lists what that means now. */
  anyOtherSpot?: boolean;
  /** Optional planned training duration in minutes; pre-fills leavingAt when seated. */
  trainMinutes?: number | null;
}

export interface RoomState {
  roomId: string;
  guildId: string;
  channelId: string;
  messageId: string | null;
  source?: "discord" | "web";
  webCode?: string | null;
  discordLinked?: boolean;
  publicSalt?: string;
  publicAliases?: Record<string, string>;
  mapSlug: string;
  mapName: string;
  shortName: string;
  ch: number;
  world: World;
  leaderId: string | null;
  leaderName?: string | null;
  /** Snapshot of the Leader, kept even while they hold no platform or queue entry. */
  leader?: UserRef | null;
  pendingLeaderClaim?: LeaderClaim | null;
  leaderClaimCooldownUntil?: number | null;
  /** Internal alarm deadline. Refreshing levels does not count as room activity. */
  nextLevelRefreshAt?: number;
  /** Discord board timers only. A null tick pauses edits until the next room change. */
  etaRefresh?: { revision: number; lastAt: number | null };
  /** Internal ClassicRank results for this room's world. Never carries identity or proof. */
  rankProfiles?: Array<{ ign: string; level: number | null; photoUrl: string | null }>;
  /** Public rotation nonce only. Neither a code nor a credential. */
  managerVersion?: string;
  /** Internal Discord identities, never included in public room views. */
  managerDiscordIds?: string[];
  /** Web serialization only: the Leader is a typed IGN that nobody holds by ID. */
  leaderIsIgnPlaceholder?: boolean;
  /** Last distinct IGNs seen in this map room, most recent first. */
  recentPlayers?: UserRef[];
  spots: Spot[];
  queue: QueueEntry[];
  /** Oldest first, capped at MAX_SPOT_HISTORY. Shown on the Web only. */
  spotHistory?: SpotHistoryEntry[];
  status: "opening" | "active" | "closed";
  revision: number;
  visualRevision: number;
  lastAttachmentId: string | null;
  lastAttachmentFilename: string | null;
  lastRenderedVisualRevision: number;
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
}

export interface PresetSpot {
  label: string;
  x: number;
  y: number;
  note?: string | null;
}

export interface MapPreset {
  slug: string;
  mapId?: string;
  aspect: number;
  name: string;
  shortName: string;
  aliases: string[];
  spots: PresetSpot[];
}

export interface Env {
  MAP_ROOMS: DurableObjectNamespace;
  DISCORD_PUBLIC_KEY: string;
  DISCORD_BOT_TOKEN: string;
  DISCORD_APPLICATION_ID: string;
  CLASSICRANK_API_KEY?: string;
}

export const MAX_SPOTS = 8;
export const MAX_CHANNEL = 40;
export const MAX_QUEUE = 25;
export const MAX_SPOT_NOTE = 60;
export const MAX_VISIBLE_QUEUE = 10;
export const MAX_VISUAL_QUEUE = 5;
export const MAX_VISUAL_SPOT_WAITERS = 2;
export const ROOM_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const CLOSED_ROOM_PURGE_MS = 24 * 60 * 60 * 1000;
export const OFFER_TTL_MS = 5 * 60 * 1000;
export const LEADER_CLAIM_TTL_MS = 3 * 60 * 1000;
export const LEADER_CLAIM_COOLDOWN_MS = 3 * 60 * 1000;
export const COVER_REQUEST_COOLDOWN_MS = 5 * 60 * 1000;
export const MAX_RECENT_PLAYERS = 8;
export const MAX_SPOT_HISTORY = 100;
export const OPENING_TIMEOUT_MS = 45 * 1000;
export const MAX_ETA_MINUTES = 720;
export const ETA_PRESET_MINUTES = [15, 30, 60, 120] as const;
export const START_DELAY_PRESETS = [5, 10, 15, 20, 30, 45, 60, 75, 90, 120, 150, 180, 240, 300, 360, 480, 600, 720] as const;
export const TRAIN_DURATION_PRESETS = [30, 60, 90, 120, 180, 240] as const;
export const PING_TTL_MS = 10 * 60 * 1000;
/** Discord only dedupes a message nonce for a few minutes, so a retry later than this could post twice. */
export const EXPIRY_PING_MAX_AGE_MS = 2 * 60 * 1000;
export const SYNC_RECOVERY_ALARM_MS = 15 * 1000;
export const DISCORD_IS_COMPONENTS_V2 = 1 << 15; // 32768
export const DISCORD_EPHEMERAL = 1 << 6; // 64

export interface DiscordUser {
  id: string;
  username: string;
  global_name?: string | null;
  avatar?: string | null;
}

export interface DiscordMember {
  user?: DiscordUser;
  nick?: string | null;
  avatar?: string | null;
  permissions?: string;
}

export interface DiscordOption {
  name: string;
  type: number;
  value?: string | number | boolean;
  options?: DiscordOption[];
  focused?: boolean;
}

export interface DiscordAttachment {
  id: string;
  url: string;
  proxy_url?: string;
  filename?: string;
  content_type?: string;
  size?: number;
}

export interface DiscordInteraction {
  id: string;
  application_id?: string;
  type: number;
  token: string;
  guild_id?: string;
  channel_id?: string;
  channel?: { id?: string; type?: number };
  app_permissions?: string;
  member?: DiscordMember;
  user?: DiscordUser;
  message?: { id: string; content?: string };
  data?: {
    name?: string;
    custom_id?: string;
    values?: string[];
    options?: DiscordOption[];
    resolved?: {
      attachments?: Record<string, DiscordAttachment>;
    };
    components?: Array<{
      type: number;
      component?: { type: number; custom_id?: string; value?: string; values?: string[] };
      components?: Array<{ type: number; custom_id?: string; value?: string }>;
    }>;
  };
}

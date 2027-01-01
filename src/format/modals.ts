import { buildCustomId, truncateCodePoints } from "../discord-security.ts";
import { formatSpotsForEditor } from "../presets.ts";
import { formatTrainDuration } from "../state.ts";
import { TRAIN_DURATION_PRESETS, type MapPreset, type RoomState } from "../types.ts";
import { startDelayOptions, type DiscordComponent } from "./shared.ts";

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
          type: 18,
          label: "Exact In-Game Name (ClassicRank)",
          component: {
            type: 4, custom_id: "ign", style: 1, placeholder: "e.g. Asianeu",
            min_length: 2, max_length: 13, required: true
          }
        },
        {
          type: 18,
          label: `Spot 1-${state.spots.length}, q# to queue, or blank (any)`,
          component: {
            type: 4, custom_id: "spot", style: 1, placeholder: spotHint, max_length: 24, required: false
          }
        },
        {
          type: 18,
          label: "When can they start?",
          description: "Choosing a later start queues them even if the spot is open.",
          component: {
            type: 3, custom_id: "start", placeholder: "Choose a delay", required: false,
            min_values: 0, max_values: 1, options: startDelayOptions()
          }
        },
        {
          type: 18,
          label: "Training duration",
          description: "The timer starts when the player gets a spot.",
          component: {
            type: 3, custom_id: "train", placeholder: "Not sure", required: false,
            min_values: 0, max_values: 1,
            options: TRAIN_DURATION_PRESETS.map(minutes => ({
              label: formatTrainDuration(minutes).slice(1), value: String(minutes)
            }))
          }
        }
      ]
    }
  };
}

export function buildEditSpotsModal(state: RoomState, allowDefault = true): {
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

  if (allowDefault && state.mapSlug !== "custom") {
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

export function buildLauncherOpenModal(preset: MapPreset | null, world = "Windia"): {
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
                value: world,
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
              value: world,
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

export function buildLinkIgnModal(autoJoinRoomId?: string, state?: RoomState): {
  type: number;
  data: {
    custom_id: string;
    title: string;
    components: DiscordComponent[];
  };
} {
  const world = state?.world ?? "Windia";
  if (autoJoinRoomId && state) {
    return { type: 9, data: {
      custom_id: buildCustomId("launcher", "ign_modal", autoJoinRoomId),
      title: `Link IGN & Join · ${world}`,
      components: [
        { type: 18, label: `Exact IGN on ${world}`, component:
          { type: 4, custom_id: "ign", style: 1, max_length: 13, required: true } },
        ...joinFields(state)
      ]
    } };
  }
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
              value: world,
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

export function joinFields(state: RoomState, userId?: string) {
  return [
    { type: 18, label: "Queue for", component: joinChoice(state, "platforms", userId) },
    { type: 18, label: "When can you start?", description: "Leave blank if ready now. You keep your rank until then.",
      component: { type: 3, custom_id: "start", placeholder: "Ready now", required: false,
        min_values: 0, max_values: 1, options: startDelayOptions() } }
  ];
}

export function joinChoice(state: RoomState, id: string, userId?: string) {
  const spots = state.spots.filter(s => !userId || s.occupant?.id !== userId);
  const options = [{ label: spots.length < state.spots.length ? "Any other platform" : "Any platform", value: "any" },
    ...spots.map(s => ({ label: truncateCodePoints(`${s.index + 1} · ${s.label}`, 100), value: String(s.index) }))];
  return { type: 3, custom_id: id, placeholder: "Choose platforms or Any", min_values: 1, max_values: options.length, options };
}

export function joinPreferences(values: string[], state: RoomState) {
  if (values.length === 1 && values[0] === "any") return [];
  if (!values.length || values.some(v => !/^\d$/.test(v) || !state.spots[Number(v)])) return null;
  return values.map(Number);
}

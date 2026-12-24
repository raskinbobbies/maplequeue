import type { MapPreset, PresetSpot } from "./types.ts";
import { MAX_SPOTS } from "./types.ts";
import { sanitizeLabel } from "./discord-security.ts";

export const MAP_PRESETS: readonly MapPreset[] = [
  {
    slug: "pd3",
    mapId: "010006110",
    aspect: 0.8,
    name: "Perilous Descent III",
    shortName: "PD3",
    aliases: ["perilous descent 3", "perilous", "pd3"],
    spots: [
      { label: "Top", x: 0.36, y: 0.21 },
      { label: "Mid-Right", x: 0.82, y: 0.39 },
      { label: "Lower", x: 0.66, y: 0.74 },
      { label: "Bot", x: 0.46, y: 0.89 }
    ]
  },
  {
    slug: "rotting2",
    mapId: "010006142",
    aspect: 0.41,
    name: "Rotting Shaft II",
    shortName: "Rot2",
    aliases: ["rotting shaft 2", "rotting2", "rot2", "rs2"],
    spots: [
      { label: "Top", x: 0.5, y: 0.16 },
      { label: "Upper", x: 0.5, y: 0.39 },
      { label: "Lower", x: 0.5, y: 0.62 },
      { label: "Bot", x: 0.5, y: 0.86 }
    ]
  },
  {
    slug: "rotting1",
    mapId: "010006141",
    aspect: 0.41,
    name: "Rotting Shaft I",
    shortName: "Rot1",
    aliases: ["rotting shaft 1", "rotting1", "rot1", "rs1"],
    spots: [
      { label: "Top", x: 0.5, y: 0.16 },
      { label: "Upper", x: 0.5, y: 0.39 },
      { label: "Lower", x: 0.5, y: 0.62 },
      { label: "Bot", x: 0.5, y: 0.86 }
    ]
  },
  {
    slug: "pd2",
    mapId: "010006100",
    aspect: 0.56,
    name: "Perilous Descent II",
    shortName: "PD2",
    aliases: ["perilous descent 2", "pd2"],
    spots: [
      { label: "Top", x: 0.48, y: 0.2 },
      { label: "Upper", x: 0.52, y: 0.45 },
      { label: "Lower", x: 0.45, y: 0.68 },
      { label: "Bot", x: 0.52, y: 0.88 }
    ]
  },
  {
    slug: "golems3",
    mapId: "010001105",
    aspect: 1.62,
    name: "Golem's Temple III",
    shortName: "GT3",
    aliases: ["golems", "golem temple 3", "gt3"],
    spots: [
      { label: "Top", x: 0.62, y: 0.34 },
      { label: "Mid", x: 0.42, y: 0.6 },
      { label: "Bot", x: 0.64, y: 0.84 }
    ]
  },
  {
    slug: "fog",
    aspect: 1.0,
    name: "The Forest of Golem",
    shortName: "FoG",
    aliases: ["fog", "forest of golem"],
    spots: [
      { label: "Top", x: 0.5, y: 0.28 },
      { label: "Mid", x: 0.5, y: 0.56 },
      { label: "Bot", x: 0.5, y: 0.84 }
    ]
  },
  {
    slug: "ant1",
    mapId: "010005060",
    aspect: 1.32,
    name: "Ant Tunnel I",
    shortName: "Ant1",
    aliases: ["ant tunnel", "ant1", "horny mushrooms"],
    spots: [
      { label: "Top", x: 0.5, y: 0.28 },
      { label: "Mid-Left", x: 0.28, y: 0.56 },
      { label: "Mid-Right", x: 0.72, y: 0.56 },
      { label: "Bot", x: 0.5, y: 0.84 }
    ]
  },
  {
    slug: "wildboar2",
    mapId: "010004091",
    aspect: 0.93,
    name: "The Land of Wild Boar II",
    shortName: "Boar2",
    aliases: ["wild boar", "boars", "boar2"],
    spots: [
      { label: "Top", x: 0.5, y: 0.26 },
      { label: "Mid", x: 0.5, y: 0.56 },
      { label: "Bot", x: 0.5, y: 0.84 }
    ]
  },
  {
    slug: "monkey1",
    mapId: "010002022",
    aspect: 0.38,
    name: "Tree Dungeon, Monkey Forest I",
    shortName: "Monkey1",
    aliases: ["monkey forest", "monkeys", "mf1"],
    spots: [
      { label: "Top", x: 0.5, y: 0.2 },
      { label: "Mid", x: 0.5, y: 0.52 },
      { label: "Bot", x: 0.5, y: 0.84 }
    ]
  },
  {
    slug: "himes",
    aspect: 3.5,
    name: "Encounter with the Buddha (Himes)",
    shortName: "Himes",
    aliases: ["himes", "buddha", "dreamy ghost"],
    spots: [
      { label: "Left", x: 0.2, y: 0.72 },
      { label: "Mid", x: 0.48, y: 0.72 },
      { label: "Buddha HS", x: 0.69, y: 0.48 },
      { label: "Right", x: 0.85, y: 0.72 }
    ]
  },
  {
    slug: "gs2",
    aspect: 2.28,
    name: "Ghost Ship 2",
    shortName: "GS2",
    aliases: ["gs2", "ghost ship"],
    spots: [
      { label: "Top", x: 0.34, y: 0.34 },
      { label: "Mid", x: 0.66, y: 0.58 },
      { label: "Bot", x: 0.4, y: 0.84 }
    ]
  },
  {
    slug: "coolies",
    aspect: 1.4,
    name: "Forest of Dead Trees IV",
    shortName: "Coolies",
    aliases: ["coolies", "fodt4", "dead trees", "zombies"],
    spots: [
      { label: "Top", x: 0.5, y: 0.24 },
      { label: "Mid-Left", x: 0.28, y: 0.54 },
      { label: "Mid-Right", x: 0.72, y: 0.54 },
      { label: "Bot", x: 0.5, y: 0.82 }
    ]
  },
  {
    slug: "gobies",
    aspect: 1.7,
    name: "Deep Sea Gorge II",
    shortName: "Gobies",
    aliases: ["gobies", "dsg2", "goby"],
    spots: [
      { label: "Left", x: 0.22, y: 0.58 },
      { label: "Mid", x: 0.5, y: 0.46 },
      { label: "Right", x: 0.78, y: 0.62 }
    ]
  },
  {
    slug: "skeles",
    aspect: 1.35,
    name: "The Dragon Nest Left Behind",
    shortName: "Skeles",
    aliases: ["skeles", "dnlb", "skelegons", "dragon nest"],
    spots: [
      { label: "Top", x: 0.5, y: 0.26 },
      { label: "Mid", x: 0.36, y: 0.56 },
      { label: "Bot", x: 0.62, y: 0.84 }
    ]
  }
];

export function resolvePreset(raw: string): MapPreset | null {
  const q = raw.trim().toLowerCase();
  if (!q) return null;
  return (
    MAP_PRESETS.find(
      (p) =>
        p.slug === q ||
        p.name.toLowerCase() === q ||
        p.shortName.toLowerCase() === q ||
        p.aliases.some((a) => a === q)
    ) ?? null
  );
}

export function autocompletePresets(query: string): Array<{ name: string; value: string }> {
  const q = query.trim().toLowerCase();
  const matches = MAP_PRESETS.filter(
    (p) =>
      !q ||
      p.slug.includes(q) ||
      p.name.toLowerCase().includes(q) ||
      p.shortName.toLowerCase().includes(q) ||
      p.aliases.some((a) => a.includes(q))
  );
  return matches.slice(0, 25).map((p) => ({
    name: `${p.name} (${p.spots.map((s) => s.label).join(" / ")})`.slice(0, 100),
    value: p.slug
  }));
}

export function parseCustomPlatforms(raw: string, preset?: MapPreset | null): PresetSpot[] {
  const seen = new Set<string>();
  const labels: string[] = [];
  for (const part of raw.split(",")) {
    const clean = sanitizeLabel(part, 24);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    labels.push(clean);
    if (labels.length >= MAX_SPOTS) break;
  }

  // When renaming spots on a known preset, preserve its real minimap coordinates
  if (preset && labels.length > 0) {
    if (labels.length === preset.spots.length) {
      return labels.map((label, i) => ({
        label,
        x: preset.spots[i]!.x,
        y: preset.spots[i]!.y
      }));
    }
    if (preset.aspect < 0.85) {
      return labels.map((label, i) => ({
        label,
        x: 0.5,
        y:
          labels.length === 1
            ? 0.5
            : Number((0.16 + (i / (labels.length - 1)) * 0.7).toFixed(3))
      }));
    }
  }

  const cols = labels.length <= 4 ? labels.length : Math.ceil(labels.length / 2);
  const rows = labels.length <= 4 ? 1 : 2;
  return labels.map((label, i) => {
    const col = i % cols;
    const row = Math.floor(i / cols);
    return {
      label,
      x: Number(((col + 0.5) / cols).toFixed(3)),
      y: rows === 1 ? 0.56 : row === 0 ? 0.34 : 0.76
    };
  });
}

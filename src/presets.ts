import type { MapPreset, PresetSpot } from "./types.ts";
import { MAX_SPOTS } from "./types.ts";
import { sanitizeLabel } from "./discord-security.ts";

export const MAP_PRESETS: readonly MapPreset[] = [
  {
    slug: "pd3",
    name: "Perilous Descent III",
    shortName: "PD3",
    aliases: ["perilous descent 3", "perilous", "pd3"],
    spots: [
      { label: "Top", x: 0.5, y: 0.22 },
      { label: "Mid-Left", x: 0.27, y: 0.5 },
      { label: "Mid-Right", x: 0.73, y: 0.5 },
      { label: "Bot", x: 0.5, y: 0.8 }
    ]
  },
  {
    slug: "rotting2",
    name: "Rotting Shaft II",
    shortName: "Rot2",
    aliases: ["rotting shaft 2", "rotting2", "rot2", "rs2"],
    spots: [
      { label: "Top", x: 0.5, y: 0.2 },
      { label: "Upper", x: 0.34, y: 0.44 },
      { label: "Lower", x: 0.66, y: 0.64 },
      { label: "Bot", x: 0.5, y: 0.85 }
    ]
  },
  {
    slug: "himes",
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
    slug: "fog",
    name: "The Forest of Golem",
    shortName: "FoG",
    aliases: ["fog", "golems", "forest of golem"],
    spots: [
      { label: "Top", x: 0.5, y: 0.28 },
      { label: "Mid", x: 0.5, y: 0.56 },
      { label: "Bot", x: 0.5, y: 0.84 }
    ]
  },
  {
    slug: "gs2",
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

export function parseCustomPlatforms(raw: string): PresetSpot[] {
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

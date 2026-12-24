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
      { label: "Mid-Right", x: 0.8, y: 0.42 },
      { label: "Lower", x: 0.56, y: 0.68 },
      { label: "Bot-Left", x: 0.3, y: 0.89 },
      { label: "Bot-Right", x: 0.72, y: 0.89 }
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

const EXPLICIT_COORD_RE = /^(.*?)@(\d{1,3})\s*[/:]\s*(\d{1,3})$/;

function inferCoordFromLabel(
  label: string
): { x?: number; y?: number; hasHint: boolean } {
  const lower = label.toLowerCase();
  let y: number | undefined;
  if (/\b(top|high|upper\s*top|roof)\b/.test(lower)) y = 0.18;
  else if (/\b(upper|up)\b/.test(lower)) y = 0.36;
  else if (/\b(mid|middle|center|centre|hs)\b/.test(lower)) y = 0.52;
  else if (/\b(lower|low)\b/.test(lower)) y = 0.72;
  else if (/\b(bot|bottom|floor|lane)\b/.test(lower)) y = 0.88;

  let x: number | undefined;
  if (/\b(left|l)\b|[-/]l$/i.test(lower)) x = 0.28;
  else if (/\b(right|r)\b|[-/]r$/i.test(lower)) x = 0.72;
  else if (/\b(center|centre|mid)\b/.test(lower) && y !== undefined && y !== 0.52) x = 0.5;

  return { x, y, hasHint: x !== undefined || y !== undefined };
}

export function formatSpotsForEditor(spots: ReadonlyArray<{ label: string; x: number; y: number }>): string {
  return spots
    .map((s) => `${s.label}@${Math.round(s.x * 100)}/${Math.round(s.y * 100)}`)
    .join("\n");
}

export function parseCustomPlatforms(raw: string, preset?: MapPreset | null): PresetSpot[] {
  const seen = new Set<string>();
  const entries: Array<{ label: string; explicitX?: number; explicitY?: number }> = [];
  for (const part of raw.split(/[,\r\n]+/)) {
    const trimmed = part.trim();
    const coordMatch = EXPLICIT_COORD_RE.exec(trimmed);
    let rawLabel = trimmed;
    let explicitX: number | undefined;
    let explicitY: number | undefined;
    if (coordMatch) {
      rawLabel = coordMatch[1]!.trim();
      const px = Number(coordMatch[2]);
      const py = Number(coordMatch[3]);
      if (px >= 5 && px <= 95 && py >= 5 && py <= 95) {
        explicitX = Number((px / 100).toFixed(3));
        explicitY = Number((py / 100).toFixed(3));
      }
    }
    const clean = sanitizeLabel(rawLabel, 24);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    entries.push({ label: clean, explicitX, explicitY });
    if (entries.length >= MAX_SPOTS) break;
  }

  if (entries.length === 0) return [];

  const hasExplicit = entries.some((e) => e.explicitX !== undefined);
  const hasExplicitOrHint = entries.some(
    (e) => e.explicitX !== undefined || inferCoordFromLabel(e.label).hasHint
  );

  // If user didn't pass explicit @x/y coords and count matches preset, reuse preset coordinates verbatim
  if (preset && entries.length === preset.spots.length && !hasExplicit) {
    return entries.map((e, i) => ({
      label: e.label,
      x: preset.spots[i]!.x,
      y: preset.spots[i]!.y
    }));
  }

  // Smart positional placement from explicit Label@x/y or keywords (works on both presets and custom maps!)
  if (hasExplicit || (preset && hasExplicitOrHint)) {
    const rawSpots = entries.map((e, i) => {
      const hint = inferCoordFromLabel(e.label);
      const fallbackY =
        entries.length === 1 ? 0.5 : Number((0.18 + (i / (entries.length - 1)) * 0.7).toFixed(3));
      return {
        label: e.label,
        x: e.explicitX ?? hint.x ?? 0.5,
        y: e.explicitY ?? hint.y ?? fallbackY,
        lockedX: e.explicitX !== undefined || hint.x !== undefined
      };
    });

    // Spread multiple unlocked spots that land on the same vertical band (e.g., "Bot 1, Bot 2")
    const byBand = new Map<number, typeof rawSpots>();
    for (const s of rawSpots) {
      const band = Math.round(s.y * 10);
      const list = byBand.get(band) ?? [];
      list.push(s);
      byBand.set(band, list);
    }
    for (const group of byBand.values()) {
      if (group.length > 1) {
        group.forEach((s, idx) => {
          if (!s.lockedX) {
            s.x = Number((0.26 + (idx / (group.length - 1)) * 0.48).toFixed(3));
          }
        });
      }
    }
    return rawSpots.map(({ label, x, y }) => ({ label, x, y }));
  }

  // Tall shaft fallback when spot count differs from preset and no hints were used
  if (preset && preset.aspect < 0.85) {
    return entries.map((e, i) => ({
      label: e.label,
      x: 0.5,
      y:
        entries.length === 1
          ? 0.5
          : Number((0.16 + (i / (entries.length - 1)) * 0.7).toFixed(3))
    }));
  }

  const cols = entries.length <= 4 ? entries.length : Math.ceil(entries.length / 2);
  const rows = entries.length <= 4 ? 1 : 2;
  return entries.map((e, i) => {
    const col = i % cols;
    const row = Math.floor(i / cols);
    return {
      label: e.label,
      x: e.explicitX ?? Number(((col + 0.5) / cols).toFixed(3)),
      y: e.explicitY ?? (rows === 1 ? 0.56 : row === 0 ? 0.34 : 0.76)
    };
  });
}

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
      { label: "Top", x: 0.36, y: 0.22 },
      { label: "Mid-Right", x: 0.8, y: 0.38 },
      { label: "Lower", x: 0.64, y: 0.74 },
      { label: "Bot-Left", x: 0.32, y: 0.89 },
      { label: "Bot-Right", x: 0.74, y: 0.89 }
    ]
  },
  {
    slug: "rotting2",
    mapId: "010006142",
    aspect: 0.41,
    name: "Rotting Shaft II",
    shortName: "RS2",
    aliases: ["rotting shaft 2", "rotting2", "rot2", "rs2"],
    spots: [
      { label: "Top", x: 0.5, y: 0.16 },
      { label: "Upper", x: 0.5, y: 0.39 },
      { label: "Lower", x: 0.5, y: 0.62 },
      { label: "Bot", x: 0.5, y: 0.86 }
    ]
  },
  {
    slug: "sleepy3",
    mapId: "010005052",
    aspect: 0.42,
    name: "Sleepy Dungeon III",
    shortName: "SD3",
    aliases: ["sleepy dungeon 3", "sleepy3", "sd3", "darkstone 3", "darkstone golem 3"],
    spots: [
      { label: "Top", x: 0.54, y: 0.37 },
      { label: "Mid", x: 0.54, y: 0.52 },
      { label: "Lower", x: 0.54, y: 0.69 },
      { label: "Bot", x: 0.5, y: 0.85 }
    ]
  },
  {
    slug: "sleepy4",
    mapId: "010005053",
    aspect: 0.53,
    name: "Sleepy Dungeon IV",
    shortName: "SD4",
    aliases: ["sleepy dungeon 4", "sleepy4", "sd4", "darkstone 4", "darkstone golem 4"],
    spots: [
      { label: "Top", x: 0.35, y: 0.39 },
      { label: "Mid", x: 0.35, y: 0.61 },
      { label: "Bot", x: 0.5, y: 0.81 }
    ]
  },
  {
    slug: "dv2",
    mapId: "010004102",
    aspect: 1.27,
    name: "Dangerous Valley II",
    shortName: "DV2",
    aliases: ["dangerous valley 2", "dv2", "drakes", "copper drakes"],
    spots: [
      { label: "Top", x: 0.44, y: 0.22 },
      { label: "Mid", x: 0.5, y: 0.54 },
      { label: "Bot-Left", x: 0.28, y: 0.89 },
      { label: "Bot-Right", x: 0.74, y: 0.89 }
    ]
  },
  {
    slug: "tomb",
    mapId: "010006161",
    aspect: 1.17,
    name: "Dilapidated Tomb",
    shortName: "Tomb",
    aliases: ["dilapidated tomb", "dilapidated", "tomb", "dt", "forgotten hollow"],
    spots: [
      { label: "Top", x: 0.56, y: 0.28 },
      { label: "Mid-Left", x: 0.37, y: 0.46 },
      { label: "Lower-Left", x: 0.26, y: 0.65 },
      { label: "Lower-Right", x: 0.65, y: 0.7 },
      { label: "Bot", x: 0.5, y: 0.9 }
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

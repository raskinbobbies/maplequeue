import type { Monster } from "./monster-art.ts";
import type { Spot } from "./types.ts";

// Group spawn points by the walkable floors in schematics.ts. Use the pin, not
// the name or index, so renaming or moving a platform still works.
// Sources: classicmaplewiki.com/maps/ and maplestory-classic.com/maps/ (Classic World).
type Band = readonly [bottom: number, monsters: readonly Monster[]];
const bands: ReadonlyMap<string, readonly Band[]> = new Map<string, Band[]>([
  ["pd3", [
    [0.57, ["echopus"]],
    [0.82, ["duskmander"]],
    [1, ["duskmander", "echopus"]]
  ]],
  ["rotting2", [
    [0.34, ["sporewood", "myewood", "fairy"]],
    [0.55, ["myewood", "duskmander"]],
    [1, ["duskmander"]]
  ]],
  ["sleepy3", [
    [0.45, ["curse_eye", "dark_golem", "jr_necki"]],
    [0.61, ["lupin", "curse_eye", "dark_golem"]],
    [0.78, ["dark_golem", "lupin"]],
    [1, ["dark_golem", "jr_boogie"]]
  ]],
  ["sleepy4", [[1, ["curse_eye", "dark_golem", "jr_necki", "jr_boogie"]]]],
  ["dv2", [
    [0.38, ["red_drake"]],
    [0.71, ["red_drake", "copper_drake"]],
    [1, ["fire_boar", "copper_drake"]]
  ]],
  ["tomb", [
    [0.37, ["sporewood", "rotten_cap", "fairy"]],
    [0.56, ["sporewood", "fairy"]],
    [1, ["rotten_cap", "fairy"]]
  ]]
]);

export function mapMonsters(slug: string): Monster[] {
  return [...new Set(bands.get(slug)?.flatMap(([, monsters]) => monsters))];
}

export function platformMonsters(slug: string, {x, y}: Pick<Spot, "x" | "y">): readonly Monster[] {
  // Only the left side of the split PD3 floor has an Echopus spawn.
  if (slug === "pd3" && y > 0.82 && x > 0.53) return ["duskmander"];
  return bands.get(slug)?.find(([bottom]) => y <= bottom)?.[1] ?? [];
}

export type MonsterIds = Partial<Record<Monster, string>>;
// Discord reuses existing emoji IDs by name. Bump the art revision to upload
// new portraits without invalidating emoji on older messages.
export const emojiName = (key: Monster) => `mq_v2_${key}`;

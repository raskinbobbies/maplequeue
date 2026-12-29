/**
 * Original vector architectural schematics for the curated map presets.
 * All geometry is hand-authored in normalized 0..1 map coordinates (the same space as
 * preset spot pins). No game pixels are copied or embedded.
 */

export type Point = readonly [x: number, y: number];

export interface SchematicPlatform {
  /** Left end of the walkable surface. */
  x1: number;
  y1: number;
  /** Right end; differs in y from y1 for diagonal ramps. */
  x2: number;
  y2: number;
  kind?: "deck" | "floor" | "stone";
}

export interface SchematicClimb {
  x: number;
  y1: number;
  y2: number;
}

export interface SchematicTheme {
  bgTop: string;
  bgBottom: string;
  wall: string;
  wallEdge: string;
  deck: string;
  deckTop: string;
  rope: string;
  ladder: string;
  accent: string;
}

export interface MapSchematic {
  theme: SchematicTheme;
  walls: ReadonlyArray<ReadonlyArray<Point>>;
  platforms: ReadonlyArray<SchematicPlatform>;
  ropes: ReadonlyArray<SchematicClimb>;
  ladders: ReadonlyArray<SchematicClimb>;
  portals: ReadonlyArray<Point>;
  /**
   * Tint one horizontal zone per spot on vertical shafts; zones follow edited pins.
   * The value is the shaft's [top, bottom] wall extent, which the tints never leave.
   */
  zoneBands?: readonly [number, number];
}

export interface SchematicSpot {
  x: number;
  y: number;
  color?: string;
}

const CRIMSON: SchematicTheme = {
  bgTop: "#2a1420",
  bgBottom: "#120a14",
  wall: "#4a1a1c",
  wallEdge: "#7d2f27",
  deck: "#3b2230",
  deckTop: "#c99a8c",
  rope: "#b9a06a",
  ladder: "#8fa05a",
  accent: "#8d5bd6"
};

const MOSS: SchematicTheme = {
  bgTop: "#14211d",
  bgBottom: "#090f0d",
  wall: "#233029",
  wallEdge: "#3d5346",
  deck: "#3a3420",
  deckTop: "#56a84a",
  rope: "#c9c2a6",
  ladder: "#7fa66a",
  accent: "#c7a24a"
};

const SANDSTONE: SchematicTheme = {
  bgTop: "#2e2119",
  bgBottom: "#140e0b",
  wall: "#a4713f",
  wallEdge: "#dba867",
  deck: "#8a5a32",
  deckTop: "#f0cf8e",
  rope: "#d9c9a0",
  ladder: "#c98f4e",
  accent: "#6f9b52"
};

const CRYPT: SchematicTheme = {
  bgTop: "#201228",
  bgBottom: "#0d0812",
  wall: "#3c1621",
  wallEdge: "#6a2a33",
  deck: "#32203a",
  deckTop: "#d0ac98",
  rope: "#b9a06a",
  ladder: "#9a9a5e",
  accent: "#9a62e0"
};

const deck = (x1: number, x2: number, y: number, kind: SchematicPlatform["kind"] = "deck"): SchematicPlatform => ({
  x1,
  y1: y,
  x2,
  y2: y,
  kind
});
const floor = (x1: number, x2: number, y: number) => deck(x1, x2, y, "floor");
const stone = (x1: number, x2: number, y: number) => deck(x1, x2, y, "stone");
const ramp = (x1: number, y1: number, x2: number, y2: number): SchematicPlatform => ({
  x1,
  y1,
  x2,
  y2,
  kind: "deck"
});
const climb = (x: number, y1: number, y2: number): SchematicClimb => ({ x, y1, y2 });
const box = (x1: number, y1: number, x2: number, y2: number): Point[] => [
  [x1, y1],
  [x2, y1],
  [x2, y2],
  [x1, y2]
];

export const MAP_SCHEMATICS: Readonly<Record<string, MapSchematic>> = {
  pd3: {
    theme: CRIMSON,
    walls: [
      // Upper chamber ceiling, ramp tunnel roof, and lower cavern shell
      [[0, 0.08], [0.24, 0.09], [0.3, 0.13], [0.54, 0.135], [0.62, 0.17], [0.78, 0.175], [0.98, 0.25], [0.98, 0.39], [1, 0.39], [1, 0.04], [0, 0.04]],
      [[0.1, 0.57], [0.2, 0.55], [0.2, 0.64], [0.18, 0.89], [0.13, 0.915], [0.04, 0.915], [0.04, 0.72]],
      [[0.22, 0.68], [0.38, 0.68], [0.44, 0.645], [0.62, 0.635], [0.6, 0.62], [0.4, 0.625], [0.34, 0.66], [0.22, 0.66]],
      box(0.975, 0.63, 1, 0.89)
    ],
    platforms: [
      deck(0, 0.2, 0.213),
      ramp(0.2, 0.213, 0.27, 0.242),
      deck(0.27, 0.49, 0.242),
      ramp(0.49, 0.242, 0.6, 0.305),
      deck(0.6, 0.67, 0.305),
      deck(0.7, 0.98, 0.39),
      ramp(0.25, 0.64, 0.7, 0.39),
      deck(0.18, 0.26, 0.64),
      deck(0.38, 0.55, 0.775),
      ramp(0.55, 0.775, 0.68, 0.76),
      deck(0.68, 0.93, 0.76),
      stone(0.82, 0.91, 0.662),
      floor(0.19, 0.97, 0.885),
      floor(0.04, 0.13, 0.915),
      ramp(0.13, 0.915, 0.19, 0.885)
    ],
    ropes: [climb(0.61, 0.18, 0.3), climb(0.197, 0.64, 0.885)],
    ladders: [climb(0.44, 0.775, 0.865)],
    // Perilous Descent II and Decayed Tunnel I both exit on the left.
    portals: [[0.09, 0.213], [0.1, 0.915]]
  },
  rotting2: {
    theme: { ...CRIMSON, bgTop: "#241b2c", bgBottom: "#0f0c16" },
    walls: [box(0.12, 0.03, 0.2, 0.945), box(0.8, 0.03, 0.88, 0.945), box(0.2, 0.03, 0.8, 0.045)],
    platforms: [
      floor(0.2, 0.8, 0.13),
      deck(0.42, 0.8, 0.217),
      deck(0.2, 0.66, 0.307),
      deck(0.36, 0.8, 0.399),
      deck(0.2, 0.66, 0.492),
      deck(0.36, 0.8, 0.58),
      deck(0.2, 0.66, 0.67),
      deck(0.3, 0.8, 0.764),
      deck(0.2, 0.66, 0.857),
      floor(0.2, 0.8, 0.945)
    ],
    ropes: [climb(0.62, 0.13, 0.217), climb(0.62, 0.307, 0.385), climb(0.62, 0.492, 0.565), climb(0.62, 0.67, 0.75), climb(0.62, 0.857, 0.94)],
    ladders: [climb(0.39, 0.217, 0.295), climb(0.39, 0.399, 0.475), climb(0.39, 0.58, 0.655), climb(0.39, 0.764, 0.84)],
    // Only the exit to Rotting Shaft I. Omit the two same-map teleporters.
    portals: [[0.79, 0.945]],
    zoneBands: [0.03, 0.945]
  },
  sleepy3: {
    theme: MOSS,
    walls: [box(0, 0.86, 1, 1), [[0.62, 0.86], [0.63, 0.76], [0.69, 0.73], [0.8, 0.735], [0.84, 0.77], [0.85, 0.86]]],
    platforms: [
      deck(0.08, 0.48, 0.125),
      stone(0.13, 0.22, 0.27),
      deck(0.2, 0.87, 0.38),
      deck(0.2, 0.87, 0.53),
      deck(0.2, 0.87, 0.7),
      floor(0, 1, 0.86)
    ],
    ropes: [climb(0.21, 0.125, 0.27), climb(0.45, 0.38, 0.51), climb(0.28, 0.53, 0.68), climb(0.77, 0.53, 0.68), climb(0.28, 0.7, 0.84), climb(0.84, 0.7, 0.86)],
    ladders: [climb(0.32, 0, 0.125)],
    // Sleepy Dungeon II on the upper ladder, IV on the right of the floor.
    portals: [[0.32, 0.087], [0.76, 0.86]]
  },
  sleepy4: {
    theme: MOSS,
    walls: [
      box(0, 0.82, 1, 1),
      // Ruined archway and carved stone silhouette
      [[0.3, 0.82], [0.31, 0.73], [0.39, 0.705], [0.47, 0.73], [0.48, 0.82], [0.43, 0.82], [0.43, 0.76], [0.35, 0.76], [0.35, 0.82]],
      [[0.57, 0.82], [0.58, 0.68], [0.66, 0.65], [0.76, 0.655], [0.8, 0.7], [0.88, 0.69], [0.9, 0.82]],
      box(0.11, 0.72, 0.16, 0.82)
    ],
    platforms: [deck(0.66, 0.94, 0.16), deck(0.07, 0.61, 0.39), deck(0.07, 0.61, 0.62), floor(0, 1, 0.82)],
    ropes: [climb(0.66, 0.17, 0.64), climb(0.15, 0.39, 0.59), climb(0.21, 0.62, 0.78)],
    ladders: [climb(0.76, 0, 0.16)],
    // Sleepy Dungeon III on the upper ladder, V on the left of the floor.
    portals: [[0.76, 0.11], [0.15, 0.82]]
  },
  dv2: {
    theme: SANDSTONE,
    walls: [
      // Sculpted canyon pillars
      [[0.07, 0.22], [0.27, 0.22], [0.25, 0.31], [0.23, 0.4], [0.26, 0.54], [0.3, 0.57], [0.25, 0.66], [0.245, 0.78], [0.28, 0.9], [0.1, 0.9], [0.085, 0.78], [0.07, 0.66], [0.09, 0.53], [0.065, 0.42], [0.08, 0.32]],
      [[0.71, 0.22], [0.84, 0.22], [0.87, 0.34], [0.85, 0.45], [0.9, 0.53], [0.91, 0.66], [0.93, 0.76], [0.97, 0.83], [0.79, 0.83], [0.78, 0.68], [0.75, 0.58], [0.69, 0.54], [0.72, 0.45], [0.7, 0.34]],
      // High bridge arch and mid-bridge rock hangings
      [[0.27, 0.22], [0.71, 0.22], [0.7, 0.34], [0.65, 0.3], [0.62, 0.34], [0.58, 0.27], [0.54, 0.32], [0.49, 0.26], [0.44, 0.235], [0.35, 0.25], [0.3, 0.3], [0.25, 0.31]],
      [[0.42, 0.54], [0.65, 0.54], [0.62, 0.64], [0.59, 0.6], [0.56, 0.66], [0.52, 0.59], [0.47, 0.61], [0.45, 0.56]],
      [[0, 0.9], [0.72, 0.9], [0.8, 0.83], [1, 0.83], [1, 1], [0, 1]]
    ],
    platforms: [
      deck(0.07, 0.84, 0.22),
      stone(0.31, 0.41, 0.36),
      deck(0.1, 0.65, 0.54),
      deck(0.67, 0.88, 0.54),
      stone(0.36, 0.43, 0.69),
      stone(0.43, 0.49, 0.73),
      deck(0.5, 0.64, 0.775),
      stone(0.65, 0.71, 0.73),
      stone(0.71, 0.78, 0.69),
      floor(0, 0.72, 0.9),
      ramp(0.72, 0.9, 0.8, 0.83),
      floor(0.8, 1, 0.83)
    ],
    ropes: [climb(0.39, 0.22, 0.36), climb(0.34, 0.36, 0.54)],
    ladders: [climb(0.57, 0.775, 0.855)],
    portals: [[0.86, 0.83]]
  },
  tomb: {
    theme: CRYPT,
    walls: [box(0.09, 0.02, 0.16, 0.91), box(0.43, 0.02, 0.49, 0.91), box(0.74, 0.02, 0.8, 0.91), box(0.86, 0.02, 0.91, 0.91)],
    platforms: [
      deck(0.12, 0.32, 0.26),
      deck(0.31, 0.82, 0.3),
      deck(0.11, 0.63, 0.48),
      deck(0.74, 0.91, 0.55),
      stone(0.575, 0.605, 0.535),
      stone(0.685, 0.715, 0.535),
      stone(0.63, 0.66, 0.565),
      stone(0.575, 0.605, 0.6),
      stone(0.685, 0.715, 0.6),
      stone(0.63, 0.66, 0.63),
      stone(0.575, 0.605, 0.663),
      stone(0.685, 0.715, 0.663),
      stone(0.63, 0.66, 0.692),
      deck(0.13, 0.39, 0.66),
      deck(0.41, 0.9, 0.72),
      deck(0.1, 0.22, 0.78),
      floor(0.09, 0.91, 0.91)
    ],
    ropes: [climb(0.37, 0.3, 0.48), climb(0.158, 0.48, 0.66), climb(0.405, 0.48, 0.72)],
    ladders: [climb(0.14, 0.26, 0.42), climb(0.26, 0.66, 0.89), climb(0.51, 0.72, 0.89), climb(0.8, 0.72, 0.89)],
    // Precipice of Darkness on the right ledge, Another Sanctuary on the left end of the floor.
    portals: [[0.86, 0.55], [0.15, 0.91]]
  }
};

const HEX_COLOR_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const n = (v: number): string => v.toFixed(1);

function renderBlueprint(
  x: number,
  y: number,
  w: number,
  h: number,
  spots: ReadonlyArray<SchematicSpot>
): string {
  const out: string[] = [];
  for (let gx = x; gx <= x + w + 0.1; gx += w / 10) {
    out.push(`<line x1="${n(gx)}" y1="${n(y)}" x2="${n(gx)}" y2="${n(y + h)}" stroke="#7fa4d6" stroke-opacity="0.09"/>`);
  }
  for (let gy = y; gy <= y + h + 0.1; gy += h / 8) {
    out.push(`<line x1="${n(x)}" y1="${n(gy)}" x2="${n(x + w)}" y2="${n(gy)}" stroke="#7fa4d6" stroke-opacity="0.09"/>`);
  }

  const sorted = [...spots].sort((a, b) => a.y - b.y);
  for (let i = 0; i < sorted.length - 1; i++) {
    const a = sorted[i]!;
    const b = sorted[i + 1]!;
    if ((b.y - a.y) * h > 16) {
      out.push(
        `<line data-part="rope" x1="${n(x + a.x * w)}" y1="${n(y + a.y * h)}" x2="${n(x + a.x * w)}" y2="${n(y + b.y * h)}" stroke="#c9b27c" stroke-opacity="0.6" stroke-width="2" stroke-dasharray="4 3"/>`
      );
    }
  }

  // Ropes from the lowest row down to the floor
  const lowest = sorted[sorted.length - 1]?.y ?? 1;
  for (const s of spots.filter((spot) => (lowest - spot.y) * h <= 16)) {
    if ((1 - s.y) * h <= 16) continue;
    out.push(
      `<line data-part="rope" x1="${n(x + s.x * w)}" y1="${n(y + s.y * h)}" x2="${n(x + s.x * w)}" y2="${n(y + h - 3)}" stroke="#c9b27c" stroke-opacity="0.6" stroke-width="2" stroke-dasharray="4 3"/>`
    );
  }

  const platW = Math.max(54, Math.min(140, w * 0.3));
  for (const s of spots) {
    const px = Math.max(x, Math.min(x + w - platW, x + s.x * w - platW / 2));
    const py = y + s.y * h;
    out.push(
      `<rect data-part="platform" x="${n(px)}" y="${n(py)}" width="${n(platW)}" height="8" rx="3" fill="#2d4364" stroke="#7fa4d6" stroke-width="1.2"/>`
    );
  }
  out.push(
    `<rect x="${n(x)}" y="${n(y + h - 3)}" width="${n(w)}" height="3" fill="#7fa4d6" fill-opacity="0.45"/>`
  );
  return out.join("");
}

/**
 * Renders the architecture for `slug` into the box (mapX, mapY, mapW, mapH).
 * Unknown slugs (custom maps) get a blueprint derived from the spot pins.
 */
export function renderSchematicSvg(
  slug: string,
  mapX: number,
  mapY: number,
  mapW: number,
  mapH: number,
  spots: ReadonlyArray<SchematicSpot>
): string {
  const map = Object.hasOwn(MAP_SCHEMATICS, slug) ? MAP_SCHEMATICS[slug] : undefined;
  if (!map) return renderBlueprint(mapX, mapY, mapW, mapH, spots);

  const { theme } = map;
  const X = (v: number) => mapX + v * mapW;
  const Y = (v: number) => mapY + v * mapH;
  const out: string[] = [];

  if (map.zoneBands && spots.length >= 2) {
    const [shaftTop, shaftBottom] = map.zoneBands;
    const clamp = (v: number) => Math.max(shaftTop, Math.min(shaftBottom, v));
    const sorted = [...spots].sort((a, b) => a.y - b.y);
    sorted.forEach((s, k) => {
      const top = clamp(k === 0 ? 0 : (sorted[k - 1]!.y + s.y) / 2);
      const bottom = clamp(k === sorted.length - 1 ? 1 : (s.y + sorted[k + 1]!.y) / 2);
      const height = (bottom - top) * mapH - 2;
      if (height <= 0) return;
      const fill = s.color && HEX_COLOR_RE.test(s.color) ? s.color : theme.accent;
      out.push(
        `<rect data-part="band" x="${n(X(0.2))}" y="${n(Y(top) + 1)}" width="${n(mapW * 0.6)}" height="${n(height)}" rx="3" fill="${fill}" fill-opacity="0.11"/>`
      );
    });
  }

  for (const wall of map.walls) {
    const points = wall.map(([px, py]) => `${n(X(px))},${n(Y(py))}`).join(" ");
    out.push(
      `<polygon data-part="wall" points="${points}" fill="${theme.wall}" fill-opacity="0.82" stroke="${theme.wallEdge}" stroke-width="1.4" stroke-linejoin="round"/>`
    );
  }

  for (const r of map.ropes) {
    out.push(
      `<line data-part="rope" x1="${n(X(r.x))}" y1="${n(Y(r.y1))}" x2="${n(X(r.x))}" y2="${n(Y(r.y2))}" stroke="${theme.rope}" stroke-width="2" stroke-linecap="round"/>`
    );
  }

  for (const l of map.ladders) {
    const cx = X(l.x);
    const rails = [cx - 4, cx + 4]
      .map((rx) => `<line x1="${n(rx)}" y1="${n(Y(l.y1))}" x2="${n(rx)}" y2="${n(Y(l.y2))}"/>`)
      .join("");
    let rungs = "";
    for (let ry = Y(l.y1) + 5; ry < Y(l.y2) - 2; ry += 7) {
      rungs += `<line x1="${n(cx - 4)}" y1="${n(ry)}" x2="${n(cx + 4)}" y2="${n(ry)}"/>`;
    }
    out.push(`<g data-part="ladder" stroke="${theme.ladder}" stroke-width="1.5">${rails}${rungs}</g>`);
  }

  for (const p of map.platforms) {
    const depth = p.kind === "floor" ? 9 : p.kind === "stone" ? 5 : 7;
    const slab = [
      [X(p.x1), Y(p.y1)],
      [X(p.x2), Y(p.y2)],
      [X(p.x2), Y(p.y2) + depth],
      [X(p.x1), Y(p.y1) + depth]
    ]
      .map(([px, py]) => `${n(px!)},${n(py!)}`)
      .join(" ");
    out.push(
      `<g data-part="platform"><polygon points="${slab}" fill="${theme.deck}"/><line x1="${n(X(p.x1))}" y1="${n(Y(p.y1))}" x2="${n(X(p.x2))}" y2="${n(Y(p.y2))}" stroke="${theme.deckTop}" stroke-width="2.6" stroke-linecap="round"/></g>`
    );
  }

  for (const [px, py] of map.portals) {
    out.push(
      `<g data-part="portal"><ellipse cx="${n(X(px))}" cy="${n(Y(py) - 10)}" rx="6" ry="10" fill="${theme.accent}" fill-opacity="0.35" stroke="${theme.accent}" stroke-width="1.4"/><ellipse cx="${n(X(px))}" cy="${n(Y(py) - 10)}" rx="2.5" ry="5" fill="#e8dcff" fill-opacity="0.7"/></g>`
    );
  }

  return out.join("");
}

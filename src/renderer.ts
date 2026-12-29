import { initWasm, Resvg } from "@resvg/resvg-wasm";
import resvgWasm from "@resvg/resvg-wasm/index_bg.wasm";
import type { RoomState, UserRef } from "./types.ts";
import { MAX_VISUAL_SPOT_WAITERS } from "./types.ts";
import { resolvePreset } from "./presets.ts";
import { MAP_SCHEMATICS, renderSchematicSvg } from "./schematics.ts";
import { selectVisibleWaiters, type RankedWaiter } from "./state.ts";
import { MAP_PNG_ASSETS, type MapPngAsset } from "./map-assets.ts";

// Logical canvases are fitted to their content: Discord shrinks the whole card to fit its media box,
// so every empty unit here makes avatars and IGNs smaller on screen
const CANVAS_W = 540;
const CANVAS_H = 450;
const TALL_CANVAS_W = 480; // shafts (aspect < 0.7) are narrower and taller
const TALL_CANVAS_H = 520;
const TALL_MAP_INSET = 26; // shafts sit left, leaving the right side for pills and waiter chips
const PAD = 7;
const DOCK_H = 54;
const EMPTY_DOCK_H = 38;
// 2x the logical canvas is Retina-crisp at Discord's ~520px media width; more pixels only cost
// Worker CPU and WASM memory, which makes boards drop their image
const OUTPUT_SCALE = 2;
const SAFE_DATA_URI_RE = /^data:image\/(png|jpeg);base64,[A-Za-z0-9+/=]+$/;

const SPOT_COLORS = [
  "#e0622d",
  "#d94b70",
  "#4777be",
  "#8f57d0",
  "#2f9e5b",
  "#d48a28",
  "#218da0",
  "#b85450"
];

// Compact 10x14 geometric vector glyphs (A-Z, 0-9, punctuation) — zero font binary needed in WASM
const GLYPHS: Record<string, string> = {
  "0": "M5 2c2 0 3 1.8 3 5s-1 5-3 5-3-1.8-3-5 1-5 3-5zM6.2 4.8L3.8 9.2",
  "1": "M5 2v10M3 4l2-2M3 12h4",
  "2": "M2 4c0-1.5 1.3-2 3-2s3 .7 3 2.2c0 2.3-6 4.8-6 7.8h6",
  "3": "M2 3.5C2.8 2.4 3.8 2 5 2c1.8 0 3 .9 3 2.4S6.8 7 5 7c1.9 0 3 1 3 2.6S6.7 12 4.8 12c-1.2 0-2.2-.4-2.8-1.3",
  "4": "M7 12V2L2 9h6",
  "5": "M8 2H3v4.5c.6-.5 1.4-.8 2.3-.8 1.7 0 2.9 1.2 2.9 3.1S7 12 5 12c-1.3 0-2.3-.5-3-1.4",
  "6": "M7.5 3.2C6.8 2.4 5.9 2 5 2 3 2 2 4.2 2 7.5 2 10.4 3.2 12 5.2 12 7 12 8 10.8 8 9.2 8 7.5 6.9 6.5 5.2 6.5c-1.4 0-2.5.7-3.1 1.7",
  "7": "M2 2h6L4.2 12",
  "8": "M5 7c1.6 0 2.7-.9 2.7-2.4S6.6 2 5 2 2.3 3 2.3 4.6 3.4 7 5 7zm0 0c1.8 0 3 1 3 2.6S6.8 12 5 12s-3-1-3-2.4S3.2 7 5 7z",
  "9": "M2.5 10.8C3.2 11.6 4.1 12 5 12c2 0 3-2.2 3-5.5C8 3.6 6.8 2 4.8 2 3 2 2 3.2 2 4.8c0 1.7 1.1 2.7 2.8 2.7 1.4 0 2.5-.7 3.1-1.7",
  A: "M1.8 12L5 2l3.2 10M2.8 8.8h4.4",
  B: "M2 2h3.6c1.5 0 2.4.8 2.4 2.2S7.1 6.6 5.6 6.6H2V2zm0 4.6h4c1.6 0 2.5.9 2.5 2.6S7.6 12 6 12H2V6.6z",
  C: "M8 4c-.7-1.3-1.7-2-3-2-2 0-3.2 1.8-3.2 5S3 12 5 12c1.3 0 2.3-.7 3-2",
  D: "M2 2h2.8C7.1 2 8.2 3.9 8.2 7S7.1 12 4.8 12H2V2z",
  E: "M8 2H2.2v10H8M2.2 7h4.8",
  F: "M8 2H2.2v10M2.2 7h4.6",
  G: "M8 4c-.7-1.3-1.7-2-3-2-2 0-3.2 1.8-3.2 5S3 12 5 12c1.9 0 3.1-1.2 3.1-3.4V7.2H5.2",
  H: "M2.2 2v10M7.8 2v10M2.2 7h5.6",
  I: "M3 2h4M5 2v10M3 12h4",
  J: "M7.4 2v7.2c0 1.8-1 2.8-2.6 2.8-1.3 0-2.2-.7-2.6-1.9",
  K: "M2.2 2v10M8 2L2.4 7.2M4.3 5.5L8.2 12",
  L: "M2.2 2v10H8",
  M: "M1.8 12V2L5 8l3.2-6v10",
  N: "M2.2 12V2l5.6 10V2",
  O: "M5 2c2 0 3.2 1.8 3.2 5S7 12 5 12 1.8 10.2 1.8 7 3 2 5 2z",
  P: "M2.2 12V2h3.4c1.6 0 2.6 1 2.6 2.6S7.2 7.3 5.6 7.3H2.2",
  Q: "M5 2c2 0 3.2 1.8 3.2 5S7 12 5 12 1.8 10.2 1.8 7 3 2 5 2zm1.4 7.6L9 12.4",
  R: "M2.2 12V2h3.3c1.6 0 2.6.9 2.6 2.5S7.1 7 5.5 7H2.2M5.2 7L8.2 12",
  S: "M7.8 3.7C7.2 2.5 6.2 2 4.9 2 3.3 2 2.2 2.9 2.2 4.3c0 3 5.8 2.1 5.8 5.2 0 1.5-1.2 2.5-3 2.5-1.5 0-2.5-.6-3.1-1.8",
  T: "M1.6 2h6.8M5 2v10",
  U: "M2.2 2v6.8C2.2 10.8 3.3 12 5 12s2.8-1.2 2.8-3.2V2",
  V: "M1.8 2L5 12l3.2-10",
  W: "M1.4 2l1.8 10L5 5.5 6.8 12l1.8-10",
  X: "M2 2l6 10M8 2L2 12",
  Y: "M1.8 2L5 7.2 8.2 2M5 7.2V12",
  Z: "M2 2h6L2 12h6",
  "+": "M5 3v8M1 7h8",
  "-": "M2.2 7h5.6",
  "/": "M7.4 2L2.6 12",
  ".": "M4.6 11.4h.8v.8h-.8z",
  "#": "M3.4 2L2.4 12M7.6 2L6.6 12M1.6 5.2h6.8M1.2 8.8h6.8",
  ":": "M4.6 4.6h.8v.8h-.8zM4.6 9.6h.8v.8h-.8z",
  "·": "M4.6 6.6h.8v.8h-.8z"
};

let wasmReady: Promise<void> | null = null;

function ensureWasm(): Promise<void> {
  if (!wasmReady) {
    wasmReady = initWasm(resvgWasm).catch((err) => {
      wasmReady = null;
      throw err;
    });
  }
  return wasmReady;
}

function hashColor(id: string): string {
  let h = 0;
  for (let i = 0; i < id.length; i++) {
    h = (h * 31 + id.charCodeAt(i)) >>> 0;
  }
  return SPOT_COLORS[h % SPOT_COLORS.length]!;
}

function isSafeDataUri(uri?: string): uri is string {
  return typeof uri === "string" && SAFE_DATA_URI_RE.test(uri);
}

function drawVectorText(
  text: string,
  x: number,
  cy: number,
  scale = 1,
  color = "#ffffff",
  strokeWidth = 1.9,
  align: "center" | "left" = "center"
): string {
  const chars = Array.from(text.toUpperCase());
  const step = 9.2 * scale;
  const totalW = chars.length * step;
  const startX = align === "center" ? x - totalW / 2 : x;
  const startY = cy - 7 * scale;
  return chars
    .map((ch, idx) => {
      const d = GLYPHS[ch];
      if (!d) return "";
      const gx = (startX + idx * step).toFixed(1);
      const gy = startY.toFixed(1);
      return `<g transform="translate(${gx} ${gy}) scale(${scale})"><path d="${d}" fill="none" stroke="${color}" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-linejoin="round"/></g>`;
    })
    .join("");
}

function toGlyphText(raw: string, maxChars: number, fallback = "PLAYER"): string {
  const ascii = raw
    .normalize("NFKD")
    .replace(/[^\x20-\x7e]/g, "")
    .toUpperCase()
    .replace(/[^A-Z0-9 +\-/.#:]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return ascii.slice(0, maxChars).trim() || fallback;
}

function fitTextScale(text: string, maxWidth: number, preferredScale: number, minScale = 0.52): number {
  const len = Math.max(1, Array.from(text).length);
  const neededWidth = len * 9.2 * preferredScale;
  if (neededWidth <= maxWidth) return preferredScale;
  return Math.max(minScale, Number(((maxWidth / (len * 9.2))).toFixed(2)));
}

function drawCrown(cx: number, cy: number, scale = 1): string {
  return `<g transform="translate(${(cx - 8 * scale).toFixed(1)} ${(cy - 6 * scale).toFixed(1)}) scale(${scale})">
    <path d="M1 10L2.5 3L6 6.5L8 1.5L10 6.5L13.5 3L15 10Z" fill="#ffd156" stroke="#7a4c00" stroke-width="1" stroke-linejoin="round"/>
  </g>`;
}

function drawPersonIcon(cx: number, cy: number, r: number): string {
  const headY = (cy - r * 0.2).toFixed(1);
  const headR = (r * 0.27).toFixed(1);
  const bodyY = (cy + r * 0.56).toFixed(1);
  const rx = (r * 0.48).toFixed(1);
  const ry = (r * 0.34).toFixed(1);
  return `<circle cx="${cx.toFixed(1)}" cy="${headY}" r="${headR}" fill="#ffffff" fill-opacity="0.9"/>
    <ellipse cx="${cx.toFixed(1)}" cy="${bodyY}" rx="${rx}" ry="${ry}" fill="#ffffff" fill-opacity="0.88"/>`;
}

/** Avatar data URIs, each embedded once in <defs> however often the player appears. */
type ImageRefs = Map<string, string>;

function drawCircularAvatar(
  images: ImageRefs,
  clipId: string,
  cx: number,
  cy: number,
  r: number,
  user: UserRef,
  avatarUri: string | undefined,
  borderColor: string,
  isLeader: boolean
): { defs: string; body: string } {
  const cxStr = cx.toFixed(1);
  const cyStr = cy.toFixed(1);
  const rStr = r.toFixed(1);

  const ring = isLeader ? "#ffd156" : borderColor;
  const crown = isLeader
    ? drawCrown(cx, cy - r - 3, Math.min(1.25, Math.max(0.75, r / 19)))
    : "";

  if (isSafeDataUri(avatarUri)) {
    const x = (cx - r).toFixed(1);
    const y = (cy - r).toFixed(1);
    const scale = ((r * 2) / 100).toFixed(4);
    const pixelAttr = user.maplePhotoUrl ? ' image-rendering="pixelated"' : "";
    let imageDef = "";
    let imageId = images.get(avatarUri);
    if (!imageId) {
      imageId = `av_${images.size}`;
      images.set(avatarUri, imageId);
      imageDef = `<image id="${imageId}" href="${avatarUri}" width="100" height="100"${pixelAttr} preserveAspectRatio="xMidYMid slice"/>`;
    }
    return {
      defs: `${imageDef}<clipPath id="${clipId}"><circle cx="${cxStr}" cy="${cyStr}" r="${rStr}"/></clipPath>`,
      body: `<circle cx="${cxStr}" cy="${cyStr}" r="${(r + 1.5).toFixed(1)}" fill="${ring}"/>
        <g clip-path="url(#${clipId})"><use href="#${imageId}" transform="translate(${x} ${y}) scale(${scale})"/></g>
        <circle cx="${cxStr}" cy="${cyStr}" r="${rStr}" fill="none" stroke="${ring}" stroke-width="2"/>
        ${crown}`
    };
  }

  const fill = hashColor(user.id);
  return {
    defs: `<clipPath id="${clipId}"><circle cx="${cxStr}" cy="${cyStr}" r="${rStr}"/></clipPath>`,
    body: `<circle cx="${cxStr}" cy="${cyStr}" r="${rStr}" fill="${fill}" stroke="${ring}" stroke-width="2.2"/>
      <g clip-path="url(#${clipId})">${drawPersonIcon(cx, cy, r)}</g>
      ${crown}`
  };
}

interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

const textWidth = (text: string, scale: number): number => Array.from(text).length * 9.2 * scale;

function overlapArea(a: Box, b: Box): number {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  return w > 0 && h > 0 ? w * h : 0;
}

/**
 * Takes the first candidate (nudged vertically) that fits inside `bounds` without covering
 * anything already placed, then the free position nearest `anchor` anywhere in `bounds`.
 * `free` is false only when no such position exists; `box` is then the least-overlapping one.
 */
function placeBox(
  w: number,
  h: number,
  candidates: ReadonlyArray<readonly [number, number]>,
  anchor: readonly [number, number],
  taken: readonly Box[],
  bounds: Box
): { box: Box; free: boolean } {
  const maxX = bounds.x + bounds.w - w;
  const maxY = bounds.y + bounds.h - h;
  const covered = (box: Box) => taken.reduce((sum, t) => sum + overlapArea(box, t), 0);
  let best: Box = { x: bounds.x, y: bounds.y, w, h };
  let bestScore = Infinity;
  for (const dy of [0, -12, 12, -24, 24, -36, 36]) {
    for (const [cx, cy] of candidates) {
      const box: Box = {
        x: Math.max(bounds.x, Math.min(maxX, cx)),
        y: Math.max(bounds.y, Math.min(maxY, cy + dy)),
        w,
        h
      };
      const score = covered(box);
      if (score === 0) return { box, free: true };
      if (score < bestScore) {
        best = box;
        bestScore = score;
      }
    }
  }

  let nearest: Box | null = null;
  let nearestDistance = Infinity;
  for (let y = bounds.y; y <= maxY; y += 3) {
    for (let x = bounds.x; x <= maxX; x += 3) {
      const distance = (x + w / 2 - anchor[0]) ** 2 + (y + h / 2 - anchor[1]) ** 2;
      if (distance >= nearestDistance) continue;
      const box = { x, y, w, h };
      if (covered(box) === 0) {
        nearest = box;
        nearestDistance = distance;
      }
    }
  }
  return nearest ? { box: nearest, free: true } : { box: best, free: false };
}

function drawSpotBadge(cx: number, cy: number, r: number, index: number): string {
  return `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${r}" fill="${SPOT_COLORS[index % SPOT_COLORS.length]}" stroke="#10121a" stroke-width="1.4"/>
    ${drawVectorText(String(index + 1), cx, cy, r / 13, "#ffffff", 2.3)}`;
}

function drawVerifiedRing(user: UserRef, cx: number, cy: number, r: number): string {
  return user.verified
    ? `<circle data-verified="true" cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${(r + 3.2).toFixed(1)}" fill="none" stroke="#57f287" stroke-width="1.3"/>`
    : "";
}

const displayName = (user: UserRef, fallback: string): string =>
  toGlyphText(user.ign || user.name, 12, fallback);

const WAITER_NAME_MAX_W = 56; // a 12-character IGN at DOCK_MIN_SCALE

function drawSpots(
  state: RoomState,
  avatars: Map<string, string>,
  map: Box,
  bounds: Box,
  isTall: boolean,
  exits: Box[]
): { defs: string; body: string; images: ImageRefs } {
  const defs: string[] = [];
  const pins: string[] = [];
  const labels: string[] = [];
  const { spotWaiters } = selectVisibleWaiters(state);
  const dense = state.spots.length > 5;
  const r = dense ? 15 : 22;
  const badgeR = dense ? 8 : 9;
  const chipR = dense ? 9 : 10;
  const chipW = dense ? 26 : 28;
  const images: ImageRefs = new Map();

  const anchors = state.spots.map((spot) => {
    const px = map.x + spot.x * map.w;
    const py = map.y + spot.y * map.h;
    const user = spot.occupant ?? spot.pendingOffer?.user ?? null;
    const isLead = spot.occupant !== null && spot.occupant.id === state.leaderId;
    const cx = Math.max(bounds.x + r + 3, Math.min(bounds.x + bounds.w - r - 3, px));
    const cy = Math.max(bounds.y + r + 14, Math.min(bounds.y + bounds.h - r - 3, py - r * 0.6));
    return { spot, px, py, cx, cy, user, isLead };
  });

  // Avatars sit on their pins unless that would hide another one; place them all before any label
  const taken: Box[] = [...exits];
  // No avatar may hide another spot's pin, which is where its dot goes if that avatar moves
  const pinBoxes: Box[] = anchors.map((a) => ({ x: a.px - 5, y: a.py - 5, w: 10, h: 10 }));
  const anchorDots: string[] = [];
  const displacedPins: Box[] = [];
  for (const [i, a] of anchors.entries()) {
    if (!a.user) continue;
    // Footprint covers the verified ring, spot number badge and leader crown
    const top = r + (a.isLead ? 14 : 5);
    const w = r * 2 + 10;
    const h = top + r + 5;
    let box: Box = {
      x: Math.max(bounds.x, Math.min(bounds.x + bounds.w - w, a.cx - r - 5)),
      y: Math.max(bounds.y, Math.min(bounds.y + bounds.h - h, a.cy - top)),
      w,
      h
    };
    const otherPins = pinBoxes.filter((_, j) => j !== i);
    if ([...taken, ...otherPins].some((t) => overlapArea(box, t) > 0)) {
      // A moved avatar leaves a dot behind, so it must clear its own pin too
      box = placeBox(w, h, [], [box.x + w / 2, box.y + h / 2], [...taken, ...pinBoxes], bounds).box;
    }
    taken.push(box);
    const cx = box.x + r + 5;
    const cy = box.y + top;
    if (Math.hypot(cx - a.cx, cy - a.cy) > 6) {
      const color = SPOT_COLORS[a.spot.index % SPOT_COLORS.length]!;
      pins.push(
        `<line data-avatar-anchor="${a.spot.index}" x1="${a.px.toFixed(1)}" y1="${a.py.toFixed(1)}" x2="${cx.toFixed(1)}" y2="${cy.toFixed(1)}" stroke="${color}" stroke-width="1.2" stroke-opacity="0.8"/>`
      );
      anchorDots.push(
        `<circle data-anchor-dot="${a.spot.index}" cx="${a.px.toFixed(1)}" cy="${a.py.toFixed(1)}" r="3" fill="${color}" stroke="#ffffff" stroke-width="1.5"/>`
      );
      displacedPins.push(pinBoxes[i]!);
    }
    a.cx = cx;
    a.cy = cy;
  }
  // Dots go over every leader line, and labels stay off them
  pins.push(...anchorDots);
  taken.push(...displacedPins);

  anchors.forEach(({ spot, px, py, cx, cy, user, isLead }, i) => {
    const isPending = !spot.occupant && Boolean(spot.pendingOffer);
    // A pre-offer: the occupant stays primary, with the incoming player called out
    const nextUp = spot.occupant ? (spot.pendingOffer?.user ?? null) : null;
    const tag = nextUp
      ? `NEXT: ${displayName(nextUp, "PLAYER")}`
      : toGlyphText(spot.label, 12, `SPOT ${i + 1}`);
    const waiters = spotWaiters[i] ?? [];

    const ign = user ? displayName(user, `P${i + 1}`) : "";
    const main = !user ? `${tag} · OPEN` : isPending ? `OFFERED: ${ign}` : ign;

    // Each chip slot widens to hold its own name, so short IGNs stay compact
    const named = waiters.slice(0, MAX_VISUAL_SPOT_WAITERS).map((waiter) => {
      const name = displayName(waiter.entry.user, "PLAYER");
      const nameScale = fitTextScale(name, WAITER_NAME_MAX_W, 0.62, DOCK_MIN_SCALE);
      const nameW = textWidth(name, nameScale) + 4;
      return { ...waiter, name, nameScale, nameW, slotW: Math.max(chipW, Math.ceil(nameW) + 2) };
    });

    // A full-size pill, then a one-line pill, each trying chips beside it and then under it;
    // then only the next in line, and last every waiter chip folded into "+N"
    const layout = (compact: boolean, chipCount: number, stacked: boolean) => {
      const chips = named.slice(0, chipCount);
      const extra = waiters.length - chips.length;
      const rowW = chips.reduce((sum, c) => sum + c.slotW, 0) + (extra > 0 ? 24 : 0);
      // Chips stack crown, avatar and rank pill around their centre line
      const chipTop = chips.some((c) => c.entry.user.id === state.leaderId) ? chipR + 10 : chipR + 4;
      const chipsH = chips.length ? chipTop + 27 : 0;
      // Crowded boards get tighter pills, or their labels run out of room
      const mainScale = compact ? 0.72 : !user ? (dense ? 0.8 : 0.88) : isPending ? (dense ? 0.86 : 0.96) : dense ? 1.15 : 1.32;
      const twoLines = Boolean(user) && !compact;
      const tagScale = dense ? 0.68 : 0.76;
      const pillH = twoLines ? (dense ? 31 : 35) : compact ? 22 : 24;
      const pillW = Math.ceil(Math.max(textWidth(main, mainScale), twoLines ? textWidth(tag, tagScale) : 0)) + 31;
      const w = stacked ? Math.max(pillW, rowW) : pillW + rowW + (waiters.length ? 4 : 0);
      const h = stacked ? pillH + 2 + chipsH : Math.max(pillH, chipsH);
      let candidates: Array<readonly [number, number]>;
      if (user) {
        const right = [cx + r + 6, cy - h / 2] as const;
        const left = [cx - r - 6 - w, cy - h / 2] as const;
        const below = [cx - w / 2, cy + r + 6] as const;
        const above = [cx - w / 2, cy - r - h - (isLead ? 15 : 6)] as const;
        candidates = isTall ? [right, left, below, above] : [below, right, left, above];
      } else {
        candidates = [
          [px - pillW / 2, py - h / 2],
          // Slide along the platform before shifting an open label off its spot.
          ...exits.filter(exit => Math.abs(exit.x + exit.w / 2 - px) < pillW / 2 &&
            py >= exit.y - h / 2 && py <= exit.y + exit.h + h / 2)
            .map(exit => [exit.x < px ? exit.x + exit.w : exit.x - w, py - h / 2] as const),
          [px - w / 2, py + 6],
          [px - w / 2, py - h - 6],
          [px + 8, py - h / 2],
          [px - w - 8, py - h / 2]
        ];
      }
      const placed = placeBox(w, h, candidates, user ? [cx, cy] : [px, py], taken, bounds);
      return { ...placed, mainScale, tagScale, twoLines, pillH, pillW, chips, extra, chipTop, chipsH, stacked };
    };
    // The last layout is kept even without free room: it covers the least
    const all = named.length;
    let fit = layout(false, all, false);
    if (!fit.free && all) fit = layout(false, all, true);
    if (!fit.free) fit = layout(true, all, false);
    if (!fit.free && all) fit = layout(true, all, true);
    if (!fit.free && all > 1) fit = layout(true, 1, false);
    if (!fit.free && all) fit = layout(true, 1, true);
    if (!fit.free) fit = layout(true, 0, false);
    const { box: at, mainScale, tagScale, twoLines, pillH, pillW, chips, extra, chipTop, chipsH, stacked } = fit;
    const pillY = stacked ? at.y : at.y + (at.h - pillH) / 2;
    const rowY = stacked ? at.y + pillH + 2 : at.y + (at.h - chipsH) / 2;
    taken.push(at);

    if (user) {
      const ring = isPending ? "#f0b232" : SPOT_COLORS[i % SPOT_COLORS.length]!;
      const av = drawCircularAvatar(images, `tav-${i}`, cx, cy, r, user, avatars.get(user.id), ring, isLead);
      defs.push(av.defs);
      // A label pushed away from its avatar keeps a leader line back to it
      const nearX = Math.max(at.x, Math.min(at.x + at.w, cx));
      const nearY = Math.max(at.y, Math.min(at.y + at.h, cy));
      if (Math.hypot(nearX - cx, nearY - cy) > r + 20) {
        pins.push(
          `<line data-leader-line="${i}" x1="${cx.toFixed(1)}" y1="${cy.toFixed(1)}" x2="${nearX.toFixed(1)}" y2="${nearY.toFixed(1)}" stroke="${ring}" stroke-width="1.2" stroke-opacity="0.7"/>`
        );
      }
      pins.push(av.body, drawVerifiedRing(user, cx, cy, r));
      if (isPending || nextUp) {
        pins.push(
          `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${r + 4}" fill="none" stroke="#f0b232" stroke-width="2" stroke-dasharray="4 3"/>`
        );
      }
      pins.push(`<g data-avatar-badge="${i}">${drawSpotBadge(cx + r * 0.72, cy + r * 0.72, badgeR, i)}</g>`);
    } else if (px < at.x || px > at.x + at.w || py < at.y || py > at.y + at.h) {
      // The label was nudged off its pin, so mark where the spot actually is
      pins.push(
        `<circle cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" r="3.5" fill="${SPOT_COLORS[i % SPOT_COLORS.length]}"/>`
      );
    }

    const stroke = !user ? "#57b98d" : isPending ? "#f0b232" : SPOT_COLORS[i % SPOT_COLORS.length]!;
    const textX = at.x + 26;
    const mainColor = !user ? "#c4f5da" : isPending || isLead ? "#ffd156" : "#ffffff";
    const kind = !user ? "open" : isPending ? "offer" : "occupied";
    labels.push(
      `<g data-spot="${i}" data-state="${kind}" data-label="${main}" data-tag="${tag}" data-box="${[at.x, at.y, at.w, at.h].map((v) => v.toFixed(1)).join(" ")}">
        <rect x="${at.x.toFixed(1)}" y="${pillY.toFixed(1)}" width="${pillW}" height="${pillH}" rx="${twoLines ? 8 : 10}" fill="#0d0f16" fill-opacity="${user ? 0.92 : 0.78}" stroke="${stroke}" stroke-width="1.3"${user ? "" : ' stroke-dasharray="4 3"'}/>
        ${drawSpotBadge(at.x + 13, pillY + pillH / 2, 9.5, i)}
        ${drawVectorText(main, textX, pillY + (twoLines ? (dense ? 11 : 12.5) : pillH / 2), mainScale, mainColor, 2.1, "left")}
        ${twoLines ? drawVectorText(tag, textX, pillY + (dense ? 24 : 26.5), tagScale, nextUp ? "#ffd156" : "#aab3c5", 1.9, "left") : ""}
      </g>`
    );

    let chipX = stacked ? at.x : at.x + pillW + 4;
    for (const waiter of chips) {
      const acx = chipX + waiter.slotW / 2;
      const acy = rowY + chipTop;
      const av = drawCircularAvatar(
        images,
        `swav-${i}-${waiter.rank}`,
        acx,
        acy,
        chipR,
        waiter.entry.user,
        avatars.get(waiter.entry.user.id),
        "#aab3c5",
        waiter.entry.user.id === state.leaderId
      );
      defs.push(av.defs);
      const rankLabel = `#${waiter.rank}`;
      const rankW = textWidth(rankLabel, 0.6) + 4;
      labels.push(
        `<g data-waiter-spot="${i}" data-rank="${waiter.rank}">${av.body}${drawVerifiedRing(waiter.entry.user, acx, acy, chipR)}
          <rect x="${(acx - rankW / 2).toFixed(1)}" y="${(acy + 5).toFixed(1)}" width="${rankW.toFixed(1)}" height="10" rx="4" fill="#0d0f16" stroke="#59627a" stroke-width="0.8"/>
          ${drawVectorText(rankLabel, acx, acy + 10, 0.6, "#ffffff", 2.1)}
          <g data-waiter-name="${waiter.name}"><rect x="${(acx - waiter.nameW / 2).toFixed(1)}" y="${(acy + 16).toFixed(1)}" width="${waiter.nameW.toFixed(1)}" height="11" rx="4" fill="#0d0f16" fill-opacity="0.92"/>${drawVectorText(waiter.name, acx, acy + 21.5, waiter.nameScale, "#ffffff", 2.1)}</g></g>`
      );
      chipX += waiter.slotW;
    }
    if (extra > 0) {
      // Level with the avatars when chips show, otherwise centred on the pill
      const overflowY = chips.length ? rowY + chipTop : pillY + pillH / 2;
      labels.push(
        `<g data-waiter-spot="${i}" data-overflow="${extra}"><rect x="${chipX.toFixed(1)}" y="${(overflowY - 9).toFixed(1)}" width="23" height="18" rx="9" fill="#2c3140" stroke="#59627a"/>
          ${drawVectorText(`+${extra}`, chipX + 11.5, overflowY, 0.66, "#ffffff", 2)}</g>`
      );
    }
  });

  return { defs: defs.join(""), body: pins.join("") + labels.join(""), images };
}

const DOCK_SLOTS_X = 49; // right of the "ANY" tag
const DOCK_MIN_SCALE = 0.5; // fits a full 12-character IGN in the narrowest slot, on the 480px card

function drawDock(
  state: RoomState,
  avatars: Map<string, string>,
  box: Box,
  images: ImageRefs
): { defs: string; body: string } {
  const defs: string[] = [];
  const { dock, dockOverflow } = selectVisibleWaiters(state);
  const cy = box.y + box.h / 2;
  const parts: string[] = [
    `<rect x="${box.x}" y="${box.y}" width="${box.w}" height="${box.h}" rx="9" fill="#171a23" stroke="#313746" stroke-width="1.2"/>`,
    `<rect x="${box.x + 7}" y="${cy - 14}" width="38" height="28" rx="7" fill="#2c3140" stroke="#454d63"/>`,
    drawVectorText("ANY", box.x + 26, cy, 0.9, "#ff8a55", 2.2)
  ];

  const startX = box.x + DOCK_SLOTS_X;
  const occupancyX = box.x + box.w - 63;
  // Waiters share whatever "ANY", "+N" and the occupancy pill leave free
  const slotsW = occupancyX - 4 - startX - (dockOverflow > 0 ? 36 : 0);
  const slotW = Math.min(96, Math.floor(slotsW / Math.max(1, dock.length)));
  dock.forEach((waiter: RankedWaiter, idx) => {
    const { user } = waiter.entry;
    const slotX = startX + idx * slotW;
    const ax = slotX + slotW / 2;
    const avCy = box.y + 20;
    const av = drawCircularAvatar(
      images,
      `qav-${idx}`,
      ax,
      avCy,
      13,
      user,
      avatars.get(user.id),
      idx === 0 ? "#e0622d" : "#6c768f",
      user.id === state.leaderId
    );
    defs.push(av.defs);
    const name = displayName(user, "PLAYER");
    const rankLabel = `#${waiter.rank}`;
    const rankW = textWidth(rankLabel, 0.6) + 4;
    const color = idx === 0 ? "#ffd156" : "#d3d8e2";
    parts.push(
      `<g data-dock-rank="${waiter.rank}" data-label="${rankLabel} ${name}" data-slot="${slotX} ${box.y} ${slotW} ${box.h}">${av.body}${drawVerifiedRing(user, ax, avCy, 13)}
        <rect x="${(ax - rankW / 2).toFixed(1)}" y="${avCy + 6}" width="${rankW.toFixed(1)}" height="10" rx="4" fill="#0d0f16" stroke="#59627a" stroke-width="0.8"/>
        ${drawVectorText(rankLabel, ax, avCy + 11, 0.6, color, 2.1)}
        <g data-dock-name="${name}">${drawVectorText(name, ax, box.y + 46, fitTextScale(name, slotW - 4, 0.82, DOCK_MIN_SCALE), color, 2)}</g></g>`
    );
  });

  if (dockOverflow > 0) {
    const ox = startX + dock.length * slotW + 2;
    parts.push(
      `<g data-dock-overflow="${dockOverflow}"><rect x="${ox}" y="${cy - 12}" width="32" height="24" rx="12" fill="#2c3140" stroke="#4d566d"/>${drawVectorText(`+${dockOverflow}`, ox + 16, cy, 0.72, "#ffffff", 2)}</g>`
    );
  }
  if (dock.length === 0) {
    const label = state.queue.length === 0 ? "NO WAITERS" : "SPOT WAITERS";
    parts.push(`<g data-label="${label}">${drawVectorText(label, startX + 8, cy, 0.9, "#69728a", 1.9, "left")}</g>`);
  }

  const active = state.spots.filter((s) => s.occupant !== null).length;
  const fill = state.status === "closed" ? "#585b63" : active < state.spots.length ? "#17825e" : "#3a4154";
  const label = `${active} / ${state.spots.length}`;
  parts.push(
    `<g data-occupancy="${label}"><rect x="${occupancyX}" y="${cy - 14}" width="56" height="28" rx="8" fill="${fill}"/>${drawVectorText(label, occupancyX + 28, cy, 0.95, "#ffffff", 2.2)}</g>`
  );

  return { defs: defs.join(""), body: parts.join("") };
}

export function buildTacticalCardSvg(
  state: RoomState,
  avatars: Map<string, string>,
  mapAssets: Record<string, MapPngAsset> = MAP_PNG_ASSETS
): string {
  const preset = resolvePreset(state.mapSlug);
  const asset = Object.hasOwn(mapAssets, state.mapSlug) ? mapAssets[state.mapSlug] : undefined;
  const pngAsset = asset && isSafeDataUri(asset.dataUri) ? asset : undefined;
  const aspect = pngAsset
    ? pngAsset.width / Math.max(1, pngAsset.height)
    : preset?.aspect ?? 1.6;
  const isTall = aspect < 0.7;
  const width = isTall ? TALL_CANVAS_W : CANVAS_W;
  const height = isTall ? TALL_CANVAS_H : CANVAS_H;
  const dockH = selectVisibleWaiters(state).dock.length > 0 ? DOCK_H : EMPTY_DOCK_H;

  const stage: Box = { x: PAD, y: PAD, w: width - PAD * 2, h: height - PAD * 2 - dockH - 8 };
  const maxW = stage.w - 12;
  const maxH = stage.h - 14;
  let mapW = maxW;
  let mapH = maxH;
  if (pngAsset) {
    const scale = Math.min(maxW / pngAsset.width, maxH / pngAsset.height);
    mapW = Math.round(pngAsset.width * scale);
    mapH = Math.round(pngAsset.height * scale);
  } else if (Object.hasOwn(MAP_SCHEMATICS, state.mapSlug)) {
    // Keep the preset's true proportions; custom blueprints use the whole stage
    mapH = Math.min(maxH, Math.round(maxW / aspect));
    mapW = Math.round(mapH * aspect);
  }
  const map: Box = {
    x: stage.x + (isTall ? Math.max(0, Math.min(TALL_MAP_INSET, stage.w - mapW)) : Math.round((stage.w - mapW) / 2)),
    y: stage.y + Math.round((stage.h - mapH) / 2),
    w: mapW,
    h: mapH
  };

  const theme = Object.hasOwn(MAP_SCHEMATICS, state.mapSlug)
    ? MAP_SCHEMATICS[state.mapSlug]!.theme
    : { bgTop: "#1c2942", bgBottom: "#111827" };
  const defs: string[] = [
    `<linearGradient id="cardBg" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#222633"/><stop offset="100%" stop-color="#171a24"/></linearGradient>`,
    `<linearGradient id="stageBg" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="${theme.bgTop}"/><stop offset="100%" stop-color="${theme.bgBottom}"/></linearGradient>`,
    `<clipPath id="stageClip"><rect x="${stage.x}" y="${stage.y}" width="${stage.w}" height="${stage.h}" rx="9"/></clipPath>`
  ];
  const architecture = pngAsset
    ? `<image href="${pngAsset.dataUri}" x="${map.x}" y="${map.y}" width="${map.w}" height="${map.h}" image-rendering="pixelated" preserveAspectRatio="xMidYMid meet"/>`
    : renderSchematicSvg(
        state.mapSlug,
        map.x,
        map.y,
        map.w,
        map.h,
        state.spots.map((s, i) => ({
          x: s.x,
          y: s.y,
          color: s.occupant ? SPOT_COLORS[i % SPOT_COLORS.length] : s.pendingOffer ? "#f0b232" : "#23a55a"
        }))
      );
  // Reserve the 12×20 portal ellipses with a small clearance for their outlines.
  const exits = pngAsset ? [] : (MAP_SCHEMATICS[state.mapSlug]?.portals ?? []).map(([x, y]) => ({
    x: map.x + x * map.w - 9, y: map.y + y * map.h - 23, w: 18, h: 26
  }));
  const spots = drawSpots(state, avatars, map, { x: stage.x + 4, y: stage.y + 4, w: stage.w - 8, h: stage.h - 8 }, isTall, exits);
  const dock = drawDock(state, avatars, { x: PAD, y: height - PAD - dockH, w: stage.w, h: dockH }, spots.images);
  defs.push(spots.defs, dock.defs);

  const layers = [
    `<rect width="${width}" height="${height}" rx="12" fill="url(#cardBg)"/>`,
    `<rect x="0.75" y="0.75" width="${width - 1.5}" height="${height - 1.5}" rx="11.5" fill="none" stroke="#394052" stroke-width="1.5"/>`,
    `<rect x="${stage.x}" y="${stage.y}" width="${stage.w}" height="${stage.h}" rx="9" fill="url(#stageBg)"/>`,
    `<g id="map-architecture" clip-path="url(#stageClip)">${architecture}</g>`,
    `<rect x="${stage.x}" y="${stage.y}" width="${stage.w}" height="${stage.h}" rx="9" fill="none" stroke="#444c61" stroke-width="1.2"/>`,
    `<g id="map-spots">${spots.body}</g>`,
    `<g id="queue-dock">${dock.body}</g>`
  ];

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><defs>${defs.join("")}</defs>${layers.join("")}</svg>`;
}

export async function renderTacticalCardPng(
  state: RoomState,
  avatars: Map<string, string>,
  mapAssets: Record<string, MapPngAsset> = MAP_PNG_ASSETS
): Promise<Uint8Array> {
  await ensureWasm();
  const svg = buildTacticalCardSvg(state, avatars, mapAssets);
  // The canvas width depends on the map's shape, so read it back from the SVG root
  const width = Number(/^<svg [^>]*?\bwidth="(\d+)"/.exec(svg)![1]);
  try {
    return rasterize(svg, width * OUTPUT_SCALE);
  } catch (err) {
    // A softer 1x image beats losing the map to a text-only board
    console.warn("2x minimap render failed; retrying at 1x:", err);
    return rasterize(svg, width);
  }
}

function rasterize(svg: string, targetWidth: number): Uint8Array {
  let resvg: InstanceType<typeof Resvg> | null = null;
  let rendered: { asPng(): Uint8Array; free(): void } | null = null;
  try {
    resvg = new Resvg(svg, {
      fitTo: { mode: "width", value: targetWidth },
      font: { loadSystemFonts: false }
    });
    rendered = resvg.render();
    // Copy out before freeing WASM memory
    return new Uint8Array(rendered.asPng());
  } finally {
    rendered?.free();
    resvg?.free();
  }
}

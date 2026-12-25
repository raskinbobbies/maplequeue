import { initWasm, Resvg } from "@resvg/resvg-wasm";
import resvgWasm from "@resvg/resvg-wasm/index_bg.wasm";
import type { RoomState, UserRef } from "./types.ts";
import { MAX_VISUAL_QUEUE } from "./types.ts";
import { resolvePreset } from "./presets.ts";
import { MAP_PNG_ASSETS, type MapPngAsset } from "./map-assets.ts";

const CANVAS_W = 640;
const CANVAS_H = 430;
const OUTPUT_W = 1280; // 2x HiDPI Retina crispness (1280x860 PNG)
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
  "0": "M2 2h6v10H2z",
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
  "#": "M3.4 2L2.4 12M7.6 2L6.6 12M1.6 5.2h6.8M1.2 8.8h6.8"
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
    .replace(/[^A-Z0-9 +\-/.#]/g, "")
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

function drawCircularAvatar(
  clipId: string,
  cx: number,
  cy: number,
  r: number,
  user: UserRef | null,
  avatarUri: string | undefined,
  borderColor: string,
  isLeader: boolean,
  isOpen = false
): { defs: string; body: string } {
  const cxStr = cx.toFixed(1);
  const cyStr = cy.toFixed(1);
  const rStr = r.toFixed(1);

  if (!user || isOpen) {
    return {
      defs: "",
      body: `<circle cx="${cxStr}" cy="${cyStr}" r="${rStr}" fill="#145843" stroke="#87ecc1" stroke-width="2" stroke-dasharray="4 3"/>
        ${drawVectorText("+", cx, cy, r / 12, "#baffd8", 2.2)}`
    };
  }

  const ring = isLeader ? "#ffd156" : borderColor;
  const crown = isLeader
    ? drawCrown(cx, cy - r - 3, Math.min(1.25, Math.max(0.75, r / 19)))
    : "";

  if (isSafeDataUri(avatarUri)) {
    const x = (cx - r).toFixed(1);
    const y = (cy - r).toFixed(1);
    const d = (r * 2).toFixed(1);
    const pixelAttr = user.maplePhotoUrl ? ' image-rendering="pixelated"' : "";
    return {
      defs: `<clipPath id="${clipId}"><circle cx="${cxStr}" cy="${cyStr}" r="${rStr}"/></clipPath>`,
      body: `<circle cx="${cxStr}" cy="${cyStr}" r="${(r + 1.5).toFixed(1)}" fill="${ring}"/>
        <image href="${avatarUri}" x="${x}" y="${y}" width="${d}" height="${d}"${pixelAttr} clip-path="url(#${clipId})" preserveAspectRatio="xMidYMid slice"/>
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

function drawSchematicPlatforms(
  state: RoomState,
  x: number,
  y: number,
  w: number,
  h: number
): string {
  const lines: string[] = [];
  // Subtle grid background for schematic mode
  for (let gx = x + 24; gx < x + w; gx += 32) {
    lines.push(`<line x1="${gx}" y1="${y}" x2="${gx}" y2="${y + h}" stroke="#ffffff" stroke-opacity="0.04" stroke-width="1"/>`);
  }
  for (let gy = y + 24; gy < y + h; gy += 32) {
    lines.push(`<line x1="${x}" y1="${gy}" x2="${x + w}" y2="${gy}" stroke="#ffffff" stroke-opacity="0.04" stroke-width="1"/>`);
  }

  // Draw clean platforms under each spot coordinate + connecting vertical rope hints
  const sorted = [...state.spots].sort((a, b) => a.y - b.y);
  for (let i = 0; i < sorted.length - 1; i++) {
    const a = sorted[i]!;
    const b = sorted[i + 1]!;
    const ax = x + a.x * w;
    const ay = y + a.y * h;
    const by = y + b.y * h;
    if (Math.abs(by - ay) > 16) {
      lines.push(
        `<line x1="${ax.toFixed(1)}" y1="${ay.toFixed(1)}" x2="${ax.toFixed(1)}" y2="${by.toFixed(1)}" stroke="#e5ad68" stroke-opacity="0.35" stroke-width="2" stroke-dasharray="3 3"/>`
      );
    }
  }

  const platW = Math.max(54, Math.min(130, w * 0.42));
  for (const s of state.spots) {
    const px = Math.max(x + 8, Math.min(x + w - platW - 8, x + s.x * w - platW / 2));
    const py = y + s.y * h;
    lines.push(
      `<rect x="${px.toFixed(1)}" y="${py.toFixed(1)}" width="${platW.toFixed(1)}" height="8" rx="3" fill="#4f3529" stroke="#1b141a" stroke-width="1.5"/>`,
      `<rect x="${(px + 1).toFixed(1)}" y="${py.toFixed(1)}" width="${(platW - 2).toFixed(1)}" height="3" rx="1.5" fill="#639a62"/>`
    );
  }
  return lines.join("");
}

function drawWaitlistRail(
  state: RoomState,
  avatars: Map<string, string>,
  x: number,
  y: number,
  w: number,
  h: number
): { defs: string; body: string } {
  const defs: string[] = [];
  const parts: string[] = [];
  parts.push(
    `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="9" fill="#171a23" stroke="#313746" stroke-width="1.2"/>`
  );

  // "Q" pill on left
  const cy = y + h / 2;
  parts.push(
    `<rect x="${x + 10}" y="${cy - 15}" width="30" height="30" rx="7" fill="#2c3140" stroke="#454d63" stroke-width="1"/>`,
    drawVectorText("Q", x + 25, cy, 0.95, "#e0622d", 2.1)
  );

  const visible = state.queue.slice(0, MAX_VISUAL_QUEUE);
  const hasOverflow = state.queue.length > visible.length;

  if (visible.length === 0) {
    // Larger empty waitlist indicator slots + subtle label
    for (let i = 0; i < 3; i++) {
      parts.push(
        `<circle cx="${x + 64 + i * 34}" cy="${cy}" r="12" fill="none" stroke="#3e4557" stroke-width="1.6" stroke-dasharray="3 2.5"/>`
      );
    }
    const labelX = x + 168;
    if (x + w - 62 - labelX > 70) {
      parts.push(drawVectorText("EMPTY QUEUE", labelX, cy, 0.72, "#5c657c", 1.8, "left"));
    }
  } else {
    const rightReserve = hasOverflow ? 102 : 64;
    const startX = x + 72;
    const availW = Math.max(100, w - 72 - rightReserve);
    const step = Math.min(68, availW / Math.max(1, visible.length));
    const avR = step < 44 ? 17 : step < 54 ? 19 : 21;
    const avCy = y + Math.max(avR + 7, Math.round(h * 0.4));
    const nameY = y + h - 11;

    visible.forEach((entry, idx) => {
      const ax = startX + idx * step;
      const ring = idx === 0 ? "#e0622d" : "#6c768f";
      const isQueueLeader = entry.user.id === state.leaderId;
      const av = drawCircularAvatar(
        `qav-${idx}`,
        ax,
        avCy,
        avR,
        entry.user,
        avatars.get(entry.user.id),
        ring,
        isQueueLeader
      );
      if (av.defs) defs.push(av.defs);
      parts.push(av.body);

      // Rank badge (#1, #2...)
      const badgeR = 8;
      const bx = ax + avR - 3;
      const by = avCy + avR - 4;
      parts.push(
        `<circle cx="${bx.toFixed(1)}" cy="${by.toFixed(1)}" r="${badgeR}" fill="${idx === 0 ? "#e0622d" : "#252a36"}" stroke="#171a23" stroke-width="1.5"/>`,
        drawVectorText(String(idx + 1), bx, by, 0.58, "#ffffff", 2)
      );

      // Compact IGN under each queued avatar
      const ignLabel = toGlyphText(entry.user.ign || entry.user.name, 9, `Q${idx + 1}`);
      const ignScale = fitTextScale(ignLabel, Math.max(32, step - 4), 0.58, 0.42);
      parts.push(
        drawVectorText(ignLabel, ax, nameY, ignScale, idx === 0 ? "#ffd156" : "#b8bfcc", 1.8)
      );
    });
    if (hasOverflow) {
      // Count-free "5+" pill stays 100% accurate from #6 through #25 without redundant PNG re-renders
      const badgeW = 34;
      const ox = x + w - 58 - badgeW;
      parts.push(
        `<rect x="${ox.toFixed(1)}" y="${(cy - 13).toFixed(1)}" width="${badgeW}" height="26" rx="13" fill="#2c3140" stroke="#4d566d" stroke-width="1"/>`,
        drawVectorText("5+", ox + badgeW / 2, cy, 0.68, "#dbdee1", 1.9)
      );
    }
  }

  // Right-side active count badge (e.g. 3/4)
  const activeCount = state.spots.filter((s) => s.occupant !== null).length;
  const openCount = state.spots.length - activeCount;
  const pillColor = state.status === "closed" ? "#585b63" : openCount > 0 ? "#17825e" : "#3a4154";
  const rx = x + w - 52;
  parts.push(
    `<rect x="${rx}" y="${cy - 13}" width="42" height="26" rx="7" fill="${pillColor}"/>`,
    drawVectorText(String(activeCount), rx + 13, cy, 0.8, "#ffffff", 2),
    `<line x1="${rx + 21}" y1="${cy + 7}" x2="${rx + 24}" y2="${cy - 7}" stroke="#ffffff" stroke-opacity="0.7" stroke-width="1.6"/>`,
    drawVectorText(String(state.spots.length), rx + 31, cy, 0.8, "#ffffff", 2)
  );

  return { defs: defs.join(""), body: parts.join("") };
}

export function buildTacticalCardSvg(
  state: RoomState,
  avatars: Map<string, string>,
  mapAssets: Record<string, MapPngAsset> = MAP_PNG_ASSETS
): string {
  const preset = resolvePreset(state.mapSlug);
  const pngAsset = Object.hasOwn(mapAssets, state.mapSlug) ? mapAssets[state.mapSlug] : undefined;
  const aspect = pngAsset
    ? pngAsset.width / Math.max(1, pngAsset.height)
    : preset?.aspect ?? 1.6;
  const isTall = aspect < 1.45;

  const defs: string[] = [
    `<linearGradient id="cardBg" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#222633"/><stop offset="100%" stop-color="#171a24"/></linearGradient>`,
    `<radialGradient id="cavernBg" cx="50%" cy="45%" r="65%"><stop offset="0%" stop-color="#3c455c"/><stop offset="100%" stop-color="#242a3a"/></radialGradient>`
  ];
  const layers: string[] = [
    `<rect width="${CANVAS_W}" height="${CANVAS_H}" rx="12" fill="url(#cardBg)"/>`,
    `<rect x="0.75" y="0.75" width="${CANVAS_W - 1.5}" height="${CANVAS_H - 1.5}" rx="11.5" fill="none" stroke="#394052" stroke-width="1.5"/>`
  ];

  if (isTall) {
    // 2-Column Tactical Card: tightly framed minimap on left + large Avatar & IGN roster cards on right
    const paneX = 12;
    const paneY = 12;
    const paneH = CANVAS_H - 24;
    const pad = 10;
    const maxH = paneH - pad * 2;
    const naturalW = Math.round(maxH * Math.max(0.41, aspect));
    const paneW = Math.max(182, Math.min(256, naturalW + pad * 2 + 10));
    layers.push(
      `<rect x="${paneX}" y="${paneY}" width="${paneW}" height="${paneH}" rx="9" fill="url(#cavernBg)" stroke="#444c61" stroke-width="1.2"/>`
    );

    const maxW = paneW - pad * 2;
    let mapW = maxW;
    let mapH = maxH;
    if (pngAsset) {
      const scale = Math.min(maxW / pngAsset.width, maxH / pngAsset.height);
      mapW = Math.round(pngAsset.width * scale);
      mapH = Math.round(pngAsset.height * scale);
    } else {
      mapW = Math.min(maxW, Math.round(maxH * Math.max(0.42, aspect)));
      mapH = maxH;
    }
    const mapX = paneX + Math.round((paneW - mapW) / 2);
    const mapY = paneY + Math.round((paneH - mapH) / 2);

    if (pngAsset && isSafeDataUri(pngAsset.dataUri)) {
      layers.push(
        `<image href="${pngAsset.dataUri}" x="${mapX}" y="${mapY}" width="${mapW}" height="${mapH}" image-rendering="pixelated" preserveAspectRatio="xMidYMid meet"/>`
      );
    } else {
      layers.push(drawSchematicPlatforms(state, mapX, mapY, mapW, mapH));
    }

    // Draw colored horizontal zone bands on narrow vertical shafts (e.g. Rotting Shaft II)
    // Bands dynamically track the midpoints between adjacent pin Y positions so editing pins moves the boxes!
    const isVerticallyStacked =
      state.spots.length >= 2 &&
      state.spots.every((s) => Math.abs(s.x - 0.5) < 0.25);
    if (aspect < 0.6 && isVerticallyStacked) {
      const sortedByY = state.spots
        .map((spot, origIdx) => ({ spot, origIdx }))
        .sort((a, b) => a.spot.y - b.spot.y || a.origIdx - b.origIdx);
      sortedByY.forEach(({ spot, origIdx }, k) => {
        const col = spot.occupant
          ? SPOT_COLORS[origIdx % SPOT_COLORS.length]!
          : spot.pendingOffer
            ? "#f0b232"
            : "#23a55a";
        const topNorm = k === 0 ? 0 : (sortedByY[k - 1]!.spot.y + spot.y) / 2;
        const botNorm =
          k === sortedByY.length - 1 ? 1 : (spot.y + sortedByY[k + 1]!.spot.y) / 2;
        const by = mapY + topNorm * mapH + 2;
        const bh = Math.max(14, (botNorm - topNorm) * mapH - 4);
        layers.push(
          `<rect x="${mapX + 2}" y="${by.toFixed(1)}" width="${mapW - 4}" height="${bh.toFixed(1)}" rx="4" fill="${col}" fill-opacity="0.14" stroke="${col}" stroke-opacity="0.7" stroke-width="1.2"/>`
        );
      });
    }

    // Spot avatars (occupied or pending offer) or numbered open pins directly on the minimap
    state.spots.forEach((spot, i) => {
      const col = SPOT_COLORS[i % SPOT_COLORS.length]!;
      const px = mapX + spot.x * mapW;
      const py = mapY + spot.y * mapH;
      const shownUser = spot.occupant ?? spot.pendingOffer?.user ?? null;
      const isPending = !spot.occupant && Boolean(spot.pendingOffer);
      const isLead = spot.occupant !== null && spot.occupant.id === state.leaderId;
      if (shownUser) {
        const avR = state.spots.length > 5 ? 16 : 21;
        const ringColor = isPending ? "#f0b232" : col;
        const av = drawCircularAvatar(
          `tav-${i}`,
          px,
          py,
          avR,
          shownUser,
          avatars.get(shownUser.id),
          ringColor,
          isLead
        );
        if (av.defs) defs.push(av.defs);
        layers.push(av.body);
        if (isPending) {
          layers.push(
            `<circle cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" r="${(avR + 2).toFixed(1)}" fill="none" stroke="#ffd156" stroke-width="1.8" stroke-dasharray="4 3"/>`
          );
        }
        // Compact spot number badge tucked at bottom-right of avatar
        const bx = px + avR - 3;
        const by = py + avR - 3;
        layers.push(
          `<circle cx="${bx.toFixed(1)}" cy="${by.toFixed(1)}" r="8.5" fill="${ringColor}" stroke="#141822" stroke-width="1.6"/>`,
          drawVectorText(String(i + 1), bx, by, 0.62, "#ffffff", 2)
        );
      } else {
        layers.push(
          `<circle cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" r="14" fill="#17825e" stroke="#87ecc1" stroke-width="1.8" stroke-dasharray="3 2"/>`,
          drawVectorText(String(i + 1), px, py, 0.84, "#baffd8", 2)
        );
      }
    });

    // Right column: big Avatar + IGN roster cards (1 col for <=4 spots, 2 cols for 5-8 spots) + larger waitlist rail
    const rightX = paneX + paneW + 12;
    const rightW = CANVAS_W - rightX - 12;
    const railH = 74;
    const gridH = CANVAS_H - 24 - railH - 10;
    const cols = state.spots.length > 4 ? 2 : 1;
    const rows = Math.ceil(state.spots.length / cols);
    const gap = 7;
    const cellW = (rightW - gap * (cols - 1)) / cols;
    const cellH = Math.min(94, Math.floor((gridH - gap * (rows - 1)) / Math.max(1, rows)));
    const gridStartY = 12 + Math.max(0, (gridH - (rows * cellH + (rows - 1) * gap)) / 2);

    state.spots.forEach((spot, i) => {
      const colIdx = i % cols;
      const rowIdx = Math.floor(i / cols);
      const cx = rightX + colIdx * (cellW + gap);
      const cy = gridStartY + rowIdx * (cellH + gap);
      const shownUser = spot.occupant ?? spot.pendingOffer?.user ?? null;
      const isPending = !spot.occupant && Boolean(spot.pendingOffer);
      const accent = spot.occupant
        ? SPOT_COLORS[i % SPOT_COLORS.length]!
        : isPending
          ? "#f0b232"
          : "#23a55a";
      const isLead = spot.occupant !== null && spot.occupant.id === state.leaderId;
      const cardFill = spot.occupant ? "#262b38" : isPending ? "#322918" : "#15302a";
      const cardStroke = spot.occupant ? "#383f52" : isPending ? "#f0b232" : "#2f7a5c";

      layers.push(
        `<rect x="${cx.toFixed(1)}" y="${cy.toFixed(1)}" width="${cellW.toFixed(1)}" height="${cellH.toFixed(1)}" rx="9" fill="${cardFill}" stroke="${cardStroke}" stroke-width="1.2" ${spot.occupant ? "" : 'stroke-dasharray="4 3"'}/>`,
        `<rect x="${cx.toFixed(1)}" y="${cy.toFixed(1)}" width="5" height="${cellH.toFixed(1)}" rx="2.5" fill="${accent}"/>`
      );

      const midY = cy + cellH / 2;
      // Large circular avatar (~18-20% bigger) with spot number badge tucked at bottom-right
      const avR =
        cols === 1
          ? Math.min(29, Math.floor(cellH * 0.4))
          : Math.min(25, Math.floor(cellH * 0.34));
      const avX = cx + 14 + avR;
      const avY = isLead ? midY + 4 : midY;
      const av = drawCircularAvatar(
        `sav-${i}`,
        avX,
        avY,
        avR,
        shownUser,
        shownUser ? avatars.get(shownUser.id) : undefined,
        accent,
        isLead,
        !shownUser
      );
      if (av.defs) defs.push(av.defs);
      layers.push(av.body);

      const badgeR = cols === 1 ? 10 : 9;
      const bx = avX + avR - 3;
      const by = avY + avR - 4;
      layers.push(
        `<circle cx="${bx.toFixed(1)}" cy="${by.toFixed(1)}" r="${badgeR}" fill="${accent}" stroke="#171a24" stroke-width="1.8"/>`,
        drawVectorText(String(i + 1), bx, by, cols === 1 ? 0.7 : 0.64, "#ffffff", 2)
      );

      // Large, bold auto-fitted Spot label + Hero IGN filling the right side cleanly
      const textX = avX + avR + (cols === 1 ? 16 : 10);
      const availTextW = Math.max(52, cx + cellW - textX - 10);
      const maxChars = cols === 2 ? 12 : 16;
      const spotText = toGlyphText(spot.label, maxChars, `SPOT ${i + 1}`);
      const whoText = spot.occupant
        ? toGlyphText(spot.occupant.ign || spot.occupant.name, maxChars, `P${i + 1}`)
        : isPending && shownUser
          ? toGlyphText(`CLAIM ${shownUser.ign || shownUser.name}`, maxChars, "CLAIMING")
          : "OPEN SPOT";

      const spotScale = fitTextScale(spotText, availTextW, cols === 1 ? 0.98 : 0.8, 0.52);
      const whoScale = fitTextScale(whoText, availTextW, cols === 1 ? 1.62 : 1.18, 0.58);
      const labelY = midY - (cols === 1 ? 15 : 12);
      const whoY = midY + (cols === 1 ? 10 : 9);

      layers.push(
        drawVectorText(spotText, textX, labelY, spotScale, "#b8bfcc", 1.85, "left"),
        drawVectorText(
          whoText,
          textX,
          whoY,
          whoScale,
          spot.occupant ? (isLead ? "#ffd156" : "#f2f3f5") : isPending ? "#ffd156" : "#57f287",
          2.1,
          "left"
        )
      );
    });

    const rail = drawWaitlistRail(state, avatars, rightX, CANVAS_H - 12 - railH, rightW, railH);
    if (rail.defs) defs.push(rail.defs);
    layers.push(rail.body);
  } else {
    // Wide / Normal Map Card: Full-width minimap stage on top + Larger Waitlist Avatar Rail on bottom
    const stageX = 12;
    const stageY = 12;
    const stageW = CANVAS_W - 24;
    const railH = 74;
    const stageH = CANVAS_H - 24 - railH - 10;

    layers.push(
      `<rect x="${stageX}" y="${stageY}" width="${stageW}" height="${stageH}" rx="9" fill="url(#cavernBg)" stroke="#444c61" stroke-width="1.2"/>`
    );

    const padX = 16;
    const padTop = 34;
    const padBot = 14;
    const maxW = stageW - padX * 2;
    const maxH = stageH - padTop - padBot;
    let mapW = maxW;
    let mapH = maxH;
    if (pngAsset) {
      const scale = Math.min(maxW / pngAsset.width, maxH / pngAsset.height);
      mapW = Math.round(pngAsset.width * scale);
      mapH = Math.round(pngAsset.height * scale);
    }
    const mapX = stageX + Math.round((stageW - mapW) / 2);
    const mapY = stageY + padTop + Math.round((maxH - mapH) / 2);

    if (pngAsset && isSafeDataUri(pngAsset.dataUri)) {
      layers.push(
        `<image href="${pngAsset.dataUri}" x="${mapX}" y="${mapY}" width="${mapW}" height="${mapH}" image-rendering="pixelated" preserveAspectRatio="xMidYMid meet"/>`
      );
    } else {
      layers.push(drawSchematicPlatforms(state, mapX, mapY, mapW, mapH));
    }

    // Avatars + numbered badges pinned directly onto platforms
    state.spots.forEach((spot, i) => {
      const col = SPOT_COLORS[i % SPOT_COLORS.length]!;
      const px = mapX + spot.x * mapW;
      const py = mapY + spot.y * mapH;
      const avCy = Math.max(stageY + 28, py - 26);
      const shownUser = spot.occupant ?? spot.pendingOffer?.user ?? null;
      const isPending = !spot.occupant && Boolean(spot.pendingOffer);
      const ringColor = isPending ? "#f0b232" : col;
      const isLead = spot.occupant !== null && spot.occupant.id === state.leaderId;

      const av = drawCircularAvatar(
        `wav-${i}`,
        px,
        avCy,
        20,
        shownUser,
        shownUser ? avatars.get(shownUser.id) : undefined,
        ringColor,
        isLead,
        !shownUser
      );
      if (av.defs) defs.push(av.defs);
      layers.push(av.body);
      if (isPending) {
        layers.push(
          `<circle cx="${px.toFixed(1)}" cy="${avCy.toFixed(1)}" r="22" fill="none" stroke="#ffd156" stroke-width="1.8" stroke-dasharray="4 3"/>`
        );
      }

      // Numbered spot pin at foot of avatar
      const badgeY = avCy + 21;
      layers.push(
        `<circle cx="${px.toFixed(1)}" cy="${badgeY.toFixed(1)}" r="10" fill="${shownUser ? ringColor : "#17825e"}" stroke="#141822" stroke-width="1.8"/>`,
        drawVectorText(String(i + 1), px, badgeY, 0.68, "#ffffff", 2)
      );
    });

    const rail = drawWaitlistRail(state, avatars, stageX, CANVAS_H - 12 - railH, stageW, railH);
    if (rail.defs) defs.push(rail.defs);
    layers.push(rail.body);
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${CANVAS_W}" height="${CANVAS_H}" viewBox="0 0 ${CANVAS_W} ${CANVAS_H}"><defs>${defs.join("")}</defs>${layers.join("")}</svg>`;
}

export async function renderTacticalCardPng(
  state: RoomState,
  avatars: Map<string, string>,
  mapAssets: Record<string, MapPngAsset> = MAP_PNG_ASSETS
): Promise<Uint8Array> {
  await ensureWasm();
  const svg = buildTacticalCardSvg(state, avatars, mapAssets);
  const resvg = new Resvg(svg, {
    fitTo: { mode: "width", value: OUTPUT_W },
    font: { loadSystemFonts: false }
  });
  let rendered: { asPng(): Uint8Array; free(): void } | null = null;
  try {
    rendered = resvg.render();
    // Copy out before freeing WASM memory
    const png = new Uint8Array(rendered.asPng());
    return png;
  } finally {
    rendered?.free();
    resvg.free();
  }
}

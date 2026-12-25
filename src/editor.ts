import type { PresetSpot, RoomState } from "./types.ts";
import { MAX_SPOTS } from "./types.ts";
import { resolvePreset } from "./presets.ts";
import { MAP_PNG_ASSETS } from "./map-assets.ts";

export const EDITOR_TOKEN_TTL_MS = 10 * 60 * 1000;

export interface EditorTokenPayload {
  g: string; // guildId
  c: string; // channelId
  r: string; // roomId
  u: string; // actorId
  m: 0 | 1; // isMod
  exp: number; // unix ms expiry
}

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlDecode(str: string): Uint8Array | null {
  if (!str || !/^[A-Za-z0-9_-]+$/.test(str)) return null;
  const padded = str.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (str.length % 4)) % 4);
  try {
    const bin = atob(padded);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

async function importHmacKey(secret: string): Promise<CryptoKey> {
  const keyData = new TextEncoder().encode(`maplequeue-editor-v1:${secret}`);
  return crypto.subtle.importKey(
    "raw",
    keyData,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"]
  );
}

export async function signEditorToken(
  payload: EditorTokenPayload,
  secret: string
): Promise<string> {
  const key = await importHmacKey(secret);
  const body = base64UrlEncode(new TextEncoder().encode(JSON.stringify(payload)));
  const sig = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body))
  );
  return `${body}.${base64UrlEncode(sig)}`;
}

export async function verifyEditorToken(
  token: string | null | undefined,
  secret: string,
  now: number = Date.now()
): Promise<EditorTokenPayload | null> {
  if (!token || token.length > 512) return null;
  const dot = token.indexOf(".");
  if (dot <= 0 || dot !== token.lastIndexOf(".")) return null;
  const bodyB64 = token.slice(0, dot);
  const sigB64 = token.slice(dot + 1);
  const sigBytes = base64UrlDecode(sigB64);
  const bodyBytes = base64UrlDecode(bodyB64);
  if (!sigBytes || !bodyBytes) return null;

  try {
    const key = await importHmacKey(secret);
    const ok = await crypto.subtle.verify(
      "HMAC",
      key,
      sigBytes,
      new TextEncoder().encode(bodyB64)
    );
    if (!ok) return null;
    const parsed = JSON.parse(new TextDecoder().decode(bodyBytes)) as Partial<EditorTokenPayload>;
    if (
      typeof parsed.g !== "string" ||
      typeof parsed.c !== "string" ||
      typeof parsed.r !== "string" ||
      typeof parsed.u !== "string" ||
      (parsed.m !== 0 && parsed.m !== 1) ||
      typeof parsed.exp !== "number" ||
      now >= parsed.exp
    ) {
      return null;
    }
    return parsed as EditorTokenPayload;
  } catch {
    return null;
  }
}

export function editorHeaders(contentType = "text/html; charset=utf-8"): Record<string, string> {
  return {
    "Content-Type": contentType,
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "X-Frame-Options": "DENY",
    "Content-Security-Policy":
      "default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'"
  };
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function safeJsonForScript(data: unknown): string {
  return JSON.stringify(data).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
}

export function renderEditorErrorHtml(title: string, message: string): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)} — MapleQueue</title>
  <style>
    body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: #1e1f22; color: #f2f3f5; display: grid; place-items: center; min-height: 100vh; padding: 20px; }
    .box { max-width: 420px; background: #2b2d31; border: 1px solid #3f4147; border-radius: 12px; padding: 24px; text-align: center; }
    h1 { font-size: 18px; margin: 0 0 8px; }
    p { font-size: 14px; color: #b5bac1; margin: 0; line-height: 1.5; }
  </style>
</head>
<body>
  <div class="box">
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(message)}</p>
  </div>
</body>
</html>`;
}

export function renderVisualPinEditorHtml(state: RoomState, token: string): string {
  const preset = resolvePreset(state.mapSlug);
  const pngAsset = Object.hasOwn(MAP_PNG_ASSETS, state.mapSlug)
    ? MAP_PNG_ASSETS[state.mapSlug]
    : undefined;
  const aspect = pngAsset ? pngAsset.width / Math.max(1, pngAsset.height) : preset?.aspect ?? 1.4;
  const builtinDefaults: PresetSpot[] | null = preset ? preset.spots : null;

  const bootstrap = {
    token,
    mapName: state.mapName,
    mapSlug: state.mapSlug,
    ch: state.ch,
    world: state.world,
    maxSpots: MAX_SPOTS,
    aspect,
    minimapUri: pngAsset?.dataUri ?? null,
    canSaveDefault: state.mapSlug !== "custom",
    builtinDefaults,
    spots: state.spots.map((s) => ({
      label: s.label,
      x: s.x,
      y: s.y,
      locked: Boolean(s.occupant || s.pendingOffer),
      occupantName: s.occupant
        ? s.occupant.ign || s.occupant.name
        : s.pendingOffer
          ? `⏳ ${s.pendingOffer.user.ign || s.pendingOffer.user.name}`
          : null
    }))
  };

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Edit Spots — ${escapeHtml(state.mapName)} | MapleQueue</title>
  <style>
    :root { --bg: #1e1f22; --panel: #2b2d31; --card: #23252b; --border: #3f4147; --text: #f2f3f5; --muted: #b5bac1; --accent: #e0622d; --green: #23a55a; }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: system-ui, -apple-system, Segoe UI, sans-serif; background: var(--bg); color: var(--text); padding: 16px; }
    .wrap { max-width: 920px; margin: 0 auto; }
    header { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 8px; margin-bottom: 14px; }
    header h1 { font-size: 20px; margin: 0; }
    header .sub { font-size: 13px; color: var(--muted); }
    .layout { display: grid; grid-template-columns: minmax(260px, 1.15fr) minmax(260px, 1fr); gap: 16px; align-items: start; }
    @media (max-width: 720px) { .layout { grid-template-columns: 1fr; } }
    .pane { background: var(--panel); border: 1px solid var(--border); border-radius: 12px; padding: 14px; }
    .stage-wrap { display: flex; justify-content: center; align-items: center; background: #171a24; border: 1px solid #394052; border-radius: 10px; padding: 12px; min-height: 360px; }
    .stage { position: relative; user-select: none; touch-action: none; cursor: crosshair; background: radial-gradient(circle at 50% 45%, #3c455c, #242a3a); border-radius: 6px; overflow: visible; }
    .stage img { display: block; width: 100%; height: 100%; image-rendering: pixelated; pointer-events: none; border-radius: 6px; }
    .stage.schematic { background-image: linear-gradient(to right, rgba(255,255,255,0.05) 1px, transparent 1px), linear-gradient(to bottom, rgba(255,255,255,0.05) 1px, transparent 1px); background-size: 28px 28px; }
    .pin { position: absolute; transform: translate(-50%, -50%); width: 30px; height: 30px; border-radius: 50%; display: grid; place-items: center; font-weight: 800; font-size: 14px; color: #fff; border: 2.5px solid #fff; box-shadow: 0 3px 10px rgba(0,0,0,0.55); cursor: grab; z-index: 2; }
    .pin:active { cursor: grabbing; transform: translate(-50%, -50%) scale(1.12); z-index: 10; }
    .pin .tag { position: absolute; top: -22px; left: 50%; transform: translateX(-50%); white-space: nowrap; background: rgba(20,24,34,0.92); color: #f2f3f5; font-size: 11px; font-weight: 600; padding: 2px 6px; border-radius: 4px; pointer-events: none; border: 1px solid rgba(255,255,255,0.16); }
    .hint { font-size: 12px; color: var(--muted); margin-top: 10px; line-height: 1.4; }
    .list { display: flex; flex-direction: column; gap: 8px; }
    .row { display: grid; grid-template-columns: 28px 1fr auto auto; gap: 8px; align-items: center; background: var(--card); border: 1px solid var(--border); border-radius: 8px; padding: 8px; }
    .dot { width: 26px; height: 26px; border-radius: 50%; display: grid; place-items: center; font-weight: 800; font-size: 13px; color: #fff; }
    .row input { width: 100%; background: #1e1f22; color: var(--text); border: 1px solid #4e5058; border-radius: 6px; padding: 6px 8px; font-size: 13px; }
    .row input:focus { outline: none; border-color: var(--accent); }
    .coords { font-family: ui-monospace, monospace; font-size: 11px; color: var(--muted); min-width: 52px; text-align: right; }
    .occ { grid-column: 2 / 5; font-size: 11px; color: #ffd156; margin-top: -4px; }
    .del { background: transparent; border: 1px solid #4e5058; color: var(--muted); border-radius: 6px; width: 28px; height: 28px; cursor: pointer; font-size: 14px; }
    .del:hover:not(:disabled) { background: #da373c; border-color: #da373c; color: #fff; }
    .del:disabled { opacity: 0.35; cursor: not-allowed; }
    .actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 12px; }
    button.btn { border: 0; border-radius: 8px; padding: 9px 14px; font-weight: 600; font-size: 13px; cursor: pointer; color: #fff; }
    .btn-primary { background: var(--green); flex: 1; }
    .btn-primary:hover:not(:disabled) { filter: brightness(1.08); }
    .btn-secondary { background: #4e5058; }
    .btn-secondary:hover:not(:disabled) { background: #5c5f69; }
    .btn:disabled { opacity: 0.5; cursor: not-allowed; }
    .check { display: flex; align-items: center; gap: 8px; margin-top: 12px; font-size: 13px; color: var(--text); cursor: pointer; }
    .status { margin-top: 12px; padding: 10px 12px; border-radius: 8px; font-size: 13px; display: none; }
    .status.ok { display: block; background: rgba(35,165,90,0.18); border: 1px solid #23a55a; color: #87ecc1; }
    .status.err { display: block; background: rgba(218,55,60,0.18); border: 1px solid #da373c; color: #ffb4b6; }
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <h1>${escapeHtml(state.mapName)} — Visual Pin Editor</h1>
      <div class="sub">Ch. ${state.ch} · ${escapeHtml(state.world)} · Drag pins directly onto platforms</div>
    </header>
    <div class="layout">
      <div class="pane">
        <div class="stage-wrap">
          <div id="stage" class="stage"></div>
        </div>
        <div class="hint">Drag any numbered pin to move it. Click empty space on the minimap to add a spot (up to ${MAX_SPOTS}).</div>
      </div>
      <div class="pane">
        <div id="list" class="list"></div>
        <div class="actions">
          <button id="addBtn" type="button" class="btn btn-secondary">+ Add Spot</button>
          <button id="resetBtn" type="button" class="btn btn-secondary" style="display:none">Reset Defaults</button>
        </div>
        <label id="saveDefaultWrap" class="check" style="display:none">
          <input id="saveDefault" type="checkbox" />
          <span>Save as server default for <strong>${escapeHtml(state.mapName)}</strong></span>
        </label>
        <div class="actions">
          <button id="saveBtn" type="button" class="btn btn-primary">Save to Discord</button>
        </div>
        <div id="status" class="status"></div>
      </div>
    </div>
  </div>
  <script>
    const DATA = ${safeJsonForScript(bootstrap)};
    const COLORS = ["#e0622d","#d94b70","#4777be","#8f57d0","#2f9e5b","#d48a28","#218da0","#b85450"];
    let spots = DATA.spots.map(s => ({ ...s }));
    const stage = document.getElementById("stage");
    const list = document.getElementById("list");
    const addBtn = document.getElementById("addBtn");
    const resetBtn = document.getElementById("resetBtn");
    const saveBtn = document.getElementById("saveBtn");
    const saveDefaultWrap = document.getElementById("saveDefaultWrap");
    const saveDefaultChk = document.getElementById("saveDefault");
    const statusEl = document.getElementById("status");

    function sizeStage() {
      const maxH = 440;
      const maxW = Math.min(420, stage.parentElement.clientWidth - 24);
      let w = maxW;
      let h = w / DATA.aspect;
      if (h > maxH) { h = maxH; w = h * DATA.aspect; }
      if (w < 170) { w = 170; h = Math.min(maxH, w / DATA.aspect); }
      stage.style.width = Math.round(w) + "px";
      stage.style.height = Math.round(h) + "px";
    }

    if (DATA.minimapUri) {
      const img = document.createElement("img");
      img.src = DATA.minimapUri;
      img.alt = DATA.mapName;
      stage.appendChild(img);
    } else {
      stage.classList.add("schematic");
    }

    if (DATA.canSaveDefault) saveDefaultWrap.style.display = "flex";
    if (DATA.builtinDefaults) resetBtn.style.display = "inline-block";

    function clamp(v) { return Math.max(0.05, Math.min(0.95, Math.round(v * 1000) / 1000)); }

    function showStatus(msg, isErr) {
      statusEl.textContent = msg;
      statusEl.className = "status " + (isErr ? "err" : "ok");
    }

    function render() {
      stage.querySelectorAll(".pin").forEach(el => el.remove());
      spots.forEach((s, idx) => {
        const pin = document.createElement("div");
        pin.className = "pin";
        pin.style.left = (s.x * 100) + "%";
        pin.style.top = (s.y * 100) + "%";
        pin.style.background = COLORS[idx % COLORS.length];
        pin.textContent = String(idx + 1);
        const tag = document.createElement("span");
        tag.className = "tag";
        tag.textContent = s.label || ("Spot " + (idx + 1));
        pin.appendChild(tag);

        pin.addEventListener("pointerdown", (ev) => {
          ev.stopPropagation();
          pin.setPointerCapture(ev.pointerId);
          const onMove = (e) => {
            const rect = stage.getBoundingClientRect();
            s.x = clamp((e.clientX - rect.left) / rect.width);
            s.y = clamp((e.clientY - rect.top) / rect.height);
            pin.style.left = (s.x * 100) + "%";
            pin.style.top = (s.y * 100) + "%";
            const c = list.querySelector('[data-coord="' + idx + '"]');
            if (c) c.textContent = Math.round(s.x * 100) + "/" + Math.round(s.y * 100);
          };
          const onUp = () => {
            pin.removeEventListener("pointermove", onMove);
            pin.removeEventListener("pointerup", onUp);
            pin.removeEventListener("pointercancel", onUp);
          };
          pin.addEventListener("pointermove", onMove);
          pin.addEventListener("pointerup", onUp);
          pin.addEventListener("pointercancel", onUp);
        });
        stage.appendChild(pin);
      });

      list.innerHTML = "";
      spots.forEach((s, idx) => {
        const row = document.createElement("div");
        row.className = "row";
        const dot = document.createElement("div");
        dot.className = "dot";
        dot.style.background = COLORS[idx % COLORS.length];
        dot.textContent = String(idx + 1);

        const inp = document.createElement("input");
        inp.type = "text";
        inp.maxLength = 24;
        inp.value = s.label;
        inp.placeholder = "Spot " + (idx + 1);
        inp.addEventListener("input", () => {
          s.label = inp.value;
          const pins = stage.querySelectorAll(".pin .tag");
          if (pins[idx]) pins[idx].textContent = s.label || ("Spot " + (idx + 1));
        });

        const coords = document.createElement("span");
        coords.className = "coords";
        coords.dataset.coord = String(idx);
        coords.textContent = Math.round(s.x * 100) + "/" + Math.round(s.y * 100);

        const del = document.createElement("button");
        del.type = "button";
        del.className = "del";
        del.textContent = "×";
        const canRemove = spots.length > 1 && idx === spots.length - 1 && !s.locked;
        del.disabled = !canRemove;
        del.title = s.locked ? "Occupied — remove player first" : (idx !== spots.length - 1 ? "Remove from bottom spot up to keep seated players aligned" : "Remove spot");
        del.addEventListener("click", () => {
          if (!canRemove) return;
          spots.pop();
          render();
        });

        row.append(dot, inp, coords, del);
        if (s.occupantName) {
          const occ = document.createElement("div");
          occ.className = "occ";
          occ.textContent = "Seated: " + s.occupantName + " (drag pin freely)";
          row.appendChild(occ);
        }
        list.appendChild(row);
      });

      addBtn.disabled = spots.length >= DATA.maxSpots;
    }

    stage.addEventListener("click", (ev) => {
      if (ev.target !== stage) return;
      if (spots.length >= DATA.maxSpots) return;
      const rect = stage.getBoundingClientRect();
      spots.push({
        label: "Spot " + (spots.length + 1),
        x: clamp((ev.clientX - rect.left) / rect.width),
        y: clamp((ev.clientY - rect.top) / rect.height),
        locked: false,
        occupantName: null
      });
      render();
    });

    addBtn.addEventListener("click", () => {
      if (spots.length >= DATA.maxSpots) return;
      spots.push({ label: "Spot " + (spots.length + 1), x: 0.5, y: 0.5, locked: false, occupantName: null });
      render();
    });

    resetBtn.addEventListener("click", () => {
      if (!DATA.builtinDefaults) return;
      const lockedCount = spots.reduce((max, s, i) => (s.locked ? i + 1 : max), 0);
      if (DATA.builtinDefaults.length < lockedCount) {
        showStatus("Move players off spots above #" + DATA.builtinDefaults.length + " before resetting.", true);
        return;
      }
      spots = DATA.builtinDefaults.map((d, i) => ({
        label: d.label,
        x: d.x,
        y: d.y,
        locked: Boolean(spots[i] && spots[i].locked),
        occupantName: spots[i] ? spots[i].occupantName : null
      }));
      statusEl.className = "status";
      render();
    });

    saveBtn.addEventListener("click", async () => {
      saveBtn.disabled = true;
      statusEl.className = "status";
      try {
        const res = await fetch("/api/editor/save", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            token: DATA.token,
            saveDefault: Boolean(saveDefaultChk.checked),
            spots: spots.map((s, i) => ({
              label: (s.label || "").trim() || ("Spot " + (i + 1)),
              x: s.x,
              y: s.y
            }))
          })
        });
        const body = await res.json().catch(() => ({ ok: false, error: "Unexpected error" }));
        if (!res.ok || !body.ok) {
          showStatus(body.error || "Save failed.", true);
        } else {
          showStatus(body.message || "Saved! Your Discord board is updating now — you can close this tab.", false);
        }
      } catch (e) {
        showStatus("Network error while saving. Please try again.", true);
      } finally {
        saveBtn.disabled = false;
      }
    });

    sizeStage();
    window.addEventListener("resize", sizeStage);
    render();
  </script>
</body>
</html>`;
}

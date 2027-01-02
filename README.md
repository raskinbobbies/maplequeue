# MapleQueue

Discord bot for **MapleStory Classic World** (Windia / Zenith) grinding map queues and platform rosters.

Runs serverless on **Cloudflare Workers + SQLite Durable Objects** using Discord **HTTP Interactions** and **Components V2** — no Gateway server and no external app.

## Features (v1)

- `/map open <map> <ch> [world] [platforms]` — Opens a live queue board in the current channel or thread (autocomplete for Classic World presets: `Perilous Descent III`, `Rotting Shaft II`, `Sleepy Dungeon III`, `Sleepy Dungeon IV`, `Dangerous Valley II`, or custom spots).
- `/map panel` — Posts a permanent sticky **Party Launcher** card in a dedicated queue channel; picking a map spawns a public thread with its own live queue board so multiple parties can run concurrently.
- `/map ign [name] [world]` (or click **Link Maple IGN** / **My IGN**) — Required before opening maps, joining queues, or managing parties. Links your exact MapleStory Classic World IGN via [ClassicRank](https://classicrank.com) so your in-game character name and portrait render across the minimap, spot cards, waitlist rail, and board roster.
- `/map close` — Ends the active map queue in the channel.
- **Leader-Only Roster + 5-Min Soft Claim** — Players join the FIFO waitlist; the Party Leader has three board controls: **Manage Players** (add in-game ClassicRank IGN guests, seated or queued for a spot with `q2`; seat, swap, or replace (the replaced player leaves the party); offer a spot to a waiter, even while it is still occupied, so they take over when they click **✓ Claim Spot**; queue for a spot, step off, pass Leader, remove), **Map Settings** (Pass Leader, Step Down, Edit Ch, **1-Click Visual Drag-and-Drop Pin Editor** with optional per-server defaults, ↓ Bump, and End Map), and **📌 Bump** (or **👑 Claim Leader** when vacant). Leadership is independent of seats and the queue, and follows a ✓ Verified IGN across Discord and Web. A seated player can also **+ Join Queue** for other platforms; claiming one moves them over, and **Leave** asks whether to drop only the request or the spot too.
- **Admin Claim Leader (`👑 Claim Leader`)** — Discord Admins/Mods can claim Party Leader directly from the board or **Map Settings**.
- **Room lifetime** — Boards close after 7 days without activity. A party leader or moderator can reopen a closed board for 24 hours. Viewing a board does not reset either timer.
- **Live HiDPI Map Card** — Renders a 2× HiDPI (`1080×900`, or `960×1040` for vertical shafts) PNG via `@resvg/resvg-wasm`: vector map architecture with avatars, IGN pills, Leader crown and verified ring directly on each spot, spot-specific waiter chips, pin-tracking zone bands on `Rotting Shaft II`, and a bottom Any-Spot queue dock (`#1`–`#5` + `+N`). Falls back cleanly to text-only if rendering fails.

## Map Schematics

`src/schematics.ts` holds the original vector geometry (walls, platforms, ropes, ladders, portals, theme) for every preset in normalized `0..1` coordinates; custom maps get a blueprint derived from their pins. When adding or redrawing a preset, follow `docs/MAP_REDRAW_GUIDE.md` in the `maplechat` repo so both projects stay in sync.

## Bundling Real Minimap PNGs (Optional, Private)

By default, presets render the built-in vector schematics so no extracted game binaries live in git. To bundle your private Classic World minimap PNGs before deploying:

```bash
npm run sync-assets -- /path/to/extracted/minimaps
# Reset back to clean schematic defaults before committing:
npm run sync-assets -- --reset
```

*(Note: `@resvg/resvg-wasm` renders inside the Durable Object — ~21–38 ms per card locally, well within Durable Objects' 30 s default CPU allowance, rather than the ingress HTTP Worker's 10 ms Free limit.)*

## Local Development

```bash
npm install
npm run typecheck
npm test
```

## Discord Setup

1. Create an app in the [Discord Developer Portal](https://discord.com/developers/applications).
2. Under **Bot**, copy the **Bot Token**. Under **General Information**, copy **Application ID** and **Public Key**.
3. Invite the bot to your guild with `bot` + `applications.commands` scopes and **View Channel**, **Send Messages**, **Create Public Threads**, **Send Messages in Threads**, **Read Message History**, and **Attach Files** permissions.
4. Set Worker secrets (`wrangler secret put DISCORD_PUBLIC_KEY`, `DISCORD_BOT_TOKEN`, `DISCORD_APPLICATION_ID`).
5. Register `/map` commands (pass `DISCORD_GUILD_ID` for instant guild testing):
   ```bash
   DISCORD_APPLICATION_ID=... DISCORD_BOT_TOKEN=... DISCORD_GUILD_ID=... npm run register
   ```
6. Point **Interactions Endpoint URL** to `https://queue.maplelounge.app/interactions` (or your Worker custom domain).

### Platform icons

On first use of each preset, the bot looks up its [application emojis](https://docs.discord.com/developers/resources/emoji#applicationowned-emoji) and creates missing `mq_*` icons using the existing bot token. It reuses matching names and never edits guild emojis. A failed lookup leaves platform labels and controls available. Custom maps keep the dividers without monster icons.

The platform pins in `src/platform-monsters.ts` use spawn locations from [Classic Maple Wiki](https://classicmaplewiki.com/maps/perilous-descent-iii/) and [MapleStory Classic](https://maplestory-classic.com/maps/perilous-descent-iii). The vector portraits in `src/monster-art.ts` render to transparent 128×128 PNGs. The bot registers them under `mq_v2_*` so existing messages can still use the original icons.

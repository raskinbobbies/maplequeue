# MapleQueue

Discord bot for **MapleStory Classic World** (Windia / Zenith) grinding map queues and platform rosters.

Runs serverless on **Cloudflare Workers + SQLite Durable Objects** using Discord **HTTP Interactions** and **Components V2** — no Gateway server, no external web app, and no IGN setup required.

## Features (v1)

- `/map open <map> <ch> [world] [platforms]` — Opens a live queue board in the current channel or thread (autocomplete for Classic World presets: `Perilous Descent III`, `Rotting Shaft II`, `Golem's Temple III`, `Golem's Temple IV`, `Dangerous Valley II`, or custom spots).
- `/map panel` — Posts a permanent sticky **Party Launcher** card in a dedicated queue channel; picking a map spawns a public thread with its own live queue board so multiple parties can run concurrently.
- `/map ign [name] [world]` (or click **Link Maple IGN** / **Set IGN**) — Links your exact MapleStory Classic World IGN via [ClassicRank](https://classicrank.com) so your in-game character portrait renders directly on the minimap, spot cards, and waitlist rail (automatically falls back to your Discord avatar if unlinked).
- `/map close` — Ends the active map queue in the channel.
- **Leader-Only Roster + 3-Min Soft Claim** — Players join the FIFO waitlist; the Party Leader offers spots (3-min auto-expiring `✓ Claim Spot` ping), force-seats, moves/swaps spots, removes no-shows, edits channel, or opens the **1-Click Visual Drag-and-Drop Pin Editor** (`Manage` → `Edit Spots`) with optional per-server saved defaults.
- **Maple Chat** — Ephemeral `<= 88`-character ASCII summary ready to paste in-game.
- **Manage (Leader / Mod)** — Remove no-shows, pass leadership, edit channel (Discord Modal), or end the map.
- **24h sliding expiry** — Durable Object alarm closes stale boards automatically.
- **Live Minimap PNG + Visual Waitlist Rail** — Renders a `640×360` Tactical Card PNG via `@resvg/resvg-wasm` with circular Discord avatars, Leader crown, auto-selected 2-column layout for tall shafts (`Rotting Shaft II`, `Perilous Descent III`), and a bottom Waitlist avatar rail (`#1`–`#5` + `5+`). Falls back cleanly to text-only if rendering fails.

## Bundling Real Minimap PNGs (Optional, Private)

By default, presets render clean built-in vector schematics so no extracted game binaries live in git. To bundle your private Classic World minimap PNGs before deploying:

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
6. Point **Interactions Endpoint URL** to `https://<your-worker>.workers.dev/interactions`.

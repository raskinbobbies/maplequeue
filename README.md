# MapleQueue

Discord bot for **MapleStory Classic World** (Windia / Zenith) grinding map queues and platform rosters.

Runs serverless on **Cloudflare Workers + SQLite Durable Objects** using Discord **HTTP Interactions** and **Components V2** — no Gateway server, no external web app, and no IGN setup required.

## Features (v1)

- `/map open <map> <ch> [world] [platforms]` — Opens a live queue board in the current channel or thread (autocomplete for Classic World presets like `Perilous Descent III`, `Rotting Shaft II`, `Himes`, `FoG`, `GS2`, `Coolies`, `Gobies`, `Skeles`, or custom comma-separated spots).
- `/map close` — Ends the active map queue in the channel.
- **1-click Join / Leave / Fill #1 / Take Spot** — FIFO waitlist (up to 25), automatic promotion `@mention` ping, and auto-passing leadership to the longest-seated member when the Leader leaves.
- **Maple Chat** — Ephemeral `<= 88`-character ASCII summary ready to paste in-game.
- **Manage (Leader / Mod)** — Remove no-shows, pass leadership, edit channel (Discord Modal), or end the map.
- **24h sliding expiry** — Durable Object alarm closes stale boards automatically.

## Local Development

```bash
npm install
npm run typecheck
npm test
```

## Discord Setup

1. Create an app in the [Discord Developer Portal](https://discord.com/developers/applications).
2. Under **Bot**, copy the **Bot Token**. Under **General Information**, copy **Application ID** and **Public Key**.
3. Invite the bot to your guild with `bot` + `applications.commands` scopes and **View Channel**, **Send Messages**, **Send Messages in Threads**, **Read Message History**, and **Attach Files** permissions.
4. Set Worker secrets (`wrangler secret put DISCORD_PUBLIC_KEY`, `DISCORD_BOT_TOKEN`, `DISCORD_APPLICATION_ID`).
5. Register `/map` commands (pass `DISCORD_GUILD_ID` for instant guild testing):
   ```bash
   DISCORD_APPLICATION_ID=... DISCORD_BOT_TOKEN=... DISCORD_GUILD_ID=... npm run register
   ```
6. Point **Interactions Endpoint URL** to `https://<your-worker>.workers.dev/interactions`.

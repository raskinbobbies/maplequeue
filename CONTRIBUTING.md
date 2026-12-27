# Contributing to MapleQueue

## Prerequisites

- **Node.js 22.6+** (or Node 24) — required for `--experimental-strip-types` in `scripts/`
- `npm ci` to install dependencies

## Branch & PR Workflow

- **Never push directly to `main`.** Merging to `main` automatically runs checks and deploys the live `maplequeue-bot` Cloudflare Worker via Cloudflare Workers Builds.
- **Never run `npm run deploy` from an unmerged branch** (the next merge to `main` will overwrite it). Use `npm run dev` / `npm run test:e2e` locally, or `npm run deploy:preview` (`wrangler versions upload`) for a preview URL.
- Always work on a feature/fix branch and open a Pull Request against `main`. Wait for review before merging.
- Keep PRs focused and verify `npm run typecheck` and `npm test` pass before opening a PR.

## Local Checks & Tests (No Secrets Needed)

```bash
npm ci
npm run typecheck
npm test
```

Unit tests cover state, formatting, rendering, web API, verification, and Durable Object behavior with no Cloudflare login or API keys required.

### Full-Stack Web + Queue E2E (Optional)

To run the full browser E2E suite against a local `wrangler dev` instance of `maplequeue`:

1. Clone `maplechat` and `maplequeue` as sibling folders (`../maplechat` and `../maplequeue`), or set `MAPLEQUEUE_DIR`.
2. Run `npm ci` in both repos.
3. Have Google Chrome and Playwright available (set `PLAYWRIGHT_MODULE` / `CHROME_PATH` if needed).
4. From `maplechat`, run:
   ```bash
   npm run test:e2e
   ```

Nothing reaches production — state lives in a temp directory and ClassicRank is stubbed on both sides.

## Testing Live Discord Interactions Locally (Optional)

Never use production Discord tokens locally or point the production Discord app at your machine. Instead:

1. Create your own free test app in the [Discord Developer Portal](https://discord.com/developers/applications) and invite it to a personal test Discord server (see [README.md](README.md#discord-setup)).
2. Copy `.dev.vars.example` to `.dev.vars` (gitignored) and fill in your **test** app's `DISCORD_APPLICATION_ID`, `DISCORD_PUBLIC_KEY`, and `DISCORD_BOT_TOKEN`.
3. Register slash commands on your test server:
   ```bash
   DISCORD_APPLICATION_ID=... DISCORD_BOT_TOKEN=... DISCORD_GUILD_ID=... npm run register
   ```
4. Start the local Worker and expose it with a tunnel:
   ```bash
   npm run dev
   cloudflared tunnel --url http://localhost:8787
   ```
5. Set your test Discord app's **Interactions Endpoint URL** to `https://<your-tunnel-url>/interactions`.

`CLASSICRANK_API_KEY` is optional locally; unit and E2E tests stub ClassicRank.

## Cross-Repo Sync Rules

- **Map presets & schematics:** Changes to `src/presets.ts` or `src/schematics.ts` must stay in sync with `maplechat/public/queue.js`. Follow `docs/MAP_REDRAW_GUIDE.md` in `maplechat` before adding or redrawing any grinding map preset.
- **Slash command changes:** Production slash command registration (`npm run register`) is run manually by the repo owner after a PR merges (production Discord credentials live only in Cloudflare Worker secrets).

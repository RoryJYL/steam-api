# steam-api

Cloudflare Worker that fetches Steam profile + achievement data and caches it in KV. Architecture mirrors the [playstation-network-api](https://github.com/rorytech/playstation-network-api) worker.

## Endpoints

- `GET /api/profile-summary` — Steam profile and perfect games. Query parameters cannot force a refresh.
- `GET /api/presence` — Steam presence, cached for five minutes.
- `GET /api/achievement-details/:appId` — full achievement details for one game.

## Administration

Open `/admin/docs` after signing in to Cloudflare Access. In Swagger UI, select **POST /admin/refresh** and use **Try it out** to refresh the profile and see the result. The request must come from the same origin. The schemas are served at `/admin/openapi.json` and `/admin/openapi.yaml`. ReDoc is disabled.

The self-hosted Access application **Steam API Admin** covers `/admin` and its descendants. It uses the **Cloudflare account members** policy and a 24-hour session. If you recreate it, set `ADMIN_ACCESS_AUD` in `wrangler.jsonc` to its new audience tag. Without a matching Access context the Worker denies access. Version URLs are disabled to prevent access to old handlers. The production `/api/*` routes remain public.

## Data flow

```
GetPlayerSummaries + GetOwnedGames (2 requests, parallel)
  → filter: has_community_visible_stats && playtime > 0
  → GetPlayerAchievements per game (rate limited, 300ms)
  → perfect game: earned == total > 0
  → incremental detail fetch (only new perfect games or earned count changed):
      GetSchemaForGame + GetGlobalAchievementPercentagesForApp + appdetails
  → merge + write KV
```

## Cache structure (KV)

- `steam:profile:data` — profile summary + perfect games
- `steam:achievements:{appId}` — achievement details per game
- `steam:perfect_games_index` — perfect game index with earned snapshot

Cron pre-warms every 6 hours.

Refresh strategy:

- Cron runs every six hours. Only the most recently played eligible games are checked for achievement updates.
- Public reads use the last snapshot regardless of age. An empty cache triggers an initial fetch.
- If a manual refresh fails, the endpoint returns 502 and preserves the previous snapshot.

## Setup

1. Create KV namespace and paste its id into `wrangler.jsonc`:

```bash
wrangler kv namespace create STEAM_CACHE
```

2. Set `STEAM_ID64` in `wrangler.jsonc` `vars` (it is public info, found in Steam client → Account details).

3. Set the API key as a secret:

```bash
wrangler secret put STEAM_API_KEY
```

Get a Steam Web API key for free at <https://steamcommunity.com/dev/apikey>.

4. Make sure the tracked profile is public:
   Profile → Edit Profile → Privacy Settings → Game details: Public.

5. Deploy:

```bash
wrangler deploy
```

## Local dev

```bash
pnpm install
# optional: put STEAM_API_KEY / STEAM_ID64 in .dev.vars
wrangler dev --kv STEAM_CACHE
```

Run `pnpm typecheck` after installing dependencies and whenever Wrangler bindings change. It generates the ignored `worker-configuration.d.ts` before running TypeScript. `src/global.d.ts` declares the API key type for checkouts without a local `.dev.vars`.

Run `pnpm test` with Node.js 24 to test the bundled Worker against mock platform responses and in-memory KV. No production credentials are required.

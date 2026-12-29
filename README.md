# steam-api

Cloudflare Worker that fetches Steam profile + achievement data and caches it in KV. Architecture mirrors the [playstation-network-api](https://github.com/rorytech/playstation-network-api) worker.

## Endpoints

- `GET /api/profile-summary` — Steam profile and perfect games. Query parameters cannot force a refresh.
- `GET /api/presence` — Steam presence, cached for five minutes. Only online players with explicit public visibility (`communityvisibilitystate === 3`) show a current game (title, image URL and playtime in minutes). Missing or restricted visibility returns offline with no game. Unavailable or stale snapshots return `null`.
- `GET /api/achievement-details/:appId` — full achievement details for one game in the published perfect-game list. Invalid IDs return 400. Missing or unpublished games return 404 even if historical detail keys remain in KV.

Public visibility follows the last successful profile refresh and KV propagation. After removing a game, verify the new profile and rebuild any prerendered blog pages. The profile and detail endpoints send `Cache-Control: no-store`.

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
- `steam:achievements:v5:{appId}` — achievement details per game
- `steam:perfect_games_index:v5` — perfect game index with earned snapshot

Cron pre-warms every 6 hours.

Refresh strategy:

- Cron runs every six hours. Only the most recently played eligible games are checked for achievement updates.
- Public reads use the last snapshot regardless of age. An empty cache triggers an initial fetch.
- If a manual refresh fails, the endpoint returns 502 and preserves the previous snapshot.

### Checking an imported library

A full import needs the per-app `progress` map (earned and total) in `steam:profile:data`. Each refresh checks the 30 most recently played candidates and carries forward previous progress for games still eligible. Summary totals or individual achievement detail keys alone cannot restore that map. Versioned detail keys are independent of the progress map.

After a successful refresh, the `Steam progress snapshot` log reports counts only. `retained` includes older games and failed checks with prior progress. `withoutProgress` includes games with stats but no achievements, so it cannot establish missing achievements by itself. `perfectWithoutDetails` tracks a separate detail-cache gap.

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

Run `pnpm test` with the Node.js 26 version pinned in [`.nvmrc`](./.nvmrc) to test the bundled Worker against mock platform responses and in-memory KV. No production credentials are required.

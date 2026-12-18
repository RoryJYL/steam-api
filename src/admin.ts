import { WorkerEntrypoint } from "cloudflare:workers";
import { getCachedProfile } from "./services/cache";
import { fetchSteamProfile } from "./services/steam";
import type { SteamProfileData } from "./types";

function summary(profile: SteamProfileData, refreshedAt: number) {
  const games = profile.perfectGames;
  return Response.json({
    refreshedAt,
    latestTitle: games[0]?.name ?? null,
    records: games.map((g) => [
      String(g.appId),
      g.completedAt,
      g.earnedAchievements,
    ]),
  });
}

// Only the GameAdmin service binding can reach this entrypoint.
export class GameAdmin extends WorkerEntrypoint<Env> {
  async fetch(request: Request) {
    const path = new URL(request.url).pathname;
    const { STEAM_CACHE, STEAM_API_KEY, STEAM_ID64 } = this.env;
    if (request.method === "GET" && path === "/summary") {
      const cache = await getCachedProfile(STEAM_CACHE);
      return cache ? summary(cache.data, cache.timestamp) : Response.json(null);
    }
    if (request.method !== "POST" || path !== "/refresh")
      return new Response(null, { status: 404 });
    if (!STEAM_API_KEY || !STEAM_ID64)
      return new Response(null, { status: 503 });
    const profile = await fetchSteamProfile(
      STEAM_CACHE,
      STEAM_API_KEY,
      STEAM_ID64,
    );
    return profile
      ? summary(profile, Date.now())
      : new Response(null, { status: 502 });
  }
}

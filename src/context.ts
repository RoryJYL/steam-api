import { WorkerEntrypoint } from "cloudflare:workers";
import { fetchAchievementProgress, fetchOwnedGames } from "./services/steam";

// Private service binding, separate from the blog's routes and cache.
export class GameContext extends WorkerEntrypoint<Env> {
  async fetch() {
    const { STEAM_API_KEY: key, STEAM_ID64: id } = this.env;
    const owned = await fetchOwnedGames(key, id);
    if (!owned.length) return new Response(null, { status: 503 });

    const games = owned.map((g) => ({
      id: String(g.appid),
      title: g.name || `Steam #${g.appid}`,
      seconds: Number.isFinite(g.playtime_forever)
        ? g.playtime_forever * 60
        : null,
      last: g.rtime_last_played * 1000 || null,
    }));
    const library = games.map(({ id, title }) => ({ id, title, kind: "入库" }));

    // Only check recently active titles. Keep the public full crawl independent.
    const recent = owned
      .filter(
        (g) =>
          g.has_community_visible_stats &&
          g.rtime_last_played * 1000 >= Date.now() - 3 * 86400000,
      )
      .sort((a, b) => b.rtime_last_played - a.rtime_last_played)
      .slice(0, 8);
    const { progressMap, failures } = await fetchAchievementProgress(
      key,
      id,
      recent,
    );
    const awards = recent.flatMap((g) => {
      const list = progressMap.get(g.appid);
      if (!list?.length) return [];
      const unlocked = list
        .filter((a) => a.achieved === 1)
        .map((a) => a.unlocktime * 1000);
      return [
        {
          id: String(g.appid),
          title: g.name || `Steam #${g.appid}`,
          earned: unlocked.length,
          total: list.length,
          unlocked,
          last: Math.max(0, ...unlocked) || null,
        },
      ];
    });
    return Response.json({
      games,
      library,
      awards,
      partialAwards: failures.size > 0,
    });
  }
}

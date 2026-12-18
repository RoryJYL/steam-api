import type { SteamProfileData } from "../types";

const CACHE_KEY = "steam:profile:data";

export interface GameProgressSnapshot {
  earned: number;
  total: number;
}

interface CachedData {
  data: SteamProfileData;
  timestamp: number;
  progress?: Record<string, GameProgressSnapshot>;
}

export function completionTime(times: number[], total: number) {
  if (
    !total ||
    times.length !== total ||
    !times.every((t) => t > 0 && Number.isFinite(t))
  )
    return null;
  return new Date(Math.max(...times)).toISOString();
}

export function orderPerfectGames(profile: SteamProfileData) {
  const games = profile.perfectGames ?? [];
  for (const game of games) {
    if (game.completedAt) continue;
    // Legacy snapshots only have per-achievement unlock times. Stale DLC
    // details with fewer achievements cannot establish a completion date.
    const details = game.achievementDetails?.achievements as
      | { achieved: boolean; unlockTime: string }[]
      | undefined;
    const times =
      details?.filter((a) => a.achieved).map((a) => Date.parse(a.unlockTime)) ??
      [];
    game.completedAt = completionTime(times, game.totalAchievements);
  }
  games.sort(
    (a, b) =>
      (b.completedAt ?? "").localeCompare(a.completedAt ?? "") ||
      a.appId - b.appId,
  );
  return profile;
}

export async function getCachedProfile(
  kv: KVNamespace,
): Promise<CachedData | null> {
  const cached = await kv.get<CachedData>(CACHE_KEY, "json");

  if (!cached) {
    return null;
  }

  orderPerfectGames(cached.data);
  return cached;
}

export async function setCachedProfile(
  kv: KVNamespace,
  data: SteamProfileData,
  progress: Record<string, GameProgressSnapshot>,
): Promise<void> {
  const cached: CachedData = {
    data,
    timestamp: Date.now(),
    progress,
  };

  await kv.put(CACHE_KEY, JSON.stringify(cached));
}

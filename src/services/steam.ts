import type { SteamProfileData } from "../types";
import { sleep } from "../utils/rate-limiter";
import {
  type AchievementDetails,
  getAchievementDetails,
  getPerfectGamesIndex,
  type PerfectGamesIndex,
  type SteamAchievementDetail,
  saveAchievementDetails,
  updatePerfectGamesIndex,
} from "./achievement-cache";
import {
  completionTime,
  type GameProgressSnapshot,
  getCachedProfile,
  orderPerfectGames,
  setCachedProfile,
} from "./cache";
import { saveGamesIndex } from "./games-index";

const API_BASE = "https://api.steampowered.com";

const APP_IMAGE_BASE = "https://cdn.cloudflare.steamstatic.com/steam/apps";

/**
 * 最后的赌注：社区逆向出来的旧 CDN 直拼路径（1920x620）。
 *
 * 不是任何 API 返回的东西，部分新游戏整个目录都没生成（One Way Tickets /
 * appid 4817620 同目录下 header、capsule 一样全 404）。只在
 * resolveHeaderImageUrl 也拿不到官方 assets 时才用。
 */
export function steamHeaderImageUrl(appId: number): string {
  return `${APP_IMAGE_BASE}/${appId}/library_hero.jpg`;
}

/** 头图解析结果缓存 30 天：Steam 换图时 hash 会变，旧 URL 也仍然有效 */
const HEADER_IMAGE_CACHE_TTL = 30 * 24 * 60 * 60;
const HEADER_IMAGE_CACHE_PREFIX = "steam:header-image:";

const STORE_BROWSE_URL =
  "https://api.steampowered.com/IStoreBrowseService/GetItems/v1/";
const STORE_ASSET_BASE =
  "https://shared.akamai.steamstatic.com/store_item_assets/";

/**
 * IStoreBrowseService 是 Steam 官方的商店条目服务（免 key），include_assets
 * 直接给出各种横幅图的带 hash 完整路径。这是拿大图的唯一正确来源：
 *
 * - appdetails 只给 header_image（460x215），放大到卡片上糊得没法看
 * - 旧 CDN 直拼路径对新游戏直接 404
 *
 * 注意 context 不能省：不带 context 时接口不返回 store_items。
 */
interface StoreBrowseAssets {
  asset_url_format?: string;
  library_hero?: string;
  library_hero_2x?: string;
  header_2x?: string;
  header?: string;
}

/**
 * presence 大卡（940 CSS px 宽 @DPR2 需要 1880 物理像素）必须上 2x：
 * 620 高的图裁成 16:9 只剩 1102px 宽，1x 放大 1.7 倍必糊。
 *
 * 这个解析只服务 presence。游戏缩略图走 fetchStoreHeaderImage，
 * 因为超宽幅的 library_hero 塞进 2.1:1 的卡片框里构图会毁。
 */
const HERO_IMAGE_FIELDS = [
  "library_hero_2x",
  "library_hero",
  "header_2x",
  "header",
] as const satisfies readonly (keyof StoreBrowseAssets)[];

async function fetchStoreAssets(
  appId: number,
): Promise<StoreBrowseAssets | null> {
  try {
    const input = {
      ids: [{ appid: appId }],
      context: { language: "english", country_code: "US" },
      data_request: { include_assets: true },
    };
    const response = await fetch(
      `${STORE_BROWSE_URL}?input_json=${encodeURIComponent(JSON.stringify(input))}`,
      { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) },
    );
    if (!response.ok) {
      return null;
    }
    const data = (await response.json()) as {
      response?: { store_items?: { assets?: StoreBrowseAssets }[] };
    };
    return data.response?.store_items?.[0]?.assets ?? null;
  } catch {
    console.error(`IStoreBrowseService failed for ${appId}`);
    return null;
  }
}

function buildAssetUrl(
  assets: StoreBrowseAssets,
  filename: string | undefined,
): string {
  if (!filename || !assets.asset_url_format) {
    return "";
  }
  // biome-ignore lint/suspicious/noTemplateCurlyInString: ${FILENAME} 是 Steam 返回的字面量占位符，不是模板
  return `${STORE_ASSET_BASE}${assets.asset_url_format.replace("${FILENAME}", filename)}`;
}

/**
 * 解析 presence 用的游戏头图 URL：走 IStoreBrowseService 的官方 assets。
 * 旧 CDN 直拼作最后兜底（调用方自己接 steamHeaderImageUrl）。
 *
 * 结果写 KV：presence 每 5 分钟刷新一次，不能每次都去问一遍商店服务。
 * 返回 null 表示确认无图（下架/锁区且旧路径也不存在）。
 */
export async function resolveHeaderImageUrl(
  kv: KVNamespace,
  appId: number,
): Promise<string | null> {
  const cacheKey = `${HEADER_IMAGE_CACHE_PREFIX}${appId}`;
  const cached = await kv.get(cacheKey);
  if (typeof cached === "string") {
    // 空串是「查过、确认没图」的墓碑，不能和未缓存混淆
    return cached || null;
  }

  const assets = await fetchStoreAssets(appId);
  const resolved = assets
    ? (HERO_IMAGE_FIELDS.map((field) =>
        buildAssetUrl(assets, assets[field]),
      ).find((url) => url) ?? "")
    : "";

  await kv.put(cacheKey, resolved, {
    expirationTtl: HEADER_IMAGE_CACHE_TTL,
  });

  return resolved || null;
}

// 成就图标统一用社区 assets 路径（新旧游戏均有效）
// 注意：schema 返回的 icon 可能是纯 hash，也可能是带旧版路径的完整 URL
// （旧路径 steamcommunity/public/images/apps 对部分新游戏是死链，
// 如 Servant of the Lake，社区页面实际用的是 community_assets 路径）
const ACHIEVEMENT_IMAGE_BASE =
  "https://shared.akamai.steamstatic.com/community_assets/images/apps";

const REQUEST_TIMEOUT_MS = 15000;
const RATE_LIMIT_MS = 300;

// 免费计划 Worker 每次调用最多 50 个子请求，装不下全部候选游戏。
// 成就只会在游玩时变化，所以每轮只抓最近玩过的前 N 个游戏，
// 其余沿用 KV 里的进度快照。预算：2(概况+游戏库) + N(首轮) + 失败重试 + 详情 ≈ 50
const REFRESH_BATCH_SIZE = 30;

/**
 * GetSchemaForGame 的 icon 字段可能是纯 hash，也可能是完整 URL，统一提取 hash
 * 走 community_assets 通用路径（旧版 steamcommunity 路径对部分新游戏是死链）
 */
function normalizeAchievementIconUrl(appId: number, icon: string): string {
  const hash = icon
    .split("/")
    .pop()
    ?.replace(/\.(jpg|png)$/, "");
  if (!hash) {
    return "";
  }
  return `${ACHIEVEMENT_IMAGE_BASE}/${appId}/${hash}.jpg`;
}

interface SteamPlayerSummary {
  steamid: string;
  personaname: string;
  avatarfull: string;
  profileurl: string;
}

interface SteamOwnedGame {
  appid: number;
  name: string;
  playtime_forever: number;
  has_community_visible_stats?: boolean;
  rtime_last_played: number;
}

interface SteamAchievementProgress {
  apiname: string;
  achieved: number;
  unlocktime: number;
}

interface SteamSchemaAchievement {
  name: string;
  displayName: string;
  description?: string;
  icon: string;
  icongray: string;
  hidden: number;
}

interface SteamGlobalPercent {
  name: string;
  // Steam 实际返回字符串，用 Number() 归一化
  percent: number | string;
}

interface PerfectGame {
  game: SteamOwnedGame;
  earned: number;
  total: number;
  progress: SteamAchievementProgress[];
}

export async function steamApi<T>(
  apiKey: string,
  path: string,
  params: Record<string, string>,
): Promise<T> {
  const search = new URLSearchParams({ key: apiKey, ...params });
  const url = `${API_BASE}${path}?${search.toString()}`;

  // Steam API 经常瞬时抽风（连接被重置/429/5xx），统一重试最多 3 次
  let lastError = "";
  for (let attempt = 1; attempt <= 3; attempt++) {
    if (attempt > 1) {
      await sleep(1000 * (attempt - 1));
    }

    let response: Response;
    try {
      response = await fetch(url, {
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      // Fetch errors may include the URL and its API key.
      lastError =
        error instanceof Error && error.name === "TimeoutError"
          ? "timeout"
          : "network error";
      continue;
    }

    if (response.ok) {
      try {
        return (await response.json()) as T;
      } catch {
        throw new Error(`Steam API ${path} returned invalid JSON`);
      }
    }
    lastError = `HTTP ${response.status}`;
    try {
      await response.body?.cancel();
    } catch {
      // A stream error may include the full URL. Retry based on HTTP status.
    }
    if (
      response.status !== 408 &&
      response.status !== 429 &&
      response.status < 500
    )
      break;
  }

  throw new Error(`Steam API ${path} failed: ${lastError}`);
}

/**
 * 从商店 API 获取 header_image（460x215，带游戏标题艺术）。
 *
 * 缩略图必须用这个，不能用 library_hero：后者是 3.1:1 的超宽场景图，
 * 塞进卡片 2.1:1 的框里两侧被裁掉，构图全毁、也看不出是哪个游戏。
 * header_image 本来就是商店横版封面，比例贴合且带标题。
 * 无商店页（下架/锁区）时返回空串，调用方回退到 hero 图。
 */
async function fetchStoreHeaderImage(appId: number): Promise<string> {
  try {
    const response = await fetch(
      `https://store.steampowered.com/api/appdetails?appids=${appId}&filters=basic`,
      { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) },
    );
    if (!response.ok) {
      return "";
    }
    const data = (await response.json()) as Record<
      string,
      { success: boolean; data?: { header_image?: string } }
    >;
    const entry = data[String(appId)];
    if (!entry?.success) {
      return "";
    }
    return entry.data?.header_image ?? "";
  } catch {
    console.error(`appdetails failed for ${appId}`);
    return "";
  }
}

/**
 * 获取候选游戏的全成就状态，逐游戏限流请求
 */
export async function fetchAchievementProgress(
  apiKey: string,
  steamId: string,
  candidates: SteamOwnedGame[],
): Promise<{
  progressMap: Map<number, SteamAchievementProgress[]>;
  failures: Set<number>;
}> {
  const progressMap = new Map<number, SteamAchievementProgress[]>();
  const failures = new Set<number>();

  for (let i = 0; i < candidates.length; i++) {
    const game = candidates[i];
    try {
      const stats = await steamApi<{
        playerstats: { achievements?: SteamAchievementProgress[] };
      }>(apiKey, "/ISteamUserStats/GetPlayerAchievements/v0001/", {
        steamid: steamId,
        appid: String(game.appid),
        l: "schinese",
      });
      if (stats.playerstats?.achievements?.length) {
        progressMap.set(game.appid, stats.playerstats.achievements);
      }
    } catch (error) {
      // 单个游戏失败（无成就/私有）不影响整体，跳过
      failures.add(game.appid);
      console.error(`GetPlayerAchievements failed for ${game.appid}:`, error);
    }
    if (i < candidates.length - 1) {
      await sleep(RATE_LIMIT_MS);
    }
  }

  console.log(
    `成就进度获取完成: ${progressMap.size}/${candidates.length} 个游戏成功` +
      (failures.size > 0 ? `, ${failures.size} 个失败(保留旧数据)` : ""),
  );

  return { progressMap, failures };
}

/**
 * 增量更新新全成就游戏的成就详情
 *
 * 需要抓详情的两种情况：
 * 1. 不在索引里（新全成就游戏）
 * 2. 索引快照的 earned 数与当前不同（DLC 新增成就后重新全成就）
 */
async function updateNewPerfectGameDetails(
  kv: KVNamespace,
  apiKey: string,
  perfectGames: PerfectGame[],
  index: PerfectGamesIndex,
): Promise<Map<number, AchievementDetails>> {
  const fresh = new Map<number, AchievementDetails>();
  const existing = new Map(index.games.map((g) => [g.appId, g]));
  const toFetch = perfectGames.filter(({ game, earned, progress }) => {
    if (progress.length === 0) {
      // 进度来自旧快照（本次抓取失败），没有成就列表可组装详情，跳过
      return false;
    }
    const entry = existing.get(game.appid);
    return !entry || entry.earnedAchievements !== earned;
  });

  if (toFetch.length === 0) {
    return fresh;
  }

  console.log(`发现 ${toFetch.length} 个需要更新成就详情的全成就游戏...`);

  for (let i = 0; i < toFetch.length; i++) {
    const { game, progress } = toFetch[i];
    try {
      console.log(`正在获取 ${game.name} 的成就详情...`);

      const [schema, percentages, headerImageUrl] = await Promise.all([
        steamApi<{
          game: {
            availableGameStats?: { achievements?: SteamSchemaAchievement[] };
          };
        }>(apiKey, "/ISteamUserStats/GetSchemaForGame/v0002/", {
          appid: String(game.appid),
          l: "schinese",
        }),
        steamApi<{
          achievementpercentages: { achievements: SteamGlobalPercent[] };
        }>(
          apiKey,
          "/ISteamUserStats/GetGlobalAchievementPercentagesForApp/v0002/",
          {
            gameid: String(game.appid),
          },
        ),
        fetchStoreHeaderImage(game.appid),
      ]);

      const schemaAchievements =
        schema.game.availableGameStats?.achievements ?? [];
      const percentMap = new Map(
        percentages.achievementpercentages.achievements.map((a) => [
          a.name,
          a.percent,
        ]),
      );
      const progressMap = new Map(progress.map((p) => [p.apiname, p]));

      const achievements: SteamAchievementDetail[] = schemaAchievements.map(
        (schemaAchievement) => {
          const playerStats = progressMap.get(schemaAchievement.name);
          const achieved = playerStats?.achieved === 1;
          return {
            name: schemaAchievement.name,
            displayName: schemaAchievement.displayName,
            description: schemaAchievement.description ?? "",
            iconUrl: normalizeAchievementIconUrl(
              game.appid,
              schemaAchievement.icon,
            ),
            iconGrayUrl: normalizeAchievementIconUrl(
              game.appid,
              schemaAchievement.icongray,
            ),
            hidden: schemaAchievement.hidden === 1,
            achieved,
            unlockTime:
              achieved && playerStats?.unlocktime
                ? new Date(playerStats.unlocktime * 1000).toISOString()
                : "",
            percent: Number(percentMap.get(schemaAchievement.name) ?? 0),
          };
        },
      );

      const details: AchievementDetails = {
        headerImageUrl,
        achievements,
        updatedAt: new Date().toISOString(),
      };

      await saveAchievementDetails(kv, game.appid, details);
      fresh.set(game.appid, details);

      if (i < toFetch.length - 1) {
        await sleep(RATE_LIMIT_MS);
      }
    } catch (error) {
      console.error(`获取 ${game.name} 详情失败:`, error);
    }
  }

  await updatePerfectGamesIndex(
    kv,
    // A failed fetch must not prevent retries on subsequent refreshes.
    perfectGames
      .filter(
        ({ game, earned }) =>
          fresh.has(game.appid) ||
          existing.get(game.appid)?.earnedAchievements === earned,
      )
      .map(({ game, earned, total }) => ({
        appId: game.appid,
        name: game.name,
        earnedAchievements: earned,
        totalAchievements: total,
      })),
  );
  return fresh;
}

export async function fetchOwnedGames(apiKey: string, steamId: string) {
  const result = await steamApi<{ response: { games: SteamOwnedGame[] } }>(
    apiKey,
    "/IPlayerService/GetOwnedGames/v0001/",
    {
      steamid: steamId,
      include_appinfo: "1",
      include_played_free_games: "1",
      format: "json",
    },
  );
  return result.response.games ?? [];
}

export async function fetchSteamProfile(
  kv: KVNamespace,
  apiKey: string,
  steamId: string,
): Promise<SteamProfileData | null> {
  const previous = await getCachedProfile(kv);

  const [summaryResponse, games] = await Promise.all([
    steamApi<{ response: { players: SteamPlayerSummary[] } }>(
      apiKey,
      "/ISteamUser/GetPlayerSummaries/v0002/",
      { steamids: steamId },
    ),
    fetchOwnedGames(apiKey, steamId),
  ]);

  const player = summaryResponse.response.players[0];
  if (!player) {
    throw new Error("Steam profile not found, is the profile public?");
  }

  // presence 端点只拿得到 appid，靠这份索引补游戏名和总时长（已玩的才有意义）
  // 拿不到游戏库时不写：宁可留着旧索引，也不要把它清空
  if (games.length > 0) {
    await saveGamesIndex(
      kv,
      Object.fromEntries(
        games
          .filter(
            (game) =>
              game.name &&
              (game.playtime_forever > 0 || game.rtime_last_played > 0),
          )
          .map((game) => [
            String(game.appid),
            { name: game.name, playtimeMinutes: game.playtime_forever },
          ]),
      ),
    );
  }

  // 有可见统计（成就）且玩过的游戏才是候选
  const candidates = games.filter(
    (g) => g.has_community_visible_stats && g.playtime_forever > 0,
  );

  // 只抓最近玩过的一批游戏，其余沿用旧快照
  const freshWindow = [...candidates]
    .sort((a, b) => b.rtime_last_played - a.rtime_last_played)
    .slice(0, REFRESH_BATCH_SIZE);

  const { progressMap } = await fetchAchievementProgress(
    apiKey,
    steamId,
    freshWindow,
  );

  // Test actual upstream results before merging in previous progress.
  if (!progressMap.size) {
    if (previous) return null;
    throw new Error("No achievement progress returned");
  }

  // 以旧快照为底：不在刷新窗口内的游戏保留上次数据，
  // 窗口内抓取失败的也保留旧数据——刷新永远不会让缓存比之前更差
  const merged = new Map<
    number,
    { earned: number; total: number; progress: SteamAchievementProgress[] }
  >();
  for (const game of candidates) {
    const last = previous?.progress?.[game.appid];
    if (last) {
      merged.set(game.appid, {
        earned: last.earned,
        total: last.total,
        progress: [],
      });
    }
  }
  for (const game of freshWindow) {
    const fresh = progressMap.get(game.appid);
    if (fresh) {
      merged.set(game.appid, {
        earned: fresh.filter((p) => p.achieved === 1).length,
        total: fresh.length,
        progress: fresh,
      });
    }
  }

  // 全成就判定：earned == total > 0
  const perfectGames: PerfectGame[] = candidates
    .flatMap((game) => {
      const stats = merged.get(game.appid);
      return stats
        ? [
            {
              game,
              earned: stats.earned,
              total: stats.total,
              progress: stats.progress,
            },
          ]
        : [];
    })
    .filter(({ earned, total }) => earned === total && total > 0);

  const index = await getPerfectGamesIndex(kv);
  const freshDetails = await updateNewPerfectGameDetails(
    kv,
    apiKey,
    perfectGames,
    index,
  );

  // Newly written KV values may still be stale when read back.
  const perfectGamesWithDetails = await Promise.all(
    perfectGames.map(async ({ game, earned, total, progress }) => {
      const details =
        freshDetails.get(game.appid) ??
        (await getAchievementDetails(kv, game.appid));
      const prior = previous?.data.perfectGames?.find(
        (g) => g.appId === game.appid,
      );
      const completedAt = progress.length
        ? completionTime(
            progress.map((a) => a.unlocktime * 1000),
            total,
          )
        : prior?.completedAt;
      return {
        appId: game.appid,
        completedAt,
        name: game.name,
        iconUrl:
          details?.headerImageUrl ||
          (await resolveHeaderImageUrl(kv, game.appid)) ||
          steamHeaderImageUrl(game.appid),
        playtimeMinutes: game.playtime_forever,
        lastPlayed: game.rtime_last_played
          ? new Date(game.rtime_last_played * 1000).toISOString()
          : "",
        earnedAchievements: earned,
        totalAchievements: total,
        achievementDetails: details
          ? {
              achievements: details.achievements.filter((a) => a.achieved),
              updatedAt: details.updatedAt,
            }
          : undefined,
      };
    }),
  );

  const totalAchievements = [...merged.values()].reduce(
    (sum, { earned }) => sum + earned,
    0,
  );

  const progressSnapshot: Record<string, GameProgressSnapshot> = {};
  for (const [appId, { earned, total }] of merged) {
    progressSnapshot[appId] = { earned, total };
  }

  const profile = orderPerfectGames({
    steamId: player.steamid,
    personaName: player.personaname,
    avatarUrl: player.avatarfull,
    profileUrl: player.profileurl,
    totalAchievements,
    perfectGames: perfectGamesWithDetails,
  });
  await setCachedProfile(kv, profile, progressSnapshot);
  // Some eligible games have stats but no achievements. Missing progress
  // is a diagnostic count, not a claim that these games require backfill.
  console.log("Steam progress snapshot", {
    candidates: candidates.length,
    checked: freshWindow.length,
    fresh: progressMap.size,
    retained: merged.size - progressMap.size,
    withoutProgress: candidates.length - merged.size,
    perfectWithoutDetails: perfectGamesWithDetails.filter(
      (g) => !g.achievementDetails,
    ).length,
  });
  return profile;
}

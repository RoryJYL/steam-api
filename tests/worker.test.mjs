import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

// Exercise the Wrangler bundle. The named GameContext binding isn't used over HTTP.
registerHooks({
  resolve(name, context, next) {
    if (name === "cloudflare:workers") {
      return next(
        "data:text/javascript,export class WorkerEntrypoint {}",
        context,
      );
    }
    return next(name, context);
  },
});
globalThis.self = { fetch: (...args) => globalThis.fetch(...args) };
const { default: worker, GameAdmin } = await import(
  "../.wrangler/test-build/index.js"
);

const origin = "https://api.test";
const owner = { aud: "game-admin" };
const blog = "https://blog.example.org";

function fixture(t) {
  const entries = new Map();
  const kv = {
    async get(key) {
      return entries.get(key) ?? null;
    },
    async put(key, value) {
      entries.set(key, JSON.parse(value));
    },
  };
  const env = {
    ADMIN_ACCESS_AUD: owner.aud,
    ALLOWED_DOMAINS: "example.org",
    STEAM_CACHE: kv,
    STEAM_ID64: "1",
    STEAM_API_KEY: "mock",
  };
  const upstream = t.mock.method(globalThis, "fetch", async () => {
    throw new Error("Unexpected external request");
  });
  function request(path, access, init) {
    return worker.fetch(new Request(origin + path, init), env, { access });
  }
  function refresh(access, source) {
    return request("/admin/refresh", access, {
      method: "POST",
      headers: source ? { Origin: source } : {},
    });
  }
  return { entries, env, upstream, request, refresh };
}

test("the old docs are gone and admin requires the correct Access application", async (t) => {
  const { env, request, refresh, upstream } = fixture(t);
  for (const path of ["/admin", "/admin/"]) {
    assert.equal((await request(path)).status, 403);
    const redirect = await request(path, owner);
    assert.equal(redirect.headers.get("Location"), "/admin/docs");
  }
  for (const path of [
    "/",
    "/redocs",
    "/docs",
    "/openapi.json",
    "/openapi.yaml",
  ]) {
    assert.equal((await request(path)).status, 404, path);
  }
  for (const path of [
    "/admin/docs",
    "/admin/openapi.json",
    "/admin/openapi.yaml",
  ]) {
    const res = await request(path, undefined, {
      headers: { "Cf-Access-Jwt-Assertion": "fake" },
    });
    assert.equal(res.status, 403);
    assert.equal((await request(path, { aud: "other" })).status, 403);
    const ok = await request(path, owner);
    assert.equal(ok.status, 200);
    assert.match(ok.headers.get("Cache-Control"), /no-store/);
  }
  const docs = await request("/admin/docs", owner);
  assert.match(await docs.text(), /\/admin\/openapi\.json/);
  const { paths } = await (await request("/admin/openapi.json", owner)).json();
  assert.ok(paths["/admin/refresh"].post);
  assert.equal(paths["/api/profile-summary"].get.parameters?.length ?? 0, 0);
  assert.equal((await request("/admin/refresh", owner)).status, 404);
  assert.equal((await refresh(undefined, origin)).status, 403);
  assert.equal((await refresh({ aud: "other" }, origin)).status, 403);
  assert.equal((await refresh(owner, blog)).status, 403);
  assert.equal((await refresh(owner)).status, 403);
  env.ADMIN_ACCESS_AUD = "";
  assert.equal((await refresh(owner, origin)).status, 403);
  assert.equal(upstream.mock.callCount(), 0);
});

test("blog reads remain public and refresh=true cannot bypass the cache", async (t) => {
  const { entries, request, upstream } = fixture(t);
  const timestamp = Date.now();
  entries.set("steam:profile:data", { timestamp, data: { name: "cached" } });
  entries.set("steam:presence:snapshot", { data: null, fetchedAt: timestamp });
  entries.set("steam:achievements:v5:1", { achievements: [] });
  for (const path of [
    "/api/profile-summary",
    "/api/profile-summary?refresh=true",
    "/api/presence",
    "/api/achievement-details/1",
  ]) {
    const res = await request(path, undefined, { headers: { Origin: blog } });
    assert.equal(res.status, 200, path);
    assert.equal(res.headers.get("Access-Control-Allow-Origin"), blog);
    if (path.includes("profile-summary"))
      assert.deepEqual(await res.json(), { name: "cached" });
  }
  assert.equal(upstream.mock.callCount(), 0);
});

test("admin refresh returns the new profile and writes it to KV", async (t) => {
  const { entries, upstream, refresh } = fixture(t);
  entries.set("steam:profile:data", {
    timestamp: Date.now(),
    data: { personaName: "old" },
  });
  upstream.mock.mockImplementation(async () =>
    Response.json({
      response: {
        players: [
          {
            steamid: "1",
            personaname: "new",
            avatarfull: "x",
            profileurl: "y",
          },
        ],
        games: [
          {
            appid: 1,
            name: "sample",
            playtime_forever: 5,
            has_community_visible_stats: true,
            rtime_last_played: 200,
          },
        ],
      },
      playerstats: { achievements: [{ achieved: 0 }] },
    }),
  );
  const res = await refresh(owner, origin);
  assert.equal(res.status, 200);
  assert.equal((await res.json()).personaName, "new");
  assert.equal(entries.get("steam:profile:data").data.personaName, "new");
});

test("keeping an old snapshot does not report a successful manual refresh", async (t) => {
  const { entries, upstream, refresh } = fixture(t);
  entries.set("steam:profile:data", {
    timestamp: 1,
    data: { personaName: "old" },
  });
  upstream.mock.mockImplementation(async () =>
    Response.json({ response: { players: [{}], games: [] } }),
  );
  assert.equal((await refresh(owner, origin)).status, 502);
  assert.equal(entries.get("steam:profile:data").timestamp, 1);
});

function gameAdmin(env) {
  const entry = Object.assign(new GameAdmin(), { env });
  return (path, method = "GET") =>
    entry.fetch(new Request(`https://game.internal${path}`, { method }));
}

test("GameAdmin is private, reads without fetching, and rejects GET refresh", async (t) => {
  const { env, request, upstream } = fixture(t);
  const admin = gameAdmin(env);
  assert.equal(await (await admin("/summary")).json(), null);
  assert.equal((await admin("/refresh")).status, 404);
  assert.equal((await request("/summary")).status, 404);
  assert.equal(
    (await request("/refresh", owner, { method: "POST" })).status,
    404,
  );
  assert.equal(upstream.mock.callCount(), 0);
});

test("prior progress cannot turn an empty upstream result into a successful refresh", async (t) => {
  const { entries, env, upstream, refresh } = fixture(t);
  entries.set("steam:profile:data", {
    timestamp: 1,
    data: { perfectGames: [] },
    progress: { 1: { earned: 1, total: 2 } },
  });
  upstream.mock.mockImplementation(async () =>
    Response.json({
      response: {
        players: [{}],
        games: [
          {
            appid: 1,
            name: "sample",
            playtime_forever: 5,
            has_community_visible_stats: true,
            rtime_last_played: 200,
          },
        ],
      },
      playerstats: { achievements: [] },
    }),
  );
  assert.equal((await refresh(owner, origin)).status, 502);
  assert.equal((await gameAdmin(env)("/refresh", "POST")).status, 502);
  assert.equal(entries.get("steam:profile:data").timestamp, 1);
});

test("legacy cache orders by last unlock, not last played, incomplete details sort last", async (t) => {
  const { entries, request, env } = fixture(t);
  function game(appId, times) {
    return {
      appId,
      name: `game${appId}`,
      lastPlayed: "2026-10-10",
      earnedAchievements: 2,
      totalAchievements: 2,
      achievementDetails: {
        achievements: times.map((unlockTime) => ({
          achieved: true,
          unlockTime,
        })),
      },
    };
  }
  const a = "2026-01-02T12:00:00.000Z",
    b = "2026-01-03T12:00:00.000Z";
  entries.set("steam:profile:data", {
    timestamp: 1,
    data: {
      perfectGames: [
        game(1, [b]),
        game(2, [a, a]),
        game(3, [b, a]),
        game(4, [a, "1970-01-01T00:00:00.000Z"]),
      ],
    },
  });
  const data = await (await gameAdmin(env)("/summary")).json();
  assert.deepEqual(data, {
    refreshedAt: 1,
    latestTitle: "game3",
    records: [
      ["3", b, 2],
      ["2", a, 2],
      ["1", null, 2],
      ["4", null, 2],
    ],
  });
  const { perfectGames } = await (await request("/api/profile-summary")).json();
  assert.deepEqual(
    perfectGames.map((g) => g.appId),
    [3, 2, 1, 4],
  );
});

test("fresh progress dates completion even before details are available", async (t) => {
  const { entries, env, upstream } = fixture(t);
  entries.set("steam:perfect_games_index:v5", {
    games: [{ appId: 7, earnedAchievements: 2 }],
  });
  entries.set("steam:header-image:7", "x");
  upstream.mock.mockImplementation(async () =>
    Response.json({
      response: {
        players: [{}],
        games: [
          {
            appid: 7,
            name: "sample",
            playtime_forever: 5,
            has_community_visible_stats: true,
            rtime_last_played: 100,
          },
        ],
      },
      playerstats: {
        achievements: [
          { achieved: 1, unlocktime: 1780000000 },
          { achieved: 1, unlocktime: 100 },
        ],
      },
    }),
  );
  const data = await (await gameAdmin(env)("/refresh", "POST")).json();
  assert.deepEqual(data.records, [
    ["7", new Date(1780000000000).toISOString(), 2],
  ]);
});

test("a failed details refresh stays retryable and a successful retry bypasses stale KV reads", async (t) => {
  const { env, entries, upstream } = fixture(t);
  const admin = gameAdmin(env);
  let allowDetails = false;
  entries.set("steam:header-image:7", "x");
  upstream.mock.mockImplementation(async () =>
    Response.json({
      response: {
        players: [{}],
        games: [
          {
            appid: 7,
            name: "sample",
            playtime_forever: 5,
            has_community_visible_stats: true,
            rtime_last_played: 100,
          },
        ],
      },
      playerstats: {
        achievements: [{ apiname: "a", achieved: 1, unlocktime: 1780000000 }],
      },
      game: allowDetails
        ? {
            availableGameStats: {
              achievements: [{ name: "a", icon: "a", icongray: "b" }],
            },
          }
        : undefined,
      achievementpercentages: { achievements: [] },
    }),
  );
  t.mock.method(console, "error", () => {});
  const get = env.STEAM_CACHE.get;
  env.STEAM_CACHE.get = (key) =>
    key === "steam:achievements:v5:7" ? null : get(key);
  await admin("/refresh", "POST");
  assert.deepEqual(entries.get("steam:perfect_games_index:v5").games, []);
  allowDetails = true;
  await admin("/refresh", "POST");
  const game = entries.get("steam:profile:data").data.perfectGames[0];
  assert.equal(
    game.achievementDetails.achievements[0].unlockTime,
    game.completedAt,
  );
  assert.equal(entries.get("steam:perfect_games_index:v5").games.length, 1);
});

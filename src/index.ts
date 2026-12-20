import { fromHono } from "chanfana";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { AchievementDetailsGet } from "./endpoints/achievement-details";
import { SteamPresenceGet } from "./endpoints/presence";
import {
  SteamProfileGet,
  SteamProfileRefresh,
} from "./endpoints/steam-profile";
import { fetchSteamProfile } from "./services/steam";

const app = new Hono<{ Bindings: Env }>();

// CORS only applies to the public blog API.
app.use(
  "/api/*",
  cors({
    origin: (origin, c) => {
      const allowedDomainsRaw: string = c.env.ALLOWED_DOMAINS || "";
      if (allowedDomainsRaw.trim() === "*") {
        return "*";
      }

      const allowedDomains = allowedDomainsRaw
        .split(",")
        .map((d) => d.trim())
        .filter((d) => d.length > 0);

      if (allowedDomains.length === 0 || !origin) {
        return "";
      }

      // 按 host 匹配：用 origin.includes(domain) 的话，
      // `https://rorytech.com.evil.io` 也能过——白名单变成了子串搜索。
      // 保留子域能力（`rorytech.com` 匹配 `blog.rorytech.com`），但要求在点号边界上。
      let host: string;
      try {
        host = new URL(origin).host;
      } catch {
        return "";
      }

      const isAllowed = allowedDomains.some(
        (domain) => host === domain || host.endsWith(`.${domain}`),
      );

      return isAllowed ? origin : "";
    },
    allowMethods: ["GET", "OPTIONS"],
    allowHeaders: ["Content-Type"],
    maxAge: 86400,
  }),
);

app.use("/admin/*", async (c, next) => {
  c.header("Cache-Control", "private, no-store");
  // Only trust the runtime's Access context, including on alternate hostnames.
  const { access } = c.executionCtx as ExecutionContext;
  if (!access?.aud || access.aud !== c.env.ADMIN_ACCESS_AUD) {
    return c.json({ error: "Access denied" }, 403);
  }
  if (
    c.req.method === "POST" &&
    c.req.header("Origin") !== new URL(c.req.url).origin
  ) {
    return c.json({ error: "Same-origin request required" }, 403);
  }
  await next();
  // Chanfana returns its own Response for the docs and schemas.
  c.header("Cache-Control", "private, no-store");
});

app.get("/admin", (c) => c.redirect("/admin/docs"));
app.get("/admin/", (c) => c.redirect("/admin/docs"));

const openapi = fromHono(app, {
  docs_url: "/admin/docs",
  openapi_url: "/admin/openapi.json",
  redoc_url: null,
});

openapi.post("/admin/refresh", SteamProfileRefresh);
openapi.get("/api/profile-summary", SteamProfileGet);
openapi.get("/api/presence", SteamPresenceGet);
openapi.get("/api/achievement-details/:appId", AchievementDetailsGet);

export default {
  fetch: app.fetch,
  async scheduled(
    _event: ScheduledEvent,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<void> {
    ctx.waitUntil(
      (async () => {
        try {
          const profile = await fetchSteamProfile(
            env.STEAM_CACHE,
            env.STEAM_API_KEY,
            env.STEAM_ID64,
          );
          if (!profile)
            throw new Error("Steam refresh returned no fresh progress");
        } catch (error) {
          console.error("Scheduled refresh failed", error);
          throw error;
        }
      })(),
    );
  },
};

export { GameAdmin } from "./admin";
export { GameContext } from "./context";

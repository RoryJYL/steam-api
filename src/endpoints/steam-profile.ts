import { OpenAPIRoute } from "chanfana";
import { getCachedProfile } from "../services/cache";
import { fetchSteamProfile } from "../services/steam";
import { type AppContext, SteamProfile } from "../types";

const responses = {
  "200": {
    description: "Steam profile data",
    content: { "application/json": { schema: SteamProfile } },
  },
  "502": { description: "Steam profile unavailable" },
};

export class SteamProfileGet extends OpenAPIRoute {
  schema = {
    tags: ["Steam"],
    summary: "Get Steam profile with achievement statistics",
    responses,
  };

  async handle(c: AppContext) {
    c.header("Cache-Control", "no-store");
    const cached = await getCachedProfile(c.env.STEAM_CACHE);
    if (cached) return c.json(cached.data);
    return refresh(c);
  }
}

export class SteamProfileRefresh extends OpenAPIRoute {
  schema = {
    tags: ["Admin"],
    summary: "Refresh the cached Steam profile",
    responses,
  };

  handle(c: AppContext) {
    return refresh(c);
  }
}

async function refresh(c: AppContext) {
  const { STEAM_API_KEY, STEAM_ID64, STEAM_CACHE } = c.env;
  if (!STEAM_API_KEY || !STEAM_ID64) {
    return c.json({ error: "Steam credentials not configured" }, 500);
  }
  try {
    const profile = await fetchSteamProfile(
      STEAM_CACHE,
      STEAM_API_KEY,
      STEAM_ID64,
    );
    if (profile) return c.json(profile);
  } catch (error) {
    console.error("Failed to fetch Steam profile", error);
  }
  return c.json({ error: "Failed to fetch Steam profile" }, 502);
}

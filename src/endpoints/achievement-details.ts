import { OpenAPIRoute } from "chanfana";
import { z } from "zod";
import { getAchievementDetails } from "../services/achievement-cache";
import { getCachedProfile } from "../services/cache";
import type { AppContext } from "../types";

const idSchema = z
  .string()
  .regex(/^[1-9][0-9]{0,9}$/)
  .refine((id) => Number(id) <= 0xffffffff);

export class AchievementDetailsGet extends OpenAPIRoute {
  schema = {
    tags: ["Steam Achievement"],
    summary: "Get detailed achievement information for a specific game",
    request: {
      params: z.object({
        appId: idSchema,
      }),
    },
    responses: {
      "400": { description: "Invalid game identifier" },
      "200": {
        description: "Achievement details retrieved successfully",
        content: {
          "application/json": {
            schema: z.object({
              achievements: z
                .any()
                .describe("Full achievement data from Steam API"),
              updatedAt: z.string(),
            }),
          },
        },
      },
      "404": {
        description: "Achievement details not found",
        content: {
          "application/json": {
            schema: z.object({
              error: z.string(),
            }),
          },
        },
      },
    },
  };

  async handle(c: AppContext) {
    c.header("Cache-Control", "no-store");
    const id = idSchema.safeParse(c.req.param("appId"));
    if (!id.success) return c.json({ error: "Invalid game identifier" }, 400);

    // The published profile controls visibility. Detail caches and sync indexes
    // can outlive a game or be updated independently of the profile.
    const kv = c.env.STEAM_CACHE;
    const profile = await getCachedProfile(kv);
    const appId = Number(id.data);
    const game = profile?.data.perfectGames?.find((g) => g.appId === appId);
    if (!game) return c.json({ error: "Details not found" }, 404);
    const details = await getAchievementDetails(kv, appId);
    if (!details) return c.json({ error: "Details not found" }, 404);
    return c.json(details);
  }
}

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { pool } from "@workspace/db";

const identity = vi.hoisted(() => ({ guestId: "" }));

vi.mock("../lib/playerAuth", () => {
  const guestAuth = (req: any, _res: any, next: any) => {
    req.playerId = identity.guestId;
    next();
  };
  return {
    requirePlayerIdentity: guestAuth,
    requirePlayerIdentityPreferHeader: guestAuth,
  };
});
vi.mock("../middlewares/rateLimit", () => ({
  scoreLimiter: (_req: any, _res: any, next: any) => next(),
  guestTrafficLimiter: (_req: any, _res: any, next: any) => next(),
}));
vi.mock("../lib/scoreToken", () => ({
  sumVerifiedBasePersistent: vi.fn(),
  consumeScoreVoucherJtis: vi.fn(),
  ceilingFromBase: vi.fn(),
  absoluteCeiling: vi.fn(),
}));
vi.mock("../lib/pushHelper", () => ({ sendPushToPlayer: vi.fn() }));
vi.mock("./analytics", () => ({
  getAnalyticsSessionId: vi.fn(),
  recordTrustedAnalyticsEvent: vi.fn(),
}));
vi.mock("../lib/inventoryCatalog", () => ({ resolveCosmetic: vi.fn(() => null) }));
vi.mock("./season", () => ({ applyAuthoritativeSeasonEventsInTransaction: vi.fn() }));
vi.mock("./halloween", () => ({
  recordHalloweenEvent: vi.fn(),
  isHalloweenPreviewAuthorized: vi.fn(() => false),
}));

describe("weekly guest ranking against PostgreSQL", () => {
  const guestId = `guest_integration_${randomUUID()}`;
  let server: ReturnType<express.Express["listen"]>;
  let baseUrl = "";

  beforeAll(async () => {
    identity.guestId = guestId;

    // CI supplies an isolated PostgreSQL service. These minimal compatible
    // tables let this test exercise the real weekly SQL without production data.
    await pool.query(`
      CREATE TABLE IF NOT EXISTS player_scores (
        id serial PRIMARY KEY,
        player_id text NOT NULL UNIQUE,
        player_name text NOT NULL,
        avatar_color text NOT NULL DEFAULT '#e53e3e',
        profile_picture text,
        equipped_avatar text,
        equipped_title text,
        current_streak integer NOT NULL DEFAULT 0,
        equipped_frame text,
        is_premium boolean NOT NULL DEFAULT false,
        achievements_json text NOT NULL DEFAULT '[]'
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS game_history (
        id serial PRIMARY KEY,
        player_id text NOT NULL,
        score integer NOT NULL DEFAULT 0,
        letter text NOT NULL DEFAULT 'A',
        mode text NOT NULL DEFAULT 'solo',
        won boolean NOT NULL DEFAULT false,
        created_at timestamp NOT NULL DEFAULT NOW()
      )
    `);

    await pool.query(
      `INSERT INTO player_scores (player_id, player_name, avatar_color)
       VALUES ($1, 'Invitado integración', '#e53e3e')
       ON CONFLICT (player_id) DO NOTHING`,
      [guestId],
    );
    await pool.query(
      `INSERT INTO game_history (player_id, score, letter, mode, won, created_at)
       VALUES ($1, 25, 'A', 'solo', true, NOW()), ($1, 15, 'B', 'solo', false, NOW())`,
      [guestId],
    );

    const { default: rankingRouter } = await import("./ranking");
    const app = express();
    app.use("/api/ranking", rankingRouter);
    server = app.listen(0);
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Test server did not bind a TCP port");
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    if (server) {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
    }
    await pool.query("DELETE FROM game_history WHERE player_id = $1", [guestId]);
    await pool.query("DELETE FROM player_scores WHERE player_id = $1", [guestId]);
  });

  it("persists and returns the guest's real weekly PostgreSQL aggregate", async () => {
    const response = await fetch(`${baseUrl}/api/ranking/weekly`);
    expect(response.status).toBe(200);
    const body = await response.json() as {
      players: Array<{ playerId: string; totalScore: number; gamesPlayed: number; wins: number }>;
    };
    const guest = body.players.find((player) => player.playerId === guestId);
    expect(guest).toMatchObject({
      playerId: guestId,
      totalScore: 40,
      gamesPlayed: 2,
      wins: 1,
    });
  });

  it("returns the same persisted guest aggregate from the private weekly-position endpoint", async () => {
    const response = await fetch(`${baseUrl}/api/ranking/weekly/me`, {
      headers: { "x-stop-token": "integration-test-token" },
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      playerId: guestId,
      totalScore: 40,
      gamesPlayed: 2,
      wins: 1,
    });
  });
});

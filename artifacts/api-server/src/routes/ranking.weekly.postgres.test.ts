import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { pool } from "@workspace/db";

vi.mock("../middlewares/rateLimit", () => ({
  scoreLimiter: (_req: any, _res: any, next: any) => next(),
  guestTrafficLimiter: (_req: any, _res: any, next: any) => next(),
}));
vi.mock("../lib/pushHelper", () => ({ sendPushToPlayer: vi.fn() }));
vi.mock("./analytics", () => ({
  getAnalyticsSessionId: vi.fn(),
  recordTrustedAnalyticsEvent: vi.fn(() => Promise.resolve()),
}));
vi.mock("../lib/inventoryCatalog", () => ({ resolveCosmetic: vi.fn(() => null) }));
vi.mock("./season", () => ({ applyAuthoritativeSeasonEventsInTransaction: vi.fn() }));
vi.mock("./halloween", () => ({
  recordHalloweenEvent: vi.fn(),
  isHalloweenPreviewAuthorized: vi.fn(() => false),
}));

describe("guest weekly ranking against PostgreSQL", () => {
  const guestId = `guest_integration_${randomUUID()}`;
  const otherGuestId = `guest_integration_${randomUUID()}`;
  let server: ReturnType<express.Express["listen"]>;
  let baseUrl = "";
  let issueScoreToken: typeof import("../lib/scoreToken")["issueScoreToken"];
  let signPlayerToken: typeof import("../lib/playerAuth")["signPlayerToken"];

  beforeAll(async () => {
    process.env.DATABASE_URL ||= "postgres://stop_test:stop_test@127.0.0.1:5432/stop_test";
    process.env.SESSION_SECRET = "ranking-postgres-integration-secret-32";

    // CI provides an isolated PostgreSQL service. Use the real schema needed by
    // both the weekly reads and the authoritative score-write transaction.
    await pool.query(`
      CREATE TABLE IF NOT EXISTS player_scores (
        id serial PRIMARY KEY,
        player_id text NOT NULL UNIQUE,
        player_name text NOT NULL,
        avatar_color text NOT NULL DEFAULT '#e53e3e',
        profile_picture text,
        total_score integer NOT NULL DEFAULT 0,
        games_played integer NOT NULL DEFAULT 0,
        wins integer NOT NULL DEFAULT 0,
        stripe_customer_id text,
        stripe_subscription_id text,
        is_premium boolean NOT NULL DEFAULT false,
        current_streak integer NOT NULL DEFAULT 0,
        longest_streak integer NOT NULL DEFAULT 0,
        last_played_date text,
        streak_days_json text NOT NULL DEFAULT '[]',
        xp integer NOT NULL DEFAULT 0,
        level integer NOT NULL DEFAULT 1,
        achievements_json text NOT NULL DEFAULT '[]',
        achievement_stats_json text NOT NULL DEFAULT '{}',
        personal_bests_json text NOT NULL DEFAULT '{}',
        coins integer NOT NULL DEFAULT 0,
        inventory_json text NOT NULL DEFAULT '{"avatars":[],"frames":[]}',
        equipped_avatar text,
        equipped_frame text,
        equipped_background text,
        equipped_title text,
        prestige_claims_json text NOT NULL DEFAULT '[]',
        collection_claims_json text NOT NULL DEFAULT '[]',
        notified_final_season_id integer,
        collected_words_json text NOT NULL DEFAULT '{}',
        created_at timestamp NOT NULL DEFAULT NOW(),
        updated_at timestamp NOT NULL DEFAULT NOW()
      )
    `);
    // Some CI test suites may have created the former minimal fixture first.
    await pool.query(`
      ALTER TABLE player_scores
        ADD COLUMN IF NOT EXISTS total_score integer NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS games_played integer NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS wins integer NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS stripe_customer_id text,
        ADD COLUMN IF NOT EXISTS stripe_subscription_id text,
        ADD COLUMN IF NOT EXISTS longest_streak integer NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS last_played_date text,
        ADD COLUMN IF NOT EXISTS streak_days_json text NOT NULL DEFAULT '[]',
        ADD COLUMN IF NOT EXISTS xp integer NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS level integer NOT NULL DEFAULT 1,
        ADD COLUMN IF NOT EXISTS achievement_stats_json text NOT NULL DEFAULT '{}',
        ADD COLUMN IF NOT EXISTS personal_bests_json text NOT NULL DEFAULT '{}',
        ADD COLUMN IF NOT EXISTS coins integer NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS inventory_json text NOT NULL DEFAULT '{"avatars":[],"frames":[]}',
        ADD COLUMN IF NOT EXISTS equipped_background text,
        ADD COLUMN IF NOT EXISTS prestige_claims_json text NOT NULL DEFAULT '[]',
        ADD COLUMN IF NOT EXISTS collection_claims_json text NOT NULL DEFAULT '[]',
        ADD COLUMN IF NOT EXISTS notified_final_season_id integer,
        ADD COLUMN IF NOT EXISTS collected_words_json text NOT NULL DEFAULT '{}',
        ADD COLUMN IF NOT EXISTS created_at timestamp NOT NULL DEFAULT NOW(),
        ADD COLUMN IF NOT EXISTS updated_at timestamp NOT NULL DEFAULT NOW()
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
    await pool.query(`
      CREATE TABLE IF NOT EXISTS push_subscriptions (
        id serial PRIMARY KEY,
        player_id text NOT NULL,
        endpoint text NOT NULL UNIQUE,
        p256dh text NOT NULL DEFAULT '',
        auth text NOT NULL DEFAULT '',
        language text NOT NULL DEFAULT 'es',
        enabled boolean NOT NULL DEFAULT true,
        hour_local integer NOT NULL DEFAULT 20,
        tz_offset_minutes integer NOT NULL DEFAULT 0,
        time_zone text,
        muted_until bigint NOT NULL DEFAULT 0,
        origin text,
        created_at timestamp NOT NULL DEFAULT NOW()
      )
    `);
    await pool.query(`CREATE TABLE IF NOT EXISTS revoked_player_ids (player_id text PRIMARY KEY, revoked_at timestamp NOT NULL DEFAULT NOW())`);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS public.analytics_events (
        id serial PRIMARY KEY,
        event_name text NOT NULL,
        player_id text,
        session_id text,
        platform text NOT NULL DEFAULT 'web',
        app_version text,
        language text,
        mode text,
        ai_difficulty text,
        metadata_json text NOT NULL DEFAULT '{}',
        trusted boolean NOT NULL DEFAULT FALSE,
        created_at timestamp NOT NULL DEFAULT NOW()
      )
    `);
    await pool.query(`CREATE TABLE IF NOT EXISTS score_voucher_uses (jti text PRIMARY KEY, expires_at timestamp NOT NULL, used_at timestamp NOT NULL DEFAULT NOW())`);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS score_submission_claims (
        id serial PRIMARY KEY,
        player_id text NOT NULL,
        submission_id text NOT NULL,
        is_bonus boolean NOT NULL DEFAULT false,
        created_at timestamp NOT NULL DEFAULT NOW()
      )
    `);
    await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS score_submission_claims_player_submission_uidx ON score_submission_claims (player_id, submission_id, is_bonus)`);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS score_bonus_claims (
        token_set_hash text PRIMARY KEY,
        player_id text NOT NULL,
        max_score integer NOT NULL,
        expires_at timestamp NOT NULL,
        created_at timestamp NOT NULL DEFAULT NOW()
      )
    `);

    const scoreToken = await import("../lib/scoreToken");
    issueScoreToken = scoreToken.issueScoreToken;
    const playerAuth = await import("../lib/playerAuth");
    signPlayerToken = playerAuth.signPlayerToken;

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
    app.use(express.json());
    app.use("/api/ranking", rankingRouter);
    app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    });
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
    await pool.query("DELETE FROM game_history WHERE player_id = ANY($1::text[])", [[guestId, otherGuestId]]);
    await pool.query("DELETE FROM score_submission_claims WHERE player_id = ANY($1::text[])", [[guestId, otherGuestId]]);
    await pool.query("DELETE FROM player_scores WHERE player_id = ANY($1::text[])", [[guestId, otherGuestId]]);
  });

  it("returns persisted guest scores in the public weekly PostgreSQL aggregate", async () => {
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
      headers: { "x-stop-token": signPlayerToken(guestId)! },
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      playerId: guestId,
      totalScore: 40,
      gamesPlayed: 2,
      wins: 1,
    });
  });

  it("returns the persisted guest aggregate from the private monthly-position endpoint", async () => {
    const response = await fetch(`${baseUrl}/api/ranking/monthly/me`, {
      headers: { "x-stop-token": signPlayerToken(guestId)! },
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      playerId: guestId,
      totalScore: 40,
      gamesPlayed: 2,
      wins: 1,
    });
  });

  it("returns persisted guest scores in the public monthly PostgreSQL aggregate", async () => {
    const response = await fetch(`${baseUrl}/api/ranking/monthly`);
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

  it("writes a verified guest score to player_scores and game_history, then handles retries idempotently", async () => {
    const voucher = issueScoreToken(40, [], "solo", 0, guestId);
    expect(voucher).toBeTruthy();
    const payload = {
      playerId: guestId,
      playerName: "Invitado integración",
      score: 40,
      letter: "C",
      mode: "solo",
      won: false,
      scoreTokens: [voucher],
      submissionId: "guest-score-submit-0001",
    };

    const first = await fetch(`${baseUrl}/api/ranking/scores`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-stop-token": signPlayerToken(guestId)! },
      body: JSON.stringify(payload),
    });
    expect(first.status, await first.clone().text()).toBe(201);

    const persisted = await pool.query(
      "SELECT total_score, games_played FROM player_scores WHERE player_id = $1",
      [guestId],
    );
    expect(persisted.rows[0]).toMatchObject({ total_score: 40, games_played: 1 });
    const history = await pool.query(
      "SELECT score, letter FROM game_history WHERE player_id = $1 AND letter = 'C'",
      [guestId],
    );
    expect(history.rowCount).toBe(1);

    const retry = await fetch(`${baseUrl}/api/ranking/scores`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-stop-token": signPlayerToken(guestId)! },
      body: JSON.stringify(payload),
    });
    expect(retry.status).toBe(201);
    const afterRetry = await pool.query(
      "SELECT total_score, games_played FROM player_scores WHERE player_id = $1",
      [guestId],
    );
    expect(afterRetry.rows[0]).toMatchObject({ total_score: 40, games_played: 1 });
    const historyAfterRetry = await pool.query(
      "SELECT COUNT(*)::int AS count FROM game_history WHERE player_id = $1 AND letter = 'C'",
      [guestId],
    );
    expect(historyAfterRetry.rows[0].count).toBe(1);

    // The weekly public leaderboard and the guest's private position must
    // immediately reflect the same accepted score written to game_history.
    const weekly = await fetch(`${baseUrl}/api/ranking/weekly`);
    expect(weekly.status).toBe(200);
    const weeklyBody = await weekly.json() as {
      players: Array<{ playerId: string; totalScore: number; gamesPlayed: number }>;
    };
    expect(weeklyBody.players.find((entry) => entry.playerId === guestId)).toMatchObject({
      playerId: guestId,
      totalScore: 80,
      gamesPlayed: 3,
    });

    const weeklyMe = await fetch(`${baseUrl}/api/ranking/weekly/me`, {
      headers: { "x-stop-token": signPlayerToken(guestId)! },
    });
    expect(weeklyMe.status).toBe(200);
    expect(await weeklyMe.json()).toMatchObject({
      playerId: guestId,
      totalScore: 80,
      gamesPlayed: 3,
    });

    // The global historical leaderboard reads player_scores, so verify the
    // guest created by this accepted submission is visible there as well.
    const historical = await fetch(`${baseUrl}/api/ranking/scores?limit=100`);
    expect(historical.status).toBe(200);
    const historicalBody = await historical.json() as {
      players: Array<{ playerId: string }>;
      total: number;
    };
    expect(historicalBody.players.some((entry) => entry.playerId === guestId)).toBe(true);
    expect(historicalBody.total).toBeGreaterThan(0);
  });

  it("rejects replayed vouchers and vouchers presented by a different guest", async () => {
    const replayVoucher = issueScoreToken(25, [], "solo", 0, guestId);
    expect(replayVoucher).toBeTruthy();
    const first = await fetch(`${baseUrl}/api/ranking/scores`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-stop-token": signPlayerToken(guestId)! },
      body: JSON.stringify({
        playerId: guestId,
        playerName: "Invitado integración",
        score: 25,
        letter: "D",
        mode: "solo",
        scoreTokens: [replayVoucher],
        submissionId: "guest-score-replay-0001",
      }),
    });
    expect(first.status).toBe(201);

    const replay = await fetch(`${baseUrl}/api/ranking/scores`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-stop-token": signPlayerToken(guestId)! },
      body: JSON.stringify({
        playerId: guestId,
        playerName: "Invitado integración",
        score: 25,
        letter: "E",
        mode: "solo",
        scoreTokens: [replayVoucher],
        submissionId: "guest-score-replay-0002",
      }),
    });
    expect(replay.status).toBe(422);
    expect(await replay.json()).toMatchObject({ error: "INVALID_SCORE_VOUCHER" });

    const crossGuestVoucher = issueScoreToken(20, [], "solo", 0, guestId);
    expect(crossGuestVoucher).toBeTruthy();
    const crossGuest = await fetch(`${baseUrl}/api/ranking/scores`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-stop-token": signPlayerToken(otherGuestId)! },
      body: JSON.stringify({
        playerId: otherGuestId,
        playerName: "Otro invitado",
        score: 20,
        letter: "F",
        mode: "solo",
        scoreTokens: [crossGuestVoucher],
        submissionId: "guest-score-cross-guest-0001",
      }),
    });
    expect(crossGuest.status).toBe(422);
    expect(await crossGuest.json()).toMatchObject({ error: "INVALID_SCORE_VOUCHER" });
  });

  it("keeps UTC week and month boundaries as timezone-independent timestamps", async () => {
    const client = await pool.connect();
    try {
      const snapshots: Array<{ zone: string; week: string; month: string; weekType: string; monthType: string }> = [];
      for (const zone of ["UTC", "America/Los_Angeles"]) {
        await client.query("SELECT set_config('TimeZone', $1, false)", [zone]);
        const result = await client.query(`
          SELECT
            to_char(date_trunc('week', NOW() AT TIME ZONE 'UTC'), 'YYYY-MM-DD HH24:MI:SS.US') AS week_start,
            to_char(date_trunc('month', NOW() AT TIME ZONE 'UTC'), 'YYYY-MM-DD HH24:MI:SS.US') AS month_start,
            pg_typeof(date_trunc('week', NOW() AT TIME ZONE 'UTC'))::text AS week_type,
            pg_typeof(date_trunc('month', NOW() AT TIME ZONE 'UTC'))::text AS month_type
        `);
        snapshots.push({
          zone,
          week: result.rows[0].week_start,
          month: result.rows[0].month_start,
          weekType: result.rows[0].week_type,
          monthType: result.rows[0].month_type,
        });
      }
      expect(snapshots[0].week).toBe(snapshots[1].week);
      expect(snapshots[0].month).toBe(snapshots[1].month);
      for (const snapshot of snapshots) {
        expect(snapshot.weekType).toBe("timestamp without time zone");
        expect(snapshot.monthType).toBe("timestamp without time zone");
      }
    } finally {
      await client.query("SET TIME ZONE 'UTC'");
      client.release();
    }
  });

});

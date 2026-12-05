import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { deleteLocalPlayerAccount } from "./playerAccountDeletion";
import { runAccountDeletionSteps } from "./accountDeletionBilling";

const databaseUrl = process.env.DATABASE_URL;
const integration = describe.skipIf(!databaseUrl);

integration("PostgreSQL account deletion cleanup without player profile", () => {
  let pool: typeof import("@workspace/db").pool;
  let db: typeof import("@workspace/db").db;
  const tableName = `account_deletion_cleanup_it_${process.pid}`;
  const playerId = `account-deletion-without-profile-${process.pid}-${Date.now()}`;
  const survivorId = `${playerId}-survivor`;
  let fixturesCreated = false;

  // Mirror every player_id-owned table in the Drizzle schema, plus the
  // billing/revocation tables which production deliberately preserves here.
  const ownedTables = [
    "admob_reward_requests",
    "custom_category_packs",
    "game_history",
    "score_submission_claims",
    "score_bonus_claims",
    "daily_results",
    "impossible_results",
    "push_subscriptions",
    "season_progress",
    "score_submission_idempotency",
  ];
  const excludedTables = ["player_scores", "play_subscriptions", "play_product_purchases", "revoked_player_ids"];
  const relationshipTables = ["player_challenges", "follows", "rooms", "tournaments"];
  const fixtureTables = [tableName, ...ownedTables, ...excludedTables, ...relationshipTables];

  beforeAll(async () => {
    // Refuse to run destructive fixtures against a non-test database.
    // CI supplies the isolated "stop_test" database explicitly.
    ({ pool, db } = await import("@workspace/db"));
    const database = await pool.query("SELECT current_database() AS name");
    if (!/_test$/i.test(String(database.rows[0]?.name ?? ""))) {
      throw new Error("Account-deletion PostgreSQL integration test requires a database ending in _test");
    }

    const existingFixtures = await pool.query(`
      SELECT table_name
      FROM information_schema.tables
      WHERE table_schema = 'public'
        AND table_name = ANY($1::text[])
    `, [fixtureTables]);
    if (existingFixtures.rowCount) {
      throw new Error("Account-deletion integration fixtures already exist; refusing to overwrite or drop them");
    }

    // Mark before issuing multi-statement DDL so afterAll can clean up even if
    // PostgreSQL rejects a later CREATE TABLE in this fixture block.
    fixturesCreated = true;
    await pool.query(`
      CREATE TABLE public."${tableName}" (id bigserial PRIMARY KEY, player_id text NOT NULL);
      CREATE TABLE public.admob_reward_requests (id bigserial PRIMARY KEY, player_id text NOT NULL);
      CREATE TABLE public.custom_category_packs (id bigserial PRIMARY KEY, player_id text NOT NULL);
      CREATE TABLE public.game_history (id bigserial PRIMARY KEY, player_id text NOT NULL);
      CREATE TABLE public.score_submission_claims (id bigserial PRIMARY KEY, player_id text NOT NULL);
      CREATE TABLE public.score_bonus_claims (id bigserial PRIMARY KEY, player_id text NOT NULL);
      CREATE TABLE public.daily_results (id bigserial PRIMARY KEY, player_id text NOT NULL);
      CREATE TABLE public.impossible_results (id bigserial PRIMARY KEY, player_id text NOT NULL);
      CREATE TABLE public.push_subscriptions (id bigserial PRIMARY KEY, player_id text NOT NULL);
      CREATE TABLE public.season_progress (id bigserial PRIMARY KEY, player_id text NOT NULL);
      CREATE TABLE public.score_submission_idempotency (id bigserial PRIMARY KEY, player_id text NOT NULL);
      CREATE TABLE public.player_scores (id bigserial PRIMARY KEY, player_id text NOT NULL);
      CREATE TABLE public.play_subscriptions (
        id bigserial PRIMARY KEY, player_id text NOT NULL, raw_json text NOT NULL DEFAULT '{}',
        updated_at timestamptz NOT NULL DEFAULT NOW()
      );
      CREATE TABLE public.play_product_purchases (
        id bigserial PRIMARY KEY, player_id text NOT NULL, raw_json text NOT NULL DEFAULT '{}',
        updated_at timestamptz NOT NULL DEFAULT NOW()
      );
      CREATE TABLE public.revoked_player_ids (
        player_id text PRIMARY KEY, revoked_at timestamptz NOT NULL DEFAULT NOW()
      );
      CREATE TABLE public.player_challenges (
        id bigserial PRIMARY KEY, from_player_id text NOT NULL, to_player_id text NOT NULL
      );
      CREATE TABLE public.follows (
        id bigserial PRIMARY KEY, follower_id text NOT NULL, followed_id text NOT NULL
      );
      CREATE TABLE public.rooms (
        id bigserial PRIMARY KEY, host_id text NOT NULL, players_json text NOT NULL,
        updated_at timestamptz NOT NULL DEFAULT NOW()
      );
      CREATE TABLE public.tournaments (
        id bigserial PRIMARY KEY, host_id text NOT NULL, players_json text NOT NULL,
        bracket_json text, updated_at timestamptz NOT NULL DEFAULT NOW()
      );
    `);

    for (const table of [tableName, ...ownedTables, ...excludedTables.filter((name) => !["player_scores", "revoked_player_ids"].includes(name))]) {
      await pool.query(`INSERT INTO public."${table}" (player_id) VALUES ($1), ($2)`, [playerId, survivorId]);
    }
    await pool.query("INSERT INTO public.player_scores (player_id) VALUES ($1)", [survivorId]);

    await pool.query(
      "INSERT INTO public.player_challenges (from_player_id, to_player_id) VALUES ($1, $2), ($3, $1), ($3, $4)",
      [playerId, survivorId, survivorId, `${survivorId}-other`],
    );
    await pool.query(
      "INSERT INTO public.follows (follower_id, followed_id) VALUES ($1, $2), ($3, $1), ($3, $4)",
      [playerId, survivorId, survivorId, `${survivorId}-other`],
    );
    await pool.query(
      "INSERT INTO public.rooms (host_id, players_json) VALUES ($1, $2), ($3, $4)",
      [
        survivorId,
        JSON.stringify([{ playerId }, { playerId: survivorId }]),
        playerId,
        JSON.stringify([{ playerId }]),
      ],
    );
    await pool.query(
      "INSERT INTO public.tournaments (host_id, players_json, bracket_json) VALUES ($1, $2, $3), ($4, $5, $6)",
      [
        survivorId,
        JSON.stringify([{ playerId }, { playerId: survivorId }]),
        JSON.stringify([{ p1Id: playerId, p1Name: "Deleted", p2Id: survivorId, p2Name: "Survivor", winnerId: playerId, winnerName: "Deleted" }]),
        playerId,
        JSON.stringify([{ playerId }]),
        JSON.stringify([]),
      ],
    );
  });

  afterAll(async () => {
    if (!pool) return;
    if (fixturesCreated) {
      await pool.query(fixtureTables.map((table) => `DROP TABLE IF EXISTS public."${table}" CASCADE`).join("; "));
    }
    await pool.end();
  });

  it("deletes every schema-owned player row, preserves billing/revocation ledgers, and cleans relationships", async () => {
    const profile = await pool.query(
      "SELECT 1 FROM public.player_scores WHERE player_id = $1 LIMIT 1",
      [playerId],
    );
    expect(profile.rowCount).toBe(0);

    await db.transaction(async (tx) => {
      await deleteLocalPlayerAccount(tx, playerId);
    });

    for (const table of [tableName, ...ownedTables]) {
      const remaining = await pool.query(
        `SELECT player_id FROM public."${table}" ORDER BY player_id`,
      );
      expect(remaining.rows, `rows remaining in ${table}`).toEqual([{ player_id: survivorId }]);
    }

    for (const table of excludedTables.filter((name) => !["player_scores", "revoked_player_ids", "play_subscriptions", "play_product_purchases"].includes(name))) {
      const remaining = await pool.query(
        `SELECT player_id FROM public."${table}" ORDER BY player_id`,
      );
      expect(remaining.rows, `preserved rows in ${table}`).toEqual([
        { player_id: playerId },
        { player_id: survivorId },
      ]);
    }
    const profiles = await pool.query("SELECT player_id FROM public.player_scores");
    expect(profiles.rows).toEqual([{ player_id: survivorId }]);

    const revoked = await pool.query(
      "SELECT player_id FROM public.revoked_player_ids WHERE player_id = $1",
      [playerId],
    );
    expect(revoked.rows).toEqual([{ player_id: playerId }]);

    for (const table of ["play_subscriptions", "play_product_purchases"]) {
      const ledger = await pool.query(
        `SELECT player_id, raw_json FROM public."${table}" WHERE player_id LIKE 'deleted_%'`,
      );
      expect(ledger.rows).toEqual([{ player_id: expect.stringMatching(/^deleted_[a-f0-9]{24}$/), raw_json: "{}" }]);
    }

    const challenges = await pool.query("SELECT from_player_id, to_player_id FROM public.player_challenges");
    expect(challenges.rows).toEqual([{ from_player_id: survivorId, to_player_id: `${survivorId}-other` }]);

    const follows = await pool.query("SELECT follower_id, followed_id FROM public.follows");
    expect(follows.rows).toEqual([{ follower_id: survivorId, followed_id: `${survivorId}-other` }]);

    const rooms = await pool.query("SELECT host_id, players_json FROM public.rooms");
    expect(rooms.rows).toHaveLength(1);
    expect(rooms.rows[0].host_id).toBe(survivorId);
    expect(JSON.parse(rooms.rows[0].players_json)).toEqual([{ playerId: survivorId }]);

    const tournaments = await pool.query("SELECT host_id, players_json, bracket_json FROM public.tournaments");
    expect(tournaments.rows).toHaveLength(1);
    expect(tournaments.rows[0].host_id).toBe(survivorId);
    expect(JSON.parse(tournaments.rows[0].players_json)).toEqual([{ playerId: survivorId }]);
    expect(JSON.parse(tournaments.rows[0].bracket_json)).toEqual([{
      p1Id: null,
      p1Name: "TBD",
      p2Id: survivorId,
      p2Name: "Survivor",
      winnerId: null,
      winnerName: null,
    }]);
  });

  it("runs mocked billing providers before the real PostgreSQL account purge", async () => {
    const sequencePlayerId = `${playerId}-full-sequence`;
    const events: string[] = [];
    await pool.query("INSERT INTO public.player_scores (player_id) VALUES ($1)", [sequencePlayerId]);
    await pool.query(`INSERT INTO public."${tableName}" (player_id) VALUES ($1)`, [sequencePlayerId]);
    await pool.query("INSERT INTO public.play_subscriptions (player_id) VALUES ($1)", [sequencePlayerId]);
    await pool.query("INSERT INTO public.play_product_purchases (player_id) VALUES ($1)", [sequencePlayerId]);

    await runAccountDeletionSteps({
      stopGooglePlayRenewals: async () => { events.push("google_play"); },
      deleteStripeCustomer: async () => { events.push("stripe"); },
      deleteLocalAccount: async () => {
        events.push("local");
        await db.transaction(async (tx) => deleteLocalPlayerAccount(tx, sequencePlayerId));
      },
    });

    expect(events).toEqual(["google_play", "stripe", "local"]);
    const profile = await pool.query("SELECT 1 FROM public.player_scores WHERE player_id = $1", [sequencePlayerId]);
    expect(profile.rowCount).toBe(0);
    const owned = await pool.query(`SELECT 1 FROM public."${tableName}" WHERE player_id = $1`, [sequencePlayerId]);
    expect(owned.rowCount).toBe(0);
    const revoked = await pool.query("SELECT 1 FROM public.revoked_player_ids WHERE player_id = $1", [sequencePlayerId]);
    expect(revoked.rowCount).toBe(1);
    const subscriptions = await pool.query("SELECT player_id, raw_json FROM public.play_subscriptions WHERE player_id LIKE 'deleted_%'");
    expect(subscriptions.rows).toHaveLength(2);
    expect(subscriptions.rows.some((row) => row.raw_json !== "{}")).toBe(false);
  });
  
  it("rolls back relationship cleanup when room participant JSON is malformed", async () => {
    const malformedPlayerId = `${playerId}-malformed-room`;
    await pool.query(
      "INSERT INTO public.follows (follower_id, followed_id) VALUES ($1, $2)",
      [malformedPlayerId, survivorId],
    );
    await pool.query(
      "INSERT INTO public.rooms (host_id, players_json) VALUES ($1, $2)",
      [survivorId, `[{"playerId":"${malformedPlayerId}"`],
    );

    await expect(db.transaction(async (tx) => {
      await deleteLocalPlayerAccount(tx, malformedPlayerId);
    })).rejects.toThrow("rooms.players_json contains invalid JSON");

    const follow = await pool.query(
      "SELECT follower_id FROM public.follows WHERE follower_id = $1",
      [malformedPlayerId],
    );
    expect(follow.rowCount).toBe(1);
    const revoked = await pool.query(
      "SELECT 1 FROM public.revoked_player_ids WHERE player_id = $1",
      [malformedPlayerId],
    );
    expect(revoked.rowCount).toBe(0);
    const room = await pool.query(
      "SELECT players_json FROM public.rooms WHERE players_json LIKE $1",
      [`%${malformedPlayerId}%`],
    );
    expect(room.rowCount).toBe(1);
  });

  it("rolls back relationship cleanup when tournament JSON is malformed", async () => {
    const malformedPlayerId = `${playerId}-malformed-tournament`;
    await pool.query(
      "INSERT INTO public.follows (follower_id, followed_id) VALUES ($1, $2)",
      [malformedPlayerId, survivorId],
    );
    await pool.query(
      "INSERT INTO public.tournaments (host_id, players_json, bracket_json) VALUES ($1, $2, $3)",
      [survivorId, JSON.stringify([{ playerId: malformedPlayerId }]), "[{invalid"],
    );

    await expect(db.transaction(async (tx) => {
      await deleteLocalPlayerAccount(tx, malformedPlayerId);
    })).rejects.toThrow("tournaments.bracket_json contains invalid JSON");

    const follow = await pool.query(
      "SELECT follower_id FROM public.follows WHERE follower_id = $1",
      [malformedPlayerId],
    );
    expect(follow.rowCount).toBe(1);
    const tournament = await pool.query(
      "SELECT bracket_json FROM public.tournaments WHERE bracket_json = $1",
      ["[{invalid"],
    );
    expect(tournament.rowCount).toBe(1);
  });
});

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { deletePlayerOwnedRows, deletePlayerRelationshipRows } from "./playerDataCleanup";

const databaseUrl = process.env.DATABASE_URL;
const integration = describe.skipIf(!databaseUrl);

integration("PostgreSQL account deletion cleanup without player profile", () => {
  let pool: typeof import("@workspace/db").pool;
  let db: typeof import("@workspace/db").db;
  const tableName = `account_deletion_cleanup_it_${process.pid}`;
  const playerId = `account-deletion-without-profile-${process.pid}-${Date.now()}`;
  const survivorId = `${playerId}-survivor`;
  let fixturesCreated = false;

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
    `, [["player_challenges", "follows", "rooms", "tournaments"]]);
    if (existingFixtures.rowCount) {
      throw new Error("Account-deletion integration fixtures already exist; refusing to overwrite or drop them");
    }

    await pool.query(`
      CREATE TABLE public."${tableName}" (
        id bigserial PRIMARY KEY,
        player_id text NOT NULL
      )
    `);
    await pool.query(
      `INSERT INTO public."${tableName}" (player_id) VALUES ($1), ($2)`,
      [playerId, survivorId],
    );

    // These minimal fixtures exercise the exact production table/column
    // names and JSON shapes used by the relationship cleanup.
    await pool.query(`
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

    fixturesCreated = true;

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
    if (!fixturesCreated) {
      await pool.end();
      return;
    }
    await pool.query(`
      DROP TABLE IF EXISTS public."${tableName}";
      DROP TABLE IF EXISTS public.player_challenges;
      DROP TABLE IF EXISTS public.follows;
      DROP TABLE IF EXISTS public.rooms;
      DROP TABLE IF EXISTS public.tournaments;
    `);
    await pool.end();
  });

  it("deletes the OAuth identity's player-owned rows even when no player_scores row exists", async () => {
    const profile = await pool.query(
      "SELECT 1 FROM public.player_scores WHERE player_id = $1 LIMIT 1",
      [playerId],
    ).catch((error: unknown) => {
      // This test intentionally does not require player_scores to exist in
      // the isolated schema; the cleanup helper must not depend on it.
      if (error instanceof Error && /does not exist/.test(error.message)) return { rowCount: 0 };
      throw error;
    });
    expect(profile.rowCount).toBe(0);

    await db.transaction(async (tx) => {
      await deletePlayerOwnedRows(tx, playerId);
      await deletePlayerRelationshipRows(tx, playerId);
    });

    const remaining = await pool.query(
      `SELECT player_id FROM public."${tableName}" ORDER BY player_id`,
    );
    expect(remaining.rows).toEqual([{ player_id: survivorId }]);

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
});

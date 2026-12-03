import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { deletePlayerOwnedRows } from "./playerDataCleanup";

const databaseUrl = process.env.DATABASE_URL;
const integration = describe.skipIf(!databaseUrl);

integration("PostgreSQL account deletion cleanup without player profile", () => {
  let pool: typeof import("@workspace/db").pool;
  let db: typeof import("@workspace/db").db;
  const tableName = `account_deletion_cleanup_it_${process.pid}`;
  const playerId = `account-deletion-without-profile-${process.pid}-${Date.now()}`;
  const survivorId = `${playerId}-survivor`;

  beforeAll(async () => {
    // Import only after Vitest receives the isolated CI DATABASE_URL.
    ({ pool, db } = await import("@workspace/db"));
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
  });

  afterAll(async () => {
    if (!pool) return;
    await pool.query(`DROP TABLE IF EXISTS public."${tableName}"`);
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
    });

    const remaining = await pool.query(
      `SELECT player_id FROM public."${tableName}" ORDER BY player_id`,
    );
    expect(remaining.rows).toEqual([{ player_id: survivorId }]);
  });
});

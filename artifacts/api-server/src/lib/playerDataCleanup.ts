import { sql, type SQL } from "drizzle-orm";

type PlayerDataCleanupExecutor = {
  execute(query: SQL): PromiseLike<{ rows: unknown[] }>;
};

/**
 * Delete records whose ownership is represented by a player_id column.
 * Billing ledgers and the revocation table are intentionally retained and
 * handled separately by the account-deletion transaction.
 */
export async function deletePlayerOwnedRows(
  tx: PlayerDataCleanupExecutor,
  playerId: string,
): Promise<void> {
  const tableRows = await tx.execute(sql`
    SELECT table_schema, table_name
    FROM information_schema.columns
    WHERE column_name = 'player_id'
      AND table_schema = 'public'
      AND table_name NOT IN ('player_scores', 'play_subscriptions', 'play_product_purchases', 'revoked_player_ids')
    GROUP BY table_schema, table_name
  `);

  for (const table of tableRows.rows as Array<{ table_schema: string; table_name: string }>) {
    const qualified = `"${table.table_schema.replace(/"/g, '""')}"."${table.table_name.replace(/"/g, '""')}"`;
    const escapedPlayerId = playerId.replace(/'/g, "''");
    await tx.execute(sql.raw(
      `DELETE FROM ${qualified} WHERE "player_id" = '${escapedPlayerId}'`,
    ));
  }
}

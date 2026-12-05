import { sql, type SQL } from "drizzle-orm";
import { revokePlayerId } from "./playerRevocation";
import { deletePlayerOwnedRows, deletePlayerRelationshipRows } from "./playerDataCleanup";

type PlayerAccountDeletionExecutor = {
  execute(query: SQL): PromiseLike<{ rows: unknown[] }>;
};

/**
 * Perform the complete local account purge inside the caller's transaction.
 * Billing provider operations must succeed before this function is invoked.
 */
export async function deleteLocalPlayerAccount(
  tx: PlayerAccountDeletionExecutor,
  playerId: string,
): Promise<void> {
  await revokePlayerId(playerId, tx);
  await tx.execute(sql`
    SELECT player_id
    FROM player_scores
    WHERE player_id = ${playerId}
    FOR UPDATE
  `);

  await deletePlayerOwnedRows(tx, playerId);
  await deletePlayerRelationshipRows(tx, playerId);

  // Preserve billing ledgers for audit/history while severing identity and
  // removing provider payloads that may contain personal information.
  const deletedId = sql`CONCAT('deleted_', LEFT(md5(${playerId} || ${Date.now()}::text), 24))`;
  await tx.execute(sql`
    UPDATE play_subscriptions
    SET player_id = ${deletedId}, raw_json = '{}', updated_at = NOW()
    WHERE player_id = ${playerId}
  `);
  await tx.execute(sql`
    UPDATE play_product_purchases
    SET player_id = ${deletedId}, raw_json = '{}', updated_at = NOW()
    WHERE player_id = ${playerId}
  `);

  await tx.execute(sql`DELETE FROM player_scores WHERE player_id = ${playerId}`);
}

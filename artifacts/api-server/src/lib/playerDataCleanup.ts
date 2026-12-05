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

/**
 * Remove relationship references and multiplayer participation owned by a
 * player. This is deliberately separate from generic player_id cleanup because
 * these tables use endpoint IDs or JSON documents instead of player_id.
 */
export async function deletePlayerRelationshipRows(
  tx: PlayerDataCleanupExecutor,
  playerId: string,
): Promise<void> {
// player_challenges uses from_player_id/to_player_id rather than the
// generic player_id column, so it is not covered by the purge above.
// Remove both incoming and outgoing challenges before deleting the
// account, otherwise a deleted player can remain in pending/history
// challenge records.
await tx.execute(sql`
  DELETE FROM player_challenges
  WHERE from_player_id = ${playerId} OR to_player_id = ${playerId}
`);
  
// Follows uses follower_id/followed_id rather than player_id, so it is
// not covered by the generic player_id purge above. Remove both sides
// of the relationship to avoid orphaned references to a deleted account.
await tx.execute(sql`
  DELETE FROM follows
  WHERE follower_id = ${playerId} OR followed_id = ${playerId}
`);
  
// A room/tournament can also retain non-host participants only inside
// players_json (and tournaments additionally in bracket_json). Remove
// the deleted player from those blobs while holding the row lock so a
// concurrent join/leave cannot reintroduce the stale identity.
const roomRows = await tx.execute(sql`
  SELECT id, players_json
  FROM rooms
  WHERE host_id <> ${playerId}
    AND players_json LIKE ${"%" + playerId + "%"}
  FOR UPDATE
`);
for (const room of roomRows.rows as Array<{ id: number; players_json: string }>) {
  let players: any[];
  try {
    const parsed: unknown = JSON.parse(room.players_json);
    if (!Array.isArray(parsed)) throw new Error("Expected an array");
    players = parsed;
  } catch {
    throw new Error("Cannot safely delete account: rooms.players_json contains invalid JSON");
  }
  const filtered = players.filter((p) => p?.playerId !== playerId);
  if (filtered.length !== players.length) {
    await tx.execute(sql`
      UPDATE rooms
      SET players_json = ${JSON.stringify(filtered)}, updated_at = NOW()
      WHERE id = ${room.id}
    `);
  }
}
  
const tournamentRows = await tx.execute(sql`
  SELECT id, players_json, bracket_json
  FROM tournaments
  WHERE host_id <> ${playerId}
    AND (players_json LIKE ${"%" + playerId + "%"} OR bracket_json LIKE ${"%" + playerId + "%"})
  FOR UPDATE
`);
for (const tournament of tournamentRows.rows as Array<{
  id: number;
  players_json: string;
  bracket_json: string | null;
}>) {
  let players: any[];
  try {
    const parsed: unknown = JSON.parse(tournament.players_json);
    if (!Array.isArray(parsed)) throw new Error("Expected an array");
    players = parsed;
  } catch {
    throw new Error("Cannot safely delete account: tournaments.players_json contains invalid JSON");
  }
  
  const filteredPlayers = players.filter((p) => p?.playerId !== playerId);
  let bracket: unknown = null;
  if (tournament.bracket_json !== null) {
    try {
      bracket = JSON.parse(tournament.bracket_json);
    } catch {
      throw new Error("Cannot safely delete account: tournaments.bracket_json contains invalid JSON");
    }
  }
  
  let bracketChanged = false;
  const scrub = (value: any): any => {
    if (Array.isArray(value)) return value.map(scrub);
    if (!value || typeof value !== "object") return value;
    const obj = value as Record<string, any>;
    const out: Record<string, any> = {};
    const p1Removed = obj.p1Id === playerId;
    const p2Removed = obj.p2Id === playerId;
    const winnerRemoved = obj.winnerId === playerId;
    if (p1Removed || p2Removed || winnerRemoved) bracketChanged = true;
    for (const [key, val] of Object.entries(obj)) {
      if (key === "p1Id" && p1Removed) out[key] = null;
      else if (key === "p2Id" && p2Removed) out[key] = null;
      else if (key === "winnerId" && winnerRemoved) out[key] = null;
      else if (key === "p1Name" && p1Removed) out[key] = "TBD";
      else if (key === "p2Name" && p2Removed) out[key] = "TBD";
      else if (key === "winnerName" && winnerRemoved) out[key] = null;
      else out[key] = scrub(val);
    }
    return out;
  };
  const cleanedBracket = bracket ? scrub(bracket) : bracket;
  
  if (filteredPlayers.length !== players.length || bracketChanged) {
    await tx.execute(sql`
      UPDATE tournaments
      SET players_json = ${JSON.stringify(filteredPlayers)},
          bracket_json = ${cleanedBracket == null ? null : JSON.stringify(cleanedBracket)},
          updated_at = NOW()
      WHERE id = ${tournament.id}
    `);
  }
}
  
// Hosts are removed entirely; participant references above are scrubbed
// before these host-owned rows are deleted.
await tx.execute(sql`DELETE FROM rooms WHERE host_id = ${playerId}`);
await tx.execute(sql`DELETE FROM tournaments WHERE host_id = ${playerId}`);
  
}

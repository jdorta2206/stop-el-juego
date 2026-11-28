export interface RoomPlayerNameIdentity {
  playerId?: string | null;
  playerName?: string | null;
}

function normalizeRoomPlayerName(name: unknown): string {
  return String(name ?? "").trim().toLowerCase();
}

/**
 * Display-name uniqueness is a guest-only constraint. Registered players are
 * identified by their immutable account playerId and may share display names.
 */
export function hasRoomPlayerNameCollision(
  players: RoomPlayerNameIdentity[],
  playerId: string,
  playerName: string,
  isGuestIdentity: boolean,
): boolean {
  if (!isGuestIdentity) return false;
  const normalizedName = normalizeRoomPlayerName(playerName);
  if (!normalizedName) return false;
  return players.some(
    (player) =>
      player.playerId !== playerId &&
      normalizeRoomPlayerName(player.playerName) === normalizedName,
  );
}

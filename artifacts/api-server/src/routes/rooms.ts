import { Router, type IRouter } from "express";
import { db } from "@workspace/db";
import { roomsTable, playerScoresTable, gameHistoryTable } from "@workspace/db";
import { eq, and, or, lt, gt, ne, inArray, sql } from "drizzle-orm";
import { CreateRoomBody, JoinRoomBody, SubmitRoomResultsBody } from "@workspace/api-zod";
import { calculateStreak, appendStreakDay, calcXpGain, calcCoinGain, calcLevel, lookupPlayerTimezone, normalizePlayerTimeZone } from "./ranking";
import { getAnalyticsRequestContext, recordTrustedAnalyticsEvent } from "./analytics";
import { recordAuthoritativeSeasonEvents } from "./season";
import { recordHalloweenEvent, recordHalloweenScareEvents, getHalloweenEventYear, recordHalloweenScareEventsInTransaction, recordHalloweenScareEventsWithCooldown, isHalloweenPreviewAuthorized } from "./halloween";
import { isHappyHourActiveForTimeZone, isHappyHourActiveForTzOffset, HAPPY_HOUR_MULTIPLIER } from "../lib/happyHour";
import { isWordValidAsync, HALLOWEEN_CATEGORY_ALIASES } from "./game";
import { writeLimiter, roomJoinLimiter, halloweenScareLimiter } from "../middlewares/rateLimit";
import { verifyClaimedIdentity, readPlayerId, readPlayerIdPreferHeader, isLoggedInId, isAuthConfigured, issueRoomEventTicket, readRoomEventTicket } from "../lib/playerAuth";
import { hasRoomPlayerNameCollision } from "../lib/roomPlayerIdentity";
import {
  pickBotIdentity,
  makeBotPlayer,
  scheduleBotsForRound,
  resolveCategoriesForRound,
  rushBotSubmits,
  cleanupBotRoom,
  cleanupStaleBotRooms,
  startBotTimerRecovery,
} from "../lib/multiplayerBot";

const router: IRouter = Router();

// Settlement-claim table is also initialized eagerly so an API request that
// reaches final settlement during a cold start never races the general DB
// bootstrap. The claim is keyed by the immutable room ID, not the recyclable
// room code. ensureIndexes() creates the same table idempotently as well.
const multiplayerSettlementClaimsReady = db.execute(sql`
  CREATE TABLE IF NOT EXISTS multiplayer_settlement_claims (
    room_id integer NOT NULL,
    player_id text NOT NULL,
    created_at timestamp NOT NULL DEFAULT NOW(),
    PRIMARY KEY (room_id, player_id)
  )
`).catch((err) => {
  console.error("[rooms] failed to initialize multiplayer settlement claims:", err);
  throw err;
});

const multiplayerAuxClaimsReady = db.execute(sql`
  CREATE TABLE IF NOT EXISTS multiplayer_settlement_aux_claims (
    room_id integer NOT NULL,
    player_id text NOT NULL,
    effect text NOT NULL,
    created_at timestamp NOT NULL DEFAULT NOW(),
    PRIMARY KEY (room_id, player_id, effect)
  )
`).catch((err) => {
  console.error("[rooms] failed to initialize multiplayer auxiliary settlement claims:", err);
  throw err;
});

async function markMultiplayerAuxClaim(roomId: number, playerId: string, effect: "season" | "halloween") {
  await multiplayerAuxClaimsReady;
  await db.execute(sql`
    INSERT INTO multiplayer_settlement_aux_claims (room_id, player_id, effect)
    VALUES (${roomId}, ${playerId}, ${effect})
    ON CONFLICT (room_id, player_id, effect) DO NOTHING
  `);
}
// ── Round duration model ─────────────────────────────────────────────────
// Mirrors the client's RANDOM_MIN/MAX so deadlines computed on the server
// match what the client expects when it falls back to local rendering.
const ROUND_TIME_DEFAULT = 60;
const RANDOM_MIN = 15;
const RANDOM_MAX = 55;
function randomRoundDuration(roomCode: string, round: number, letter: string): number {
  const seed = `${roomCode}|${round}|${letter}`;
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const positive = Math.abs(hash);
  const range = RANDOM_MAX - RANDOM_MIN + 1;
  return RANDOM_MIN + (positive % range);
}
function roundDurationSecs(room: any): number {
  if (room.gameMode === "blitz") return 30;
  if (room.gameMode === "random") {
    return randomRoundDuration(room.roomCode, room.currentRound ?? 1, room.currentLetter ?? "A");
  }
  return ROUND_TIME_DEFAULT;
}

// Mirror of client normalizeForScore — strip accents, lower, keep a-z + ñ + spaces.
function normalizeWord(word: string): string {
  return word.trim().toLowerCase()
    .replace(/ñ/g, "~")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/~/g, "ñ")
    .replace(/[^a-zñ\s]/g, "")
    .trim();
}

/**
 * Authoritative server-side score calculator. Mirrors client `calcScore` so
 * scores can never be tampered with: 10 pts per unique valid answer that
 * starts with the round letter. Returns score and the count of valid answers.
 */
const ALPHABET_ES = "ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("").filter(l => !["Q","X"].includes(l));

// Express's `req.params[K]` is typed `string | string[]` because the same
// route param can repeat. All STOP routes use single segments, so this helper
// narrows the value safely and keeps every `.toUpperCase()` call type-clean.
function paramStr(value: unknown): string {
  if (Array.isArray(value)) return String(value[0] ?? "");
  return String(value ?? "");
}

// Server-validated premium lookup from the unified live entitlement.
// The legacy player_scores flag is only a cache and may lag behind Play/Stripe.
async function isPlayerPremium(playerId: string | null | undefined): Promise<boolean> {
  if (!playerId) return false;
  try {
    const premium = await isUserPremium(playerId);
    void stripeStorage.updatePlayerStripeInfo(playerId, { isPremium: premium }).catch(() => {});
    return premium;
  } catch {
    return false;
  }
}

// ── SSE listeners: roomCode → set of response objects ──────────────────────
type SseClient = { res: import("express").Response; playerId: string; roomId: number };
const sseClients = new Map<string, Set<SseClient>>();

// 🛰️ Presence: a player is "online" if they currently have an open SSE
// connection to this room. Used by the stuck-sweep in /results so a player
// who closed the tab is auto-skipped immediately instead of stalling the
// round for the whole grace window.
function isPlayerOnline(code: string, roomId: number, playerId: string): boolean {
  const set = sseClients.get(code);
  if (!set || set.size === 0) return false;
  for (const c of set) if (c.roomId === roomId && c.playerId === playerId) return true;
  return false;
}

// ⏱️ Round-advance grace windows (module-level so the in-handler sweep AND the
// background sweepStuckRooms() failsafe share identical timings).
// SUBMIT_GRACE_MS: after STOP, how long we wait before zeroing non-submitters.
// PRESENCE_GRACE_MS: buffer before treating an SSE drop as "offline".
const SUBMIT_GRACE_MS = 15_000;
const PRESENCE_GRACE_MS = 4_000;

// Last persisted room version emitted to this process's SSE clients.
// roomVersion is the authoritative monotonic ordering key; updatedAt is only
// the fallback for legacy rows that still expose version 0. Comparing only
// Date#getTime() is unsafe because two PostgreSQL writes can legitimately be
// stamped with the same JavaScript-millisecond value.
type BroadcastMarker = { roomId: number; roomVersion: number; updatedAtMs: number };
const lastBroadcastMarker = new Map<string, BroadcastMarker>();

function shouldDropStaleBroadcast(code: string, roomPayload: any): boolean {
  const roomVersion = Number(roomPayload?.roomVersion ?? roomPayload?.room_version ?? 0);
  const updatedAtMs = roomPayload?.updatedAt instanceof Date
    ? roomPayload.updatedAt.getTime()
    : new Date(roomPayload?.updatedAt ?? 0).getTime();
  const last = lastBroadcastMarker.get(code);
  if (!last) return false;
  const roomId = Number(roomPayload?.id);
  if (Number.isFinite(roomId) && roomId > 0 && last.roomId !== roomId) return false;

  if (roomVersion > 0 && last.roomVersion > 0) {
    return roomVersion < last.roomVersion;
  }
  if (roomVersion === 0 && last.roomVersion > 0) return true;
  if (roomVersion > 0 && last.roomVersion === 0) return false;
  return Number.isFinite(updatedAtMs) && updatedAtMs < last.updatedAtMs;
}

function markBroadcast(code: string, roomPayload: any) {
  const roomVersion = Number(roomPayload?.roomVersion ?? roomPayload?.room_version ?? 0);
  const updatedAtMs = roomPayload?.updatedAt instanceof Date
    ? roomPayload.updatedAt.getTime()
    : new Date(roomPayload?.updatedAt ?? 0).getTime();
  lastBroadcastMarker.set(code, { roomId: Number(roomPayload?.id) || 0, roomVersion, updatedAtMs });
}

function broadcastRoom(code: string, roomPayload: object) {
  const room = roomPayload as any;
  if (shouldDropStaleBroadcast(code, room)) return;
  markBroadcast(code, room);

  const clients = sseClients.get(code);
  if (!clients || clients.size === 0) return;
  const memberIds = new Set(
    Array.isArray(room.players)
      ? room.players.map((p: any) => p?.playerId).filter(Boolean)
      : [],
  );
  const isHalloweenPreview = parseBluffMeta(room.stopperJson)?.halloweenPreview === true;

  for (const client of [...clients]) {
    try {
      if (Number(room?.id) !== Number(client.roomId)) {
        client.res.end();
        clients.delete(client);
        continue;
      }
      if ((room.isPublic === false || isHalloweenPreview) && !memberIds.has(client.playerId)) {
        client.res.end();
        clients.delete(client);
        continue;
      }
      const payload = room.isPublic === true && !memberIds.has(client.playerId)
        ? sanitizeRoomForSpectator(room)
        : room;
      client.res.write(`data: ${JSON.stringify(payload)}\n\n`);
    } catch {
      clients.delete(client);
    }
  }
  if (clients.size === 0) sseClients.delete(code);
}

// Format room AND broadcast to SSE clients at the same time
function broadcastAndFormat(room: any) {
  const formatted = formatRoom(room);
  const code = formatted.roomCode as string;
  if (shouldDropStaleBroadcast(code, formatted)) return formatted;
  markBroadcast(code, formatted);
  broadcastRoom(code, formatted);
  return formatted;
}

// Deps bundle passed to the bot module so it can broadcast room updates
// after it submits / advances rounds. Defined as a getter so it captures
// the latest reference to the local functions above.
const botDeps = {
  broadcast: (code: string, payload: object) => broadcastRoom(code, payload),
  formatRoom: (room: any) => formatRoom(room),
  // Keep bot-driven round transitions on the exact same side-effect path
  // as human /results and the stuck-room sweeper.
  onRoundAdvanced: (room: any, players: any[], newStatus: string) =>
    applyRoundAdvanceSideEffects(room, players, newStatus),
  getRoundCategories: (room: any) => {
    const code = String(room.roomCode ?? "").toUpperCase();
    const cfg = getRoomPack(code, room.id);
    const persistedMeta = parseBluffMeta(room.stopperJson) ?? {};
    const pack = cfg?.pack ?? persistedMeta.categoryPack ?? "standard";
    const customCategories = cfg?.customCategories ??
      (Array.isArray(persistedMeta.customCategories) ? persistedMeta.customCategories : undefined);
    return resolveCategoriesForRound(
      pack,
      room.currentLetter ?? "A",
      room.currentRound ?? 1,
      customCategories,
    );
  },
};

// Reconstruct bot round timers after API restarts or on another Railway instance.
startBotTimerRecovery(botDeps);

// ── In-memory stores (ephemeral, no DB needed) ─────────────────────────────
type Reaction = { id: string; emoji: string; playerName: string; ts: number };
const roomReactions = new Map<string, { roomId: number; items: Reaction[] }>();
// Pack selection for each room. "custom" requires a premium host and carries
// the actual categories list + a human label (so all clients see the same
// set without needing to load the host's private custom pack collection).
type RoomPackConfig = {
  pack: "standard" | "crazy" | "mix" | "custom";
  customCategories?: string[];
  customLabel?: string;
};
const roomCategoryPacks = new Map<string, { roomId: number; config: RoomPackConfig }>();
function getRoomPack(code: string, roomId: number): RoomPackConfig | undefined {
  const entry = roomCategoryPacks.get(code);
  if (!entry || entry.roomId !== roomId) return undefined;
  return entry.config;
}
function setRoomPack(code: string, roomId: number, config: RoomPackConfig): void {
  roomCategoryPacks.set(code, { roomId, config });
}

type QuickPhrase = { id: string; playerName: string; text: string; ts: number };
const roomPhrases = new Map<string, { roomId: number; items: QuickPhrase[] }>();

// Live typing presence — playerId → { name, ts }. Stale after 3 seconds.
const roomTyping = new Map<string, Map<string, { roomId: number; round: number; name: string; ts: number }>>();
function getTyping(code: string, roomId: number, round: number, excludeId?: string): { playerId: string; playerName: string }[] {
  const m = roomTyping.get(code);
  if (!m) return [];
  const cutoff = Date.now() - 3000;
  const out: { playerId: string; playerName: string }[] = [];
  for (const [pid, info] of [...m.entries()]) {
    if (info.roomId !== roomId || info.round !== round || info.ts < cutoff) { m.delete(pid); continue; }
    if (excludeId && pid === excludeId) continue;
    out.push({ playerId: pid, playerName: info.name });
  }
  return out;
}

// 🕵️ Live in-progress responses (for spy/peek mechanic). Stale after 5s.
// playerId → { name, responses, round, letter, ts }
// Round/letter are persisted in-memory with the draft so a response from a
// previous round can never be replayed as if it belonged to the current one.
const roomLiveResponses = new Map<string, Map<string, {
  roomId: number;
  name: string;
  responses: Record<string, string>;
  round: number;
  letter: string;
  ts: number;
  seq: number;
  sessionId: string;
}>>();
// roomCode → map of playerId → spy uses this round.
// Free players: 1 use/round. Premium players: 2 uses/round.
const roomSpyUsage = new Map<string, { roomId: number; uses: Map<string, number> }>();
const SPY_LIMIT_FREE = 1;
const SPY_LIMIT_PREMIUM = 2;

// Rematch links — oldCode → newCode (in-memory, ephemeral)
const roomRematch = new Map<string, { roomId: number; rematchCode: string }>();

// 👏 Votos a "Jugada de la ronda" — 1 voto por ronda por jugador.
// Key: roomCode → Map<`${round}:${voterId}`, FunVote>
type FunVote = {
  roomId: number;
  round: number;
  voterId: string;
  votedPlayerId: string;
  category: string;
  answer: string;
};
type HalloweenRoomScare = {
  roomId: number;
  id: string;
  playerId: string;
  scareId: "clown" | "horrorMask" | "hauntedDoll" | "creepyDoll" | "demonMask";
  playerName: string;
  round: number;
  ts: number;
};
const roomHalloweenScares = new Map<string, HalloweenRoomScare>();
const halloweenScareCooldowns = new Map<string, number>();

function getHalloweenScareEvent(code: string, roomId: number, currentRound: number | null | undefined): HalloweenRoomScare | null {
  const event = roomHalloweenScares.get(code);
  if (!event || event.roomId !== roomId) {
    if (event) roomHalloweenScares.delete(code);
    return null;
  }
  if (event.round !== (currentRound ?? 0)) {
    roomHalloweenScares.delete(code);
    return null;
  }
  if (Date.now() - event.ts > 4500) {
    roomHalloweenScares.delete(code);
    return null;
  }
  return event;
}

function halloweenEventAllowed(req: any): boolean {
  if (isHalloweenPreviewAuthorized(req)) return true;
  const now = Date.now();
  return now >= Date.parse("2026-10-15T00:00:00Z") && now < Date.parse("2026-11-03T00:00:00Z");
}

const roomFunVotes = new Map<string, Map<string, FunVote>>();
function getFunVotes(code: string, roomId: number, round?: number): FunVote[] {
  const m = roomFunVotes.get(code);
  if (!m) return [];
  const votes = Array.from(m.values()).filter(v => v.roomId === roomId);
  return typeof round === "number" ? votes.filter(v => v.round === round) : votes;
}

const QUICK_PHRASES = [
  "¡Buena!", "¡Trampa! 😤", "¡Revanche!", "¡Eso no vale!",
  "🔥 ¡Brillante!", "😂 ¡Me ganaste!", "¡GG!", "🤔 ¡Difícil esa!",
];

function getPhrases(code: string, roomId?: number): QuickPhrase[] {
  const entry = roomPhrases.get(code);
  if (!entry || (roomId !== undefined && entry.roomId !== roomId)) return [];
  const cutoff = Date.now() - 30_000;
  return entry.items.filter(p => p.ts > cutoff);
}

const VALID_REACTIONS = ["🔥", "❤️", "😂", "👑", "🎯", "😤", "💪", "🤯"];

function getReactions(code: string, roomId?: number): Reaction[] {
  const entry = roomReactions.get(code);
  if (!entry || (roomId !== undefined && entry.roomId !== roomId)) return [];
  const fresh = entry.items.filter(r => Date.now() - r.ts < 8000);
  if (fresh.length !== entry.items.length) roomReactions.set(code, { roomId: entry.roomId, items: fresh });
  return fresh;
}

function generateRoomCode(): string {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code = "";
  for (let i = 0; i < 6; i++) {
    code += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return code;
}

function parsePlayers(json: string): any[] {
  try { return JSON.parse(json); } catch { return []; }
}

function parseStopper(json: string | null): any | null {
  if (!json) return null;
  try { return JSON.parse(json); } catch { return null; }
}

function randomLetter(): string {
  return ALPHABET_ES[Math.floor(Math.random() * ALPHABET_ES.length)];
}

function parseBluffMeta(json: string | null): any | null {
  if (!json) return null;
  try { return JSON.parse(json); } catch { return null; }
}

// ============================================================
// 🆕 OBTENER COSMÉTICOS DE PLAYER_SCORES PARA UNA LISTA DE PLAYERS
// ============================================================
async function fetchCosmeticsForPlayers(playerIds: string[]): Promise<Record<string, { profilePicture: string | null, equippedAvatar: string | null, equippedFrame: string | null, equippedBackground: string | null, equippedTitle: string | null }>> {
  if (playerIds.length === 0) return {};
  try {
    const rows = await db
      .select({
        playerId: playerScoresTable.playerId,
        profilePicture: playerScoresTable.profilePicture,
        equippedAvatar: playerScoresTable.equippedAvatar,
        equippedFrame: playerScoresTable.equippedFrame,
        equippedBackground: playerScoresTable.equippedBackground,
        equippedTitle: playerScoresTable.equippedTitle,
      })
      .from(playerScoresTable)
      .where(inArray(playerScoresTable.playerId, playerIds));
    const map: Record<string, any> = {};
    for (const row of rows) {
      map[row.playerId] = {
        profilePicture: row.profilePicture ?? null,
        equippedAvatar: row.equippedAvatar ?? null,
        equippedFrame: row.equippedFrame ?? null,
        equippedBackground: row.equippedBackground ?? null,
        equippedTitle: row.equippedTitle ?? null,
      };
    }
    return map;
  } catch {
    return {};
  }
}

// ============================================================
// FORMAT ROOM – ahora con opción de incluir cosméticos
// ============================================================
function formatRoom(room: any, cosmeticsMap?: Record<string, any>) {
  const meta = parseBluffMeta(room.stopperJson);
  const code = room.roomCode as string;
  const persistedPack = meta?.categoryPack;
  const persistedCustomCategories = Array.isArray(meta?.customCategories)
    ? meta.customCategories
    : null;
  const persistedCustomLabel = typeof meta?.customPackLabel === "string"
    ? meta.customPackLabel
    : null;
  const durationSecs = roundDurationSecs(room);
  const startedAtRaw = meta?.roundStartedAt;
  const roundStartedAt = typeof startedAtRaw === "number" ? startedAtRaw : null;
  const roundEndsAt = roundStartedAt ? roundStartedAt + durationSecs * 1000 : null;

  let players = parsePlayers(room.playersJson);
  // Si se proporcionan cosméticos, fusionarlos con cada jugador
  if (cosmeticsMap) {
    players = players.map((p: any) => ({
      ...p,
      picture: cosmeticsMap[p.playerId]?.profilePicture ?? p.picture ?? null,
      equippedAvatar: cosmeticsMap[p.playerId]?.equippedAvatar ?? null,
      equippedFrame: cosmeticsMap[p.playerId]?.equippedFrame ?? null,
      equippedBackground: cosmeticsMap[p.playerId]?.equippedBackground ?? null,
      equippedTitle: cosmeticsMap[p.playerId]?.equippedTitle ?? null,
    }));
  }
  // Session attribution is private server metadata, never part of room/SSE payloads.
  players = players.map(({ _analyticsContext, ...player }: any) => player);

  return {
    id: room.id,
    roomCode: code,
    hostId: room.hostId,
    hostName: room.hostName || "",
    status: room.status,
    currentLetter: room.currentLetter,
    currentRound: room.currentRound,
    maxRounds: room.maxRounds,
    maxPlayers: room.maxPlayers ?? 8,
    gameMode: room.gameMode ?? "classic",
    categoryPack: getRoomPack(code, room.id)?.pack ?? persistedPack ?? "standard",
    customCategories: getRoomPack(code, room.id)?.customCategories ?? persistedCustomCategories,
    customPackLabel: getRoomPack(code, room.id)?.customLabel ?? persistedCustomLabel,
    language: room.language,
    isPublic: room.isPublic ?? false,
    players,
    stopper: meta?.stopper ?? null,
    bluffData: meta?.bluffVotes ?? null,
    bluffVoteDeadline: meta?.bluffDeadline ?? null,
    roundStartedAt,
    roundEndsAt,
    roundDurationSecs: durationSecs,
    serverNow: Date.now(),
    reactions: getReactions(code, room.id),
    halloweenScare: getHalloweenScareEvent(code, room.id, room.currentRound),
    phrases: getPhrases(code, room.id),
    typing: getTyping(code, room.id, room.currentRound ?? 0),
    // Persisted rematch survives process restarts; memory map is only a fast-path.
    rematchCode: roomRematch.get(code)?.roomId === room.id ? roomRematch.get(code)!.rematchCode : (meta?.rematchCode ?? null),
    funVotes: getFunVotes(code, room.id, room.currentRound),
    createdAt: room.createdAt,
    // Internal version marker used to order SSE snapshots across concurrent
    // request/bot completions. Harmless to clients and not user-controlled.
    updatedAt: room.updatedAt,
    roomVersion: Number(room.roomVersion ?? room.room_version ?? 0),
  };
}

// Minimal, non-identifying view of a private room for non-members. Carries just
// enough for the client to validate existence/joinability (and for the resume
// banner to detect "I'm not a member" — players is empty so membership is false)
// without leaking who is inside, their scores, or in-round answers.
function sanitizedRoomPreview(full: any) {
  return {
    id: full.id,
    roomCode: full.roomCode,
    status: full.status,
    isPublic: full.isPublic,
    gameMode: full.gameMode,
    language: full.language,
    currentRound: full.currentRound,
    maxRounds: full.maxRounds,
    maxPlayers: full.maxPlayers,
    playerCount: Array.isArray(full.players) ? full.players.length : 0,
    players: [],
    hostId: null,
    restricted: true,
  };
}

function formatRoomForRequester(req: any, room: any) {
  const full = formatRoom(room);
  const players = parsePlayers(room.playersJson);
  // Room membership must be derived from the signed per-tab token. A
  // caller-asserted guest ID is not a credential and must not unlock a room.
  const viewerId = readPlayerIdPreferHeader(req) || "";
  const isMember =
    !!viewerId &&
    (full.hostId === viewerId || players.some((p: any) => p?.playerId === viewerId));
  if (isMember) return full;
  return full.isPublic === true ? sanitizeRoomForSpectator(full) : sanitizedRoomPreview(full);
}

// Resolve bluff votes: majority "lie" = caught, otherwise not caught. Adjust scores.
function resolveBluffs(players: any[], bluffVotes: Record<string, any>): any[] {
  return players.map((p: any) => {
    if (!p.bluffedCategories?.length || !bluffVotes[p.playerId]) return p;
    const voteMap = bluffVotes[p.playerId]; // { cat: { voterId: "lie"|"real" } }
    let scoreAdjust = 0;
    const bluffResults: any[] = [];
    for (const cat of p.bluffedCategories) {
      const votes = Object.values(voteMap[cat] ?? {}) as string[];
      const lieCnt = votes.filter(v => v === "lie").length;
      // Shield is an authoritative immunity: lie votes may still be displayed
      // for transparency, but they cannot catch the protected player.
      const caught = !p.bluffImmune && votes.length > 0 && lieCnt > votes.length / 2;
      scoreAdjust += caught ? -10 : 20;
      bluffResults.push({ cat, caught, votes: voteMap[cat] ?? {} });
    }
    return { ...p, score: (p.score || 0) + scoreAdjust, bluffResults };
  });
}

// Auto-submit all non-guest players' scores to the global leaderboard when the game ends.
// The core settlement is DB-idempotent: one (room, player) claim owns the entire
// player score/history transaction. Concurrent/replayed callers therefore become
// no-ops instead of paying XP/coins/stats twice.
async function submitAllScoresToLeaderboard(players: any[], letter: string, roomId: number, roomCode: string) {
  // Guests with a server-signed player identity receive the same persistent
  // leaderboard settlement as registered players. The room routes verify and
  // canonicalize that identity before storing the participant in the room.
  // Bots remain excluded from player-owned scores and game history.
  const leaderboardPlayers = players.filter((p: any) => p && !p.isBot);
  const sorted = [...leaderboardPlayers].sort((a, b) => {
    const ds = (b.score || 0) - (a.score || 0);
    if (ds !== 0) return ds;
    const sa = a.wasStopper ? 1 : 0;
    const sb = b.wasStopper ? 1 : 0;
    if (sa !== sb) return sb - sa;
    const fa = typeof a.finishedAt === "number" ? a.finishedAt : Number.MAX_SAFE_INTEGER;
    const fb = typeof b.finishedAt === "number" ? b.finishedAt : Number.MAX_SAFE_INTEGER;
    if (fa !== fb) return fa - fb;
    return String(a.playerId || "").localeCompare(String(b.playerId || ""));
  });
  const winner = sorted[0];
  // Streak dates are local to each player; global room timing remains UTC/instant-based.
  const normalizedRoomCode = String(roomCode || "").toUpperCase();
  const [settlementRoom] = await db.select({ stopperJson: roomsTable.stopperJson })
    .from(roomsTable)
    .where(eq(roomsTable.id, roomId))
    .limit(1);
  const halloweenPreview = parseBluffMeta(settlementRoom?.stopperJson)?.halloweenPreview === true;

  await multiplayerSettlementClaimsReady;
  await Promise.allSettled(leaderboardPlayers.map(async (p: any) => {
    if (!p.playerId) return;

    const rawScore = p.score || 0;
    const score = Math.round(rawScore * 1.5);
    const won = winner?.playerId === p.playerId;
    const xpBase = calcXpGain(score, won, "multiplayer");
    const storedTimezone = await lookupPlayerTimezone(p.playerId);
    const playerTimeZone = p.timeZone
      ? normalizePlayerTimeZone(p.timeZone)
      : (storedTimezone.timeZone ?? "UTC");
    // Prefer the room participant IANA timezone so daylight-saving changes
    // do not shift the local Happy Hour window by one hour.
    const happyHour = p.timeZone
      ? isHappyHourActiveForTimeZone(playerTimeZone)
      : storedTimezone.timeZone
        ? isHappyHourActiveForTimeZone(storedTimezone.timeZone)
        : storedTimezone.tzOffset !== null && isHappyHourActiveForTzOffset(storedTimezone.tzOffset);
    const xpGain = happyHour ? xpBase * HAPPY_HOUR_MULTIPLIER : xpBase;
    const coinBase = calcCoinGain(score, won, "multiplayer", false);
    const coinGain = happyHour ? coinBase * HAPPY_HOUR_MULTIPLIER : coinBase;

    // Claim + all core leaderboard/history mutations are one DB transaction.
    // If two requests race, exactly one INSERT ... ON CONFLICT wins. If the
    // transaction fails, its claim rolls back too, so a later retry can recover.
    let settlementStreak = 1;
    const claimed = await db.transaction(async (tx) => {
      const claim = await tx.execute(sql`
        INSERT INTO multiplayer_settlement_claims (room_id, player_id)
        VALUES (${roomId}, ${p.playerId})
        ON CONFLICT (room_id, player_id) DO NOTHING
        RETURNING player_id
      `);
      if ((claim.rows?.length ?? 0) === 0) return false;

      // 🔒 Serialize concurrent settlements for the same player. Without
      // a row lock, two rooms finishing at once can both read the same streak
      // and one increment is lost even though score/gamesPlayed use atomic SQL.
      await tx.execute(sql`SELECT player_id FROM player_scores WHERE player_id = ${p.playerId} FOR UPDATE`);

      // Account deletion can commit before this settlement reaches the lock.
      // In that case player_scores is gone but the durable revocation remains.
      // Never let a late room settlement recreate the deleted account.
      const revoked = await tx.execute(sql`
        SELECT 1
        FROM revoked_player_ids
        WHERE player_id = ${p.playerId}
        LIMIT 1
      `);
      if ((revoked.rows?.length ?? 0) > 0) return false;

      const existing = await tx
        .select({
          lastPlayedDate: playerScoresTable.lastPlayedDate,
          currentStreak: playerScoresTable.currentStreak,
          longestStreak: playerScoresTable.longestStreak,
          avatarColor: playerScoresTable.avatarColor,
          streakDaysJson: playerScoresTable.streakDaysJson,
          xp: playerScoresTable.xp,
          level: playerScoresTable.level,
          coins: playerScoresTable.coins,
        })
        .from(playerScoresTable)
        .where(eq(playerScoresTable.playerId, p.playerId))
        .limit(1);

      const { newStreak, updatedToday } = calculateStreak(
        existing[0]?.lastPlayedDate ?? null,
        existing[0]?.currentStreak ?? 0,
        playerTimezone.timeZone ?? "UTC",
      );
      const newLongest = Math.max(existing[0]?.longestStreak ?? 0, newStreak);
      settlementStreak = newStreak;
      const playerToday = new Intl.DateTimeFormat("en-CA", {
        timeZone: playerTimezone.timeZone ?? "UTC",
        year: "numeric", month: "2-digit", day: "2-digit",
      }).format(new Date());
      const newStreakDaysJson = updatedToday
        ? appendStreakDay(existing[0]?.streakDaysJson, playerToday)
        : undefined;
      const newXp = (existing[0]?.xp ?? 0) + xpGain;
      const newLevel = calcLevel(newXp);

      if (existing.length > 0) {
        await tx.update(playerScoresTable)
          .set({
            playerName: p.playerName,
            avatarColor: p.avatarColor ?? existing[0].avatarColor,
            totalScore: sql`${playerScoresTable.totalScore} + ${score}`,
            xp: sql`${playerScoresTable.xp} + ${xpGain}`,
            level: sql`GREATEST(${playerScoresTable.level}, ${newLevel})`,
            coins: sql`${playerScoresTable.coins} + ${coinGain}`,
            gamesPlayed: sql`${playerScoresTable.gamesPlayed} + 1`,
            wins: sql`${playerScoresTable.wins} + ${won ? 1 : 0}`,
            ...(updatedToday ? {
              currentStreak: newStreak,
              longestStreak: newLongest,
              lastPlayedDate: today,
              streakDaysJson: newStreakDaysJson,
            } : {}),
            updatedAt: new Date(),
          })
          .where(eq(playerScoresTable.playerId, p.playerId));
      } else {
        await tx.insert(playerScoresTable).values({
          playerId: p.playerId,
          playerName: p.playerName,
          avatarColor: p.avatarColor ?? "#e53e3e",
          totalScore: score,
          xp: xpGain,
          level: calcLevel(xpGain),
          coins: coinGain,
          gamesPlayed: 1,
          wins: won ? 1 : 0,
          currentStreak: 1,
          longestStreak: 1,
          lastPlayedDate: today,
          streakDaysJson: JSON.stringify([today]),
        }).onConflictDoUpdate({
          target: playerScoresTable.playerId,
          set: {
            playerName: p.playerName,
            avatarColor: p.avatarColor ?? "#e53e3e",
            totalScore: sql`${playerScoresTable.totalScore} + ${score}`,
            xp: sql`${playerScoresTable.xp} + ${xpGain}`,
            level: sql`GREATEST(${playerScoresTable.level}, ${newLevel})`,
            coins: sql`${playerScoresTable.coins} + ${coinGain}`,
            gamesPlayed: sql`${playerScoresTable.gamesPlayed} + 1`,
            wins: sql`${playerScoresTable.wins} + ${won ? 1 : 0}`,
            updatedAt: new Date(),
          },
        });
      }

      await tx.insert(gameHistoryTable).values({
        playerId: p.playerId,
        score,
        letter,
        mode: "multiplayer",
        won,
      });
      return true;
    });

    if (!claimed) return;

    void recordTrustedAnalyticsEvent({
      eventName: "game_complete",
      playerId: p.playerId,
      sessionId: p._analyticsContext?.sessionId,
      platform: p._analyticsContext?.platform,
      appVersion: p._analyticsContext?.appVersion,
      language: p._analyticsContext?.language,
      mode: "multiplayer",
      metadata: { source: "server_room_result", roomCode: normalizedRoomCode, roomId },
    }).catch((err) => console.error("[analytics] trusted multiplayer game_complete failed:", err));

    const validWords = Number.isFinite(p.validAnswerCount) ? Math.max(0, Math.floor(p.validAnswerCount)) : 0;
    const halloweenApplicable = getHalloweenEventYear(new Date(), halloweenPreview) !== null;
    try {
      const halloweenResult = await recordHalloweenEvent(p.playerId, "game_completed", `multiplayer:${roomId}:${p.playerId}`, halloweenPreview);
      if (!halloweenApplicable || halloweenResult !== null) await markMultiplayerAuxClaim(roomId, p.playerId, "halloween");
    } catch (err) { console.error("[halloween] trusted multiplayer completion failed:", err); }

    const seasonOk = await recordAuthoritativeSeasonEvents(p.playerId, [
      { type: "play_game", value: 1 },
      ...(won ? [{ type: "win_game", value: 1 }] : []),
      ...(rawScore > 0 ? [{ type: "round_score", value: rawScore }] : []),
      ...(validWords > 0 ? [{ type: "valid_words", value: validWords }] : []),
      { type: "streak", value: settlementStreak },
    ], `multiplayer:${roomId}:${p.playerId}`);
    if (seasonOk) await markMultiplayerAuxClaim(roomId, p.playerId, "season");
  }));
}

async function recoverMultiplayerAuxiliaryEffects(room: any, players: any[]): Promise<boolean> {
  // Recovery may run during a cold start; wait for the eager table creation before querying it.
  await multiplayerAuxClaimsReady;
  const eligible = players.filter((p: any) => p && !p.isBot && p.playerId && p.loginMethod !== "guest");
  if (eligible.length === 0) return true;
  const halloweenPreview = parseBluffMeta(room.stopperJson)?.halloweenPreview === true;
  // Match normal settlement: guests compete for the win but remain ineligible for persistent rewards.
  const scoringPlayers = players.filter((p: any) => p && !p.isBot);
  const sorted = [...scoringPlayers].sort((a, b) => {
    const ds = (b.score || 0) - (a.score || 0);
    if (ds !== 0) return ds;
    const sa = a.wasStopper ? 1 : 0, sb = b.wasStopper ? 1 : 0;
    if (sa !== sb) return sb - sa;
    const fa = typeof a.finishedAt === "number" ? a.finishedAt : Number.MAX_SAFE_INTEGER;
    const fb = typeof b.finishedAt === "number" ? b.finishedAt : Number.MAX_SAFE_INTEGER;
    if (fa !== fb) return fa - fb;
    return String(a.playerId || "").localeCompare(String(b.playerId || ""));
  });
  const winnerId = sorted[0]?.playerId;

  // Recovery can run after later games have already updated player_scores.
  // Reconstruct the streak as it stood on THIS finished game's date from the
  // durable streak-day history instead of trusting the now-current streak.
  function streakForSettlementDate(
    streakDaysJson: unknown,
    finishedAt: unknown,
    fallback: number,
    timeZone: string,
  ): number {
    if (typeof finishedAt !== "number" || !Number.isFinite(finishedAt)) return fallback;
    let parsed: unknown;
    try { parsed = JSON.parse(String(streakDaysJson ?? "[]")); } catch { return fallback; }
    if (!Array.isArray(parsed)) return fallback;
    const days = new Set(parsed.filter((d): d is string =>
      typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d)
    ));
    let target = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date(finishedAt));
    if (!days.has(target)) return fallback;

    let count = 0;
    let [year, month, day] = target.split("-").map(Number);
    while (days.has(target)) {
      count++;
      const previous = new Date(Date.UTC(year, month - 1, day - 1, 12));
      year = previous.getUTCFullYear();
      month = previous.getUTCMonth() + 1;
      day = previous.getUTCDate();
      target = new Intl.DateTimeFormat("en-CA", {
        timeZone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).format(previous);
    }
    return count;
  }

  for (const p of eligible) {
    const eventKey = `multiplayer:${room.id}:${p.playerId}`;
    const auxRows = await db.execute(sql`SELECT effect FROM multiplayer_settlement_aux_claims WHERE room_id = ${room.id} AND player_id = ${p.playerId}`);
    const aux = new Set((auxRows.rows ?? []).map((r: any) => String(r.effect)));
    if (aux.has("season") && aux.has("halloween")) continue;
    const existingSeasonEvent = await db.execute(sql`SELECT 1 FROM season_event_claims WHERE event_key = ${eventKey} LIMIT 1`);
    const won = winnerId === p.playerId;
    const rawScore = Number.isFinite(p.score) ? Math.max(0, Math.floor(p.score)) : 0;
    const validWords = Number.isFinite(p.validAnswerCount) ? Math.max(0, Math.floor(p.validAnswerCount)) : 0;
    const scoreRow = await db.select({
      currentStreak: playerScoresTable.currentStreak,
      streakDaysJson: playerScoresTable.streakDaysJson,
    }).from(playerScoresTable).where(eq(playerScoresTable.playerId, p.playerId)).limit(1);
    const storedTimezone = await lookupPlayerTimezone(p.playerId);
    const playerTimeZone = p.timeZone ? normalizePlayerTimeZone(p.timeZone) : (storedTimezone.timeZone ?? "UTC");
    const streak = streakForSettlementDate(
      scoreRow[0]?.streakDaysJson,
      p.finishedAt,
      scoreRow[0]?.currentStreak ?? 0,
      playerTimeZone,
    );
    if (!aux.has("season") && (existingSeasonEvent.rows ?? []).length === 0) {
      const seasonOk = await recordAuthoritativeSeasonEvents(p.playerId, [
        { type: "play_game", value: 1 }, ...(won ? [{ type: "win_game", value: 1 }] : []),
        ...(rawScore > 0 ? [{ type: "round_score", value: rawScore }] : []), ...(validWords > 0 ? [{ type: "valid_words", value: validWords }] : []),
        ...(streak > 0 ? [{ type: "streak", value: streak }] : []),
      ], eventKey);
      if (seasonOk) await markMultiplayerAuxClaim(room.id, p.playerId, "season");
    } else if (!aux.has("season")) await markMultiplayerAuxClaim(room.id, p.playerId, "season");
    if (!aux.has("halloween")) {
      const halloweenApplicable = getHalloweenEventYear(new Date(), halloweenPreview) !== null;
      const halloweenResult = await recordHalloweenEvent(p.playerId, "game_completed", eventKey, halloweenPreview);
      if (!halloweenApplicable || halloweenResult !== null) await markMultiplayerAuxClaim(room.id, p.playerId, "halloween");
    }
  }

  // A transient season-event failure can return false without throwing. Verify
  // durable claims so the caller can retry incomplete auxiliary recovery.
  const claimRows = await db.execute(sql`
    SELECT player_id, effect
    FROM multiplayer_settlement_aux_claims
    WHERE room_id = ${room.id} AND effect IN ('season', 'halloween')
  `);
  const completed = new Set((claimRows.rows ?? []).map((row: any) => `${row.player_id}:${row.effect}`));
  return eligible.every((p: any) =>
    completed.has(`${p.playerId}:season`) && completed.has(`${p.playerId}:halloween`)
  );
}

// Run the stuck-player sweep and, if everyone is ready, compute the next
// round state. Extracted so BOTH the /results handler and the background
// sweepStuckRooms() failsafe use identical logic — otherwise the round could
// only ever advance when a /results POST physically arrives, which deadlocks
// the whole table if the last pending player's submission is lost on the wire.
// The instant a round "ended" for grace-window math: an explicit STOP if one
// was pressed, otherwise the natural timer deadline (roundStartedAt + duration).
// This lets the failsafe sweep advance BOTH rounds that were STOPped AND rounds
// that simply ran out of time without anyone pressing STOP — both can otherwise
// deadlock if a player's /results never reaches the server.
function roundEndTimestamp(room: any): number | undefined {
  const meta = parseBluffMeta(room.stopperJson);
  const explicitStop: number | undefined =
    meta?.stopTimestamp ?? meta?.stopper?.stopTimestamp;
  if (typeof explicitStop === "number") return explicitStop;
  const startedAt = meta?.roundStartedAt;
  if (typeof startedAt === "number") return startedAt + roundDurationSecs(room) * 1000;
  return undefined;
}

function finalizeRoundState(room: any, players: any[]): {
  sweptPlayers: any[];
  newStatus: string;
  newLetter: string | null;
  newRound: number;
  newStopperJson: string | null;
} {
  const codeUpper = (room.roomCode as string).toUpperCase();
  const endTs = roundEndTimestamp(room);

  const sweptPlayers = (() => {
    if (!endTs) return players;
    const sinceStop = Date.now() - endTs;
    const gracePassed = sinceStop > SUBMIT_GRACE_MS;
    // Only treat "offline" as fatal AFTER the presence buffer: a one-second
    // SSE blip on a 4G network shouldn't zero a player whose /results is
    // already on the wire.
    const presenceArmed = sinceStop > PRESENCE_GRACE_MS;
    return players.map((p: any) => {
      if (p.isReady) return p;
      const lightningUsedThisRound =
        p.powerCard === "lightning" &&
        p.powerCardUsed === true &&
        p.powerCardUsedRound === room.currentRound;
      const playerEndTs = endTs + (lightningUsedThisRound ? 15_000 : 0);
      const playerGracePassed = Date.now() - playerEndTs > SUBMIT_GRACE_MS;
      const playerPresenceArmed = Date.now() - playerEndTs > PRESENCE_GRACE_MS;
      if (playerGracePassed) {
        return { ...p, isReady: true, roundScore: 0, validAnswerCount: 0, finishedAt: Date.now() };
      }
      if (playerPresenceArmed && !isPlayerOnline(codeUpper, room.id, p.playerId)) {
        return { ...p, isReady: true, roundScore: 0, finishedAt: Date.now() };
      }
      return p;
    });
  })();

  const allReady = sweptPlayers.every((p: any) => p.isReady);

  let newStatus = room.status;
  let newLetter = room.currentLetter;
  let newRound = room.currentRound;
  let newStopperJson = room.stopperJson;

  if (allReady) {
    // Check if any player bluffed
    const bluffers = sweptPlayers.filter((p: any) => p.bluffedCategories?.length > 0);
    const nonBluffers = sweptPlayers.filter((p: any) => !p.bluffedCategories?.length);

    if (bluffers.length > 0 && nonBluffers.length > 0) {
      // Enter bluff-voting phase: give opponents 15 seconds to vote
      const bluffDeadline = new Date(Date.now() + 15_000).toISOString();
      const bluffVotes: Record<string, any> = {};
      for (const b of bluffers) {
        bluffVotes[b.playerId] = {};
        for (const cat of b.bluffedCategories) {
          bluffVotes[b.playerId][cat] = {}; // { voterId: "lie"|"real" }
        }
      }
      const existingMeta = parseBluffMeta(room.stopperJson);
      newStopperJson = JSON.stringify({
        categoryPack: existingMeta?.categoryPack,
        customCategories: existingMeta?.customCategories,
        customPackLabel: existingMeta?.customPackLabel,
        halloweenPreview: existingMeta?.halloweenPreview === true,
        stopper: existingMeta?.stopper ?? existingMeta,
        bluffVotes,
        bluffDeadline,
      });
      newStatus = "bluffvoting";
    } else {
      // No bluffs — advance normally
      newRound = room.currentRound + 1;
      const isGameOver = newRound > room.maxRounds;
      if (isGameOver) {
        newStatus = "finished";
        newRound = room.maxRounds;
      } else {
        newStatus = "waiting";
        newLetter = randomLetter();
      }
      // 🧹 Clear stopperJson so the next /start gets a fresh roundStartedAt
      // (otherwise the old timestamp lingers and the next round's deadline
      // would start in the past on slow clients).
      const transitionMeta = parseBluffMeta(room.stopperJson) ?? {};
      newStopperJson = JSON.stringify({
        categoryPack: transitionMeta.categoryPack,
        customCategories: transitionMeta.customCategories,
        customPackLabel: transitionMeta.customPackLabel,
        halloweenPreview: transitionMeta.halloweenPreview === true,
      });
      // NOTE: side effects (leaderboard submit on game-over, spy/live map
      // cleanup) are intentionally NOT done here. They run in the CALLER via
      // applyRoundAdvanceSideEffects() and ONLY after the optimistic-concurrency
      // DB write WINS — otherwise a /results POST and the background sweeper
      // racing the same round would BOTH fire the side effects (the loser would
      // still have submitted scores to the leaderboard twice).
    }
  }

  return { sweptPlayers, newStatus, newLetter, newRound, newStopperJson };
}

// Side effects that must happen EXACTLY ONCE per round transition — only call
// this after the optimistic-concurrency update succeeded (the caller won the
// race), passing the players/state that were actually persisted.
function applyRoundAdvanceSideEffects(room: any, sweptPlayers: any[], newStatus: string) {
  if (newStatus === "waiting" || newStatus === "finished") {
    const codeUpper = (room.roomCode as string).toUpperCase();
    // 🕵️ Reset spy budgets and stale live responses for the new round.
    roomSpyUsage.delete(codeUpper);
    roomLiveResponses.delete(codeUpper);
  }
  if (newStatus === "finished") {
    // 🏆 Persist final scores to the global leaderboard exactly once.
    submitAllScoresToLeaderboard(sweptPlayers, room.currentLetter || "A", room.id, room.roomCode).catch(() => {});
  }
}

// 🚑 Background failsafe: advance rounds stuck in "stopped" past the submit
// grace window even when NO further /results POST arrives. Without this a
// round deadlocks forever if the last pending player's submission never
// reaches the server (their SSE stays "online" so the in-handler sweep never
// fires for them, and there's no other player left to trigger it).
let sweepStuckRoomsInProgress = false;
let lastFinishedSettlementRecoveryAt = 0;
const auxiliaryRecoveryStartedForRoom = new Set<number>();

async function sweepStuckRooms() {
  // The timer fires every 3 seconds, but a slow database pass can take longer.
  // Never let two full sweeps overlap and multiply database pressure.
  if (sweepStuckRoomsInProgress) return;
  sweepStuckRoomsInProgress = true;
  try {
    // Scan BOTH "stopped" (someone pressed STOP) and "playing" (the round timer
    // ran out with no STOP) — either can deadlock if a submission is lost.
    const stuck = await db.select().from(roomsTable)
      .where(or(eq(roomsTable.status, "stopped"), eq(roomsTable.status, "playing")));
    for (const room of stuck) {
      const endTs = roundEndTimestamp(room);
      // Before the grace window elapses the normal /results path still advances
      // the round; only step in once it has fully passed. A fresh/in-progress
      // "playing" round has its deadline in the future, so it's skipped here.
      if (!endTs || Date.now() - endTs <= SUBMIT_GRACE_MS) continue;

      const players = parsePlayers(room.playersJson);
      const { sweptPlayers, newStatus, newLetter, newRound, newStopperJson } =
        finalizeRoundState(room, players);

      // Nothing to persist if the sweep didn't actually move the room forward.
      if (newStatus === room.status && newRound === room.currentRound) continue;

      // Optimistic concurrency: a concurrent /results may have just advanced
      // it — guard on updatedAt so only one writer wins; retry next tick.
      const updateResult = await db.update(roomsTable)
        .set({
          playersJson: JSON.stringify(sweptPlayers),
          currentRound: newRound,
          currentLetter: newLetter,
          status: newStatus,
          stopperJson: newStopperJson,
          updatedAt: new Date(),
          roomVersion: sql`${roomsTable.roomVersion} + 1`,
        })
        .where(and(eq(roomsTable.roomCode, room.roomCode), eq(roomsTable.id, room.id), eq(roomsTable.roomVersion, room.roomVersion)))
        .returning();

      if (updateResult.length === 0) continue;

      // We won the write — now (and only now) run one-shot side effects.
      applyRoundAdvanceSideEffects(room, sweptPlayers, newStatus);
      // Push the unstuck state to every connected client (incl. the player
      // who was frozen on "Enviando…") via SSE.
      broadcastAndFormat(updateResult[0]);
    }

    // 🔁 Recovery for final settlement: the room transition to "finished" is
    // already durable, while leaderboard settlement is intentionally asynchronous.
    // If the original settlement failed (DB/network/transient error), retry it on
    // the next sweep. #291's room+player claim makes successful retries no-ops.
    // Only retry finished rooms that still have at least one unclaimed
    // non-guest player. Without this guard every 3s sweep would re-run the
    // settlement function for every finished room, including already-settled
    // games, causing avoidable DB/CPU load and repeated timezone lookups.
    // Finished-room recovery is maintenance work, not round progression.
    // Throttle the full-room scan and claims lookup to once every 30 seconds.
    if (Date.now() - lastFinishedSettlementRecoveryAt >= 30_000) {
      const finishedRooms = await db.select().from(roomsTable)
        .where(eq(roomsTable.status, "finished"));
      lastFinishedSettlementRecoveryAt = Date.now();
    // Fetch settlement claims in one round-trip instead of one query per room.
    // This keeps recovery work bounded to a single indexed lookup per sweep.
    const finishedRoomIds = finishedRooms.map((room) => room.id);
    const settlementClaimRows = finishedRoomIds.length > 0
      ? await db.execute(sql`
          SELECT room_id, player_id
          FROM multiplayer_settlement_claims
          WHERE room_id IN (${sql.join(finishedRoomIds.map((id) => sql`${id}`), sql`, `)})
        `)
      : { rows: [] };
    const claimedByRoom = new Map<number, Set<string>>();
    for (const row of (settlementClaimRows.rows ?? []) as any[]) {
      const roomId = Number(row.room_id);
      const claims = claimedByRoom.get(roomId) ?? new Set<string>();
      claims.add(String(row.player_id));
      claimedByRoom.set(roomId, claims);
    }
    for (const room of finishedRooms) {
      const players = parsePlayers(room.playersJson);
      // Core leaderboard recovery includes every human with a verified player identity, guests included.
      // Auxiliary Season/Halloween recovery remains guest-excluded.
      const eligible = players.filter((p: any) => p && !p.isBot && p.playerId);
      if (eligible.length === 0) continue;

      const claimedIds = claimedByRoom.get(room.id) ?? new Set<string>();
      const pending = eligible.filter((p: any) => !claimedIds.has(String(p.playerId)));
      if (pending.length === 0) {
        // Core settlement already succeeded; recover only auxiliary effects
        // that may have been lost if the process crashed immediately after
        // the claim transaction committed. Season/Halloween are idempotent.
        if (!auxiliaryRecoveryStartedForRoom.has(room.id)) {
          auxiliaryRecoveryStartedForRoom.add(room.id);
          void recoverMultiplayerAuxiliaryEffects(room, players).then((complete) => {
            if (!complete) auxiliaryRecoveryStartedForRoom.delete(room.id);
          }).catch((err) => {
            auxiliaryRecoveryStartedForRoom.delete(room.id);
            console.error("[sweepStuckRooms] auxiliary settlement recovery failed:", (err as Error).message);
          });
        }
        continue;
      }

      // #291 remains the final idempotency barrier if the original settlement
      // races this retry or multiple sweep ticks overlap.
      void submitAllScoresToLeaderboard(
        players,
        room.currentLetter || "A",
        room.id,
        room.roomCode,
      ).catch((err) => {
        console.error("[sweepStuckRooms] final settlement retry failed:", (err as Error).message);
      });
    }
    }

    // 🃏 Also rescue rooms stuck in "bluffvoting": resolution only happens when
    // a client polls /vote or /resolve-bluffs. If everyone closes the tab the
    // round would hang until the 6h purge. Force-resolve once the bluff deadline
    // plus the submit grace window has passed. Same CAS guard as the endpoints
    // so we never double-submit final scores.
    const stuckBluff = await db.select().from(roomsTable)
      .where(eq(roomsTable.status, "bluffvoting"));
    for (const room of stuckBluff) {
      const meta = parseBluffMeta(room.stopperJson) ?? {};
      const deadline = meta.bluffDeadline ? new Date(meta.bluffDeadline).getTime() : 0;
      if (!deadline || Date.now() - deadline <= SUBMIT_GRACE_MS) continue;

      const players = parsePlayers(room.playersJson);
      const bluffVotes = meta.bluffVotes ?? {};
      const resolved = resolveBluffs(players, bluffVotes);
      const newRound = room.currentRound + 1;
      const isGameOver = newRound > room.maxRounds;
      const newStatus = isGameOver ? "finished" : "waiting";

      const [updated] = await db.update(roomsTable)
        .set({
          playersJson: JSON.stringify(resolved),
          currentRound: isGameOver ? room.maxRounds : newRound,
          currentLetter: isGameOver ? room.currentLetter : randomLetter(),
          status: newStatus,
          stopperJson: JSON.stringify({
          categoryPack: meta.categoryPack,
          customCategories: meta.customCategories,
          customPackLabel: meta.customPackLabel,
          halloweenPreview: meta.halloweenPreview === true,
          stopper: meta.stopper,
          bluffResults: bluffVotes,
        }),
          updatedAt: new Date(),
          roomVersion: sql`${roomsTable.roomVersion} + 1`,
        })
        .where(and(
          eq(roomsTable.roomCode, room.roomCode),
          eq(roomsTable.id, room.id),
          eq(roomsTable.status, "bluffvoting"),
          eq(roomsTable.roomVersion, room.roomVersion),
        ))
        .returning();
      if (!updated) continue;
      // Reuse the same one-shot round-transition cleanup as the normal
      // resolution paths so spy/live state cannot leak into the next round.
      applyRoundAdvanceSideEffects(room, resolved, newStatus);
      broadcastAndFormat(updated);
    }
  } catch (err) {
    console.error("[sweepStuckRooms] failed:", (err as Error).message);
  } finally {
    sweepStuckRoomsInProgress = false;
  }
}

// Delete stale rooms (guests/hosts leave without cleanup).
// - "waiting" rooms older than 2 hours
// - any other state ("playing"/"stopped"/"finished"/"bluffvoting") older than 6 hours
//   so abandoned games don't accumulate as DB garbage and slow down public listings.
async function purgeStaleRooms() {
  try {
    // Purge can run immediately at module boot; never query the auxiliary claims table before its creation settles.
    await multiplayerAuxClaimsReady;
    // 🧹 Halloween manual-scare cooldowns are durable for cross-replica safety;
    // remove expired rows so the table cannot grow with abandoned rooms.
    await db.execute(sql`DELETE FROM halloween_scare_cooldowns WHERE available_at < NOW() - INTERVAL '6 hours'`);
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    const sixHoursAgo = new Date(Date.now() - 6 * 60 * 60 * 1000);
    await db.delete(roomsTable).where(
      and(eq(roomsTable.status, "waiting"), lt(roomsTable.updatedAt, twoHoursAgo))
    );
    // Never purge a finished room while a non-guest player still lacks a
    // settlement claim. The room JSON is the durable source needed to retry
    // the settlement; deleting it would make a long-lived outage permanent.
    await db.delete(roomsTable).where(
      and(ne(roomsTable.status, "finished"), lt(roomsTable.updatedAt, sixHoursAgo))
    );
    const staleFinished = await db.select().from(roomsTable).where(
      and(eq(roomsTable.status, "finished"), lt(roomsTable.updatedAt, sixHoursAgo))
    );
    for (const room of staleFinished) {
      const players = parsePlayers(room.playersJson);
      // Core leaderboard settlement includes every human with a verified player identity,
      // including guests. Never delete the room while any core result is still recoverable.
      const coreEligible = players.filter((p: any) => p && !p.isBot && p.playerId);
      // Season/Halloween rewards intentionally remain registered-player-only.
      const auxiliaryEligible = coreEligible.filter((p: any) => p.loginMethod !== "guest");
      if (coreEligible.length === 0) {
        await db.delete(roomsTable).where(eq(roomsTable.id, room.id));
        continue;
      }
      const claimRows = await db.execute(sql`
        SELECT player_id FROM multiplayer_settlement_claims WHERE room_id = ${room.id}
      `);
      const claimedIds = new Set((claimRows.rows ?? []).map((row: any) => String(row.player_id)));
      if (!coreEligible.every((p: any) => claimedIds.has(String(p.playerId)))) continue;

      // A finished room is deletable only after core settlement for everyone and
      // auxiliary effects for registered players. Guest auxiliary claims are not expected.
      const auxRows = await db.execute(sql`
        SELECT player_id, effect FROM multiplayer_settlement_aux_claims WHERE room_id = ${room.id}
      `);
      const auxByPlayer = new Map<string, Set<string>>();
      for (const row of (auxRows.rows ?? []) as any[]) {
        const set = auxByPlayer.get(String(row.player_id)) ?? new Set<string>();
        set.add(String(row.effect));
        auxByPlayer.set(String(row.player_id), set);
      }
      const auxComplete = auxiliaryEligible.every((p: any) => {
        const effects = auxByPlayer.get(String(p.playerId));
        return effects?.has("season") && effects?.has("halloween");
      });
      if (auxComplete) await db.delete(roomsTable).where(eq(roomsTable.id, room.id));
    }

    // 🧹 Settlement claims belong to the immutable room ID. Rooms are
    // eventually deleted, so remove orphaned claims as well. The NOT EXISTS
    // predicate makes this safe if a stale recovery process races a room
    // deletion: any claim it writes for a now-missing room is removed on the
    // next purge cycle.
    await db.execute(sql`
      DELETE FROM multiplayer_settlement_claims c
      WHERE NOT EXISTS (SELECT 1 FROM rooms r WHERE r.id = c.room_id)
    `);
    await db.execute(sql`
      DELETE FROM multiplayer_settlement_aux_claims c
      WHERE NOT EXISTS (SELECT 1 FROM rooms r WHERE r.id = c.room_id)
    `);
    // 🧹 In-memory map cleanup: drop entries for any room code that no
    // longer exists in the DB. Without this, sseClients/roomReactions/
    // roomPhrases/roomTyping grow unbounded as games end and rooms get
    // purged. We compare against the live set of codes rather than
    // selecting "stale" codes upfront (which was throwing at boot).
    const liveRoomIdsByCode = new Map<string, number>();
    try {
      const live = await db.select({ code: roomsTable.roomCode, id: roomsTable.id }).from(roomsTable);
      for (const r of live) if (r?.code && r?.id != null) liveRoomIdsByCode.set(r.code, Number(r.id));
    } catch {
      // If the live-room query fails we conservatively skip in-memory
      // cleanup this cycle rather than risk dropping active rooms.
      return;
    }
    // Every room-scoped memory entry carries the immutable room ID. Cleanup
    // must compare that ID, not only the recyclable code: a new room can be
    // created with the same code between the DB snapshot and this pass.
    const entryRoomId = (value: any): number | undefined => {
      if (value && typeof value === "object" && !Array.isArray(value)) {
        if (typeof value.roomId === "number") return value.roomId;
        if (value instanceof Map) {
          for (const nested of value.values()) {
            const id = entryRoomId(nested);
            if (id !== undefined) return id;
          }
        }
      }
      return undefined;
    };
    const dropOrphansByRoomId = (m: Map<string, unknown>) => {
      for (const [code, value] of m.entries()) {
        const liveRoomId = liveRoomIdsByCode.get(code);
        const storedRoomId = entryRoomId(value);
        // If we cannot prove which room an entry belongs to, leave it alone.
        // This is safer than deleting state belonging to a newly recycled room.
        if (storedRoomId !== undefined && liveRoomId !== storedRoomId) m.delete(code);
      }
    };
    // SSE clients carry their immutable roomId, so cleanup only closes clients
    // whose exact room no longer exists. A recycled code keeps its new clients.
    for (const [code, set] of sseClients.entries()) {
      for (const client of [...set]) {
        if (liveRoomIdsByCode.get(code) === Number(client.roomId)) continue;
        try { client.res.end(); } catch { /* already closed */ }
        set.delete(client);
      }
      if (set.size === 0) sseClients.delete(code);
    }
    // Bot state is also bound to immutable room IDs.
    cleanupStaleBotRooms(liveRoomIdsByCode);
    dropOrphansByRoomId(roomReactions as Map<string, unknown>);
    dropOrphansByRoomId(roomPhrases as Map<string, unknown>);
    dropOrphansByRoomId(roomTyping as Map<string, unknown>);
    dropOrphansByRoomId(roomCategoryPacks as Map<string, unknown>);
    dropOrphansByRoomId(roomLiveResponses as Map<string, unknown>);
    dropOrphansByRoomId(roomSpyUsage as Map<string, unknown>);
    dropOrphansByRoomId(roomRematch as Map<string, unknown>);
    dropOrphansByRoomId(roomFunVotes as Map<string, unknown>);
    dropOrphansByRoomId(roomHalloweenScares as Map<string, unknown>);
    dropOrphansByRoomId(lastBroadcastMarker as Map<string, unknown>);
    for (const key of halloweenScareCooldowns.keys()) {
      const roomId = Number(String(key).split(":", 1)[0]);
      if (Number.isFinite(roomId) && !Array.from(liveRoomIdsByCode.values()).includes(roomId)) halloweenScareCooldowns.delete(key);
    }
  } catch (err) {
    console.error("[purgeStaleRooms] failed:", (err as Error).message);
  }
}

// 🧹 Background cleanup: run once at boot and every 30 min thereafter. The
// /public endpoint also calls this opportunistically, but private rooms
// never hit /public — without this interval the `rooms` table would grow
// unbounded on instances that only serve invited games.
// 🔁 Guard against tsx hot-reload duplicating intervals across module re-evals.
const PURGE_TIMER_KEY = "__stopPurgeRoomsTimer";
const g = globalThis as any;
if (g[PURGE_TIMER_KEY]) clearInterval(g[PURGE_TIMER_KEY]);
purgeStaleRooms().catch(() => {});
g[PURGE_TIMER_KEY] = setInterval(() => { purgeStaleRooms().catch(() => {}); }, 30 * 60 * 1000);

// 🚑 Stuck-room failsafe: every 3s, force-advance any round deadlocked in
// "stopped" past the submit grace window. This is what guarantees a table can
// never hang forever on "Esperando a los demás jugadores" when a player's
// submission is lost. Guarded against tsx hot-reload duplicating the timer.
const SWEEP_TIMER_KEY = "__stopSweepStuckRoomsTimer";
if (g[SWEEP_TIMER_KEY]) clearInterval(g[SWEEP_TIMER_KEY]);
g[SWEEP_TIMER_KEY] = setInterval(() => { sweepStuckRooms().catch(() => {}); }, 3_000);

// GET /rooms/public — list open public rooms (also purges stale rooms)
// Sanitize a formatted room for public spectator/overlay views.
// Hide individual players' answers while a round is in progress to prevent cheating.
function sanitizeRoomForSpectator(room: any) {
  const activeRound =
    room.status === "playing" ||
    room.status === "stopping" ||
    room.status === "revealing" ||
    room.status === "bluffvoting";

  return {
    ...room,
    // Guest playerId values act as bearer credentials for room access.
    // Never expose player IDs in a public spectator snapshot, regardless of
    // room status. A waiting/finished room is still a public endpoint.
    hostId: undefined,
    players: (room.players ?? []).map((p: any) => ({
      ...p,
      playerId: undefined,
      ...(activeRound ? {
        answers: undefined,
        bluffedCategories: undefined,
        // Power cards are private player state. A public spectator must never
        // receive the card itself or its round-bound consumption/immunity state.
        powerCard: undefined,
        powerCardUsed: undefined,
        powerCardUsedRound: undefined,
        bluffImmune: undefined,
      } : {}),
    })),
    // Internal player IDs in ephemeral social/game events are bearer-like
    // identifiers too. A public spectator does not need them.
    halloweenScare: room.halloweenScare
      ? { ...room.halloweenScare, playerId: undefined }
      : null,
    funVotes: undefined,
    ...(activeRound ? {
      // Bluff votes are private game-state and must never be exposed to spectators.
      bluffData: undefined,
      typing: undefined,
      // formatRoom stores the stopper display name as "name", not "stopperName".
      stopper: room.stopper ? { stopperName: room.stopper.name } : null,
    } : {}),
  };
}

// GET /rooms/live — public rooms currently mid-game (for streamer directory)
router.get("/live", async (_req, res) => {
  const rows = await db
    .select()
    .from(roomsTable)
    .where(and(
      eq(roomsTable.isPublic, true),
      inArray(roomsTable.status, ["playing", "stopping", "revealing", "bluffvoting"]),
      sql`LOWER(TRIM(${roomsTable.hostName})) <> 'halloween host'`,
      // Halloween preview rooms are never eligible for the public/live directory,
      // even if visibility was toggled after creation.
      sql`COALESCE(${roomsTable.stopperJson}, '') NOT LIKE '%"halloweenPreview":true%'`,
    ))
    .orderBy(roomsTable.createdAt)
    .limit(12);
  const list = rows.map(r => {
    const players = parsePlayers(r.playersJson);
    return {
      roomCode: r.roomCode,
      hostName: r.hostName || "Anfitrión",
      status: r.status,
      currentLetter: r.currentLetter,
      currentRound: r.currentRound,
      maxRounds: r.maxRounds,
      gameMode: r.gameMode ?? "classic",
      language: r.language,
      playerCount: players.length,
      topScore: Math.max(0, ...players.map((p: any) => p.score || 0)),
    };
  });
  res.json({ rooms: list });
});

// GET /rooms/:code/spectate — sanitized public view (no auth required)
router.get("/:roomCode/spectate", async (req, res) => {
  const roomCode = paramStr(req.params.roomCode).toUpperCase();
  const rows = await db.select().from(roomsTable).where(eq(roomsTable.roomCode, roomCode));
  if (!rows.length) { res.status(404).json({ error: "Room not found" }); return; }
  const room = rows[0];
  if (!room.isPublic) { res.status(403).json({ error: "Room is private" }); return; }

  // Defense in depth: a legacy/test preview room must never become a public
  // spectator target, even if its isPublic flag was set before the visibility
  // guard existed.
  const spectateMeta = parseBluffMeta(room.stopperJson) ?? {};
  if (spectateMeta.halloweenPreview === true) {
    res.status(403).json({ error: "Halloween preview rooms are private" });
    return;
  }

  // Obtener cosméticos para los jugadores de la sala (para espectadores)
  const players = parsePlayers(room.playersJson);
  const playerIds = players.map((p: any) => p.playerId).filter(Boolean);
  const cosmeticsMap = await fetchCosmeticsForPlayers(playerIds);

  const formatted = formatRoom(room, cosmeticsMap);
  res.json(sanitizeRoomForSpectator(formatted));
});

// PATCH /rooms/:code/visibility — host toggles streamer mode (isPublic)
router.patch("/:roomCode/visibility", async (req, res) => {
  const roomCode = paramStr(req.params.roomCode).toUpperCase();
  const { hostId, isPublic, roomId } = req.body ?? {};
  if (typeof isPublic !== "boolean" || !hostId) {
    res.status(400).json({ error: "Missing hostId or isPublic" }); return;
  }
  // 🔒 Bind to the token first so a leaked hostId can't be replayed by a third party.
  if (!Number.isInteger(roomId) || roomId <= 0) { res.status(400).json({ error: "Missing roomId" }); return; }
  if (!await verifyClaimedIdentity(req, hostId)) {
    res.status(403).json({ error: "Identity verification failed" }); return;
  }
  const rows = await db.select().from(roomsTable).where(eq(roomsTable.roomCode, roomCode));
  if (!rows.length) { res.status(404).json({ error: "Room not found" }); return; }
  if (rows[0].hostId !== hostId) { res.status(403).json({ error: "Only host can change visibility" }); return; }

  // Preview/test rooms are permanently private. Otherwise a preview host could
  // toggle isPublic=true after creation and leak the Halloween test room into
  // /live and /spectate.
  const visibilityMeta = parseBluffMeta(rows[0].stopperJson) ?? {};
  if (visibilityMeta.halloweenPreview === true && isPublic) {
    res.status(409).json({ error: "Halloween preview rooms cannot be made public" });
    return;
  }

  const [updated] = await db.update(roomsTable)
    .set({ isPublic, updatedAt: new Date(), roomVersion: sql`${roomsTable.roomVersion} + 1` })
    .where(and(
      eq(roomsTable.roomCode, roomCode),
      eq(roomsTable.id, roomId),
      eq(roomsTable.hostId, hostId),
      eq(roomsTable.roomVersion, rows[0].roomVersion),
    ))
    .returning();
  if (!updated) {
    // Host migration or another room write won between the authorization read
    // and this update. Never let the former host modify the new host's room.
    res.status(409).json({ error: "Room changed, retry" });
    return;
  }

  // Visibility is part of the live room state. Broadcast the committed snapshot
  // so existing SSE clients immediately learn about the change; broadcastRoom()
  // also closes non-members when the room becomes private.
  const formatted = broadcastAndFormat(updated);
  res.json(formatted);
});

router.get("/public", async (_req, res) => {
  // Opportunistic cleanup: remove stale waiting rooms on every public listing request
  purgeStaleRooms().catch(() => {});

  const rooms = await db
    .select()
    .from(roomsTable)
    .where(and(
      eq(roomsTable.isPublic, true),
      eq(roomsTable.status, "waiting"),
      sql`LOWER(TRIM(${roomsTable.hostName})) <> 'halloween host'`,
      sql`COALESCE(${roomsTable.stopperJson}, '') NOT LIKE '%"halloweenPreview":true%'`,
    ))
    .orderBy(roomsTable.createdAt)
    .limit(20);

  const formatted = rooms.map(r => ({
    roomCode: r.roomCode,
    // Public room discovery must not expose host identifiers; guest IDs can
    // act as bearer credentials and are not needed to join a room.
    hostName: r.hostName || "Anfitrión",
    maxRounds: r.maxRounds,
    maxPlayers: r.maxPlayers ?? 8,
    gameMode: r.gameMode ?? "classic",
    language: r.language,
    playerCount: parsePlayers(r.playersJson).length,
    createdAt: r.createdAt,
  }));
  res.json({ rooms: formatted });
});

// POST /rooms — create room
router.post("/", async (req, res) => {
  const body = CreateRoomBody.safeParse(req.body);
  if (!body.success) { res.status(400).json({ error: "Invalid request body" }); return; }

  const { hostId, hostName, avatarColor, picture, loginMethod, maxRounds, language, isPublic } = body.data;
  // 🔒 A logged-in account can only create a room AS ITSELF. Guests (UUID ids) pass.
  if (!await verifyClaimedIdentity(req, hostId)) {
    res.status(403).json({ error: "Identity verification failed" }); return;
  }
  const gameMode = (body.data as any).gameMode ?? "classic";
  const maxPlayers = (body.data as any).maxPlayers ?? 8;

  const [canonicalHost] = await db
    .select({
      playerName: playerScoresTable.playerName,
      avatarColor: playerScoresTable.avatarColor,
      profilePicture: playerScoresTable.profilePicture,
    })
    .from(playerScoresTable)
    .where(eq(playerScoresTable.playerId, hostId))
    .limit(1);

  const isGuestHost = !canonicalHost;
  const effectiveHostName = isGuestHost ? hostName : canonicalHost.playerName;
  const effectiveAvatarColor = isGuestHost ? (avatarColor ?? "#e53e3e") : canonicalHost.avatarColor;
  const effectivePicture = isGuestHost
    ? (typeof picture === "string" ? picture.slice(0, 1000) : null)
    : canonicalHost.profilePicture;
  const effectiveLoginMethod = isGuestHost
    ? "guest"
    : hostId.startsWith("google_") ? "google"
    : hostId.startsWith("fb_") ? "facebook"
    : hostId.startsWith("ig_") || hostId.startsWith("instagram_") ? "instagram"
    : hostId.startsWith("tt_") || hostId.startsWith("tiktok_") ? "tiktok"
    : hostId.startsWith("apple_") ? "apple"
    : "account";

  // 🧪 Halloween QA rooms are internal test rooms. Never publish one into
  // the normal public-room browser, even if a test client accidentally sends
  // isPublic=true.
  const isHalloweenTestRoom = String(effectiveHostName ?? "").trim().toLowerCase() === "halloween host";
  const safeIsPublic = isHalloweenTestRoom || isHalloweenPreviewAuthorized(req) ? false : (isPublic ?? false);

  // The code check and the INSERT are separated by asynchronous work, so the
  // check alone cannot reserve a code. The DB unique constraint is the final
  // arbiter; retry on a collision instead of turning a rare concurrent create
  // into a 500.
  const hostPremium = await isPlayerPremium(hostId);
  const hostAnalyticsContext = await getAnalyticsRequestContext(req, res).catch(() => null);

  const players = [{
    playerId: hostId,
    ...(hostAnalyticsContext ? { _analyticsContext: hostAnalyticsContext } : {}),
    playerName: effectiveHostName,
    avatarColor: effectiveAvatarColor,
    picture: effectivePicture,
    loginMethod: effectiveLoginMethod,
    isPremium: hostPremium,
    timeZone: normalizePlayerTimeZone(req.headers["x-stop-timezone"]),
    score: 0,
    roundScore: 0,
    isHost: true,
    isReady: false,
  }];

  let room: typeof roomsTable.$inferSelect | undefined;
  let roomCode = "";
  for (let attempt = 0; attempt < 8; attempt++) {
    roomCode = generateRoomCode();

    // Do not clear ephemeral state before the INSERT: a rare code collision
    // may belong to a still-active room, and its in-memory state must survive.
    // Cleanup is performed only after this candidate is actually inserted.
    try {
      const inserted = await db.insert(roomsTable).values({
        roomCode,
        hostId,
        hostName: effectiveHostName ?? "",
        status: "waiting",
        currentRound: 0,
        maxRounds: maxRounds ?? 3,
        maxPlayers,
        gameMode,
        language: language ?? "es",
        playersJson: JSON.stringify(players),
        stopperJson: isHalloweenPreviewAuthorized(req) ? JSON.stringify({ halloweenPreview: true }) : null,
        isPublic: safeIsPublic,
      }).returning();

      room = inserted[0];

      // The code is now ours. It may have been recycled from an older room,
      // so discard only the stale ephemeral state belonging to this newly
      // allocated code.
      roomCategoryPacks.delete(roomCode);
      roomReactions.delete(roomCode);
      roomPhrases.delete(roomCode);
      roomTyping.delete(roomCode);
      roomHalloweenScares.delete(roomCode);
      for (const key of halloweenScareCooldowns.keys()) {
        if (key.startsWith(String(room.id) + ":")) halloweenScareCooldowns.delete(key);
      }
      lastBroadcastMarker.delete(roomCode);
      roomLiveResponses.delete(roomCode);
      roomSpyUsage.delete(roomCode);
      roomFunVotes.delete(roomCode);
      roomRematch.delete(roomCode);
      break;
    } catch (error: any) {
      // PostgreSQL unique_violation: another concurrent creator won this code.
      // Any other DB error is genuine and must not be hidden as a collision.
      if (error?.code !== "23505") throw error;
    }
  }

  if (!room) {
    res.status(503).json({ error: "Could not allocate a unique room code" });
    return;
  }

  res.status(201).json(formatRoom(room));
});

// GET /rooms/:roomCode
router.get("/:roomCode", async (req, res) => {
  const roomCode = paramStr(req.params.roomCode);
  const rooms = await db.select().from(roomsTable).where(eq(roomsTable.roomCode, roomCode.toUpperCase())).limit(1);
  if (rooms.length === 0) { res.status(404).json({ error: "Room not found" }); return; }

  const room = rooms[0];

  // 🆕 Obtener cosméticos para los jugadores de la sala
  const players = parsePlayers(room.playersJson);
  const playerIds = players.map((p: any) => p.playerId).filter(Boolean);
  const cosmeticsMap = await fetchCosmeticsForPlayers(playerIds);

  const full = formatRoom(room, cosmeticsMap);

  // 🔒 A full room payload is allowed only to an actual room member.
  // Public rooms are intentionally discoverable/spectatable, but strangers
  // must receive the same sanitized view used by the spectator endpoint so
  // in-round answers are never exposed through this generic route.
  // Only a verified session can unlock member details; viewerId query
  // parameters are hints, not credentials.
  const viewerId = readPlayerIdPreferHeader(req) || "";
  const isMember =
    !!viewerId &&
    (full.hostId === viewerId || players.some((p) => p?.playerId === viewerId));

  if (!isMember) {
    if (full.isPublic === true) {
      res.json(sanitizeRoomForSpectator(full));
    } else {
      res.json(sanitizedRoomPreview(full));
    }
    return;
  }

  res.json(full);
});

// POST /rooms/:roomCode/join
router.post("/:roomCode/join", roomJoinLimiter, async (req, res) => {
  const roomCode = paramStr(req.params.roomCode);
  const body = JoinRoomBody.safeParse(req.body);
  if (!body.success) { res.status(400).json({ error: "Invalid request body" }); return; }

  const code = roomCode.toUpperCase();
  const { playerId, playerName, avatarColor, picture, loginMethod, challengeId } = body.data;
  // 🔒 A logged-in account can only join AS ITSELF. Guests (UUID ids) pass.
  if (!await verifyClaimedIdentity(req, playerId)) {
    res.status(403).json({ error: "Identity verification failed" }); return;
  }
  const joinerPremium = await isPlayerPremium(playerId);
  const [canonicalProfile] = await db
    .select({
      playerName: playerScoresTable.playerName,
      avatarColor: playerScoresTable.avatarColor,
      profilePicture: playerScoresTable.profilePicture,
    })
    .from(playerScoresTable)
    .where(eq(playerScoresTable.playerId, playerId))
    .limit(1);

  // Authenticated accounts keep their canonical profile identity. Guests may
  // still choose a room display name because they have no persistent profile.
  // Identity type comes from the authenticated playerId, not from whether
  // a profile row happens to exist yet (newly registered accounts may be mid-sync).
  const isGuestIdentity = !isLoggedInId(playerId);
  const effectiveLoginMethod = isGuestIdentity
    ? "guest"
    : playerId.startsWith("google_") ? "google"
    : playerId.startsWith("fb_") ? "facebook"
    : playerId.startsWith("ig_") || playerId.startsWith("instagram_") ? "instagram"
    : playerId.startsWith("tt_") || playerId.startsWith("tiktok_") ? "tiktok"
    : playerId.startsWith("apple_") ? "apple"
    : "account";
  const effectivePlayerName = !isGuestIdentity && canonicalProfile
    ? canonicalProfile.playerName
    : playerName;
  const effectiveAvatarColor = !isGuestIdentity && canonicalProfile
    ? canonicalProfile.avatarColor
    : (avatarColor ?? "#3182ce");
  const effectivePicture = !isGuestIdentity && canonicalProfile
    ? canonicalProfile.profilePicture
    : (typeof picture === "string" ? picture.slice(0, 1000) : null);

  const joinerAnalyticsContext = await getAnalyticsRequestContext(req, res).catch(() => null);
  if (!String(effectivePlayerName ?? "").trim()) {
    res.status(400).json({ error: "Name cannot be empty" });
    return;
  }

  // 🛡️ Concurrency-safe join via transaction + SELECT … FOR UPDATE.
  // The previous optimistic-concurrency loop compared `updatedAt` (microsecond
  // in Postgres) against a JS Date (millisecond) — the WHERE clause never
  // matched, every join failed with 503. Row-level locking removes both the
  // precision pitfall and the "two players joining at once" race.
  type JoinOutcome =
    | { kind: "ok"; row: any }
    | { kind: "notFound" }
    | { kind: "nameTaken" }
    | { kind: "started" }
    | { kind: "full" }
    | { kind: "challengeMismatch"; roomCode: string | null }
    | { kind: "challengeInvalid" };

  const outcome: JoinOutcome = await db.transaction(async (tx) => {
    const rows = await tx.execute(
      sql`SELECT * FROM rooms WHERE room_code = ${code} FOR UPDATE`,
    );
    const list = (rows as any).rows ?? rows;
    if (!list || list.length === 0) return { kind: "notFound" } as const;

    // pg returns snake_case; map the two columns we need.
    const raw = list[0];

    // Bind challenge-originated joins to the exact pending challenge row.
    // Lock order is room -> challenge, matching /presence/room-invite.
    if (challengeId) {
      const challengeRows = await tx.execute(sql`SELECT challenge_id, to_player_id, room_code, room_id, status, created_at FROM player_challenges WHERE challenge_id = ${challengeId} LIMIT 1 FOR UPDATE`);
      const challenge = ((challengeRows as any).rows ?? challengeRows)[0];
      if (!challenge || challenge.status !== "pending" || challenge.to_player_id !== playerId || new Date(challenge.created_at).getTime() < Date.now() - 2 * 60 * 1000) {
        return { kind: "challengeInvalid" } as const;
      }
      if (Number(challenge.room_id) !== Number(raw.id) || String(challenge.room_code).toUpperCase() !== code) {
        return { kind: "challengeMismatch", roomCode: String(challenge.room_code || "").toUpperCase() || null } as const;
      }
    }

    const playersJson = raw.players_json ?? raw.playersJson;
    const players = parsePlayers(playersJson);

    // Account identity is the immutable playerId. Only guest display names
    // are subject to per-room uniqueness; registered users keep their profile name.
    if (hasRoomPlayerNameCollision(players, playerId, effectivePlayerName, isGuestIdentity)) {
      return { kind: "nameTaken" } as const;
    }

    const existing = players.find((p: any) => p.playerId === playerId);
    if (existing && joinerAnalyticsContext) {
      // Refresh attribution when a participant reconnects from a new app session.
      existing._analyticsContext = joinerAnalyticsContext;
    }
    if (!existing) {
      // 🔒 New joiners only (existing players always reconnect): the lobby must
      // still be open ("waiting") and not full. Without this, a stranger could
      // jump into a game already in progress or push the room past its cap.
      const status = raw.status;
      if (status && status !== "waiting") return { kind: "started" } as const;
      const maxPlayers = raw.max_players ?? raw.maxPlayers ?? 8;
      if (players.length >= maxPlayers) return { kind: "full" } as const;
      players.push({
        playerId,
        ...(joinerAnalyticsContext ? { _analyticsContext: joinerAnalyticsContext } : {}),
        playerName: effectivePlayerName,
        avatarColor: effectiveAvatarColor,
        picture: effectivePicture,
        loginMethod: effectiveLoginMethod,
        isPremium: joinerPremium,
        timeZone: normalizePlayerTimeZone(req.headers["x-stop-timezone"]),
        score: 0,
        roundScore: 0,
        isHost: false,
        isReady: false,
      });
    }

    const updated = await tx
      .update(roomsTable)
      .set({ playersJson: JSON.stringify(players), updatedAt: new Date(), roomVersion: sql`${roomsTable.roomVersion} + 1` })
      .where(eq(roomsTable.roomCode, code))
      .returning();

    return { kind: "ok", row: updated[0] } as const;
  });

  if (outcome.kind === "notFound") { res.status(404).json({ error: "Room not found" }); return; }
  if (outcome.kind === "nameTaken") {
    res.status(409).json({
      error: "name_taken",
      message: "Ese nombre ya está en uso en esta sala. Prueba con otro o añade un número.",
    });
    return;
  }
  if (outcome.kind === "challengeInvalid") {
    res.status(409).json({ error: "challenge_invalid" }); return;
  }
  if (outcome.kind === "challengeMismatch") {
    res.status(409).json({ error: "challenge_room_mismatch", roomCode: outcome.roomCode }); return;
  }
  if (outcome.kind === "started") {
    res.status(409).json({
      error: "in_progress",
      message: "La partida ya ha empezado. No puedes unirte hasta que termine.",
    });
    return;
  }
  if (outcome.kind === "full") {
    res.status(409).json({
      error: "room_full",
      message: "La sala está llena.",
    });
    return;
  }

  // 🚀 Notifica a todos en la sala que entró un nuevo jugador
  res.json(broadcastAndFormat(outcome.row));
});

// POST /rooms/:roomCode/start — host starts / continues the game
router.post("/:roomCode/start", async (req, res) => {
  const roomCode = paramStr(req.params.roomCode);
  const { hostId, roomId } = (req.body ?? {}) as { hostId?: string; roomId?: number };
  if (!Number.isInteger(roomId) || roomId <= 0) { res.status(400).json({ error: "Missing roomId" }); return; }
  const rooms = await db.select().from(roomsTable).where(eq(roomsTable.roomCode, roomCode.toUpperCase())).limit(1);
  if (rooms.length === 0) { res.status(404).json({ error: "Room not found" }); return; }

  const room = rooms[0];
  // 🔐 Authorization: only the host can start / continue rounds. We accept the
  // hostId from the body to keep this stateless (no auth session). Missing or
  // mismatched hostId returns 403 — prevents griefers from forcing rounds.
  if (!hostId || room.hostId !== hostId) {
    res.status(403).json({ error: "Only the host can start the game" });
    return;
  }
  // 🔒 Bind a logged-in host to its real identity (guests pass through).
  if (!await verifyClaimedIdentity(req, hostId)) {
    res.status(403).json({ error: "Identity verification failed" }); return;
  }
  // 🔁 Idempotency: /start is only valid from the lobby ("waiting") state.
  // While "playing" or "stopped", a duplicate /start (host double-tap, retry
  // after a flaky network) must NOT re-randomize the letter, wipe scores, or
  // reset finishedAt timestamps. We just echo the current state back.
  // "finished" rooms cannot be restarted — players use the rematch flow.
  if (room.status === "playing" || room.status === "stopped") {
    res.json(broadcastAndFormat(room));
    return;
  }
  if (room.status === "finished") {
    res.status(409).json({ error: "Match already finished — use rematch" });
    return;
  }
  const players = parsePlayers(room.playersJson);

  const newRound = room.currentRound === 0 ? 1 : room.currentRound;
  const MP_CARDS = ["lightning", "shield", "sabotage", "double_or_nothing", "steal"] as const;

  // Reset all ready flags, round scores AND finishedAt; assign power cards on round 1 only
  const resetPlayers = players.map((p: any) => ({
    ...p,
    isReady: false,
    roundScore: 0,
    validAnswerCount: 0,
    finishedAt: undefined,
    // Assign 1 random card at game start (round 1); keep it for subsequent rounds until used
    powerCard: newRound === 1
      ? MP_CARDS[Math.floor(Math.random() * MP_CARDS.length)]
      : (p.powerCard ?? null),
    powerCardUsed: newRound === 1 ? false : (p.powerCardUsed ?? false),
    powerCardUsedRound: p.powerCardUsedRound ?? null,
    bluffImmune: false,
  }));

  // ⏱️ Stamp the authoritative round-start timestamp so every client computes
  // the same deadline regardless of when their poll/SSE picks up the change.
  const newLetter = randomLetter();
  const startSourceMeta = parseBluffMeta(room.stopperJson) ?? {};
  const startMeta = {
    categoryPack: startSourceMeta.categoryPack,
    customCategories: startSourceMeta.customCategories,
    customPackLabel: startSourceMeta.customPackLabel,
    halloweenPreview: startSourceMeta.halloweenPreview === true,
    roundStartedAt: Date.now(),
  };
  // 🔒 Atomic transition: only flip to "playing" if the row is STILL in
  // "waiting". If two requests race past the early guard above (host
  // double-tap from two devices), only one update will succeed; the other
  // returns 0 rows and we echo back the post-race state.
  const updateResult = await db.update(roomsTable)
    .set({
      status: "playing",
      currentRound: newRound,
      currentLetter: newLetter,
      playersJson: JSON.stringify(resetPlayers),
      stopperJson: JSON.stringify(startMeta),
      updatedAt: new Date(),
          roomVersion: sql`${roomsTable.roomVersion} + 1`,
    })
    .where(and(
      eq(roomsTable.roomCode, roomCode.toUpperCase()),
      eq(roomsTable.id, roomId),
      eq(roomsTable.status, "waiting"),
      eq(roomsTable.roomVersion, room.roomVersion),
    ))
    .returning();

  if (updateResult.length === 0) {
    // Lost the race. The original room may have been deleted and its code
    // recycled before this recovery read, so never return another room's
    // snapshot to the original host.
    const [latest] = await db.select().from(roomsTable)
      .where(and(
        eq(roomsTable.roomCode, roomCode.toUpperCase()),
        eq(roomsTable.id, room.id),
      ))
      .limit(1);
    if (!latest) {
      res.status(409).json({ error: "Room changed; please refresh" });
      return;
    }
    const latestPlayers = parsePlayers(latest.playersJson);
    if (!latestPlayers.some((p: any) => p.playerId === hostId)) {
      res.status(403).json({ error: "You are no longer in this room" });
      return;
    }
    res.json(broadcastAndFormat(latest));
    return;
  }

  // 🚀 Empuja el cambio a TODOS los jugadores por SSE de inmediato
  // (antes solo el host recibía la respuesta y los demás esperaban polling).
  res.json(broadcastAndFormat(updateResult[0]));

  // Trusted funnel instrumentation: a multiplayer match has now actually
  // started. Record one start per human participant so multiplayer completions
  // cannot appear in the funnel without a corresponding start.
  await Promise.allSettled(
    resetPlayers
      .filter((p: any) => p.isBot !== true && typeof p.playerId === "string" && p.playerId)
      .map((p: any) => recordTrustedAnalyticsEvent({
        eventName: "game_start",
        playerId: p.playerId,
        sessionId: p._analyticsContext?.sessionId,
        platform: p._analyticsContext?.platform,
        appVersion: p._analyticsContext?.appVersion,
        language: p._analyticsContext?.language,
        mode: "multiplayer",
        metadata: { source: "server_room_start", roomCode: roomCode.toUpperCase(), roomId },
      }))
  );

  // 🤖 Schedule bot STOPs/submits for this round. Done after the broadcast
  // so humans see the round start immediately, then bots act on their own
  // realistic delay (25-50s).
  const botsInRoom = resetPlayers.filter((p: any) => p.isBot);
  if (botsInRoom.length > 0) {
    const updatedRoom = updateResult[0];
    const packCfg = getRoomPack(roomCode.toUpperCase(), room.id);
    // Recover the persisted pack after an API restart; bots must use the same
    // authoritative categories as humans in custom/crazy/mix rooms.
    const persistedStartMeta = parseBluffMeta(updatedRoom.stopperJson) ?? {};
    const pack = packCfg?.pack ?? persistedStartMeta.categoryPack ?? "standard";
    const customCategories = packCfg?.customCategories ??
      (Array.isArray(persistedStartMeta.customCategories) ? persistedStartMeta.customCategories : undefined);
    const letterForRound = (updatedRoom.currentLetter ?? "A").toUpperCase();
    const roundForRound = updatedRoom.currentRound ?? newRound;
    const categories = resolveCategoriesForRound(pack, letterForRound, roundForRound, customCategories);
    scheduleBotsForRound({
      roomCode: roomCode.toUpperCase(),
      roomId: updatedRoom.id,
      bots: botsInRoom.map((b: any) => ({ playerId: b.playerId })),
      letter: letterForRound,
      categories,
      round: roundForRound,
      deps: botDeps,
    });
  }
});

// POST /rooms/:roomCode/add-bot — host-only, adds a CPU player to the lobby
router.post("/:roomCode/add-bot", async (req, res) => {
  const roomCode = paramStr(req.params.roomCode);
  const { hostId } = (req.body ?? {}) as { hostId?: string };
  const code = roomCode.toUpperCase();
  // 🔒 Bind a logged-in host to its real identity (guests pass through).
  if (!await verifyClaimedIdentity(req, hostId)) {
    res.status(403).json({ error: "Identity verification failed" }); return;
  }

  // 🔒 Row-locked transaction so concurrent /join + /add-bot can't trample
  // each other (last-write-wins on playersJson would silently lose a player).
  type Outcome =
    | { kind: "ok"; row: any }
    | { kind: "notFound" }
    | { kind: "forbidden" }
    | { kind: "badState" }
    | { kind: "full" }
    | { kind: "botCap" }
    | { kind: "noName" };

  const outcome: Outcome = await db.transaction(async (tx) => {
    const rows = await tx.execute(
      sql`SELECT * FROM rooms WHERE room_code = ${code} FOR UPDATE`,
    );
    const list = (rows as any).rows ?? rows;
    if (!list || list.length === 0) return { kind: "notFound" };
    const raw = list[0];
    const rHostId = raw.host_id ?? raw.hostId;
    const rStatus = raw.status;
    const rMaxPlayers = raw.max_players ?? raw.maxPlayers ?? 8;
    const playersJson = raw.players_json ?? raw.playersJson;
    if (!hostId || rHostId !== hostId) return { kind: "forbidden" };
    if (rStatus !== "waiting") return { kind: "badState" };
    const players = parsePlayers(playersJson);
    if (players.length >= rMaxPlayers) return { kind: "full" };
    const existingBots = players.filter((p: any) => p.isBot).length;
    if (existingBots >= 3) return { kind: "botCap" };
    const identity = pickBotIdentity(players.map((p: any) => p.playerName));
    if (!identity) return { kind: "noName" };
    players.push(makeBotPlayer(identity));
    const updated = await tx.update(roomsTable)
      .set({ playersJson: JSON.stringify(players), updatedAt: new Date(), roomVersion: sql`${roomsTable.roomVersion} + 1` })
      .where(eq(roomsTable.roomCode, code))
      .returning();
    return { kind: "ok", row: updated[0] };
  });

  switch (outcome.kind) {
    case "notFound": res.status(404).json({ error: "Room not found" }); return;
    case "forbidden": res.status(403).json({ error: "Only the host can add bots" }); return;
    case "badState": res.status(409).json({ error: "Bots can only be added in the lobby" }); return;
    case "full": res.status(409).json({ error: "Room is full" }); return;
    case "botCap": res.status(409).json({ error: "Max 3 bots per room" }); return;
    case "noName": res.status(409).json({ error: "No bot names available" }); return;
    case "ok": res.json(broadcastAndFormat(outcome.row)); return;
  }
});

// POST /rooms/:roomCode/leave — player leaves the room
//
// 👑 Host migration: when the host leaves the lobby we no longer nuke the
// whole room. Instead we promote the next player in arrival order to host
// (sets `isHost: true`, copies `playerId` to `room.hostId` / `hostName`) and
// broadcast the updated room. Only when the room would become empty do we
// delete the row + drop in-memory ephemeral state. This is what users expect
// when someone closes a tab by accident — the party doesn't die.
router.post("/:roomCode/leave", async (req, res) => {
  const code = paramStr(req.params.roomCode).toUpperCase();
  const { playerId } = req.body as { playerId: string };

  if (!playerId) { res.status(400).json({ error: "playerId required" }); return; }
  // 🔒 Only the player themselves (or a guest) can trigger a leave — stops a
  // third party who knows a member's id from force-removing them or hijacking
  // the host migration. Token rides via the auth cookie (sendBeacon/keepalive)
  // or x-stop-token header. Fails open for guests / unconfigured auth.
  if (!await verifyClaimedIdentity(req, playerId)) {
    res.status(403).json({ error: "Identity verification failed" }); return;
  }

  // Use a transaction with row-locking so that two simultaneous /leave calls
  // (or a /leave racing with a /join) can't both decide they are the last
  // person in the room and corrupt the player list.
  type LeaveOutcome =
    | { kind: "noop" }
    | { kind: "deleted"; roomId: number; status: string }
    | { kind: "settlementPending"; status: string }
    | { kind: "updated"; row: any; newHostId: string | null; status: string };

  const outcome: LeaveOutcome = await db.transaction(async (tx) => {
    const rows = await tx.execute(
      sql`SELECT * FROM rooms WHERE room_code = ${code} FOR UPDATE`,
    );
    const list = (rows as any).rows ?? rows;
    if (!list || list.length === 0) return { kind: "noop" } as const;

    const raw = list[0];
    const playersJson = raw.players_json ?? raw.playersJson;
    const status = raw.status;
    const players = parsePlayers(playersJson);
    const leaving = players.find((p: any) => p.playerId === playerId);
    if (!leaving) return { kind: "noop" } as const;

    // 🏆 A finished room is also the durable recovery snapshot for any
    // settlement that has not yet been claimed. Never remove an eligible
    // player (or delete the room) before that player's settlement claim
    // exists; otherwise recovery can no longer reconstruct the final result.
    if (status === "finished" && !leaving.isBot && leaving.loginMethod !== "guest") {
      const claimRows = await tx.execute(sql`
        SELECT player_id
        FROM multiplayer_settlement_claims
        WHERE room_id = ${raw.id} AND player_id = ${playerId}
        LIMIT 1
      `);
      if ((claimRows.rows ?? []).length === 0) return { kind: "settlementPending", status } as const;

      // The core leaderboard claim is not enough to safely delete the
      // finished-room recovery snapshot: Season/Halloween effects are recorded
      // separately and can fail after the core transaction commits. Keep the
      // room until both auxiliary completion markers exist so the background
      // recovery can still reconstruct and retry those effects.
      const auxRows = await tx.execute(sql`
        SELECT effect
        FROM multiplayer_settlement_aux_claims
        WHERE room_id = ${raw.id} AND player_id = ${playerId}
      `);
      const auxEffects = new Set((auxRows.rows ?? []).map((row: any) => String(row.effect)));
      if (!auxEffects.has("season") || !auxEffects.has("halloween")) {
        return { kind: "settlementPending", status } as const;
      }
    }

    // 👑 Mid-game leave: the player must actually be removed from the roster.
    // Keep every remaining player's score/answers untouched. If the host leaves,
    // migrate the host badge and authoritative host fields in the same locked
    // transaction so no concurrent join/leave can create a ghost member or a
    // room with no usable host.
    const remaining = players.filter((p: any) => p.playerId !== playerId);

    if (status !== "waiting") {
      if (remaining.length === 0) {
        await tx.delete(roomsTable).where(eq(roomsTable.roomCode, code));
        return { kind: "deleted", roomId: Number(raw.id), status } as const;
      }

      let newHostId: string | null = null;
      if (leaving.isHost) {
        // A bot can never become the authoritative host: it cannot authenticate
        // or call /start. If the last human leaves and only bots remain, delete
        // the room instead of creating an unrecoverable lobby/game.
        const nextHuman = remaining.find((p: any) => !p.isBot);
        if (!nextHuman) {
          await tx.delete(roomsTable).where(eq(roomsTable.roomCode, code));
          return { kind: "deleted", roomId: Number(raw.id) } as const;
        }
        remaining.forEach((p: any) => { p.isHost = p.playerId === nextHuman.playerId; });
        newHostId = nextHuman.playerId;
      }

      const setPayload: Record<string, unknown> = {
        playersJson: JSON.stringify(remaining),
        updatedAt: new Date(),
          roomVersion: sql`${roomsTable.roomVersion} + 1`,
      };
      if (newHostId) {
        setPayload.hostId = newHostId;
        setPayload.hostName = remaining.find((p: any) => p.playerId === newHostId)?.playerName ?? "";
      }

      const updated = await tx
        .update(roomsTable)
        .set(setPayload as any)
        .where(eq(roomsTable.roomCode, code))
        .returning();

      return { kind: "updated", row: updated[0], newHostId, status } as const;
    }

    // Empty lobby → delete the row and free ephemeral state.
    if (remaining.length === 0) {
      await tx.delete(roomsTable).where(eq(roomsTable.roomCode, code));
      return { kind: "deleted", roomId: Number(raw.id) } as const;
    }

    // 👑 If the host is the one leaving, promote the next player in arrival
    // order. Otherwise the existing host stays.
    // Defensive: explicitly normalise the `isHost` flag across every
    // remaining player so the invariant "exactly one host" can never drift,
    // even if a previous code path forgot to clear it.
    let newHostId: string | null = null;
    if (leaving.isHost) {
      // Never promote a bot to host. Bots cannot authenticate or start rounds.
      const nextHuman = remaining.find((p: any) => !p.isBot);
      if (!nextHuman) {
        await tx.delete(roomsTable).where(eq(roomsTable.roomCode, code));
        return { kind: "deleted", roomId: Number(raw.id) } as const;
      }
      remaining.forEach((p: any) => { p.isHost = p.playerId === nextHuman.playerId; });
      newHostId = nextHuman.playerId;
    }

    const setPayload: Record<string, unknown> = {
      playersJson: JSON.stringify(remaining),
      updatedAt: new Date(),
          roomVersion: sql`${roomsTable.roomVersion} + 1`,
    };
    if (newHostId) {
      setPayload.hostId = newHostId;
      setPayload.hostName = remaining.find((p: any) => p.playerId === newHostId)?.playerName ?? "";
    }

    const updated = await tx
      .update(roomsTable)
      .set(setPayload as any)
      .where(eq(roomsTable.roomCode, code))
      .returning();

    return { kind: "updated", row: updated[0], newHostId } as const;
  });

  if (outcome.kind !== "noop") {
    void recordTrustedAnalyticsEvent({
      eventName: "game_leave",
      playerId,
      mode: "multiplayer",
      metadata: {
        reason: outcome.kind === "settlementPending" ? "leave_during_settlement" : "explicit_leave",
        roomStatus: outcome.status,
        roomDeleted: outcome.kind === "deleted",
      },
    }).catch(() => {});
  }

  if (outcome.kind === "settlementPending") {
    // Keep the finished-room snapshot intact. Settlement recovery will retry
    // the missing claim; once it exists, a later leave/purge can remove it.
    res.status(409).json({
      error: "settlement_pending",
      message: "La partida aún está terminando de guardar tus recompensas. Inténtalo de nuevo en unos segundos.",
    });
    return;
  }

  if (outcome.kind === "deleted") {
    roomTyping.delete(code);
    roomLiveResponses.delete(code);
    roomSpyUsage.delete(code);
    roomRematch.delete(code);
    roomFunVotes.delete(code);
    roomReactions.delete(code);
    roomPhrases.delete(code);
    roomCategoryPacks.delete(code);
    roomHalloweenScares.delete(code);
    for (const key of halloweenScareCooldowns.keys()) if (key.startsWith(String(outcome.roomId) + ":")) halloweenScareCooldowns.delete(key);
    // The room code can be recycled. Close and discard every SSE connection
    // still registered under the deleted code so clients from the old room
    // can never receive snapshots from a newly created room with the same code.
    const staleSse = sseClients.get(code);
    if (staleSse) {
      for (const client of staleSse) { try { client.res.end(); } catch {} }
      sseClients.delete(code);
    }
    // Reset the per-code broadcast ordering marker as well; it belongs to the
    // deleted room and must not constrain a future room that reuses this code.
    lastBroadcastMarker.delete(code);
    // 🤖 Cancel pending bot timers so they don't fire against a deleted room.
    cleanupBotRoom(code, outcome.roomId);
    res.json({ ok: true, deleted: true });
    return;
  }

  if (outcome.kind === "updated") {
    try {
      const formatted = broadcastAndFormat(outcome.row);
      // The room snapshot we just broadcast already carries the new `hostId`
      // and `hostName`, so every connected SSE client (including the new
      // host) will reconcile via `queryClient.setQueryData`. The client can
      // detect the migration by comparing the previous host with the
      // incoming snapshot — no side-channel SSE event needed (and adding one
      // would clobber the room query cache because the EventSource listener
      // uses the default `onmessage` handler).
      res.json({ ok: true, ...(outcome.newHostId ? { hostMigratedTo: outcome.newHostId } : {}), room: formatted });
      return;
    } catch {
      res.json({ ok: true });
      return;
    }
  }

  res.json({ ok: true });
});

// POST /rooms/:roomCode/react — player sends an emoji reaction (in-memory, ephemeral)
router.post("/:roomCode/react", writeLimiter, async (req, res) => {
  const code = paramStr(req.params.roomCode).toUpperCase();
  const { emoji, playerId, playerName } = req.body as { emoji: string; playerId?: string; playerName: string };
  if (!playerId || !await verifyClaimedIdentity(req, playerId)) {
    res.status(403).json({ error: "Identity verification failed" }); return;
  }
  const [room] = await db.select().from(roomsTable).where(eq(roomsTable.roomCode, code)).limit(1);
  if (!room) { res.status(404).json({ error: "Room not found" }); return; }
  const roomPlayers = parsePlayers(room.playersJson);
  if (!roomPlayers.some((p: any) => p.playerId === playerId)) {
    res.status(403).json({ error: "Only players in the room can react" }); return;
  }
  if (!VALID_REACTIONS.includes(emoji)) { res.status(400).json({ error: "Invalid emoji" }); return; }
  const existing = roomReactions.get(code);
  const list = existing?.roomId === room.id ? existing.items : [];
  const memberName = String(roomPlayers.find((p: any) => p.playerId === playerId)?.playerName ?? "?").slice(0, 30);
  list.push({ id: Math.random().toString(36).slice(2), emoji, playerName: memberName, ts: Date.now() });
  roomReactions.set(code, { roomId: room.id, items: list.slice(-40) });
  // 🚀 Push reactions to all clients immediately (otherwise wait up to 1.5s)
  try {
    const rooms = await db.select().from(roomsTable).where(eq(roomsTable.roomCode, code)).limit(1);
    if (rooms.length > 0) broadcastAndFormat(rooms[0]);
  } catch {}
  res.json({ ok: true });
});

// POST /rooms/:roomCode/category-pack — host sets category pack
// (standard/crazy/mix, or "custom" with categories+label for premium hosts)
router.post("/:roomCode/category-pack", async (req, res) => {
  const code = paramStr(req.params.roomCode).toUpperCase();
  const body = req.body as {
    hostId: string;
    roomId?: number;
    pack: "standard" | "crazy" | "mix" | "custom";
    customCategories?: string[];
    customLabel?: string;
  };
  const { hostId, roomId, pack } = body;
  if (!Number.isInteger(roomId) || roomId <= 0) { res.status(400).json({ error: "Missing roomId" }); return; }
  // 🔒 Bind to the token first so a leaked hostId can't be replayed by a third party.
  if (!await verifyClaimedIdentity(req, hostId)) {
    res.status(403).json({ error: "Identity verification failed" }); return;
  }
  const rooms = await db.select().from(roomsTable).where(eq(roomsTable.roomCode, code)).limit(1);
  if (rooms.length === 0) { res.status(404).json({ error: "Room not found" }); return; }
  if (rooms[0].hostId !== hostId) { res.status(403).json({ error: "Not host" }); return; }
  // 🔒 Category packs are part of the round configuration. Changing them after
  // the game starts would make clients validate/score against different decks.
  // Keep the configuration immutable once the lobby leaves "waiting".
  if (rooms[0].status !== "waiting") {
    res.status(409).json({ error: "Category pack can only be changed while waiting" });
    return;
  }
  if (!["standard", "crazy", "mix", "custom"].includes(pack)) { res.status(400).json({ error: "Invalid pack" }); return; }

  let selectedPack: RoomPackConfig;
  if (pack === "custom") {
    // Gate behind premium server-side — client UI hides it but never trust the client.
    const hostPremium = await isPlayerPremium(hostId);
    if (!hostPremium) { res.status(403).json({ error: "Premium required for custom packs" }); return; }
    const cats = Array.isArray(body.customCategories) ? body.customCategories : [];
    const clean = cats
      .map(c => typeof c === "string" ? c.trim() : "")
      .filter(c => c.length > 0 && c.length <= 60)
      .slice(0, 12);
    if (clean.length < 3) { res.status(400).json({ error: "Need at least 3 categories" }); return; }
    const label = (typeof body.customLabel === "string" ? body.customLabel.trim() : "").slice(0, 40) || "Personalizado";
    selectedPack = { pack: "custom", customCategories: clean, customLabel: label };
  } else {
    selectedPack = { pack };
  }

  // Revalidate after the asynchronous Premium lookup. /start may have won
  // the race while isPlayerPremium() was in flight; never mutate a game that
  // has already left the waiting state.
  const currentMeta = parseBluffMeta(rooms[0].stopperJson) ?? {};
  const packMeta = {
    ...currentMeta,
    categoryPack: pack,
    customCategories: pack === "custom" ? (selectedPack.customCategories ?? null) : null,
    customPackLabel: pack === "custom" ? (selectedPack.customLabel ?? null) : null,
  };
  const [updatedPackRoom] = await db.update(roomsTable)
    .set({ stopperJson: JSON.stringify(packMeta), updatedAt: new Date(), roomVersion: sql`${roomsTable.roomVersion} + 1` })
    .where(and(
      eq(roomsTable.roomCode, code),
      eq(roomsTable.id, roomId),
      eq(roomsTable.status, "waiting"),
      eq(roomsTable.roomVersion, rooms[0].roomVersion),
      eq(roomsTable.hostId, hostId),
    ))
    .returning();

  if (!updatedPackRoom) {
    res.status(409).json({ error: "Room is no longer waiting" });
    return;
  }

  // Update the process-local fast path only after the persisted CAS succeeds.
  setRoomPack(code, updatedPackRoom.id, selectedPack);

  // 🚀 Notify all players the host changed the category pack
  try { broadcastAndFormat(updatedPackRoom); } catch {}
  res.json({ ok: true, categoryPack: pack });
});

// POST /rooms/:roomCode/use-card — player activates their power card
router.post("/:roomCode/use-card", async (req, res) => {
  const code = paramStr(req.params.roomCode).toUpperCase();
  const { playerId } = req.body as { playerId: string };

  // 🔒 A logged-in account can only use a card AS ITSELF (guests pass through).
  if (!await verifyClaimedIdentity(req, playerId)) {
    res.status(403).json({ error: "Identity verification failed" }); return;
  }

  // 🔒 Optimistic-concurrency loop. The card effect is a read-modify-write on
  // the players JSON blob; a naive version could (a) be clobbered by a
  // concurrent /results write (lost answers) or (b) let a double-click apply the
  // card twice. We CAS on `updatedAt`: re-read fresh state each attempt and only
  // commit if nothing else wrote in between, otherwise retry with the new state.
  for (let attempt = 0; attempt < 5; attempt++) {
    const [room] = await db.select().from(roomsTable).where(eq(roomsTable.roomCode, code)).limit(1);
    if (!room) { res.status(404).json({ error: "Room not found" }); return; }

    const players: any[] = parsePlayers(room.playersJson);
    // 🔒 Power cards are round actions. They must be used by a current room
    // member while the round is actually playing; otherwise a client could
    // pre-apply score/effect changes in the lobby or after STOP.
    if (room.status !== "playing") {
      res.status(409).json({ error: "Cards can only be used during a round" }); return;
    }
    // The DB status can remain "playing" briefly after the natural timer
    // expires, until /results or the background sweeper advances the room.
    // Cards are round actions, so the authoritative deadline must also be
    // enforced here; otherwise a late client could activate a card after time.
    const cardDeadline = roundEndTimestamp(room);
    if (cardDeadline !== undefined && Date.now() >= cardDeadline) {
      res.status(409).json({ error: "Round has ended" }); return;
    }
    const me = players.find(p => p.playerId === playerId);
    if (!me || me.powerCardUsed || !me.powerCard) {
      res.status(400).json({ error: "Card not available" }); return;
    }
    const VALID_POWER_CARDS = ["lightning", "shield", "sabotage", "steal", "double_or_nothing"];
    if (!VALID_POWER_CARDS.includes(String(me.powerCard))) {
      res.status(400).json({ error: "Invalid power card" }); return;
    }

    let updatedPlayers = players.map(p =>
      p.playerId === playerId ? { ...p, powerCardUsed: true, powerCardUsedRound: room.currentRound } : p
    );

    // Apply server-side effects
    const card = me.powerCard as string;
    if (card === "sabotage" || card === "steal") {
      // Steal 10 pts from the current leader (not self)
      const sorted = [...updatedPlayers].filter(p => p.playerId !== playerId).sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
      if (sorted.length > 0) {
        const leaderId = sorted[0].playerId;
        updatedPlayers = updatedPlayers.map(p =>
          p.playerId === leaderId ? { ...p, score: Math.max(0, (p.score ?? 0) - 10) } : p
        );
      }
    } else if (card === "shield") {
      updatedPlayers = updatedPlayers.map(p =>
        p.playerId === playerId ? { ...p, bluffImmune: true } : p
      );
    }
    // lightning is a local time display bonus, but score effects must be
  // authoritative because final rewards are calculated from the server state.

    const [updated] = await db.update(roomsTable)
      .set({ playersJson: JSON.stringify(updatedPlayers), updatedAt: new Date(), roomVersion: sql`${roomsTable.roomVersion} + 1` })
      .where(and(
        eq(roomsTable.roomCode, code),
        eq(roomsTable.id, room.id),
        eq(roomsTable.roomVersion, room.roomVersion),
      ))
      .returning();

    if (!updated) continue; // someone else wrote first — retry with fresh state

    // 🚀 Notify all players when a power card is used (sabotage/steal/shield affect everyone)
    const formatted = broadcastAndFormat(updated);
    res.json({ ok: true, card, room: formatted });
    return;
  }

  // Lost the race 5 times in a row (extreme contention) — let the client retry.
  res.status(409).json({ error: "Room busy, try again" });
});

// GET /rooms/:roomCode/events — SSE stream for real-time room state
//
// 🔒 Hardened against three abuse vectors that mattered at scale:
//   1. Subscribing to non-existent room codes (memory DoS via the sseClients map).
//   2. Subscribing to private rooms without being a member (info disclosure).
//   3. Unbounded fan-out per room (single noisy room could exhaust sockets).
const MAX_SSE_CLIENTS_PER_ROOM = 200;
// POST /rooms/:roomCode/events-ticket — mint a narrowly scoped SSE credential.
// EventSource cannot attach X-Stop-Token, so the long-lived session token must
// never be placed in its URL. The returned ticket is room-bound and expires quickly.
router.post("/:roomCode/events-ticket", writeLimiter, async (req, res) => {
  const code = paramStr(req.params.roomCode).toUpperCase();
  const playerId = readPlayerIdPreferHeader(req);
  if (!playerId || !await verifyClaimedIdentity(req, playerId)) {
    res.status(401).json({ error: "Authentication required" });
    return;
  }
  const [roomRow] = await db.select().from(roomsTable).where(eq(roomsTable.roomCode, code)).limit(1);
  if (!roomRow) { res.status(404).json({ error: "Room not found" }); return; }
  const members = parsePlayers(roomRow.playersJson);
  const isMember = members.some((p: any) => p.playerId === playerId);
  if ((roomRow as any).isPublic === false && !isMember) {
    res.status(403).json({ error: "Not a member of this room" });
    return;
  }
  const ticket = issueRoomEventTicket(code, playerId);
  if (!ticket) { res.status(503).json({ error: "Room events authentication unavailable" }); return; }
  res.setHeader("Cache-Control", "no-store");
  res.json({ ticket });
});

router.get("/:roomCode/events", async (req, res) => {
  const code = paramStr(req.params.roomCode).toUpperCase();
  const suppliedPlayerId = (req.query["playerId"] as string) || "";
  const ticketPlayerId = readRoomEventTicket(
    typeof req.query["ticket"] === "string" ? req.query["ticket"] : undefined,
    code,
  );
  if (req.query["ticket"] && !ticketPlayerId) {
    res.status(403).json({ error: "Invalid or expired room event ticket" });
    return;
  }
  let playerId = ticketPlayerId ?? suppliedPlayerId;

  // 1. Room must exist before we ever touch the in-memory map.
  const [roomRow] = await db.select().from(roomsTable).where(eq(roomsTable.roomCode, code)).limit(1);
  if (!roomRow) { res.status(404).json({ error: "Room not found" }); return; }

  // 2. EventSource cannot send the tab token. New clients exchange it for a
  // room-scoped ticket above. During rollout, legacy OAuth clients can still
  // prove identity with their HttpOnly cookie; legacy guest playerId query
  // parameters are NOT credentials and must never unlock member room data.
  if (ticketPlayerId && suppliedPlayerId !== ticketPlayerId) {
    res.status(403).json({ error: "Identity verification failed" });
    return;
  }
  if (!ticketPlayerId && playerId && isLoggedInId(playerId)) {
    const verified = isAuthConfigured() ? readPlayerId(req) : null;
    if (verified !== playerId) {
      res.status(403).json({ error: "Identity verification failed" });
      return;
    }
  } else if (!ticketPlayerId) {
    // Old guest clients may continue watching public rooms, but only as
    // anonymous spectators. Private rooms require the ticket-capable client.
    if ((roomRow as any).isPublic === false) {
      res.status(403).json({ error: "Room event ticket required" });
      return;
    }
    playerId = "";
  }

  const members = parsePlayers(roomRow.playersJson);
  const isMember = !!playerId && members.some((p: any) => p.playerId === playerId);
  if ((roomRow as any).isPublic === false && !isMember) {
    res.status(403).json({ error: "Not a member of this room" }); return;
  }

  // 3. Bound the per-room subscription set so a single hot room can't drown the box.
  const existing = sseClients.get(code);
  if (existing && existing.size >= MAX_SSE_CLIENTS_PER_ROOM) {
    res.status(429).json({ error: "Too many active subscribers for this room" });
    return;
  }

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders?.();

  // Register the client before loading the initial snapshot. Otherwise an update
  // can commit/broadcast between the authorization read and registration and be
  // missed forever by this subscriber.
  const client: SseClient = { res, playerId, roomId: roomRow.id };
  if (!sseClients.has(code)) sseClients.set(code, new Set());
  sseClients.get(code)!.add(client);

  // Load the latest persisted state only after the client is subscribed.
  // broadcastRoom() applies the same monotonic updatedAt guard as every other
  // SSE path, so a concurrent newer broadcast cannot be rolled back by this
  // initial snapshot.
  const [latestRoomRow] = await db.select().from(roomsTable).where(eq(roomsTable.roomCode, code)).limit(1);
  if (!latestRoomRow) {
    sseClients.get(code)?.delete(client);
    if (sseClients.get(code)?.size === 0) sseClients.delete(code);
    res.end();
    return;
  }

  const latestPlayers = parsePlayers(latestRoomRow.playersJson);
  const latestPlayerIds = latestPlayers.map((p: any) => p.playerId).filter(Boolean);
  const cosmeticsMap = await fetchCosmeticsForPlayers(latestPlayerIds);
  const initialPayload = formatRoom(latestRoomRow, cosmeticsMap);
  broadcastRoom(code, initialPayload);

  // Heartbeat every 25s to keep connection alive
  const heartbeat = setInterval(() => {
    try { res.write(": heartbeat\n\n"); } catch { clearInterval(heartbeat); }
  }, 25_000);

  req.on("close", () => {
    clearInterval(heartbeat);
    const set = sseClients.get(code);
    set?.delete(client);
    // Free the map slot when the room is empty so we don't leak entries
    // for short-lived rooms over time.
    if (set && set.size === 0) sseClients.delete(code);
  });
});

// POST /rooms/:roomCode/phrase — quick phrase (social chat)
// POST /rooms/:roomCode/typing — heartbeat: this player is currently typing.
// Throttled by the client to once every ~1.5s. Stale entries auto-expire after 3s.
router.post("/:roomCode/typing", writeLimiter, async (req, res) => {
  const code = paramStr(req.params.roomCode).toUpperCase();
  const { playerId, playerName, responses, round, seq, sessionId } = req.body as {
    playerId: string;
    playerName: string;
    responses?: Record<string, string>;
    round?: number;
    seq?: number;
    sessionId?: string;
  };
  if (!playerId) { res.status(400).json({ error: "Missing playerId" }); return; }
  if (!await verifyClaimedIdentity(req, playerId)) { res.status(403).json({ error: "Identity verification failed" }); return; }

  // Typing presence and live drafts are room-scoped state. A valid identity
  // must also be a current member, otherwise an outsider could inject fake
  // presence/responses and pollute the spy mechanic for the room.
  const [room] = await db.select().from(roomsTable).where(eq(roomsTable.roomCode, code)).limit(1);
  if (!room) { res.status(404).json({ error: "Room not found" }); return; }
  const roomPlayers = parsePlayers(room.playersJson);
  if (!roomPlayers.some((p: any) => p.playerId === playerId)) {
    res.status(403).json({ error: "Only players in the room can send typing updates" }); return;
  }

  // Bind each typing snapshot to the round it was captured in. A delayed
  // request from the previous round must never repopulate the live-draft map
  // after the room has already advanced.
  if (!Number.isInteger(round) || round !== room.currentRound || room.status !== "playing") {
    res.status(409).json({ error: "Typing update belongs to an inactive round" });
    return;
  }

  let m = roomTyping.get(code);
  if (!m) { m = new Map(); roomTyping.set(code, m); }
  const memberName = String(roomPlayers.find((p: any) => p.playerId === playerId)?.playerName ?? "?").slice(0, 30);
  m.set(playerId, { roomId: room.id, round: room.currentRound, name: memberName, ts: Date.now() });

  // 🕵️ Stash live responses so /spy can peek at them. Stale after 5 s.
  if (responses && typeof responses === "object") {
    let lr = roomLiveResponses.get(code);
    if (!lr) { lr = new Map(); roomLiveResponses.set(code, lr); }
    // Sanitize: only keep non-empty string values, cap length
    const safe: Record<string, string> = {};
    for (const [k, v] of Object.entries(responses)) {
      if (typeof v === "string" && v.trim().length > 0) {
        safe[String(k).slice(0, 60)] = v.trim().slice(0, 80);
      }
    }
    const nextSeq = Number.isInteger(seq) ? seq : 0;
    const nextSessionId = typeof sessionId === "string" && sessionId.length > 0 ? sessionId.slice(0, 80) : "legacy";
    const previous = lr.get(playerId);
    // Requests are throttled client-side, but network latency can reorder them.
    // Never let an older snapshot overwrite a newer one for the same player.
    if (!previous || previous.roomId !== room.id || previous.round !== room.currentRound || previous.sessionId !== nextSessionId || nextSeq >= previous.seq) {
      lr.set(playerId, {
        roomId: room.id,
        name: memberName,
        responses: safe,
        round: room.currentRound,
        letter: String(room.currentLetter ?? "").toUpperCase(),
        ts: Date.now(),
        seq: nextSeq,
        sessionId: nextSessionId,
      });
    }
  }

  // Lightweight broadcast — re-fetch room and broadcast formatted state
  const rooms = await db.select().from(roomsTable).where(eq(roomsTable.roomCode, code)).limit(1);
  if (rooms.length > 0) broadcastAndFormat(rooms[0]);
  res.json({ ok: true });
});

// GET /rooms/:roomCode/draft — recover this player's own in-flight responses
// after a reconnect (closed app, lost network, browser crash). Reads from
// the in-memory `roomLiveResponses` map which is refreshed by /typing.
// Returns whatever the server last received for this player in the current
// round; client can decide whether to apply it based on round/letter match.
router.get("/:roomCode/draft", async (req, res) => {
  const code = paramStr(req.params.roomCode).toUpperCase();
  const playerId = (req.query["playerId"] as string) || "";
  if (!playerId) { res.status(400).json({ error: "playerId required" }); return; }
  if (!await verifyClaimedIdentity(req, playerId)) { res.status(403).json({ error: "Identity verification failed" }); return; }

  // Auth: caller must actually be in the room (private rooms expose nothing).
  const [roomRow] = await db.select().from(roomsTable).where(eq(roomsTable.roomCode, code)).limit(1);
  if (!roomRow) { res.status(404).json({ error: "Room not found" }); return; }
  const members = parsePlayers(roomRow.playersJson);
  if (!members.some((p: any) => p.playerId === playerId)) {
    res.status(403).json({ error: "Not a member of this room" });
    return;
  }

  const lr = roomLiveResponses.get(code);
  const entry = lr?.get(playerId);
  if (!entry) { res.json({ responses: {}, ts: 0, age: null }); return; }
  const currentLetter = String(roomRow.currentLetter ?? "").toUpperCase();
  if (entry.roomId !== roomRow.id || entry.round !== roomRow.currentRound || entry.letter !== currentLetter) {
    res.json({ responses: {}, ts: 0, age: null });
    return;
  }
  res.json({
    responses: entry.responses,
    ts: entry.ts,
    age: Date.now() - entry.ts,
    round: entry.round,
    letter: entry.letter,
  });
});

// 🕵️ POST /rooms/:roomCode/spy — peek at one rival's in-progress answer.
// 1 use per round per player. Client should apply -10 pts at submission time.
router.post("/:roomCode/spy", writeLimiter, async (req, res) => {
  const code = paramStr(req.params.roomCode).toUpperCase();
  const { playerId } = req.body as { playerId: string };
  if (!playerId) { res.status(400).json({ error: "Missing playerId" }); return; }
  if (!await verifyClaimedIdentity(req, playerId)) { res.status(403).json({ error: "Identity verification failed" }); return; }

  const callerPremium = await isPlayerPremium(playerId);
  const limit = callerPremium ? SPY_LIMIT_PREMIUM : SPY_LIMIT_FREE;

  // Serialize the entire usage check + candidate selection + consumption
  // against the authoritative room row. A timestamp CAS is not sufficient:
  // two requests can receive the same JavaScript Date millisecond and both
  // pass the old compare-and-swap check.
  const outcome = await db.transaction(async (tx) => {
    const lockedRows = await tx.select().from(roomsTable)
      .where(eq(roomsTable.roomCode, code))
      .for("update");
    if (lockedRows.length === 0) return { kind: "not_found" as const };

    const liveRoom = lockedRows[0];
    if (liveRoom.status !== "playing") {
      return { kind: "not_playing" as const };
    }

    const livePlayers = parsePlayers(liveRoom.playersJson);
    if (!livePlayers.some((p: any) => p.playerId === playerId)) {
      return { kind: "not_member" as const };
    }

    const liveMeta = parseBluffMeta(liveRoom.stopperJson) ?? {};
    const persistedSpyUsage = liveMeta.spyUsage && typeof liveMeta.spyUsage === "object"
      ? liveMeta.spyUsage as Record<string, number>
      : {};
    const current = Number(persistedSpyUsage[playerId] ?? 0);
    if (current >= limit) {
      return {
        kind: "limit" as const,
        current,
      };
    }

    // Only expose a rival draft that belongs to this exact round and letter.
    const lr = roomLiveResponses.get(code);
    if (!lr || lr.size === 0) return { kind: "empty" as const };

    const cutoff = Date.now() - 5000;
    const memberIds = new Set(livePlayers.map((p: any) => p.playerId));
    const candidates: Array<{ pid: string; name: string; cat: string; word: string }> = [];
    for (const [pid, info] of lr.entries()) {
      if (pid === playerId || !memberIds.has(pid)) continue;
      if (info.roomId !== liveRoom.id) continue;
      if (info.round !== liveRoom.currentRound) continue;
      if (info.letter !== String(liveRoom.currentLetter ?? "").toUpperCase()) continue;
      if (info.ts < cutoff) continue;
      for (const [cat, word] of Object.entries(info.responses)) {
        if (word && word.length > 0) candidates.push({ pid, name: info.name, cat, word });
      }
    }
    if (candidates.length === 0) return { kind: "empty" as const };

    const pick = candidates[Math.floor(Math.random() * candidates.length)];
    const nextSpyUsage = { ...persistedSpyUsage, [playerId]: current + 1 };
    const [updated] = await tx.update(roomsTable)
      .set({
        stopperJson: JSON.stringify({ ...liveMeta, spyUsage: nextSpyUsage }),
        updatedAt: new Date(),
          roomVersion: sql`${roomsTable.roomVersion} + 1`,
      })
      .where(eq(roomsTable.id, liveRoom.id))
      .returning();
    if (!updated) return { kind: "conflict" as const };

    return {
      kind: "ok" as const,
      roomId: liveRoom.id,
      pick,
      current,
      usesLeft: limit - (current + 1),
    };
  });

  if (outcome.kind === "not_found") {
    res.status(404).json({ error: "Room not found" }); return;
  }
  if (outcome.kind === "not_playing") {
    res.status(409).json({ error: "El espionaje sólo está activo durante la ronda" }); return;
  }
  if (outcome.kind === "not_member") {
    res.status(403).json({ error: "No estás en esta sala" }); return;
  }
  if (outcome.kind === "limit") {
    res.status(429).json({
      error: callerPremium
        ? "Ya usaste tus 2 espías esta ronda"
        : "Ya espiaste esta ronda. Hazte Premium para 2 usos por ronda.",
    });
    return;
  }
  if (outcome.kind === "empty") {
    res.status(404).json({ error: "Tus rivales aún no escribieron nada 🤷" }); return;
  }
  if (outcome.kind === "conflict") {
    res.status(409).json({ error: "La ronda cambió o el espía ya fue usado; inténtalo de nuevo" }); return;
  }

  // Keep the in-memory map in sync as a fast path for the scoring code; the
  // persisted value remains authoritative across restarts.
  let used = roomSpyUsage.get(code);
  if (!used || used.roomId !== outcome.roomId) {
    used = { roomId: outcome.roomId, uses: new Map<string, number>() };
    roomSpyUsage.set(code, used);
  }
  used.uses.set(playerId, outcome.current + 1);
  res.json({
    rivalName: outcome.pick.name,
    category: outcome.pick.cat,
    word: outcome.pick.word,
    usesLeft: outcome.usesLeft,
    limit,
  });
});

// 👏 POST /rooms/:roomCode/funvote — vote for the funniest answer of the round.
// 1 vote per round per voter. Voting again replaces the previous vote.
router.post("/:roomCode/funvote", writeLimiter, async (req, res) => {
  const code = paramStr(req.params.roomCode).toUpperCase();
  const { playerId, votedPlayerId, category, round, answer } = req.body as {
    playerId?: string;
    votedPlayerId?: string;
    category?: string;
    round?: number;
    answer?: string;
  };
  if (!playerId || !votedPlayerId || !category || typeof round !== "number") {
    res.status(400).json({ error: "Missing fields" }); return;
  }
  if (!await verifyClaimedIdentity(req, playerId)) { res.status(403).json({ error: "Identity verification failed" }); return; }
  if (playerId === votedPlayerId) {
    res.status(400).json({ error: "No puedes votarte a ti mismo" }); return;
  }

  // Membership check + round must be revealing/finished
  const rooms = await db.select().from(roomsTable).where(eq(roomsTable.roomCode, code)).limit(1);
  if (rooms.length === 0) { res.status(404).json({ error: "Room not found" }); return; }
  const room = rooms[0];

  // Fun-votes belong to the round currently being revealed. Do not accept
  // votes while the round is still live, nor let a client manufacture an
  // arbitrary round number that would pollute the in-memory vote stream.
  if (room.status !== "stopped" && room.status !== "finished" &&
      room.status !== "bluffvoting") {
    res.status(409).json({ error: "La votación divertida sólo está disponible al revelar la ronda" });
    return;
  }
  if (round !== room.currentRound) {
    res.status(409).json({ error: "La votación pertenece a otra ronda" });
    return;
  }

  const players = parsePlayers(room.playersJson);
  if (!players.some((p: any) => p.playerId === playerId)) {
    res.status(403).json({ error: "No estás en esta sala" }); return;
  }
  const votedPlayer = players.find((p: any) => p.playerId === votedPlayerId);
  if (!votedPlayer) {
    res.status(404).json({ error: "Ese jugador no está en la sala" }); return;
  }

  // The category/answer pair is displayed from the target player's authoritative
  // round submission. Do not let a client manufacture a different answer and
  // attach applause to it; otherwise the public fun-vote feed can be polluted
  // with fabricated content that was never played.
  const targetAnswers = votedPlayer.answers && typeof votedPlayer.answers === "object"
    ? votedPlayer.answers as Record<string, unknown>
    : {};
  const targetAnswer = targetAnswers[category];
  if (typeof targetAnswer !== "string" || targetAnswer.trim().length === 0) {
    res.status(400).json({ error: "Esa categoría no tiene una respuesta registrada" }); return;
  }
  if (normalizeWord(answer ?? "") !== normalizeWord(targetAnswer)) {
    res.status(400).json({ error: "La respuesta no coincide con la registrada" }); return;
  }

  let votes = roomFunVotes.get(code);
  if (!votes) { votes = new Map(); roomFunVotes.set(code, votes); }
  const key = `${round}:${playerId}`;
  votes.set(key, {
    roomId: room.id,
    round,
    voterId: playerId,
    votedPlayerId,
    category: String(category).slice(0, 60),
    answer: String(answer ?? "").slice(0, 80),
  });

  broadcastAndFormat(room);
  res.json({ ok: true });
});

// POST /rooms/:roomCode/rematch — first caller creates a new room with same settings,
// the new code is broadcast to everyone in the original room so they can jump in with one tap.
router.post("/:roomCode/rematch", writeLimiter, async (req, res) => {
  const oldCode = paramStr(req.params.roomCode).toUpperCase();
  const { playerId } = req.body as { playerId: string };
  // 🔒 A logged-in account can only request a rematch AS ITSELF (guests pass).
  if (!await verifyClaimedIdentity(req, playerId)) {
    res.status(403).json({ error: "Identity verification failed" }); return;
  }

  // Serialize rematches on the finished room row. The old implementation only
  // used roomRematch (process memory), so two simultaneous requests — or two
  // Railway replicas — could create two different rematch rooms.
  try {
    const outcome = await db.transaction(async (tx) => {
      const lockedRows = await tx.select().from(roomsTable)
        .where(eq(roomsTable.roomCode, oldCode))
        .for("update");
      if (lockedRows.length === 0) return { kind: "not_found" as const };

      const oldRoom = lockedRows[0];
      if (oldRoom.status !== "finished") {
        return { kind: "not_finished" as const };
      }

      const oldPlayers = parsePlayers(oldRoom.playersJson);
      const oldPlayer = oldPlayers.find((p: any) => p.playerId === playerId);
      if (!oldPlayer) {
        return { kind: "not_member" as const };
      }

      const oldMeta = parseBluffMeta(oldRoom.stopperJson) ?? {};
      const persistedRematch = typeof oldMeta.rematchCode === "string"
        ? oldMeta.rematchCode.toUpperCase()
        : null;
      const persistedRematchRoomId = Number.isInteger(oldMeta.rematchRoomId)
        ? oldMeta.rematchRoomId
        : null;

      // Idempotency is persisted against the immutable room id. The roomCode
      // is only a public locator and can be recycled after cleanup.
      if (persistedRematch && persistedRematchRoomId !== null) {
        const target = await tx.select({
          id: roomsTable.id,
          roomCode: roomsTable.roomCode,
          hostId: roomsTable.hostId,
          status: roomsTable.status,
        })
          .from(roomsTable)
          .where(eq(roomsTable.id, persistedRematchRoomId))
          .limit(1);
        if (
          target.length > 0 &&
          target[0].roomCode === persistedRematch &&
          (target[0].status === "waiting" || target[0].status === "playing") &&
          oldPlayers.some((p: any) => p.playerId === target[0].hostId)
        ) {
          return { kind: "existing" as const, rematchCode: persistedRematch, oldRoom };
        }
      } else if (persistedRematch) {
        // Legacy rooms only stored the rematch by recyclable roomCode. That
        // pointer is not safe as an idempotency key: after the target room is
        // deleted, the same code can be allocated to an unrelated room whose
        // host/settings happen to match. Without the immutable rematchRoomId
        // there is no authoritative way to prove ownership, so create a fresh
        // rematch instead of following an ambiguous legacy pointer.
      }

      // The caller's identity/name/cosmetics come from the authoritative old
      // room snapshot. Client-supplied playerName/avatarColor are deliberately ignored.
      const authoritativeName = String(oldPlayer.playerName ?? oldRoom.hostName ?? "?").trim().slice(0, 30) || "?";
      const authoritativeAvatarColor = typeof oldPlayer.avatarColor === "string" && oldPlayer.avatarColor.trim()
        ? oldPlayer.avatarColor.trim().slice(0, 32)
        : "#e53e3e";

      const players = [{
        playerId,
        playerName: authoritativeName,
        avatarColor: authoritativeAvatarColor,
        score: 0,
        roundScore: 0,
        isHost: true,
        isReady: false,
      }];

      // Carry the authoritative category configuration into the new room's
      // persisted metadata. This makes the rematch independent of process-local
      // Maps and ensures /start cannot lose the selected deck.
      const rematchPackMeta = {
        categoryPack: typeof oldMeta.categoryPack === "string" ? oldMeta.categoryPack : undefined,
        customCategories: Array.isArray(oldMeta.customCategories) ? [...oldMeta.customCategories] : undefined,
        customPackLabel: typeof oldMeta.customPackLabel === "string" ? oldMeta.customPackLabel : undefined,
        halloweenPreview: oldMeta.halloweenPreview === true,
      };

      // The room-code UNIQUE constraint is the final authority. INSERT ...
      // ON CONFLICT DO NOTHING makes collision retries safe even under concurrency.
      let newCode: string | null = null;
      for (let attempt = 0; attempt < 10 && !newCode; attempt++) {
        const candidate = generateRoomCode();
        const inserted = await tx.insert(roomsTable).values({
          roomCode: candidate,
          hostId: playerId,
          hostName: authoritativeName,
          status: "waiting",
          currentRound: 0,
          maxRounds: oldRoom.maxRounds,
          maxPlayers: oldRoom.maxPlayers ?? 8,
          gameMode: oldRoom.gameMode ?? "classic",
          language: oldRoom.language,
          playersJson: JSON.stringify(players),
          stopperJson: JSON.stringify(rematchPackMeta),
          isPublic: false,
        }).onConflictDoNothing({ target: roomsTable.roomCode }).returning({ roomCode: roomsTable.roomCode });
        if (inserted.length > 0) newCode = inserted[0].roomCode;
      }

      if (!newCode) {
        throw new Error("Could not allocate a unique rematch room code");
      }

      // Persist the link in the old finished room so it remains idempotent after
      // a process restart and consistent across Railway replicas.
      const createdRematch = await tx.select({ id: roomsTable.id })
        .from(roomsTable)
        .where(eq(roomsTable.roomCode, newCode))
        .limit(1);
      if (createdRematch.length === 0) {
        throw new Error("Rematch room disappeared before link persistence");
      }

      const newMeta = {
        ...oldMeta,
        rematchCode: newCode,
        rematchRoomId: createdRematch[0].id,
      };
      const updatedOldRows = await tx.update(roomsTable)
        .set({ stopperJson: JSON.stringify(newMeta), updatedAt: new Date(), roomVersion: sql`${roomsTable.roomVersion} + 1` })
        .where(eq(roomsTable.id, oldRoom.id))
        .returning();

      return {
        kind: "created" as const,
        rematchCode: newCode,
        oldRoom: updatedOldRows[0] ?? { ...oldRoom, stopperJson: JSON.stringify(newMeta) },
      };
    });

    if (outcome.kind === "not_found") {
      res.status(404).json({ error: "Room not found" }); return;
    }
    if (outcome.kind === "not_finished") {
      res.status(409).json({ error: "Rematch is only available after the match has finished" }); return;
    }
    if (outcome.kind === "not_member") {
      res.status(403).json({ error: "Only players in the room can request a rematch" }); return;
    }

    // A rematch must preserve the category deck selected for the finished
    // room. Without this copy, crazy/mix/custom rooms silently restart as the
    // standard pack even though the endpoint promises the same game settings.
    const previousPack = getRoomPack(oldCode, outcome.oldRoom.id);
    const oldMetaForPack = parseBluffMeta(outcome.oldRoom.stopperJson) ?? {};
    const rematchRoomId = Number.isInteger(oldMetaForPack.rematchRoomId) ? oldMetaForPack.rematchRoomId : null;
    const persistedPack = typeof oldMetaForPack.categoryPack === "string"
      ? oldMetaForPack.categoryPack
      : null;
    const persistedCustomCategories = Array.isArray(oldMetaForPack.customCategories)
      ? [...oldMetaForPack.customCategories]
      : undefined;
    const persistedCustomLabel = typeof oldMetaForPack.customPackLabel === "string"
      ? oldMetaForPack.customPackLabel
      : undefined;

    if ((previousPack || persistedPack) && rematchRoomId !== null) {
      setRoomPack(outcome.rematchCode, rematchRoomId, {
        pack: previousPack?.pack ?? persistedPack as any,
        customCategories: previousPack?.customCategories
          ? [...previousPack.customCategories]
          : persistedCustomCategories,
        customLabel: previousPack?.customLabel ?? persistedCustomLabel,
      });
    }

    // A rematch code can be recycled from a previously deleted room.
    // Clear only after the INSERT committed, so stale in-memory state cannot
    // leak into the new match while active-room collisions remain untouched.
    if (outcome.kind === "created") {
      const newCode = outcome.rematchCode;
      roomCategoryPacks.delete(newCode);
      roomReactions.delete(newCode);
      roomPhrases.delete(newCode);
      roomTyping.delete(newCode);
      roomHalloweenScares.delete(newCode);
      for (const key of halloweenScareCooldowns.keys()) {
        if (key.startsWith(String(rematchRoomId) + ":")) halloweenScareCooldowns.delete(key);
      }
      lastBroadcastMarker.delete(newCode);
      roomLiveResponses.delete(newCode);
      roomSpyUsage.delete(newCode);
      roomFunVotes.delete(newCode);
      roomRematch.delete(newCode);

      // Restore the authoritative pack snapshot after stale-state cleanup.
      if ((previousPack || persistedPack) && rematchRoomId !== null) {
        setRoomPack(newCode, rematchRoomId, {
          pack: previousPack?.pack ?? persistedPack as any,
          customCategories: previousPack?.customCategories
            ? [...previousPack.customCategories]
            : persistedCustomCategories,
          customLabel: previousPack?.customLabel ?? persistedCustomLabel,
        });
      }
    }

    roomRematch.set(oldCode, { roomId: outcome.oldRoom.id, rematchCode: outcome.rematchCode });
    // Auto-clear only the in-memory fast-path after 5 minutes. The authoritative
    // link remains persisted in stopperJson and is still returned after restart.
    setTimeout(() => {
      const current = roomRematch.get(oldCode);
      if (current?.roomId === outcome.oldRoom.id && current.rematchCode === outcome.rematchCode) roomRematch.delete(oldCode);
    }, 5 * 60 * 1000);

    // Broadcast the persisted rematchCode to everyone still subscribed to the old room.
    broadcastAndFormat(outcome.oldRoom);
    res.json({ rematchCode: outcome.rematchCode });
  } catch (error) {
    console.error("[rooms/rematch] failed:", error);
    res.status(503).json({ error: "Could not create rematch" });
  }
});

router.post("/:roomCode/phrase", writeLimiter, async (req, res) => {
  const code = paramStr(req.params.roomCode).toUpperCase();
  const { playerId, playerName, phraseIndex } = req.body as { playerId?: string; playerName: string; phraseIndex: number };
  if (!playerId || !await verifyClaimedIdentity(req, playerId)) {
    res.status(403).json({ error: "Identity verification failed" }); return;
  }
  const [room] = await db.select().from(roomsTable).where(eq(roomsTable.roomCode, code)).limit(1);
  if (!room) { res.status(404).json({ error: "Room not found" }); return; }
  const roomPlayers = parsePlayers(room.playersJson);
  if (!roomPlayers.some((p: any) => p.playerId === playerId)) {
    res.status(403).json({ error: "Only players in the room can send phrases" }); return;
  }
  if (phraseIndex < 0 || phraseIndex >= QUICK_PHRASES.length) {
    res.status(400).json({ error: "Invalid phrase" }); return;
  }
  const phrase: QuickPhrase = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
    playerName: String(roomPlayers.find((p: any) => p.playerId === playerId)?.playerName ?? "?").slice(0, 30),
    text: QUICK_PHRASES[phraseIndex],
    ts: Date.now(),
  };
  const existing = roomPhrases.get(code);
  const current = existing?.roomId === room.id ? existing.items : [];
  roomPhrases.set(code, { roomId: room.id, items: [...current, phrase].slice(-30) });
  // 🚀 Push phrases to all clients in real time
  try {
    const rooms = await db.select().from(roomsTable).where(eq(roomsTable.roomCode, code)).limit(1);
    if (rooms.length > 0) broadcastAndFormat(rooms[0]);
  } catch {}
  res.json({ ok: true });
});

// POST /rooms/:roomCode/halloween-scare — cosmetic scare sent to the other players in the active round.
router.post("/:roomCode/halloween-scare", halloweenScareLimiter, async (req, res) => {
  const code = paramStr(req.params.roomCode).toUpperCase();
  const { playerId, scareId } = req.body ?? {};
  if (!playerId || !await verifyClaimedIdentity(req, playerId)) {
    res.status(403).json({ error: "Identity verification failed" }); return;
  }
  if (!halloweenEventAllowed(req)) {
    res.status(409).json({ error: "Halloween event is not active" }); return;
  }
  const [room] = await db.select().from(roomsTable).where(eq(roomsTable.roomCode, code)).limit(1);
  if (!room) { res.status(404).json({ error: "Room not found" }); return; }
  if (room.status !== "playing") { res.status(409).json({ error: "Scares are only available during a round" }); return; }
  const players = parsePlayers(room.playersJson);
  const me = players.find((p: any) => p.playerId === playerId);
  if (!me) { res.status(403).json({ error: "Only players in the room can scare" }); return; }

  // Keep manual Halloween scares consistent with STOP/Solo: custom-category
  // rooms are not part of the standard Halloween event layer. Recover the
  // pack from persisted stopper metadata after an API restart.
  const scareMeta = parseBluffMeta(room.stopperJson) ?? {};
  const scarePack = getRoomPack(code, room.id)?.pack ?? scareMeta.categoryPack ?? "standard";
  if (scarePack === "custom") {
    res.status(409).json({ error: "Halloween scares are disabled for custom category rooms" });
    return;
  }

  const allowed = ["clown", "horrorMask", "hauntedDoll", "creepyDoll", "demonMask"] as const;
  const safeScareId = allowed.includes(scareId) ? scareId : allowed[Math.floor(Math.random() * allowed.length)];
  const cooldownKey = String(room.id) + ":" + playerId;
  const last = halloweenScareCooldowns.get(cooldownKey) ?? 0;
  const now = Date.now();
  const remaining = 18_000 - (now - last);
  if (remaining > 0) { res.status(429).json({ error: "Susto en enfriamiento", retryAfterMs: remaining }); return; }

  const event: HalloweenRoomScare = {
    roomId: room.id,
    id: String(now) + "-" + Math.random().toString(36).slice(2),
    playerId,
    scareId: safeScareId,
    playerName: String(me.playerName ?? "?").slice(0, 30),
    round: room.currentRound ?? 0,
    ts: now,
  };
  const persistentEvents = [
    ...(me.loginMethod !== "guest" ? [{ playerId, type: "scare_provoked" as const, eventKey: `provoked:${event.id}` }] : []),
    ...players.filter((p: any) => p.playerId && p.playerId !== playerId && !p.isBot && p.loginMethod !== "guest").map((p: any) => ({
      playerId: p.playerId,
      type: "scare_received" as const,
      eventKey: `received:${event.id}:${p.playerId}`,
    })),
  ];
  try {
    {
      const cooldownResult = await recordHalloweenScareEventsWithCooldown(
        persistentEvents,
        isHalloweenPreviewAuthorized(req),
        room.id,
        room.currentRound ?? 0,
        playerId,
      );
      if (cooldownResult.ended) {
        res.status(409).json({ error: "Round ended before Halloween scare was recorded" });
        return;
      }
      if (!cooldownResult.cooldownClaimed) {
        res.status(429).json({
          error: "Susto en enfriamiento",
          retryAfterMs: cooldownResult.cooldownMs,
        });
        return;
      }
    }

    // The persistence transaction protects the room only while it runs. Fetch
    // the current snapshot before publishing the cosmetic event so a round
    // that ended during the await can never receive a stale "playing" update.
    const [currentRoom] = await db.select().from(roomsTable)
      .where(eq(roomsTable.id, room.id))
      .limit(1);
    if (!currentRoom ||
        currentRoom.status !== "playing" ||
        Number(currentRoom.currentRound) !== Number(room.currentRound)) {
      // The DB transaction already persisted this exact cooldown before the
      // cosmetic broadcast. If the round changed in the tiny post-commit
      // window, roll back only this claim so the player can scare normally in
      // the new round. Matching available_at prevents deleting a newer claim.
      if (cooldownResult.cooldownUntil !== null) {
        await db.execute(sql`
          DELETE FROM halloween_scare_cooldowns
          WHERE room_id = ${room.id}
            AND player_id = ${playerId}
            AND available_at = ${cooldownResult.cooldownUntil}
        `);
      }
      res.status(409).json({ error: "Round changed before Halloween scare was published" });
      return;
    }

    // Only consume the cooldown and publish the cosmetic event after the
    // authoritative progress transaction and fresh room-state check succeed.
    halloweenScareCooldowns.set(cooldownKey, now);
    roomHalloweenScares.set(code, event);
    broadcastAndFormat(currentRoom);
    res.json({ ok: true, eventId: event.id, cooldownMs: 18_000 });
  } catch (error) {
    console.error("[rooms/halloween-scare] persistence failed:", error);
    res.status(503).json({ error: "Halloween scare could not be recorded" });
  }
});

// POST /rooms/:roomCode/stop — ANY player IN THE ROOM can stop the round globally
router.post("/:roomCode/stop", async (req, res) => {
  const roomCode = paramStr(req.params.roomCode);
  const { playerId, playerName } = req.body;

  if (!playerId) { res.status(400).json({ error: "playerId required" }); return; }
  // 🔒 A logged-in account can only call STOP AS ITSELF (guests pass through).
  if (!await verifyClaimedIdentity(req, playerId)) {
    res.status(403).json({ error: "Identity verification failed" }); return;
  }

  const rooms = await db.select().from(roomsTable).where(eq(roomsTable.roomCode, roomCode.toUpperCase())).limit(1);
  if (rooms.length === 0) { res.status(404).json({ error: "Room not found" }); return; }

  const room = rooms[0];

  // 🔐 Authorization: caller must actually be in the room. Without this, any
  // process knowing the room code could remotely freeze the round for griefing.
  const roomPlayers = parsePlayers(room.playersJson);
  const isMember = roomPlayers.some((p: any) => p.playerId === playerId);
  if (!isMember) {
    res.status(403).json({ error: "Only players in the room can call STOP" });
    return;
  }

  // Only stop if currently playing (ignore duplicate stops)
  if (room.status !== "playing") {
    res.json(formatRoom(room));
    return;
  }

  const memberName = String(roomPlayers.find((p: any) => p.playerId === playerId)?.playerName ?? "?").slice(0, 30);
  const stopper = { id: playerId, name: memberName, stopTimestamp: Date.now() };

  // Preserve the authoritative round-start timestamp so clients keep seeing
  // a consistent deadline through STOP → freeze → submit transitions.
  const prevMeta = parseBluffMeta(room.stopperJson) ?? {};
  const newMeta = {
    ...prevMeta,
    stopper,
    stopTimestamp: stopper.stopTimestamp,
    roundStartedAt: prevMeta.roundStartedAt ?? Date.now(),
  };

  // 🔒 Atomically transition PLAYING → STOPPED. Halloween is best-effort and
  // must never be able to roll back the authoritative game transition.
  const updated = await db.transaction(async (tx) => {
    const [stopped] = await tx.update(roomsTable)
      .set({
        status: "stopped",
        stopperJson: JSON.stringify(newMeta),
        updatedAt: new Date(),
          roomVersion: sql`${roomsTable.roomVersion} + 1`,
      })
      .where(and(
        eq(roomsTable.roomCode, roomCode.toUpperCase()),
        eq(roomsTable.id, room.id),
        eq(roomsTable.status, "playing"),
        eq(roomsTable.roomVersion, room.roomVersion),
      ))
      .returning();

    if (!stopped) return null;

    return stopped;
  });

  // A simultaneous STOP can win the roomVersion compare-and-swap first.
  // In that case this request has no updated row; never pass null to
  // broadcastAndFormat()/formatRoom(), which dereferences stopperJson.
  if (!updated) {
    const [latestRoom] = await db.select().from(roomsTable)
      .where(and(
        eq(roomsTable.roomCode, roomCode.toUpperCase()),
        eq(roomsTable.id, room.id),
      ))
      .limit(1);
    if (!latestRoom) {
      res.status(404).json({ error: "Room not found" });
      return;
    }
    if (latestRoom.status !== "playing") {
      // The competing request already stopped or advanced this exact room.
      // Return its authoritative state without replaying STOP side effects.
      res.json(formatRoom(latestRoom));
      return;
    }
    res.status(409).json({ error: "Room changed while stopping; please retry" });
    return;
  }

  try {
    // Halloween is deliberately persisted only after the authoritative STOP
    // transaction has committed. A Halloween DB failure must never roll back STOP.
    const stopMeta = parseBluffMeta(room.stopperJson) ?? {};
    const stopPack = getRoomPack(roomCode.toUpperCase(), room.id)?.pack ?? stopMeta.categoryPack ?? "standard";
    if (halloweenEventAllowed(req) && stopPack !== "custom") {
      const scareKey = `stop:${roomCode.toUpperCase()}:${room.currentRound ?? 0}:${stopper.stopTimestamp}`;
      const stopScareEvents = [
        ...(roomPlayers.find((p: any) => p.playerId === playerId && p.loginMethod !== "guest")
          ? [{ playerId, type: "scare_provoked" as const, eventKey: `provoked:${scareKey}` }]
          : []),
        ...roomPlayers.filter((p: any) => p.playerId && p.playerId !== playerId && !p.isBot && p.loginMethod !== "guest").map((p: any) => ({
          playerId: p.playerId,
          type: "scare_received" as const,
          eventKey: `received:${scareKey}:${p.playerId}`,
        })),
      ];
      if (stopScareEvents.length > 0) {
        try {
          await db.transaction(async (tx) => {
            await recordHalloweenScareEventsInTransaction(
              tx,
              stopScareEvents,
              isHalloweenPreviewAuthorized(req),
              updated.id,
              "stopped",
              room.currentRound,
            );
          });
        } catch (error) {
          console.error("[rooms/halloween-scare] STOP event persistence failed; keeping STOP committed:", error);
        }
      }
    }
  
    // STOP is already committed. Halloween persistence is best-effort and
    // cannot alter the authoritative game result.
    } catch (error) {
    console.error("[rooms/halloween-scare] post-STOP Halloween processing failed; keeping STOP committed:", error);
  }

  res.json(broadcastAndFormat(updated));

  // 🤖 If bots are in this room and haven't submitted yet, rush them so the
  // round can advance ~3s after STOP (mimics a human freezing then submitting).
  const updatedPlayers = parsePlayers(updated.playersJson);
  const pendingBots = updatedPlayers.filter((p: any) => p.isBot && !p.isReady);
  if (pendingBots.length > 0) {
    rushBotSubmits({
      roomCode: roomCode.toUpperCase(),
      roomId: updated.id,
      bots: pendingBots.map((b: any) => ({ playerId: b.playerId })),
      deps: botDeps,
    });
  }
});

// POST /rooms/:roomCode/results — each player submits their answers after STOP
// Hard cap on category submissions per round to prevent score inflation via fake category keys.
// Standard Scattergories decks across all supported languages have ≤12 categories; 15 gives margin.
const MAX_CATEGORIES_PER_ROUND = 15;

router.post("/:roomCode/results", writeLimiter, async (req, res) => {
  const roomCode = paramStr(req.params.roomCode);
  const body = SubmitRoomResultsBody.safeParse(req.body);
  if (!body.success) { res.status(400).json({ error: "Invalid request body" }); return; }

  // 🔒 A logged-in account can only submit results AS ITSELF — blocks score
  // injection under another account's id. Guests (UUID ids) pass through.
  if (!await verifyClaimedIdentity(req, body.data.playerId)) {
    res.status(403).json({ error: "Identity verification failed" }); return;
  }

  const rooms = await db.select().from(roomsTable).where(eq(roomsTable.roomCode, roomCode.toUpperCase())).limit(1);
  if (rooms.length === 0) { res.status(404).json({ error: "Room not found" }); return; }

  const room = rooms[0];
  if (room.status !== "stopped" && room.status !== "playing") {
    res.json(formatRoom(room));
    return;
  }

  // A playing round may accept results only once its natural timer has expired.
  // Otherwise clients could submit early; when the last player does so,
  // finalizeRoundState() would advance the round before the authoritative
  // deadline. Explicit STOP already moves the room to "stopped".
  if (room.status === "playing") {
    const endTs = roundEndTimestamp(room);
    if (endTs && Date.now() < endTs) {
      res.status(409).json({ error: "Round is still in progress" });
      return;
    }
  }

  // ── Idempotency guard ─────────────────────────────────────────────────────
  // If this player already submitted for the current round (isReady === true),
  // return the current room state without re-applying score — prevents double-submit cheats.
  const existingPlayers = parsePlayers(room.playersJson);
  const me = existingPlayers.find((p: any) => p.playerId === body.data.playerId);
  // A valid session alone is not enough: /results mutates the room state and
  // can trigger round advancement/final leaderboard side effects. Only an
  // actual member of this room may submit results for it.
  if (!me) {
    res.status(403).json({ error: "Player is not a member of this room" });
    return;
  }
  if (me.isReady === true) {
    res.json(formatRoom(room));
    return;
  }
  // ─────────────────────────────────────────────────────────────────────────

  // ── Stuck-player grace window ─────────────────────────────────────────────
  // After STOP we wait this long before considering non-submitters as
  // truly disconnected. A player who DID submit (even late) gets their
  // answers scored normally — we never zero out an honest submission just
  // because their request was slow. Only the sweep below zeros players
  // who never sent anything.
  // 🛡️ Anti-cheat: bounded window. Honest client freezes 3s after STOP and
  // submits immediately. 15s is generous enough for mobile networks with
  // multi-second hiccups but still short enough that a tampered client can't
  // keep typing words for 30+ seconds. Any /results that arrives after this
  // cutoff is accepted but scored ZERO (see hard cutoff below) — the player
  // can't gain points by stalling.
  // (SUBMIT_GRACE_MS / PRESENCE_GRACE_MS are module-level constants now so the
  // background sweeper can reuse the exact same windows.)
  const stopMeta = parseBluffMeta(room.stopperJson);
  const stopTimestamp: number | undefined =
    stopMeta?.stopTimestamp ?? stopMeta?.stopper?.stopTimestamp;
  // ─────────────────────────────────────────────────────────────────────────

  const players = existingPlayers;
  const { playerId } = body.data;
  // The power-card state is authoritative in the room snapshot. Only a card
  // actually consumed during this round may affect scoring; merely owning a
  // "double_or_nothing" card must never double a score.
  const card = me.powerCardUsed && me.powerCardUsedRound === room.currentRound
    ? String(me.powerCard ?? "")
    : "";

  // Update this player's score and mark as ready; store only server-approved
  // bluff data.
  const { answers } = body.data;

  // ── T002: Letter validation — strip answers that don't start with the correct letter
  const letter = (room.currentLetter ?? "A").toUpperCase();

  // The category key is part of the client payload, so it must never become
  // authoritative for scoring. Only categories actually shown for this room
  // and round may contribute points; otherwise an attacker can invent a
  // category name and exploit the validator's defensive "unknown dictionary"
  // fallback to score arbitrary words.
  const packConfig = getRoomPack(roomCode.toUpperCase(), room.id);
  // The in-memory pack map is only a fast path. After an API restart it is
  // empty, so scoring/validation MUST recover the authoritative pack and
  // custom categories persisted in stopperJson (formatRoom already does this).
  const persistedRoundMeta = parseBluffMeta(room.stopperJson) ?? {};
  const configuredPack = packConfig?.pack ?? persistedRoundMeta.categoryPack ?? "standard";
  const persistedCustomCategories = Array.isArray(persistedRoundMeta.customCategories)
    ? persistedRoundMeta.customCategories
    : undefined;
  const configuredCustomCategories = packConfig?.customCategories ?? persistedCustomCategories;
  const configuredCategories = resolveCategoriesForRound(
    configuredPack,
    letter,
    room.currentRound ?? 1,
    configuredCustomCategories,
  );
  // The standard pack is localized client-side. Accept its four supported
  // language labels; crazy/mix intentionally use the Spanish labels used by
  // the room UI. Custom packs use their exact server-supplied categories.
  const standardLocalized = [
    "Nombre", "Lugar", "Animal", "Objeto", "Color", "Fruta", "Marca",
    "Name", "Place", "Animal", "Object", "Color", "Fruit", "Brand",
    "Nome", "Lugar", "Animal", "Objeto", "Cor", "Fruta", "Marca",
    "Prénom", "Lieu", "Animal", "Objet", "Couleur", "Fruit", "Marque",
  ];
  const allowedCategories = new Set(
    (configuredPack === "standard" ? standardLocalized : configuredCategories)
      .map((cat) => normalizeWord(cat)),
  );
  // Halloween can replace one standard label with a themed label on the client.
  // Accept those labels here; isWordValidAsync canonicalizes them back to the
  // authoritative category before dictionary/AI validation.
  if (configuredPack === "standard") {
    for (const alias of Object.keys(HALLOWEEN_CATEGORY_ALIASES)) {
      allowedCategories.add(normalizeWord(alias));
    }
  }

  // Bluff declarations are client input and must be constrained to the
  // authoritative categories for this exact room/round. Otherwise a malicious
  // client can inject arbitrary category names and resolveBluffs() awards +20
  // for each fabricated category with no votes.
  const rawBluffedCategories = Array.isArray(body.data.bluffedCategories)
    ? body.data.bluffedCategories
    : [];
  const uniqueBluffedCategories: string[] = [];
  for (const category of rawBluffedCategories) {
    if (typeof category !== "string") continue;
    if (!allowedCategories.has(normalizeWord(category))) continue;
    if (uniqueBluffedCategories.some((c) => normalizeWord(c) === normalizeWord(category))) continue;
    uniqueBluffedCategories.push(category.slice(0, 80));
    if (uniqueBluffedCategories.length >= Math.min(12, Math.max(1, configuredCategories.length))) break;
  }
  const rawBluffedWords = body.data.bluffedWords;
  const serverBluffedWords: Record<string, string> = {};
  if (rawBluffedWords && typeof rawBluffedWords === "object") {
    for (const category of uniqueBluffedCategories) {
      const value = rawBluffedWords[category];
      if (typeof value === "string" && value.trim()) {
        serverBluffedWords[category] = value.trim().slice(0, 80);
      }
    }
  }
  const serverBluffedCategories = uniqueBluffedCategories;


  const safeAnswers: Record<string, string> = {};
  if (answers && typeof answers === "object") {
    const entries = Object.entries(answers).slice(0, MAX_CATEGORIES_PER_ROUND);
    for (const [cat, val] of entries) {
      if (!allowedCategories.has(normalizeWord(cat))) continue;
      if (typeof val === "string" && val.trim().length > 0) {
        const word = val.trim().slice(0, 80);
        const normalizedWord = normalizeWord(word);
        const normalizedLetter = normalizeWord(letter);
        if (
          normalizedWord.length >= 3 &&
          normalizedWord.startsWith(normalizedLetter)
        ) {
          safeAnswers[cat] = word;
        }
        // Answers starting with wrong letter are silently dropped
      }
    }
  }

  // ── 🛡️ Server-AUTHORITATIVE score recalculation ─────────────────────────
  // Client `roundScore` is IGNORED. We recompute everything from `answers`
  // so a tampered request (e.g. devtools) cannot inflate points. We also
  // cap valid answers at AUTHORITATIVE_CATEGORY_CAP — even if the client
  // injects fake category keys, only this many can score (defends against
  // category-key injection padding the score with extra +10s).
  // Custom room packs may contain up to 12 categories; the 8-category limit
  // only applies to the standard language packs. Use the authoritative round
  // configuration so legitimate custom answers are not silently discarded.
  const AUTHORITATIVE_CATEGORY_CAP = Math.min(12, Math.max(1, configuredCategories.length));
  const scoredEntries = await Promise.all(
    Object.entries(safeAnswers).map(async ([category, word]) => ({
      word,
      valid: await isWordValidAsync(word, letter, category, room.language ?? "es", playerId),
    })),
  );
  const validNorms = new Set<string>();
  let validAnswerCountRaw = 0;
  for (const entry of scoredEntries) {
    const norm = normalizeWord(entry.word);
    if (entry.valid && !validNorms.has(norm)) {
      validNorms.add(norm);
      validAnswerCountRaw++;
    }
  }
  const baseScoreRaw = validAnswerCountRaw * 10;
  const validAnswerCount = Math.min(validAnswerCountRaw, AUTHORITATIVE_CATEGORY_CAP);
  const baseScore = Math.min(baseScoreRaw, validAnswerCount * 10);

  // ⏱️ Stopper +5 speed bonus — only if THIS player called STOP and filled
  // every authoritative category for this exact room/round. The threshold must
  // follow the actual pack size: custom packs can have 3–12 categories, while
  // standard/crazy/mix can differ. This mirrors the client's "all filled" rule
  // but remains server-authoritative.
  const stopMetaForScore = parseBluffMeta(room.stopperJson);
  const stopperId: string | undefined =
    stopMetaForScore?.stopper?.id ?? stopMetaForScore?.id;
  const isStopper = stopperId === playerId;
  const STOPPER_BONUS_THRESHOLD = Math.min(12, Math.max(1, configuredCategories.length));
  let cappedRoundScore = baseScore;
  if (isStopper && validAnswerCount >= STOPPER_BONUS_THRESHOLD) {
    cappedRoundScore += 5;
  }

  // 🕵️ Authoritative spy penalty: -10 pts if the server registered a spy use this round.
  // Persisted round metadata is the source of truth after API restarts.
  const spies = stopMetaForScore?.spyUsage;
  if (spies && Number(spies[playerId] ?? 0) > 0) {
    cappedRoundScore = Math.max(0, cappedRoundScore - 10);
  }

  // 🎯 Doble o Nada: apply the advertised x2 only when this exact player
  // actually consumed the card this round. Merely owning the card is not enough.
  // The use-card route marks powerCardUsed atomically, so the multiplier cannot
  // be replayed by a second /results request.
  if (
    me.powerCardUsed === true &&
    me.powerCardUsedRound === room.currentRound &&
    me.powerCard === "double_or_nothing"
  ) {
    cappedRoundScore *= 2;
  }

  // 🛡️ Anti-cheat hard cutoff: submissions that arrive AFTER the grace window
  // score zero. A tampered client that buffered extra words past STOP can't
  // benefit because waiting past the cutoff zeroes them anyway. Honest clients
  // freeze for 3s and submit immediately, so they comfortably beat the 8s.
  // Apply the same hard cutoff to both explicit STOP and natural timer expiry.
  // Without this, a late /results request after a round timed out naturally could
  // still score before the background sweeper persisted the zeroed player.
  const roundEndTs = roundEndTimestamp(room);
  const lightningUsedThisRound =
    me.powerCard === "lightning" &&
    me.powerCardUsed === true &&
    me.powerCardUsedRound === room.currentRound;
  // An explicit STOP ends the round immediately. The grace window must start
  // at STOP, not at the original natural deadline, otherwise a player could
  // submit newly-added answers long after an early STOP. Lightning can extend
  // a natural timer, but it must never extend an explicit STOP.
  const effectivePlayerEndTs = stopTimestamp
    ? stopTimestamp
    : roundEndTs
      ? roundEndTs + (lightningUsedThisRound ? 15_000 : 0)
      : undefined;
  if (effectivePlayerEndTs && Date.now() - effectivePlayerEndTs > SUBMIT_GRACE_MS) {
    cappedRoundScore = 0;
  }

  const finishedAt = Date.now();
  const updatedPlayers = players.map((p: any) => {
    if (p.playerId === playerId) {
      return {
        ...p,
        score: (p.score || 0) + cappedRoundScore,
        roundScore: cappedRoundScore,
        isReady: true,
        answers: safeAnswers,
        // Server-validated count is persisted with the round snapshot so
        // final Season Pass events never need to trust raw client answers.
        validAnswerCount,
        // ⏱️ Tie-breaker source-of-truth: who finished first wins ties
        finishedAt,
        wasStopper: isStopper,
        bluffedCategories: serverBluffedCategories,
        bluffedWords: serverBluffedWords,
      };
    }
    return p;
  });

  // 🧹 Stuck-player sweep + round advance — shared with the background
  // sweepStuckRooms() failsafe so a round can never deadlock waiting on a
  // submission that never physically arrives.
  const { sweptPlayers, newStatus, newLetter, newRound, newStopperJson } =
    finalizeRoundState(room, updatedPlayers);

  // Optimistic concurrency with bounded retry.
  // Two players can submit at virtually the same time. The old code returned
  // the winner's state when the CAS was lost, silently dropping the loser's
  // answers. That made the client show a successful response while the rival's
  // answers were never persisted. On a CAS miss, re-read the authoritative room,
  // merge THIS player's already-validated submission into that latest state,
  // re-run the round finalizer, and retry. Never overwrite another player's
  // newer submission.
  let authoritativeRoom = room;
  let authoritativePlayers = sweptPlayers;
  let authoritativeStatus = newStatus;
  let authoritativeRound = newRound;
  let authoritativeLetter = newLetter;
  let authoritativeStopperJson = newStopperJson;
  let writeSucceeded = false;

  for (let attempt = 0; attempt < 3; attempt++) {
    const updateResult = await db.update(roomsTable)
      .set({
        playersJson: JSON.stringify(authoritativePlayers),
        currentRound: authoritativeRound,
        currentLetter: authoritativeLetter,
        status: authoritativeStatus,
        stopperJson: authoritativeStopperJson,
        updatedAt: new Date(),
          roomVersion: sql`${roomsTable.roomVersion} + 1`,
      })
      .where(and(
        eq(roomsTable.roomCode, roomCode.toUpperCase()),
        eq(roomsTable.id, authoritativeRoom.id),
        eq(roomsTable.roomVersion, authoritativeRoom.roomVersion),
      ))
      .returning();

    if (updateResult.length > 0) {
      // We won the write — run one-shot side effects (leaderboard + map cleanup).
      applyRoundAdvanceSideEffects(authoritativeRoom, authoritativePlayers, authoritativeStatus);
      res.json(broadcastAndFormat(updateResult[0]));
      writeSucceeded = true;
      break;
    }

    // Another submission won the race. Re-read the latest authoritative state.
    const [refreshed] = await db.select().from(roomsTable)
      .where(eq(roomsTable.roomCode, roomCode.toUpperCase()))
      .limit(1);

    if (!refreshed) {
      res.status(404).json({ error: "Room not found" });
      writeSucceeded = true;
      break;
    }

    // The retry must still target the exact immutable room instance. A room
    // code can be recycled after deletion; matching the code/round alone could
    // otherwise inject a stale submission into the new room.
    if (refreshed.id !== room.id) {
      res.status(409).json({ error: "Room changed; result submission is no longer applicable" });
      writeSucceeded = true;
      break;
    }

    const refreshedPlayers = parsePlayers(refreshed.playersJson);
    const refreshedMe = refreshedPlayers.find((p: any) => p.playerId === playerId);

    // If the round already advanced, this submission belongs to the previous
    // round and must not be injected into the new round's state.
    if ((refreshed.currentRound ?? 1) !== (room.currentRound ?? 1)) {
      res.json(formatRoom(refreshed));
      writeSucceeded = true;
      break;
    }

    // Idempotency: the concurrent writer may already have persisted our
    // submission (for example through a retry from the client).
    if (refreshedMe?.isReady === true) {
      res.json(formatRoom(refreshed));
      writeSucceeded = true;
      break;
    }

    // Merge only our player into the latest state, preserving every other
    // player's answers/score that won the race.
    authoritativePlayers = refreshedPlayers.map((p: any) => {
      if (p.playerId !== playerId) return p;
      return {
        ...p,
        score: (p.score || 0) + cappedRoundScore,
        roundScore: cappedRoundScore,
        isReady: true,
        answers: safeAnswers,
        // Preserve the server-validated word count when this submission is
        // merged after losing the optimistic-concurrency race.
        validAnswerCount,
        finishedAt,
        wasStopper: isStopper,
        bluffedCategories: serverBluffedCategories,
        bluffedWords: serverBluffedWords,
      };
    });

    const retryFinalized = finalizeRoundState(refreshed, authoritativePlayers);
    authoritativeRoom = refreshed;
    authoritativePlayers = retryFinalized.sweptPlayers;
    authoritativeStatus = retryFinalized.newStatus;
    authoritativeRound = retryFinalized.newRound;
    authoritativeLetter = retryFinalized.newLetter;
    authoritativeStopperJson = retryFinalized.newStopperJson;
  }

  if (!writeSucceeded) {
    // Extremely unlikely after three bounded CAS retries. The room may also
    // have been deleted between the final CAS miss and this read, so never
    // pass an undefined snapshot to formatRoom().
    const [refreshed] = await db.select().from(roomsTable)
      .where(and(
        eq(roomsTable.roomCode, roomCode.toUpperCase()),
        eq(roomsTable.id, room.id),
      ))
      .limit(1);
    if (!refreshed) {
      res.status(404).json({ error: "Room no longer exists" });
      return;
    }
    res.json(formatRoom(refreshed));
  }
});

// POST /rooms/:roomCode/bluff-vote — opponent casts "lie" or "real" for a bluffed category
router.post("/:roomCode/bluff-vote", writeLimiter, async (req, res) => {
  const roomCode = paramStr(req.params.roomCode);
  const { voterId, accusedPlayerId, category, vote } = req.body as {
    voterId: string;
    accusedPlayerId: string;
    category: string;
    vote: "lie" | "real";
  };

  if (!voterId || !accusedPlayerId || !category || !["lie","real"].includes(vote)) {
    res.status(400).json({ error: "Invalid vote data" });
    return;
  }
  // 🔒 A logged-in account can only vote AS ITSELF (guests pass through).
  if (!await verifyClaimedIdentity(req, voterId)) {
    res.status(403).json({ error: "Identity verification failed" }); return;
  }

  const rooms = await db.select().from(roomsTable).where(eq(roomsTable.roomCode, roomCode.toUpperCase())).limit(1);
  if (rooms.length === 0) { res.status(404).json({ error: "Room not found" }); return; }

  const room = rooms[0];
  if (room.status !== "bluffvoting") { res.json(formatRoom(room)); return; }

  // 🔒 Only an actual room member may vote, and bluffers cannot vote.
  // The target and category must also match a real bluff registered in this room.
  const players = parsePlayers(room.playersJson);
  const voter = players.find((p: any) => p.playerId === voterId);
  if (!voter) {
    res.status(403).json({ error: "Only players in the room can vote" });
    return;
  }
  if (voter.bluffedCategories?.length) {
    res.status(403).json({ error: "Bluffers cannot vote" });
    return;
  }
  const accused = players.find((p: any) => p.playerId === accusedPlayerId);
  if (!accused || !Array.isArray(accused.bluffedCategories) || !accused.bluffedCategories.includes(category)) {
    res.status(400).json({ error: "Invalid bluff target" });
    return;
  }

  const meta = parseBluffMeta(room.stopperJson) ?? {};
  const bluffVotes = meta.bluffVotes ?? {};
  const bluffDeadline = meta.bluffDeadline ?? new Date().toISOString();

  // A vote that arrives after the deadline must not affect resolution.
  // Keep the persisted vote map untouched in that case; the existing votes are
  // the authoritative set for the expired voting window.
  const deadlinePassed = Date.now() > new Date(bluffDeadline).getTime();

  // A voter gets exactly one immutable vote per bluffed category.
  // Do not let repeated API calls flip the authoritative vote after the UI
  // has already recorded it. Repeating the exact same vote is idempotent;
  // attempting to change it is rejected.
  const existingVote = bluffVotes[accusedPlayerId]?.[category]?.[voterId];
  if (!deadlinePassed && existingVote !== undefined) {
    if (existingVote !== vote) {
      res.status(409).json({ error: "Vote already cast for this category" });
      return;
    }
  }

  // Store this player's vote only while the voting window is still open.
  if (!deadlinePassed && existingVote === undefined) {
    bluffVotes[accusedPlayerId][category][voterId] = vote;
  }

  const nonBlufferIds = players
    .filter((p: any) => !p.isBot && !p.bluffedCategories?.length)
    .map((p: any) => p.playerId);

  // Check if all non-bluffers have voted on all categories
  let allVoted = true;
  for (const [pid, cats] of Object.entries(bluffVotes)) {
    for (const [, votes] of Object.entries(cats as Record<string, any>)) {
      for (const nbId of nonBlufferIds) {
        if (!(votes as any)[nbId]) { allVoted = false; break; }
      }
      if (!allVoted) break;
    }
    if (!allVoted) break;
  }

  if (allVoted || deadlinePassed) {
    // Resolve bluffs
    const resolved = resolveBluffs(players, bluffVotes);
    const newRound = room.currentRound + 1;
    const isGameOver = newRound > room.maxRounds;
    const newStatus = isGameOver ? "finished" : "waiting";
    // 🔒 CAS on status="bluffvoting": only the request that actually flips the
    // room OUT of bluffvoting wins. Prevents this handler AND /resolve-bluffs
    // (or two concurrent voters) from BOTH submitting final scores — the old
    // code submitted to the leaderboard before the write, so a race double-paid.
    const [updated] = await db.update(roomsTable)
      .set({
        playersJson: JSON.stringify(resolved),
        currentRound: isGameOver ? room.maxRounds : newRound,
        currentLetter: isGameOver ? room.currentLetter : randomLetter(),
        status: newStatus,
        stopperJson: JSON.stringify({
          // Preserve the authoritative room deck through the bluff transition.
          // These fields are persisted so a server restart cannot silently turn
          // a custom/Halloween pack into the standard pack on the next round.
          categoryPack: meta.categoryPack,
          customCategories: meta.customCategories,
          customPackLabel: meta.customPackLabel,
          halloweenPreview: meta.halloweenPreview === true,
          stopper: meta.stopper,
          bluffResults: bluffVotes,
        }),
        updatedAt: new Date(),
          roomVersion: sql`${roomsTable.roomVersion} + 1`,
      })
      .where(and(
        eq(roomsTable.roomCode, roomCode.toUpperCase()),
        eq(roomsTable.id, room.id),
        eq(roomsTable.status, "bluffvoting"),
        eq(roomsTable.roomVersion, room.roomVersion),
      ))
      .returning();
    if (!updated) {
      // Someone else already resolved this round — return current state, no submit.
      const [cur] = await db.select().from(roomsTable).where(eq(roomsTable.roomCode, roomCode.toUpperCase())).limit(1);
      res.json(formatRoom(cur));
      return;
    }
    // Reuse the authoritative one-shot transition side effects for bluff
    // resolutions too: this clears per-round spy/live state and, on game over,
    // performs the idempotent final leaderboard settlement.
    applyRoundAdvanceSideEffects(room, resolved, newStatus);
    // 🚀 Broadcast resolution to all players (was waiting for polling — main lag in bluff phase)
    res.json(broadcastAndFormat(updated));
    return;
  }

  // Save partial votes with optimistic concurrency. Multiple opponents can
  // vote at nearly the same time; without a CAS, their read-modify-write
  // operations could overwrite each other's votes and leave the bluff phase
  // waiting until the deadline.
  const currentRoomVersion = room.roomVersion;
  const newMeta = { ...meta, bluffVotes };
  const [updated] = await db.update(roomsTable)
    .set({ stopperJson: JSON.stringify(newMeta), updatedAt: new Date(), roomVersion: sql`${roomsTable.roomVersion} + 1` })
    .where(and(
      eq(roomsTable.roomCode, roomCode.toUpperCase()),
      eq(roomsTable.id, room.id),
      eq(roomsTable.status, "bluffvoting"),
      eq(roomsTable.roomVersion, currentRoomVersion),
    ))
    .returning();

  if (!updated) {
    // Another vote won the race. Retry against the latest authoritative state
    // instead of returning 200 while silently dropping THIS player's vote.
    const [current] = await db.select().from(roomsTable)
      .where(eq(roomsTable.roomCode, roomCode.toUpperCase()))
      .limit(1);
    if (!current) {
      res.status(404).json({ error: "Room not found" });
      return;
    }
    if (current.status !== "bluffvoting") {
      res.json(formatRoom(current));
      return;
    }

    const currentPlayers = parsePlayers(current.playersJson);
    const currentVoter = currentPlayers.find((p: any) => p.playerId === voterId);
    const currentAccused = currentPlayers.find((p: any) => p.playerId === accusedPlayerId);
    if (!currentVoter || currentVoter.bluffedCategories?.length ||
        !currentAccused?.bluffedCategories?.includes(category)) {
      res.status(409).json({ error: "Vote no longer applicable" });
      return;
    }

    const latestMeta = parseBluffMeta(current.stopperJson) ?? {};
    const latestVotes = latestMeta.bluffVotes ?? {};
    const latestDeadline = latestMeta.bluffDeadline
      ? new Date(latestMeta.bluffDeadline).getTime()
      : 0;
    // Re-check the authoritative deadline after losing the CAS race. The
    // original request may have been valid when sent, but another vote can
    // delay this retry until the voting window has already expired.
    if (!latestDeadline || Date.now() > latestDeadline) {
      res.json(formatRoom(current));
      return;
    }
    const latestExistingVote = latestVotes[accusedPlayerId]?.[category]?.[voterId];
    if (latestExistingVote !== undefined) {
      if (latestExistingVote === vote) {
        res.json(formatRoom(current));
        return;
      }
      res.status(409).json({ error: "Vote already cast for this category" });
      return;
    }
    if (latestVotes[accusedPlayerId]?.[category]) {
      latestVotes[accusedPlayerId][category][voterId] = vote;
    }

    // Recompute completion after merging the retried vote. This retry can be
    // the final vote that completes every required category, so it must use
    // the same resolution path as the non-conflicted request.
    let retriedAllVoted = true;
    for (const [, cats] of Object.entries(latestVotes)) {
      for (const [, votes] of Object.entries(cats as Record<string, any>)) {
        for (const nbId of nonBlufferIds) {
          if (!(votes as any)[nbId]) { retriedAllVoted = false; break; }
        }
        if (!retriedAllVoted) break;
      }
      if (!retriedAllVoted) break;
    }

    if (retriedAllVoted) {
      const retriedResolved = resolveBluffs(currentPlayers, latestVotes);
      const retriedNewRound = current.currentRound + 1;
      const retriedGameOver = retriedNewRound > current.maxRounds;
      const retriedStatus = retriedGameOver ? "finished" : "waiting";
      const [resolvedRoom] = await db.update(roomsTable)
        .set({
          playersJson: JSON.stringify(retriedResolved),
          currentRound: retriedGameOver ? current.maxRounds : retriedNewRound,
          currentLetter: retriedGameOver ? current.currentLetter : randomLetter(),
          status: retriedStatus,
          stopperJson: JSON.stringify({
            categoryPack: latestMeta.categoryPack,
            customCategories: latestMeta.customCategories,
            customPackLabel: latestMeta.customPackLabel,
            halloweenPreview: latestMeta.halloweenPreview === true,
            stopper: latestMeta.stopper,
            bluffResults: latestVotes,
          }),
          updatedAt: new Date(),
          roomVersion: sql`${roomsTable.roomVersion} + 1`,
        })
        .where(and(
          eq(roomsTable.roomCode, roomCode.toUpperCase()),
          eq(roomsTable.id, current.id),
          eq(roomsTable.status, "bluffvoting"),
          eq(roomsTable.roomVersion, current.roomVersion),
        ))
        .returning();
      if (resolvedRoom) {
        applyRoundAdvanceSideEffects(current, retriedResolved, retriedStatus);
        res.json(broadcastAndFormat(resolvedRoom));
        return;
      }
      const [latest] = await db.select().from(roomsTable)
        .where(eq(roomsTable.roomCode, roomCode.toUpperCase()))
        .limit(1);
      if (!latest) {
        res.status(404).json({ error: "Room no longer exists" });
        return;
      }
      res.json(formatRoom(latest));
      return;
    }

    const [retried] = await db.update(roomsTable)
      .set({
        stopperJson: JSON.stringify({ ...latestMeta, bluffVotes: latestVotes }),
        updatedAt: new Date(),
          roomVersion: sql`${roomsTable.roomVersion} + 1`,
      })
      .where(and(
        eq(roomsTable.roomCode, roomCode.toUpperCase()),
        eq(roomsTable.id, current.id),
        eq(roomsTable.status, "bluffvoting"),
        eq(roomsTable.roomVersion, current.roomVersion),
      ))
      .returning();

    if (!retried) {
      const [latest] = await db.select().from(roomsTable)
        .where(eq(roomsTable.roomCode, roomCode.toUpperCase()))
        .limit(1);
      if (!latest) {
        res.status(404).json({ error: "Room no longer exists" });
        return;
      }
      res.status(409).json({ error: "Concurrent vote; please retry", room: formatRoom(latest) });
      return;
    }

    res.json(broadcastAndFormat(retried));
    return;
  }

  // 🚀 Broadcast partial vote progress so everyone sees votes coming in live
  res.json(broadcastAndFormat(updated));
});

// POST /rooms/:roomCode/resolve-bluffs — force-resolve after deadline (called by any client polling)
router.post("/:roomCode/resolve-bluffs", async (req, res) => {
  const roomCode = paramStr(req.params.roomCode);

  const rooms = await db.select().from(roomsTable).where(eq(roomsTable.roomCode, roomCode.toUpperCase())).limit(1);
  if (rooms.length === 0) { res.status(404).json({ error: "Room not found" }); return; }

  const room = rooms[0];
  if (room.status !== "bluffvoting") { res.json(formatRoomForRequester(req, room)); return; }

  const meta = parseBluffMeta(room.stopperJson) ?? {};
  const bluffDeadline = meta.bluffDeadline;
  if (bluffDeadline && Date.now() < new Date(bluffDeadline).getTime()) {
    // Deadline hasn't passed yet
    res.json(formatRoomForRequester(req, room));
    return;
  }

  const players = parsePlayers(room.playersJson);
  const bluffVotes = meta.bluffVotes ?? {};
  const resolved = resolveBluffs(players, bluffVotes);

  const newRound = room.currentRound + 1;
  const isGameOver = newRound > room.maxRounds;
  const newStatus = isGameOver ? "finished" : "waiting";

  // 🔒 Same CAS guard as the vote handler: only submit scores if THIS request
  // is the one that transitions the room out of "bluffvoting".
  const [updated] = await db.update(roomsTable)
    .set({
      playersJson: JSON.stringify(resolved),
      currentRound: isGameOver ? room.maxRounds : newRound,
      currentLetter: isGameOver ? room.currentLetter : randomLetter(),
      status: newStatus,
      stopperJson: JSON.stringify({
            // Preserve the authoritative room deck when the background
            // failsafe resolves an abandoned Bluff vote.
            categoryPack: meta.categoryPack,
            customCategories: meta.customCategories,
            customPackLabel: meta.customPackLabel,
            halloweenPreview: meta.halloweenPreview === true,
            stopper: meta.stopper,
            bluffResults: bluffVotes,
          }),
      updatedAt: new Date(),
          roomVersion: sql`${roomsTable.roomVersion} + 1`,
    })
    .where(and(
      eq(roomsTable.roomCode, roomCode.toUpperCase()),
      eq(roomsTable.id, room.id),
      eq(roomsTable.status, "bluffvoting"),
      eq(roomsTable.roomVersion, room.roomVersion),
    ))
    .returning();
  if (!updated) {
    const [cur] = await db.select().from(roomsTable)
      .where(and(
        eq(roomsTable.roomCode, roomCode.toUpperCase()),
        eq(roomsTable.id, room.id),
      ))
      .limit(1);
    if (!cur) {
      res.status(404).json({ error: "Room no longer exists" });
      return;
    }
    res.json(formatRoomForRequester(req, cur));
    return;
  }
  // Use the same one-shot transition side effects as the other bluff
  // resolution paths so spy/live state is cleared consistently.
  applyRoundAdvanceSideEffects(room, resolved, newStatus);

  broadcastAndFormat(updated);
  res.json(formatRoomForRequester(req, updated));
});

export default router;

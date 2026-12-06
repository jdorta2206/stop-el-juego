// Cliente offline: replica la lógica de validación / generación de respuesta
// IA del servidor (artifacts/api-server/src/routes/game.ts) usando el bundle
// que se descarga y cachea desde GET /api/game/offline-bundle.
//
// Si el jugador entra al avión sin internet pero ya jugó antes, las partidas
// solo siguen funcionando con esta copia local del diccionario.
import { getApiUrl } from "./utils";

export type OfflineBundle = {
  version: string;
  dictionary: Record<string, Record<string, string[]>>;
  openCategories: string[];
  neverValidWords: string[];
  categoryAliases?: Record<string, string>;
};

export type OfflineValidateRequest = {
  letter: string;
  language: string;
  playerResponses: { category: string; word: string }[];
};

export type OfflineValidateResponse = {
  results: Record<string, {
    player: { response: string; isValid: boolean; score: number };
    ai:     { response: string; isValid: boolean; score: number };
  }>;
  playerTotalScore: number;
  aiTotalScore: number;
};

const STORAGE_KEY = "stop-offline-bundle-v1";

let memoryBundle: OfflineBundle | null = null;

function readFromStorage(): OfflineBundle | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as OfflineBundle;
    if (!parsed?.dictionary) return null;
    return parsed;
  } catch {
    return null;
  }
}

function writeToStorage(bundle: OfflineBundle) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(bundle));
  } catch {
    // Quota exceeded or storage disabled — ignore, the SW cache still has it.
  }
}

/** Returns the cached bundle synchronously (memory or localStorage). */
export function getCachedOfflineBundle(): OfflineBundle | null {
  if (memoryBundle) return memoryBundle;
  memoryBundle = readFromStorage();
  return memoryBundle;
}

/**
 * Fetches the offline bundle from the server and persists it. If the network
 * call fails, returns the previously cached copy (or null).
 * Safe to call on every app load — runs in the background.
 */
export async function ensureOfflineBundle(): Promise<OfflineBundle | null> {
  try {
    const res = await fetch(`${getApiUrl()}/api/game/offline-bundle`, {
      // Hint the SW to revalidate when possible.
      cache: "no-cache",
    });
    if (!res.ok) throw new Error("bundle fetch failed");
    const data = (await res.json()) as OfflineBundle;
    if (data?.dictionary) {
      memoryBundle = data;
      writeToStorage(data);
      return data;
    }
  } catch {
    // fall through to cached copy
  }
  return getCachedOfflineBundle();
}

// ───────── Helpers (mirror of server logic) ─────────

function normalizeWord(word: string): string {
  return word.toLowerCase().trim()
    .replace(/ñ/g, "~")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z~\s]/g, "")
    .replace(/\s+/g, " ")
    .replace(/~/g, "ñ")
    .trim();
}

function isSafeInput(word: string): boolean {
  if (!word || word.trim().length === 0) return false;
  if (word.length > 60) return false;
  if (!/[a-záéíóúàèìòùäëïöüñ]/i.test(word)) return false;
  if (/(.)\1{3,}/.test(word.toLowerCase())) return false;
  return true;
}

function findCategoryWords(langDict: Record<string, string[]>, category: string): string[] {
  const norm = normalizeWord(category);
  for (const [key, words] of Object.entries(langDict)) {
    if (normalizeWord(key) === norm) return words;
  }
  let best: { key: string; words: string[] } | null = null;
  for (const [key, words] of Object.entries(langDict)) {
    const normKey = normalizeWord(key);
    if (norm.startsWith(normKey) || normKey.startsWith(norm)) {
      if (!best || normKey.length > normalizeWord(best.key).length) {
        best = { key, words };
      }
    }
  }
  return best ? best.words : [];
}

function isWordValid(
  bundle: OfflineBundle,
  word: string,
  letter: string,
  category: string,
  language = "es",
): boolean {
  if (!isSafeInput(word)) return false;
  const normalizedWord = normalizeWord(word);
  const normalizedLetter = normalizeWord(letter);
  if (!normalizedWord.startsWith(normalizedLetter)) return false;
  if (normalizedWord.length < 2) return false;

  if (bundle.neverValidWords.includes(normalizedWord)) return false;

  const canonicalCategory = bundle.categoryAliases?.[normalizeWord(category)] ?? category;
  const normCategory = normalizeWord(canonicalCategory);
  if (bundle.openCategories.includes(normCategory)) return normalizedWord.length >= 3;

  const primaryDict = bundle.dictionary[language];
  const categoryWords = primaryDict ? findCategoryWords(primaryDict, canonicalCategory) : [];
  // Match the server: closed categories require a dictionary for the selected
  // language. Never accept an arbitrary word when that category is missing.
  if (categoryWords.length === 0) return false;

  return categoryWords.some(w => {
    const nw = normalizeWord(w);
    return nw === normalizedWord ||
      normalizedWord.startsWith(nw);
  });
}

export function getAiWordOffline(
  letter: string,
  category: string,
  language = "es",
): string {
  const bundle = getCachedOfflineBundle();
  if (!bundle) return "";
  const langDict = bundle.dictionary[language] || {};
  const canonicalCategory = bundle.categoryAliases?.[normalizeWord(category)] ?? category;
  const categoryWords = findCategoryWords(langDict, canonicalCategory);
  const normalizedLetter = normalizeWord(letter);
  const matches = categoryWords.filter(w => normalizeWord(w).startsWith(normalizedLetter));
  if (matches.length === 0) return "";
  return matches[Math.floor(Math.random() * Math.min(matches.length, 5))];
}

/**
 * Local equivalent of POST /api/game/validate.
 * Returns null if no offline bundle is available (player has never been online).
 */
export function validateRoundOffline(req: OfflineValidateRequest): OfflineValidateResponse | null {
  const bundle = getCachedOfflineBundle();
  if (!bundle) return null;

  const { letter, language, playerResponses } = req;
  const results: OfflineValidateResponse["results"] = {};
  let playerTotalScore = 0;
  let aiTotalScore = 0;

  for (const pr of playerResponses) {
    const playerWord = pr.word?.trim() || "";
    const aiWord = getAiWordOffline(letter, pr.category, language);
    const normPlayerWord = normalizeWord(playerWord);

    const isPlayerWordValid = isWordValid(bundle, playerWord, letter, pr.category, language);
    const isAiWordValid = aiWord.length > 0 && isWordValid(bundle, aiWord, letter, pr.category, language);

    let playerScore = 0;
    let aiScore = 0;

    if (isPlayerWordValid && isAiWordValid) {
      const normAi = normalizeWord(aiWord);
      if (normPlayerWord === normAi) {
        playerScore = 5;
        aiScore = 5;
      } else {
        playerScore = 10;
        aiScore = 10;
      }
    } else if (isPlayerWordValid) {
      playerScore = 10;
    } else if (isAiWordValid) {
      aiScore = 10;
    }

    const formattedAiWord = aiWord ? aiWord.charAt(0).toUpperCase() + aiWord.slice(1) : "";
    results[pr.category] = {
      player: { response: playerWord, isValid: isPlayerWordValid, score: playerScore },
      ai:     { response: formattedAiWord, isValid: isAiWordValid, score: aiScore },
    };

    playerTotalScore += playerScore;
    aiTotalScore += aiScore;
  }

  return { results, playerTotalScore, aiTotalScore };
}

// ───────── Score submission outbox ─────────
//
// Cuando el jugador termina una partida sin conexión, el envío a
// /api/ranking/scores falla. Lo guardamos aquí para reintentarlo cuando
// vuelva la red (evento `online`) o en el próximo arranque.
//
// Anti-duplicados: cada entrada se "reclama" (se elimina del array) ANTES
// de enviar. Así, si una segunda llamada a flushScoreOutbox arranca en
// paralelo (otra pestaña, evento online + arranque, etc.), no encontrará
// la misma entrada para reenviarla. Si el envío falla, se vuelve a meter
// al principio de la cola.

const OUTBOX_KEY = "stop-score-outbox-v1";
const FAILED_SCORE_OUTBOX_KEY = "stop-score-outbox-failed-v1";
const FAILED_SCORE_OUTBOX_LIMIT = 50;

export type FailedScoreSubmission = {
  id: string;
  submissionId: string;
  score: number;
  letter: string;
  mode: string;
  createdAt: number;
  failedAt: number;
  status: number | null;
  reason: "MISSING_VOUCHER" | "INVALID_REQUEST" | "ALREADY_CLAIMED" | "INVALID_VOUCHER";
};

function readFailedScoreSubmissions(): FailedScoreSubmission[] {
  try {
    const raw = localStorage.getItem(FAILED_SCORE_OUTBOX_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is FailedScoreSubmission =>
          !!item && typeof item === "object" &&
          typeof (item as FailedScoreSubmission).id === "string" &&
          typeof (item as FailedScoreSubmission).failedAt === "number"
        )
      : [];
  } catch {
    return [];
  }
}

function archiveRejectedScore(
  entry: OutboxEntry,
  status: number | null,
  reason: FailedScoreSubmission["reason"],
): boolean {
  try {
    const existing = readFailedScoreSubmissions();
    const archived: FailedScoreSubmission = {
      id: entry.id,
      submissionId: entry.payload.submissionId ?? entry.id,
      score: entry.payload.score,
      letter: entry.payload.letter,
      mode: entry.payload.mode,
      createdAt: entry.createdAt,
      failedAt: Date.now(),
      status,
      reason,
    };
    const next = [archived, ...existing.filter((item) => item.id !== entry.id)]
      .slice(0, FAILED_SCORE_OUTBOX_LIMIT);
    localStorage.setItem(FAILED_SCORE_OUTBOX_KEY, JSON.stringify(next));
    return true;
  } catch {
    // Never delete a rejected score from the active outbox if its diagnostic
    // record cannot be persisted.
    return false;
  }
}

/** Minimal local diagnostics for rejected scores; voucher tokens are never exposed. */
export function getFailedScoreSubmissions(): FailedScoreSubmission[] {
  return readFailedScoreSubmissions();
}
const PENDING_GUEST_SCORE_KEY = "stop-pending-guest-score-v1";
const GUEST_SCORE_OAUTH_STARTED_KEY = "stop_guest_score_oauth_started";
const GUEST_SCORE_OAUTH_COMPLETED_KEY = "stop_guest_score_oauth_completed";
const GUEST_SCORE_OAUTH_ACCOUNT_ID_KEY = "stop_guest_score_oauth_account_id";
const SCORE_VOUCHER_TTL_MS = 30 * 60 * 1000;

type PendingGuestScore = {
  guestPlayerId: string;
  payload: OutboxScorePayload;
  createdAt: number;
  // First authenticated account to claim this verified guest score owns the
  // handoff. A competing OAuth tab cannot reassign it to another account.
  claimedAccountId?: string;
};

export type OutboxScorePayload = {
  submissionId?: string;
  playerId: string;
  playerName: string;
  avatarColor?: string;
  score: number;
  letter: string;
  mode: string;
  won: boolean;
  bonus?: boolean;
  // 🔒 Only voucher-backed results may enter the authoritative ranking.
  // Fully offline rounds have no server proof and therefore remain local-only.
  scoreTokens?: string[];
};

export type OutboxEntry = {
  id: string;
  payload: OutboxScorePayload;
  createdAt: number;
};

function readOutbox(): OutboxEntry[] {
  try {
    const raw = localStorage.getItem(OUTBOX_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((e) => e && typeof e === "object" && e.payload) : [];
  } catch {
    return [];
  }
}

function writeOutbox(entries: OutboxEntry[]): boolean {
  try {
    if (entries.length === 0) localStorage.removeItem(OUTBOX_KEY);
    else localStorage.setItem(OUTBOX_KEY, JSON.stringify(entries));
    return true;
  } catch {
    return false;
  }
}

export type OutboxLock = <T>(work: () => Promise<T>) => Promise<T>;

const withOutboxLock: OutboxLock = async <T>(work: () => Promise<T>): Promise<T> => {
  if (typeof navigator !== "undefined" && "locks" in navigator && navigator.locks?.request) {
    return navigator.locks.request("stop-score-outbox", { mode: "exclusive" }, work);
  }
  // Single-tab fallback for older browsers. Modern supported clients use the
  // cross-tab Web Locks API, which is the required path for shared storage.
  return work();
}

export async function enqueueScoreOutbox(payload: OutboxScorePayload): Promise<OutboxEntry> {
  const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  const entry: OutboxEntry = {
    id,
    payload: { ...payload, submissionId: payload.submissionId ?? id },
    createdAt: Date.now(),
  };
  return withOutboxLock(async () => {
    const cur = readOutbox();
    const duplicate = cur.find((item) =>
      item.payload?.playerId === entry.payload.playerId &&
      item.payload?.submissionId === entry.payload.submissionId
    );
    if (duplicate) return duplicate;
    if (!writeOutbox([...cur, entry])) throw new Error("SCORE_OUTBOX_STORAGE_UNAVAILABLE");
    return entry;
  });
}

function readPendingGuestScores(): PendingGuestScore[] {
  try {
    const raw = localStorage.getItem(PENDING_GUEST_SCORE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    // Read the previous single-object format so an update never discards a score
    // that was already waiting for OAuth when this version is installed.
    if (Array.isArray(parsed)) return parsed.filter((item): item is PendingGuestScore =>
      !!item && typeof item === "object" && !!(item as PendingGuestScore).payload
    );
    if (parsed && typeof parsed === "object" && (parsed as PendingGuestScore).payload) {
      return [parsed as PendingGuestScore];
    }
    return [];
  } catch {
    return [];
  }
}

function writePendingGuestScores(entries: PendingGuestScore[]): boolean {
  try {
    if (entries.length === 0) localStorage.removeItem(PENDING_GUEST_SCORE_KEY);
    else localStorage.setItem(PENDING_GUEST_SCORE_KEY, JSON.stringify(entries));
    return true;
  } catch {
    return false;
  }
}

const PENDING_GUEST_SCORE_LOCK = "stop-pending-guest-score";

async function withPendingGuestScoreLock<T>(work: () => Promise<T>): Promise<T> {
  // localStorage has no atomic compare-and-swap. If cross-tab locking is not
  // available, fail closed rather than overwrite another tab's guest scores.
  if (typeof navigator === "undefined" || !navigator.locks?.request) {
    throw new Error("PENDING_GUEST_SCORE_LOCK_UNAVAILABLE");
  }
  return navigator.locks.request(PENDING_GUEST_SCORE_LOCK, { mode: "exclusive" }, work);
}

function isRecoverableGuestScore(pending: PendingGuestScore, now: number): boolean {
  const payload = pending?.payload;
  const age = now - Number(pending?.createdAt);
  const vouchers = payload?.scoreTokens;
  const guestId = typeof pending?.guestPlayerId === "string" ? pending.guestPlayerId : "";
  const vouchersValid = Array.isArray(vouchers) && vouchers.length > 0 && vouchers.length <= 3 &&
    vouchers.every((token) => {
      if (typeof token !== "string" || token.length > 2048) return false;
      const parts = token.split(".");
      const expiresAt = Number(parts[2]);
      return parts.length >= 5 && Number.isFinite(expiresAt) && expiresAt > now;
    });
  return !!guestId && guestId.length <= 160 &&
    payload?.playerId === guestId &&
    Number.isFinite(age) && age >= 0 && age <= SCORE_VOUCHER_TTL_MS &&
    typeof payload.submissionId === "string" &&
    /^[A-Za-z0-9._:-]{8,160}$/.test(payload.submissionId) &&
    vouchersValid && Number.isFinite(payload.score) && payload.score > 0;
}

export async function saveGuestScoreForAuth(payload: OutboxScorePayload, guestPlayerId: string): Promise<boolean> {
  return withPendingGuestScoreLock(async () => {
  const now = Date.now();
  if (
    !payload || typeof guestPlayerId !== "string" || !guestPlayerId.trim() ||
    guestPlayerId.length > 160 || payload.playerId !== guestPlayerId ||
    typeof payload.submissionId !== "string" ||
    !/^[A-Za-z0-9._:-]{8,160}$/.test(payload.submissionId) ||
    !Array.isArray(payload.scoreTokens) || payload.scoreTokens.length === 0 ||
    payload.scoreTokens.length > 3 ||
    !payload.scoreTokens.every((token) => {
      if (typeof token !== "string" || token.length === 0 || token.length > 2048) return false;
      const parts = token.split(".");
      const expiresAt = Number(parts[2]);
      return parts.length >= 5 && Number.isFinite(expiresAt) && expiresAt > now;
    }) ||
    !Number.isFinite(payload.score) || payload.score <= 0
  ) return false;

  const pending: PendingGuestScore = {
    guestPlayerId,
    payload: { ...payload, scoreTokens: [...payload.scoreTokens] },
    createdAt: now,
  };
  try {
    const existing = readPendingGuestScores().filter((item) => isRecoverableGuestScore(item, now));
    const duplicate = existing.some((item) =>
      item.guestPlayerId === guestPlayerId &&
      item.payload.submissionId === payload.submissionId
    );
    if (duplicate) return true;
    // Never evict an older verified score silently when the bounded queue is full.
    if (existing.length >= 20) return false;
    return writePendingGuestScores([...existing, pending]);
  } catch {
    return false;
  }
  });
}

export async function adoptGuestScoreAfterAuth(player: {
  id: string;
  name: string;
  avatarColor?: string;
  loginMethod?: string | null;
}): Promise<boolean> {
  try {
    return await withPendingGuestScoreLock(async () => {
    const oauthGuestId = sessionStorage.getItem("stop_guest_score_oauth_guest_id");
    if (
      !player?.id || !player.name?.trim() || player.loginMethod === "guest" ||
      sessionStorage.getItem(GUEST_SCORE_OAUTH_COMPLETED_KEY) !== "1" ||
      sessionStorage.getItem(GUEST_SCORE_OAUTH_ACCOUNT_ID_KEY) !== player.id ||
      !oauthGuestId
    ) return false;

    const pending = readPendingGuestScores();
    if (pending.length === 0) {
      sessionStorage.removeItem(GUEST_SCORE_OAUTH_STARTED_KEY);
      sessionStorage.removeItem(GUEST_SCORE_OAUTH_COMPLETED_KEY);
      sessionStorage.removeItem("stop_guest_score_oauth_guest_id");
      sessionStorage.removeItem(GUEST_SCORE_OAUTH_ACCOUNT_ID_KEY);
      return false;
    }

    const now = Date.now();
    const remaining: PendingGuestScore[] = [];
    let adopted = false;
    for (let index = 0; index < pending.length; index++) {
      const item = pending[index];
      // A shared device may have scores from several guests. Only the guest
      // who initiated this OAuth attempt may transfer scores to this account.
      if (item?.guestPlayerId !== oauthGuestId) {
        remaining.push(item);
        continue;
      }
      if (!isRecoverableGuestScore(item, now)) continue;
      // Claim durably BEFORE awaiting the outbox write. A second tab completing
      // OAuth for another account will see the claim and must leave it alone.
      if (item.claimedAccountId && item.claimedAccountId !== player.id) {
        remaining.push(item);
        continue;
      }
      if (!item.claimedAccountId) {
        pending[index] = { ...item, claimedAccountId: player.id };
        if (!writePendingGuestScores(pending)) {
          remaining.push(item);
          continue;
        }
      }
      try {
        await enqueueScoreOutbox({
          ...item.payload,
          playerId: player.id,
          playerName: player.name.trim().slice(0, 14),
          avatarColor: player.avatarColor ?? item.payload.avatarColor,
        });
        adopted = true;
      } catch {
        // Keep the durable account claim so another OAuth tab cannot steal it.
        remaining.push(pending[index]);
      }
    }

    if (!writePendingGuestScores(remaining)) return adopted;

    // If any score for this OAuth guest could not be moved to the durable
    // outbox, preserve the completed handoff markers. The next startup or
    // online retry can then resume instead of stranding the remaining score.
    const hasRetryableScores = remaining.some((item) =>
      item?.guestPlayerId === oauthGuestId && isRecoverableGuestScore(item, Date.now())
    );
    if (!hasRetryableScores) {
      sessionStorage.removeItem(GUEST_SCORE_OAUTH_STARTED_KEY);
      sessionStorage.removeItem(GUEST_SCORE_OAUTH_COMPLETED_KEY);
      sessionStorage.removeItem("stop_guest_score_oauth_guest_id");
      sessionStorage.removeItem(GUEST_SCORE_OAUTH_ACCOUNT_ID_KEY);
    }
    return adopted;
    });
  } catch {
    // Storage restrictions must not break app startup or discard pending scores.
    return false;
  }
}

export function getScoreOutboxSize(): number {
  return readOutbox().length;
}

let flushing = false;

export async function flushScoreOutbox(
  submit: (payload: OutboxScorePayload) => Promise<unknown>,
  currentPlayerId?: string,
): Promise<{ flushed: number; remaining: number }> {
  if (flushing) return { flushed: 0, remaining: readOutbox().length };
  flushing = true;
  try {
    return await withOutboxLock(async () => {
      let flushed = 0;
      while (true) {
        const cur = readOutbox();
        if (cur.length === 0) break;
        const nextIndex = currentPlayerId
          ? cur.findIndex((entry) => entry.payload?.playerId === currentPlayerId)
          : 0;
        if (nextIndex < 0) break;
        const next = cur[nextIndex];
        // Entries created by the old offline flow may contain no server voucher.
        // They are no longer eligible for authoritative ranking; discard them
        // locally instead of retrying an unprovable score forever.
        if (!Array.isArray(next.payload?.scoreTokens) || next.payload.scoreTokens.length === 0) {
          if (!archiveRejectedScore(next, null, "MISSING_VOUCHER")) break;
          const after = readOutbox();
          if (!writeOutbox(after.filter((entry) => entry.id !== next.id))) break;
          continue;
        }
        try {
          // Keep the entry durable until the server acknowledges the POST.
          // Removing it before the await could permanently lose the score if
          // the tab/WebView crashes between localStorage.remove and the request.
          await submit({ ...next.payload, submissionId: next.payload.submissionId ?? next.id });
          const after = readOutbox();
          // Remove exactly the entry that was acknowledged. If another writer
          // changed the queue, preserve every other entry rather than replacing
          // the whole array with a stale snapshot.
          writeOutbox(after.filter((entry) => entry.id !== next.id));
          flushed++;
        } catch (error) {
          // A malformed, conflicting, or rejected voucher-backed submission
          // cannot become valid by retrying. Remove only explicit permanent
          // client errors; keep network, auth, and server failures for retry.
          const status = (error as { status?: number } | null)?.status;
          if (status === 400 || status === 409 || status === 422) {
            const reason: FailedScoreSubmission["reason"] =
              status === 400 ? "INVALID_REQUEST" :
              status === 409 ? "ALREADY_CLAIMED" : "INVALID_VOUCHER";
            if (!archiveRejectedScore(next, status, reason)) break;
            const after = readOutbox();
            if (!writeOutbox(after.filter((entry) => entry.id !== next.id))) break;
            continue;
          }
          // Keep transient failures durable for the next online retry.
          break;
        }
      }
      return { flushed, remaining: readOutbox().length };
    });
  } finally {
    flushing = false;
  }
}

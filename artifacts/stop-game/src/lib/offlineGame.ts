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
  // A failed submission stays durable but is temporarily skipped so it
  // cannot block later valid scores in the same player's queue.
  retryAfter?: number;
  // Retain scores whose proof expired or uses an unsupported legacy format.
  // They must not be submitted to the authoritative ranking, but must not be
  // silently deleted from the player's local recovery queue either.
  recoveryRequired?: "voucher_expired_or_legacy";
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
    // Storage disabled / quota — nothing we can do; we'll just lose retries.
    return false;
  }
}

function writeOutboxWithFence(db: IDBDatabase, owner: string, entries: OutboxEntry[]): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction("locks", "readwrite");
    const request = tx.objectStore("locks").get("outbox");
    let written = false;
    request.onsuccess = () => {
      const current = request.result as { owner?: string; expiresAt?: number } | undefined;
      // Check ownership and write synchronously inside the same serialized IDB
      // transaction as lease takeover, fencing out a suspended former owner.
      if (current?.owner === owner && (current.expiresAt ?? 0) > Date.now()) {
        written = writeOutbox(entries);
      }
    };
    tx.oncomplete = () => resolve(written);
    tx.onerror = tx.onabort = () => reject(tx.error ?? new Error("Score queue fence failed"));
  });
}

export type OutboxLock = <T>(work: (write: (entries: OutboxEntry[]) => Promise<boolean>) => Promise<T>) => Promise<T>;

async function withIndexedDbOutboxLock<T>(work: () => Promise<T>): Promise<T> {
  if (typeof indexedDB === "undefined") {
    throw new Error("Cross-tab score queue locking is unavailable");
  }
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("stop_score_outbox_lock_v1", 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains("locks")) request.result.createObjectStore("locks");
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("Could not open score queue lock"));
    request.onblocked = () => reject(new Error("Score queue lock database is blocked"));
  });
  const owner = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  const writeLock = (release = false): Promise<boolean> => new Promise((resolve, reject) => {
    const tx = db.transaction("locks", "readwrite");
    const store = tx.objectStore("locks");
    const request = store.get("outbox");
    let acquired = false;
    request.onsuccess = () => {
      const current = request.result as { owner?: string; expiresAt?: number } | undefined;
      if (release) {
        if (current?.owner === owner) store.delete("outbox");
      } else if (!current || (current.expiresAt ?? 0) <= Date.now() || current.owner === owner) {
        acquired = true;
        store.put({ owner, expiresAt: Date.now() + 300_000 }, "outbox");
      }
    };
    tx.oncomplete = () => resolve(acquired);
    tx.onerror = tx.onabort = () => reject(tx.error ?? new Error("Score queue lock transaction failed"));
  });
  const deadline = Date.now() + 15_000;
  try {
    while (!(await writeLock())) {
      if (Date.now() >= deadline) throw new Error("Timed out waiting for score queue lock");
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const renew = setInterval(() => { void writeLock().catch(() => {}); }, 30_000);
    try {
      return await work((entries) => writeOutboxWithFence(db, owner, entries));
    } finally {
      clearInterval(renew);
      await writeLock(true);
    }
  } finally {
    db.close();
  }
}

const withOutboxLock: OutboxLock = async <T>(work: (write: (entries: OutboxEntry[]) => Promise<boolean>) => Promise<T>): Promise<T> => {
  if (typeof navigator !== "undefined" && "locks" in navigator && navigator.locks?.request) {
    return navigator.locks.request("stop-score-outbox", { mode: "exclusive" }, () => work(async (entries) => writeOutbox(entries)));
  }
  // IndexedDB readwrite transactions provide an atomic cross-tab fallback
  // when Web Locks are unavailable; never perform an unlocked read-modify-write.
  return withIndexedDbOutboxLock(work);
}

export async function enqueueScoreOutbox(payload: OutboxScorePayload): Promise<OutboxEntry> {
  const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  const entry: OutboxEntry = {
    id,
    payload: { ...payload, submissionId: payload.submissionId ?? id },
    createdAt: Date.now(),
  };
  return withOutboxLock(async (write) => {
    const cur = readOutbox();
    cur.push(entry);
    if (!(await write(cur))) throw new Error("Could not persist score queue entry");
    return entry;
  });
}

export function getScoreOutboxSize(): number {
  return readOutbox().length;
}

export function getScoreOutboxPlayerIds(): string[] {
  return Array.from(new Set(
    readOutbox()
      .map((entry) => entry.payload?.playerId)
      .filter((playerId): playerId is string => typeof playerId === "string" && playerId.length > 0),
  ));
}

let flushQueue: Promise<void> = Promise.resolve();

export function flushScoreOutbox(
  submit: (payload: OutboxScorePayload) => Promise<unknown>,
  currentPlayerId?: string,
): Promise<{ flushed: number; remaining: number; recoveryRequired: number }> {
  // Serialize all same-tab requests instead of dropping a second player's
  // flush while the first player's network submission is still in flight.
  const run = () => withOutboxLock(async (write) => {
    let flushed = 0;
    while (true) {
      const cur = readOutbox();
      if (cur.length === 0) break;
      const now = Date.now();
      const nextIndex = cur.findIndex((entry) =>
        !entry.recoveryRequired &&
        (!currentPlayerId || entry.payload?.playerId === currentPlayerId) &&
        (!Number.isFinite(entry.retryAfter) || (entry.retryAfter ?? 0) <= now),
      );
      if (nextIndex < 0) break;
      const next = cur[nextIndex];
      // Only a complete set of current, identity-bound vouchers can authorize
      // an outbox score. Never submit a partial set: doing so could silently
      // lower the score. Preserve expired/legacy entries for explicit recovery.
      const scoreTokens = next.payload?.scoreTokens;
      const allTokensCurrent = Array.isArray(scoreTokens) &&
        scoreTokens.length > 0 &&
        scoreTokens.every((token) => {
          if (typeof token !== "string") return false;
          const parts = token.split(".");
          const expiresAt = Number(parts[2]);
          return parts.length === 9 && Number.isSafeInteger(expiresAt) && expiresAt > Date.now();
        });
      if (!allTokensCurrent) {
        const deferred = cur.map((entry) =>
          entry.id === next.id
            ? { ...entry, recoveryRequired: "voucher_expired_or_legacy" as const }
            : entry,
        );
        if (!(await write(deferred))) break;
        continue;
      }
      const validScoreTokens = scoreTokens as string[];
      try {
        // Keep the entry durable until the server acknowledges the POST.
        await submit({ ...next.payload, scoreTokens: validScoreTokens, submissionId: next.payload.submissionId ?? next.id });
        const after = readOutbox();
        if (!(await write(after.filter((entry) => entry.id !== next.id)))) break;
        flushed++;
      } catch {
        // Preserve the failed score, but defer its next attempt. This lets
        // later queued scores proceed instead of letting one rejected or
        // temporarily failing voucher block the entire player's outbox.
        const after = readOutbox();
        const retryAt = Date.now() + 60_000;
        const deferred = after.map((entry) =>
          entry.id === next.id ? { ...entry, retryAfter: retryAt } : entry,
        );
        if (!(await write(deferred))) break;
        continue;
      }
    }
    const remainingEntries = readOutbox();
    const recoveryRequired = remainingEntries.filter((entry) =>
      entry.recoveryRequired === "voucher_expired_or_legacy" &&
      (!currentPlayerId || entry.payload?.playerId === currentPlayerId),
    ).length;
    return { flushed, remaining: remainingEntries.length, recoveryRequired };
  });
  const result = flushQueue.then(run, run);
  flushQueue = result.then(() => undefined, () => undefined);
  return result;
}

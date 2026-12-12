import { useState, useEffect, useRef } from "react";
import { AVATAR_COLORS, getApiUrl } from "@/lib/utils";
import { trackClientError } from "@/lib/analyticsClient";

const SESSION_TOKEN_KEY = "stop_session_token";
const TAB_PLAYER_ID_KEY = "stop_tab_player_id";
const GUEST_SESSION_KEY = "stop_guest_session_key_v1";
const CANONICAL_API_ORIGIN = "https://www.stopjuegodepalabras.com";
const STORAGE_KEY = "stop_player_v2";
const OAUTH_ID_PREFIXES = ["google_", "fb_", "ig_", "instagram_", "apple_", "tt_", "tiktok_"];
const PLAYER_EVENT = "stop:player-changed";

function hasPendingOAuthError(): boolean {
  try { return new URLSearchParams(window.location.search).has("auth_error"); }
  catch { return false; }
}

export interface PlayerProfile {
  id: string;
  name: string;
  avatarColor: string;
  loginMethod?: string | null;
  picture?: string | null;
  fbAccessToken?: string | null;
}

function isLoggedInId(id: string | null | undefined): boolean {
  return !!id && OAUTH_ID_PREFIXES.some((p) => id.startsWith(p));
}

function createGuestSessionKey(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

async function getOrCreateGuestSessionKeyFromIndexedDb(): Promise<string | null> {
  if (typeof indexedDB === "undefined") return null;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: string | null) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    let openRequest: IDBOpenDBRequest;
    try {
      openRequest = indexedDB.open("stop_guest_identity_v1", 1);
    } catch {
      finish(null);
      return;
    }
    openRequest.onupgradeneeded = () => {
      const db = openRequest.result;
      if (!db.objectStoreNames.contains("sessions")) db.createObjectStore("sessions");
    };
    openRequest.onerror = () => finish(null);
    openRequest.onsuccess = () => {
      const db = openRequest.result;
      let key: string | null = null;
      let tx: IDBTransaction;
      try {
        tx = db.transaction("sessions", "readwrite");
        const store = tx.objectStore("sessions");
        const getRequest = store.get(GUEST_SESSION_KEY);
        getRequest.onsuccess = () => {
          const stored = getRequest.result;
          if (typeof stored === "string" && /^[A-Za-z0-9_-]{43}$/.test(stored)) {
            key = stored;
            return;
          }
          // Import a pre-existing localStorage key before generating a new one.
          // IndexedDB readwrite transactions serialize across tabs, so only one
          // tab can win first-time creation.
          let existing: string | null = null;
          try { existing = localStorage.getItem(GUEST_SESSION_KEY); } catch {}
          key = existing && /^[A-Za-z0-9_-]{43}$/.test(existing) ? existing : createGuestSessionKey();
          store.put(key, GUEST_SESSION_KEY);
        };
        tx.oncomplete = () => {
          try { if (key) localStorage.setItem(GUEST_SESSION_KEY, key); } catch {}
          db.close();
          finish(key);
        };
        tx.onerror = tx.onabort = () => {
          db.close();
          finish(null);
        };
      } catch {
        db.close();
        finish(null);
      }
    };
  });
}

async function getOrCreateGuestSessionKey(): Promise<string | null> {
  const getOrCreate = (): string | null => {
    try {
      const existing = localStorage.getItem(GUEST_SESSION_KEY);
      if (existing && /^[A-Za-z0-9_-]{43}$/.test(existing)) return existing;
      const key = createGuestSessionKey();
      localStorage.setItem(GUEST_SESSION_KEY, key);
      return key;
    } catch {
      return null;
    }
  };
  // Web Locks coordinates browsers that support it. IndexedDB readwrite
  // transactions provide an atomic cross-tab fallback for older WebViews.
  try {
    const locks = typeof navigator !== "undefined"
      ? (navigator as Navigator & { locks?: { request<T>(name: string, callback: () => T | Promise<T>): Promise<T> } }).locks
      : undefined;
    if (locks) return await locks.request("stop-guest-session-key-v1", getOrCreate);
  } catch {
    return null;
  }
  const indexedDbKey = await getOrCreateGuestSessionKeyFromIndexedDb();
  // If neither cross-tab primitive is available, fail closed instead of
  // allowing two tabs to mint different device identities from localStorage.
  return indexedDbKey;
}

function readStoredPlayer(): PlayerProfile | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed && Object.prototype.hasOwnProperty.call(parsed, "fbAccessToken")) {
      try {
        const { fbAccessToken: _legacyFbToken, ...sanitized } = parsed;
        localStorage.setItem(STORAGE_KEY, JSON.stringify(sanitized));
        delete parsed.fbAccessToken;
      } catch {}
    }
    if (parsed && typeof parsed.id === "string" && typeof parsed.name === "string" && parsed.name.trim()) {
      let fbAccessToken: string | null = null;
      try { fbAccessToken = sessionStorage.getItem("fb_access_token"); } catch {}
      return { id: parsed.id, name: parsed.name.trim().slice(0, 14), avatarColor: parsed.avatarColor || AVATAR_COLORS[0], loginMethod: parsed.loginMethod ?? null, picture: parsed.picture ?? null, fbAccessToken };
    }
    return null;
  } catch { return null; }
}

function getUnexpiredGuestTokenId(token: string | null): string | null {
  if (!token) return null;
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[0].startsWith("guest_")) return null;
  const expiresAt = Number(parts[1]);
  return Number.isSafeInteger(expiresAt) && expiresAt > Date.now() ? parts[0] : null;
}

const guestSessionPromises = new Map<string, Promise<string | null>>();

export function ensureGuestSession(profile: Pick<PlayerProfile, "id" | "loginMethod">): Promise<string | null> {
  if (!profile.id) return Promise.resolve(null);
  if (isLoggedInId(profile.id)) return Promise.resolve(profile.id);
  // Reuse the server-issued, tab-scoped credential while it is unexpired.
  // Route changes and multiple consumers must not mint/renew it repeatedly.
  try {
    const storedToken = sessionStorage.getItem(SESSION_TOKEN_KEY);
    if (getUnexpiredGuestTokenId(storedToken) === profile.id) {
      // A cached credential is already ready; wake any durable guest-owned
      // score submissions just as the fresh-session path does below.
      try {
        window.dispatchEvent(new CustomEvent("stop:guest-session-ready", { detail: { playerId: profile.id } }));
      } catch {}
      return Promise.resolve(profile.id);
    }
  } catch {}
  const existingPromise = guestSessionPromises.get(profile.id);
  if (existingPromise) return existingPromise;

  const request = (async () => {
    try {
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      let previousToken: string | null = null;
      try {
        let tabToken = sessionStorage.getItem(SESSION_TOKEN_KEY);
        // Migrate a legacy guest token from shared localStorage only when the
        // currently stored profile still matches this guest. This preserves a
        // verifiable pre-upgrade identity and its server-side history.
        if (!tabToken && readStoredPlayer()?.id === profile.id) {
          const legacyToken = localStorage.getItem(SESSION_TOKEN_KEY);
          if (legacyToken?.split(".")[0]?.startsWith("guest_")) {
            tabToken = legacyToken;
            sessionStorage.setItem(SESSION_TOKEN_KEY, legacyToken);
          }
        }
        const tabTokenPlayerId = tabToken?.split(".")[0] ?? "";
        // Reuse a guest credential only for the exact profile being
        // established. A leftover token from a previous guest must not cause
        // this profile's device key/progress to be rebound to that old ID.
        if (tabToken && (isLoggedInId(tabTokenPlayerId) || tabTokenPlayerId !== profile.id)) {
          sessionStorage.removeItem(SESSION_TOKEN_KEY);
        } else {
          previousToken = tabToken;
        }
        if (previousToken) headers["x-stop-token"] = previousToken;
      } catch {}
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 8_000);
      let response: Response | null = null;
      let data: any;
      try {
        // The 8-second deadline must also cover waiting for the cross-tab
        // Web Lock. Aborting fetch alone cannot release a suspended tab's lock.
        const guestKey = await Promise.race([
          getOrCreateGuestSessionKey(),
          new Promise<null>((resolve) => {
            const onAbort = () => resolve(null);
            if (controller.signal.aborted) onAbort();
            else controller.signal.addEventListener("abort", onAbort, { once: true });
          }),
        ]);
        if (!guestKey) {
          trackClientError(new Error("Guest session setup timed out"), null, { flow: "guest_session", reason: "key_setup_timeout" });
          return getUnexpiredGuestTokenId(previousToken);
        }
        // Retry only transient transport/server throttling failures. A 4xx
        // response is a real rejection (for example an OAuth identity conflict)
        // and must fail closed rather than being retried as if it were offline.
        for (let attempt = 0; attempt < 3; attempt += 1) {
          try {
            response = await fetch(`${getApiUrl()}/api/auth/guest-session`, {
              method: "POST",
              credentials: "include",
              headers,
              body: JSON.stringify({ guestKey }),
              signal: controller.signal,
            });
            if (response.ok) break;
            if (response.status < 500 && response.status !== 429 && response.status !== 404) {
              trackClientError(new Error("Guest session rejected (HTTP " + response.status + ")"), null, { flow: "guest_session", reason: "http_" + response.status });
              return null;
            }
          } catch {
            if (controller.signal.aborted || attempt === 2) {
              trackClientError(new Error("Guest session request failed"), null, { flow: "guest_session", reason: controller.signal.aborted ? "timeout" : "network_error" });
              return getUnexpiredGuestTokenId(previousToken);
            }
          }
          if (attempt < 2) {
            const retryAfter = response?.status === 429 ? response.headers.get("Retry-After") : null;
            const retrySeconds = retryAfter ? Number(retryAfter) : NaN;
            const retryDateDelay = retryAfter && !Number.isFinite(retrySeconds)
              ? Math.max(0, Date.parse(retryAfter) - Date.now())
              : NaN;
            const retryDelay = Number.isFinite(retrySeconds) && retrySeconds >= 0
              ? retrySeconds * 1_000
              : Number.isFinite(retryDateDelay) ? retryDateDelay : 250 * (attempt + 1);
            // If Retry-After exceeds the remaining deadline, stop instead of
            // retrying early and violating the server's throttle instruction.
            if (retryDelay >= 7_500) return getUnexpiredGuestTokenId(previousToken);
            await new Promise<void>((resolve) => {
              const timer = setTimeout(resolve, retryDelay);
              controller.signal.addEventListener("abort", () => {
                clearTimeout(timer);
                resolve();
              }, { once: true });
            });
            if (controller.signal.aborted) return null;
          }
        }
        if (!response?.ok) {
          trackClientError(new Error("Guest session service unavailable"), null, { flow: "guest_session", reason: "server_error" });
          return response && response.status < 500 && response.status !== 429
            ? null
            : getUnexpiredGuestTokenId(previousToken);
        }
        data = await response.json();
      } finally {
        clearTimeout(timeout);
      }
      if (typeof data?.id !== "string" || !data.id || typeof data?.token !== "string" || !data.token) return null;

      // A late guest response must not replace credentials after this tab has
      // switched to another profile (for example, a completed OAuth login).
      const tabPlayerId = sessionStorage.getItem(TAB_PLAYER_ID_KEY);
      const current = readStoredPlayer();
      if (tabPlayerId !== profile.id && current?.id !== profile.id) return null;
      // OAuth handoff writes its token before publishing the OAuth profile.
      // Do not let a guest response arriving in that interval replace it.
      const currentToken = sessionStorage.getItem(SESSION_TOKEN_KEY);
      if (currentToken !== previousToken) return null;

      // Re-read the active profile immediately before committing credentials.
      // All same-tab JS runs synchronously here, so an OAuth handoff cannot
      // interleave between this check and the token write.
      const activeProfile = readStoredPlayer();
      if (activeProfile?.id !== profile.id && !activeProfile?.id?.startsWith("guest_")) return null;
      const activeToken = sessionStorage.getItem(SESSION_TOKEN_KEY);
      if (activeToken !== previousToken) return null;

      try {
        sessionStorage.setItem(SESSION_TOKEN_KEY, data.token);
      } catch (storageError) {
        // Do not fall back to shared localStorage: that could overwrite an
        // OAuth token belonging to another tab. Report the failure explicitly.
        trackClientError(storageError, null, { flow: "guest_session", reason: "session_storage_write_failed" });
        return null;
      }
      if (data.id !== profile.id) {
        migrateGuestLocalProgress(profile.id, data.id);
        if (activeProfile?.id === profile.id) writeStoredPlayer({ ...activeProfile, id: data.id });
        else sessionStorage.setItem(TAB_PLAYER_ID_KEY, data.id);
      }
      // Notify pages with pending guest-owned work (for example the ranking
      // outbox) that a fresh, tab-scoped credential is now ready.
      try {
        window.dispatchEvent(new CustomEvent("stop:guest-session-ready", { detail: { playerId: data.id } }));
      } catch {}
      return data.id;
    } catch {
      return null;
    }
  })();

  guestSessionPromises.set(profile.id, request);
  void request.finally(() => {
    if (guestSessionPromises.get(profile.id) === request) guestSessionPromises.delete(profile.id);
  });
  return request;
}

function migrateGuestLocalProgress(previousId: string, canonicalId: string) {
  if (!previousId || !canonicalId || previousId === canonicalId) return;
  const mergeJson = (baseKey: string, merge: (oldValue: any, newValue: any) => any) => {
    const oldKey = `${baseKey}:${previousId}`;
    const newKey = `${baseKey}:${canonicalId}`;
    try {
      const oldRaw = localStorage.getItem(oldKey);
      if (!oldRaw) return;
      const oldValue = JSON.parse(oldRaw);
      const newRaw = localStorage.getItem(newKey);
      const newValue = newRaw ? JSON.parse(newRaw) : null;
      localStorage.setItem(newKey, JSON.stringify(merge(oldValue, newValue)));
      localStorage.removeItem(oldKey);
    } catch {}
  };

  // Keep the most advanced locally-held guest progress when the server assigns
  // its stable guest identity. Existing canonical data is never overwritten
  // by a lower value.
  try {
    const oldXp = Number(localStorage.getItem(`stop_xp_v2:${previousId}`));
    const newXp = Number(localStorage.getItem(`stop_xp_v2:${canonicalId}`));
    if (Number.isFinite(oldXp) && oldXp >= 0) {
      localStorage.setItem(`stop_xp_v2:${canonicalId}`, String(Math.max(oldXp, Number.isFinite(newXp) && newXp >= 0 ? newXp : 0)));
      localStorage.removeItem(`stop_xp_v2:${previousId}`);
    }
  } catch {}

  mergeJson("stop_streak_v1", (oldValue, newValue) => {
    const oldData = oldValue && typeof oldValue === "object" ? oldValue : {};
    const newData = newValue && typeof newValue === "object" ? newValue : {};
    const dates = [oldData.lastPlayedDate, newData.lastPlayedDate].filter((v) => typeof v === "string").sort();
    const latestDate = dates.length ? dates[dates.length - 1] : null;
    return {
      current: oldData.lastPlayedDate === newData.lastPlayedDate
        ? Math.max(Number(oldData.current) || 0, Number(newData.current) || 0)
        : latestDate === oldData.lastPlayedDate ? Number(oldData.current) || 0 : Number(newData.current) || 0,
      longest: Math.max(Number(oldData.longest) || 0, Number(newData.longest) || 0),
      lastPlayedDate: latestDate,
    };
  });
  mergeJson("stop_best_score_v2", (oldValue, newValue) => {
    const merged = { ...(newValue && typeof newValue === "object" ? newValue : {}) };
    for (const [mode, score] of Object.entries(oldValue && typeof oldValue === "object" ? oldValue : {})) {
      if (typeof score === "number" && Number.isFinite(score) && score >= 0) {
        merged[mode] = Math.max(Number(merged[mode]) || 0, score);
      }
    }
    return merged;
  });
  mergeJson("stop_achievement_stats_v1", (oldValue, newValue) => {
    const oldStats = oldValue && typeof oldValue === "object" ? oldValue : {};
    const newStats = newValue && typeof newValue === "object" ? newValue : {};
    const merged: Record<string, unknown> = {};
    for (const key of new Set([...Object.keys(oldStats), ...Object.keys(newStats)])) {
      const a = oldStats[key], b = newStats[key];
      merged[key] = typeof a === "number" || typeof b === "number"
        ? Math.max(Number(a) || 0, Number(b) || 0)
        : typeof a === "boolean" || typeof b === "boolean" ? Boolean(a || b) : (b ?? a);
    }
    return merged;
  });
  mergeJson("stop_achievements_unlocked_v1", (oldValue, newValue) => [
    ...new Set([
      ...(Array.isArray(newValue) ? newValue : []),
      ...(Array.isArray(oldValue) ? oldValue : []),
    ].filter((value) => typeof value === "string")),
  ]);
  mergeJson("stop_collection_v1", (oldValue, newValue) => ({
    ...(oldValue && typeof oldValue === "object" ? oldValue : {}),
    ...(newValue && typeof newValue === "object" ? newValue : {}),
  }));

  // Daily completion is keyed by date, language and player ID. Move those
  // local guest markers too, or adopting the canonical ID would allow a
  // second daily attempt on the same device.
  try {
    const suffix = `_${previousId}`;
    const dailyKeys = Object.keys(localStorage).filter((key) =>
      key.startsWith("stop_daily_") && key.endsWith(suffix)
    );
    for (const oldKey of dailyKeys) {
      const newKey = oldKey.slice(0, -previousId.length) + canonicalId;
      const oldValue = localStorage.getItem(oldKey);
      if (oldValue === null) continue;
      const newValue = localStorage.getItem(newKey);
      const oldScore = Number(oldValue);
      const newScore = Number(newValue);
      const mergedValue = Number.isFinite(oldScore) && Number.isFinite(newScore)
        ? String(Math.max(oldScore, newScore))
        : (newValue ?? oldValue);
      localStorage.setItem(newKey, mergedValue);
      localStorage.removeItem(oldKey);
    }
  } catch {}

}

function writeStoredPlayer(profile: PlayerProfile | null) {
  try {
    if (profile) {
      const { fbAccessToken: _fbAccessToken, ...persisted } = profile;
      localStorage.setItem(STORAGE_KEY, JSON.stringify(persisted));
      // This marker is tab-scoped: another tab's OAuth handoff must not change
      // the identity used by an in-progress guest game here. In this same tab,
      // however, an OAuth handoff must retire the old guest credential.
      sessionStorage.setItem(TAB_PLAYER_ID_KEY, profile.id);
      if (isLoggedInId(profile.id)) {
        const tabToken = sessionStorage.getItem(SESSION_TOKEN_KEY);
        // OAuth handoff changes this tab identity. Retire any token bound to
        // the previous guest UUID (including canonical UUIDs without guest_).
        if (tabToken && tabToken.split(".")[0] !== profile.id) {
          sessionStorage.removeItem(SESSION_TOKEN_KEY);
        }
      }
    } else {
      localStorage.removeItem(STORAGE_KEY);
      sessionStorage.removeItem(TAB_PLAYER_ID_KEY);
    }
  } catch {}
  try { window.dispatchEvent(new CustomEvent(PLAYER_EVENT)); } catch {}
}

async function tryRestoreFrom(apiBase: string, shouldCommit: () => boolean = () => true, expectedPlayerId: string | null = null, signal?: AbortSignal): Promise<PlayerProfile | null> {
  try {
    const headers: Record<string, string> = {};
    let token: string | null = null;
    try {
      token = expectedPlayerId?.startsWith("guest_")
        ? sessionStorage.getItem(SESSION_TOKEN_KEY)
        : localStorage.getItem(SESSION_TOKEN_KEY) || sessionStorage.getItem(SESSION_TOKEN_KEY);
      if (token) headers["x-stop-token"] = token;
    } catch {}
    const canCommitCurrentSession = () => {
      if (!shouldCommit()) return false;
      try {
        const currentToken = localStorage.getItem(SESSION_TOKEN_KEY) || sessionStorage.getItem(SESSION_TOKEN_KEY);
        if (currentToken !== token) return false;
        const raw = localStorage.getItem(STORAGE_KEY);
        const current = raw ? JSON.parse(raw) : null;
        return (typeof current?.id === "string" ? current.id : null) === expectedPlayerId;
      } catch { return false; }
    };

    const res = await fetch(`${apiBase}/api/auth/me`, { credentials: "include", headers, cache: "no-store", signal });

    // A 401 can be caused by a transient cookie/proxy/navigation race during
    // OAuth return. Never destroy the only client-side session credential here;
    // explicit logout is the operation that clears it.
    if (res.status === 401) return null;
    if (!res.ok) return null;

    const data = await res.json();
    if (typeof data?.id !== "string" || !data.id.trim()) return null;
    if (expectedPlayerId && data.id !== expectedPlayerId) return null;
    if (!canCommitCurrentSession()) return null;

    // /auth/me can confirm a valid OAuth session before a player_scores row
    // exists. Persist the refreshed credential even when there is no complete
    // profile yet; otherwise the next guarded request would still use an
    // expired token and receive 403.
    if (typeof data.token === "string" && data.token.trim()) {
      try { localStorage.setItem(SESSION_TOKEN_KEY, data.token); } catch {}
    }

    if (typeof data.name !== "string" || !data.name.trim()) return null;

    return { id: data.id, name: data.name.trim().slice(0, 14), avatarColor: data.avatarColor || AVATAR_COLORS[0], loginMethod: data.loginMethod ?? null, picture: data.picture ?? null, fbAccessToken: null };
  } catch { return null; }
}

async function tryRestoreSession(shouldCommit: () => boolean = () => true, expectedPlayerId: string | null = null): Promise<PlayerProfile | null> {
  // Session restoration is optional startup work. Do not keep the whole game
  // (including its navigation) hidden while an auth/database request is stalled.
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 3_000);
  try {
    const localBase = getApiUrl();
    const restored = await tryRestoreFrom(localBase, shouldCommit, expectedPlayerId, controller.signal);
    if (restored) return restored;
    try {
      if (new URL(localBase, window.location.origin).origin !== CANONICAL_API_ORIGIN) {
        return await tryRestoreFrom(CANONICAL_API_ORIGIN, shouldCommit, expectedPlayerId, controller.signal);
      }
    } catch {}
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

export function usePlayer() {
  const [initialStored] = useState<PlayerProfile | null>(() => readStoredPlayer());
  const [player, setPlayer] = useState<PlayerProfile | null>(initialStored);
  const [isLoaded, setIsLoaded] = useState(false);
  const [needsAuth, setNeedsAuth] = useState(!initialStored || hasPendingOAuthError());
  const initialRestoreStatus: "pending" | "restored" = initialStored && isLoggedInId(initialStored.id) ? "pending" : "restored";
  const [authRestoreStatus, setAuthRestoreStatus] = useState<"pending" | "restored" | "unavailable">(initialRestoreStatus);
  const authRestoreStatusRef = useRef(authRestoreStatus);
  const currentPlayerIdRef = useRef<string | null>(initialStored?.id ?? null);
  useEffect(() => {
    let cancelled = false;
    let identityGeneration = 0;
    const updateAuthRestoreStatus = (status: "pending" | "restored" | "unavailable") => {
      authRestoreStatusRef.current = status;
      setAuthRestoreStatus(status);
    };

    const restoreStoredPlayer = async (stored: PlayerProfile | null, generation: number) => {
      const restored = await tryRestoreSession(
        () => !cancelled && generation === identityGeneration,
        stored?.id ?? null,
      );
      if (cancelled || generation !== identityGeneration) return;

      if (restored) {
        // Set the identity and status before dispatching PLAYER_EVENT so our
        // own persistence event cannot start a second restore operation.
        currentPlayerIdRef.current = restored.id;
        updateAuthRestoreStatus("restored");
        writeStoredPlayer(restored);
        setPlayer(restored);
        setNeedsAuth(false);
      } else {
        updateAuthRestoreStatus("unavailable");
        setPlayer(stored);
        setNeedsAuth(!stored);
      }
      setIsLoaded(true);
    };

    const refresh = () => {
      const stored = readStoredPlayer();
      const previousPlayerId = currentPlayerIdRef.current;
      const nextPlayerId = stored?.id ?? null;
      if (nextPlayerId !== previousPlayerId) identityGeneration += 1;
      const generation = identityGeneration;
      currentPlayerIdRef.current = nextPlayerId;
      setPlayer(stored);
      setNeedsAuth(!stored);

      if (stored && isLoggedInId(stored.id) &&
          (stored.id !== previousPlayerId || authRestoreStatusRef.current === "unavailable")) {
        updateAuthRestoreStatus("pending");
        void restoreStoredPlayer(stored, generation);
      } else if (!stored || !isLoggedInId(stored.id)) {
        updateAuthRestoreStatus("restored");
      }
    };

    try { localStorage.removeItem("stop_auth_dismissed_v1"); } catch {}
    const stored = readStoredPlayer();
    try {
      if (!sessionStorage.getItem(TAB_PLAYER_ID_KEY)) {
        const tabTokenPlayerId = sessionStorage.getItem(SESSION_TOKEN_KEY)?.split(".")[0];
        const initialTabPlayerId = tabTokenPlayerId?.startsWith("guest_") ? tabTokenPlayerId : stored?.id;
        if (initialTabPlayerId) sessionStorage.setItem(TAB_PLAYER_ID_KEY, initialTabPlayerId);
      }
    } catch {}

    if (stored) {
      currentPlayerIdRef.current = stored.id;
      setPlayer(stored);
      setNeedsAuth(hasPendingOAuthError());
      setIsLoaded(true);
      if (isLoggedInId(stored.id)) {
        updateAuthRestoreStatus("pending");
        void restoreStoredPlayer(stored, identityGeneration);
      } else {
        updateAuthRestoreStatus("restored");
        void ensureGuestSession(stored);
      }
    } else {
      currentPlayerIdRef.current = null;
      updateAuthRestoreStatus("pending");
      void restoreStoredPlayer(null, identityGeneration);
    }

    const handler = () => refresh();
    const handleOAuthError = () => setNeedsAuth(true);
    window.addEventListener(PLAYER_EVENT, handler);
    window.addEventListener("storage", handler);
    window.addEventListener("stop:oauth-error", handleOAuthError);
    return () => {
      cancelled = true;
      window.removeEventListener(PLAYER_EVENT, handler);
      window.removeEventListener("storage", handler);
      window.removeEventListener("stop:oauth-error", handleOAuthError);
    };
  }, []);

  const savePlayer = (profile: PlayerProfile) => {
    const clean: PlayerProfile = { id: String(profile.id || crypto.randomUUID()), name: String(profile.name || "").trim().slice(0, 14), avatarColor: profile.avatarColor || AVATAR_COLORS[0], loginMethod: profile.loginMethod ?? null, picture: profile.picture ?? null, fbAccessToken: profile.fbAccessToken ?? null };
    try {
      if (clean.fbAccessToken) sessionStorage.setItem("fb_access_token", clean.fbAccessToken);
      else sessionStorage.removeItem("fb_access_token");
    } catch {}
    if (!clean.name) return;
    writeStoredPlayer(clean); setPlayer(clean); setNeedsAuth(false);
    if (!isLoggedInId(clean.id)) void ensureGuestSession(clean);
  };

  const updateProfile = async (updates: Partial<PlayerProfile>): Promise<boolean> => {
    const current = player ?? readStoredPlayer();
    if (!current) return false;
    const nextName = String(updates.name ?? current.name).trim().slice(0, 14);
    if (!nextName) return false;

    // Authenticated names are canonical on the server because room joins use
    // player_scores.player_name. Persist there before changing the local UI.
    if (isLoggedInId(current.id) && nextName !== current.name) {
      try {
        const token = localStorage.getItem(SESSION_TOKEN_KEY) || sessionStorage.getItem(SESSION_TOKEN_KEY);
        const headers: Record<string, string> = { "Content-Type": "application/json" };
        if (token) headers["x-stop-token"] = token;
        const response = await fetch(`${getApiUrl()}/api/auth/profile`, {
          method: "POST",
          credentials: "include",
          headers,
          body: JSON.stringify({ name: nextName }),
        });
        if (!response.ok) return false;
        const result = await response.json();
        if (result?.ok !== true || result.name !== nextName) return false;
      } catch {
        return false;
      }
    }

    savePlayer({ ...current, ...updates, name: nextName });
    return true;
  };
  const saveFbToken = (token: string) => { const current = player ?? readStoredPlayer(); if (!current) return; try { sessionStorage.setItem("fb_access_token", token); } catch {} const updated = { ...current, fbAccessToken: token }; writeStoredPlayer(updated); setPlayer(updated); };

  const logout = () => {
    const origins = new Set<string>();
    try { origins.add(window.location.origin); } catch {}
    try { const b = getApiUrl(); if (b) origins.add(new URL(b, window.location.origin).origin); } catch {}
    origins.add(CANONICAL_API_ORIGIN);
    for (const origin of origins) {
      try { void fetch(`${origin}/api/auth/logout`, { method: "POST", credentials: "include", keepalive: true }).catch(() => {}); } catch {}
    }
    writeStoredPlayer(null);
    try { localStorage.removeItem("stop_auth_dismissed_v1"); } catch {}
    try { localStorage.removeItem(SESSION_TOKEN_KEY); } catch {}
    try { sessionStorage.removeItem("fb_access_token"); } catch {}
    try { window.location.href = import.meta.env.BASE_URL || "/"; } catch { setPlayer(null); setNeedsAuth(true); }
  };

  const dismissAuth = () => setNeedsAuth(false);
  const showAuth = () => { try { localStorage.removeItem("stop_auth_dismissed_v1"); } catch {} setNeedsAuth(true); };
  return { player, isLoaded, authRestoreStatus, needsAuth, savePlayer, updateProfile, saveFbToken, logout, showAuth, dismissAuth };
}
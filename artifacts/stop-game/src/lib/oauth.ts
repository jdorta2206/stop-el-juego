// ─── Redirect-based OAuth helpers ────────────────────────────────────────────
// All auth flows go through the backend to avoid iframe/popup restrictions.

export interface OAuthUser {
  id: string;
  name: string;
  email?: string;
  picture?: string | null;
  provider: "google" | "facebook" | "instagram" | "tiktok" | "apple";
}

export const isGoogleConfigured = true;
export const isFacebookConfigured = true;
export const isInstagramConfigured = false;
export const isTikTokConfigured = false;
export const isAppleConfigured = !!import.meta.env.VITE_APPLE_CLIENT_ID;

const PLAYER_STORAGE_KEY = "stop_player_v2";
const SESSION_TOKEN_KEY = "stop_session_token";
const AVATAR_COLORS = ["#f9a825", "#42a5f5", "#66bb6a", "#ab47bc", "#ef5350", "#26a69a"];

function getApiBase(): string {
  const configured = (import.meta as { env?: { VITE_API_URL?: string } }).env?.VITE_API_URL?.trim();
  if (!configured) return window.location.origin;
  try {
    const url = new URL(configured, window.location.origin);
    if (/\.replit\.(app|dev)$/i.test(url.hostname)) return window.location.origin;
    return url.origin;
  } catch {
    return window.location.origin;
  }
}

function startOAuth(provider: "google" | "facebook" | "instagram" | "tiktok" | "apple") {
  // A score handoff is allowed only after the user explicitly pressed
  // "sign in & save" for this guest. Never infer consent from a pending score.
  const requestedGuestId = (() => {
    try {
      const value = sessionStorage.getItem("stop_guest_score_oauth_requested_guest_id");
      sessionStorage.removeItem("stop_guest_score_oauth_requested_guest_id");
      return value || "";
    } catch {
      return "";
    }
  })();
  const clearGuestHandoff = (): boolean => {
    try {
      sessionStorage.removeItem("stop_guest_score_oauth_started");
      sessionStorage.removeItem("stop_guest_score_oauth_completed");
      sessionStorage.removeItem("stop_guest_score_oauth_guest_id");
      sessionStorage.removeItem("stop_guest_score_oauth_nonce");
      sessionStorage.removeItem("stop_guest_score_oauth_account_id");
      return (
        sessionStorage.getItem("stop_guest_score_oauth_started") === null &&
        sessionStorage.getItem("stop_guest_score_oauth_completed") === null &&
        sessionStorage.getItem("stop_guest_score_oauth_guest_id") === null &&
        sessionStorage.getItem("stop_guest_score_oauth_nonce") === null &&
        sessionStorage.getItem("stop_guest_score_oauth_account_id") === null
      );
    } catch {
      return false;
    }
  };
  const guestHandoffMarkersCleared = clearGuestHandoff();

  let guestHandoffId = "";
  try {
    const currentPlayerRaw = localStorage.getItem(PLAYER_STORAGE_KEY);
    const currentPlayer = currentPlayerRaw ? JSON.parse(currentPlayerRaw) : null;
    const pendingRaw = localStorage.getItem("stop-pending-guest-score-v1");
    const parsedPending = pendingRaw ? JSON.parse(pendingRaw) : null;
    const pendingScores = Array.isArray(parsedPending)
      ? parsedPending
      : parsedPending && typeof parsedPending === "object" ? [parsedPending] : [];
    const isExplicitMatchingRequest =
      !!requestedGuestId &&
      currentPlayer?.loginMethod === "guest" &&
      currentPlayer.id === requestedGuestId &&
      pendingScores.some((item: any) =>
        item?.guestPlayerId === requestedGuestId &&
        typeof item?.payload?.submissionId === "string"
      );
    if (isExplicitMatchingRequest) guestHandoffId = requestedGuestId;
  } catch {
    guestHandoffId = "";
  }

  const returnPath = window.location.pathname + window.location.search;
  const handoffNonce = crypto.randomUUID();
  if (guestHandoffId) {
    if (!guestHandoffMarkersCleared) {
      window.alert("No se puede proteger la puntuación en este momento. No se ha iniciado sesión; inténtalo de nuevo.");
      return;
    }
    try {
      sessionStorage.setItem("stop_guest_score_oauth_started", "1");
      sessionStorage.setItem("stop_guest_score_oauth_guest_id", guestHandoffId);
      sessionStorage.setItem("stop_guest_score_oauth_nonce", handoffNonce);
      if (
        sessionStorage.getItem("stop_guest_score_oauth_started") !== "1" ||
        sessionStorage.getItem("stop_guest_score_oauth_guest_id") !== guestHandoffId ||
        sessionStorage.getItem("stop_guest_score_oauth_nonce") !== handoffNonce
      ) throw new Error("Guest score handoff markers could not be persisted");
    } catch {
      clearGuestHandoff();
      window.alert("No se pudo proteger la puntuación. No se ha iniciado sesión para evitar perderla; inténtalo de nuevo.");
      return;
    }
  }
  try {
    sessionStorage.setItem("oauth_return", returnPath);
    sessionStorage.setItem("oauth_handoff_nonce", handoffNonce);
  } catch {}
  const returnUrl = new URL(returnPath, window.location.origin);
  returnUrl.searchParams.set("oauth_handoff_nonce", handoffNonce);
  const returnPathWithNonce =
    returnUrl.pathname + (returnUrl.search ? returnUrl.search : "");
  const apiBase = getApiBase();
  const origin = window.location.origin;
  const url = new URL(`${apiBase}/api/auth/${provider}/start`);
  url.searchParams.set("return", returnPathWithNonce);
  url.searchParams.set("origin", origin);
  window.location.href = url.toString();
}

export function signInWithGoogle() { startOAuth("google"); }
export function signInWithFacebook() { startOAuth("facebook"); }
export function signInWithInstagram() { startOAuth("instagram"); }
export function signInWithTikTok() { startOAuth("tiktok"); }
export function signInWithApple() { startOAuth("apple"); }

function decodeHandoffPayload(encoded: string): [string, string][] | null {
  // New bridge payload: base64url(JSON). This avoids URL parser edge cases
  // with provider tokens and makes the handoff independent of percent-encoding.
  try {
    const normalized = encoded.replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized + "=".repeat((4 - normalized.length % 4) % 4);
    const binary = atob(padded);
    const bytes = Uint8Array.from(binary, c => c.charCodeAt(0));
    const json = new TextDecoder().decode(bytes);
    const parsed = JSON.parse(json);
    if (Array.isArray(parsed)) return parsed as [string, string][];
  } catch {}

  // Backward compatibility with the previous encodeURIComponent(JSON) bridge.
  try {
    const parsed = JSON.parse(decodeURIComponent(encoded));
    if (Array.isArray(parsed)) return parsed as [string, string][];
  } catch {}
  return null;
}

/**
 * Imports OAuth material before React mounts.
 * The callback may land on the backend origin first, then hand the data to the
 * canonical web/TWA origin through the URL fragment. The fragment is imported
 * into the DESTINATION origin before React starts, so the login never depends
 * on cross-origin cookies or sessionStorage surviving the OAuth round-trip.
 */
function markOAuthHandoffFailed(): void {
  try {
    const params = new URLSearchParams(window.location.search);
    params.set("auth_error", "oauth_handoff_failed");
    window.history.replaceState(
      {},
      "",
      `${window.location.pathname}?${params.toString()}${window.location.hash}`,
    );
    window.dispatchEvent(new CustomEvent("stop:oauth-error"));
  } catch {}
}

/**
 * Imports OAuth material before React mounts. A handoff is accepted only when
 * it contains both a valid profile and the server-issued session token.
 * Partial handoffs must never create a client-side logged-in profile.
 */
export async function consumeAuthHandoff(): Promise<void> {
  const params = new URLSearchParams(window.location.search);
  const hashParams = new URLSearchParams(window.location.hash.replace(/^#/, ""));
  const code = hashParams.get("stopauth") || params.get("stopauth");
  if (!code) return;

  try {
    const handoffNonce = params.get("oauth_handoff_nonce");
    let expectedNonce: string | null = null;
    try { expectedNonce = sessionStorage.getItem("oauth_handoff_nonce"); } catch {}
    if (!handoffNonce || !expectedNonce || handoffNonce !== expectedNonce) {
      markOAuthHandoffFailed();
      return;
    }

    // Remove the one-time code and nonce from the address bar before redeeming.
    params.delete("stopauth");
    params.delete("oauth_handoff_nonce");
    hashParams.delete("stopauth");
    hashParams.delete("oauth_handoff_nonce");
    try { sessionStorage.removeItem("oauth_handoff_nonce"); } catch {}
    const hash = hashParams.toString();
    const query = params.toString();
    window.history.replaceState({}, "", `${window.location.pathname}${query ? `?${query}` : ""}${hash ? `#${hash}` : ""}`);

    const response = await fetch(`${getApiBase()}/api/auth/handoff`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "include",
      body: JSON.stringify({ code }),
    });
    if (!response.ok) {
      markOAuthHandoffFailed();
      return;
    }

    const data = await response.json() as { items?: unknown };
    if (!Array.isArray(data.items)) {
      markOAuthHandoffFailed();
      return;
    }

    const values: Record<string, string> = {};
    const allowed = new Set(["oauth_user", "fb_access_token", "stop_session_token"]);
    for (const item of data.items) {
      if (!Array.isArray(item) || item.length !== 2) continue;
      const [key, value] = item;
      if (typeof key === "string" && allowed.has(key) && typeof value === "string" && value) {
        values[key] = value;
      }
    }

    if (!values.stop_session_token || !values.oauth_user) {
      markOAuthHandoffFailed();
      return;
    }

    let user: OAuthUser;
    try {
      user = JSON.parse(values.oauth_user) as OAuthUser;
    } catch {
      markOAuthHandoffFailed();
      return;
    }
    const validProviders = new Set(["google", "facebook", "instagram", "tiktok", "apple"]);
    if (
      !user ||
      typeof user.id !== "string" ||
      !user.id.trim() ||
      typeof user.name !== "string" ||
      !user.name.trim() ||
      !validProviders.has(user.provider)
    ) {
      markOAuthHandoffFailed();
      return;
    }

    // Persist the credential before exposing the OAuth profile to React.
    // If storage is unavailable, fail closed rather than showing a false login.
    try {
      localStorage.setItem(SESSION_TOKEN_KEY, values.stop_session_token);
      if (localStorage.getItem(SESSION_TOKEN_KEY) !== values.stop_session_token) {
        throw new Error("Session token could not be persisted");
      }
      sessionStorage.setItem("oauth_user", JSON.stringify(user));
      if (values.fb_access_token) sessionStorage.setItem("fb_access_token", values.fb_access_token);

      const existingRaw = localStorage.getItem(PLAYER_STORAGE_KEY);
      const existing = existingRaw ? JSON.parse(existingRaw) : null;
      const profile = {
        id: user.id,
        name: user.name.trim().slice(0, 14),
        avatarColor: existing?.avatarColor || AVATAR_COLORS[0],
        loginMethod: user.provider,
        picture: user.picture ?? null,
        fbAccessToken: null,
      };
      if (!profile.name) throw new Error("OAuth profile has no usable name");
      localStorage.setItem(PLAYER_STORAGE_KEY, JSON.stringify(profile));
    } catch {
      try { sessionStorage.removeItem("oauth_user"); } catch {}
      try { sessionStorage.removeItem("fb_access_token"); } catch {}
      markOAuthHandoffFailed();
      return;
    }

    // Mark only the OAuth attempt that explicitly started with a pending
    // guest score. The app adopts it after the authenticated profile is visible.
    try {
      const guestHandoffNonce = sessionStorage.getItem("stop_guest_score_oauth_nonce");
      if (
        sessionStorage.getItem("stop_guest_score_oauth_started") === "1" &&
        guestHandoffNonce &&
        guestHandoffNonce === handoffNonce
      ) {
        // Bind the completed handoff to the exact account returned by this
        // OAuth callback. Another tab may replace the shared player profile
        // before adoption runs; the guest score must never follow that profile.
        sessionStorage.setItem("stop_guest_score_oauth_account_id", user.id);
        if (sessionStorage.getItem("stop_guest_score_oauth_account_id") !== user.id) {
          throw new Error("Guest score handoff account could not be persisted");
        }
        sessionStorage.setItem("stop_guest_score_oauth_completed", "1");
        if (sessionStorage.getItem("stop_guest_score_oauth_completed") !== "1") {
          throw new Error("Guest score handoff completion could not be persisted");
        }
      }
    } catch {
      try {
        sessionStorage.removeItem("stop_guest_score_oauth_started");
        sessionStorage.removeItem("stop_guest_score_oauth_completed");
        sessionStorage.removeItem("stop_guest_score_oauth_guest_id");
        sessionStorage.removeItem("stop_guest_score_oauth_nonce");
        sessionStorage.removeItem("stop_guest_score_oauth_account_id");
      } catch {}
    }
    // Refresh usePlayer even when the startup timeout has already mounted React.
    window.dispatchEvent(new CustomEvent("stop:player-changed"));
  } catch {
    markOAuthHandoffFailed();
  }
}

export function checkOAuthReturn(): OAuthUser | null {
  const params = new URLSearchParams(window.location.search);
  const authError = params.get("auth_error");
  if (authError) {
    window.history.replaceState({}, "", window.location.pathname);
    throw new Error(friendlyError(authError));
  }
  let raw: string | null = null;
  try { raw = sessionStorage.getItem("oauth_user"); } catch {}
  if (!raw) { try { raw = localStorage.getItem("oauth_user"); } catch {} }
  if (!raw) return null;
  try {
    const user = JSON.parse(raw) as OAuthUser;
    try { sessionStorage.removeItem("oauth_user"); } catch {}
    try { localStorage.removeItem("oauth_user"); } catch {}
    return user;
  } catch {
    try { sessionStorage.removeItem("oauth_user"); } catch {}
    try { localStorage.removeItem("oauth_user"); } catch {}
    return null;
  }
}

export function consumeFacebookAccessToken(): string | null {
  let token: string | null = null;
  try { token = sessionStorage.getItem("fb_access_token"); } catch {}
  if (token) {
    try { sessionStorage.removeItem("fb_access_token"); } catch {}
    try { localStorage.removeItem("fb_access_token"); } catch {}
  }
  return token;
}

function friendlyError(code: string): string {
  const map: Record<string, string> = {
    google_cancelled: "Inicio con Google cancelado.", google_failed: "Error al conectar con Google. Inténtalo de nuevo.", google_not_configured: "Google no está configurado aún.",
    facebook_cancelled: "Inicio con Facebook cancelado.", facebook_failed: "Error al conectar con Facebook. Inténtalo de nuevo.", facebook_not_configured: "Facebook no está configurado aún.",
    instagram_cancelled: "Inicio con Instagram cancelado.", instagram_failed: "Error al conectar con Instagram. Inténtalo de nuevo.", instagram_not_configured: "Instagram no está configurado aún.",
    tiktok_cancelled: "Inicio con TikTok cancelado.", tiktok_failed: "Error al conectar con TikTok. Inténtalo de nuevo.", tiktok_not_configured: "TikTok no está configurado aún.",
    apple_cancelled: "Inicio con Apple cancelado.", apple_failed: "Error al conectar con Apple. Inténtalo de nuevo.", apple_not_configured: "Apple no está configurado aún.",
    oauth_handoff_failed: "No se pudo completar el inicio de sesión. Inténtalo de nuevo.",
  };
  return map[code] || "Error al iniciar sesión. Inténtalo de nuevo.";
}

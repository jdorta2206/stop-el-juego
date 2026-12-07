import crypto from "crypto";
import type { Request, Response, NextFunction } from "express";
import { isPlayerRevoked } from "./playerRevocation";

// Session token / cookie lifetime. Kept short (30 days) to bound the blast
// radius of a leaked token. Active players never notice expiry because
// /auth/me re-issues a fresh token on every session restore (sliding window),
// and the web client also slides it forward in the background on each load for
// logged-in users — so only accounts dormant for >30 days must re-authenticate.
const TTL_MS = 30 * 24 * 3600 * 1000;
const COOKIE_NAME = "stop_pt";
const HEADER_NAME = "x-stop-token";

let warnedMissingSecret = false;

/**
 * Resolve the signing secret lazily so the API can boot even if SESSION_SECRET
 * is not yet configured — only routes that actually mint/verify tokens fail
 * (with a clear log) instead of taking down the whole server. Returns null
 * when no usable secret is present.
 */
function getSigningSecret(): string | null {
  const s = process.env["SESSION_SECRET"];
  if (s && s.length >= 16) return s;
  if (!warnedMissingSecret) {
    warnedMissingSecret = true;
    console.error(
      "[playerAuth] SESSION_SECRET is missing or too short (<16 chars). " +
        "Season Pass auth endpoints will return 503 until it is set. " +
        "Generate with: node -e \"console.log(require('crypto').randomBytes(32).toString('hex'))\"",
    );
  }
  return null;
}

/** Derive a stable guest id from a high-entropy device-held secret.
 * The public UUID alone is never sufficient to mint a session for that guest.
 */
export function deriveGuestPlayerId(guestKey: string): string | null {
  if (!/^[A-Za-z0-9_-]{43}$/.test(guestKey)) return null;
  // The device key already has 256 bits of entropy. Hash it directly so
  // rotating SESSION_SECRET (used for expiring auth tokens) cannot split a
  // guest's long-lived ranking identity.
  const bytes = crypto.createHash("sha256").update(`stop-guest:${guestKey}`).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `guest_${hex.slice(0,8)}-${hex.slice(8,12)}-${hex.slice(12,16)}-${hex.slice(16,20)}-${hex.slice(20)}`;
}

export function signPlayerToken(playerId: string): string | null {
  const secret = getSigningSecret();
  if (!secret) return null;
  const exp = Date.now() + TTL_MS;
  const payload = `${playerId}.${exp}`;
  const sig = crypto.createHmac("sha256", secret).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}

export function verifyPlayerToken(token: string | undefined | null): string | null {
  if (!token) return null;
  const secret = getSigningSecret();
  if (!secret) return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [pid, exp, sig] = parts;
  if (!pid || !exp || !sig) return null;
  const expected = crypto
    .createHmac("sha256", secret)
    .update(`${pid}.${exp}`)
    .digest("base64url");
  let ok = false;
  try {
    ok =
      sig.length === expected.length &&
      crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected));
  } catch {
    return null;
  }
  if (!ok) return null;
  if (Date.now() > Number(exp)) return null;
  return pid;
}

export interface AuthedRequest extends Request {
  playerId?: string;
}

/** Extract a verified playerId from cookie or X-Stop-Token header, or null. */
export function readPlayerId(req: Request): string | null {
  const cookieToken = req.cookies?.[COOKIE_NAME] as string | undefined;
  const rawHeader = req.headers[HEADER_NAME];
  const headerToken = typeof rawHeader === "string" ? rawHeader : undefined;
  // The HttpOnly cookie remains authoritative for browser-wide OAuth
  // sessions. Guest score flows that deliberately use a per-tab signed header
  // must opt in to readPlayerIdPreferHeader() at their route boundary.
  return verifyPlayerToken(cookieToken) ?? verifyPlayerToken(headerToken);
}

/** Resolve an explicit signed header before the shared cookie for per-tab guest score flows. */
export function readPlayerIdPreferHeader(req: Request): string | null {
  const rawHeader = req.headers[HEADER_NAME];
  if (typeof rawHeader === "string") {
    // An explicitly supplied but invalid token must fail closed; never silently
    // fall back to a different browser-wide OAuth cookie for this request.
    return verifyPlayerToken(rawHeader);
  }
  return readPlayerId(req);
}

/** Rate-limit identity: honor a valid explicit tab token, but fall back to the
 * cookie identity when the supplied header is invalid. The limiter must match
 * the route's account bucket even when authentication will later reject the
 * malformed header.
 */
export function readPlayerIdForRateLimit(req: Request): string | null {
  const rawHeader = req.headers[HEADER_NAME];
  const headerId = typeof rawHeader === "string" ? verifyPlayerToken(rawHeader) : null;
  return headerId ?? readPlayerId(req);
}

/** Middleware: 401s unless caller has a valid signed playerId token. */
async function requireIdentityWithReader(
  req: AuthedRequest,
  res: Response,
  next: NextFunction,
  readIdentity: (request: Request) => string | null,
): Promise<void> {
  if (!getSigningSecret()) {
    res.status(503).json({ error: "Server auth not configured" });
    return;
  }
  const pid = readIdentity(req);
  if (!pid) {
    res.status(401).json({ error: "Authentication required" });
    return;
  }
  if (await isPlayerRevoked(pid)) {
    res.status(401).json({ error: "Account deleted" });
    return;
  }
  req.playerId = pid;
  next();
}

/** Cookie-first identity middleware for browser-wide account sessions. */
export function requirePlayerIdentity(
  req: AuthedRequest,
  res: Response,
  next: NextFunction,
): Promise<void> {
  return requireIdentityWithReader(req, res, next, readPlayerId);
}

/** Header-first identity middleware for explicitly token-bound guest score requests. */
export function requirePlayerIdentityPreferHeader(
  req: AuthedRequest,
  res: Response,
  next: NextFunction,
): Promise<void> {
  return requireIdentityWithReader(req, res, next, readPlayerIdPreferHeader);
}

/**
 * Set the auth cookie on the response and return the token (also embedded in
 * localStorage by the OAuth bridge page so cross-origin clients without
 * cookies can send it via X-Stop-Token). Returns null if the secret isn't set.
 */
export function issuePlayerToken(res: Response, playerId: string, setCookie = true): string | null {
  const token = signPlayerToken(playerId);
  if (!token) return null;
  if (setCookie) res.cookie(COOKIE_NAME, token, {
    httpOnly: true,
    // "none" + secure lets the cookie ride cross-origin fetches with
    // credentials:include, which is required for the TWA case: the OAuth
    // callback sets the cookie on the canonical domain (stop-el-juego),
    // but the TWA loads from stopjuegodepalabras.com. With sameSite=lax
    // the cross-origin /api/auth/me fetch couldn't carry the cookie and
    // the user kept seeing the login modal on every cold start.
    sameSite: "none",
    secure: true,
    maxAge: TTL_MS,
    path: "/",
  });
  return token;
}

/**
 * Clear the auth cookie on logout. Must mirror the EXACT attributes used in
 * issuePlayerToken (sameSite/secure/path) — browsers only delete a cookie when
 * the clearing attributes match the ones it was set with.
 */
export function clearPlayerToken(res: Response): void {
  res.clearCookie(COOKIE_NAME, {
    httpOnly: true,
    sameSite: "none",
    secure: true,
    path: "/",
  });
}

export const PLAYER_TOKEN_BRIDGE_KEY = "stop_session_token";

/**
 * OAuth-account id prefixes. Logged-in users get an id like `google_123`,
 * `fb_…`, etc. Guests use a random `crypto.randomUUID()` with none of these.
 */
const OAUTH_ID_PREFIXES = ["google_", "fb_", "ig_", "instagram_", "apple_", "tt_", "tiktok_"];

/** True when this playerId belongs to a logged-in OAuth account (not a guest). */
export function isLoggedInId(playerId: string | null | undefined): boolean {
  return !!playerId && OAUTH_ID_PREFIXES.some((p) => playerId.startsWith(p));
}

/** True when the server can mint/verify tokens (SESSION_SECRET configured). */
export function isAuthConfigured(): boolean {
  return getSigningSecret() !== null;
}

const ROOM_EVENT_TICKET_TTL_MS = 90 * 1000;

/** Mint a short-lived, room-scoped credential for native EventSource clients. */
export function issueRoomEventTicket(roomCode: string, playerId: string): string | null {
  const secret = getSigningSecret();
  if (!secret || !roomCode || !playerId) return null;
  const payload = Buffer.from(JSON.stringify({
    roomCode: roomCode.toUpperCase(),
    playerId,
    exp: Date.now() + ROOM_EVENT_TICKET_TTL_MS,
  })).toString("base64url");
  const signature = crypto.createHmac("sha256", secret).update(payload).digest("base64url");
  return `${payload}.${signature}`;
}

/** Verify a short-lived SSE ticket and ensure it cannot be replayed for another room. */
export function readRoomEventTicket(ticket: string | undefined, roomCode: string): string | null {
  const secret = getSigningSecret();
  if (!secret || !ticket) return null;
  const [payload, signature, extra] = ticket.split(".");
  if (!payload || !signature || extra !== undefined) return null;
  const expected = crypto.createHmac("sha256", secret).update(payload).digest("base64url");
  try {
    if (signature.length !== expected.length ||
        !crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) return null;
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as {
      roomCode?: string; playerId?: string; exp?: number;
    };
    if (data.roomCode !== roomCode.toUpperCase() ||
        typeof data.playerId !== "string" || !data.playerId ||
        typeof data.exp !== "number" || Date.now() > data.exp) return null;
    return data.playerId;
  } catch {
    return null;
  }
}


/**
 * Identity binding for routes shared by BOTH guests and logged-in users
 * (Stripe billing, leaderboard, custom packs). It blocks IDOR/impersonation of
 * real accounts WITHOUT breaking the guest-first multiplayer model:
 *   - Guests (guest_-prefixed deterministic IDs): use signed device-bound sessions.
 *   - Logged-in (OAuth-prefixed) ids: REQUIRE a signed token matching the
 *     claimed id, so nobody can act on another account by guessing its public id.
 * Fails OPEN when auth isn't configured so a missing secret can't lock everyone
 * out of the live game. Returns true when the request may proceed.
 */
export async function verifyClaimedIdentity(
  req: Request,
  claimedId: string | null | undefined,
): Promise<boolean> {
  if (!claimedId) return true;
  // Bot identities are server-owned and must never be accepted as guest
  // identities from an HTTP caller. Bots act through server-side bot logic;
  // allowing a `bot_*` id here would let any client impersonate a bot because
  // bot ids intentionally do not have user authentication tokens.
  if (claimedId.startsWith("bot_")) return false;
  // Guest IDs are public in rankings too: they are owned state and must
  // be backed by the same signed per-tab session as OAuth identities.
  if (!isLoggedInId(claimedId)) return readPlayerIdPreferHeader(req) === claimedId;
  // A deleted OAuth account must remain unusable even while an old signed token
  // is still inside its normal TTL. Revocations are loaded from the database at
  // startup and updated immediately when an account is deleted.
  if (await isPlayerRevoked(claimedId)) return false;
  // Logged-in identities require the signing secret so the caller can be
  // cryptographically bound to the claimed account. Failing open here would
  // turn a missing SESSION_SECRET into an IDOR on billing/account endpoints.
  if (!isAuthConfigured()) return false;
  return readPlayerId(req) === claimedId;
}

import { beforeAll, describe, expect, it } from "vitest";

let deriveGuestPlayerId: typeof import("./playerAuth")["deriveGuestPlayerId"];
let readPlayerId: typeof import("./playerAuth")["readPlayerId"];
let readPlayerIdPreferHeader: typeof import("./playerAuth")["readPlayerIdPreferHeader"];
let readPlayerIdForRateLimit: typeof import("./playerAuth")["readPlayerIdForRateLimit"];
let signPlayerToken: typeof import("./playerAuth")["signPlayerToken"];
let verifyClaimedIdentity: typeof import("./playerAuth")["verifyClaimedIdentity"];

beforeAll(async () => {
  process.env.DATABASE_URL ||= "postgres://stop_test:stop_test@127.0.0.1:5432/stop_test";
  process.env.SESSION_SECRET = "guest-session-identity-test-secret-32";
  const auth = await import("./playerAuth");
  deriveGuestPlayerId = auth.deriveGuestPlayerId;
  readPlayerId = auth.readPlayerId;
  readPlayerIdPreferHeader = auth.readPlayerIdPreferHeader;
  readPlayerIdForRateLimit = auth.readPlayerIdForRateLimit;
  signPlayerToken = auth.signPlayerToken;
  verifyClaimedIdentity = auth.verifyClaimedIdentity;
});

describe("guest session identity derivation", () => {
  it("derives the same UUID for the same private device key", () => {
    const key = "A".repeat(43);
    expect(deriveGuestPlayerId(key)).toBe(deriveGuestPlayerId(key));
    expect(deriveGuestPlayerId(key)).toMatch(/^guest_[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it("derives different identities for different private keys", () => {
    expect(deriveGuestPlayerId("A".repeat(43))).not.toBe(deriveGuestPlayerId("B".repeat(43)));
  });

  it("rejects malformed or absent device keys", () => {
    expect(deriveGuestPlayerId("")).toBeNull();
    expect(deriveGuestPlayerId("known-public-guest-uuid")).toBeNull();
  });

  it("keeps the guest identity stable when the auth signing secret rotates", () => {
    const key = "C".repeat(43);
    const firstSecret = process.env.SESSION_SECRET;
    const firstId = deriveGuestPlayerId(key);
    try {
      process.env.SESSION_SECRET = "rotated-session-secret-for-test-32";
      expect(deriveGuestPlayerId(key)).toBe(firstId);
    } finally {
      process.env.SESSION_SECRET = firstSecret;
    }
  });
});


describe("explicit signed player identity", () => {
  it("keeps the OAuth cookie authoritative for general browser requests", () => {
    const cookieToken = signPlayerToken("google_account");
    const headerToken = signPlayerToken("guest_device");
    expect(cookieToken).toBeTruthy();
    expect(headerToken).toBeTruthy();
    const req = {
      cookies: { stop_pt: cookieToken },
      headers: { "x-stop-token": headerToken },
    } as any;
    expect(readPlayerId(req)).toBe("google_account");
    expect(readPlayerIdPreferHeader(req)).toBe("guest_device");
  });

  it("rejects an invalid explicit token instead of falling back to another identity", () => {
    const cookieToken = signPlayerToken("google_account");
    const req = {
      cookies: { stop_pt: cookieToken },
      headers: { "x-stop-token": "invalid.token.value" },
    } as any;
    expect(readPlayerId(req)).toBe("google_account");
    expect(readPlayerIdPreferHeader(req)).toBeNull();
  });

  it("keeps the cookie account rate-limit bucket when an explicit header is invalid", () => {
    const cookieToken = signPlayerToken("google_account");
    const req = {
      cookies: { stop_pt: cookieToken },
      headers: { "x-stop-token": "invalid.token.value" },
    } as any;
    expect(readPlayerIdForRateLimit(req)).toBe("google_account");
  });

  it("prefers a valid tab token over a different shared OAuth cookie for rate limits", () => {
    const cookieToken = signPlayerToken("google_account");
    const guestToken = signPlayerToken("guest_device");
    const req = {
      cookies: { stop_pt: cookieToken },
      headers: { "x-stop-token": guestToken },
    } as any;
    expect(readPlayerIdForRateLimit(req)).toBe("guest_device");
  });
});


describe("guest claimed identity ownership", () => {
  it("requires a matching signed guest token instead of trusting a public guest ID", async () => {
    const guestId = "guest_publicly_visible_id";
    const token = signPlayerToken(guestId);
    expect(token).toBeTruthy();
    const noToken = { headers: {}, cookies: {} } as any;
    const matchingHeader = { headers: { "x-stop-token": token }, cookies: {} } as any;
    const otherGuest = { headers: { "x-stop-token": signPlayerToken("guest_other") }, cookies: {} } as any;
    expect(await verifyClaimedIdentity(noToken, guestId)).toBe(false);
    expect(await verifyClaimedIdentity(matchingHeader, guestId)).toBe(true);
    expect(await verifyClaimedIdentity(otherGuest, guestId)).toBe(false);
  });
});

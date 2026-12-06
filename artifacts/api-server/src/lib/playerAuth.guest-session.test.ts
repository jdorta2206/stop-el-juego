import { beforeAll, describe, expect, it } from "vitest";

let deriveGuestPlayerId: typeof import("./playerAuth")["deriveGuestPlayerId"];

beforeAll(async () => {
  process.env.DATABASE_URL ||= "postgres://stop_test:stop_test@127.0.0.1:5432/stop_test";
  process.env.SESSION_SECRET = "guest-session-identity-test-secret-32";
  const auth = await import("./playerAuth");
  deriveGuestPlayerId = auth.deriveGuestPlayerId;
});

describe("guest session identity derivation", () => {
  it("derives the same UUID for the same private device key", () => {
    const key = "A".repeat(43);
    expect(deriveGuestPlayerId(key)).toBe(deriveGuestPlayerId(key));
    expect(deriveGuestPlayerId(key)).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it("derives different identities for different private keys", () => {
    expect(deriveGuestPlayerId("A".repeat(43))).not.toBe(deriveGuestPlayerId("B".repeat(43)));
  });

  it("rejects malformed or absent device keys", () => {
    expect(deriveGuestPlayerId("")).toBeNull();
    expect(deriveGuestPlayerId("known-public-guest-uuid")).toBeNull();
  });
});

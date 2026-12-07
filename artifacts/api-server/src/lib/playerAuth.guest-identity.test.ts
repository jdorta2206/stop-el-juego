import { afterAll, beforeAll, describe, expect, it } from "vitest";

let deriveGuestPlayerId: typeof import("./playerAuth")["deriveGuestPlayerId"];

const originalSecret = process.env.SESSION_SECRET;

beforeAll(async () => {
  process.env.SESSION_SECRET = "guest-identity-test-secret-at-least-32-chars";
  const auth = await import("./playerAuth");
  deriveGuestPlayerId = auth.deriveGuestPlayerId;
});

afterAll(() => {
  if (originalSecret === undefined) delete process.env.SESSION_SECRET;
  else process.env.SESSION_SECRET = originalSecret;
});

describe("server-derived guest identity", () => {
  it("derives the same canonical guest ID from the same device secret", () => {
    const key = "a".repeat(43);
    const first = deriveGuestPlayerId(key);
    expect(first).toMatch(/^guest_[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(deriveGuestPlayerId(key)).toBe(first);
  });

  it("derives different IDs for different device secrets", () => {
    expect(deriveGuestPlayerId("a".repeat(43))).not.toBe(
      deriveGuestPlayerId("b".repeat(43)),
    );
  });

  it.each(["", "guest_public_uuid", "a".repeat(42), "a".repeat(44), "a".repeat(42) + "!"])(
    "rejects a malformed or caller-chosen guest key (%s)",
    (key) => {
      expect(deriveGuestPlayerId(key)).toBeNull();
    },
  );

  it("does not accept a public guest UUID as an identity credential", () => {
    const publicGuestId = "guest_12345678-1234-4234-8234-123456789abc";
    expect(deriveGuestPlayerId(publicGuestId)).toBeNull();
  });
});

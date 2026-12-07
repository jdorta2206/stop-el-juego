import { createHmac } from "node:crypto";
import { beforeAll, describe, expect, it, vi } from "vitest";

const { mockWhere } = vi.hoisted(() => ({ mockWhere: vi.fn().mockResolvedValue([]) }));
vi.mock("@workspace/db", () => ({
  db: { delete: vi.fn(() => ({ where: mockWhere })) },
  scoreVoucherUsesTable: { expiresAt: "expiresAt" },
}));

let issueScoreToken: typeof import("./scoreToken")["issueScoreToken"];
let sumVerifiedBase: typeof import("./scoreToken")["sumVerifiedBase"];
let sumVerifiedBasePersistent: typeof import("./scoreToken")["sumVerifiedBasePersistent"];

beforeAll(async () => {
  process.env.DATABASE_URL ||= "postgres://stop_test:stop_test@127.0.0.1:5432/stop_test";
  process.env.SESSION_SECRET = "score-token-identity-test-secret-32";
  const scoreToken = await import("./scoreToken");
  issueScoreToken = scoreToken.issueScoreToken;
  sumVerifiedBase = scoreToken.sumVerifiedBase;
  sumVerifiedBasePersistent = scoreToken.sumVerifiedBasePersistent;
});

describe("score voucher identity binding", () => {
  it("embeds the signed guest identity in every voucher", () => {
    const guestId = "8a34c3b4-7e6a-4b9e-9e3b-3a4b7f4e2c11";
    const token = issueScoreToken(42, [], "solo", 12, guestId);
    const tamperTarget = issueScoreToken(42, [], "solo", 12, guestId);
    expect(token).not.toBeNull();
    expect(tamperTarget).not.toBeNull();
    const parts = token!.split(".");
    expect(parts).toHaveLength(9);
    expect(Buffer.from(parts[7], "base64url").toString("utf8")).toBe(guestId);
    expect(sumVerifiedBase([token]).verified).toBe(1);
    const tamperedParts = tamperTarget!.split(".");
    tamperedParts[7] = Buffer.from("another-guest-id", "utf8").toString("base64url");
    expect(sumVerifiedBase([tamperedParts.join(".")]).verified).toBe(0);
  });

  it("rejects a valid voucher when the expected player identity differs", async () => {
    const guestId = "guest_8a34c3b4-7e6a-4b9e-9e3b-3a4b7f4e2c11";
    const token = issueScoreToken(42, [], "solo", 12, guestId);
    expect(token).not.toBeNull();
    const rejected = await sumVerifiedBasePersistent([token], 1, "guest_another-player");
    expect(rejected.verified).toBe(0);
    expect(rejected.voucherJtis).toEqual([]);
    const accepted = await sumVerifiedBasePersistent([issueScoreToken(37, [], "solo", 8, guestId)], 1, guestId);
    expect(accepted.verified).toBe(1);
    expect(accepted.base).toBe(37);
    expect(accepted.voucherJtis).toHaveLength(1);
  });

  it("keeps the largest supported round proof below the parser limit", async () => {
    const playerId = "guest_" + "a".repeat(122);
    const words = Array.from({ length: 16 }, (_, index) => ({
      word: String(index).padEnd(80, "w"),
      category: "category".padEnd(80, "c"),
    }));
    const token = issueScoreToken(100_000, words, "solo", 100_000, playerId);
    expect(token).not.toBeNull();
    expect(token!.length).toBeLessThan(16_384);
    const verified = await sumVerifiedBasePersistent([token], 1, playerId);
    expect(verified.verified).toBe(1);
    expect(verified.collectionWords).toHaveLength(16);
  });

  it("rejects a correctly signed legacy voucher that has no player identity", async () => {
    const secret = process.env.SESSION_SECRET!;
    const exp = Date.now() + 60_000;
    const jti = "legacy-proof-123";
    const payload = `42.r.${exp}.${jti}.solo.0.`;
    const signature = createHmac("sha256", secret).update(payload).digest("base64url");
    const legacyVoucher = `${payload}${signature}`;

    const result = await sumVerifiedBasePersistent(
      [legacyVoucher],
      1,
      "guest_expected-owner",
    );

    expect(result.verified).toBe(0);
    expect(result.voucherJtis).toEqual([]);
  });

  it("does not issue an unbound voucher when no signed player identity exists", () => {
    expect(issueScoreToken(42, [], "solo", 12, "")).toBeNull();
  });
});
import { beforeAll, describe, expect, it } from "vitest";

let issueScoreToken: typeof import("./scoreToken")["issueScoreToken"];
let sumVerifiedBase: typeof import("./scoreToken")["sumVerifiedBase"];

beforeAll(async () => {
  process.env.DATABASE_URL ||= "postgres://stop_test:stop_test@127.0.0.1:5432/stop_test";
  process.env.SESSION_SECRET = "score-token-identity-test-secret-32";
  const scoreToken = await import("./scoreToken");
  issueScoreToken = scoreToken.issueScoreToken;
  sumVerifiedBase = scoreToken.sumVerifiedBase;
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

    // Tamper with a fresh JTI so replay protection cannot mask an HMAC failure.
    const tamperedParts = tamperTarget!.split(".");
    tamperedParts[7] = Buffer.from("another-guest-id", "utf8").toString("base64url");
    expect(sumVerifiedBase([tamperedParts.join(".")]).verified).toBe(0);
  });

  it("does not issue an unbound voucher when no signed player identity exists", () => {
    expect(issueScoreToken(42, [], "solo", 12)).toBeNull();
  });
});

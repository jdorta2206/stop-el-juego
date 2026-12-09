import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import { once } from "node:events";

const { executeMock } = vi.hoisted(() => ({
  executeMock: vi.fn(),
}));

vi.mock("@workspace/db", () => ({
  db: {
    execute: executeMock,
    select: vi.fn(),
    insert: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    transaction: vi.fn(),
  },
  playerScoresTable: {},
  gameHistoryTable: {},
  pushSubscriptionsTable: {},
  scoreBonusClaimsTable: {},
  scoreSubmissionClaimsTable: {},
  scoreVoucherUsesTable: {},
}));

vi.mock("../lib/playerAuth", () => {
  const authenticateGuest = (req: any, _res: any, next: any) => {
    req.playerId = "guest_test_device";
    next();
  };
  return {
    requirePlayerIdentity: authenticateGuest,
    requirePlayerIdentityPreferHeader: authenticateGuest,
  };
});

vi.mock("../middlewares/rateLimit", () => ({
  scoreLimiter: (_req: any, _res: any, next: any) => next(),
  guestTrafficLimiter: (_req: any, _res: any, next: any) => next(),
}));

vi.mock("../lib/scoreToken", () => ({
  sumVerifiedBasePersistent: vi.fn(),
  consumeScoreVoucherJtis: vi.fn(),
  ceilingFromBase: vi.fn(),
  absoluteCeiling: vi.fn(),
}));

vi.mock("../lib/pushHelper", () => ({ sendPushToPlayer: vi.fn() }));
vi.mock("./analytics", () => ({
  getAnalyticsSessionId: vi.fn(),
  recordTrustedAnalyticsEvent: vi.fn(),
}));
vi.mock("../lib/inventoryCatalog", () => ({ resolveCosmetic: vi.fn(() => null) }));
vi.mock("./season", () => ({ applyAuthoritativeSeasonEventsInTransaction: vi.fn() }));
vi.mock("./halloween", () => ({
  recordHalloweenEvent: vi.fn(),
  isHalloweenPreviewAuthorized: vi.fn(() => false),
}));

describe("weekly ranking guest visibility", () => {
  const guestId = "guest_test_device";
  let server: ReturnType<express.Express["listen"]>;
  let baseUrl = "";

  beforeAll(async () => {
    const { default: rankingRouter } = await import("./ranking");
    const app = express();
    app.use("/api/ranking", rankingRouter);
    server = app.listen(0);
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Test server did not bind a TCP port");
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    if (server) await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  });

  beforeEach(() => {
    executeMock.mockReset();
  });

  it("includes a verified guest returned by the weekly game-history query", async () => {
    executeMock.mockResolvedValueOnce({
      rows: [{
        playerId: guestId,
        playerName: "Invitado",
        avatarColor: "#e53e3e",
        equippedAvatar: null,
        equippedTitle: null,
        currentStreak: 1,
        picture: null,
        equippedFrame: null,
        isPremium: false,
        achievementsJson: "[]",
        totalScore: "30",
        gamesPlayed: "2",
        wins: "1",
        rank: "1",
      }],
    });

    const response = await fetch(`${baseUrl}/api/ranking/weekly`);
    expect(response.status).toBe(200);
    const body = await response.json() as { players: Array<{ playerId: string; totalScore: number; gamesPlayed: number }> };
    expect(body.players).toHaveLength(1);
    expect(body.players[0]).toMatchObject({
      playerId: guestId,
      totalScore: 30,
      gamesPlayed: 2,
    });
  });

  it("returns the authenticated guest's weekly position outside the public top 100", async () => {
    executeMock.mockResolvedValueOnce({
      rows: [{
        playerId: guestId,
        playerName: "Invitado",
        avatarColor: "#e53e3e",
        picture: null,
        equippedFrame: null,
        equippedAvatar: null,
        equippedTitle: null,
        totalScore: "75",
        gamesPlayed: "3",
        wins: "2",
        rank: "137",
      }],
    });

    const response = await fetch(`${baseUrl}/api/ranking/weekly/me`, {
      headers: { "x-stop-token": "signed-guest-test-token" },
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      playerId: guestId,
      totalScore: 75,
      gamesPlayed: 3,
      wins: 2,
      rank: 137,
    });
  });

  it("returns an empty weekly position when the guest has not submitted a score", async () => {
    executeMock.mockResolvedValueOnce({ rows: [] });

    const response = await fetch(`${baseUrl}/api/ranking/weekly/me`, {
      headers: { "x-stop-token": "signed-guest-test-token" },
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      playerId: guestId,
      rank: null,
      totalScore: 0,
      gamesPlayed: 0,
      wins: 0,
    });
  });

  it("counts unique participants from trusted starts and server-confirmed completions", async () => {
    executeMock
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ count: "3" }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ count: "5" }] });

    const weekly = await fetch(`${baseUrl}/api/ranking/weekly`);
    expect(weekly.status).toBe(200);
    expect(await weekly.json()).toMatchObject({ players: [], participantsCount: 3 });

    const monthly = await fetch(`${baseUrl}/api/ranking/monthly`);
    expect(monthly.status).toBe(200);
    expect(await monthly.json()).toMatchObject({ players: [], participantsCount: 5 });
  });

});

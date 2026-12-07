import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

let issueRoomEventTicket: typeof import("./playerAuth")["issueRoomEventTicket"];
let readRoomEventTicket: typeof import("./playerAuth")["readRoomEventTicket"];

const originalSecret = process.env.SESSION_SECRET;

beforeAll(async () => {
  process.env.SESSION_SECRET = "room-event-ticket-test-secret-at-least-32-chars";
  const auth = await import("./playerAuth");
  issueRoomEventTicket = auth.issueRoomEventTicket;
  readRoomEventTicket = auth.readRoomEventTicket;
});

afterAll(() => {
  if (originalSecret === undefined) delete process.env.SESSION_SECRET;
  else process.env.SESSION_SECRET = originalSecret;
  vi.useRealTimers();
});

describe("room event tickets", () => {
  it("accepts a valid ticket only for its room and player", () => {
    const ticket = issueRoomEventTicket("abc123", "guest_player_1");
    expect(ticket).toBeTruthy();
    expect(readRoomEventTicket(ticket!, "ABC123")).toBe("guest_player_1");
  });

  it("rejects a ticket whose signed payload has been modified", () => {
    const ticket = issueRoomEventTicket("ABC123", "guest_player_1");
    expect(ticket).toBeTruthy();
    const [payload, signature] = ticket!.split(".");
    const changedPayload = Buffer.from(
      JSON.stringify({ roomCode: "ABC123", playerId: "guest_attacker", exp: Date.now() + 60_000 }),
    ).toString("base64url");
    expect(readRoomEventTicket(`${changedPayload}.${signature}`, "ABC123")).toBeNull();
    expect(readRoomEventTicket(`${payload}.${signature.slice(0, -1)}x`, "ABC123")).toBeNull();
  });

  it("rejects a ticket replayed against another room", () => {
    const ticket = issueRoomEventTicket("ABC123", "guest_player_1");
    expect(readRoomEventTicket(ticket!, "OTHER1")).toBeNull();
  });

  it("rejects an expired ticket", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-07T12:00:00.000Z"));
    const ticket = issueRoomEventTicket("ABC123", "guest_player_1");
    vi.setSystemTime(new Date("2026-12-07T12:01:31.000Z"));
    expect(readRoomEventTicket(ticket!, "ABC123")).toBeNull();
    vi.useRealTimers();
  });

  it("does not mint tickets without a signing secret", () => {
    const secret = process.env.SESSION_SECRET;
    delete process.env.SESSION_SECRET;
    try {
      expect(issueRoomEventTicket("ABC123", "guest_player_1")).toBeNull();
      expect(readRoomEventTicket("anything", "ABC123")).toBeNull();
    } finally {
      process.env.SESSION_SECRET = secret;
    }
  });
});

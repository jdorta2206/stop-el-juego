import { describe, expect, it } from "vitest";
import { hasRoomPlayerNameCollision } from "./roomPlayerIdentity";

describe("multiplayer room display-name collisions", () => {
  const existing = [{ playerId: "google_existing", playerName: "Luz" }];

  it("allows a registered account to keep its canonical name when another player shares it", () => {
    expect(hasRoomPlayerNameCollision(existing, "google_new", "Luz", false)).toBe(false);
  });

  it("rejects a guest name already used in the room, ignoring case and whitespace", () => {
    expect(hasRoomPlayerNameCollision(existing, "guest_new", "  LUZ ", true)).toBe(true);
  });

  it("does not treat the same player reconnecting as a name collision", () => {
    expect(hasRoomPlayerNameCollision(existing, "google_existing", "Luz", true)).toBe(false);
  });

  it("allows a guest to join when the chosen name is available", () => {
    expect(hasRoomPlayerNameCollision(existing, "guest_new", "Lucía", true)).toBe(false);
  });

  it("does not treat an empty name as a collision", () => {
    expect(hasRoomPlayerNameCollision(existing, "guest_new", "   ", true)).toBe(false);
  });
});

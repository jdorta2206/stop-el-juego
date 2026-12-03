import express from "express";
import type { Request, Response } from "express";
import { describe, expect, it, vi } from "vitest";
import type { AddressInfo } from "node:net";
import { createDeleteAccountHandler } from "./accountDeletionRoute";

async function withHttpRoute(
  execute: (request: Request, response: Response, playerId: string) => Promise<unknown>,
  authenticatedPlayerId: string | null,
  test: (url: string, execute: ReturnType<typeof vi.fn>) => Promise<void>,
) {
  const app = express();
  app.use(express.json());
  const run = vi.fn(execute);
  app.post("/delete-account", createDeleteAccountHandler({
    readPlayerId: () => authenticatedPlayerId,
    isLoggedInId: (playerId) => playerId.startsWith("google_"),
    execute: run,
  }));
  const server = app.listen(0);
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const address = server.address() as AddressInfo;
  try {
    await test(`http://127.0.0.1:${address.port}/delete-account`, run);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => error ? reject(error) : resolve()),
    );
  }
}

describe("account deletion HTTP boundary", () => {
  it("returns 401 without invoking deletion when no session exists", async () => {
    await withHttpRoute(async (_req, res) => {
      res.json({ ok: true, deleted: true });
    }, null, async (url, execute) => {
      const response = await fetch(url, { method: "POST", headers: { Origin: new URL(url).origin } });
      expect(response.status).toBe(401);
      expect(await response.json()).toMatchObject({ error: "Authentication required" });
      expect(execute).not.toHaveBeenCalled();
    });
  });

  it("returns the simulated Google Play billing failure response", async () => {
    await withHttpRoute(async (_req, res) => {
      res.status(502).json({
        error: "No se pudo confirmar la cancelación de la renovación de Google Play. Tu cuenta no se ha eliminado.",
      });
    }, "google_test", async (url, execute) => {
      const response = await fetch(url, { method: "POST", headers: { Origin: new URL(url).origin } });
      expect(response.status).toBe(502);
      expect(await response.json()).toMatchObject({ error: expect.stringContaining("Google Play") });
      expect(execute).toHaveBeenCalledOnce();
      expect(execute).toHaveBeenCalledWith(expect.anything(), expect.anything(), "google_test");
    });
  });

  it("returns the simulated Stripe billing failure response", async () => {
    await withHttpRoute(async (_req, res) => {
      res.status(502).json({
        error: "No se pudo completar la cancelación de la suscripción. Tu cuenta no se ha eliminado.",
      });
    }, "google_test", async (url, execute) => {
      const response = await fetch(url, { method: "POST", headers: { Origin: new URL(url).origin } });
      expect(response.status).toBe(502);
      expect(await response.json()).toMatchObject({ error: expect.stringContaining("suscripción") });
      expect(execute).toHaveBeenCalledOnce();
    });
  });

  it("returns 200 only when the deletion operation reports completion", async () => {
    await withHttpRoute(async (_req, res, playerId) => {
      expect(playerId).toBe("google_test");
      res.status(200).json({ ok: true, deleted: true });
    }, "google_test", async (url, execute) => {
      const response = await fetch(url, { method: "POST", headers: { Origin: new URL(url).origin } });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ ok: true, deleted: true });
      expect(execute).toHaveBeenCalledOnce();
    });
  });

  it("rejects a cross-origin request before checking the session", async () => {
    await withHttpRoute(async (_req, res) => {
      res.json({ ok: true });
    }, "google_test", async (url, execute) => {
      const response = await fetch(url, {
        method: "POST",
        headers: { Origin: "https://attacker.example" },
      });
      expect(response.status).toBe(403);
      expect(execute).not.toHaveBeenCalled();
    });
  });
});

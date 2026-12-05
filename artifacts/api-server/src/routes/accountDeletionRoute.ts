import type { Request, Response, RequestHandler } from "express";

export interface DeleteAccountRouteDependencies {
  readPlayerId: (request: Request) => string | null;
  isLoggedInId: (playerId: string) => boolean;
  execute: (request: Request, response: Response, playerId: string) => Promise<unknown>;
}

/**
 * Shared HTTP boundary for account deletion. Keeping origin and authentication
 * checks here lets the route be exercised over real HTTP with isolated services.
 */
export function createDeleteAccountHandler(
  dependencies: DeleteAccountRouteDependencies,
): RequestHandler {
  return async (req, res) => {
    const host = req.headers.host;
    const origin = req.headers.origin;
    const referer = req.headers.referer;
    let sameOrigin = false;

    if (host && origin) {
      try {
        sameOrigin = new URL(origin).host === host;
      } catch {
        sameOrigin = false;
      }
    } else if (host && referer) {
      try {
        sameOrigin = new URL(referer).host === host;
      } catch {
        sameOrigin = false;
      }
    }

    if (!sameOrigin) {
      res.status(403).json({ error: "Solicitud de origen no válido" });
      return;
    }

    const playerId = dependencies.readPlayerId(req);
    if (!playerId || !dependencies.isLoggedInId(playerId)) {
      res.status(401).json({ error: "Authentication required" });
      return;
    }

    await dependencies.execute(req, res, playerId);
  };
}

import path from "path";
import { randomUUID } from "crypto";
import { existsSync } from "fs";
import express, { type Express } from "express";
import cors from "cors";
import cookieParser from "cookie-parser";
import router from "./routes";
import adminPanel from "./routes/admin";
import adminAnalytics from "./routes/adminAnalytics";
import adminHealth from "./routes/adminHealth";
import { WebhookHandlers } from "./webhookHandlers";
import { isStripeReady } from "./stripeClient";
import { generalLimiter } from "./middlewares/rateLimit";
import { db, indexesReady } from "@workspace/db";
import { sql } from "drizzle-orm";

// Production trigger: frontend/runtime stability fixes are deployed together with the API.
const app: Express = express();

app.set("trust proxy", 1);

app.use((req, res, next) => {
  // Always mint a server-owned correlation ID; never persist or echo an untrusted client header.
  const requestId = randomUUID();
  (req as express.Request & { stopRequestId?: string }).stopRequestId = requestId;
  res.setHeader("X-Request-Id", requestId);
  next();
});

// Baseline response hardening. Keep CSP out of this middleware because the
// frontend uses third-party OAuth, AdMob/TWA bridges and runtime assets whose
// exact policy is application-specific.
app.use((_req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  if (process.env.NODE_ENV === "production") {
    res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  }
  next();
});

// Railway health/readiness endpoint. Database bootstrap must complete before
// the instance is considered ready to receive API traffic.
app.get("/healthz", (_req, res) => {
  if (!indexesReady()) {
    res.setHeader("Retry-After", "2");
    return res.status(503).json({ status: "starting" });
  }
  return res.status(200).json({ status: "ok" });
});

// API routes remain available while non-blocking index maintenance runs.
// Endpoints that require newly-created schema objects keep their own readiness checks.

app.post(
  "/api/stripe/webhook",
  express.raw({ type: "application/json" }),
  async (req, res) => {
    const signature = req.headers["stripe-signature"];
    if (!signature) return res.status(400).json({ error: "Missing stripe-signature" });
    if (!isStripeReady()) {
      res.setHeader("Retry-After", "5");
      return res.status(503).json({ error: "Stripe is still initializing" });
    }
    try {
      const sig = Array.isArray(signature) ? signature[0] : signature;
      if (!Buffer.isBuffer(req.body)) {
        console.error("STRIPE WEBHOOK ERROR: req.body is not a Buffer — express.json() ran first");
        return res.status(500).json({ error: "Webhook processing error" });
      }
      await WebhookHandlers.processWebhook(req.body as Buffer, sig);
      return res.status(200).json({ received: true });
    } catch (error: any) {
      console.error("[stripe webhook] processing failed", JSON.stringify({
        requestId: (req as express.Request & { stopRequestId?: string }).stopRequestId ?? "unknown",
      }));
      return res.status(400).json({ error: "Webhook processing error" });
    }
  }
);

const CORS_ALLOWLIST = new Set<string>([
  "https://stop-el-juego.replit.app",
  "https://stopjuegodepalabras.com",
  "https://www.stopjuegodepalabras.com",
  process.env["APP_ORIGIN"] || "",
].filter(Boolean));

app.use(cors({
  origin: (origin, cb) => {
    if (!origin) return cb(null, true);
    if (CORS_ALLOWLIST.has(origin)) return cb(null, true);
    if (process.env.NODE_ENV !== "production") {
      try {
        const host = new URL(origin).hostname;
        if (host.endsWith(".replit.dev") || host.endsWith(".kirk.replit.dev")) return cb(null, true);
      } catch { /* malformed origin */ }
    }
    return cb(null, false);
  },
  credentials: true,
  exposedHeaders: ["X-Request-Id"],
}));
app.use(cookieParser());
app.use(express.json({ limit: "256kb" }));
app.use(express.urlencoded({ extended: true, limit: "64kb" }));

// Keep the API unavailable until schema/index bootstrap completes. Only the
// health/version endpoints and AdMob's self-initializing reward handshake may
// pass during this window; every other route could touch a table or index that
// ensureIndexes() has not finished preparing yet.
app.use("/api", (req, res, next) => {
  if (indexesReady()) return next();

  const path = req.path;
  const isBootstrapSafe =
    path === "/healthz" ||
    path === "/check-version" ||
    path === "/rewards/admob-ssv" ||
    path === "/rewards/admob-result" ||
    /^\/rewards\/admob-result\/[^/]+(?:\/consume)?$/.test(path);

  if (isBootstrapSafe) return next();
  res.setHeader("Retry-After", "2");
  return res.status(503).json({ error: "Service is starting", status: "starting" });
});

app.use("/api", generalLimiter);

// The auth cookie is SameSite=None because the TWA/OAuth bridge spans the
// canonical web origins. CORS only controls whether a browser may READ a
// response; it does not stop a cross-site HTML form from sending a credentialed
// state-changing request. Reject cross-origin browser mutations here to
// prevent CSRF. Requests without Origin remain allowed for native clients and
// server-to-server webhooks.
app.use("/api", (req, res, next) => {
  if (!["POST", "PUT", "PATCH", "DELETE"].includes(req.method)) return next();
  const origin = req.headers.origin;
  if (!origin || CORS_ALLOWLIST.has(origin)) return next();
  return res.status(403).json({ error: "Cross-origin request blocked" });
});

app.use("/api", router);
app.use("/test/analytics", adminAnalytics);
app.use("/test/health", adminHealth);

// The private panel reads production tables too; keep it behind the same
// bootstrap boundary while leaving its dedicated health/analytics diagnostics available.
app.use("/test", (req, res, next) => {
  if (indexesReady()) return next();
  res.setHeader("Retry-After", "2");
  return res.status(503).type("text").send("STOP diagnostics are starting; retry shortly.");
});

// Private analytics panel. Mounted directly so it cannot monkey-patch Express responses.
app.use("/test", adminPanel);

const MIN_APP_VERSION = "1.3.4.0";
const PLAY_STORE_URL = "https://play.google.com/store/apps/details?id=app.replit.stop_el_juego.twa";

function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map((n) => parseInt(n, 10) || 0);
  const pb = b.split(".").map((n) => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const da = pa[i] ?? 0;
    const dbv = pb[i] ?? 0;
    if (da !== dbv) return da < dbv ? -1 : 1;
  }
  return 0;
}

app.get('/api/check-version', (req, res) => {
  const version = req.query.v as string | undefined;
  if (!version) {
    res.json({ allowed: true });
    return;
  }
  const isAllowed = compareVersions(version, MIN_APP_VERSION) >= 0;
  res.json({
    allowed: isAllowed,
    updateUrl: isAllowed ? null : PLAY_STORE_URL,
    message: isAllowed ? null : "Tu versión de STOP es muy antigua. Actualiza desde Google Play para seguir jugando."
  });

});

if (process.env["SERVE_CLIENT"] === "1") {
  const clientDist = process.env["CLIENT_DIST_PATH"] || path.resolve(process.cwd(), "artifacts/api-server/dist/public");
  if (!existsSync(path.join(clientDist, "index.html"))) {
    console.warn(`[SERVE_CLIENT] index.html not found at ${clientDist} — the client build is missing or mislocated.`);
  }
  // AdMob requires app-ads.txt at the developer domain root.
  // Serve the publisher authorization directly so it does not depend on
  // the frontend build artifact being present in the Railway image.
  app.get("/app-ads.txt", (_req, res) => {
    res.type("text/plain");
    res.setHeader("Cache-Control", "public, max-age=3600");
    res.status(200).send("google.com, pub-4807272408824742, DIRECT, f08c47fec0942fa0\n");
  });

  app.get("/.well-known/assetlinks.json", (_req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.sendFile(path.join(clientDist, ".well-known", "assetlinks.json"), { dotfiles: "allow" }, (err) => {
      if (err && !res.headersSent) res.status(404).json({ error: "assetlinks.json not found" });
    });
  });
  app.use(express.static(clientDist, {
    dotfiles: "allow",
    index: false,
    setHeaders: (res, filePath) => {
      if (filePath.endsWith("index.html")) {
        res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
      } else {
        res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
      }
    },
  }));

  // Serve route-specific prerendered HTML before falling back to the SPA shell.
  // express.static uses index:false above, so without this step every deep URL
  // would receive the homepage even when its own dist/<route>/index.html exists.
  app.get(/^\/(?!api(?:\/|$)).*/, (req, res, next) => {
    const pathname = req.path;
    if (/\.(?:js|mjs|css|map|json|png|jpe?g|gif|svg|webp|ico|woff2?|ttf|wasm|webmanifest)$/i.test(pathname)) {
      return next();
    }

    const distRoot = path.resolve(clientDist);
    const routeDirectory = path.resolve(clientDist, `.${pathname}`);
    if (routeDirectory !== distRoot && !routeDirectory.startsWith(distRoot + path.sep)) {
      return next();
    }

    const routeIndex = path.join(routeDirectory, "index.html");
    if (!existsSync(routeIndex)) return next();

    res.sendFile(routeIndex, {
      headers: { "Cache-Control": "no-cache, no-store, must-revalidate" },
    }, (error) => {
      // sendFile has already completed the response on success. Only forward
      // an actual file error; calling next() on success triggers the SPA
      // fallback and attempts to send a second response.
      if (error && !res.headersSent) next(error);
    });
  });

  // SPA fallback: serve the app shell only for routes registered by the client.
  // Unknown document paths receive the same Spanish React 404 page, but with a
  // real HTTP 404 status so crawlers do not index them as valid pages.
  const knownClientPaths = new Set([
    "/", "/solo", "/multiplayer", "/streamers", "/en-vivo", "/ranking",
    "/privacidad", "/terminos", "/faq", "/privacy", "/terms", "/acerca",
    "/como-jugar", "/como-funciona", "/reto", "/imposible", "/impossible",
    "/amigos", "/estrategias", "/tienda", "/shop", "/torneo", "/season",
    "/logros", "/achievements", "/coleccion", "/collection", "/notificaciones",
    "/notifications", "/blog", "/eliminar-cuenta", "/delete-account",
    "/contacto", "/contact",
  ]);
  const isKnownClientRoute = (pathname: string) => {
    const normalized = pathname.replace(/\/+$/, "") || "/";
    return knownClientPaths.has(normalized) ||
      /^\/(?:room|live|overlay|player|torneo|blog)\/[^/]+$/.test(normalized);
  };

  app.get(/^\/(?!api(?:\/|$)).*/, (req, res, next) => {
    const pathname = req.path;
    if (/\.(?:js|mjs|css|map|json|png|jpe?g|gif|svg|webp|ico|woff2?|ttf|wasm|webmanifest)$/i.test(pathname)) {
      res.status(404).end();
      return;
    }

    const indexPath = path.join(clientDist, "index.html");
    const status = isKnownClientRoute(pathname) ? 200 : 404;
    res.status(status).sendFile(indexPath, {
      headers: { "Cache-Control": "no-cache, no-store, must-revalidate" },
    }, (error) => {
      if (error && !res.headersSent) next(error);
    });
  });
}

function safeServerDiagnosticText(value: unknown, max = 500): string {
  return String(value ?? "")
    .slice(0, max)
    .replace(/\bBearer\s+[A-Za-z0-9._~+\/-]+=*/gi, "Bearer [redactado]")
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, "[token redactado]")
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[email redactado]")
    .replace(/([?&](?:token|access_token|refresh_token|authorization|key|api_key|code)=)[^&#\s]*/gi, "$1[redactado]")
    .replace(/(token|password|authorization|cookie|secret|api[_-]?key)\s*[:=]\s*[^\s,;]+/gi, "$1=[redactado]")
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, "[ip redactada]")
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/gi, "[id redactado]");
}

app.use((err: any, req: express.Request, res: express.Response, _next: express.NextFunction) => {
  const requestId = (req as express.Request & { stopRequestId?: string }).stopRequestId ?? "unknown";
  const rawCode = String(err?.code ?? "");
  const safeCode = /^[A-Z0-9_]{1,40}$/i.test(rawCode) ? rawCode : "INTERNAL";
  console.error("[API ERROR]", JSON.stringify({
    requestId,
    method: req.method,
    path: req.path.slice(0, 160),
    status: Number(err?.statusCode ?? err?.status ?? 500),
    code: safeCode,
  }));
  const explicitPlatform = String(req.headers["x-client-platform"] ?? "").toLowerCase();
  const platform = String(req.headers["x-client-twa"] ?? "") === "1"
    ? "android"
    : ["web", "android", "ios"].includes(explicitPlatform) ? explicitPlatform : "web";
  const appVersion = String(req.headers["x-client-version"] ?? "").slice(0, 32) || null;
  const language = String(req.headers["accept-language"] ?? "").split(",")[0].slice(0, 16) || null;
  const metadata = JSON.stringify({
    requestId: (req as express.Request & { stopRequestId?: string }).stopRequestId ?? null,
    method: req.method,
    path: req.path.slice(0, 300),
    status: Number(err?.statusCode ?? err?.status ?? 500),
    message: safeServerDiagnosticText(err?.message ?? err),
    code: safeCode,
  }).slice(0, 4000);
  void db.execute(sql`
    INSERT INTO analytics_events (event_name, platform, app_version, language, metadata_json, trusted)
    VALUES ('api_error', ${platform}, ${appVersion}, ${language}, ${metadata}, TRUE)
  `).catch(() => {});
  if (res.headersSent) return;
  res.status(500).json({ error: "Internal server error" });
});

export default app;

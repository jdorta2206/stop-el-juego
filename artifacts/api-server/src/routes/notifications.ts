import { Router, type IRouter } from "express";
import { createHash } from "node:crypto";
import webpush from "web-push";
import { db } from "@workspace/db";
import { pushSubscriptionsTable, roomsTable } from "@workspace/db";
import { and, eq, isNull, like, not, or, sql } from "drizzle-orm";
import { sendPushToAllSubscribers } from "../lib/pushHelper";
import { inviteLimiter } from "../middlewares/rateLimit";
import { verifyClaimedIdentity } from "../lib/playerAuth";

const router: IRouter = Router();

function pushDiagnosticId(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 12);
}

const VAPID_PUBLIC  = process.env.VAPID_PUBLIC_KEY  || "";
const VAPID_PRIVATE = process.env.VAPID_PRIVATE_KEY || "";
const VAPID_EMAIL   = process.env.VAPID_EMAIL       || "mailto:dorynex@stopjuegodepalabras.com";

if (VAPID_PUBLIC && VAPID_PRIVATE) {
  webpush.setVapidDetails(VAPID_EMAIL, VAPID_PUBLIC, VAPID_PRIVATE);
}

// GET /api/notifications/vapid-public-key
router.get("/vapid-public-key", (_req, res) => {
  // Do not advertise a key unless the matching private key is also configured.
  // Otherwise clients can save subscriptions that this server can never deliver to.
  res.json({ key: VAPID_PUBLIC && VAPID_PRIVATE ? VAPID_PUBLIC : "" });
});

// GET /api/notifications/happy-hour?tzOffsetMinutes=120
// Returns the current Happy Hour state for a caller-supplied tz offset.
// Used by the client banner countdown when it wants the server's authoritative
// window (otherwise the hook computes locally to avoid the network hit).
router.get("/happy-hour", async (req, res) => {
  const raw = Number(req.query.tzOffsetMinutes);
  const tz = Number.isFinite(raw) && raw >= -14 * 60 && raw <= 14 * 60 ? Math.floor(raw) : 0;
  const { getHappyHourWindowUtcMs, HAPPY_HOUR_MULTIPLIER } = await import("../lib/happyHour");
  const win = getHappyHourWindowUtcMs(tz);
  res.json({ ...win, multiplier: HAPPY_HOUR_MULTIPLIER });
});

// POST /api/notifications/subscribe
// Accepts optional `hourLocal` (0-23) and `tzOffsetMinutes` (UTC offset as
// returned by `new Date().getTimezoneOffset() * -1`) so the daily reminder
// fires at the player's chosen local time instead of a global UTC hour.
// Falls back to (20:00, 0) if absent for back-compat with older clients.
router.post("/subscribe", async (req, res) => {
  if (!VAPID_PUBLIC || !VAPID_PRIVATE) {
    res.status(503).json({ error: "Push notifications are not configured" });
    return;
  }
  const { playerId, subscription, language, hourLocal, tzOffsetMinutes, timeZone: bodyTimeZone, origin: bodyOrigin } = req.body;
  if (!playerId || !subscription?.endpoint) {
    res.status(400).json({ error: "Missing playerId or subscription" });
    return;
  }

  // A push endpoint is bearer-like: whoever can register it will receive future
  // notifications for the stored playerId. Therefore a logged-in playerId must
  // be bound to the authenticated session; only the anonymous guest bucket may
  // be claimed without account authentication.
  if (playerId !== "anonymous" && !await verifyClaimedIdentity(req, String(playerId))) {
    res.status(403).json({ error: "Identity verification failed" });
    return;
  }

  const { endpoint, keys } = subscription;
  const { p256dh, auth } = keys || {};

  if (!p256dh || !auth) {
    res.status(400).json({ error: "Invalid subscription keys" });
    return;
  }

  // Clamp to safe ranges. Bad client data should never poison the row.
  const hasHourLocal = Number.isFinite(hourLocal) && hourLocal >= 0 && hourLocal <= 23;
  const hour = hasHourLocal ? Math.floor(hourLocal) : 20;
  const tz = Number.isFinite(tzOffsetMinutes) && tzOffsetMinutes >= -14 * 60 && tzOffsetMinutes <= 14 * 60
    ? Math.floor(tzOffsetMinutes) : 0;
  let timeZone: string | null = null;
  if (typeof bodyTimeZone === "string" && bodyTimeZone.trim()) {
    const candidate = bodyTimeZone.trim();
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: candidate }).format();
      timeZone = candidate;
    } catch {}
  }

  // Detectar origen del navegador para poder filtrar suscripciones duplicadas
  // entre stop-el-juego.replit.app y stopjuegodepalabras.com. Preferimos el
  // valor enviado explícitamente por el cliente; si no, lo deducimos de las
  // cabeceras estándar Origin/Referer.
  let origin: string | null = typeof bodyOrigin === "string" && bodyOrigin ? bodyOrigin : null;
  if (!origin) {
    const headerOrigin = (req.headers.origin as string | undefined) || "";
    if (headerOrigin) {
      origin = headerOrigin;
    } else {
      const referer = (req.headers.referer as string | undefined) || "";
      if (referer) {
        try { origin = new URL(referer).origin; } catch {}
      }
    }
  }

  // UPSERT con dos protecciones:
  //  1. No degradar identidad: si la fila ya tiene un player_id "real" (no
  //     "anonymous") y la nueva petición trae "anonymous" — caso típico de
  //     una request rezagada del backfill anónimo después de que el usuario
  //     ya hizo login — conservamos el id real. Evita que invitaciones y
  //     pushes dirigidos al usuario logueado se pierdan.
  //  2. Origin: si llega origin nuevo lo guardamos, si llega NULL respetamos
  //     el que ya hubiera.
  const runInsert = async (withOrigin: boolean) => {
    if (withOrigin) {
      await db.execute(sql`
        INSERT INTO push_subscriptions (
          player_id, endpoint, p256dh, auth, language,
          hour_local, tz_offset_minutes, time_zone, enabled, muted_until, origin
        )
        VALUES (
          ${playerId}, ${endpoint}, ${p256dh}, ${auth}, ${language || "es"},
          ${hour}, ${tz}, ${timeZone}, TRUE, 0, ${origin}
        )
        ON CONFLICT (endpoint) DO UPDATE
          SET player_id         = CASE
                                    WHEN EXCLUDED.player_id = 'anonymous'
                                     AND push_subscriptions.player_id <> 'anonymous'
                                    THEN push_subscriptions.player_id
                                    ELSE EXCLUDED.player_id
                                  END,
              language          = EXCLUDED.language,
              hour_local         = CASE
                                    WHEN ${hasHourLocal} THEN EXCLUDED.hour_local
                                    ELSE push_subscriptions.hour_local
                                  END,
              tz_offset_minutes = EXCLUDED.tz_offset_minutes,
              time_zone        = COALESCE(EXCLUDED.time_zone, push_subscriptions.time_zone),
              enabled           = TRUE,
              origin            = COALESCE(EXCLUDED.origin, push_subscriptions.origin)
      `);
    } else {
      // Fallback para el window de arranque en producción donde la columna
      // origin aún no ha sido creada por ensureIndexes(): la suscripción se
      // guarda sin origin y se backfilleará en la próxima visita.
      await db.execute(sql`
        INSERT INTO push_subscriptions (
          player_id, endpoint, p256dh, auth, language,
          hour_local, tz_offset_minutes, time_zone, enabled, muted_until
        )        VALUES (
          ${playerId}, ${endpoint}, ${p256dh}, ${auth}, ${language || "es"},
          ${hour}, ${tz}, ${timeZone}, TRUE, 0
        )
        ON CONFLICT (endpoint) DO UPDATE
          SET player_id         = CASE
                                    WHEN EXCLUDED.player_id = 'anonymous'
                                     AND push_subscriptions.player_id <> 'anonymous'
                                    THEN push_subscriptions.player_id
                                    ELSE EXCLUDED.player_id
                                  END,
              language          = EXCLUDED.language,
              hour_local         = CASE
                                    WHEN ${hasHourLocal} THEN EXCLUDED.hour_local
                                    ELSE push_subscriptions.hour_local
                                  END,
              tz_offset_minutes = EXCLUDED.tz_offset_minutes,
              enabled           = TRUE
      `);
    }
  };

  try {
    await runInsert(true);
    // Correlate registration and delivery without logging endpoint credentials or raw identity.
    console.info(`[push] subscription-saved player=${pushDiagnosticId(String(playerId))} endpoint=${pushDiagnosticId(String(endpoint))} origin=${(() => { try { return origin ? new URL(origin).host : "unknown"; } catch { return "invalid"; } })()}`);
    res.json({ ok: true });
  } catch (e: any) {
    // Si la columna origin aún no existe (race con ensureIndexes en cold
    // start), reintentar sin ella en vez de devolver 500 — así no perdemos
    // suscripciones durante los primeros segundos tras un deploy.
    if (/column .*origin.* does not exist/i.test(e?.message ?? "")) {
      try {
        await runInsert(false);
        console.info(`[push] subscription-saved player=${pushDiagnosticId(String(playerId))} endpoint=${pushDiagnosticId(String(endpoint))} origin=legacy-no-column`);
        res.json({ ok: true, note: "origin column not yet migrated" });
        return;
      } catch (e2: any) {
        console.error("Subscribe error (fallback):", e2.message);
        res.status(500).json({ error: "Failed to save subscription" });
        return;
      }
    }
    console.error("Subscribe error:", e.message);
    res.status(500).json({ error: "Failed to save subscription" });
  }
});

// GET /api/notifications/preferences?endpoint=...
// Returns the player-facing prefs for a single subscription. Used by the
// Settings UI to render the current toggle / time / mute state.
router.get("/preferences", async (req, res) => {
  const endpoint = String(req.query.endpoint || "").trim();
  const playerId = String(req.query.playerId || "").trim();
  if (!endpoint || !playerId) { res.status(400).json({ error: "Missing endpoint" }); return; }
  if (playerId !== "anonymous" && !await verifyClaimedIdentity(req, playerId)) {
    res.status(403).json({ error: "Identity verification failed" });
    return;
  }
  try {
    const rows = await db.select().from(pushSubscriptionsTable)
      .where(eq(pushSubscriptionsTable.endpoint, endpoint)).limit(1);
    const row = rows[0];
    if (!row || row.playerId !== playerId) { res.status(404).json({ error: "Not found" }); return; }
    res.json({
      enabled: row.enabled,
      hourLocal: row.hourLocal,
      tzOffsetMinutes: row.tzOffsetMinutes,
      mutedUntil: row.mutedUntil,
      language: row.language,
    });
  } catch (e: any) {
    console.error("[preferences GET]", e?.message);
    res.status(500).json({ error: "Failed" });
  }
});

// PATCH /api/notifications/preferences
// Partial update — only the fields present in the body are touched. Used
// for the toggle, the hour picker, and the "snooze 7 days" button.
router.patch("/preferences", async (req, res) => {
  const { endpoint, playerId, enabled, hourLocal, muteDays } = req.body || {};
  if (!endpoint || !playerId) { res.status(400).json({ error: "Missing endpoint or playerId" }); return; }

  const sets: string[] = [];
  const vals: unknown[] = [];
  let i = 1;

  if (typeof enabled === "boolean") {
    sets.push(`enabled = $${i++}`); vals.push(enabled);
  }
  if (typeof hourLocal === "number" && hourLocal >= 0 && hourLocal <= 23) {
    sets.push(`hour_local = $${i++}`); vals.push(Math.floor(hourLocal));
  }
  if (typeof muteDays === "number" && muteDays >= 0 && muteDays <= 30) {
    const until = muteDays === 0 ? 0 : Date.now() + muteDays * 86_400_000;
    sets.push(`muted_until = $${i++}`); vals.push(until);
  }
  if (sets.length === 0) { res.status(400).json({ error: "Nothing to update" }); return; }

  if (playerId !== "anonymous" && !await verifyClaimedIdentity(req, String(playerId))) {
    res.status(403).json({ error: "Identity verification failed" });
    return;
  }
  vals.push(endpoint, playerId);
  try {
    // Raw query — drizzle's dynamic update builder is awkward for partials
    // and the values are already type-checked above.
    const { pool } = await import("@workspace/db");
    const result = await pool.query(
      `UPDATE push_subscriptions SET ${sets.join(", ")} WHERE endpoint = ${i} AND player_id = ${i + 1} RETURNING enabled, hour_local, muted_until`,
      vals,
    );
    if (result.rowCount === 0) { res.status(404).json({ error: "Not found" }); return; }
    res.json({ ok: true, row: result.rows[0] });
  } catch (e: any) {
    console.error("[preferences PATCH]", e?.message);
    res.status(500).json({ error: "Failed" });
  }
});

// DELETE /api/notifications/unsubscribe
router.delete("/unsubscribe", async (req, res) => {
  const { endpoint, playerId } = req.body || {};
  if (!endpoint || !playerId) { res.status(400).json({ error: "Missing endpoint or playerId" }); return; }
  try {
    if (playerId !== "anonymous" && !await verifyClaimedIdentity(req, String(playerId))) {
      res.status(403).json({ error: "Identity verification failed" });
      return;
    }
    await db.delete(pushSubscriptionsTable).where(and(eq(pushSubscriptionsTable.endpoint, endpoint), eq(pushSubscriptionsTable.playerId, playerId)));    res.json({ ok: true });
  } catch {
    res.status(500).json({ error: "Failed" });
  }
});

// POST /api/notifications/send-daily  (called by cron or manual trigger)
router.post("/send-daily", async (req, res) => {
  // 🔒 Fail CLOSED: if no CRON_SECRET is configured, this endpoint is disabled
  // (was previously OPEN to the public when the secret was unset, letting anyone
  // blast a push to every subscriber). The in-process daily cron sends pushes
  // directly — it does NOT call this HTTP route — so closing it is safe.
  const secret = req.headers["x-cron-secret"];
  if (!process.env.CRON_SECRET || secret !== process.env.CRON_SECRET) {
    res.status(403).json({ error: "Forbidden" }); return;
  }
  if (!VAPID_PUBLIC || !VAPID_PRIVATE) {
    res.status(503).json({ error: "VAPID not configured" }); return;
  }

  const lang = (req.body?.language || "es") as string;

  const DAILY_MSGS: Record<string, { title: string; body: string }> = {
    es: { title: "🎯 Reto Diario STOP", body: "¡Tu reto de hoy está listo! ¿Puedes ganarle a la IA?" },
    en: { title: "🎯 Daily STOP Challenge", body: "Today's challenge is ready! Can you beat the AI?" },
    pt: { title: "🎯 Desafio Diário STOP", body: "O desafio de hoje está pronto! Consegues bater a IA?" },
    fr: { title: "🎯 Défi Quotidien STOP", body: "Le défi du jour est prêt ! Tu peux battre l'IA ?" },
  };
  const msg = DAILY_MSGS[lang] || DAILY_MSGS.es;

  const result = await sendPushToAllSubscribers(
    { ...msg, icon: "/images/icon-192.png", badge: "/images/badge-96.png", url: "/reto" },
    lang
  );

  res.json(result);
});

// POST /api/notifications/send-invite — notify a specific player (room invite)
router.post("/send-invite", inviteLimiter, async (req, res) => {
  const { senderPlayerId, targetPlayerId, fromName, roomCode, language } = req.body;
  if (!senderPlayerId || !targetPlayerId || !fromName || !roomCode) {
    res.status(400).json({ error: "Missing fields" }); return;
  }
  if (!await verifyClaimedIdentity(req, String(senderPlayerId))) {
    res.status(403).json({ error: "Identity verification failed" });
    return;
  }
  if (!VAPID_PUBLIC || !VAPID_PRIVATE) {
    res.status(503).json({ error: "VAPID not configured" }); return;
  }

  // The sender name is client-supplied (guests have no server-side name to look
  // up), so we can't fully prevent a spoofed display name — but we DO neutralise
  // it as an abuse vector: strip control chars/newlines and cap the length so it
  // can't be used to inject misleading multi-line content into the push payload.
  const safeFromName = String(fromName).replace(/[\r\n\u0000-\u001F\u007F]/g, " ").trim().slice(0, 40) || "Alguien";
  const safeRoomCode = String(roomCode).replace(/[^A-Za-z0-9]/g, "").slice(0, 12).toUpperCase();
  if (!safeRoomCode) { res.status(400).json({ error: "Invalid roomCode" }); return; }

  const roomRows = await db
    .select({ hostId: roomsTable.hostId })
    .from(roomsTable)
    .where(eq(roomsTable.roomCode, safeRoomCode))
    .limit(1);

  if (!roomRows.length || roomRows[0].hostId !== String(senderPlayerId)) {
    res.status(403).json({ error: "Not authorized to invite from this room" });
    return;
  }

  const lang = language || "es";
  const INVITE_MSGS: Record<string, { title: string; body: string }> = {
    es: { title: "🎮 ¡Te invitan a jugar STOP!", body: `${safeFromName} quiere jugar contigo. Sala: ${safeRoomCode}` },
    en: { title: "🎮 You're invited to STOP!", body: `${safeFromName} wants to play with you. Room: ${safeRoomCode}` },
    pt: { title: "🎮 Convidado para jogar STOP!", body: `${safeFromName} quer jogar contigo. Sala: ${safeRoomCode}` },
    fr: { title: "🎮 Invité à jouer à STOP !", body: `${safeFromName} veut jouer avec toi. Salle : ${safeRoomCode}` },
  };
  const msg = INVITE_MSGS[lang] || INVITE_MSGS.es;

  // Filtra suscripciones del dominio replit.app: solo enviamos invitaciones a
  // las del dominio canónico (stopjuegodepalabras.com) o a las legacy sin origin.
  const rows = await db.select().from(pushSubscriptionsTable)
    .where(and(
      eq(pushSubscriptionsTable.playerId, targetPlayerId),
      eq(pushSubscriptionsTable.enabled, true),
      sql`COALESCE(${pushSubscriptionsTable.mutedUntil}, 0) <= ${Date.now()}`,
      or(
        isNull(pushSubscriptionsTable.origin),
        not(like(pushSubscriptionsTable.origin, '%replit.app%')),
      ),
    ));

  let sent = 0;
  const toDelete: Array<Pick<typeof rows[number], "endpoint" | "p256dh" | "auth" | "playerId">> = [];
  await Promise.allSettled(rows.map(async (row) => {
    try {
      await webpush.sendNotification(
        { endpoint: row.endpoint, keys: { p256dh: row.p256dh, auth: row.auth } },
        JSON.stringify({ ...msg, icon: "/images/icon-192.png", badge: "/images/badge-96.png", url: `/multiplayer?room=${safeRoomCode}` })
      );
      sent++;
    } catch (e: any) {
      if (e?.statusCode === 404 || e?.statusCode === 410) {
        toDelete.push(row);
      } else {
        console.error(`[push] invite failed status=${e?.statusCode ?? "unknown"} target=${pushDiagnosticId(String(targetPlayerId))}`);
      }
    }
  }));

  for (const row of toDelete) {
    // Do not erase a fresh re-registration that reused the same endpoint while
    // this stale delivery was in flight.
    await db.delete(pushSubscriptionsTable)
      .where(and(
        eq(pushSubscriptionsTable.endpoint, row.endpoint),
        eq(pushSubscriptionsTable.p256dh, row.p256dh),
        eq(pushSubscriptionsTable.auth, row.auth),
        eq(pushSubscriptionsTable.playerId, row.playerId),
      ))
      .catch(() => {});
  }

  res.json({ sent });
});

export default router;
import { useState, useEffect, useRef } from "react";
import { Link } from "wouter";
import { Layout } from "@/components/Layout";
import { Button } from "@/components/ui";
import { Play, Users, Trophy, Share2, Facebook, Instagram, Crown, Swords, BookOpen, Flame, Calendar, Zap, Star, Medal, Gamepad2 } from "lucide-react";
import { motion, AnimatePresence } from "framer-motion";
import { shareText, getApiUrl, authHeaders } from "@/lib/utils";
import { PremiumModal } from "@/components/PremiumModal";
import { usePremium } from "@/lib/usePremium";
import { useFollows, useFriendsOnline } from "@/lib/useFollows";
import { usePlayer } from "@/hooks/use-player";
import { getDailyStatusRequestMode } from "@/lib/dailyStatusAuthGate";
import { useT } from "@/i18n/useT";
import { useDisplayStreak } from "@/hooks/useDisplayStreak";
import { useAchievements } from "@/hooks/useAchievements";
import { StreakCalendarModal } from "@/components/StreakCalendar";
import { FTUEWelcomeModal } from "@/components/FTUEWelcomeModal";
import { useFTUE } from "@/hooks/useFTUE";
import { AchievementToast } from "@/components/AchievementToast";
import { useProgression, getLeague } from "@/hooks/useProgression";
import { useSeason } from "@/hooks/useSeason";
import { useGetLeaderboard, useGetPlayerStats } from "@workspace/api-client-react";
import { PackSelector } from "@/components/PackSelector";
import { CustomPacksManager } from "@/components/CustomPacksManager";
import { useCustomPacks } from "@/lib/useCustomPacks";
import { BannerAd } from "@/components/AdSystem";
import { PLAY_STORE_URL } from "@/lib/playReview";
import { HalloweenBanner } from "@/components/HalloweenBanner";
import { HALLOWEEN_START, isHalloweenActive, isHalloweenModeEnabled, setHalloweenModeEnabled } from "@/lib/halloweenEvent";
import { useHalloweenProgress } from "@/hooks/useHalloweenProgress";
import { HalloweenHomeAtmosphere } from "@/components/HalloweenHomeAtmosphere";
import { getLastPlayGamesStatus, isAndroidTwa, requestPlayGamesSignIn, showPlayGamesAchievements } from "@/lib/twaPlayGamesBridge";
import { trackClientError, trackAnalyticsEvent } from "@/lib/analyticsClient";

const LOGO_URL = `${import.meta.env.BASE_URL}images/stop-logo.png`;
const HALLOWEEN_PREVIEW = import.meta.env.VITE_HALLOWEEN_PREVIEW === "true";

export default function Home() {
  useEffect(() => {
    const startedAt = performance.now();
    trackAnalyticsEvent("lobby_view", { metadata: { phase: "home_mount" } });
    const frame = window.requestAnimationFrame(() => {
      trackAnalyticsEvent("lobby_ready", {
        metadata: { phase: "home_first_frame", durationMs: Math.max(0, Math.round(performance.now() - startedAt)) },
      });
    });
    const onPageHide = () => trackAnalyticsEvent("lobby_page_exit", { metadata: { phase: "home_pagehide" } });
    window.addEventListener("pagehide", onPageHide);
    return () => {
      window.cancelAnimationFrame(frame);
      window.removeEventListener("pagehide", onPageHide);
    };
  }, []);

  const { player, isLoaded, authRestoreStatus } = usePlayer();
  const lobbyAuthStartedAtRef = useRef(performance.now());
  const lobbyAuthTelemetryRef = useRef<string>("");
  useEffect(() => {
    if (!isLoaded || authRestoreStatus === "pending") return;
    const result = !player ? "anonymous" : player.loginMethod === "guest" ? "guest" : "authenticated";
    const key = `${result}:${player?.loginMethod ?? "none"}`;
    if (lobbyAuthTelemetryRef.current === key) return;
    lobbyAuthTelemetryRef.current = key;
    trackAnalyticsEvent("lobby_auth_resolved", { metadata: { phase: "auth_restore_complete", result, loginMethod: player?.loginMethod ?? null, durationMs: Math.max(0, Math.round(performance.now() - lobbyAuthStartedAtRef.current)) } });
  }, [isLoaded, authRestoreStatus, player?.id, player?.loginMethod]);
  const { isPremium, loading: premiumLoading, error: premiumError } = usePremium(player?.id);
  const adsBlocked = isPremium || premiumLoading || !!premiumError;
  const { friends } = useFollows(player?.id);
  const friendsOnline = useFriendsOnline(player?.id, friends);
  const { t, lang } = useT();
  const { streak, playedToday } = useDisplayStreak();
  const streakAtRisk = streak.current > 0 && !playedToday;
  const { unlocked, newlyUnlocked, clearNewlyUnlocked, checkStreakMilestone } = useAchievements(player?.id);
  const [showStreakCalendar, setShowStreakCalendar] = useState(false);
  // Whether today's daily challenge was already played (same localStorage key
  // the DailyChallenge page uses), so the banner reflects the player's state.
  const [dailyDone, setDailyDone] = useState<boolean | null>(null);
  const [showDowntimeCompensation, setShowDowntimeCompensation] = useState(false);
  const [playGamesStatus, setPlayGamesStatus] = useState<{ ok: boolean; status: string } | null>(() => getLastPlayGamesStatus());
  const playGamesConnected = playGamesStatus?.ok === true && playGamesStatus.status === "authenticated";
  const playGamesConnecting = playGamesStatus?.status === "conectando" || playGamesStatus?.status === "sign_in_in_progress";
  const playGamesStatusMessages: Record<string, string> = {
    puente_no_disponible: "No se ha podido abrir el canal de conexión. Vuelve a intentarlo.",
    sin_respuesta: "Google Play Juegos no responde. Puedes volver a intentarlo.",
    sdk_unavailable: "Google Play Juegos no está disponible en este dispositivo.",
    sign_in_in_progress: "La conexión sigue en curso. Espera unos segundos.",
    sign_in_failed: "No se pudo conectar con Google Play Juegos.",
    sign_in_timeout: "Google Play Juegos ha tardado demasiado en responder.",
    not_authenticated: "Conecta tu cuenta para sincronizar tus logros.",
    unavailable: "Google Play Juegos no está disponible ahora mismo.",
  };
  const playGamesStatusText = playGamesConnected
    ? "¡Cuenta conectada! Tus logros se sincronizan con Google Play."
    : playGamesConnecting
      ? "Conectando con Google Play Juegos…"
      : playGamesStatus
        ? playGamesStatusMessages[playGamesStatus.status] ?? "Conecta tu cuenta para sincronizar tus logros."
        : "Comprobando conexión con Google Play Juegos…";
  const playGamesTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    const onPlayGamesStatus = (event: Event) => {
      const detail = (event as CustomEvent<{ ok: boolean; status: string }>).detail;
      if (detail && typeof detail.ok === "boolean") {
        if (playGamesTimeoutRef.current) clearTimeout(playGamesTimeoutRef.current);
        playGamesTimeoutRef.current = null;
        setPlayGamesStatus(detail);
      }
    };
    window.addEventListener("stop:play-games-status", onPlayGamesStatus);
    return () => {
      window.removeEventListener("stop:play-games-status", onPlayGamesStatus);
      if (playGamesTimeoutRef.current) clearTimeout(playGamesTimeoutRef.current);
    };
  }, []);

  // Apply the same bounded wait to automatic startup sign-in and manual retries.
  // Previously the timeout only ran after tapping the button, leaving the initial
  // "conectando" state forever when the native bridge never replied.
  useEffect(() => {
    if (playGamesTimeoutRef.current) {
      clearTimeout(playGamesTimeoutRef.current);
      playGamesTimeoutRef.current = null;
    }
    if (playGamesStatus?.status !== "conectando") return;
    playGamesTimeoutRef.current = setTimeout(() => {
      setPlayGamesStatus(current =>
        current?.status === "conectando"
          ? { ok: false, status: "sin_respuesta" }
          : current
      );
      playGamesTimeoutRef.current = null;
    }, 12000);
    return () => {
      if (playGamesTimeoutRef.current) {
        clearTimeout(playGamesTimeoutRef.current);
        playGamesTimeoutRef.current = null;
      }
    };
  }, [playGamesStatus?.status]);

  // One-time server-authoritative compensation for the recent service interruption.
  // The endpoint is idempotent, so revisiting Home cannot grant it twice.
  useEffect(() => {
    if (!player || player.loginMethod === "guest") return;
    const controller = new AbortController();
    fetch(`${getApiUrl()}/api/rewards/downtime-compensation`, {
      method: "POST",
      headers: { ...authHeaders() },
      credentials: "include",
      signal: controller.signal,
    })
      .then(r => r.ok ? r.json() : null)
      .then(data => {
        if (!controller.signal.aborted && data?.granted === true) setShowDowntimeCompensation(true);
      })
      .catch(() => { /* compensation is non-blocking */ });
    return () => controller.abort();
  }, [player?.id, player?.loginMethod]);

  useEffect(() => {
    setDailyDone(null);
    const controller = new AbortController();
    const timeZone = (() => {
      try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"; } catch { return "UTC"; }
    })();
    const today = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date());
    const localPlayed = (() => {
      try { return !!localStorage.getItem(`stop_daily_${today}_${lang}_${player?.id || "guest"}`); } catch { return false; }
    })();

    const requestMode = getDailyStatusRequestMode(player, authRestoreStatus);
    if (requestMode === "local") {
      setDailyDone(localPlayed);
      return;
    }
    if (requestMode === "wait") return;

    const dailyStatusStartedAt = performance.now();
    trackAnalyticsEvent("lobby_daily_status_started", { metadata: { endpoint: "/api/daily/status", method: "GET", phase: "daily_status_request" } });
    fetch(`${getApiUrl()}/api/daily/status?playerId=${encodeURIComponent(player.id)}&language=${encodeURIComponent(lang)}`, {
      headers: { ...authHeaders(), "X-Stop-Timezone": timeZone },
      credentials: "include",
      signal: controller.signal,
      cache: "no-store",
    })
      .then(r => {
        if (r.ok) return r.json();
        const error = new Error(`daily-status:${r.status}`) as Error & { status?: number; requestId?: string };
        error.status = r.status;
        error.requestId = r.headers.get("X-Request-Id") || undefined;
        throw error;
      })
      .then(d => {
        if (controller.signal.aborted) return;
        setDailyDone(!!d.played);
        trackAnalyticsEvent("lobby_daily_status_succeeded", { metadata: { endpoint: "/api/daily/status", durationMs: Math.max(0, Math.round(performance.now() - dailyStatusStartedAt)), phase: "daily_status_response" } });
      })
      .catch((error) => {
        if (controller.signal.aborted) return;
        setDailyDone(null);
        const status = error && typeof error === "object" && "status" in error ? Number((error as { status?: unknown }).status) : null;
        const requestId = error && typeof error === "object" && "requestId" in error ? String((error as { requestId?: unknown }).requestId ?? "") : "";
        trackClientError(error, null, { endpoint: "/api/daily/status", method: "GET", phase: "lobby_daily_status", status, requestId: requestId || null });
        trackAnalyticsEvent("lobby_daily_status_failed", { metadata: { endpoint: "/api/daily/status", status, requestId: requestId || null, durationMs: Math.max(0, Math.round(performance.now() - dailyStatusStartedAt)), phase: "daily_status_response" } });
        if (status === 408 || status === 504) trackAnalyticsEvent("lobby_api_timeout", { metadata: { endpoint: "/api/daily/status", status, requestId: requestId || null } });
        if (status === 401 || status === 403) trackAnalyticsEvent("lobby_auth_failed", { metadata: { endpoint: "/api/daily/status", status, requestId: requestId || null } });
      });
    return () => controller.abort();
  }, [player?.id, player?.loginMethod, lang, authRestoreStatus]);

  const ftue = useFTUE();
  const [showFTUEWelcome, setShowFTUEWelcome] = useState(false);
  const [ftueSkipError, setFtueSkipError] = useState("");
  const [halloweenModeEnabled, setHalloweenModeEnabledState] = useState(() => HALLOWEEN_PREVIEW ? true : isHalloweenModeEnabled());
  const [halloweenAudioStarted, setHalloweenAudioStarted] = useState(false);

  useEffect(() => {
    if (ftue.done) {
      setShowFTUEWelcome(false);
      setFtueSkipError("");
    }
  }, [ftue.done]);

  useEffect(() => {
    const onHalloweenAudioStarted = () => setHalloweenAudioStarted(true);
    window.addEventListener("halloween:audio-started", onHalloweenAudioStarted);
    return () => window.removeEventListener("halloween:audio-started", onHalloweenAudioStarted);
  }, []);
  const [showHalloweenAnnouncement, setShowHalloweenAnnouncement] = useState(false);
  const [halloweenCountdown, setHalloweenCountdown] = useState(() => {
    const target = new Date(HALLOWEEN_START);
    const remaining = Math.max(0, target.getTime() - Date.now());
    return {
      days: Math.floor(remaining / 86_400_000),
      hours: Math.floor((remaining % 86_400_000) / 3_600_000),
      minutes: Math.floor((remaining % 3_600_000) / 60_000),
      seconds: Math.floor((remaining % 60_000) / 1_000),
    };
  });
  const { data: halloweenProgressData } = useHalloweenProgress(player?.id);

  // Live local-time countdown; informational only and never gates gameplay.
  useEffect(() => {
    const update = () => {
      const target = new Date(HALLOWEEN_START);
      const remaining = Math.max(0, target.getTime() - Date.now());
      setHalloweenCountdown({
        days: Math.floor(remaining / 86_400_000),
        hours: Math.floor((remaining % 86_400_000) / 3_600_000),
        minutes: Math.floor((remaining % 3_600_000) / 60_000),
        seconds: Math.floor((remaining % 60_000) / 1_000),
      });
    };
    update();
    const timer = window.setInterval(update, 1_000);
    return () => window.clearInterval(timer);
  }, []);

  // Open the FTUE welcome modal once on first ever visit (after a tiny delay
  // so the home page can render its hero animation first).
  useEffect(() => {
    if (!ftue.isFirstVisit) return;
    const t = setTimeout(() => setShowFTUEWelcome(true), 600);
    return () => clearTimeout(t);
  }, [ftue.isFirstVisit]);

  // Deterministically evaluate streak milestones from local streak data on
  // every Home mount / streak change — independent of whether the player
  // opens the streak calendar modal. Idempotent: only fires once per crossing.
  useEffect(() => {
    if (streak.longest >= 3) checkStreakMilestone(streak.longest);
  }, [streak.longest, checkStreakMilestone]);
  const { level, xp, progress } = useProgression(player?.id);
  const league = getLeague(level);
  const { season, progress: seasonProgress } = useSeason(player?.id);
  const [showPremiumModal, setShowPremiumModal] = useState(false);
  const [showPacksManager, setShowPacksManager] = useState(false);
  const { packs: customPacks } = useCustomPacks(isPremium ? player?.id : null);
  const [invitedBy, setInvitedBy] = useState<string | null>(null);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: leaderboardData } = useGetLeaderboard({ limit: 3 }, { query: { staleTime: 60_000 } as any });
  const top3 = leaderboardData?.players?.slice(0, 3) ?? [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: myStats } = useGetPlayerStats(player?.id || "", { query: { enabled: !!player?.id && player?.loginMethod !== "guest", staleTime: 30_000 } as any });
  const myScore = myStats?.score;

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get("premium") === "success") {
      window.history.replaceState({}, "", window.location.pathname);
      setShowPremiumModal(true);
    }
    // Personalised invite banner — persist through OAuth redirect via sessionStorage
    const from = params.get("from");
    if (from) {
      const name = from;
      sessionStorage.setItem("stop_invited_by", name);
      window.history.replaceState({}, "", window.location.pathname);
      setInvitedBy(name);
    } else {
      const stored = sessionStorage.getItem("stop_invited_by");
      if (stored) {
        setInvitedBy(stored);
        sessionStorage.removeItem("stop_invited_by");
      }
    }
  }, []);

  const share = shareText(
    t.home.howToPlayText,
    "https://stopjuegodepalabras.com"
  );

  return (
    <Layout>
      <HalloweenHomeAtmosphere active={isHalloweenActive()} enabled={halloweenModeEnabled} />
      {!isHalloweenActive() && (halloweenCountdown.days > 0 || halloweenCountdown.hours > 0 || halloweenCountdown.minutes > 0 || halloweenCountdown.seconds > 0) && (
        <div className="mx-auto mb-4 w-full max-w-2xl px-4" role="status" aria-live="polite">
          <div
            className="rounded-2xl px-4 py-3 text-center shadow-lg"
            style={{
              background: "linear-gradient(135deg, rgba(60,10,20,.94), rgba(20,8,15,.96))",
              border: "1px solid rgba(248,113,113,.35)",
            }}
          >
            <p className="text-orange-300 text-[10px] font-black uppercase tracking-[0.2em]">🎃 Próximo evento especial</p>
            <p className="text-white font-black text-base mt-1">
              {halloweenCountdown.days > 0
                ? `Halloween comienza en ${halloweenCountdown.days}d ${String(halloweenCountdown.hours).padStart(2, "0")}h ${String(halloweenCountdown.minutes).padStart(2, "0")}m ${String(halloweenCountdown.seconds).padStart(2, "0")}s`
                : halloweenCountdown.hours > 0
                  ? `Halloween comienza en ${halloweenCountdown.hours}h ${String(halloweenCountdown.minutes).padStart(2, "0")}m ${String(halloweenCountdown.seconds).padStart(2, "0")}s`
                  : `Halloween comienza en ${halloweenCountdown.minutes}m ${String(halloweenCountdown.seconds).padStart(2, "0")}s`}
            </p>
            <p className="text-white/55 text-[11px] mt-1">15 de octubre · Sustos, ambientación de terror y recompensas especiales</p>
          </div>
        </div>
      )}

      {showHalloweenAnnouncement && isHalloweenActive() && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/75 px-4 backdrop-blur-sm">
          <motion.div
            initial={{ opacity: 0, scale: 0.9, y: 20 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            className="w-full max-w-sm rounded-3xl p-6 text-center shadow-2xl"
            style={{ background: "linear-gradient(145deg, #18070b, #3b1010 55%, #160817)", border: "2px solid rgba(248,113,113,.55)" }}
          >
            <div className="text-5xl mb-3">🎃</div>
            <p className="text-orange-300 text-xs font-black uppercase tracking-[0.2em]">Nuevo evento</p>
            <h2 className="text-white text-3xl font-black mt-1">HALLOWEEN</h2>
            <p className="text-white/75 text-sm mt-3">Sustos, ambientación de terror y recompensas especiales.</p>
            <p className="text-red-300 text-xs font-bold mt-2">15 de octubre → 2 de noviembre</p>
            <button
              type="button"
              onClick={() => {
                try { localStorage.setItem("stop_halloween_announcement_" + new Date().getUTCFullYear(), "1"); } catch {}
                setShowHalloweenAnnouncement(false);
              }}
              className="mt-5 w-full rounded-2xl bg-red-700 px-5 py-3 text-sm font-black text-white shadow-lg active:scale-95"
            >
              ¡ENTRAR AL EVENTO! 🎃
            </button>
          </motion.div>
        </div>
      )}

      {showDowntimeCompensation && (
        <div className="fixed inset-0 z-[120] flex items-center justify-center bg-black/75 px-4 backdrop-blur-sm" role="dialog" aria-modal="true" aria-labelledby="downtime-compensation-title">
          <motion.div
            initial={{ opacity: 0, scale: 0.88, y: 18 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            className="w-full max-w-sm rounded-3xl p-6 text-center shadow-2xl"
            style={{ background: "linear-gradient(145deg, #17102a, #2b163f 55%, #151021)", border: "2px solid rgba(249,168,37,.55)" }}
          >
            <div className="text-5xl mb-3">🎁</div>
            <p className="text-[#f9a825] text-xs font-black uppercase tracking-[0.2em]">Gracias por seguir ahí</p>
            <h2 id="downtime-compensation-title" className="text-white text-2xl font-black mt-1">Un regalo para ti</h2>
            <p className="text-white/75 text-sm mt-3">Sentimos la interrupción reciente. Hemos añadido a tu cuenta:</p>
            <div className="mt-4 space-y-2">
              <div className="rounded-2xl bg-black/25 border border-white/10 px-4 py-3 text-white font-black">🪙 500 monedas</div>
              <div className="rounded-2xl bg-black/25 border border-white/10 px-4 py-3 text-white font-black">🎁 Marco exclusivo «Gracias por Seguir»</div>
            </div>
            <button
              type="button"
              onClick={() => setShowDowntimeCompensation(false)}
              className="mt-5 w-full rounded-2xl bg-[#f9a825] px-5 py-3 text-sm font-black text-[#24120a] shadow-lg active:scale-95"
            >
              ¡Gracias! ❤️
            </button>
          </motion.div>
        </div>
      )}

      <FTUEWelcomeModal
        open={showFTUEWelcome}
        onClose={() => {
          setShowFTUEWelcome(false);
          ftue.dismissWelcome();
        }}
        onSkip={() => {
          setFtueSkipError("");
          if (!ftue.finishFTUE()) {
            setFtueSkipError(
              lang === "en" ? "The tutorial could not be skipped on this device. Check your browser storage settings and try again." :
              lang === "pt" ? "Não foi possível saltar o tutorial neste dispositivo. Verifica o armazenamento do navegador e tenta novamente." :
              lang === "fr" ? "Impossible de passer le tutoriel sur cet appareil. Vérifie le stockage du navigateur et réessaie." :
              "No se pudo guardar que has saltado el tutorial. Revisa el almacenamiento del navegador e inténtalo de nuevo."
            );
            return;
          }
          setShowFTUEWelcome(false);
          ftue.dismissWelcome();
        }}
        skipError={ftueSkipError}
      />

      {showPremiumModal && (
        <PremiumModal
          open={showPremiumModal}
          onClose={() => setShowPremiumModal(false)}
          playerId={player?.id || "guest"}
          playerName={player?.name || ""}
          isPremium={isPremium}
        />
      )}

      <div className="flex-1 flex flex-col items-center justify-center max-w-md mx-auto w-full space-y-7 py-6">
        <HalloweenBanner />

        {isHalloweenActive() && (
          <motion.div initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} className="w-full rounded-2xl px-4 py-3"
            style={{ background: halloweenModeEnabled ? "linear-gradient(135deg, rgba(127,29,29,.32), rgba(20,8,12,.72))" : "rgba(0,0,0,.24)", border: halloweenModeEnabled ? "2px solid rgba(220,38,38,.48)" : "1.5px solid rgba(255,255,255,.14)" }}>
            <div className="flex items-center gap-3">
              <div className="text-2xl flex-shrink-0">{halloweenModeEnabled ? "🎃" : "🕯️"}</div>
              <div className="flex-1 min-w-0">
                <p className="text-white font-black text-sm">Modo Halloween</p>
                <p className="text-white/55 text-[11px] leading-tight">{halloweenModeEnabled ? "Sustos, música y ambientación activados" : "STOP clásico: sin sustos ni música Halloween"}</p>
                {halloweenModeEnabled && !halloweenAudioStarted && (
                  <button
                    type="button"
                    onClick={() => window.dispatchEvent(new Event("halloween:activate-audio"))}
                    className="mt-2 rounded-lg border border-red-300/40 bg-black/35 px-2.5 py-1 text-[10px] font-black text-white/90"
                  >
                    🔊 Activar música de terror
                  </button>
                )}
              </div>
              <button type="button" aria-pressed={halloweenModeEnabled} onClick={() => { const next=!halloweenModeEnabled; setHalloweenModeEnabled(next); setHalloweenModeEnabledState(next); if (!next) setHalloweenAudioStarted(false); }} className="relative w-14 h-8 min-w-[3.5rem] rounded-full transition-colors flex-shrink-0 overflow-hidden" style={{ background: halloweenModeEnabled ? "#991b1b" : "rgba(255,255,255,.18)", border:"1px solid rgba(255,255,255,.2)" }}>
                <span className="absolute top-1 w-6 h-6 rounded-full bg-white shadow-md transition-transform" style={{ transform: halloweenModeEnabled ? "translateX(27px)" : "translateX(3px)" }} />
              </button>
            </div>
          </motion.div>
        )}

        {isHalloweenActive() && halloweenProgressData?.progress && (
          <motion.div initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }}
            className="w-full rounded-2xl px-4 py-3"
            style={{ background: "linear-gradient(135deg, rgba(20,8,12,.88), rgba(67,20,7,.62))", border: "1.5px solid rgba(248,113,113,.32)" }}>
            <div className="flex items-center justify-between mb-2">
              <div>
                <p className="text-white font-black text-sm">🎃 Progreso Halloween</p>
                <p className="text-white/50 text-[10px]">Edición {halloweenProgressData.year}</p>
              </div>
              <span className="text-amber-300 font-black text-xs">🪙 {halloweenProgressData.progress.coinsEarned}</span>
            </div>
            <div className="grid grid-cols-3 gap-2 text-center">
              <div className="rounded-xl bg-white/5 py-2"><p className="text-white font-black">{halloweenProgressData.progress.gamesCompleted}</p><p className="text-white/45 text-[9px] uppercase">Partidas</p></div>
              <div className="rounded-xl bg-white/5 py-2"><p className="text-white font-black">{halloweenProgressData.progress.scaresReceived}</p><p className="text-white/45 text-[9px] uppercase">Sustos</p></div>
              <div className="rounded-xl bg-white/5 py-2"><p className="text-white font-black">{halloweenProgressData.progress.scaresProvoked}</p><p className="text-white/45 text-[9px] uppercase">Provocados</p></div>
            </div>
          </motion.div>
        )}

        {/* Invite welcome banner */}
        <AnimatePresence>
          {invitedBy && (
            <motion.div
              initial={{ opacity: 0, y: -20, scale: 0.95 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: -20 }}
              className="w-full flex items-center gap-3 px-4 py-3 rounded-2xl"
              style={{
                background: "linear-gradient(135deg, rgba(249,168,37,0.15), rgba(249,168,37,0.05))",
                border: "1px solid rgba(249,168,37,0.4)",
              }}
            >
              <div className="text-2xl flex-shrink-0">🎮</div>
              <div className="flex-1 min-w-0">
                <p className="text-[#f9a825] font-black text-sm truncate">
                  <span className="text-white">{invitedBy}</span> te ha invitado a jugar
                </p>
                <p className="text-white/50 text-xs">¡Regístrate y acéptale el reto!</p>
              </div>
              <Link href="/multiplayer">
                <motion.button
                  whileHover={{ scale: 1.05 }}
                  whileTap={{ scale: 0.95 }}
                  className="flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-black flex-shrink-0"
                  style={{ background: "#f9a825", color: "#0d1757" }}
                >
                  <Swords size={12} /> Retar
                </motion.button>
              </Link>
            </motion.div>
          )}
        </AnimatePresence>

        {/* Logo */}
        <motion.div
          initial={{ scale: 0.4, opacity: 0, rotate: -20 }}
          animate={{ scale: 1, opacity: 1, rotate: 0 }}
          transition={{ type: "spring", bounce: 0.55, duration: 0.9 }}
          className="flex flex-col items-center gap-3"
        >
          <motion.img
            src={LOGO_URL}
            alt="STOP"
            className="w-36 h-36 md:w-44 md:h-44 rounded-full"
            style={{ boxShadow: "0 8px 40px rgba(0,0,0,0.4), 0 0 0 4px rgba(249,168,37,0.3)" }}
            animate={{ rotate: [0, 2, -2, 0] }}
            transition={{ repeat: Infinity, duration: 6, ease: "easeInOut" }}
          />
          <motion.p
            initial={{ opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: 0.5 }}
            className="text-xs font-black uppercase tracking-widest text-center"
            style={{ color: "hsl(6 90% 70%)", letterSpacing: "0.15em" }}
          >
            El juego que nadie supera
          </motion.p>
          {/* Level + League badges */}
          <motion.div
            initial={{ scale: 0, opacity: 0 }}
            animate={{ scale: 1, opacity: 1 }}
            transition={{ type: "spring", bounce: 0.6, delay: 0.35 }}
            className="flex items-center gap-2"
          >
            <div
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-full"
              style={{ background: "rgba(255,255,255,0.08)", border: "1px solid rgba(255,255,255,0.15)" }}
            >
              <Star className="w-3.5 h-3.5 text-[#f9a825]" fill="#f9a825" />
              <span className="text-white font-black text-xs">{t.home.level} {level}</span>
              <div className="w-16 h-1.5 rounded-full overflow-hidden" style={{ background: "rgba(255,255,255,0.1)" }}>
                <div
                  className="h-full rounded-full transition-all"
                  style={{ width: `${progress}%`, background: "linear-gradient(90deg, #f9a825, hsl(6 90% 55%))" }}
                />
              </div>
              <span className="text-white/40 text-xs">{xp}{t.home.xp}</span>
            </div>
            {/* League badge */}
            <motion.div
              whileHover={{ scale: 1.1 }}
              className="flex items-center gap-1 px-2.5 py-1.5 rounded-full font-black text-xs"
              style={{
                background: `${league.color}22`,
                border: `1px solid ${league.color}66`,
                color: league.color,
              }}
              title={`${t.home.yourLeague}: ${(t.home as Record<string,string>)[league.key] ?? league.key}`}
            >
              <span>{league.emoji}</span>
              <span>{(t.home as Record<string,string>)[league.key] ?? league.key}</span>
            </motion.div>
          </motion.div>

          {/* Streak badge — opens the visual streak calendar modal */}
          {streak.current > 0 && (
            <button
              type="button"
              onClick={() => setShowStreakCalendar(true)}
              className="bg-transparent border-0 p-0"
              aria-label={t.streak.label}
            >
              <motion.div
                initial={{ scale: 0, opacity: 0 }}
                animate={
                  streakAtRisk
                    ? { scale: 1, opacity: 1, boxShadow: ["0 0 0 rgba(220,38,38,0)", "0 0 18px rgba(220,38,38,0.55)", "0 0 0 rgba(220,38,38,0)"] }
                    : { scale: 1, opacity: 1 }
                }
                transition={
                  streakAtRisk
                    ? { boxShadow: { repeat: Infinity, duration: 1.6 }, default: { type: "spring", bounce: 0.6, delay: 0.4 } }
                    : { type: "spring", bounce: 0.6, delay: 0.4 }
                }
                className="flex items-center gap-2 px-4 py-2 rounded-full cursor-pointer"
                style={{
                  background: streakAtRisk
                    ? "linear-gradient(135deg, rgba(220,38,38,0.25), rgba(249,168,37,0.18))"
                    : streak.current >= 7
                      ? "linear-gradient(135deg, rgba(249,168,37,0.3), rgba(181,48,26,0.3))"
                      : "rgba(249,168,37,0.15)",
                  border: streakAtRisk
                    ? "1.5px solid rgba(220,38,38,0.7)"
                    : "1px solid rgba(249,168,37,0.5)",
                }}
              >
                <Flame className={`w-4 h-4 ${streakAtRisk ? "text-red-400" : "text-[#f9a825]"}`} />
                <span className={`font-black text-sm ${streakAtRisk ? "text-white" : "text-[#f9a825]"}`}>
                  {streak.current} {t.streak.days}
                </span>
                {streakAtRisk ? (
                  <span className="text-red-300 text-xs font-black uppercase tracking-wide">
                    ⚠️ Salva tu racha
                  </span>
                ) : streak.current === streak.longest && streak.current >= 3 ? (
                  <span className="text-white/60 text-xs">🏆 {t.streak.newRecord}</span>
                ) : (
                  <span className="text-white/60 text-xs">✓ Hoy</span>
                )}
              </motion.div>
            </button>
          )}
        </motion.div>

        {/* Streak calendar modal */}
        {player?.id && (
          <StreakCalendarModal
            open={showStreakCalendar}
            onClose={() => setShowStreakCalendar(false)}
            playerId={player.id}
            playerName={player.name ?? "Jugador"}
            onMilestoneReached={(_, current) => checkStreakMilestone(current)}
          />
        )}

        {/* Achievement toast (for streak milestone unlocks etc.) */}
        <AchievementToast
          achievement={newlyUnlocked}
          onDone={clearNewlyUnlocked}
          tAchievements={t.achievements as unknown as { [key: string]: string; new: string; xpBonus: string }}
        />

        {/* 🎯 Reto del Día — prominent daily-challenge entry, shown to everyone
            so the daily loop is the first thing players see when opening the app. */}
        <Link href="/reto">
          <motion.div
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: 0.1, type: "spring", bounce: 0.4 }}
            whileHover={{ scale: 1.02, y: -2 }}
            whileTap={{ scale: 0.98 }}
            className="relative w-full overflow-hidden rounded-2xl cursor-pointer"
            style={{
              background: "linear-gradient(135deg, #1a237e 0%, #4527a0 55%, #b5301a 100%)",
              border: "2px solid rgba(249,168,37,0.55)",
              boxShadow: "0 8px 30px rgba(0,0,0,0.35)",
            }}
            data-testid="daily-challenge-banner"
          >
            <span
              aria-hidden
              className="absolute inset-0 pointer-events-none"
              style={{ background: "radial-gradient(circle at 18% 20%, rgba(255,255,255,0.18), transparent 55%)" }}
            />
            <div className="relative flex items-center gap-3 px-4 py-4">
              <motion.div
                className="flex-shrink-0 w-12 h-12 rounded-2xl flex items-center justify-center text-2xl"
                style={{ background: "rgba(249,168,37,0.18)", border: "1px solid rgba(249,168,37,0.5)" }}
                animate={{ rotate: [0, -6, 6, 0] }}
                transition={{ repeat: Infinity, duration: 3.2, repeatDelay: 1 }}
              >
                🎯
              </motion.div>
              <div className="flex-1 min-w-0">
                <div className="flex items-center gap-2">
                  <p className="text-[10px] font-black uppercase tracking-widest text-[#f9a825]">
                    {t.daily.title}
                  </p>
                  {dailyDone === false && (
                    <span className="relative flex h-2 w-2" aria-hidden>
                      <span className="absolute inline-flex h-full w-full rounded-full bg-amber-400 opacity-75 animate-ping" />
                      <span className="relative inline-flex rounded-full h-2 w-2 bg-amber-400" />
                    </span>
                  )}
                </div>
                <p className="text-white font-black text-base leading-tight truncate">
                  {t.daily.subtitle}
                </p>
                <p className="text-white/55 text-[11px] leading-tight mt-0.5 truncate">
                  {t.daily.newChallenge}
                </p>
              </div>
              <div
                className="flex-shrink-0 px-3 py-2 rounded-xl font-black text-xs text-center whitespace-nowrap"
                style={
                  dailyDone === true
                    ? { background: "rgba(255,255,255,0.12)", color: "rgba(255,255,255,0.7)" }
                    : dailyDone === false
                      ? { background: "#f9a825", color: "#0d1757" }
                      : { background: "rgba(255,255,255,0.08)", color: "rgba(255,255,255,0.7)" }
                }
              >
                {dailyDone === true ? `${t.daily.played} ✓` : dailyDone === false ? `${t.daily.play} →` : t.daily.title}
              </div>
            </div>
          </motion.div>
        </Link>

        {/* 🎟️ Season Pass banner — only shown when there's a mission ready to claim */}
        {player && season && seasonProgress && seasonProgress.hasUnclaimedMissions && (
          <Link href="/season">
            <motion.div
              initial={{ opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              whileHover={{ scale: 1.01 }}
              whileTap={{ scale: 0.99 }}
              className="w-full px-4 py-3 rounded-2xl cursor-pointer"
              style={{
                background: `linear-gradient(135deg, ${season.theme?.color ?? "#f9a825"}26, rgba(13,23,87,0.5))`,
                border: `1.5px solid ${season.theme?.color ?? "#f9a825"}66`,
              }}
            >
              <div className="flex items-center gap-3">
                <div className="text-3xl flex-shrink-0">{season.theme?.emoji ?? "🎟️"}</div>
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2">
                    <p
                      className="text-[10px] font-black uppercase tracking-widest"
                      style={{ color: season.theme?.color ?? "#f9a825" }}
                    >
                      Temporada
                    </p>
                    {seasonProgress.hasUnclaimedMissions && (
                      <span
                        className="text-[9px] font-black uppercase tracking-wider px-1.5 py-0.5 rounded animate-pulse"
                        style={{ background: "#f9a825", color: "#0d1757" }}
                      >
                        ¡Reclama!
                      </span>
                    )}
                  </div>
                  <p className="text-white font-black text-sm truncate">
                    {season.theme?.name ?? "Season Pass"}
                  </p>
                  <div className="flex items-center gap-2 mt-1">
                    <div className="flex-1 h-1.5 rounded-full overflow-hidden" style={{ background: "rgba(0,0,0,0.3)" }}>
                      <div
                        className="h-full rounded-full"
                        style={{
                          width: `${Math.min(100, ((seasonProgress.xp % 100) / 100) * 100)}%`,
                          background: `linear-gradient(90deg, ${season.theme?.color ?? "#f9a825"}, #dc2626)`,
                        }}
                      />
                    </div>
                    <span className="text-white/70 text-[10px] font-mono">
                      Nv {seasonProgress.currentTier}/{seasonProgress.totalTiers}
                    </span>
                  </div>
                </div>
                <span className="text-white/60 font-black text-lg flex-shrink-0">→</span>
              </div>
            </motion.div>
          </Link>
        )}

        {/* 🔴 EN VIVO ahora — public streamer rooms */}
        <LiveRoomsSection />

        {/* 👥 Amigos jugando ahora — quick join. Empty-state CTA shows even
            when no friends are online so new users see the social layer
            exists and have a clear path to invite people (retention loop). */}
        {friendsOnline.length === 0 && (
          <Link href="/amigos">
            <motion.div
              initial={{ opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ delay: 0.12 }}
              className="w-full px-3 py-2.5 rounded-xl cursor-pointer"
              style={{ background: "rgba(255,255,255,0.04)", border: "1.5px dashed rgba(255,255,255,0.18)" }}
              data-testid="empty-friends-cta"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-bold text-white/70">
                  👥 Invita amigos y juega retos juntos
                </span>
                <span className="text-[10px] font-black text-amber-300 uppercase tracking-wide">
                  Añadir →
                </span>
              </div>
            </motion.div>
          </Link>
        )}
        {friendsOnline.length > 0 && (
          <motion.div
            initial={{ opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: 0.12 }}
            className="w-full px-3 py-2.5 rounded-xl"
            style={{ background: "rgba(34,197,94,0.10)", border: "1.5px solid rgba(34,197,94,0.45)" }}
          >
            <div className="flex items-center justify-between mb-1.5">
              <span className="text-xs font-black text-green-300 flex items-center gap-1.5">
                <span className="relative flex h-2 w-2">
                  <span className="absolute inline-flex h-full w-full rounded-full bg-green-400 opacity-75 animate-ping"></span>
                  <span className="relative inline-flex rounded-full h-2 w-2 bg-green-500"></span>
                </span>
                Amigos online · {friendsOnline.length}
              </span>
            </div>
            <div className="flex gap-2 overflow-x-auto pb-1">
              {friendsOnline.slice(0, 8).map((f) => {
                const inRoom = !!f.roomCode;
                const card = (
                  <div className="flex flex-col items-center gap-1 min-w-[58px] cursor-pointer group">
                    <div className="relative">
                      <div className="w-10 h-10 rounded-full flex items-center justify-center text-white font-bold text-sm shadow"
                        style={{ backgroundColor: f.avatarColor }}>
                        {f.name.charAt(0).toUpperCase()}
                      </div>
                      <span className={`absolute -bottom-0.5 -right-0.5 w-3 h-3 rounded-full border-2 border-[#1a1a2e] ${inRoom ? "bg-fuchsia-500 animate-pulse" : "bg-green-500"}`} />
                    </div>
                    <span className="text-[10px] font-bold text-white/90 truncate max-w-[58px]">{f.name}</span>
                    <span className={`text-[9px] font-black uppercase tracking-wide ${inRoom ? "text-fuchsia-300" : "text-green-300"}`}>
                      {inRoom ? "Jugando" : "Online"}
                    </span>
                  </div>
                );
                return inRoom ? (
                  <Link key={f.playerId} href={`/room/${f.roomCode}`} title={`Unirme a la sala de ${f.name}`}>
                    {card}
                  </Link>
                ) : (
                  <div key={f.playerId} title={`${f.name} está online`}>{card}</div>
                );
              })}
            </div>
          </motion.div>
        )}

        {/* Global challenge hook — shown when leaderboard has data */}
        {top3[0] && (
          <motion.div
            initial={{ opacity: 0, scale: 0.95 }}
            animate={{ opacity: 1, scale: 1 }}
            transition={{ delay: 0.15, type: "spring", bounce: 0.4 }}
          >
            <Link href="/ranking">
              <motion.div
                animate={{ boxShadow: ["0 0 0px rgba(181,48,26,0)", "0 0 18px rgba(181,48,26,0.45)", "0 0 0px rgba(181,48,26,0)"] }}
                transition={{ repeat: Infinity, duration: 2.4 }}
                className="w-full flex items-center justify-between px-4 py-2.5 rounded-xl cursor-pointer"
                style={{ background: "rgba(181,48,26,0.12)", border: "1.5px solid rgba(181,48,26,0.45)" }}
              >
                <div className="flex items-center gap-2">
                  <span className="text-lg">🔥</span>
                  <div>
                    <p className="text-[hsl(6_90%_70%)] font-black text-xs uppercase tracking-wide leading-tight">
                      {t.home.globalRecord ?? "Récord global"}
                    </p>
                    <p className="text-white font-black text-sm leading-tight">
                      {top3[0].totalScore?.toLocaleString() ?? 0} pts — {top3[0].playerName}
                    </p>
                  </div>
                </div>
                <p className="text-[hsl(6_90%_70%)] font-black text-xs text-right max-w-[110px] leading-tight">
                  {t.home.canYouBeat ?? "¿Puedes superarlo?"} →
                </p>
              </motion.div>
            </Link>
          </motion.div>
        )}

        {/* Category Pack Selector */}
        <motion.div
          initial={{ opacity: 0, y: 10 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.2 }}
          className="w-full"
        >
          <PackSelector
            isPremium={isPremium}
            onPremiumClick={() => setShowPremiumModal(true)}
            customPacks={customPacks}
            onManageCustomClick={() => setShowPacksManager(true)}
          />
        </motion.div>

        {/* Main buttons */}
        <motion.div
          initial={{ opacity: 0, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.25 }}
          className="w-full space-y-3"
        >
          {/* ⚡ HERO: JUGAR YA — auto-starts a quick match in 1 tap */}
          <Link href="/solo?mode=quick&auto=1">
            <motion.div
              whileHover={{ scale: 1.02, y: -2 }}
              whileTap={{ scale: 0.97 }}
              animate={{ boxShadow: [
                "0 6px 28px rgba(220,38,38,0.45)",
                "0 6px 38px rgba(249,168,37,0.65)",
                "0 6px 28px rgba(220,38,38,0.45)",
              ] }}
              transition={{ repeat: Infinity, duration: 1.8 }}
              className="relative w-full flex items-center justify-center gap-3 py-7 rounded-2xl font-black tracking-wide overflow-hidden"
              style={{
                background: "linear-gradient(135deg, #f9a825 0%, #dc2626 60%, #7c1d1d 100%)",
                color: "white",
                fontFamily: "'Baloo 2', sans-serif",
              }}
            >
              <motion.span
                className="absolute inset-0 pointer-events-none"
                style={{ background: "radial-gradient(circle at 30% 20%, rgba(255,255,255,0.25), transparent 60%)" }}
                animate={{ opacity: [0.4, 0.8, 0.4] }}
                transition={{ repeat: Infinity, duration: 2.2 }}
              />
              <Zap className="w-7 h-7 fill-white relative z-10" />
              <span className="text-3xl relative z-10" style={{ textShadow: "0 2px 8px rgba(0,0,0,0.4)" }}>
                ¡JUGAR YA!
              </span>
            </motion.div>
          </Link>

          {/* Play Games authentication runs silently at native startup; expose its state and a manual action here. */}
          {isAndroidTwa() && (
            <div className="w-full space-y-2 rounded-xl border border-amber-400/15 bg-black/15 p-3">
              <div className="flex items-center justify-center gap-2">
                <motion.div
                  animate={playGamesConnecting || !playGamesStatus
                    ? { rotate: [0, -8, 8, 0], scale: [1, 1.08, 1] }
                    : { rotate: 0, scale: 1 }}
                  transition={playGamesConnecting || !playGamesStatus
                    ? { duration: 1.2, repeat: Infinity, ease: "easeInOut" }
                    : { duration: 0.2 }}
                  className={`flex h-9 w-9 items-center justify-center rounded-xl ${playGamesConnected ? "bg-emerald-500/20 text-emerald-300" : "bg-white/10 text-white"}`}
                >
                  <Gamepad2 className="h-5 w-5" aria-hidden="true" />
                </motion.div>
                <span className="text-xs font-extrabold tracking-wide text-white/75">GOOGLE PLAY JUEGOS</span>
                {playGamesConnected && <span className="h-2 w-2 rounded-full bg-emerald-400" aria-label="Conectado" />}
                {(playGamesConnecting || !playGamesStatus) && (
                  <motion.span
                    className="h-2 w-2 rounded-full bg-amber-300"
                    animate={{ opacity: [0.25, 1, 0.25] }}
                    transition={{ duration: 1, repeat: Infinity }}
                    aria-hidden="true"
                  />
                )}
              </div>
              <p className={`text-center text-sm font-semibold ${playGamesConnected ? "text-emerald-300" : "text-white/80"}`} role="status" aria-live="polite">
                {playGamesStatusText}
              </p>
              {playGamesConnected ? (
                <button
                  type="button"
                  onClick={() => showPlayGamesAchievements()}
                  className="w-full rounded-lg border border-emerald-400/20 bg-emerald-500/10 px-3 py-2 text-sm font-bold text-emerald-100 active:scale-[0.99] transition-transform"
                >
                  Ver mis logros
                </button>
              ) : (
                <button
                  type="button"
                  disabled={playGamesConnecting}
                  onClick={() => {
                    setPlayGamesStatus({ ok: false, status: "conectando" });
                    const sent = requestPlayGamesSignIn();
                    if (!sent) setPlayGamesStatus({ ok: false, status: "puente_no_disponible" });
                  }}
                  className="w-full rounded-lg border border-white/15 bg-white/10 px-4 py-2 text-sm font-bold text-white/90 active:scale-[0.99] transition-transform disabled:cursor-wait disabled:opacity-60"
                >
                  {playGamesConnecting ? "Conectando…" : "Conectar a Google Play Juegos"}
                </button>
              )}
            </div>
          )}

          {/* Live stats chip — visible always, makes rank tangible */}
          {player && player.loginMethod !== "guest" && (
            <Link href="/ranking">
              <motion.div
                initial={{ opacity: 0, y: -4 }}
                animate={{ opacity: 1, y: 0 }}
                className="w-full flex items-center justify-around gap-2 py-2.5 px-4 rounded-xl cursor-pointer"
                style={{ background: "rgba(0,0,0,0.3)", border: "1px solid rgba(249,168,37,0.25)" }}
              >
                <div className="flex flex-col items-center min-w-0 flex-1">
                  <span className="text-[10px] text-white/50 uppercase font-bold tracking-wider">Top</span>
                  <span className="text-[#f9a825] font-black text-base leading-tight">
                    {myScore?.rank ? `#${myScore.rank}` : "—"}
                  </span>
                </div>
                <div className="w-px h-8 bg-white/10" />
                <div className="flex flex-col items-center min-w-0 flex-1">
                  <span className="text-[10px] text-white/50 uppercase font-bold tracking-wider">Victorias</span>
                  <span className="text-white font-black text-base leading-tight">{myScore?.wins ?? 0}</span>
                </div>
                <div className="w-px h-8 bg-white/10" />
                <div className="flex flex-col items-center min-w-0 flex-1">
                  <span className="text-[10px] text-white/50 uppercase font-bold tracking-wider">Partidas</span>
                  <span className="text-white font-black text-base leading-tight">{myScore?.gamesPlayed ?? 0}</span>
                </div>
              </motion.div>
            </Link>
          )}

          {/* Secondary: classic solo (with start screen, settings) */}
          <Link href="/solo">
            <motion.div
              whileHover={{ scale: 1.02, y: -2 }}
              whileTap={{ scale: 0.98 }}
              className="w-full flex items-center gap-4 px-5 py-3 rounded-2xl font-black tracking-wide"
              style={{
                background: "linear-gradient(135deg, rgba(26,35,126,0.55), rgba(40,53,147,0.45))",
                border: "1.5px solid rgba(255,255,255,0.12)",
                color: "white",
              }}
            >
              <div
                className="w-10 h-10 rounded-xl flex items-center justify-center flex-shrink-0"
                style={{ background: "linear-gradient(135deg, #1a237e, #283593)" }}
              >
                <Play className="w-5 h-5 fill-white text-white" />
              </div>
              <div className="flex-1">
                <p className="text-white font-black text-sm leading-tight">{t.home.soloVsAI}</p>
                <p className="text-white/50 text-xs font-bold">3 rondas · eventos · IA</p>
              </div>
              <span className="text-white/40 font-black text-lg">→</span>
            </motion.div>
          </Link>

          {/* 🎲 STOP Random — el juego corta cuando le da la gana */}
          <Link href="/solo?mode=random">
            <motion.div
              whileHover={{ scale: 1.02, y: -2 }}
              whileTap={{ scale: 0.98 }}
              className="w-full flex items-center gap-4 px-5 py-3.5 rounded-2xl font-black tracking-wide shadow-lg"
              style={{
                background: "linear-gradient(135deg, rgba(236,72,153,0.22), rgba(88,28,135,0.28))",
                border: "2px solid rgba(236,72,153,0.55)",
                color: "white",
              }}
            >
              <div
                className="w-10 h-10 rounded-xl flex items-center justify-center flex-shrink-0 text-xl"
                style={{ background: "linear-gradient(135deg, #ec4899, #7e22ce)" }}
              >
                🎲
              </div>
              <div className="flex-1">
                <p className="text-white font-black text-base leading-tight">STOP Random</p>
                <p className="text-white/60 text-xs font-bold">Tiempo oculto · corta cuando quiere</p>
              </div>
              <span className="text-pink-400 font-black text-lg">→</span>
            </motion.div>
          </Link>

          {/* Chaos mode button */}
          <Link href="/solo?mode=chaos">
            <motion.div
              whileHover={{ scale: 1.02, y: -2 }}
              whileTap={{ scale: 0.98 }}
              className="w-full flex items-center gap-4 px-5 py-3.5 rounded-2xl font-black tracking-wide shadow-lg"
              style={{
                background: "linear-gradient(135deg, rgba(139,92,246,0.2), rgba(59,7,100,0.25))",
                border: "2px solid rgba(139,92,246,0.5)",
                color: "white",
              }}
            >
              <div
                className="w-10 h-10 rounded-xl flex items-center justify-center flex-shrink-0 text-xl"
                style={{ background: "linear-gradient(135deg, #7c3aed, #4c1d95)" }}
              >
                🌀
              </div>
              <div className="flex-1">
                <p className="text-white font-black text-base leading-tight">{t.home.chaosMode}</p>
                <p className="text-white/55 text-xs font-bold">{t.home.chaosModeSubtitle}</p>
              </div>
              <span className="text-purple-400 font-black text-lg">→</span>
            </motion.div>
          </Link>

          <motion.button
            whileHover={{ scale: 1.02, y: -1 }}
            whileTap={{ scale: 0.98 }}
            onClick={() => setShowPremiumModal(true)}
            className="w-full flex items-center justify-center gap-2 py-3 rounded-2xl font-black text-base tracking-wide shadow-lg"
            style={
              isPremium
                ? { background: "rgba(249,168,37,0.18)", border: "2px solid rgba(249,168,37,0.5)", color: "#f9a825" }
                : { background: "rgba(249,168,37,0.12)", border: "2px solid rgba(249,168,37,0.3)", color: "#f9a825" }
            }
          >
            <Crown className="w-5 h-5" />
            {isPremium ? `⭐ ${t.premium.active}` : `${t.premium.title} — ${t.premium.features[0]}`}
          </motion.button>

          {/* Streamer directory — discover live public rooms */}
          <Link href="/streamers">
            <motion.div
              whileHover={{ scale: 1.02, y: -2 }}
              whileTap={{ scale: 0.98 }}
              className="w-full flex items-center gap-4 px-5 py-4 rounded-2xl cursor-pointer"
              style={{
                background: "linear-gradient(135deg, rgba(168,85,247,0.22), rgba(79,70,229,0.22))",
                border: "1.5px solid rgba(168,85,247,0.45)",
              }}
            >
              <div className="w-12 h-12 rounded-xl flex items-center justify-center flex-shrink-0 relative"
                style={{ background: "linear-gradient(135deg, #a855f7, #4f46e5)" }}>
                <span className="text-xl">📺</span>
                <span className="absolute -top-1 -right-1 flex h-3 w-3">
                  <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-red-400 opacity-75" />
                  <span className="relative inline-flex rounded-full h-3 w-3 bg-red-500 border-2 border-[#1a0f2e]" />
                </span>
              </div>
              <div className="flex-1 min-w-0">
                <p className="text-white font-black text-base">{(t as any).streamer?.homeCard ?? "En directo"}</p>
                <p className="text-white/55 text-xs">{(t as any).streamer?.homeCardSub ?? "Mira partidas de streamers en vivo"}</p>
              </div>
              <span className="text-purple-300 font-black text-lg">→</span>
            </motion.div>
          </Link>

          {/* Impossible Word — viral daily hook */}
          <Link href="/imposible">
            <motion.div
              whileHover={{ scale: 1.02, y: -2 }}
              whileTap={{ scale: 0.98 }}
              className="w-full flex items-center gap-4 px-5 py-4 rounded-2xl cursor-pointer"
              style={{
                background: "linear-gradient(135deg, rgba(220,38,38,0.28), rgba(124,45,18,0.28))",
                border: "2px solid rgba(239,68,68,0.55)",
                boxShadow: "0 6px 22px rgba(220,38,38,0.25)",
              }}
            >
              <div className="w-12 h-12 rounded-xl flex items-center justify-center flex-shrink-0 text-2xl"
                style={{ background: "linear-gradient(135deg, #ef4444, #7f1d1d)" }}>
                🔥
              </div>
              <div className="flex-1 min-w-0">
                <p className="text-white font-black text-base">{(t as any).impossible?.homeCard ?? "Palabra Imposible"}</p>
                <p className="text-white/65 text-xs">{(t as any).impossible?.homeCardSub ?? "¿Te atreves con el reto de hoy?"}</p>
              </div>
              <span className="text-[#fca5a5] font-black text-lg">→</span>
            </motion.div>
          </Link>

          {/* Daily Challenge card */}
          <Link href="/reto">
            <motion.div
              whileHover={{ scale: 1.02, y: -2 }}
              whileTap={{ scale: 0.98 }}
              className="w-full flex items-center gap-4 px-5 py-4 rounded-2xl cursor-pointer"
              style={{
                background: "linear-gradient(135deg, rgba(181,48,26,0.2), rgba(249,168,37,0.15))",
                border: "2px solid rgba(249,168,37,0.35)",
              }}
            >
              <div className="w-12 h-12 rounded-xl flex items-center justify-center flex-shrink-0"
                style={{ background: "linear-gradient(135deg, hsl(6 90% 55%), hsl(6 90% 40%))" }}>
                <Calendar className="w-6 h-6 text-white" />
              </div>
              <div className="flex-1 min-w-0">
                <p className="text-white font-black text-base">{t.daily.title}</p>
                <p className="text-white/55 text-xs">{t.daily.subtitle}</p>
              </div>
              <div className="flex items-center gap-1">
                {streak.current > 0 && (
                  <div className="flex items-center gap-1 bg-black/20 px-2 py-1 rounded-full mr-1">
                    <Flame className="w-3 h-3 text-[#f9a825]" />
                    <span className="text-[#f9a825] font-black text-xs">{streak.current}</span>
                  </div>
                )}
                <span className="text-[#f9a825] font-black text-lg">→</span>
              </div>
            </motion.div>
          </Link>

          <div className="grid grid-cols-2 gap-3">
            {[
              { href: "/season",     icon: <Star className="w-8 h-8 text-amber-400" />, label: "Pase de Temporada", highlight: true },
              { href: "/torneo",      icon: <Trophy className="w-8 h-8 text-amber-400" />, label: "Torneo", highlight: true },
              { href: "/multiplayer", icon: <Users className="w-8 h-8 text-[#f9a825]" />, label: t.home.multiplayer },
              { href: "/ranking",    icon: <Crown className="w-8 h-8 text-[#f9a825]" />, label: t.home.ranking },
              { href: "/logros",     icon: <Medal className="w-8 h-8 text-[#f9a825]" />, label: (t.achievements as any)?.title ?? "Logros" },
              { href: "/coleccion",  icon: <BookOpen className="w-8 h-8 text-[#f9a825]" />, label: (t as any).collection?.title ?? "Mi Colección" },
            ].map(item => (
              <Link key={item.href} href={item.href}>
                <motion.div
                  whileHover={{ scale: 1.03, y: -2 }}
                  whileTap={{ scale: 0.97 }}
                  className="flex flex-col items-center gap-2 py-5 rounded-2xl font-bold shadow-lg cursor-pointer"
                  style={{
                    background: item.highlight ? "linear-gradient(135deg, rgba(245,158,11,0.18), rgba(220,38,38,0.12))" : "rgba(0,0,0,0.25)",
                    border: item.highlight ? "2px solid rgba(245,158,11,0.45)" : "2px solid rgba(255,255,255,0.15)",
                    color: "white",
                    backdropFilter: "blur(8px)",
                  }}
                >
                  {item.icon}
                  <span className="text-xs font-black">{item.label}</span>
                </motion.div>
              </Link>
            ))}
          </div>
        </motion.div>

        {/* Mini Leaderboard */}
        {top3.length > 0 && (
          <motion.div
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: 0.4 }}
            className="w-full"
          >
            <Link href="/ranking">
              <div
                className="w-full rounded-2xl px-4 py-3 cursor-pointer hover:opacity-90 transition-opacity"
                style={{ background: "rgba(0,0,0,0.25)", border: "2px solid rgba(255,255,255,0.1)", backdropFilter: "blur(8px)" }}
              >
                <div className="flex items-center justify-between mb-2">
                  <div className="flex items-center gap-2">
                    <Trophy className="w-4 h-4 text-[#f9a825]" />
                    <span className="text-xs font-black text-[#f9a825] uppercase tracking-wide">{t.home.ranking}</span>
                  </div>
                  <span className="text-xs text-white/40">Ver todo →</span>
                </div>
                <div className="space-y-1.5">
                  {top3.map((p: any, i: number) => {
                    const medals = ["🥇", "🥈", "🥉"];
                    const isMe = p.playerId === player?.id;
                    return (
                      <div key={p.playerId} className="flex items-center gap-2">
                        <span className="text-base w-6 text-center">{medals[i]}</span>
                        <div
                          className="w-6 h-6 rounded-full flex items-center justify-center text-xs font-black flex-shrink-0"
                          style={{ background: p.avatarColor || "#b5301a" }}
                        >
                          {p.picture
                            ? <img src={p.picture} alt="" className="w-6 h-6 rounded-full object-cover" />
                            : (p.playerName?.[0] || "?").toUpperCase()
                          }
                        </div>
                        <span className={`text-sm font-bold flex-1 truncate ${isMe ? "text-[#f9a825]" : "text-white"}`}>
                          {isMe ? "⭐ " : ""}{p.playerName}
                        </span>
                        <span className="text-xs font-black text-white/60">{p.totalScore?.toLocaleString()} pts</span>
                      </div>
                    );
                  })}
                </div>
              </div>
            </Link>
          </motion.div>
        )}

        {/* Banner solo en navegador web (BannerAd se auto-oculta dentro del TWA). */}
        {!adsBlocked && <BannerAd className="my-4" isPremium={adsBlocked} />}

        {/* Share row */}
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          transition={{ delay: 0.5 }}
          className="flex items-center gap-3"
        >
          <span className="text-white/50 text-sm font-bold">{t.friends.challenge}:</span>

          <a href={share.whatsapp} target="_blank" rel="noopener noreferrer">
            <motion.div
              whileHover={{ scale: 1.15, y: -2 }}
              whileTap={{ scale: 0.92 }}
              className="w-10 h-10 rounded-full flex items-center justify-center shadow-md"
              style={{ background: "#25D366" }}
            >
              <svg viewBox="0 0 24 24" className="w-5 h-5 fill-white">
                <path d="M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347m-5.421 7.403h-.004a9.87 9.87 0 01-5.031-1.378l-.361-.214-3.741.982.998-3.648-.235-.374a9.86 9.86 0 01-1.51-5.26c.001-5.45 4.436-9.884 9.888-9.884 2.64 0 5.122 1.03 6.988 2.898a9.825 9.825 0 012.893 6.994c-.003 5.45-4.437 9.884-9.885 9.884m8.413-18.297A11.815 11.815 0 0012.05 0C5.495 0 .16 5.335.157 11.892c0 2.096.547 4.142 1.588 5.945L.057 24l6.305-1.654a11.882 11.882 0 005.683 1.448h.005c6.554 0 11.89-5.335 11.893-11.893a11.821 11.821 0 00-3.48-8.413z"/>
              </svg>
            </motion.div>
          </a>

          <a href={share.facebook} target="_blank" rel="noopener noreferrer">
            <motion.div
              whileHover={{ scale: 1.15, y: -2 }}
              whileTap={{ scale: 0.92 }}
              className="w-10 h-10 rounded-full flex items-center justify-center shadow-md"
              style={{ background: "#1877F2" }}
            >
              <Facebook className="w-5 h-5 text-white fill-white" />
            </motion.div>
          </a>

          <a href={share.instagram} target="_blank" rel="noopener noreferrer">
            <motion.div
              whileHover={{ scale: 1.15, y: -2 }}
              whileTap={{ scale: 0.92 }}
              className="w-10 h-10 rounded-full flex items-center justify-center shadow-md"
              style={{ background: "linear-gradient(45deg, #f09433, #e6683c, #dc2743, #cc2366, #bc1888)" }}
            >
              <Instagram className="w-5 h-5 text-white" />
            </motion.div>
          </a>

          <motion.button
            whileHover={{ scale: 1.15, y: -2 }}
            whileTap={{ scale: 0.92 }}
            onClick={() => share.native()}
            className="w-10 h-10 rounded-full flex items-center justify-center shadow-md"
            style={{ background: "rgba(255,255,255,0.15)", border: "1px solid rgba(255,255,255,0.2)" }}
          >
            <Share2 className="w-5 h-5 text-white" />
          </motion.button>
        </motion.div>

        {/* Footer con enlaces — necesario para que el crawler de AdSense
            descubra las páginas legales y de contenido (About, HowToPlay,
            Strategies, Privacy, Terms). */}
        <footer className="mt-10 pt-6 border-t border-white/10 text-center">
          {/* Botón Google Play — solo se muestra si NO está ya en la app instalada */}
          {typeof window !== "undefined" &&
            !window.matchMedia?.("(display-mode: standalone)").matches &&
            !window.matchMedia?.("(display-mode: fullscreen)").matches && (
              <div className="mb-6 flex justify-center">
                <a
                  href={PLAY_STORE_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-3 bg-black hover:bg-gray-900 text-white px-5 py-3 rounded-xl shadow-lg transition-all hover:scale-105"
                >
                  <svg viewBox="0 0 24 24" className="w-7 h-7" fill="currentColor">
                    <path d="M3.609 1.814L13.792 12 3.61 22.186a.996.996 0 01-.61-.92V2.734a1 1 0 01.609-.92zm10.89 10.893l2.302 2.302-10.937 6.333 8.635-8.635zm3.199-3.198l2.807 1.626a1 1 0 010 1.73l-2.808 1.626-2.491-2.491 2.492-2.491zM5.864 2.658L16.802 8.99l-2.302 2.302-8.636-8.634z"/>
                  </svg>
                  <div className="text-left leading-tight">
                    <div className="text-[10px] uppercase opacity-80">Disponible en</div>
                    <div className="text-base font-semibold">Google Play</div>
                  </div>
                </a>
              </div>
            )}
          <nav className="flex flex-wrap justify-center gap-x-5 gap-y-2 text-sm text-white/60">
            <Link href="/como-jugar" className="hover:text-[#f9a825] transition-colors">Cómo jugar</Link>
             <Link href="/como-funciona" className="hover:text-[#f9a825] transition-colors">Cómo funciona</Link>
            <Link href="/estrategias" className="hover:text-[#f9a825] transition-colors">Estrategias</Link>
            <Link href="/acerca" className="hover:text-[#f9a825] transition-colors">Acerca de</Link>
            <Link href="/privacidad" className="hover:text-[#f9a825] transition-colors">Privacidad</Link>
            <Link href="/terminos" className="hover:text-[#f9a825] transition-colors">Términos</Link>
            <Link href="/faq" className="hover:text-[#f9a825] transition-colors">FAQ</Link>
            <a href="mailto:dorynex@stopjuegodepalabras.com" className="hover:text-[#f9a825] transition-colors">Contacto</a>
          </nav>
          {/* Pequeña línea de contenido de valor para AdSense (no intrusiva) */}
          <p className="mt-3 text-xs text-white/30">
            Descubre más artículos y guías en nuestro <Link href="/blog" className="text-secondary hover:underline">blog</Link>.
          </p>
          <p className="mt-1 text-xs text-white/30">
            STOP — El Juego de Palabras · © 2026 Dorynex Studio
          </p>
        </footer>
      </div>
    </Layout>
  );
}

// 🔴 LiveRoomsSection — public spectator-friendly rooms currently in play
function LiveRoomsSection() {
  const [rooms, setRooms] = useState<any[]>([]);
  const abortRef = useRef<AbortController | null>(null);
  useEffect(() => {
    let stop = false;
    const fetchRooms = async () => {
      try {
        abortRef.current?.abort();
        const controller = new AbortController();
        abortRef.current = controller;
        const r = await fetch(`${getApiUrl()}/api/rooms/live`, { signal: controller.signal });
        if (!r.ok) return;
        const data = await r.json();
        if (!stop && !controller.signal.aborted) setRooms(data.rooms ?? []);
      } catch { /* ignore */ }
    };
    fetchRooms();
    const id = setInterval(fetchRooms, 30000);
    return () => { stop = true; clearInterval(id); abortRef.current?.abort(); };
  }, []);

  if (rooms.length === 0) return null;

  return (
    <motion.div
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      className="w-full px-3 py-2.5 rounded-xl"
      style={{ background: "rgba(239,68,68,0.08)", border: "1.5px solid rgba(239,68,68,0.45)" }}
    >
      <div className="flex items-center justify-between mb-1.5">
        <span className="text-xs font-black text-red-300 flex items-center gap-1.5">
          <span className="relative flex h-2 w-2">
            <span className="absolute inline-flex h-full w-full rounded-full bg-red-400 opacity-75 animate-ping"></span>
            <span className="relative inline-flex rounded-full h-2 w-2 bg-red-500"></span>
          </span>
          EN VIVO ahora · {rooms.length}
        </span>
      </div>
      <div className="flex gap-2 overflow-x-auto pb-1">
        {rooms.slice(0, 8).map((r) => (
          <Link key={r.roomCode} href={`/live/${r.roomCode}`}>
            <div className="min-w-[140px] px-3 py-2 rounded-lg bg-black/30 border border-white/10 hover:border-red-400/60 cursor-pointer transition">
              <div className="flex items-center justify-between mb-1">
                <span className="text-[9px] uppercase tracking-wider text-red-300/80 font-black">{r.gameMode}</span>
                <span className="text-[10px] text-amber-300 font-black">{r.currentLetter ?? "—"}</span>
              </div>
              <p className="text-white text-xs font-black truncate">{r.hostName}</p>
              <p className="text-white/50 text-[10px]">
                {r.playerCount} jug · R{r.currentRound}/{r.maxRounds}
              </p>
            </div>
          </Link>
        ))}
      </div>
    </motion.div>
  );
}

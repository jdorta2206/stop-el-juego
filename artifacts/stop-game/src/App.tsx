import { Switch, Route, Router as WouterRouter, useLocation } from "wouter";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, lazy, Suspense, type ComponentType } from "react";
import { MotionConfig } from "framer-motion";
import { Toaster } from "@/components/ui/toaster";
import { SplashScreen } from "@/components/SplashScreen";
import { PlayUpdateBanner } from "@/components/PlayUpdateBanner";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { ensureGuestSession, usePlayer } from "@/hooks/use-player";
import { claimStripePack } from "@/lib/worldCupPack";
import { notifyPlayGamesStartupReady } from "@/lib/twaPlayGamesBridge";
import { flushScoreOutbox, getScoreOutboxPlayerIds } from "@/lib/offlineGame";
import { getApiUrl, getSessionToken } from "@/lib/utils";
import Home from "@/pages/Home";
import SoloGame from "@/pages/SoloGame";
import Multiplayer from "@/pages/Multiplayer";
import Room from "@/pages/Room";
import Ranking from "@/pages/Ranking";
import NotFound from "@/pages/not-found";
import HowToPlay from "@/pages/HowToPlay";

// Recovery guards are reset only after React has successfully committed
// the requested route. A successful import alone is not enough: another
// pending lazy page may still fail and must retain its one-shot protection.
const CHUNK_RECOVERY_KEYS = [
  "stop_chunk_recovery_once",
  "stop_lazy_default_boundary_recovery_once",
] as const;

function lazyPage<T extends { default: ComponentType<any> }>(pageName: string, load: () => Promise<T>) {
  return lazy(async () => {
    let module: T;
    try {
      module = await load();
    } catch (cause) {
      const original = cause instanceof Error ? cause : new Error(String(cause ?? "Unknown import failure"));
      const error = new Error(`lazy-module-import-failed [page=${pageName}; cause=${original.message.slice(0, 240)}]`);
      Object.assign(error, {
        cause: original,
        diagnosticContext: {
          phase: "lazy_module_import",
          error_kind: "dynamic_import_failed",
          lazy_page: pageName,
        },
      });
      throw error;
    }
    if (!module?.default) {
      const exports = module && typeof module === "object" ? Object.keys(module).slice(0, 12) : [];
      const exportSummary = exports.join(",").slice(0, 160) || "(none)";
      // Keep page identity in the message itself as a durable fallback:
      // some React/WebView error wrappers may not preserve custom Error properties.
      const error = new Error(`lazy-module-missing-default [page=${pageName}; exports=${exportSummary}]`);
      Object.assign(error, {
        diagnosticContext: {
          phase: "lazy_module_resolution",
          error_kind: "missing_default_export",
          lazy_page: pageName,
          module_exports: exportSummary,
        },
      });
      throw error;
    }
    return module;
  });
}

const Privacy = lazyPage("Privacy", () => import("@/pages/Privacy"));
const Terms = lazyPage("Terms", () => import("@/pages/Terms"));
const FAQ = lazyPage("FAQ", () => import("@/pages/FAQ"));
const About = lazyPage("About", () => import("@/pages/About"));

const ComoFunciona = lazyPage("ComoFunciona", () => import("@/pages/ComoFunciona"));
const DailyChallenge = lazyPage("DailyChallenge", () => import("@/pages/DailyChallenge"));
const Impossible = lazyPage("Impossible", () => import("@/pages/Impossible"));
const Friends = lazyPage("Friends", () => import("@/pages/Friends"));
const Strategies = lazyPage("Strategies", () => import("@/pages/Strategies"));
const PlayerProfile = lazyPage("PlayerProfile", () => import("@/pages/PlayerProfile"));
const Tienda = lazyPage("Tienda", () => import("@/pages/Tienda"));
const Tournament = lazyPage("Tournament", () => import("@/pages/Tournament"));
const Live = lazyPage("Live", () => import("@/pages/Live"));
const StreamerDirectory = lazyPage("StreamerDirectory", () => import("@/pages/StreamerDirectory"));
const Overlay = lazyPage("Overlay", () => import("@/pages/Overlay"));
const DeleteAccount = lazyPage("DeleteAccount", () => import("@/pages/DeleteAccount"));
const SeasonPass = lazyPage("SeasonPass", () => import("@/pages/SeasonPass"));
const Achievements = lazyPage("Achievements", () => import("@/pages/Achievements"));
const Collection = lazyPage("Collection", () => import("@/pages/Collection"));
const Notifications = lazyPage("Notifications", () => import("@/pages/Notifications"));
const Blog = lazyPage("Blog", () => import("@/pages/Blog"));
const BlogPost = lazyPage("BlogPost", () => import("@/pages/BlogPost"));
const Contact = lazyPage("Contact", () => import("@/pages/Contact"));

const queryClient = new QueryClient({
  defaultOptions: {
    queries: { retry: false, refetchOnWindowFocus: false },
  },
});

function Router() {
  const [location] = useLocation();

  // Router's effect runs only after the selected route has rendered and
  // committed successfully. If a lazy import failed, ErrorBoundary prevents
  // this reset, preserving the one-reload guard and avoiding recovery loops.
  useEffect(() => {
    try {
      for (const key of CHUNK_RECOVERY_KEYS) sessionStorage.removeItem(key);
    } catch {
      // Recovery guards are best-effort in restricted browser storage.
    }
  }, [location]);

  useEffect(() => {
    const w = window as any;
    w.dataLayer = w.dataLayer || [];
    if (typeof w.gtag === "function") {
      w.gtag("event", "page_view", {
        page_path: location,
        page_title: document.title,
        page_location: window.location.href,
      });
    }
    w.dataLayer.push({
      event: "page_view",
      page_path: location,
      page_title: document.title,
      page_location: window.location.href,
    });
  }, [location]);

  return (
    <Switch>
      <Route path="/" component={Home} />
      <Route path="/solo" component={SoloGame} />
      <Route path="/multiplayer" component={Multiplayer} />
      <Route path="/room/:id" component={Room} />
      <Route path="/live/:code" component={Live} />
      <Route path="/streamers" component={StreamerDirectory} />
      <Route path="/en-vivo" component={StreamerDirectory} />
      <Route path="/overlay/:code" component={Overlay} />
      <Route path="/ranking" component={Ranking} />
      <Route path="/privacidad" component={Privacy} />
      <Route path="/terminos" component={Terms} />
      <Route path="/faq" component={FAQ} />
      <Route path="/privacy" component={Privacy} />
      <Route path="/terms" component={Terms} />
      <Route path="/acerca" component={About} />
      <Route path="/como-jugar" component={HowToPlay} />
      <Route path="/como-funciona" component={ComoFunciona} />
      <Route path="/reto" component={DailyChallenge} />
      <Route path="/imposible" component={Impossible} />
      <Route path="/impossible" component={Impossible} />
      <Route path="/amigos" component={Friends} />
      <Route path="/estrategias" component={Strategies} />
      <Route path="/player/:id" component={PlayerProfile} />
      <Route path="/tienda" component={Tienda} />
      <Route path="/shop" component={Tienda} />
      <Route path="/torneo" component={Tournament} />
      <Route path="/torneo/:code" component={Tournament} />
      <Route path="/season" component={SeasonPass} />
      <Route path="/logros" component={Achievements} />
      <Route path="/achievements" component={Achievements} />
      <Route path="/coleccion" component={Collection} />
      <Route path="/collection" component={Collection} />
      <Route path="/notificaciones" component={Notifications} />
      <Route path="/notifications" component={Notifications} />
      <Route path="/blog" component={Blog} />
      <Route path="/blog/:slug" component={BlogPost} />
      <Route path="/eliminar-cuenta" component={DeleteAccount} />
      <Route path="/delete-account" component={DeleteAccount} />
      <Route path="/contacto" component={Contact} />
      <Route path="/contact" component={Contact} />
      <Route component={NotFound} />
    </Switch>
  );
}

function ChunkRecoveryReset() {
  // A lazy route has committed successfully. The one-shot guards have done
  // their job and can be cleared so a later deployment can recover too.
  useEffect(() => {
    try {
      sessionStorage.removeItem("stop_chunk_recovery_once");
      sessionStorage.removeItem("stop_lazy_default_boundary_recovery_once");
    } catch {
      // Session storage may be unavailable in restricted browser contexts.
    }
  }, []);
  return null;
}

function PackClaimHandler() {
  const { player } = usePlayer();
  useEffect(() => {
    if (typeof window === "undefined") return;
    const params = new URLSearchParams(window.location.search);
    if (params.get("pack") !== "success") return;
    const playerId = player?.id;
    if (!playerId) return;

    const sessionId = params.get("session_id") || undefined;
    let cancelled = false;
    (async () => {
      try {
        const r = await claimStripePack({ playerId, sessionId });
        if (!cancelled && r.granted) {
          window.alert("¡Pack Mundial desbloqueado! Ya tienes todos los cosméticos del Mundial. ⚽");
        }
      } catch {
        // The claim is idempotent; keep the UI usable if the request fails.
      } finally {
        const url = new URL(window.location.href);
        url.searchParams.delete("pack");
        url.searchParams.delete("session_id");
        window.history.replaceState({}, "", url.toString());
      }
    })();
    return () => { cancelled = true; };
  }, [player?.id]);
  return null;
}

function ScoreOutboxHandler() {
  const { player } = usePlayer();

  useEffect(() => {
    let cancelled = false;
    let flushing = false;
    let retryRequested = false;
    const tryFlush = async () => {
      if (flushing) {
        // Preserve retry signals received while startup recovery is active.
        retryRequested = true;
        return;
      }
      if (typeof navigator !== "undefined" && navigator.onLine === false) return;
      if (!player?.id) return;
      flushing = true;
      try {
        // The outbox is partitioned by the identity of this tab, not by the
        // shared localStorage profile another tab may have changed via OAuth.
        let tabPlayerId = player.id;
        try { tabPlayerId = sessionStorage.getItem("stop_tab_player_id") || tabPlayerId; } catch {}
        const tabProfile = {
          id: tabPlayerId,
          loginMethod: tabPlayerId.startsWith("guest_") ? "guest" : player.loginMethod,
        };
        const signedPlayerId = await ensureGuestSession(tabProfile);
        if (cancelled || !signedPlayerId) return;
        const sessionToken = getSessionToken();
        if (!sessionToken || sessionToken.split(".")[0] !== signedPlayerId) return;
        await flushScoreOutbox(async (payload) => {
          const response = await fetch(getApiUrl() + "/api/ranking/scores", {
            method: "POST",
            headers: { "Content-Type": "application/json", "x-stop-token": sessionToken },
            credentials: "include",
            body: JSON.stringify(payload),
          });
          if (!response.ok) throw new Error("score-sync-" + response.status);
          return response.json();
        }, signedPlayerId);

        // A same-tab OAuth handoff can change the active identity while an
        // earlier guest score is waiting offline. Flush that queue only with
        // the guest token explicitly preserved for that exact identity.
        let queuedPlayerIds = getScoreOutboxPlayerIds();
        for (const queuedPlayerId of queuedPlayerIds) {
          if (!queuedPlayerId.startsWith("guest_") || queuedPlayerId === signedPlayerId) continue;
          let guestToken: string | null = null;
          try {
            guestToken = sessionStorage.getItem(`stop_guest_session_token_v1:${queuedPlayerId}`);
          } catch {}
          const parts = guestToken?.split(".") ?? [];
          const expiresAt = Number(parts[1]);
          if (parts.length !== 3 || parts[0] !== queuedPlayerId || !Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()) {
            continue;
          }
          await flushScoreOutbox(async (payload) => {
            const response = await fetch(getApiUrl() + "/api/ranking/scores", {
              method: "POST",
              headers: { "Content-Type": "application/json", "x-stop-token": guestToken! },
              credentials: "include",
              body: JSON.stringify(payload),
            });
            if (!response.ok) throw new Error("score-sync-" + response.status);
            return response.json();
          }, queuedPlayerId);
          queuedPlayerIds = getScoreOutboxPlayerIds();
          if (!queuedPlayerIds.includes(queuedPlayerId)) {
            try { sessionStorage.removeItem(`stop_guest_session_token_v1:${queuedPlayerId}`); } catch {}
          }
        }
      } finally {
        flushing = false;
        if (retryRequested && !cancelled) {
          retryRequested = false;
          // Coalesce events into one follow-up pass; the outbox enforces
          // retryAfter for failed submissions.
          void Promise.resolve().then(() => tryFlush()).catch(() => {});
        }
      }
    };
    const retry = () => { void tryFlush().catch(() => {}); };
    retry();
    window.addEventListener("online", retry);
    window.addEventListener("stop:guest-session-ready", retry);
    return () => {
      cancelled = true;
      window.removeEventListener("online", retry);
      window.removeEventListener("stop:guest-session-ready", retry);
    };
  }, [player?.id]);

  return null;
}

function App() {

  // Production prerender puts SEO HTML inside #root. Reveal it only after
  // React has committed the real application, preventing a raw-HTML flash.
  useLayoutEffect(() => {
    const root = document.getElementById("root");
    if (root) root.style.visibility = "visible";
  }, []);
  const lang = (localStorage.getItem("stop_lang") ?? "es") as string;

  useEffect(() => {
    const base = import.meta.env.BASE_URL.replace(/\/$/, "");
    const isAtHome = () => {
      const p = window.location.pathname.replace(base, "") || "/";
      return p === "/" || p === "";
    };
    try { window.history.pushState({ stopApp: true }, ""); } catch {}
    const onPop = () => {
      const open = document.body.dataset.modalOpen;
      if (open === "true") {
        try {
          document.body.dataset.modalOpen = "false";
          window.dispatchEvent(new CustomEvent("stop:back"));
          window.history.pushState({ stopApp: true }, "");
        } catch {}
        return;
      }
      if (!isAtHome()) {
        try {
          window.history.replaceState({ stopApp: true }, "", `${base}/`);
          window.dispatchEvent(new PopStateEvent("popstate"));
          window.history.pushState({ stopApp: true }, "");
        } catch {}
      }
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  return (
    <QueryClientProvider client={queryClient}>
      <MotionConfig reducedMotion="user">
        <ErrorBoundary>
          <PackClaimHandler />
          <ScoreOutboxHandler />
          <SplashScreen
            onDone={() => {
              // Let React remove the splash and paint the first game frame before
              // Android opens the Google Play Games welcome/authentication UI.
              requestAnimationFrame(() => requestAnimationFrame(() => {
                notifyPlayGamesStartupReady();
              }));
            }}
            lang={lang}
          />
          <WouterRouter base={import.meta.env.BASE_URL.replace(/\/$/, "")}>
              <Suspense fallback={
                <div
                  className="fixed inset-0 flex items-center justify-center pointer-events-none"
                  style={{ background: "#1a1a2e" }}
                  aria-label="Cargando"
                >
                  <div
                    className="w-12 h-12 rounded-full border-4 border-white/10 animate-spin"
                    style={{ borderTopColor: "#fbbf24" }}
                  />
                </div>
              }>
                <Router />
                <ChunkRecoveryReset />
              </Suspense>
          </WouterRouter>
          <PlayUpdateBanner />
          <Toaster />
        </ErrorBoundary>
      </MotionConfig>
    </QueryClientProvider>
  );
}

export default App;

import { trackAnalyticsEvent, trackTrustedGameStart } from "@/lib/analyticsClient";
import { ADMOB_ADS_ENABLED } from "@/lib/admobPolicy";
import { isLikelyPlayTwa } from "@/lib/playBilling";
import { useState, useEffect, useRef } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Link, useLocation } from "wouter";
import confetti from "canvas-confetti";
import { Layout } from "@/components/Layout";
import { Button, Card, Input, Progress } from "@/components/ui";
import { Roulette } from "@/components/Roulette";
import { getCategories, getAlphabet, getCurrentLang, getApiUrl, authHeaders, getSessionToken } from "@/lib/utils";
import { ensureOfflineBundle, validateRoundOffline, getAiWordOffline, getCachedOfflineBundle, enqueueScoreOutbox, flushScoreOutbox } from "@/lib/offlineGame";
import { getSelectedPackId, getPackCategories, getSafePackId, getPackById } from "@/data/categoryPacks";
import { useCustomPacks } from "@/lib/useCustomPacks";
import { validateRound, submitScore, useSubmitScore, type CategoryResult, type ValidateRoundResponse } from "@workspace/api-client-react";
import { ensureGuestSession, usePlayer } from "@/hooks/use-player";
import { motion, AnimatePresence } from "framer-motion";
import { RewardedAd, BannerAd } from "@/components/AdSystem";
import { isGameTimerPaused, resumeGameTimer } from "@/lib/timerPauseGuard";
import { ContextualPremiumPrompt } from "@/components/ContextualPremiumPrompt";
import { PremiumModal } from "@/components/PremiumModal";
import { ShareResultsModal } from "@/components/ShareResultsModal";
import { ClipGenerator } from "@/components/ClipGenerator";
import { recordExternalStat } from "@/hooks/useAchievements";
import { usePremium } from "@/lib/usePremium";
import { Tv2, Crown, Volume2, VolumeX, Zap, Star, Flame, Trophy } from "lucide-react";
import { useT } from "@/i18n/useT";
import { useTicker } from "@/hooks/useTicker";
import { useStreak } from "@/hooks/useStreak";
import { useProgression, calcXpFromResults } from "@/hooks/useProgression";
import { trackGuestGame } from "@/lib/guestStats";
import { useSound } from "@/hooks/useSound";
import { useToast } from "@/hooks/use-toast";
import { pickRandomPersonality, getAIComment, type AIPersonality } from "@/data/aiPersonalities";
import { useFTUE } from "@/hooks/useFTUE";
import { FirstVictoryCelebration } from "@/components/FirstVictoryCelebration";
import { InGameHelpGuide, type HelpStep } from "@/components/InGameHelpGuide";
import { useAchievements } from "@/hooks/useAchievements";
import { AchievementToast } from "@/components/AchievementToast";
import { useCollection } from "@/hooks/useCollection";
import { CollectionToast } from "@/components/CollectionToast";
import { drawPowerCard, POWER_CARDS, type PowerCardId } from "@/data/powerCards";
import { usePersonalBest } from "@/hooks/usePersonalBest";
import { useReviewPrompt, recordGamePlayed, recordScoreAndPercentile } from "@/hooks/useReviewPrompt";
import { maybeShowInterstitial, recordInterstitialGameCompleted } from "@/lib/interstitialAd";
import { ReviewPromptCard } from "@/components/ReviewPromptCard";
import { HalloweenBanner } from "@/components/HalloweenBanner";
import { HalloweenGameTheme } from "@/components/HalloweenGameTheme";
import { HalloweenAmbience } from "@/components/HalloweenAmbience";
import { applyHalloweenCategory, isHalloweenActive, isHalloweenPreview, isHalloweenModeEnabled, getHalloweenScare } from "@/lib/halloweenEvent";
import { HalloweenScareOverlay } from "@/components/HalloweenScare";
import type { HalloweenScare } from "@/lib/halloweenEvent";
import { reportHalloweenEvent } from "@/hooks/useHalloweenProgress";
import { preloadHalloweenScareAssets } from "@/lib/halloweenScareAssets";
import { preloadHalloweenScareAudio } from "@/lib/halloweenScareAudio";

function vibrate(pattern: number | number[]) {
  try { if (navigator.vibrate) navigator.vibrate(pattern); } catch {}
}

type GameState = "LOBBY" | "SPINNING" | "CARD_REVEAL" | "PLAYING" | "EVALUATING" | "JUDGING" | "RESULTS";

type SpecialReveal = { type: "oracle" | "steal" | "sabotage"; category: string; word: string; pts?: number } | null;

type BluffResult = { category: string; caught: boolean; scoreChange: number };
type AiBluffSetup = { category: string; wasActuallyBluffing: boolean };
type AiBluffReveal = { category: string; answer: string; wasActuallyBluffing: boolean; scoreChange: number };
type RandomEvent = "double_xp" | "easy_letter" | "speed" | "hidden_category" | "time_bomb" | null;

const ROUND_TIME = 60;
const QUICK_ROUND_TIME = 30;
const SPEED_ROUND_TIME = 20;
const CHAOS_ROUND_TIME = 45;
const MAX_ROUNDS = 3;
const EASY_LETTERS = ["A", "C", "E", "I", "L", "M", "P", "R", "S", "T"];
const REWARDED_ADS_DISABLED = !ADMOB_ADS_ENABLED || (
  import.meta.env.VITE_REWARDED_ADS_DISABLED === "1" && !isLikelyPlayTwa()
);

// Survives SoloGame remounts in this tab when both browser storage APIs fail.
let ftueGameHelpShownInPageSession = false;

function getCrazyCategory(t: any): string | null {
  if (!t.crazyCategories || t.crazyCategories.length === 0) return null;
  if (Math.random() > 0.3) return null; // 30% chance
  return t.crazyCategories[Math.floor(Math.random() * t.crazyCategories.length)];
}

function mixCrazyCategory(cats: string[], t: any): string[] {
  const crazy = getCrazyCategory(t);
  if (!crazy) return cats;
  const result = [...cats];
  const idx = Math.floor(Math.random() * result.length);
  result[idx] = crazy;
  return result;
}

function getTodayStr(): string {
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date());
  } catch {
    return new Intl.DateTimeFormat("en-CA", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date());
  }
}

type FtueGuideClaimStatus = "claimed" | "shown" | "busy" | "unavailable";

function openFtueGuideDatabase(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  return new Promise((resolve) => {
    let request: IDBOpenDBRequest;
    try { request = indexedDB.open("stop-ftue-coordination", 1); }
    catch { resolve(null); return; }
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains("markers")) request.result.createObjectStore("markers");
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => resolve(null);
    request.onblocked = () => resolve(null);
  });
}

async function claimFtueGuideInIndexedDb(token: string): Promise<FtueGuideClaimStatus> {
  const db = await openFtueGuideDatabase();
  if (!db) return "unavailable";
  return new Promise((resolve) => {
    let status: FtueGuideClaimStatus = "busy";
    try {
      const transaction = db.transaction("markers", "readwrite");
      const store = transaction.objectStore("markers");
      const request = store.get("game-help");
      request.onsuccess = () => {
        const current = request.result as { status?: string; token?: string; expiresAt?: number } | undefined;
        if (current?.status === "shown") status = "shown";
        else if (!current?.token || !current.expiresAt || current.expiresAt <= Date.now() || current.token === token) {
          status = "claimed";
          store.put({ status: "claimed", token, expiresAt: Date.now() + 15000 }, "game-help");
        }
      };
      transaction.oncomplete = () => { db.close(); resolve(status); };
      transaction.onerror = transaction.onabort = () => { db.close(); resolve("unavailable"); };
    } catch { db.close(); resolve("unavailable"); }
  });
}

async function markFtueGuideShownInIndexedDb(token?: string): Promise<void> {
  const db = await openFtueGuideDatabase();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const transaction = db.transaction("markers", "readwrite");
      const store = transaction.objectStore("markers");
      const request = store.get("game-help");
      request.onsuccess = () => {
        const current = request.result as { token?: string } | undefined;
        // A manually opened guide is also proof that onboarding was shown.
        // Mark it durably even if an automatic claim is racing in another tab.
        if (!token || current?.token === token) {
          store.put({ status: "shown", token: token ?? current?.token ?? "manual", expiresAt: 0 }, "game-help");
        }
      };
      transaction.oncomplete = () => { db.close(); resolve(); };
      transaction.onerror = transaction.onabort = () => { db.close(); resolve(); };
    } catch { db.close(); resolve(); }
  });
}

export default function SoloGame() {
  const { player, showAuth } = usePlayer();
  const guestSessionPlayerIdRef = useRef<string | null>(null);
  const guestSessionProfileIdRef = useRef<string | null>(null);
  const { isPremium, loading: premiumLoading, error: premiumError } = usePremium(player?.id);
  // Fail closed consistently across Solo, Home and Rooms: if Premium cannot be
  // verified, do not show rewarded or interstitial ads until the status is known.
  const adsBlocked = isPremium || premiumLoading || !!premiumError;
  const { streak: soloStreak, recordPlay } = useStreak(player?.id);
  const { t, lang } = useT();
  const { addXp, setXpFromServer, levelUpInfo, clearLevelUp } = useProgression(player?.id);
  const [, setLocation] = useLocation();
  const [gameState, setGameState] = useState<GameState>("LOBBY");
  const [currentLetter, setCurrentLetter] = useState<string>("");
  const [timeLeft, setTimeLeft] = useState(ROUND_TIME);
  const gameTimerPausedRef = useRef(false);
  const [responses, setResponses] = useState<Record<string, string>>({});
  const [round, setRound] = useState(1);
  const [totalScore, setTotalScore] = useState(0);
  const [aiTotalScore, setAiTotalScore] = useState(0);
  // null = closed, otherwise the type of reward being shown
  const [rewardedAdType, setRewardedAdType] = useState<null | "extraTime" | "hint" | "double">(null);
  const [rewardedUsed, setRewardedUsed] = useState(false);
  const [hintUsed, setHintUsed] = useState(false);
  const [doubleUsed, setDoubleUsed] = useState(false);
  const [hintReveal, setHintReveal] = useState<{ category: string; word: string } | null>(null);
  const pendingHintRef = useRef<{ category: string; word: string } | null>(null);
  const [showPremiumModal, setShowPremiumModal] = useState(false);
  const [showShareModal, setShowShareModal] = useState(false);
  const [showClipModal, setShowClipModal] = useState(false);
  const [lastXpGain, setLastXpGain] = useState(0);
  const { packs: customPacks, loading: customPacksLoading } = useCustomPacks(isPremium ? player?.id : null);
  // Set by the URL-param effect below when ?auto=1 is requested AND the
  // selected pack is a custom one — startGame() is deferred until the
  // packs hook finishes loading so the pack actually resolves.
  const pendingAutoStartRef = useRef(false);
  const packId = getSafePackId(getSelectedPackId(), isPremium, customPacks);
  const activePack = getPackById(packId, customPacks);

  // Daily / Quick / Chaos mode — read URL params once
  const urlParams = new URLSearchParams(window.location.search);
  const isDailyMode = urlParams.get("daily") === "true";
  const isQuickMode = urlParams.get("mode") === "quick";
  const isChaosMode = urlParams.get("mode") === "chaos";
  const isRandomMode = urlParams.get("mode") === "random";
  const packCats = () => packId === "classic" ? getCategories() : getPackCategories(packId, getCurrentLang(), customPacks);
  const [categories, setCategories] = useState<string[]>(() => applyHalloweenCategory(packCats(), lang, { enabled: packId === "classic" && !isDailyMode && !isQuickMode && !isChaosMode && !isRandomMode }));
  const [muted, setMuted] = useState(false);
  const [halloweenScareAfterglow, setHalloweenScareAfterglow] = useState(false);
  const [stopFlash, setStopFlash] = useState(false);
  // 🕵️ Espía / Robar respuesta — free: 1 uso/partida, premium: 2 usos/partida. -10 pts cada uso.
  // `spyUsesLeft` persists across rounds (per-game allowance).
  // `spyUsesThisRound` resets each round so the -10 cost is only applied in the round it was used.
  const [spyUsesLeft, setSpyUsesLeft] = useState(1);
  const [spyUsesThisRound, setSpyUsesThisRound] = useState(0);
  const [spyReveal, setSpyReveal] = useState<{ category: string; word: string } | null>(null);
  const [spyLoading, setSpyLoading] = useState(false);

  // Combo system
  const [combo, setCombo] = useState(0);
  // Insane mode — activates after 3 consecutive wins
  const [insaneMode, setInsaneMode] = useState(false);
  const [showInsaneBanner, setShowInsaneBanner] = useState(false);
  // Clip moment — fires when player beats their personal best
  const [showImpossibleBanner, setShowImpossibleBanner] = useState(false);
  // Random event for current round
  const [randomEvent, setRandomEvent] = useState<RandomEvent>(null);
  const [halloweenScare, setHalloweenScare] = useState<HalloweenScare | null>(null);
  const halloweenScareTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const halloweenScareRoundRef = useRef<number | null>(null);
  const halloweenAnswerScareTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const halloweenAnswerScareRoundRef = useRef<number | null>(null);

  // Never let an answer-triggered scare timer cross a round/state boundary.
  useEffect(() => {
    if (halloweenAnswerScareTimerRef.current) {
      clearTimeout(halloweenAnswerScareTimerRef.current);
      halloweenAnswerScareTimerRef.current = null;
    }
    halloweenAnswerScareRoundRef.current = null;
  }, [round, gameState]);
  // Round result announcement
  const [roundWon, setRoundWon] = useState<boolean | null>(null);

  // Preload Halloween assets while the lobby is visible so the scare never waits for network/decode.
  useEffect(() => {
    if (!isHalloweenActive() || !isHalloweenModeEnabled()) return;
    void preloadHalloweenScareAssets();
    preloadHalloweenScareAudio();
  }, [isDailyMode]);

  // First-Time User Experience: handicap the AI for the first 3 games to
  // guarantee an early win and a smoother onboarding. Read once on mount —
  // the values used in the round are captured per-game in `tutorialActive`.
  const ftue = useFTUE();
  const isTutorial = ftue.isInTutorial && !isDailyMode;
  const [showFirstWin, setShowFirstWin] = useState(false);
  const [lastWinXp, setLastWinXp] = useState(0);
  // Snapshot the tutorial flag at game start so a mid-game state change
  // (after recording the game) doesn't change the rules of the round.
  const [tutorialActive, setTutorialActive] = useState(isTutorial);
  const ftueStillActiveForResultsRef = useRef(isTutorial);
  const tutorialAiOriginalsRef = useRef<{ results: Record<string, { response: string; score: number }>; aiTotalScore: number } | null>(null);

  // A skip from another tab updates useFTUE through the storage event.
  // Remove the per-game tutorial handicap immediately when that happens.
  // Cross-tab completion is handled below, after all related state is declared.
  const [showInGameHelp, setShowInGameHelp] = useState(false);
  const [tutorialHelpStep, setTutorialHelpStep] = useState(0);
  const [activeHelpSteps, setActiveHelpSteps] = useState<HelpStep[]>([]);
  const helpGuideOpenRef = useRef(false);
  const guideShownThisSessionRef = useRef(false);
  const fallbackHelpChannelRef = useRef<BroadcastChannel | null>(null);
  const guideClaimTokenRef = useRef<string | null>(null);
  // Do not make first-game guidance wait for billing restoration: that would
  // consume the player's round time before the explanation appears.
  const premiumGuideStatusUnknown = premiumLoading;
  const showRewardHelp = isPremium || !REWARDED_ADS_DISABLED;
  const inGameHelpSteps: HelpStep[] = [
    {
      title: lang === "en" ? "Write your answers" : lang === "pt" ? "Escreve as tuas respostas" : lang === "fr" ? "Écris tes réponses" : "Escribe tus respuestas",
      body: lang === "en" ? "Fill each category with a word that starts with the letter shown above." : lang === "pt" ? "Preenche cada categoria com uma palavra que comece pela letra indicada." : lang === "fr" ? "Complète chaque catégorie avec un mot qui commence par la lettre affichée." : "Completa cada categoría con una palabra que empiece por la letra que aparece arriba.",
      target: "answers",
    },
    ...(!rewardedUsed && showRewardHelp ? [{
      title: lang === "en" ? "Need more time?" : lang === "pt" ? "Precisas de mais tempo?" : lang === "fr" ? "Besoin de plus de temps ?" : "¿Necesitas más tiempo?",
      body: premiumGuideStatusUnknown
        ? (lang === "en" ? "Open the extra-time control to see the option available for your account." : lang === "pt" ? "Abre o controlo de tempo extra para ver a opção disponível na tua conta." : lang === "fr" ? "Ouvre la commande de temps supplémentaire pour voir l'option disponible sur ton compte." : "Abre el control de tiempo extra para ver la opción disponible en tu cuenta.")
        : isPremium
          ? (lang === "en" ? "Use +20s to add 20 seconds. No ad is needed with Premium." : lang === "pt" ? "Usa +20s para ganhar 20 segundos. Com Premium não precisas de ver anúncios." : lang === "fr" ? "Utilise +20s pour ajouter 20 secondes. Aucune publicité n'est nécessaire avec Premium." : "Pulsa +20s para añadir 20 segundos. Con Premium no necesitas ver anuncios.")
          : (lang === "en" ? "Use +30s to get extra time by watching a rewarded ad." : lang === "pt" ? "Usa +30s para ganhar tempo vendo um anúncio recompensado." : lang === "fr" ? "Utilise +30s pour gagner du temps en regardant une publicité récompensée." : "Pulsa +30s para conseguir tiempo extra viendo un anuncio recompensado."),
      target: "time" as const,
    }] : []),
    ...(!hintUsed && showRewardHelp ? [{
      title: lang === "en" ? "A little help" : lang === "pt" ? "Uma pequena ajuda" : lang === "fr" ? "Un petit coup de pouce" : "Una pequeña ayuda",
      body: lang === "en" ? "Hint can suggest a word for an empty category. Leave at least one category blank first." : lang === "pt" ? "A pista pode sugerir uma palavra para uma categoria vazia. Deixa pelo menos uma categoria em branco." : lang === "fr" ? "L'indice peut proposer un mot pour une catégorie vide. Laisse d'abord une catégorie vide." : "La pista puede sugerirte una palabra para una categoría vacía. Deja al menos una categoría sin rellenar.",
      target: "hint" as const,
    }] : []),
    {
      title: lang === "en" ? "Press STOP when you're done" : lang === "pt" ? "Carrega em STOP quando terminares" : lang === "fr" ? "Appuie sur STOP quand tu as fini" : "Pulsa STOP cuando termines",
      body: lang === "en" ? "You can end the round before the timer reaches zero. Check your answers before stopping." : lang === "pt" ? "Podes terminar a ronda antes de o tempo acabar. Revê as respostas antes de parar." : lang === "fr" ? "Tu peux terminer la manche avant la fin du temps. Vérifie les réponses avant d'arrêter." : "Puedes terminar la ronda antes de que llegue a cero. Revisa las respuestas antes de parar.",
      target: "stop",
    },
  ];
  const openInGameHelp = () => {
    helpGuideOpenRef.current = true;
    setTutorialHelpStep(0);
    setActiveHelpSteps(inGameHelpSteps);
    setShowInGameHelp(true);
  };
  const closeInGameHelp = () => {
    helpGuideOpenRef.current = false;
    setShowInGameHelp(false);
  };

  useEffect(() => {
    if (gameState !== "PLAYING") {
      if (showInGameHelp) closeInGameHelp();
    }
  }, [gameState, showInGameHelp]);
  const advanceInGameHelp = () => {
    if (tutorialHelpStep >= activeHelpSteps.length - 1) closeInGameHelp();
    else setTutorialHelpStep((step) => step + 1);
  };

  // An IndexedDB read/write transaction elects one tab atomically. The shown
  // marker remains durable after that tab closes or the game component unmounts.
  useEffect(() => {
    if (gameState !== "PLAYING" || !isTutorial) return;
    let cancelled = false;
    let fallbackTimer: ReturnType<typeof setTimeout> | null = null;
    const showGuide = (claimToken: string) => {
      if (cancelled || guideShownThisSessionRef.current || ftueGameHelpShownInPageSession) return false;
      let guideWasSeen = false;
      try {
        guideWasSeen = localStorage.getItem("stop_ftue_game_help_seen") === "1";
      } catch {}
      // Check sessionStorage independently: localStorage may be readable but
      // unwritable, in which case the previous display was saved only per-tab.
      if (!guideWasSeen) {
        try {
          guideWasSeen = sessionStorage.getItem("stop_ftue_game_help_seen") === "1";
        } catch {}
      }
      if (guideWasSeen) {
        ftueGameHelpShownInPageSession = true;
        return false;
      }
      guideShownThisSessionRef.current = true;
      guideClaimTokenRef.current = claimToken;
      ftueGameHelpShownInPageSession = true;
      helpGuideOpenRef.current = true;
      setTutorialHelpStep(0);
      setActiveHelpSteps(inGameHelpSteps);
      setShowInGameHelp(true);
      return true;
    };
    const startBroadcastFallback = (token: string) => {
      if (cancelled) return;
      if (typeof BroadcastChannel === "undefined") {
        // With neither IndexedDB nor BroadcastChannel there is no safe way to
        // coordinate tabs. Keep automatic onboarding closed rather than show
        // duplicate guides; the manual "How to play?" entry point remains.
        return;
      }
      const claims = new Set([token]);
      try {
        if (!fallbackHelpChannelRef.current) {
          fallbackHelpChannelRef.current = new BroadcastChannel("stop-ftue-game-help");
        }
        // Refresh the handler for this election so incoming claims are added
        // to the current contender set, while keeping the channel itself alive.
        fallbackHelpChannelRef.current.onmessage = (event: MessageEvent) => {
          const data = event.data as { type?: string; token?: string } | null;
          if (data?.type === "claim" && typeof data.token === "string") claims.add(data.token);
          if (data?.type === "hello" && guideShownThisSessionRef.current) {
            fallbackHelpChannelRef.current?.postMessage({ type: "shown" });
          }
          if (data?.type === "shown") {
            guideShownThisSessionRef.current = true;
            ftueGameHelpShownInPageSession = true;
          }
        };
        // Keep the channel alive for this tab's lifetime so later tabs can
        // ask whether the guide has already been shown, even after a round ends.
        fallbackHelpChannelRef.current.postMessage({ type: "hello" });
        fallbackHelpChannelRef.current.postMessage({ type: "claim", token });
        // Give other simultaneously-starting tabs time to announce. All
        // contenders choose the same token; later tabs see the durable marker.
        fallbackTimer = setTimeout(() => {
          fallbackTimer = null;
          if (cancelled || guideShownThisSessionRef.current) return;
          let alreadySeen = false;
          try { alreadySeen = localStorage.getItem("stop_ftue_game_help_seen") === "1"; } catch {}
          if (alreadySeen || [...claims].sort()[0] !== token) return;
          if (showGuide(token)) fallbackHelpChannelRef.current?.postMessage({ type: "shown" });
        }, 250);
      } catch {
        fallbackHelpChannelRef.current?.close();
        fallbackHelpChannelRef.current = null;
        // Without a working cross-tab channel, automatic display could race
        // another tab. The player can still open the guide manually.
      }
    };

    const claimToken = Date.now() + "-" + Math.random().toString(36).slice(2);
    const startIndexedDbFallback = () => {
      let attempts = 0;
      const attemptClaim = async () => {
        if (cancelled) return;
        const status = await claimFtueGuideInIndexedDb(claimToken);
        if (cancelled) return;
        if (status === "shown") {
          guideShownThisSessionRef.current = true;
          ftueGameHelpShownInPageSession = true;
          return;
        }
        if (status === "claimed") {
          showGuide(claimToken);
          return;
        }
        if (status === "busy" && attempts++ < 30) {
          fallbackTimer = setTimeout(() => { fallbackTimer = null; void attemptClaim(); }, 500);
          return;
        }
        startBroadcastFallback(claimToken);
      };
      void attemptClaim();
    };

    // IndexedDB read/write transactions are the durable atomic fallback for
    // browsers without Web Locks and also cover later tabs after this tab closes.
    startIndexedDbFallback();

    return () => {
      cancelled = true;
      if (fallbackTimer) clearTimeout(fallbackTimer);
      // The BroadcastChannel intentionally survives round-state changes;
      // it is closed only when this SoloGame instance unmounts.
    };
  // Wait for Premium verification before capturing the available guide steps.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gameState, isTutorial, premiumLoading, isPremium, rewardedUsed, hintUsed, adsBlocked, lang]);

  useEffect(() => () => {
    fallbackHelpChannelRef.current?.close();
    fallbackHelpChannelRef.current = null;
  }, []);

  useEffect(() => {
    if (!showInGameHelp) return;
    helpGuideOpenRef.current = true;
    ftueGameHelpShownInPageSession = true;
    // Persist only after React has committed the guide to the UI.
    try { localStorage.setItem("stop_ftue_game_help_seen", "1"); }
    catch { try { sessionStorage.setItem("stop_ftue_game_help_seen", "1"); } catch {} }
    const claimToken = guideClaimTokenRef.current;
    void markFtueGuideShownInIndexedDb(claimToken ?? undefined);
    fallbackHelpChannelRef.current?.postMessage({ type: "shown" });
    return () => { helpGuideOpenRef.current = false; };
  }, [showInGameHelp]);
  const dailyLetter = urlParams.get("letter") || "";
  const dailyCategories = urlParams.get("cats")?.split(",").filter(Boolean) || [];

  const gameMode = isDailyMode ? "daily" : isQuickMode ? "quick" : isChaosMode ? "chaos" : isRandomMode ? "random" : "normal";
  // Telemetry-only: reaching the solo lobby is distinct from actually starting a game.
  useEffect(() => {
    trackAnalyticsEvent("game_lobby_view", { mode: gameMode, metadata: { surface: "solo_lobby" } });
  }, [gameMode]);
  const { best: personalBest, updateBest } = usePersonalBest(gameMode, player?.id);
  const reviewPrompt = useReviewPrompt();
  const reviewTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (reviewTimerRef.current) clearTimeout(reviewTimerRef.current); }, []);
  const [bestResult, setBestResult] = useState<{ isNew: boolean; diff: number } | null>(null);
  // Highest single-round score across the current game (resets on new game).
  // Used to track the `round_score` Season Pass missions accurately, instead
  // of using the cumulative `totalScore` which would over-award them.
  const [bestRoundScore, setBestRoundScore] = useState(0);

  // 🎲 STOP Random — pick a fresh secret end time each round (15–55s). Player never sees the timer.
  const [randomRoundTime, setRandomRoundTime] = useState<number>(() => 15 + Math.floor(Math.random() * 41));
  const baseRoundTime = isRandomMode ? randomRoundTime
    : isQuickMode ? QUICK_ROUND_TIME
    : isChaosMode ? CHAOS_ROUND_TIME
    : insaneMode ? QUICK_ROUND_TIME : ROUND_TIME;
  const effectiveRoundTime = (!isQuickMode && !isDailyMode && !isChaosMode && !isRandomMode && !insaneMode && randomEvent === "speed")
    ? SPEED_ROUND_TIME : baseRoundTime;
  // Tutorial: +50% extra time per round to reduce panic for first-timers.
  const roundTime = tutorialActive ? Math.round(effectiveRoundTime * 1.5) : effectiveRoundTime;
  const maxRounds = isDailyMode ? 1 : isQuickMode ? 1 : MAX_ROUNDS;

  // Remove only the unused tutorial bonus when another tab completes FTUE.
  // This preserves elapsed time and any extra seconds already earned.
  useEffect(() => {
    if (!ftue.done || !tutorialActive) return;
    const tutorialBonus = Math.max(0, roundTime - effectiveRoundTime);
    if (tutorialBonus > 0) setTimeLeft((remaining) => Math.max(0, remaining - tutorialBonus));
  }, [ftue.done, tutorialActive, roundTime, effectiveRoundTime]);

  // AI personality. The `isTutorial` flag in the personality picker forces
  // the friendly CHIP during the FTUE; once the tutorial ends, the
  // personality is re-picked at the start of each game so a long session
  // doesn't keep CHIP forever.
  const [aiPersonality, setAiPersonality] = useState<AIPersonality>(() =>
    pickRandomPersonality({ isTutorial }),
  );
  // Track whether THIS game is the player's very first ever game so we can
  // guarantee a win on it (FTUE “victoria garantizada”). Snapshotted at
  // startGame() to avoid recordTutorialGame() flipping it mid-match.
  const [isFirstEverGame, setIsFirstEverGame] = useState(false);
  const [aiComment, setAiComment] = useState<string | null>(null);

  // A skip in another tab must remove every tutorial-only benefit immediately.
  useEffect(() => {
    if (!ftue.done) return;
    setTutorialActive(false);
    setIsFirstEverGame(false);
    setAiPersonality(pickRandomPersonality({ isTutorial: false }));
    helpGuideOpenRef.current = false;
    setShowInGameHelp(false);
  }, [ftue.done]);

  // Achievements system
  const { newlyUnlocked, afterRound, clearNewlyUnlocked } = useAchievements(player?.id);
  const { lastDiscovered, recordRound, clearLastDiscovered } = useCollection(player?.id);

  // Hidden category index (for hidden_category event)
  const [hiddenCategoryIdx, setHiddenCategoryIdx] = useState<number | null>(null);

  // Bluff / Social Deception state
  const [bluffedCategories, setBluffedCategories] = useState<Set<string>>(new Set());
  const [aiBluffSetup, setAiBluffSetup] = useState<AiBluffSetup | null>(null);
  const [bluffResults, setBluffResults] = useState<BluffResult[]>([]);
  const [aiBluffReveal, setAiBluffReveal] = useState<AiBluffReveal | null>(null);
  const [playerJudgedAi, setPlayerJudgedAi] = useState<boolean | null>(null);
  const [judgingPhase, setJudgingPhase] = useState<"player_bluffs" | "ai_bluff">("player_bluffs");
  const [bluffBonusScore, setBluffBonusScore] = useState(0);

  // Power Cards state
  const [activeCard, setActiveCard] = useState<PowerCardId | null>(null);
  const [cardUsed, setCardUsed] = useState(false);
  const [sabotageCategory, setSabotageCategory] = useState<string | null>(null);
  const [selectingSabotage, setSelectingSabotage] = useState(false);
  const [specialReveal, setSpecialReveal] = useState<SpecialReveal>(null);
  const cardRevealTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Sound hook
  const sound = useSound(muted);
  const { toast } = useToast();

  // 📡 Offline awareness — true when the last validation/peek had to fall back
  // to the cached dictionary, OR the browser is reporting it's offline.
  // Drives a small "modo sin conexión" banner.
  const [isOffline, setIsOffline] = useState<boolean>(
    typeof navigator !== "undefined" && navigator.onLine === false,
  );
  useEffect(() => {
    const goOnline = () => setIsOffline(false);
    const goOffline = () => setIsOffline(true);
    window.addEventListener("online", goOnline);
    window.addEventListener("offline", goOffline);
    // Best-effort: ensure the offline bundle is cached for this language.
    ensureOfflineBundle();
    return () => {
      window.removeEventListener("online", goOnline);
      window.removeEventListener("offline", goOffline);
    };
  }, []);

  // 📡 Avisa al jugador la primera vez que entra en modo offline en esta
  // sesión. El banner discreto sigue ahí, pero un toast inicial explica qué
  // implica jugar sin conexión (las partidas siguen funcionando, pero la
  // puntuación se sube al ranking cuando vuelve internet). Solo una vez.
  const offlineNoticeShownRef = useRef(false);
  useEffect(() => {
    if (!isOffline) return;
    if (offlineNoticeShownRef.current) return;
    offlineNoticeShownRef.current = true;
    const title =
      lang === "en" ? "📡 You're playing offline" :
      lang === "pt" ? "📡 Estás a jogar sem ligação" :
      lang === "fr" ? "📡 Tu joues hors ligne" :
      "📡 Estás jugando sin conexión";
    const description =
      lang === "en" ? "Your games still work. Only server-verified rounds can be uploaded to the ranking." :
      lang === "pt" ? "As tuas partidas continuam a funcionar. Só as rondas verificadas pelo servidor entram no ranking." :
      lang === "fr" ? "Tes parties fonctionnent toujours. Seules les manches vérifiées par le serveur peuvent entrer au classement." :
      "Tus partidas siguen funcionando. Solo las rondas verificadas por el servidor pueden entrar en el ranking.";
    toast({ title, description });
  }, [isOffline, lang, toast]);

  // ✅ Cuando vuelve la conexión tras un episodio offline en esta sesión,
  // mostramos un toast breve para cerrar el bucle. Solo se dispara en la
  // transición true→false, y solo si antes hubo un aviso de offline en la
  // sesión (no en el arranque normal con red, ni al cambiar de idioma).
  const prevIsOfflineRef = useRef(isOffline);
  useEffect(() => {
    const wasOffline = prevIsOfflineRef.current;
    prevIsOfflineRef.current = isOffline;
    if (!(wasOffline && !isOffline)) return;
    if (!offlineNoticeShownRef.current) return;
    const title =
      lang === "en" ? "✅ You're back online!" :
      lang === "pt" ? "✅ Voltaste a estar online!" :
      lang === "fr" ? "✅ Tu es de nouveau en ligne !" :
      "✅ ¡Vuelves a estar online!";
    toast({ title });
  }, [isOffline, lang, toast]);

  // 🛰️ Drena la "outbox" de puntuaciones aparcadas mientras el jugador
  // estaba sin conexión: una vez al montar (cubre el "próximo arranque")
  // y cada vez que el navegador anuncie que vuelve la red.
  useEffect(() => {
    let cancelled = false;
    let flushing = false;
    let retryRequested = false;
    const tryFlush = async () => {
      if (flushing) {
        // An outbox-ready/online event can arrive while an earlier flush is
        // still checking the queue. Remember it so the newly enqueued score
        // gets another pass instead of waiting for an unrelated future event.
        retryRequested = true;
        return;
      }
      if (typeof navigator !== "undefined" && navigator.onLine === false) return;
      if (!player?.id) return;
      flushing = true;
      try {
        // Use this tab's identity, not the shared profile which another tab
        // may have changed through OAuth while this guest tab was offline.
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
        const res = await flushScoreOutbox(
          (payload) => submitScore(payload, { headers: { "x-stop-token": sessionToken } }),
          signedPlayerId,
        );
        if (cancelled) return;
        if (res.flushed > 0) {
          queryClient.invalidateQueries({ queryKey: ["/api/ranking/scores"] });
          const n = res.flushed;
          const msg =
            lang === "en" ? `${n} pending score${n > 1 ? "s" : ""} synced!` :
            lang === "pt" ? `${n} pontuação${n > 1 ? "ões" : ""} pendente${n > 1 ? "s" : ""} sincronizada${n > 1 ? "s" : ""}!` :
            lang === "fr" ? `${n} score${n > 1 ? "s" : ""} en attente synchronisé${n > 1 ? "s" : ""} !` :
            `¡${n} puntuación${n > 1 ? "es" : ""} pendiente${n > 1 ? "s" : ""} sincronizada${n > 1 ? "s" : ""}!`;
          toast({ title: "🛰️ " + msg });
        }
        if (res.recoveryRequired > 0) {
          let alreadyNotified = false;
          try {
            const noticeKey = `stop_outbox_recovery_notice:${signedPlayerId}`;
            alreadyNotified = sessionStorage.getItem(noticeKey) === "1";
            if (!alreadyNotified) sessionStorage.setItem(noticeKey, "1");
          } catch {}
          if (!alreadyNotified) {
            const recoveryMsg =
              lang === "en" ? `${res.recoveryRequired} offline score${res.recoveryRequired > 1 ? "s need" : " needs"} recovery. Kept on this device, but expired proof cannot qualify for the ranking.` :
              lang === "pt" ? `${res.recoveryRequired} pontuação(ões) offline precisa(m) de recuperação. Ficaram guardadas neste dispositivo, mas comprovantes expirados não permitem entrar no ranking.` :
              lang === "fr" ? `${res.recoveryRequired} score(s) hors ligne à récupérer. Conservé(s) sur cet appareil, mais une preuve expirée ne permet pas le classement.` :
              `${res.recoveryRequired} puntuación(es) sin conexión necesita(n) recuperación. Se conserva(n) en este dispositivo, pero un comprobante caducado impide incluirla(s) en el ranking.`;
            toast({ title: "⚠️ " + recoveryMsg });
          }
        }
      } finally {
        flushing = false;
        if (retryRequested && !cancelled) {
          retryRequested = false;
          // Run one coalesced follow-up pass after the active flush releases
          // its lock. flushScoreOutbox applies retryAfter to failed entries,
          // so this cannot create a tight loop on a transient server error.
          void Promise.resolve().then(() => tryFlush()).catch(() => {});
        }
      }
    };
    const handleRetry = () => { void tryFlush().catch(() => {}); };
    void tryFlush().catch(() => {});
    window.addEventListener("online", handleRetry);
    window.addEventListener("stop:guest-session-ready", handleRetry);
    window.addEventListener("stop:score-outbox-ready", handleRetry);
    return () => {
      cancelled = true;
      window.removeEventListener("online", handleRetry);
      window.removeEventListener("stop:guest-session-ready", handleRetry);
      window.removeEventListener("stop:score-outbox-ready", handleRetry);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [player?.id]);

  // Keep refs in sync with state so handleStop never reads stale closure values
  useEffect(() => { responsesRef.current = responses; }, [responses]);
  useEffect(() => { categoriesRef.current = categories; }, [categories]);
  useEffect(() => { bluffedCategoriesRef.current = bluffedCategories; }, [bluffedCategories]);
  useEffect(() => { currentLetterRef.current = currentLetter; }, [currentLetter]);

  // Re-read categories when language changes (only if not daily mode)
  useEffect(() => {
    if (!isDailyMode) {
      setCategories(applyHalloweenCategory(packCats(), lang, { enabled: packId === "classic" && !isDailyMode && !isQuickMode && !isChaosMode && !isRandomMode }));
    }
  }, [lang, isDailyMode, packId, customPacksLoading]);

  // Countdown tick sound (last 5 seconds — urgency escalates)
  useEffect(() => {
    if (gameState !== "PLAYING" || muted) return;
    if (timeLeft <= 5 && timeLeft > 0) {
      sound.playTick(5 - timeLeft + 1); // urgency 1 → 5
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [timeLeft, gameState]);

  // Achievement unlock sound
  useEffect(() => {
    if (newlyUnlocked) sound.playAchievement();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [newlyUnlocked]);

  // Pause Google Auto Ads for premium users
  useEffect(() => {
    try {
      const win = window as any;
      win.adsbygoogle = win.adsbygoogle || [];
      if (isPremium) {
        win.adsbygoogle.pauseAdRequests = 1;
        // Hide any auto-injected ad iframes
        document.querySelectorAll("ins.adsbygoogle, iframe[id^='google_ads']").forEach((el) => {
          (el as HTMLElement).style.display = "none";
        });
      } else {
        win.adsbygoogle.pauseAdRequests = 0;
      }
    } catch (_) {}
  }, [isPremium]);

  // Ticking sound — active only during PLAYING
  const { toggleMute } = useTicker(timeLeft, ROUND_TIME, gameState === "PLAYING" && !muted);

  const handleToggleMute = () => {
    const nowMuted = toggleMute();
    setMuted(nowMuted);
  };

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get("premium") === "success") {
      window.history.replaceState({}, "", window.location.pathname);
      setShowPremiumModal(true);
    }
    // Auto-start: open the page already in a match. Used by the home "JUGAR YA" hero.
    // If the user has a custom pack selected, defer the start until the
    // custom packs list has been fetched — otherwise getSafePackId() would
    // see customPacks=[] and silently downgrade them to "classic".
    if (params.get("auto") === "1") {
      window.history.replaceState({}, "", window.location.pathname + (params.get("mode") ? `?mode=${params.get("mode")}` : ""));
      const selectedAtBoot = getSelectedPackId();
      const needsCustomLoad = selectedAtBoot.startsWith("custom:");
      if (!needsCustomLoad) {
        setTimeout(() => startGame(), 60);
      } else {
        // The effect below watching customPacksLoading will fire startGame
        // once the hook finishes its initial fetch.
        pendingAutoStartRef.current = true;
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Companion to the auto-start effect above: when the user picked a custom
  // pack, wait for useCustomPacks to settle before kicking off the round so
  // the categories resolve correctly (otherwise getSafePackId silently
  // downgrades to "classic"). Idempotent thanks to the ref guard.
  useEffect(() => {
    if (!pendingAutoStartRef.current) return;
    if (customPacksLoading) return;
    pendingAutoStartRef.current = false;
    const id = setTimeout(() => startGame(), 60);
    return () => clearTimeout(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [customPacksLoading]);

  const submitScoreMutation = useSubmitScore({
    mutation: {
      // The caller captures the token together with the playerId. Never read
      // the session a second time after building a guest-bound score payload.
      mutationFn: ({ data, sessionToken }: any) => submitScore(data, {
        headers: sessionToken ? { "x-stop-token": sessionToken } : {},
      }),
    },
  });
  const queryClient = useQueryClient();
  const timerRef = useRef<NodeJS.Timeout>(null);
  const stopTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hiddenRevealTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Guards to prevent handleStop / results-accumulation from firing more than once per round
  const stoppedRef = useRef(false);
  const resultsAppliedRef = useRef(false);

  // Always-current refs so handleStop never reads stale closure values
  const responsesRef = useRef<Record<string, string>>({});
  const categoriesRef = useRef<string[]>([]);
  const bluffedCategoriesRef = useRef<Set<string>>(new Set());
  const currentLetterRef = useRef<string>("");
  // 🔒 Anti-cheat vouchers: each round's `/validate` call returns a signed
  // token attesting the server-computed base score. We accumulate them across
  // the game and hand them back on submit so the server can clamp a fabricated
  // total. Reset per new game (where totalScore resets to 0), not per round.
  const scoreTokensRef = useRef<string[]>([]);
  // Bind every voucher in one logical game to the exact credential used for
  // validation. OAuth handoff in another render must not swap the final submit.
  const gameVoucherSessionRef = useRef<{ playerId: string; token: string } | null>(null);
  // Independent proof for the global leaderboard when the daily proof is consumed.
  const rankingScoreTokensRef = useRef<string[]>([]);
  // Stable idempotency key for the logical game score. It survives all round
  // transitions and is replaced only when a genuinely new game starts.
  const gameSubmissionIdRef = useRef<string | null>(null);
  const reportedHalloweenScareRef = useRef<string | null>(null);
  const createSubmissionId = () => {
    try {
      if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
        return crypto.randomUUID();
      }
    } catch {}
    return `stop-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
  };

  // Halloween scares only run while actively answering. Daily/quick/chaos/random are excluded.
  useEffect(() => {
    if (gameState !== "PLAYING" || !isHalloweenActive() || !isHalloweenModeEnabled()) {
      if (halloweenScareTimerRef.current) { clearTimeout(halloweenScareTimerRef.current); halloweenScareTimerRef.current = null; }
      if (halloweenAnswerScareTimerRef.current) { clearTimeout(halloweenAnswerScareTimerRef.current); halloweenAnswerScareTimerRef.current = null; }
      return;
    }
    if (halloweenScare || halloweenScareRoundRef.current === round) return;

    const preview = isHalloweenPreview();
    // Guarantee a visible in-round scare early enough to be noticed in a normal 60s round.
    const min = preview ? 2500 : 8000;
    const max = preview ? 5000 : 16000;
    const delay = min + Math.floor(Math.random() * (max - min));
    halloweenScareTimerRef.current = window.setTimeout(() => {
      halloweenScareTimerRef.current = null;
      if (gameState !== "PLAYING" || halloweenScareRoundRef.current === round) return;      halloweenScareRoundRef.current = round;
      setHalloweenScare(getHalloweenScare(lang));
    }, delay);
    return () => {
      if (halloweenScareTimerRef.current) { clearTimeout(halloweenScareTimerRef.current); halloweenScareTimerRef.current = null; }
    };
  }, [gameState, round, lang, halloweenScare, isDailyMode, isQuickMode, isChaosMode, isRandomMode]);

  // Answer-triggered scare: after a real answer (>=3 chars), wait a random
  // extra delay. Once armed it is not tied to further keystrokes, so it feels
  // unpredictable instead of firing on a fixed input pattern.
  useEffect(() => {
    if (gameState !== "PLAYING" || !isHalloweenActive() || !isHalloweenModeEnabled() || halloweenScare || halloweenAnswerScareRoundRef.current === round) return;
    const hasRealWord = Object.values(responses).some(v => typeof v === "string" && v.trim().length >= 3);
    if (!hasRealWord || halloweenAnswerScareTimerRef.current) return;

    const pauseMs = isHalloweenPreview() ? 650 : 900;
    halloweenAnswerScareTimerRef.current = window.setTimeout(() => {
      halloweenAnswerScareTimerRef.current = null;
      if (halloweenScare || gameState !== "PLAYING" || halloweenAnswerScareRoundRef.current === round) return;
      const chance = isHalloweenPreview() ? 0.72 : 0.32;
      if (Math.random() > chance) { halloweenAnswerScareRoundRef.current = round; return; }
      halloweenAnswerScareRoundRef.current = round;
      const minDelay = isHalloweenPreview() ? 900 : 1600;
      const maxDelay = isHalloweenPreview() ? 2600 : 5200;
      halloweenAnswerScareTimerRef.current = window.setTimeout(() => {
        halloweenAnswerScareTimerRef.current = null;
        if (gameState === "PLAYING" && halloweenScareRoundRef.current !== round) {
          halloweenScareRoundRef.current = round;
          setHalloweenScare(getHalloweenScare(lang));
        }
      }, minDelay + Math.floor(Math.random() * (maxDelay - minDelay)));
    }, pauseMs);
    return () => {
      if (halloweenAnswerScareTimerRef.current && halloweenAnswerScareRoundRef.current !== round) {
        clearTimeout(halloweenAnswerScareTimerRef.current);
        halloweenAnswerScareTimerRef.current = null;
      }
    };
  }, [responses, gameState, round, lang, halloweenScare, isDailyMode, isQuickMode, isChaosMode, isRandomMode]);

  // Persist received Halloween scares so the event progress reflects what players actually see.
  useEffect(() => {
    if (!halloweenScare || !player?.id || !isHalloweenActive()) return;
    const eventKey = `solo:${gameSubmissionIdRef.current ?? "game"}:${round}:${halloweenScare.id}`;
    if (reportedHalloweenScareRef.current === eventKey) return;
    reportedHalloweenScareRef.current = eventKey;
    void reportHalloweenEvent(player.id, "scare_received", eventKey);
  }, [halloweenScare?.id, player?.id, round]);

  const startGame = (newGame = true) => {
    if (!gameSubmissionIdRef.current) gameSubmissionIdRef.current = createSubmissionId();
    if (newGame) {
      scoreTokensRef.current = [];
      rankingScoreTokensRef.current = [];
      setLastXpGain(0);
      gameVoucherSessionRef.current = null;
    }
    if (halloweenScareTimerRef.current) clearTimeout(halloweenScareTimerRef.current);
    if (halloweenAnswerScareTimerRef.current) clearTimeout(halloweenAnswerScareTimerRef.current);
    halloweenScareRoundRef.current = null;
    halloweenAnswerScareRoundRef.current = null;
    setHalloweenScare(null);
    // A logical game starts only on a fresh game. Subsequent rounds use startGame(false).
    // For guests, wait for the server-issued identity token before recording
    // the start so it is attributed to the same player as the saved result.
    // This is telemetry-only: the game itself starts immediately.
    if (newGame) {
      if (player) {
        void ensureGuestSession(player).then((signedPlayerId) => {
          if (signedPlayerId) trackTrustedGameStart({ mode: gameMode, language: getCurrentLang() });
        });
      } else {
        trackTrustedGameStart({ mode: gameMode, language: getCurrentLang() });
      }
    }
    // Snapshot the tutorial state at the moment the player presses Play so
    // the rules of the round are stable until it ends.
    const tutorialNow = ftue.isInTutorial && !isDailyMode;
    setTutorialActive(tutorialNow);
    setIsFirstEverGame(tutorialNow && ftue.gamesPlayed === 0);
    // Re-pick personality each game start so CHIP doesn't stick around
    // forever once the tutorial ends.
    setAiPersonality(pickRandomPersonality({ isTutorial: tutorialNow }));
    setAiComment(null);
    // Reset spy uses only when a completely new game starts; the allowance persists across rounds.
    if (newGame) setSpyUsesLeft(isPremium ? 2 : 1);
    setSpyReveal(null);
    // 🎲 Random mode — reroll the secret round time so each round feels different (15–55s)
    if (isRandomMode) setRandomRoundTime(15 + Math.floor(Math.random() * 41));
    // Pick random event (only in normal solo mode)
    let event: RandomEvent = null;
    if (!isDailyMode && !isQuickMode && !isChaosMode) {
      const roll = Math.random();
      if (roll < 0.22) event = "double_xp";
      else if (roll < 0.40) event = "easy_letter";
      else if (roll < 0.53) event = "speed";
      else if (roll < 0.66) event = "hidden_category";
      else if (roll < 0.76) event = "time_bomb";
    }
    if (isChaosMode) event = "double_xp";
    setRandomEvent(event);
    setRoundWon(null);

    // Halloween scare timers are owned by the round effects below.
    // Never schedule a scare here: startGame can run before PLAYING and could
    // otherwise fire over the lobby/results screens.
    if (halloweenScareTimerRef.current) clearTimeout(halloweenScareTimerRef.current);
    if (halloweenAnswerScareTimerRef.current) clearTimeout(halloweenAnswerScareTimerRef.current);
    halloweenScareRoundRef.current = null;
    halloweenAnswerScareRoundRef.current = null;

    if (isDailyMode) {
      setCurrentLetter(dailyLetter);
      const cats = dailyCategories.length > 0 ? dailyCategories : packCats();
      setCategories(cats);
    } else {
      const alphabet = event === "easy_letter" ? EASY_LETTERS : getAlphabet();
      const randomLetter = alphabet[Math.floor(Math.random() * alphabet.length)];
      setCurrentLetter(randomLetter);
      if (isChaosMode) {
        const crazyCats = t.crazyCategories && t.crazyCategories.length >= 6
          ? [...t.crazyCategories].sort(() => Math.random() - 0.5).slice(0, 6)
          : packCats().map(() => {
              const pool = t.crazyCategories || [];
              return pool.length > 0 ? pool[Math.floor(Math.random() * pool.length)] : packCats()[0];
            });
        setCategories(crazyCats);
      } else {
        setCategories(mixCrazyCategory(packCats(), t));
      }
    }
    setResponses({});

    // Draw a power card for this round
    const card = drawPowerCard(isQuickMode, isChaosMode);
    setActiveCard(card);
    setCardUsed(false);
    setSabotageCategory(null);
    setSelectingSabotage(false);
    setSpecialReveal(null);

    // Reset hidden category
    setHiddenCategoryIdx(event === "hidden_category" ? Math.floor(Math.random() * 7) : null);

    // Reset bluff system
    setBluffedCategories(new Set());
    setBluffResults([]);
    setAiBluffReveal(null);
    setPlayerJudgedAi(null);
    setJudgingPhase("player_bluffs");
    setBluffBonusScore(0);

    setGameState("SPINNING");
  };

  const startRound = () => {
    // Reset per-round guards
    stoppedRef.current = false;
    resultsAppliedRef.current = false;
    // Clear previous round's payload so the RESULTS effect can never
    // accidentally re-apply stale scores from the prior round.
    setRoundResults(null);

    // Set up AI bluff for this round (random category, 50% chance it's actually bluffing)
    const aiBluffCat = categories[Math.floor(Math.random() * categories.length)];
    setAiBluffSetup({ category: aiBluffCat, wasActuallyBluffing: Math.random() < 0.5 });

    setGameState("PLAYING");
    setTimeLeft(roundTime);
    setRewardedUsed(false);
    setHintUsed(false);
    setHintReveal(null);
    setSpyUsesThisRound(0);
    sound.playRoundStart();
    if (hiddenRevealTimeoutRef.current) clearTimeout(hiddenRevealTimeoutRef.current);
    if (randomEvent === "hidden_category") {
      hiddenRevealTimeoutRef.current = setTimeout(() => {
        hiddenRevealTimeoutRef.current = null;
        sound.playHiddenReveal();
      }, 400);
    }

    timerRef.current = setInterval(() => {
      // Help is an overlay, not a pause control: ranked solo scores must remain
      // time-bounded even while the player reads the guide.
      if (gameTimerPausedRef.current || isGameTimerPaused()) return;
      setTimeLeft(prev => {
        if (prev <= 1) {
          // Clear the interval immediately (synchronously) so this branch never fires twice
          if (timerRef.current) {
            clearInterval(timerRef.current);
            timerRef.current = null;
          }
          // Schedule handleStop outside the state-setter (safe async trigger)
          const finishWhenUnpaused = () => {
            if (gameTimerPausedRef.current || isGameTimerPaused()) {
              stopTimeoutRef.current = setTimeout(finishWhenUnpaused, 100);
              return;
            }
            stopTimeoutRef.current = null;
            void handleStop();
          };
          stopTimeoutRef.current = setTimeout(finishWhenUnpaused, 0);
          return 0;
        }
        return prev - 1;
      });
    }, 1000);
  };

  const toggleBluff = (category: string) => {
    setBluffedCategories(prev => {
      const next = new Set(prev);
      if (next.has(category)) {
        next.delete(category);
      } else if (next.size < 2) {
        next.add(category);
      }
      return next;
    });
  };

  const handleJudgeAi = (playerSaysItsMentira: boolean) => {
    setPlayerJudgedAi(playerSaysItsMentira);
    if (aiBluffReveal) {
      const correct = aiBluffReveal.wasActuallyBluffing === playerSaysItsMentira;
      const change = correct ? 15 : 0;
      setBluffBonusScore(prev => prev + change);
      setAiBluffReveal(prev => prev ? { ...prev, scoreChange: change } : null);
    }
  };

  const proceedFromCardReveal = () => {
    if (cardRevealTimer.current) clearTimeout(cardRevealTimer.current);
    startRound();
  };

  // Rewarded ads can run in a native Android activity while the WebView keeps
  // executing JavaScript. Keep a page-owned pause ref as a second guard so the
  // countdown cannot continue even if the shared module is duplicated by the
  // bundler or the ad component lives in another chunk.
  useEffect(() => {
    const pause = () => { gameTimerPausedRef.current = true; };
    const resume = () => { gameTimerPausedRef.current = false; };
    window.addEventListener("stop:rewarded-ad-pause", pause);
    window.addEventListener("stop:rewarded-ad-resume", resume);
    return () => {
      window.removeEventListener("stop:rewarded-ad-pause", pause);
      window.removeEventListener("stop:rewarded-ad-resume", resume);
    };
  }, []);

  const handleSpinComplete = () => {
    if (activeCard) {
      setGameState("CARD_REVEAL");
      cardRevealTimer.current = setTimeout(startRound, 4000);
    } else {
      startRound();
    }
  };

  // Cleanup round timers on unmount
  useEffect(() => {
    return () => {
      if (timerRef.current) clearInterval(timerRef.current);
      timerRef.current = null;
      if (stopTimeoutRef.current) clearTimeout(stopTimeoutRef.current);
      stopTimeoutRef.current = null;
      if (hiddenRevealTimeoutRef.current) clearTimeout(hiddenRevealTimeoutRef.current);
      hiddenRevealTimeoutRef.current = null;
      if (cardRevealTimer.current) clearTimeout(cardRevealTimer.current);
      cardRevealTimer.current = null;
    };
  }, []);

  const handleStop = async () => {
    closeInGameHelp();
    // Guard: never run more than once per round
    if (stoppedRef.current) return;
    stoppedRef.current = true;

    if (timerRef.current) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }
    sound.playStop();
    // Big juicy haptic: 3 pulses with quick gaps — feels like an alarm
    vibrate([180, 60, 120, 60, 200]);
    setStopFlash(true);
    setTimeout(() => setStopFlash(false), 700);
    setGameState("EVALUATING");

    // Use refs to always get the latest state values (avoids stale closure bug)
    const currentResponses = responsesRef.current;
    const currentCategories = categoriesRef.current;
    const currentBluffed = bluffedCategoriesRef.current;
    const letter = currentLetterRef.current;

    const formattedResponses = currentCategories.map(cat => ({
      category: cat,
      word: currentResponses[cat] || ""
    }));

    let apiData: ValidateRoundResponse | null = null;
    try {
      // Ensure the server has signed this guest identity before it issues
      // round vouchers; on failure the game still falls back to offline play.
      if (!gameVoucherSessionRef.current) {
        if (!player) throw new Error("player-session-unavailable");
        const signedPlayerId = await ensureGuestSession(player);
        if (!signedPlayerId) throw new Error("guest-session-unavailable");
        const signedToken = getSessionToken();
        if (!signedToken || signedToken.split(".")[0] !== signedPlayerId) {
          throw new Error("guest-session-token-mismatch");
        }
        gameVoucherSessionRef.current = { playerId: signedPlayerId, token: signedToken };
        guestSessionPlayerIdRef.current = signedPlayerId;
        guestSessionProfileIdRef.current = player.id;
      }
      const roundSession = gameVoucherSessionRef.current;
      // ⏱️ Timeout duro de 25s: si la IA del backend se cuelga con
      // respuestas inválidas / palabras inventadas, NO dejamos al usuario
      // atascado en "EL JUICIO". Disparamos el fallback offline / RESULTS.
      const TIMEOUT_MS = 25000;
      apiData = await Promise.race([
        validateRound({
          letter,
          language: getCurrentLang() as import("@workspace/api-client-react").ValidateRoundRequestLanguage,
          playerName: player?.name,
          playerResponses: formattedResponses,
        }, {
          headers: {
            "X-Stop-Game-Mode": isDailyMode ? "daily" : "solo",
            "X-Stop-Timezone": (() => {
              try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"; } catch { return "UTC"; }
            })(),
            "x-stop-token": roundSession.token,
          },
        }),
        new Promise<ValidateRoundResponse>((_, reject) =>
          setTimeout(() => reject(new Error("validate-timeout")), TIMEOUT_MS)
        ),
      ]);
    } catch (validationError: unknown) {
      // Keep the game playable with the cached dictionary, but never label a
      // server/session failure as a real offline connection.
      const actuallyOffline = typeof navigator !== "undefined" && navigator.onLine === false;
      const httpStatus =
        validationError && typeof validationError === "object" &&
        "status" in validationError && typeof validationError.status === "number"
          ? validationError.status
          : null;
      const local = validateRoundOffline({
        letter,
        language: getCurrentLang(),
        playerResponses: formattedResponses,
      });
      if (local) {
        apiData = local;
        setIsOffline(actuallyOffline);
      }
      if (!actuallyOffline) {
        const title =
          lang === "en" ? "Round not verified by the server" :
          lang === "pt" ? "Ronda não verificada pelo servidor" :
          lang === "fr" ? "Manche non vérifiée par le serveur" :
          "Ronda no verificada por el servidor";
        const description = httpStatus === 401
          ? (lang === "en" ? "Your session was rejected. This round is local and won't count in the official ranking." :
             lang === "pt" ? "A tua sessão foi rejeitada. Esta ronda é local e não contará no ranking oficial." :
             lang === "fr" ? "Ta session a été refusée. Cette manche est locale et ne comptera pas au classement officiel." :
             "El servidor ha rechazado tu sesión. Esta ronda queda en local y no contará en el ranking oficial.")
          : (lang === "en" ? "The server could not validate this round. Your local result won't count in the official ranking." :
             lang === "pt" ? "O servidor não conseguiu validar esta ronda. O resultado local não contará no ranking oficial." :
             lang === "fr" ? "Le serveur n'a pas pu valider cette manche. Le résultat local ne comptera pas au classement officiel." :
             "El servidor no ha podido validar esta ronda. El resultado local no contará en el ranking oficial.");
        toast({ title, description });
      }
    }

    // 🛟 Último recurso: si TODO falló (sin red + sin diccionario cacheado),
    // construimos una respuesta vacía válida para que la partida pueda
    // avanzar a RESULTS en vez de quedarse colgada en "EL JUICIO".
    if (!apiData) {
      const emptyResults: Record<string, { player: { response: string; score: number; valid: boolean }; ai: { response: string; score: number } }> = {};
      for (const { category, word } of formattedResponses) {
        emptyResults[category] = {
          player: { response: word, score: 0, valid: false },
          ai: { response: "", score: 0 },
        };
      }
      apiData = {
        playerTotalScore: 0,
        aiTotalScore: 0,
        results: emptyResults,
      } as unknown as ValidateRoundResponse;
    }
    // 🔒 Capture this round's anti-cheat voucher (online play only — the
    // offline fallback payload has none). Accumulated for the final submit.
    if (apiData?.scoreToken) scoreTokensRef.current.push(apiData.scoreToken);
    if (isDailyMode && apiData?.rankingScoreToken) rankingScoreTokensRef.current.push(apiData.rankingScoreToken);

    // Persist whichever payload we ended up with so the RESULTS effect
    // and the UI read the *current* round's data, not the prior mutation.
    setRoundResults(apiData);

    // 🎓 Tutorial: make the AI ACTUALLY easier (not just lower-scored).
    // Drop ~50% of the AI's correct answers so the player visibly wins more
    // categories. This mutates the validation payload in place so every
    // downstream calculation (scoring, sabotage, steal, oracle, bluff) uses
    // the same, weakened AI — no risk of UI showing a strong AI while
    // score appears small.
    let ftueStillActive = tutorialActive;
    try {
      if (localStorage.getItem("stop_ftue_done") === "1") ftueStillActive = false;
    } catch {
      // Keep the in-memory state if browser storage is unavailable.
    }
    ftueStillActiveForResultsRef.current = ftueStillActive;
    tutorialAiOriginalsRef.current = null;
    if (ftueStillActive && apiData) {
      const data = apiData as {
        results?: Record<string, { ai?: { response?: string; score?: number } }>;
        aiTotalScore?: number;
      };
      // Preserve the original validation payload in case a skip arrives
      // from another tab before the RESULTS effect consumes this round.
      const originalAiResults: Record<string, { response: string; score: number }> = {};
      Object.entries(data.results ?? {}).forEach(([cat, value]) => {
        if (value.ai) {
          originalAiResults[cat] = {
            response: value.ai.response ?? "",
            score: value.ai.score ?? 0,
          };
        }
      });
      tutorialAiOriginalsRef.current = {
        results: originalAiResults,
        aiTotalScore: data.aiTotalScore ?? 0,
      };
      let removed = 0;
      Object.keys(data.results ?? {}).forEach((cat) => {
        const ai = data.results?.[cat]?.ai;
        if (!ai || (ai.score ?? 0) <= 0) return;
        if (Math.random() < 0.5) {
          removed += ai.score ?? 0;
          ai.response = "";
          ai.score = 0;
        }
      });
      if (typeof data.aiTotalScore === "number") {
        data.aiTotalScore = Math.max(0, data.aiTotalScore - removed);
      }
    }

    // Process player bluffs
    const hasPlayerBluffs = currentBluffed.size > 0;
    if (hasPlayerBluffs) {
      const detectionRate = isChaosMode ? 0.7 : 0.5;
      const results: BluffResult[] = [];
      let bonusDelta = 0;
      currentBluffed.forEach(cat => {
        const caught = Math.random() < detectionRate;
        const scoreChange = caught ? -10 : 20;
        results.push({ category: cat, caught, scoreChange });
        bonusDelta += scoreChange;
      });
      setBluffResults(results);
      setBluffBonusScore(bonusDelta);
    }

    // Set up AI bluff reveal data (using API response).
    //
    // Rules (per product decision):
    //   1. AI answer is valid (score > 0)  → honest. Correct judgement: "real".
    //   2. AI answer exists but invalid     → uses the random
    //      wasActuallyBluffing flag from setup (50/50).
    //   3. AI gave NO answer at all (empty) → mentira automática.
    //      The card shows "—" and "mentira" is always the correct call.
    if (aiBluffSetup && apiData) {
      const catResult = (apiData as { results?: Record<string, { ai?: { response?: string; score?: number } }> }).results?.[aiBluffSetup.category];
      const aiAnswer = (catResult?.ai?.response ?? "").trim();
      const aiGotPoints = (catResult?.ai?.score ?? 0) > 0;

      let wasActuallyBluffing: boolean;
      if (!aiAnswer) {
        // No answer = the AI is hiding the truth → always a lie.
        wasActuallyBluffing = true;
      } else if (aiGotPoints) {
        // Valid word with points → never a bluff.
        wasActuallyBluffing = false;
      } else {
        // Invalid word → honour the 50/50 setup intent.
        wasActuallyBluffing = aiBluffSetup.wasActuallyBluffing;
      }

      setAiBluffReveal({
        category: aiBluffSetup.category,
        answer: aiAnswer,
        wasActuallyBluffing,
        scoreChange: 0,
      });
    }

    // Go to JUDGING if there's anything to judge, otherwise go straight to results
    if (hasPlayerBluffs || aiBluffSetup) {
      setJudgingPhase("player_bluffs");
      setGameState("JUDGING");
    } else {
      setGameState("RESULTS");
    }
  };

  // Single source of truth for the current round's results. Fed by either the
  // server response OR the offline local validator (handleStop). Decoupling
  // from `validateMutation.data` is critical for the offline flow: when the
  // network call throws, mutation.data stays stale (or undefined) and the
  // RESULTS effect would never fire / would reuse the prior round's payload.
  const [roundResults, setRoundResults] = useState<ValidateRoundResponse | null>(null);
  const results = roundResults;

  useEffect(() => {
    if (gameState === "RESULTS" && results) {
      // Guard: only apply round scores once per round, never on re-renders
      if (resultsAppliedRef.current) return;

      // A cross-tab skip may arrive after the handicap was applied but
      // before this effect consumes the results. Restore the raw AI scores.
      let tutorialWasSkipped = false;
      try {
        tutorialWasSkipped = localStorage.getItem("stop_ftue_done") === "1";
      } catch {
        // Keep the in-memory state when browser storage is unavailable.
      }
      if (tutorialWasSkipped && tutorialAiOriginalsRef.current) {
        const original = tutorialAiOriginalsRef.current;
        for (const [cat, ai] of Object.entries(original.results)) {
          const target = results.results?.[cat]?.ai;
          if (target) {
            target.response = ai.response;
            target.score = ai.score;
          }
        }
        results.aiTotalScore = original.aiTotalScore;
        ftueStillActiveForResultsRef.current = false;
      }
      tutorialAiOriginalsRef.current = null;
      resultsAppliedRef.current = true;

      // Void word scores for categories where the player was caught bluffing
      const caughtBluffCategories = new Set(
        bluffResults.filter(br => br.caught).map(br => br.category)
      );
      const voidedScore = Array.from(caughtBluffCategories).reduce((sum, cat) => {
        return sum + (results.results?.[cat]?.player?.score ?? 0);
      }, 0);
      const ps = (results.playerTotalScore || 0) - voidedScore;
      // AI score now reflects the (already-weakened in tutorial) results
      // payload — see the tutorial handicap block in handleStop().
      const rawAs = results.aiTotalScore || 0;

      // SABOTAGE: reduce AI score AND transfer those points to player
      const sabotageStolen = sabotageCategory
        ? (results.results?.[sabotageCategory]?.ai?.score ?? 0)
        : 0;
      const as_ = rawAs - sabotageStolen;
      if (sabotageStolen > 0 && sabotageCategory) {
        setSpecialReveal({
          type: "sabotage",
          category: sabotageCategory,
          word: results.results?.[sabotageCategory]?.ai?.response ?? "",
          pts: sabotageStolen,
        });
      }

      // STEAL: find highest-value category where player scored 0 and AI scored
      let stolenScore = 0;
      if (activeCard === "steal") {
        const entry = Object.entries(results.results ?? {})
          .filter(([, r]) => ((r as CategoryResult).player?.score ?? 0) === 0 && ((r as CategoryResult).ai?.score ?? 0) > 0)
          .sort(([, a], [, b]) => ((b as CategoryResult).ai?.score ?? 0) - ((a as CategoryResult).ai?.score ?? 0))[0];
        if (entry) {
          stolenScore = (entry[1] as CategoryResult).ai?.score ?? 0;
          setSpecialReveal({ type: "steal", category: entry[0], word: (entry[1] as CategoryResult).ai?.response ?? "" });
        }
      }

      // ORACLE: reveal one AI answer the player missed
      if (activeCard === "oracle") {
        const entry = Object.entries(results.results ?? {})
          .find(([, r]) => ((r as CategoryResult).player?.score ?? 0) === 0 && ((r as CategoryResult).ai?.score ?? 0) > 0);
        if (entry) {
          setSpecialReveal({ type: "oracle", category: entry[0], word: (entry[1] as CategoryResult).ai?.response ?? "" });
        }
      }

      // 🕵️ Espía costs -10 puntos per use, ONLY for uses in THIS round
      // (spyUsesThisRound resets in startRound; spyUsesLeft is the per-game pool).
      const spyCost = spyUsesThisRound * 10;

      // Determine the winner from the final round delta, including every modifier.
      // Previously bluff bonuses and spy costs were applied after this decision,
      // so UI state (winner/combo/achievements/commentary) could disagree with
      // the final score sent to the server.
      const won = (ps + stolenScore + sabotageStolen + bluffBonusScore - spyCost) > as_;

      const roundDelta = ps + stolenScore + sabotageStolen + bluffBonusScore - spyCost;
      let finalPlayerScore = totalScore + roundDelta;

      // 🎓 FTUE “victoria garantizada”: on the player's very first ever
      // game, if after the FINAL round they would still be losing, add
      // exactly enough bonus points so they win by 1. Applied only on the
      // last round so the win condition is decided by the actual final
      // score, not a per-round adjustment.
      let ftueGuaranteedBonus = 0;
      // Re-read durable completion at the exact point the bonus is applied.
      // A skip from another tab can land after handleStop's earlier check.
      let ftueActiveForBonus = ftueStillActiveForResultsRef.current;
      try {
        if (localStorage.getItem("stop_ftue_done") === "1") ftueActiveForBonus = false;
      } catch {
        // Keep the in-memory snapshot when browser storage is unavailable.
      }
      ftueStillActiveForResultsRef.current = ftueActiveForBonus;
      if (ftueActiveForBonus && isFirstEverGame && round >= maxRounds) {
        const projectedAi = aiTotalScore + as_;
        if (finalPlayerScore <= projectedAi) {
          ftueGuaranteedBonus = projectedAi - finalPlayerScore + 1;
          finalPlayerScore += ftueGuaranteedBonus;
        }
      }

      setTotalScore(finalPlayerScore);
      setAiTotalScore(prev => prev + as_);
      // Recompute roundWon after the FTUE bonus so the per-round won/lost
      // banner agrees with the final game-end result.
      const wonAfterBonus =        round >= maxRounds && ftueGuaranteedBonus > 0 ? true : won;
      setRoundWon(wonAfterBonus);
      // Track best single-round score for the Season Pass `round_score` missions.
      const roundScoreClamped = Math.max(0, roundDelta);
      const newBestRound = Math.max(bestRoundScore, roundScoreClamped);
      if (roundScoreClamped > bestRoundScore) setBestRoundScore(newBestRound);
      vibrate(won ? [40, 20, 80] : [120]);

      if (round >= maxRounds) {
        const br = updateBest(finalPlayerScore);
        setBestResult(br);
        if (br.isNew) {
          setTimeout(() => {
            vibrate([60, 40, 60, 40, 200]);
            sound.playLevelUp();
            setShowImpossibleBanner(true);
            confetti({ particleCount: 300, spread: 140, origin: { y: 0.5 }, colors: ["#f9a825", "#b5301a", "#ffffff", "#4ade80"] });
            setTimeout(() => setShowImpossibleBanner(false), 3200);
          }, 500);
        }
        // 🎓 FTUE — record tutorial game and trigger first-win celebration.
        // We snapshot the values at game-end so subsequent state changes don't
        // affect the displayed reward.
        const wasTutorialGame = tutorialActive;
        const finalAiForGame = aiTotalScore + as_;
        const wonGame = finalPlayerScore > finalAiForGame;
        // Celebrate the player's first-ever match win regardless of whether
        // it happened during the tutorial — it's the moment that matters.
        const showFirstWinNow = wonGame && !ftue.firstWinCelebrated;
        if (wasTutorialGame) {
          ftue.recordTutorialGame();
        }
        if (showFirstWinNow) {
          // Use the same XP formula nextRound() uses so the number stays
          // consistent with what's awarded a moment later.
          const validCount = Object.values(results.results ?? {}).filter(
            (r) => ((r as CategoryResult).player?.score ?? 0) > 0,
          ).length;
          const xpEstimate = calcXpFromResults(validCount, finalPlayerScore, finalAiForGame);
          setLastWinXp(xpEstimate);
          setTimeout(() => setShowFirstWin(true), 1100);
          ftue.markFirstWinCelebrated();
        }
        if (!isDailyMode) {
          // Push the share modal back further when the first-win celebration
          // is showing so the two don't fight for the player's attention.
          const shareDelay = showFirstWinNow ? 6500 : (br.isNew ? 4200 : 3500);
          setTimeout(() => setShowShareModal(true), shareDelay);
        }

        // Record this finished game for the review-prompt eligibility counter,
        // then try to show the prompt at a happy moment. Delayed so it doesn't
        // collide with first-win, share, or new-record celebrations.
        recordGamePlayed();
        // Compute percentile against the player's last 50 solo scores so
        // the "top 20%" happy-moment trigger is real, not a fixed proxy.
        const percentile = recordScoreAndPercentile(finalPlayerScore);
        const reviewDelay = showFirstWinNow ? 9000 : (br.isNew ? 7500 : 5500);
        if (reviewTimerRef.current) clearTimeout(reviewTimerRef.current);
        reviewTimerRef.current = setTimeout(() => {
          reviewPrompt.maybeShow({
            won: wonGame,
            newPersonalBest: br.isNew,
            streakDays: soloStreak.current,
            scorePercentile: percentile,
          });
        }, reviewDelay);

        // 💾 Submit final score INLINE with the freshly-computed value.
        // We can't rely on the auto-submit useEffect reading `totalScore` from
        // state because `setTotalScore(finalPlayerScore)` above is async and
        // the auto-submit effect would fire in the same render cycle with
        // the OLD totalScore (off by the last round's points → 0pts daily bug).
        if (!submittedRef.current) {
          submittedRef.current = true;
          const finalAi = aiTotalScore + as_;
          submitToLeaderboard(finalPlayerScore, finalAi);
          if (isDailyMode) submitDailyResult(finalPlayerScore);
        }
        // Count completion as soon as the final results are produced. Do not
        // depend on the player pressing "Jugar de nuevo" or leaving RESULTS.
        void trackAnalyticsEvent("game_complete", { mode: gameMode, metadata: { rounds: maxRounds } });
        if (!isDailyMode) recordInterstitialGameCompleted();
        // The private /test panel tracks guest games separately from registered
        // game_history. Only anonymous players must increment that aggregate.
        if (!player || player.loginMethod === "guest") trackGuestGame();
      }

      // AI personality comment
      const comment = getAIComment(aiPersonality, won, ps, as_);
      setTimeout(() => setAiComment(comment), 1200);

      // Count valid words for achievements
      const validWordCount = Object.values(results.results ?? {}).filter(
        r => ((r as CategoryResult).player?.score ?? 0) > 0
      ).length;

      // 📚 Word Collection: every word that scored points is "valid enough"
      // to enter the player's collection. Rarity is computed locally.
      const collectedThisRound: Array<{ word: string; category: string }> = [];
      for (const [category, r] of Object.entries(results.results ?? {})) {
        const player = (r as CategoryResult).player;
        if (player && (player.score ?? 0) > 0 && player.response) {
          collectedThisRound.push({ word: player.response, category });
        }
      }
      if (collectedThisRound.length) recordRound(collectedThisRound);

      // Track achievement progress
      const isCustomPackActive = packId !== "classic" && customPacks.some(p => String(p.id) === packId);
      afterRound({
        won,
        validWords: validWordCount,
        combo: combo + (won ? 1 : 0),
        wasSpeedRound: randomEvent === "speed",
        wasChaosRound: isChaosMode,
        xpGained: 0, // will be counted in nextRound
        aiZeroWin: won && as_ === 0,
        usedCustomPack: isCustomPackActive,
      });

      if (wonAfterBonus) {
        confetti({ particleCount: 100, spread: 70, origin: { y: 0.6 } });
        setCombo(prev => {
          const newCombo = prev + 1;
          if (newCombo >= 3 && !insaneMode && !isDailyMode) {
            setInsaneMode(true);
            setShowInsaneBanner(true);
            setTimeout(() => setShowInsaneBanner(false), 2800);
            vibrate([60, 30, 60, 30, 180]);
          }
          if (newCombo >= 2) {
            sound.playCombo(newCombo);
          } else {
            sound.playWin();
          }
          return newCombo;
        });
      } else {
        sound.playLose();
        // SHIELD: don't reset combo on loss
        if (activeCard !== "shield") {
          setCombo(0);
          setInsaneMode(false);
        }
        confetti({ particleCount: 20, spread: 40, origin: { y: 0.6 }, colors: ["#666", "#999"] });
      }
    }
  }, [gameState, results]); // eslint-disable-line react-hooks/exhaustive-deps

  const submitToLeaderboard = (finalScore: number, finalAiScore: number, opts?: { bonus?: boolean }) => {
    if (!player) return;
    if (finalScore <= 0) return;
    const isBonus = opts?.bonus === true;
    const leaderboardScoreTokens = isDailyMode ? rankingScoreTokensRef.current : scoreTokensRef.current;
    if (!isBonus && leaderboardScoreTokens.length === 0) {
      const offMsg =
        lang === "en" ? "Offline — this score stays on this device and won't enter the ranking." :
        lang === "pt" ? "Offline — esta pontuação fica neste dispositivo e não entra no ranking." :
        lang === "fr" ? "Hors-ligne — ce score reste sur cet appareil et n'entre pas au classement." :
        "Sin conexión: esta puntuación queda en este dispositivo y no entra en el ranking.";
      toast({ title: "📡 " + offMsg });
      return;
    }
    const won = finalScore > finalAiScore;
    // Capture one credential and derive the payload identity from that exact
    // token. An OAuth handoff between payload construction and fetch cannot
    // silently swap the request identity.
    const sessionToken = gameVoucherSessionRef.current?.token ?? getSessionToken();
    const tokenPlayerId = gameVoucherSessionRef.current?.playerId ?? sessionToken?.split(".")[0] ?? null;
    const submittedPlayerId = tokenPlayerId ||
      (player.loginMethod === "guest" && guestSessionProfileIdRef.current === player.id ? guestSessionPlayerIdRef.current : null) ||
      player.id;
    const submittedGameId = gameSubmissionIdRef.current;
    const submissionId = `${submittedGameId ?? createSubmissionId()}${isBonus ? ":bonus" : ""}`;
    submitScoreMutation.mutate({
      sessionToken,
      data: {
        submissionId,
        playerId: submittedPlayerId,
        playerName: player.name,
        avatarColor: player.avatarColor,
        score: finalScore,
        letter: currentLetter || "?",
        mode: "solo",
        won,
        bonus: isBonus,
        scoreTokens: leaderboardScoreTokens,
      }
    } as any, {
      onSuccess: (response: any) => {
        // Registered-player XP is awarded and persisted by the server.
        // Never add a second, client-calculated amount to that progression.
        if (player.loginMethod !== "guest") {
          if (typeof response?.xp === "number" && Number.isFinite(response.xp) && response.xp >= 0) {
            setXpFromServer(response.xp);
          }
          const confirmedXpGain = response?.rewards?.xpAwarded;
          if (submittedGameId && gameSubmissionIdRef.current === submittedGameId &&
              typeof confirmedXpGain === "number" && Number.isFinite(confirmedXpGain) && confirmedXpGain >= 0) {
            setLastXpGain(confirmedXpGain);
          }
        }
        queryClient.invalidateQueries({ queryKey: ["/api/ranking/scores"] });
        // The server updates the streak on score submit; refresh the calendar
        // query so Home / Daily show the new authoritative streak right away.
        queryClient.invalidateQueries({ queryKey: ["/api/ranking/streak/calendar"] });
        const msg = isBonus
          ? (lang === "en" ? `+${finalScore} bonus pts added!` :
             lang === "pt" ? `+${finalScore} pts bónus adicionados!` :
             lang === "fr" ? `+${finalScore} pts bonus ajoutés !` :
             `¡+${finalScore} pts bonus añadidos!`)
          : (lang === "en" ? `+${finalScore} pts saved to ranking!` :
             lang === "pt" ? `+${finalScore} pts guardados no ranking!` :
             lang === "fr" ? `+${finalScore} pts enregistrés au classement !` :
             `¡+${finalScore} pts guardados en el ranking!`);
        toast({ title: "🏆 " + msg });

        // ⚡ Happy Hour bonus toast — server validated the bonus and tells us
        // exactly what was awarded. Show a second prominent toast so the
        // player actually feels the x2 reward (otherwise XP/coin growth is
        // invisible until they look at their profile).
        const rewards = response?.rewards;
        if (rewards?.happyHourActive && (rewards.coinsAwarded > 0 || rewards.xpAwarded > 0)) {
          const hhMsg =
            lang === "en" ? `⚡ HAPPY HOUR x${rewards.multiplier}! +${rewards.coinsAwarded} coins, +${rewards.xpAwarded} XP` :
            lang === "pt" ? `⚡ HAPPY HOUR x${rewards.multiplier}! +${rewards.coinsAwarded} moedas, +${rewards.xpAwarded} XP` :
            lang === "fr" ? `⚡ HAPPY HOUR x${rewards.multiplier} ! +${rewards.coinsAwarded} pièces, +${rewards.xpAwarded} XP` :
            `⚡ ¡HAPPY HOUR x${rewards.multiplier}! +${rewards.coinsAwarded} monedas, +${rewards.xpAwarded} XP`;
          setTimeout(() => toast({ title: hhMsg }), 1200);
        }
      },
      onError: async () => {
        // A timeout, dropped response, transient 5xx, or offline transition can
        // happen after the server has committed the score. Queue every
        // voucher-backed submission with its original id: the API's
        // scoreSubmissionClaims makes retries idempotent and prevents double
        // points. Never queue local-only scores without server proof.
        const hasServerProof = leaderboardScoreTokens.length > 0;
        if (hasServerProof) {
          try {
            await enqueueScoreOutbox({
              submissionId,
              playerId: submittedPlayerId,
              playerName: player.name,
              avatarColor: player.avatarColor,
              score: finalScore,
              letter: currentLetter || "?",
              mode: isDailyMode ? "daily" : "solo",
              won,
              bonus: isBonus,
              scoreTokens: leaderboardScoreTokens,
            });
            window.dispatchEvent(new Event("stop:score-outbox-ready"));
            const queuedMsg =
              lang === "en" ? "Score saved for automatic retry." :
              lang === "pt" ? "Pontuação guardada para nova tentativa automática." :
              lang === "fr" ? "Score conservé pour une nouvelle tentative automatique." :
              "Puntuación conservada para reintentar el guardado automáticamente.";
            toast({ title: "📡 " + queuedMsg });
            return;
          } catch {
            // Keep the explicit failure visible if durable local storage fails.
          }
        }
        const msg =
          lang === "en" ? "Could not save score. Check your connection." :
          lang === "pt" ? "Não foi possível guardar a pontuação." :
          lang === "fr" ? "Impossible d'enregistrer le score." :
          "No se pudo guardar el puntaje. Verifica tu conexión.";
        toast({ title: "⚠️ " + msg, variant: "destructive" });
      }
    });
  };

  // 💾 Auto-submit final score the moment the RESULTS screen first shows the
  // final round. Previously the submit only happened inside `nextRound()` (the
  // "Play again" button), so users who closed the page or went home without
  // clicking "Jugar de nuevo" lost their score entirely. Guarded by a ref so
  // the submission fires exactly once per game.
  const submittedRef = useRef(false);

  const submitDailyResult = (finalScore: number) => {
    // Use the exact tab identity/token that received the round vouchers. The
    // shared profile or cookie may have changed while this game was in progress.
    const roundSession = gameVoucherSessionRef.current;
    const submissionPlayerId = roundSession?.playerId ?? player?.id;
    if (!submissionPlayerId) return;
    // Offline guest rounds have no server voucher and cannot enter the official
    // ranking. Preserve the local completion marker without claiming a server save.
    if (player?.loginMethod === "guest" && (!roundSession?.token || scoreTokensRef.current.length === 0)) {
      localStorage.setItem(`stop_daily_${getTodayStr()}_${getCurrentLang()}_${submissionPlayerId}`, String(finalScore));
      return;
    }
    const signedHeaders = roundSession?.token ? { "x-stop-token": roundSession.token } : authHeaders();
    // Guests and registered players both submit their signed score proof.
    fetch(`${getApiUrl()}/api/daily/submit`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...signedHeaders, "X-Stop-Timezone": (() => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"; } catch { return "UTC"; } })() },
      credentials: "include",
      body: JSON.stringify({
        playerId: submissionPlayerId,
        playerName: player.name,
        avatarColor: player.avatarColor,
        score: finalScore,
        letter: dailyLetter || currentLetter,
        language: getCurrentLang(),
        scoreTokens: scoreTokensRef.current,
      }),
    })
      .then((response) => {
        if (!response.ok) throw new Error(`daily-submit-${response.status}`);
        if (player.loginMethod === "guest") {
          localStorage.setItem(`stop_daily_${getTodayStr()}_${getCurrentLang()}_${submissionPlayerId}`, String(finalScore));
        } else {
          localStorage.setItem(`stop_daily_${getTodayStr()}`, String(finalScore));
        }
      })
      .catch(() => {
        // Never mark a logged-in daily as completed locally when the server
        // rejected or failed to persist the result.
      });
  };

  const nextRound = async () => {
    if (round >= maxRounds) {
      recordPlay();
      // Calculate XP with multipliers
      const validCount = results
        ? Object.values(results.results ?? {}).filter(r => ((r as CategoryResult).player?.score ?? 0) > 0).length
        : 0;
      // Guests keep device-local progression. Registered players receive XP
      // only from the accepted server score response above; awarding a local
      // estimate here caused the displayed XP to be overwritten on next sync.
      if (!player || player.loginMethod === "guest") {
        const baseXp = calcXpFromResults(validCount, totalScore, aiTotalScore);
        const multiplier =
          activeCard === "double_or_nothing" ? (roundWon ? 3 : 0) :
          randomEvent === "double_xp" ? 2 :
          randomEvent === "speed" && roundWon ? 3 :
          combo >= 4 ? 2 :
          combo >= 2 ? 1.5 :
          1;
        const xpGained = Math.round(baseXp * multiplier);
        addXp(xpGained);
        setLastXpGain(xpGained);
      }
      if (levelUpInfo) sound.playLevelUp();
      // Score submission has already happened automatically when the
      // RESULTS screen first showed the final round (see submittedRef
      // effect above). Don't re-submit here or we'd double-count.
      if (isDailyMode) {
        setLocation("/reto");
        return;
      }
      submittedRef.current = false;

      // Never block the replay transition on an ad. The player must always
      // return to the lobby even if the native TWA bridge/ad fails or times out.
      setGameState("LOBBY");
      setRound(1);
      setTotalScore(0);
      scoreTokensRef.current = [];
      rankingScoreTokensRef.current = [];
      gameSubmissionIdRef.current = null;
      setAiTotalScore(0);
      setBestRoundScore(0);
      setDoubleUsed(false);
      setCombo(0);
      setInsaneMode(false);
      setShowImpossibleBanner(false);
      setRandomEvent(null);
      setRoundWon(null);
      setBestResult(null);

      // Launch the interstitial after the game has already transitioned.
      // Fire-and-forget: an ad can never make "Volver a jugar" unresponsive.
      void maybeShowInterstitial(adsBlocked);
    } else {
      setRound(r => r + 1);
      startGame(false);
    }
  };

  /** Pick a real valid word from the cached dictionary for the current letter/category. */
  /** Pick a real valid word for the exact round letter/category. */
  const getHintWord = async (letter: string, category: string): Promise<string> => {
    const normalizedLetter = letter.trim().toUpperCase();
    if (!normalizedLetter) return "";
    // Refresh the authoritative server dictionary before offering a paid hint.
    // ensureOfflineBundle falls back to the cached copy only when the network is unavailable.
    const bundle = await ensureOfflineBundle();
    if (!bundle) return "";

    const normalize = (value: string) => value.toLowerCase().trim()
      .replace(/ñ/g, "~")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/~/g, "ñ");
    const expectedLetter = normalize(normalizedLetter);
    const langDict = bundle.dictionary[getCurrentLang()] || {};
    const canonicalCategory = bundle.categoryAliases?.[normalize(category)] ?? category;
    const requestedCategory = normalize(canonicalCategory);
    const neverValid = new Set((bundle.neverValidWords || []).map(normalize));
    const findWords = (dict: Record<string, string[]>, categoryName: string): string[] => {
      const exact = Object.entries(dict).find(([key]) => normalize(key) === categoryName);
      if (exact) return exact[1];
      const fuzzy = Object.entries(dict).filter(([key]) => {
        const k = normalize(key);
        return categoryName.startsWith(k) || k.startsWith(categoryName);
      }).sort((a, b) => normalize(b[0]).length - normalize(a[0]).length)[0];
      return fuzzy?.[1] || [];
    };
    const pick = (dict: Record<string, string[]>) => findWords(dict, requestedCategory)
      .filter(Boolean)
      .map(word => word.trim())
      .filter(word => word.length >= 2)
      .filter(word => !neverValid.has(normalize(word)))
      // Strict compatibility: the hint MUST start with the round letter.
      .filter(word => normalize(word).startsWith(expectedLetter));

    const valid = pick(langDict);
    if (valid.length > 0) return valid[Math.floor(Math.random() * valid.length)];
    return "";
  };

  const handleRewardedComplete = async (reward: number) => {
    // The rewarded component keeps the game paused while the native ad is
    // actually on screen. Only resume after the reward result is confirmed.
    resumeGameTimer();
    window.dispatchEvent(new Event("stop:rewarded-ad-resume"));
    if (rewardedAdType === "extraTime") {
      setTimeLeft(prev => prev + reward);
      setRewardedUsed(true);
    } else if (rewardedAdType === "hint") {
      const pending = pendingHintRef.current;
      pendingHintRef.current = null;
      if (pending) {
        setResponses(prev => ({ ...prev, [pending.category]: pending.word }));
        setHintReveal({ category: pending.category, word: pending.word });
        setTimeout(() => setHintReveal(null), 3500);
        setHintUsed(true);
      } else {
        toast({ title: lang === "en" ? "Hint unavailable" : lang === "pt" ? "Pista indisponível" : lang === "fr" ? "Indice indisponible" : "Pista no disponible", variant: "destructive" });
      }
    } else if (rewardedAdType === "double") {
      // Capture the current score once. The bonus is a second leaderboard write;
      // the server must not consume the round vouchers a second time.
      const bonus = Math.max(0, totalScore);
      if (bonus > 0) {
        submitToLeaderboard(bonus, aiTotalScore, { bonus: true });
        setTotalScore(prev => prev + bonus);
        setDoubleUsed(true);
      }
    }
    setRewardedAdType(null);
  };

  // Bluff reveal sounds — play as each result animates in (1.4s per card)
  const bluffSoundFiredRef = useRef(false);
  useEffect(() => {
    if (gameState !== "JUDGING" || judgingPhase !== "player_bluffs" || bluffResults.length === 0) {
      bluffSoundFiredRef.current = false;
      return;
    }
    if (bluffSoundFiredRef.current) return;
    bluffSoundFiredRef.current = true;
    const timeouts: ReturnType<typeof setTimeout>[] = [];
    bluffResults.forEach((result, i) => {
      timeouts.push(setTimeout(() => {
        if (result.caught) sound.playBluffCaught();
        else sound.playBluffPerfect();
      }, (i * 1.4 + 0.45) * 1000));
    });
    return () => timeouts.forEach(clearTimeout);
  }, [gameState, judgingPhase, bluffResults]);

  // Suspense chord when AI bluff phase begins
  const aiJudgeSoundFiredRef = useRef(false);
  useEffect(() => {
    if (gameState === "JUDGING" && judgingPhase === "ai_bluff" && !aiJudgeSoundFiredRef.current) {
      aiJudgeSoundFiredRef.current = true;
      sound.playJudge();
    }
    if (gameState !== "JUDGING") aiJudgeSoundFiredRef.current = false;
  }, [gameState, judgingPhase]);

  return (
    <Layout>
      {/* 📡 Discreet offline banner — shown while playing without internet using cached dictionary */}
      <AnimatePresence>
        {isOffline && (
          <motion.div
            key="offline-banner"
            initial={{ opacity: 0, y: -12 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -12 }}
            className="fixed top-2 left-1/2 -translate-x-1/2 z-50 pointer-events-none"
          >
            <div
              className="flex items-center gap-2 px-3 py-1.5 rounded-full text-xs font-bold"
              style={{
                background: "rgba(15,23,42,0.85)",
                color: "rgba(253,224,71,0.95)",
                border: "1px solid rgba(253,224,71,0.4)",
                backdropFilter: "blur(8px)",
              }}
            >
              <span>📡</span>
              <span>Modo sin conexión</span>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* 💥 Fullscreen STOP flash — fires the instant time runs out / STOP is hit */}
      <AnimatePresence>
        {stopFlash && (
          <motion.div
            key="stopflash"
            initial={{ opacity: 0, scale: 0.6 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0, scale: 1.2 }}
            transition={{ duration: 0.18 }}
            className="fixed inset-0 z-[9999] flex items-center justify-center pointer-events-none"
            style={{
              background: "radial-gradient(circle, rgba(220,38,38,0.85) 0%, rgba(127,29,29,0.95) 100%)",
            }}
          >
            <motion.div
              initial={{ scale: 0.4, rotate: -8 }}
              animate={{ scale: [0.4, 1.25, 1], rotate: [-8, 4, 0] }}
              transition={{ duration: 0.55, times: [0, 0.55, 1] }}
              className="font-black tracking-wider"
              style={{
                fontFamily: "'Baloo 2', sans-serif",
                fontSize: "clamp(120px, 28vw, 280px)",
                color: "#fff",
                textShadow: "0 8px 30px rgba(0,0,0,0.5), 0 0 80px rgba(255,255,255,0.4)",
                lineHeight: 1,
              }}
            >
              STOP!
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      <div className="flex-1 flex flex-col max-w-2xl mx-auto w-full">

        {rewardedAdType && !adsBlocked && (
          <RewardedAd
            rewardType={rewardedAdType === "double" ? "points" : rewardedAdType}
            rewardAmount={
              rewardedAdType === "extraTime" ? 30 :
              rewardedAdType === "double" ? totalScore : 0
            }            onComplete={handleRewardedComplete}
            onSkip={() => {
              resumeGameTimer();
              window.dispatchEvent(new Event("stop:rewarded-ad-resume"));
              pendingHintRef.current = null;
              setRewardedAdType(null);
            }}
            playerId={player?.id}
            isPremium={adsBlocked}
          />
        )}

        {showPremiumModal && (
          <PremiumModal
            open={showPremiumModal}
            onClose={() => setShowPremiumModal(false)}
            playerId={player?.id || "guest"}
            playerName={player?.name || ""}
            isPremium={isPremium}
          />
        )}

        <ReviewPromptCard
          open={reviewPrompt.open}
          onClose={reviewPrompt.close}
          onRated={reviewPrompt.markRated}
          onSnooze={reviewPrompt.snooze}
          onDismissForever={reviewPrompt.dontAskAgain}
        />

        <FirstVictoryCelebration
          open={showFirstWin}
          xpGained={lastWinXp}
          onClose={() => setShowFirstWin(false)}
          onEnableNotifications={() => {
            // Complete permission, service-worker and server registration in one place.
            setLocation("/notifications");
          }}
        />

        <ShareResultsModal
          open={showShareModal}
          onClose={() => setShowShareModal(false)}
          letter={currentLetter}
          playerScore={totalScore}
          aiScore={aiTotalScore}
          categories={categories}
          results={results?.results || {}}
          t={t.game}
          bluffResults={bluffResults.length > 0 ? bluffResults : undefined}
          aiJudged={
            playerJudgedAi !== null && aiBluffReveal
              ? { wasCorrect: playerJudgedAi === aiBluffReveal.wasActuallyBluffing, category: aiBluffReveal.category }
              : null
          }
          onShared={() => recordExternalStat(player?.id, { timesShared: 1 })}
        />

        <ClipGenerator
          open={showClipModal}
          onClose={() => setShowClipModal(false)}
          playerName={player?.name ?? "Jugador"}
          letter={currentLetter}
          totalScore={totalScore}
          language={getCurrentLang()}
          context={{
            mode: "solo",
            opponentBestScore: aiTotalScore,
          }}
          entries={categories
            .map((cat) => {
              const r = (results?.results ?? {})[cat]?.player;
              return { category: cat, word: r?.response ?? "—", score: r?.score ?? 0 };
            })
            .sort((a, b) => b.score - a.score)
            .slice(0, 4)}
          onShared={() => recordExternalStat(player?.id, { timesShared: 1 })}
        />

        <HalloweenGameTheme active={isHalloweenActive() && isHalloweenModeEnabled() && gameState === "PLAYING"} />
        <HalloweenAmbience active={isHalloweenActive() && isHalloweenModeEnabled() && gameState === "PLAYING"} muted={muted} heavy={halloweenScareAfterglow || !!halloweenScare} />
        <AnimatePresence>{halloweenScare && <HalloweenScareOverlay scare={halloweenScare} muted={muted} reducedEffects={false} onDone={() => { setHalloweenScare(null); setHalloweenScareAfterglow(true); window.setTimeout(() => setHalloweenScareAfterglow(false), 3000); }} />}</AnimatePresence>

        {/* Achievement toast notification */}
        <AchievementToast
          achievement={newlyUnlocked}
          onDone={clearNewlyUnlocked}
          tAchievements={t.achievements as unknown as { [key: string]: string; new: string; xpBonus: string }}
        />

        {/* Collection toast — surfaces rare/epic/legendary new words */}
        <CollectionToast word={lastDiscovered} onDone={clearLastDiscovered} />

        {/* Mode badges row */}
        <div className="flex items-center justify-center gap-2 mb-3 flex-wrap">
          {tutorialActive && (
            <div
              className="flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-black"
              style={{ background: "linear-gradient(135deg, #4ade80, #22c55e)", color: "#0d1757" }}
              title={`${ftue.gamesPlayed + 1} / ${ftue.tutorialGamesTotal}`}
            >
              🎓 {(t as unknown as { ftue: { tutorialBadge: string } }).ftue.tutorialBadge} {ftue.gamesPlayed + 1}/{ftue.tutorialGamesTotal}
            </div>
          )}
          {isQuickMode && (
            <div
              className="flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-black"
              style={{ background: "linear-gradient(135deg, hsl(48 96% 57%), hsl(6 90% 55%))", color: "#0d1757" }}
            >
              <Zap size={12} /> {t.game.quickMode}
            </div>
          )}
          {isChaosMode && (
            <motion.div
              animate={{ scale: [1, 1.05, 1] }}
              transition={{ repeat: Infinity, duration: 2 }}
              className="flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-black"
              style={{ background: "linear-gradient(135deg, #7c3aed, #4c1d95)", color: "white" }}
            >
              🌀 {(t.game as Record<string,string>).chaosMode ?? "MODO CAOS"}
            </motion.div>
          )}
          {/* Random event badge */}
          <AnimatePresence>
            {randomEvent && (
              <motion.div
                key={randomEvent}
                initial={{ scale: 0, opacity: 0 }}
                animate={{ scale: 1, opacity: 1 }}
                exit={{ scale: 0, opacity: 0 }}
                transition={{ type: "spring", bounce: 0.5 }}
                className="flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-black"
                style={{
                  background:
                    randomEvent === "double_xp" ? "linear-gradient(135deg, rgba(249,168,37,0.9), rgba(234,88,12,0.9))" :
                    randomEvent === "easy_letter" ? "linear-gradient(135deg, rgba(34,197,94,0.9), rgba(21,128,61,0.9))" :
                    randomEvent === "hidden_category" ? "linear-gradient(135deg, rgba(59,130,246,0.9), rgba(37,99,235,0.9))" :
                    randomEvent === "time_bomb" ? "linear-gradient(135deg, rgba(239,68,68,0.9), rgba(185,28,28,0.9))" :
                    "linear-gradient(135deg, rgba(139,92,246,0.9), rgba(109,40,217,0.9))",
                  color: "white",
                }}
              >
                {randomEvent === "double_xp" && <><Star size={11} fill="white" /> {t.game.doubleXp}</>}
                {randomEvent === "easy_letter" && <>🍀 {t.game.easyLetter}</>}
                {randomEvent === "speed" && <><Zap size={11} fill="white" /> {t.game.speedBonus}</>}
                {randomEvent === "hidden_category" && <>🔍 {t.game.hiddenCategory}</>}
                {randomEvent === "time_bomb" && <>💣 {t.game.timeBomb}</>}
              </motion.div>
            )}
          </AnimatePresence>
          {/* 🔥 Racha badge — bolder, with explicit point multiplier */}
          <AnimatePresence>
            {combo >= 2 && (() => {
              const mult = combo >= 4 ? 2 : 1.5;
              const isMax = combo >= 4;
              return (
                <motion.div
                  key={`combo-${combo}`}
                  initial={{ scale: 0, rotate: -20, y: -10 }}
                  animate={{ scale: 1, rotate: 0, y: 0 }}
                  exit={{ scale: 0 }}
                  transition={{ type: "spring", bounce: 0.7 }}
                  className="flex items-center gap-1.5 px-3.5 py-1.5 rounded-full text-sm font-black shadow-lg"
                  style={{
                    background: isMax
                      ? "linear-gradient(135deg, #f59e0b, #dc2626, #f59e0b)"
                      : "linear-gradient(135deg, rgba(239,68,68,0.95), rgba(220,38,38,0.95))",
                    color: "white",
                    backgroundSize: isMax ? "200% 100%" : undefined,
                    boxShadow: isMax
                      ? "0 0 18px rgba(245,158,11,0.6), 0 0 36px rgba(220,38,38,0.4)"
                      : "0 4px 12px rgba(220,38,38,0.4)",
                    animation: isMax ? "comboShine 1.4s linear infinite" : undefined,
                  }}
                >
                  <Flame size={14} fill="white" />
                  <span>RACHA x{combo}</span>
                  <span className="bg-black/30 rounded-full px-1.5 py-0.5 text-xs ml-0.5">×{mult} pts</span>
                </motion.div>
              );
            })()}
          </AnimatePresence>
        </div>

        {/* IMPOSSIBLE clip-moment banner — fires on new personal best */}
        <AnimatePresence>
          {showImpossibleBanner && (
            <motion.div
              key="impossible-banner"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              className="fixed inset-0 z-[60] flex flex-col items-center justify-center pointer-events-none overflow-hidden"
              style={{ background: "rgba(0,0,0,0.88)" }}
            >
              <motion.div
                initial={{ scale: 0.3, rotate: -8 }}
                animate={{ scale: [0.3, 1.25, 1.0], rotate: [-8, 4, 0] }}
                transition={{ duration: 0.55, ease: "backOut" }}
                className="text-center px-8"
              >
                <motion.p
                  animate={{ textShadow: ["0 0 0px #f9a825", "0 0 60px #f9a825", "0 0 20px #f9a825"] }}
                  transition={{ repeat: Infinity, duration: 0.6, repeatType: "reverse" }}
                  className="font-black uppercase leading-none"
                  style={{ fontSize: "clamp(3.5rem,18vw,7rem)", color: "#f9a825", fontFamily: "'Baloo 2', sans-serif", letterSpacing: "-0.02em" }}
                >
                  {lang === "en" ? "IMPOSSIBLE" : lang === "pt" ? "IMPOSSÍVEL" : lang === "fr" ? "IMPOSSIBLE" : "IMPOSIBLE"}
                </motion.p>
                <p className="text-white/80 font-black text-base mt-3">
                  {lang === "en" ? "New personal record 🏆" : lang === "pt" ? "Novo recorde pessoal 🏆" : lang === "fr" ? "Nouveau record personnel 🏆" : "Nuevo récord personal 🏆"}
                </p>
              </motion.div>
            </motion.div>
          )}
        </AnimatePresence>

        {/* Insane Mode activation banner — full-screen flash */}
        <AnimatePresence>
          {showInsaneBanner && (
            <motion.div
              key="insane-banner"
              initial={{ opacity: 0, scale: 0.8 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 1.1 }}
              transition={{ type: "spring", bounce: 0.4 }}
              className="fixed inset-0 z-50 flex flex-col items-center justify-center pointer-events-none"
              style={{ background: "rgba(185,28,28,0.82)", backdropFilter: "blur(4px)" }}
            >
              <motion.div
                animate={{ scale: [1, 1.08, 1], rotate: [-1, 1, -1, 1, 0] }}
                transition={{ repeat: 2, duration: 0.4 }}
                className="text-center px-8"
              >
                <p className="text-7xl mb-3">🔥</p>
                <p className="text-white font-black text-3xl tracking-wide uppercase" style={{ fontFamily: "'Baloo 2', sans-serif" }}>
                  {lang === "en" ? "INSANE MODE!" : lang === "pt" ? "MODO INSANO!" : lang === "fr" ? "MODE INSANE !" : "¡MODO INSANO!"}
                </p>
                <p className="text-red-200 font-bold text-sm mt-2 opacity-80">
                  {lang === "en" ? "30s rounds — no mercy" : lang === "pt" ? "Rondas de 30s — sem piedade" : lang === "fr" ? "Rondes de 30s — sans pitié" : "Rondas de 30s — sin piedad"}
                </p>
              </motion.div>
            </motion.div>
          )}
        </AnimatePresence>

        {/* Header Stats */}
        <div
          className="flex justify-between items-center rounded-2xl p-4 mb-5 backdrop-blur-md"
          style={{
            background: insaneMode ? "rgba(185,28,28,0.3)" : "rgba(0,0,0,0.2)",
            border: insaneMode ? "1.5px solid rgba(239,68,68,0.5)" : undefined,
            transition: "background 0.5s, border 0.5s",
          }}
        >
          <div className="text-center">
            {insaneMode ? (
              <motion.p
                animate={{ opacity: [1, 0.5, 1] }}
                transition={{ repeat: Infinity, duration: 0.8 }}
                className="text-xs font-black uppercase"
                style={{ color: "#f87171" }}
              >
                🔥 INSANO
              </motion.p>
            ) : (
              <p className="text-xs text-white/60 font-bold uppercase">{t.game.round}</p>
            )}
            <p className="text-2xl font-display font-bold">{round}/{maxRounds}</p>
          </div>
          <div className="text-center border-l border-r border-white/20 px-6">
            <p className="text-xs text-white/60 font-bold uppercase">{t.game.you}</p>
            <p className="text-2xl font-display font-black text-secondary">{totalScore}</p>
            {personalBest > 0 && (
              <p className="text-[10px] text-white/35 font-bold mt-0.5">
                🏆 {personalBest}
              </p>
            )}
          </div>
          <div className="text-center">
            <p className="text-xs text-white/60 font-bold uppercase">
              {aiPersonality.emoji} {aiPersonality.name}
            </p>
            <p className="text-2xl font-display font-bold">{aiTotalScore}</p>
          </div>
        </div>

        <AnimatePresence mode="wait">

          {/* LOBBY */}
          {gameState === "LOBBY" && (
            <motion.div
              key="lobby"
              initial={{ opacity: 0, y: 20 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -20 }}
              className="flex-1 flex flex-col items-center justify-center text-center space-y-8"
            >
              <HalloweenBanner className="mb-3" />
              <div>
                <h2 className="text-4xl font-display font-bold mb-2">{t.home.soloVsAI}</h2>
                {packId !== "classic" && (
                  <motion.div
                    initial={{ opacity: 0, scale: 0.9 }}
                    animate={{ opacity: 1, scale: 1 }}
                    className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full mt-1"
                    style={{ background: `${activePack.color}22`, border: `1.5px solid ${activePack.color}55` }}
                  >
                    <span className="text-sm">{activePack.icon}</span>
                    <span className="text-xs font-black" style={{ color: activePack.color }}>
                      {activePack.name[(lang as "es"|"en"|"pt"|"fr")] || activePack.name.es}
                    </span>
                  </motion.div>
                )}
              </div>
              <Button size="xl" onClick={startGame}>{t.game.round} {round}</Button>

              {isPremium ? (
                <button
                  onClick={() => setShowPremiumModal(true)}
                  className="flex items-center gap-2 px-4 py-2 rounded-xl text-sm font-bold transition-all"
                  style={{ background: "rgba(249,168,37,0.15)", border: "1px solid rgba(249,168,37,0.4)", color: "#f9a825" }}
                >
                  <Crown size={16} /> {t.premium.active}
                </button>
              ) : (
                <>
                  {/* Banner solo en navegador web (se auto-oculta dentro del TWA). */}
                  <BannerAd isPremium={adsBlocked} />
                </>
              )}
            </motion.div>
          )}

          {/* SPINNING */}
          {gameState === "SPINNING" && (
            <motion.div
              key="spinning"
              initial={{ opacity: 0, scale: 0.9 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0 }}
              className="flex-1 flex flex-col items-center justify-center gap-6"
            >
              {/* Event announcement card */}
              <AnimatePresence>
                {randomEvent && (
                  <motion.div
                    initial={{ y: -30, opacity: 0, scale: 0.85 }}
                    animate={{ y: 0, opacity: 1, scale: 1 }}
                    transition={{ type: "spring", bounce: 0.55, delay: 0.15 }}
                    className="w-full max-w-xs rounded-2xl p-4 text-center"
                    style={{
                      background:
                        randomEvent === "double_xp" ? "linear-gradient(135deg, rgba(249,168,37,0.2), rgba(234,88,12,0.15))" :
                        randomEvent === "easy_letter" ? "linear-gradient(135deg, rgba(34,197,94,0.2), rgba(21,128,61,0.15))" :
                        randomEvent === "hidden_category" ? "linear-gradient(135deg, rgba(59,130,246,0.2), rgba(37,99,235,0.15))" :
                        randomEvent === "time_bomb" ? "linear-gradient(135deg, rgba(239,68,68,0.2), rgba(185,28,28,0.15))" :
                        "linear-gradient(135deg, rgba(139,92,246,0.2), rgba(109,40,217,0.15))",
                      border:
                        randomEvent === "double_xp" ? "2px solid rgba(249,168,37,0.5)" :
                        randomEvent === "easy_letter" ? "2px solid rgba(34,197,94,0.5)" :
                        randomEvent === "hidden_category" ? "2px solid rgba(59,130,246,0.5)" :
                        randomEvent === "time_bomb" ? "2px solid rgba(239,68,68,0.5)" :
                        "2px solid rgba(139,92,246,0.5)",
                    }}
                  >
                    <p className="text-white/50 text-xs font-bold uppercase mb-1">{t.game.eventBanner}</p>
                    <p className="text-white font-black text-xl mb-0.5">
                      {randomEvent === "double_xp" && `⭐ ${t.game.doubleXp}`}
                      {randomEvent === "easy_letter" && `🍀 ${t.game.easyLetter}`}
                      {randomEvent === "speed" && `⚡ ${t.game.speedBonus}`}
                      {randomEvent === "hidden_category" && `🔍 ${t.game.hiddenCategory}`}
                      {randomEvent === "time_bomb" && `💣 ${t.game.timeBomb}`}
                    </p>
                    <p className="text-white/60 text-xs">
                      {randomEvent === "double_xp" && t.game.doubleXpSubtitle}
                      {randomEvent === "easy_letter" && t.game.easyLetterSubtitle}
                      {randomEvent === "speed" && t.game.speedBonusSubtitle}
                      {randomEvent === "hidden_category" && t.game.hiddenCategorySubtitle}
                      {randomEvent === "time_bomb" && t.game.timeBombSubtitle}
                    </p>
                  </motion.div>
                )}
              </AnimatePresence>

              <h3 className="text-2xl font-display font-bold animate-pulse">{t.game.spinningLetter}</h3>
              <Roulette muted={muted} isSpinning={true} targetLetter={currentLetter} onSpinComplete={handleSpinComplete} />
            </motion.div>
          )}

          {/* CARD REVEAL */}
          {gameState === "CARD_REVEAL" && activeCard && (() => {
            const card = POWER_CARDS[activeCard];
            const nameKey = `${activeCard}_name` as keyof typeof t.powerCards;
            const descKey = `${activeCard}_desc` as keyof typeof t.powerCards;
            const isAuto = card.timing === "auto" || card.timing === "auto_results";
            return (
              <motion.div
                key="card-reveal"
                initial={{ opacity: 0, scale: 0.8 }}
                animate={{ opacity: 1, scale: 1 }}
                exit={{ opacity: 0, scale: 0.8 }}
                className="flex-1 flex flex-col items-center justify-center gap-6 px-4"
              >
                <motion.p
                  initial={{ opacity: 0, y: -20 }}
                  animate={{ opacity: 1, y: 0 }}
                  className="text-lg font-bold uppercase tracking-widest text-yellow-400"
                >
                  {t.powerCards.title}
                </motion.p>

                {/* Card flip */}
                <motion.div
                  initial={{ rotateY: 180, scale: 0.7 }}
                  animate={{ rotateY: 0, scale: 1 }}
                  transition={{ type: "spring", stiffness: 150, damping: 18, delay: 0.15 }}
                  className="relative w-56 h-80 rounded-3xl flex flex-col items-center justify-center gap-4 shadow-2xl border-4"
                  style={{
                    background: `linear-gradient(145deg, ${card.color}33, ${card.color}11)`,
                    borderColor: card.color,
                    boxShadow: `0 0 40px ${card.color}55`,
                  }}
                >
                  <motion.div
                    initial={{ scale: 0 }}
                    animate={{ scale: 1 }}
                    transition={{ delay: 0.4, type: "spring", stiffness: 200 }}
                    className="text-8xl"
                  >
                    {card.emoji}
                  </motion.div>
                  <div className="text-center px-4">
                    <p className="font-display font-black text-xl text-white">
                      {t.powerCards[nameKey] as string}
                    </p>
                    <p className="text-sm mt-1 opacity-80 text-white/80">
                      {t.powerCards[descKey] as string}
                    </p>
                  </div>
                  {isAuto && (
                    <span
                      className="text-xs font-bold px-3 py-1 rounded-full"
                      style={{ background: `${card.color}44`, color: card.color }}
                    >
                      {t.powerCards.autoApply}
                    </span>
                  )}
                </motion.div>

                <motion.button
                  initial={{ opacity: 0, y: 20 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ delay: 0.6 }}
                  onClick={proceedFromCardReveal}
                  className="px-10 py-3 rounded-2xl font-black text-lg text-white shadow-xl"
                  style={{ background: card.color }}
                >
                  {t.powerCards.proceed}
                </motion.button>

                {/* Letter reminder */}
                <p className="text-3xl font-black opacity-60">
                  {t.game.letter}: <span className="text-yellow-400">{currentLetter}</span>
                </p>
              </motion.div>
            );
          })()}

          {/* PLAYING */}
          {gameState === "PLAYING" && (
            <motion.div
              key="playing"
              initial={{ opacity: 0, x: 50 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: -50 }}
              className="flex-1 flex flex-col"
            >
              {/* Panic overlay — red pulse when < 10s */}
              <AnimatePresence>
                {timeLeft <= 10 && timeLeft > 0 && (
                  <motion.div
                    key="panic-overlay"
                    initial={{ opacity: 0 }}
                    animate={{ opacity: [0, 0.18, 0] }}
                    transition={{ duration: 0.4, repeat: Infinity, repeatType: "loop" }}
                    className="fixed inset-0 z-10 pointer-events-none"
                    style={{ background: "radial-gradient(ellipse at center, rgba(220,38,38,0.5) 0%, transparent 70%)" }}
                  />
                )}
              </AnimatePresence>

              <div
                className="flex items-center gap-4 mb-5 p-4 rounded-2xl shadow-lg border-2 transition-colors duration-500"
                style={{
                  background: timeLeft <= 10 ? "rgba(185,28,28,0.5)" : "hsl(222 47% 20%)",
                  borderColor: timeLeft <= 10 ? "rgba(239,68,68,0.6)" : "rgba(255,255,255,0.1)",
                }}
              >
                {/* Letter */}
                <motion.div
                  animate={timeLeft <= 10 ? { scale: [1, 1.1, 1] } : {}}
                  transition={{ duration: 0.4, repeat: Infinity }}
                  className="w-16 h-16 bg-white rounded-full flex items-center justify-center text-primary font-display font-black text-4xl shadow-inner flex-shrink-0"
                >
                  {currentLetter}
                </motion.div>
                {/* Timer bar */}
                <div className="flex-1">
                  <div className="flex justify-between items-center mb-1">
                    <span className="font-bold text-sm text-white/70">{t.game.round}</span>
                    <div className="flex items-center gap-2">
                      <motion.span
                        key={isRandomMode ? "rand" : randomEvent === "time_bomb" ? "bomb" : timeLeft}
                        initial={{ scale: timeLeft <= 10 && randomEvent !== "time_bomb" && !isRandomMode ? 1.4 : 1 }}
                        animate={isRandomMode ? { opacity: [0.6, 1, 0.6] } : { scale: 1 }}
                        transition={isRandomMode ? { duration: 1.2, repeat: Infinity } : undefined}
                        className={
                          isRandomMode
                            ? "text-purple-300 font-black text-lg"
                            : randomEvent === "time_bomb"
                              ? "text-red-400 font-black text-lg animate-pulse"
                              : timeLeft <= 10 ? "text-red-300 font-black text-lg" : timeLeft <= 25 ? "text-yellow-300 font-black" : "font-bold"
                        }
                      >
                        {isRandomMode ? "🎲 ¿?" : randomEvent === "time_bomb" ? "💣?" : `${timeLeft}s`}
                      </motion.span>
                      {/* Mute toggle */}
                      <button
                        onClick={handleToggleMute}
                        className="ml-1 text-white/40 hover:text-white/80 transition-colors"
                        title={muted ? "Activar sonido" : "Silenciar"}
                      >
                        {muted ? <VolumeX className="w-4 h-4" /> : <Volume2 className="w-4 h-4" />}
                      </button>
                    </div>
                  </div>
                  {isRandomMode ? (
                    /* Random mode — animated mystery bar, no real progress shown */
                    <div className="h-2.5 w-full rounded-full overflow-hidden bg-purple-900/40">
                      <motion.div
                        className="h-full"
                        style={{ background: "linear-gradient(90deg, #a855f7, #ec4899, #a855f7)", backgroundSize: "200% 100%" }}
                        animate={{ backgroundPosition: ["0% 0%", "100% 0%"] }}
                        transition={{ duration: 1.5, repeat: Infinity, ease: "linear" }}
                      />
                    </div>
                  ) : (
                    <Progress
                      value={(timeLeft / roundTime) * 100}
                      indicatorClass={timeLeft <= 10 ? "bg-red-500" : timeLeft <= 25 ? "bg-yellow-400" : "bg-green-400"}
                    />
                  )}
                </div>
              </div>

              {/* Power Card active badge */}
              {activeCard && (() => {
                const card = POWER_CARDS[activeCard];
                const nameKey = `${activeCard}_name` as keyof typeof t.powerCards;
                const isPlayingCard = card.timing === "playing";
                const isUsed = cardUsed;
                return (
                  <motion.div
                    initial={{ opacity: 0, y: -10 }}
                    animate={{ opacity: 1, y: 0 }}
                    className="mb-3 flex items-center gap-3 px-3 py-2 rounded-2xl border"
                    style={{
                      background: `${card.color}18`,
                      borderColor: `${card.color}55`,
                    }}
                  >
                    <span className="text-2xl">{card.emoji}</span>
                    <div className="flex-1">
                      <p className="text-xs font-black" style={{ color: card.color }}>
                        {t.powerCards[nameKey] as string}
                      </p>
                      {selectingSabotage && (
                        <p className="text-xs text-white/60">{t.powerCards.sabotage_pick}</p>
                      )}
                      {sabotageCategory && (
                        <p className="text-xs text-white/60">{t.powerCards.sabotage_active} — {sabotageCategory}</p>
                      )}
                    </div>
                    {isPlayingCard && !isUsed && !selectingSabotage && !sabotageCategory && (
                      <button
                        onClick={() => {
                          if (activeCard === "lightning") {
                            setCardUsed(true);
                            handleStop();
                          } else if (activeCard === "sabotage") {
                            setSelectingSabotage(true);
                          }
                        }}
                        className="px-3 py-1 rounded-xl text-xs font-black text-white"
                        style={{ background: card.color }}
                      >
                        {t.powerCards.use}
                      </button>
                    )}
                    {isUsed && (
                      <span className="text-xs font-bold opacity-40">{t.powerCards.passive}</span>
                    )}
                  </motion.div>
                );
              })()}

              <div className="mb-3 flex justify-end">
                <button type="button" onClick={openInGameHelp} className="rounded-full border border-cyan-400/40 bg-cyan-400/10 px-3 py-1 text-xs font-bold text-cyan-200 hover:bg-cyan-400/20">
                  {lang === "en" ? "How to play?" : lang === "pt" ? "Como jogar?" : lang === "fr" ? "Comment jouer ?" : "¿Cómo se juega?"}
                </button>
              </div>
              <div className="grid grid-cols-2 gap-2 mb-3">
                {!rewardedUsed && isPremium && (
                  <button
                    onClick={() => { closeInGameHelp(); setTimeLeft(prev => prev + 20); setRewardedUsed(true); }}
                    className={"flex items-center justify-center gap-2 py-2 px-3 rounded-xl border border-yellow-400/50 bg-yellow-400/15 text-yellow-300 text-xs font-bold hover:bg-yellow-400/25 transition-all " + (showInGameHelp && activeHelpSteps[tutorialHelpStep]?.target === "time" ? "ring-4 ring-cyan-300 ring-offset-2 ring-offset-slate-950" : "")}
                  >
                    ⭐ +20s
                  </button>
                )}
                {!rewardedUsed && !isPremium && !REWARDED_ADS_DISABLED && (
                  <button
                    onClick={() => { closeInGameHelp(); setRewardedAdType("extraTime"); }}
                    className={"flex items-center justify-center gap-2 py-2 px-3 rounded-xl border border-yellow-500/30 bg-yellow-500/10 text-yellow-300 text-xs font-bold hover:bg-yellow-500/20 transition-all " + (showInGameHelp && activeHelpSteps[tutorialHelpStep]?.target === "time" ? "ring-4 ring-cyan-300 ring-offset-2 ring-offset-slate-950" : "")}
                  >
                    <Tv2 className="w-3.5 h-3.5" /> +30s
                  </button>
                )}
                {!hintUsed && !isPremium && !REWARDED_ADS_DISABLED && (
                  <button
                    onClick={async () => {
                      const empty = categories.find(c => !(responses[c] && responses[c].trim().length > 0));
                      if (!empty) {
                        toast({ title: lang === "en" ? "Leave a category empty for the hint" : lang === "pt" ? "Deixa uma categoria vazia para receber a pista" : lang === "fr" ? "Laisse une catégorie vide pour recevoir l'indice" : "Deja una categoría vacía para recibir la pista" });
                        return;
                      }
                      const hintLetter = currentLetter.trim().toUpperCase();
                      const word = await getHintWord(hintLetter, empty);
                      const normalizedWord = word.trim().toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
                      const normalizedLetter = hintLetter.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
                      if (!word || !normalizedWord.startsWith(normalizedLetter)) {
                        toast({ title: lang === "en" ? "No valid hint available right now" : lang === "pt" ? "No hay una pista válida disponible ahora" : "No hay una pista válida disponible ahora" });
                        return;
                      }
                      pendingHintRef.current = { category: empty, word };
                      closeInGameHelp();
                      setRewardedAdType("hint");
                    }}
                    className={"flex items-center justify-center gap-2 py-2 px-3 rounded-xl border border-cyan-500/30 bg-cyan-500/10 text-cyan-300 text-xs font-bold hover:bg-cyan-500/20 transition-all " + (showInGameHelp && activeHelpSteps[tutorialHelpStep]?.target === "hint" ? "ring-4 ring-cyan-300 ring-offset-2 ring-offset-slate-950" : "")}
                  >
                    💡 {lang === "en" ? "Hint" : lang === "pt" ? "Dica" : lang === "fr" ? "Indice" : "Pista"}
                  </button>
                )}
                {!hintUsed && isPremium && (
                  <button
                    onClick={async () => {
                      const empty = categories.find(c => !(responses[c] && responses[c].trim().length > 0));
                      if (empty) {
                        const word = await getHintWord(currentLetter, empty);
                        if (!word) {
                          toast({ title: lang === "en" ? "No valid hint available right now" : lang === "pt" ? "Não há uma pista válida disponível agora" : lang === "fr" ? "Aucune piste valide disponible pour le moment" : "No hay una pista válida disponible ahora", variant: "destructive" });
                          return;
                        }
                        setResponses(prev => ({ ...prev, [empty]: word }));
                        setHintReveal({ category: empty, word });
                        setTimeout(() => setHintReveal(null), 3500);
                      } else {
                        toast({ title: lang === "en" ? "Leave a category empty for the hint" : lang === "pt" ? "Deixa uma categoria vazia para a pista" : lang === "fr" ? "Laisse une catégorie vide pour l'indice" : "Deja una categoría vacía para recibir la pista" });
                        return;
                      }
                      setHintUsed(true);
                      closeInGameHelp();
                    }}
                    className={"flex items-center justify-center gap-2 py-2 px-3 rounded-xl border border-cyan-400/50 bg-cyan-400/15 text-cyan-300 text-xs font-bold hover:bg-cyan-400/25 transition-all " + (showInGameHelp && activeHelpSteps[tutorialHelpStep]?.target === "hint" ? "ring-4 ring-cyan-300 ring-offset-2 ring-offset-slate-950" : "")}
                  >
                    ⭐ 💡 {lang === "en" ? "Hint" : lang === "pt" ? "Dica" : lang === "fr" ? "Indice" : "Pista"}
                  </button>
                )}
              </div>

              <InGameHelpGuide
                open={showInGameHelp}
                step={tutorialHelpStep}
                steps={activeHelpSteps}
                lang={lang}
                onNext={advanceInGameHelp}
                onSkip={closeInGameHelp}
              />

              {hintReveal && (
                <motion.div
                  initial={{ opacity: 0, y: -8 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0 }}
                  className="mb-3 py-2 px-3 rounded-xl text-center text-xs font-bold"
                  style={{ background: "rgba(34,211,238,0.15)", border: "1px solid rgba(34,211,238,0.4)", color: "#67e8f9" }}
                >
                  💡 {hintReveal.category}: <span className="text-white">{hintReveal.word}…</span>
                </motion.div>
              )}

              {/* Bluff hint bar */}
              <div className="flex items-center justify-between mb-2 px-1">
                <p className="text-xs text-white/40">{t.bluff.bluffHint}</p>
                <p className="text-xs font-bold" style={{ color: bluffedCategories.size > 0 ? "#a855f7" : "rgba(255,255,255,0.3)" }}>
                  🎭 {bluffedCategories.size}/2
                </p>
              </div>

              <div className="space-y-2 flex-1 overflow-y-auto pb-28">
                {categories.map((category, catIdx) => {
                  const isSabotaged = sabotageCategory === category;
                  const canSabotage = selectingSabotage && !sabotageCategory;
                  const isBluffed = bluffedCategories.has(category);
                  const canBluff = !isBluffed && bluffedCategories.size >= 2;
                  const isHidden = randomEvent === "hidden_category" && catIdx === hiddenCategoryIdx;
                  return (
                    <div
                      key={category}
                      className={"relative bg-card p-3 rounded-xl border transition-all " + (showInGameHelp && activeHelpSteps[tutorialHelpStep]?.target === "answers" ? "ring-4 ring-cyan-300 ring-offset-2 ring-offset-slate-950" : "")}
                      style={{
                        borderColor: isBluffed ? "#a855f7" : isHidden ? "rgba(59,130,246,0.5)" : isSabotaged ? "#ef4444" : canSabotage ? "#ef444466" : "rgba(255,255,255,0.05)",
                        background: isBluffed ? "rgba(168,85,247,0.08)" : isHidden ? "rgba(59,130,246,0.06)" : undefined,
                      }}
                    >
                      <div className="flex items-center justify-between mb-1">
                        <label className="text-xs font-black uppercase tracking-wider" style={{ color: isHidden ? "#60a5fa" : undefined }}>
                          {isHidden ? "??? 🔍" : category}
                        </label>
                        {!isSabotaged && (
                          <button
                            onClick={() => toggleBluff(category)}
                            disabled={canBluff}
                            className={`text-xs px-2 py-0.5 rounded-lg font-bold transition-all ${
                              isBluffed
                                ? "bg-purple-500 text-white"
                                : canBluff
                                ? "bg-white/5 text-white/20 cursor-not-allowed"
                                : "bg-white/10 text-white/50 hover:bg-purple-500/30 hover:text-purple-300"
                            }`}
                          >
                            {isBluffed ? t.bluff.toggleOn : "🎭"}
                          </button>
                        )}
                      </div>
                      {isSabotaged ? (
                        <div className="flex items-center gap-2 py-2 text-red-400 font-bold">
                          <span>❌</span> <span className="text-sm opacity-70">Categoría anulada para la IA</span>
                        </div>
                      ) : (
                        <Input
                          value={responses[category] || ""}
                          onChange={e => { sound.playKeyClick(); setResponses(prev => ({ ...prev, [category]: e.target.value.toUpperCase() })); }}
                          placeholder={isBluffed ? `${category}... 🎭` : `${category}...`}
                          autoComplete="off"
                          autoCorrect="off"
                          className={isBluffed ? "border-purple-500/50 bg-purple-900/20" : ""}
                        />
                      )}
                      {canSabotage && (
                        <button
                          onClick={() => {
                            setSabotageCategory(category);
                            setSelectingSabotage(false);
                            setCardUsed(true);
                          }}
                          className="absolute inset-0 rounded-xl bg-red-500/20 flex items-center justify-center font-black text-red-300 text-sm border-2 border-red-500/50"
                        >
                          ❌ SABOTEAR
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>

              <div className="fixed bottom-4 left-0 w-full px-4 z-20">
                <div className="max-w-2xl mx-auto space-y-2">
                  {/* 🕵️ ESPÍA — Robar respuesta de la IA. Free: 1 uso, Premium: 2 usos. -10 pts cada uso. */}
                  {spyUsesLeft > 0 && (
                    <motion.button
                      initial={{ opacity: 0, y: 8 }}
                      animate={{ opacity: 1, y: 0 }}
                      whileTap={{ scale: 0.97 }}
                      disabled={spyLoading}
                      onClick={async () => {
                        if (spyUsesLeft <= 0 || spyLoading) return;
                        setSpyLoading(true);
                        try {
                          // Pick a random category not yet filled by the player (or any if all filled)
                          const empty = categoriesRef.current.filter(c => !(responsesRef.current[c]?.trim()));
                          const pool = empty.length > 0 ? empty : categoriesRef.current;
                          const cat = pool[Math.floor(Math.random() * pool.length)];
                          const url = `${getApiUrl()}/api/game/peek?letter=${encodeURIComponent(currentLetterRef.current)}&category=${encodeURIComponent(cat)}&language=${encodeURIComponent(getCurrentLang())}`;
                          let word = "—";
                          try {
                            const r = await fetch(url);
                            const data = await r.json().catch(() => ({}));
                            word = (data?.word as string) || "—";
                          } catch {
                            // 📡 Offline fallback: usa el diccionario cacheado.
                            if (getCachedOfflineBundle()) {
                              const local = getAiWordOffline(currentLetterRef.current, cat, getCurrentLang());
                              if (local) {
                                word = local.charAt(0).toUpperCase() + local.slice(1);
                                setIsOffline(true);
                              }
                            }
                          }
                          setSpyUsesLeft(prev => Math.max(0, prev - 1));
                          setSpyUsesThisRound(prev => prev + 1);
                          setSpyReveal({ category: cat, word });
                          vibrate([30, 20, 30]);
                          // Auto-dismiss after 5 seconds
                          setTimeout(() => setSpyReveal(null), 5000);
                        } catch {
                          setSpyLoading(false);
                          return;
                        }
                        setSpyLoading(false);
                      }}
                      className="w-full flex items-center justify-center gap-2 py-2.5 rounded-full font-black text-sm shadow-lg disabled:opacity-50"
                      style={{
                        background: "linear-gradient(135deg, rgba(124,58,237,0.85), rgba(67,20,157,0.95))",
                        color: "white",
                        border: "1.5px solid rgba(167,139,250,0.6)",
                      }}
                    >
                      🕵️ {spyLoading ? "Espiando..." : "ESPIAR a la IA"}
                      {isPremium && (
                        <span className="text-xs bg-yellow-400/30 border border-yellow-300/50 rounded-full px-2 py-0.5 ml-1">⭐ {spyUsesLeft}/2</span>
                      )}
                      <span className="text-xs bg-black/30 rounded-full px-2 py-0.5 ml-1">-10 pts</span>
                    </motion.button>
                  )}
                  <Button
                    variant="destructive"
                    size="xl"
                    className={"w-full py-6 rounded-full text-3xl shadow-2xl shadow-red-900/50 border-4 border-white/20 " + (showInGameHelp && activeHelpSteps[tutorialHelpStep]?.target === "stop" ? "ring-4 ring-cyan-300 ring-offset-2 ring-offset-slate-950" : "")}
                    onClick={handleStop}
                  >
                    {t.game.stop}
                  </Button>
                </div>
              </div>

              {/* 🕵️ Spy reveal popup — shows the AI's possible word for one category */}
              <AnimatePresence>
                {spyReveal && (
                  <motion.div
                    key="spy-reveal"
                    initial={{ opacity: 0, scale: 0.6, y: -20 }}
                    animate={{ opacity: 1, scale: 1, y: 0 }}
                    exit={{ opacity: 0, scale: 0.6 }}
                    transition={{ type: "spring", bounce: 0.5 }}
                    className="fixed inset-x-0 top-24 z-50 px-4 flex justify-center pointer-events-none"
                  >
                    <div
                      className="max-w-sm w-full rounded-2xl p-4 shadow-2xl pointer-events-auto"
                      style={{
                        background: "linear-gradient(135deg, rgba(67,20,157,0.96), rgba(30,7,79,0.98))",
                        border: "2px solid rgba(167,139,250,0.7)",
                      }}
                    >
                      <div className="flex items-center justify-between mb-1">
                        <p className="text-xs font-black text-purple-300 uppercase tracking-wider">🕵️ Espía</p>
                        <button
                          onClick={() => setSpyReveal(null)}
                          className="text-white/50 hover:text-white text-lg leading-none"
                          aria-label="Cerrar"
                        >×</button>
                      </div>
                      <p className="text-xs text-white/60 mb-1">La IA podría poner en <b className="text-purple-200">{spyReveal.category}</b>:</p>
                      <p className="text-3xl font-display font-black text-white mb-1 break-words">
                        {spyReveal.word || <span className="text-white/40 italic text-xl">(no encontró palabra)</span>}
                      </p>
                      <p className="text-[10px] text-white/40 italic">−10 pts al final · 5s para copiarla 😈</p>
                    </div>
                  </motion.div>
                )}
              </AnimatePresence>
            </motion.div>
          )}

          {/* EVALUATING */}
          {gameState === "EVALUATING" && (
            <motion.div
              key="evaluating"
              initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
              className="flex-1 flex flex-col items-center justify-center"
            >
              <div className="w-16 h-16 border-4 border-white border-t-secondary rounded-full animate-spin mb-6" />
              <h2 className="text-3xl font-display font-bold">{t.game.evaluating}</h2>
            </motion.div>
          )}

          {/* JUDGING — Social deception reveal */}
          {gameState === "JUDGING" && (
            <motion.div
              key="judging"
              initial={{ opacity: 0 }} animate={{ opacity: 1 }}
              className="flex-1 flex flex-col items-center px-4 py-6 gap-5"
            >
              {/* Dramatic header */}
              <motion.div
                initial={{ scale: 0.7, opacity: 0 }}
                animate={{ scale: 1, opacity: 1 }}
                transition={{ type: "spring", stiffness: 180, damping: 14 }}
                className="text-center"
              >
                <h2 className="text-4xl font-display font-black text-yellow-400 drop-shadow-lg">
                  {t.bluff.judging_title}
                </h2>
                <p className="text-sm text-white/50 mt-1">{t.bluff.judging_sub}</p>
              </motion.div>

              {/* PHASE 1: Player bluff results */}
              {judgingPhase === "player_bluffs" && (
                <div className="w-full space-y-3">
                  {bluffResults.length === 0 ? (
                    <motion.p
                      initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={{ delay: 0.3 }}
                      className="text-center text-white/40 text-sm py-4"
                    >
                      {t.bluff.noBluffs}
                    </motion.p>
                  ) : (
                    bluffResults.map((result, i) => (
                      <motion.div
                        key={result.category}
                        initial={{ opacity: 0, x: -40 }}
                        animate={{ opacity: 1, x: 0 }}
                        transition={{ delay: i * 1.4, type: "spring", stiffness: 150, damping: 18 }}
                        className="p-4 rounded-2xl border-2 flex items-center gap-4"
                        style={{
                          borderColor: result.caught ? "#ef4444" : "#22c55e",
                          background: result.caught ? "rgba(239,68,68,0.1)" : "rgba(34,197,94,0.1)",
                        }}
                      >
                        <motion.span
                          initial={{ scale: 0 }} animate={{ scale: 1 }}
                          transition={{ delay: i * 1.4 + 0.4, type: "spring" }}
                          className="text-3xl"
                        >
                          {result.caught ? "🕵️" : "🎉"}
                        </motion.span>
                        <div className="flex-1">
                          <p className="text-xs uppercase tracking-wider opacity-50">{result.category}</p>
                          <p className="font-black text-lg" style={{ color: result.caught ? "#f87171" : "#4ade80" }}>
                            {result.caught ? t.bluff.caught : t.bluff.perfect}
                          </p>
                        </div>
                        <motion.span
                          initial={{ scale: 0 }} animate={{ scale: 1 }}
                          transition={{ delay: i * 1.4 + 0.7 }}
                          className="text-xl font-black"
                          style={{ color: result.caught ? "#f87171" : "#4ade80" }}
                        >
                          {result.scoreChange > 0 ? "+" : ""}{result.scoreChange}{t.bluff.pts}
                        </motion.span>
                      </motion.div>
                    ))
                  )}

                  {/* Proceed to AI bluff phase */}
                  <motion.button
                    initial={{ opacity: 0, y: 16 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{ delay: Math.max(bluffResults.length * 1.4 + 0.6, 0.8) }}
                    onClick={() => setJudgingPhase("ai_bluff")}
                    className="w-full py-4 rounded-2xl font-black text-white text-lg shadow-lg"
                    style={{ background: "hsl(222 47% 25%)", border: "2px solid rgba(255,255,255,0.12)" }}
                  >
                    {t.bluff.aiPhaseTitle} →
                  </motion.button>
                </div>
              )}

              {/* PHASE 2: AI bluff accusation */}
              {judgingPhase === "ai_bluff" && aiBluffReveal && playerJudgedAi === null && (
                <motion.div
                  initial={{ opacity: 0, y: 24 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ type: "spring" }}
                  className="w-full space-y-5"
                >
                  <p className="text-center text-white/60 text-sm">{t.bluff.aiSuspicious}</p>

                  {/* AI's suspicious answer card */}
                  <div
                    className="p-6 rounded-3xl border-2 text-center shadow-2xl"
                    style={{ background: "hsl(222 47% 20%)", borderColor: "rgba(255,255,255,0.12)" }}
                  >
                    <p className="text-xs uppercase tracking-widest opacity-50 mb-2">{aiBluffReveal.category}</p>
                    <p className="text-4xl font-black mb-1">{aiBluffReveal.answer || "—"}</p>
                    <div className="flex items-center justify-center gap-2 mt-2">
                      <span className="text-2xl">{aiPersonality.emoji}</span>
                      <p className="text-sm font-bold opacity-60">{aiPersonality.name}</p>
                    </div>
                  </div>

                  <p className="text-center font-bold text-white">{t.bluff.aiQuestion}</p>

                  <div className="grid grid-cols-2 gap-3">
                    <motion.button
                      whileTap={{ scale: 0.95 }}
                      onClick={() => handleJudgeAi(false)}
                      className="py-5 rounded-2xl font-black text-green-300 text-lg border-2"
                      style={{ background: "rgba(34,197,94,0.12)", borderColor: "rgba(34,197,94,0.4)" }}
                    >
                      {t.bluff.btnReal}
                    </motion.button>
                    <motion.button
                      whileTap={{ scale: 0.95 }}
                      onClick={() => handleJudgeAi(true)}
                      className="py-5 rounded-2xl font-black text-purple-300 text-lg border-2"
                      style={{ background: "rgba(168,85,247,0.12)", borderColor: "rgba(168,85,247,0.4)" }}
                    >
                      {t.bluff.btnLie}
                    </motion.button>
                  </div>
                </motion.div>
              )}

              {/* PHASE 2 reveal: after player judges AI */}
              {judgingPhase === "ai_bluff" && playerJudgedAi !== null && aiBluffReveal && (
                <motion.div
                  initial={{ opacity: 0, scale: 0.88 }}
                  animate={{ opacity: 1, scale: 1 }}
                  transition={{ type: "spring", stiffness: 180, damping: 16 }}
                  className="w-full space-y-4 text-center"
                >
                  {aiBluffReveal.wasActuallyBluffing === playerJudgedAi ? (
                    <>
                      <motion.p
                        initial={{ scale: 0 }} animate={{ scale: 1 }}
                        transition={{ type: "spring", stiffness: 200 }}
                        className="text-6xl"
                      >🕵️</motion.p>
                      <p className="text-3xl font-black text-green-400">{t.bluff.detectPerfect}</p>
                      <p className="text-green-300 font-bold text-xl">+15{t.bluff.pts}</p>
                      <p className="text-sm text-white/50">
                        {playerJudgedAi ? t.bluff.aiActuallyLied : t.bluff.aiWasReal}
                      </p>
                    </>
                  ) : (
                    <>
                      <motion.p
                        initial={{ scale: 0 }} animate={{ scale: 1 }}
                        transition={{ type: "spring", stiffness: 200 }}
                        className="text-6xl"
                      >{aiPersonality.emoji}</motion.p>
                      <p className="text-3xl font-black text-red-400">{t.bluff.aiWon} 😈</p>
                      <p className="text-sm text-white/50">
                        {aiBluffReveal.wasActuallyBluffing ? t.bluff.aiActuallyLied : t.bluff.aiWasReal}
                      </p>
                    </>
                  )}

                  <motion.button
                    initial={{ opacity: 0, y: 12 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{ delay: 0.5 }}
                    onClick={() => setGameState("RESULTS")}
                    className="w-full py-4 rounded-2xl font-black text-white text-lg"
                    style={{ background: "hsl(6 90% 55%)" }}
                  >
                    {t.bluff.seeResults}
                  </motion.button>
                </motion.div>
              )}
            </motion.div>
          )}

          {/* RESULTS */}
          {gameState === "RESULTS" && (
            <motion.div
              key="results"
              initial={{ opacity: 0, y: 20 }} animate={{ opacity: 1, y: 0 }}
              className="flex-1 flex flex-col pb-8"
            >
              {/* Round won/lost announcement */}
              <AnimatePresence>
                {roundWon !== null && (
                  <motion.div
                    key={roundWon ? "won" : "lost"}
                    initial={{ scale: 0.7, opacity: 0 }}
                    animate={{ scale: 1, opacity: 1 }}
                    transition={{ type: "spring", bounce: 0.55 }}
                    className="flex items-center justify-center gap-3 mb-4 py-3 px-4 rounded-2xl"
                    style={{
                      background: roundWon
                        ? "linear-gradient(135deg, rgba(34,197,94,0.2), rgba(21,128,61,0.15))"
                        : "linear-gradient(135deg, rgba(239,68,68,0.15), rgba(185,28,28,0.1))",
                      border: roundWon
                        ? "2px solid rgba(34,197,94,0.4)"
                        : "2px solid rgba(239,68,68,0.3)",
                    }}
                  >
                    {roundWon
                      ? <Trophy className="w-6 h-6 text-green-400" fill="rgba(34,197,94,0.5)" />
                      : <span className="text-2xl">💻</span>
                    }
                    <div>
                      <p className={`font-black text-lg ${roundWon ? "text-green-300" : "text-red-300"}`}>
                        {roundWon ? t.game.roundWon : t.game.roundLost}
                      </p>
                      {/* Close-loss frustration message */}
                      {roundWon === false && results && (() => {
                        const roundPs = results.playerTotalScore || 0;
                        const roundAs = results.aiTotalScore || 0;
                        const margin = roundAs - roundPs;
                        if (margin > 0 && margin <= 15) {
                          return (
                            <p className="text-red-200/80 text-xs font-bold mt-0.5">
                              {lang === "en" ? `Only ${margin} pts behind 😤` : lang === "pt" ? `Só ${margin} pts atrás 😤` : lang === "fr" ? `Juste ${margin} pts de retard 😤` : `Perdiste por solo ${margin} pts 😤`}
                            </p>
                          );
                        }
                        return null;
                      })()}
                    </div>
                    {combo >= 2 && roundWon && (
                      <div
                        className="flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-black"
                        style={{ background: "rgba(239,68,68,0.3)", color: "#fca5a5" }}
                      >
                        <Flame size={10} /> x{combo}
                      </div>
                    )}
                  </motion.div>
                )}
              </AnimatePresence>

              <h2 className="text-xl font-display font-bold mb-3 text-center opacity-70">{t.game.results}</h2>

              <div className="bg-primary/50 rounded-2xl p-4 flex justify-around mb-3 border border-white/10">
                <div className="text-center">
                  <p className="text-sm font-bold text-white/60">{t.game.you}</p>
                  <motion.p
                    key={results?.playerTotalScore}
                    initial={{ scale: 1.4, color: "#fbbf24" }}
                    animate={{ scale: 1, color: "hsl(48 96% 57%)" }}
                    transition={{ duration: 0.4 }}
                    className="text-4xl font-display font-black"
                    style={{ color: "hsl(48 96% 57%)" }}
                  >
                    +{results?.playerTotalScore || 0}
                  </motion.p>
                </div>
                <div className="text-center border-l border-white/20 pl-8">
                  <p className="text-sm font-bold text-white/60">
                    {aiPersonality.emoji} {aiPersonality.name}
                  </p>
                  <p className="text-4xl font-display font-black">+{results?.aiTotalScore || 0}</p>
                </div>
              </div>

              {/* AI personality comment bubble */}
              <AnimatePresence>
                {aiComment && (
                  <motion.div
                    initial={{ opacity: 0, y: 10, scale: 0.92 }}
                    animate={{ opacity: 1, y: 0, scale: 1 }}
                    exit={{ opacity: 0 }}
                    transition={{ type: "spring", bounce: 0.4 }}
                    className="flex items-start gap-2 px-4 py-2.5 rounded-2xl mb-4"
                    style={{
                      background: `${aiPersonality.color}18`,
                      border: `1.5px solid ${aiPersonality.color}44`,
                    }}
                  >
                    <span className="text-2xl flex-shrink-0 mt-0.5">{aiPersonality.emoji}</span>
                    <div>
                      <p className="text-xs font-black mb-0.5" style={{ color: aiPersonality.color }}>
                        {aiPersonality.name}
                      </p>
                      <p className="text-white/85 text-sm font-semibold italic">"{aiComment}"</p>
                    </div>
                  </motion.div>
                )}
              </AnimatePresence>

              {/* Special card reveal (Oracle / Steal / Sabotage) */}
              <AnimatePresence>
                {specialReveal && (() => {
                  const isSabotageReveal = specialReveal.type === "sabotage";
                  const isOracle = specialReveal.type === "oracle";
                  const color = isSabotageReveal ? "#ef4444" : isOracle ? "#a855f7" : "#22d3ee";
                  const emoji = isSabotageReveal ? "💣" : isOracle ? "🔮" : "🔄";
                  const label = isSabotageReveal
                    ? t.powerCards.sabotage_steal
                    : isOracle ? t.powerCards.oracle_reveal : t.powerCards.steal_reveal;
                  return (
                    <motion.div
                      key="special-reveal"
                      initial={{ opacity: 0, scale: 0.88, y: 10 }}
                      animate={{ opacity: 1, scale: 1, y: 0 }}
                      exit={{ opacity: 0 }}
                      transition={{ type: "spring", stiffness: 200, damping: 20 }}
                      className="mb-4 px-4 py-3 rounded-2xl border-2 flex items-center gap-3"
                      style={{ background: `${color}18`, borderColor: `${color}55` }}
                    >
                      <span className="text-3xl">{emoji}</span>
                      <div>
                        <p className="text-xs font-black uppercase" style={{ color }}>{label}</p>
                        <p className="text-sm font-bold text-white">
                          {specialReveal.category}: <span style={{ color }} className="font-black">{specialReveal.word || "—"}</span>
                          {isSabotageReveal && specialReveal.pts
                            ? <span className="ml-2 text-green-400 font-black">+{specialReveal.pts}pts</span>
                            : null}
                        </p>
                      </div>
                    </motion.div>
                  );
                })()}
              </AnimatePresence>

              <div className="mb-6 flex-1 min-h-0 flex flex-col">
                <div className="sticky top-0 z-10 mb-3 rounded-xl border border-white/10 bg-slate-950/95 px-3 py-2 text-center shadow-lg">
                  <p className="text-xs font-black uppercase tracking-wider text-yellow-300">
                    {lang === "en" ? "ROUND ANSWERS" : lang === "pt" ? "RESPOSTAS DA RODADA" : lang === "fr" ? "RÉPONSES DE LA MANCHE" : "RESPUESTAS DE LA RONDA"}
                  </p>
                  <p className="mt-1 text-xs font-medium text-white/65">
                    {lang === "en" ? "Scroll down to see every category and both answers." : lang === "pt" ? "Desliza para ver todas as categorias e respostas." : lang === "fr" ? "Faites défiler pour voir toutes les catégories et réponses." : "Desliza hacia abajo para ver todas las categorías y las dos respuestas."}
                  </p>
                </div>
                <div className="space-y-3 min-h-0 flex-1 overflow-y-auto overscroll-contain pr-1 pb-2" tabIndex={0} aria-label={lang === "en" ? "Round answers by category" : lang === "pt" ? "Respostas da rodada por categoria" : lang === "fr" ? "Réponses de la manche par catégorie" : "Respuestas de la ronda por categoría"}>
                {categories.map((category, idx) => {
                  const res = results?.results?.[category];
                  const playerRes = res?.player;
                  const aiRes = res?.ai;
                  const isSabotaged = sabotageCategory === category;
                  const isDuplicate = (playerRes as (typeof playerRes & { isDuplicate?: boolean }) | undefined)?.isDuplicate === true;
                  const isCaughtBluff = bluffResults.some(br => br.category === category && br.caught);
                  const playerWon = !isDuplicate && !isCaughtBluff && (playerRes?.score ?? 0) > ((isSabotaged ? 0 : aiRes?.score) ?? 0);
                  const tied = !isSabotaged && !isDuplicate && !isCaughtBluff && (playerRes?.score ?? 0) === (aiRes?.score ?? 0) && (playerRes?.score ?? 0) > 0;

                  return (
                    <motion.div
                      key={category}
                      initial={{ opacity: 0, x: -20 }}
                      animate={{ opacity: 1, x: 0 }}
                      transition={{ delay: idx * 0.07 }}
                    >
                      <Card className="p-4 bg-black/20 border-white/5">
                        <div className="flex items-center gap-2 mb-2">
                          <h4 className="font-bold text-secondary text-xs uppercase tracking-wider flex-1">{category}</h4>
                          {isDuplicate && <span className="text-red-400 text-xs font-black">REPETIDA ❌</span>}
                          {isCaughtBluff && <span className="text-red-400 text-xs font-black">PILLADO 🕵️ −10pts</span>}
                          {!isDuplicate && !isCaughtBluff && playerWon && <span className="text-green-400 text-xs font-black">+{playerRes?.score}pts ✓</span>}
                          {!isDuplicate && !isCaughtBluff && tied && <span className="text-yellow-400 text-xs font-black">={playerRes?.score}pts</span>}
                        </div>
                        <div className="grid grid-cols-2 gap-3">
                          <div className={`bg-card p-3 rounded-lg border relative overflow-hidden ${isDuplicate || isCaughtBluff ? "border-red-500/40" : "border-white/10"}`}>
                            <p className="text-xs text-white/50 font-bold mb-1">{t.game.you}</p>
                            <p className={`font-semibold text-lg break-words ${isDuplicate || isCaughtBluff ? "line-through opacity-50" : ""}`}>{playerRes?.response || t.game.empty}</p>
                            {isDuplicate && <p className="text-red-400 text-xs font-bold mt-1">0pts — respuesta repetida</p>}
                            {isCaughtBluff && <p className="text-red-400 text-xs font-bold mt-1">0pts — pillado mintiendo</p>}
                            <div className={`absolute top-0 right-0 h-full w-1.5 ${isDuplicate || isCaughtBluff ? "bg-red-500/60" : (playerRes?.score ?? 0) >= 10 ? "bg-green-500" : (playerRes?.score ?? 0) >= 5 ? "bg-yellow-400" : "bg-red-500/60"}`} />
                            {!isDuplicate && !isCaughtBluff && <span className="absolute bottom-2 right-3 text-xs font-bold opacity-50">{playerRes?.score ?? 0}{t.game.points}</span>}
                          </div>
                          <div
                            className="p-3 rounded-lg border relative overflow-hidden"
                            style={{
                              background: isSabotaged ? "rgba(239,68,68,0.12)" : "hsl(222 47% 25%)",
                              borderColor: isSabotaged ? "#ef444455" : "rgba(255,255,255,0.1)",
                            }}
                          >
                            <p className="text-xs text-white/50 font-bold mb-1">{t.game.ai}</p>
                            {isSabotaged ? (
                              <p className="font-bold text-red-400 text-sm">❌ SABOTAJE</p>
                            ) : (
                              <p className="font-semibold text-lg break-words">{aiRes?.response || t.game.empty}</p>
                            )}
                            <div className={`absolute top-0 right-0 h-full w-1.5 ${isSabotaged ? "bg-red-500" : (aiRes?.score ?? 0) >= 10 ? "bg-green-500" : (aiRes?.score ?? 0) >= 5 ? "bg-yellow-400" : "bg-red-500/60"}`} />
                            <span className="absolute bottom-2 right-3 text-xs font-bold opacity-50">
                              {isSabotaged ? "0" : (aiRes?.score ?? 0)}{t.game.points}
                            </span>
                          </div>
                        </div>
                      </Card>
                    </motion.div>
                  );
                })}
                </div>
              </div>

              {!isPremium && (
                <ContextualPremiumPrompt
                  className="mb-4"
                  context={{
                    isPremium,
                    roundLost: (results?.playerTotalScore ?? 0) < (results?.aiTotalScore ?? 0),
                    margin: Math.abs((results?.playerTotalScore ?? 0) - (results?.aiTotalScore ?? 0)),
                    spyExhausted: spyUsesLeft <= 0,
                    streakDays: soloStreak.current,
                  }}
                  onUpgrade={() => setShowPremiumModal(true)}
                  fallback={null}
                />
              )}

              {/* Double or Nothing result badge */}
              {activeCard === "double_or_nothing" && (
                <motion.div
                  initial={{ opacity: 0, scale: 0.85 }}
                  animate={{ opacity: 1, scale: 1 }}
                  className="flex items-center gap-3 justify-center mb-3 py-2 px-4 rounded-xl font-black"
                  style={{
                    background: roundWon ? "rgba(249,115,22,0.15)" : "rgba(100,100,100,0.12)",
                    border: roundWon ? "1px solid rgba(249,115,22,0.4)" : "1px solid rgba(150,150,150,0.2)",
                  }}
                >
                  <span className="text-xl">🎯</span>
                  <span style={{ color: roundWon ? "#f97316" : "#888" }}>
                    {roundWon ? "DOBLE O NADA: ×3 XP 🔥" : "DOBLE O NADA: ×0 XP 💀"}
                  </span>
                </motion.div>
              )}

              {/* Shield used badge */}
              {activeCard === "shield" && roundWon === false && (
                <motion.div
                  initial={{ opacity: 0, y: 8 }}
                  animate={{ opacity: 1, y: 0 }}
                  className="flex items-center gap-2 justify-center mb-3 py-2 px-4 rounded-xl text-sm font-bold"
                  style={{ background: "rgba(74,222,128,0.12)", border: "1px solid rgba(74,222,128,0.3)", color: "#4ade80" }}
                >
                  🛡️ {t.powerCards.shield_desc}
                </motion.div>
              )}

              {/* XP multiplier hint (mid-game) */}
              {round < maxRounds && randomEvent && (
                <div
                  className="flex items-center gap-2 justify-center mb-3 py-1.5 px-3 rounded-xl text-xs font-bold"
                  style={{ background: "rgba(249,168,37,0.1)", border: "1px solid rgba(249,168,37,0.2)" }}
                >
                  <Star size={12} className="text-[#f9a825]" />
                  <span className="text-[#f9a825]">
                    {randomEvent === "double_xp" && t.game.doubleXp}
                    {randomEvent === "easy_letter" && t.game.easyLetter}
                    {randomEvent === "speed" && t.game.speedBonus}
                    {randomEvent === "hidden_category" && t.game.hiddenCategory}
                    {randomEvent === "time_bomb" && t.game.timeBomb}
                  </span>
                </div>
              )}

              {/* XP earned notification (final) */}
              {round >= maxRounds && lastXpGain > 0 && (
                <motion.div
                  initial={{ opacity: 0, scale: 0.8 }}
                  animate={{ opacity: 1, scale: 1 }}
                  className="flex items-center justify-center gap-2 mb-3 py-2 px-4 rounded-xl"
                  style={{ background: "rgba(249,168,37,0.15)", border: "1px solid rgba(249,168,37,0.3)" }}
                >
                  <Star className="w-4 h-4 text-[#f9a825]" fill="rgba(249,168,37,0.5)" />
                  <span className="text-[#f9a825] font-black text-sm">+{lastXpGain} {t.game.xpEarned}</span>
                  {(randomEvent === "double_xp" || (randomEvent === "speed" && roundWon) || combo >= 2) && (
                    <span className="text-[#f9a825]/60 text-xs font-bold">
                      {randomEvent === "double_xp" ? "×2" : randomEvent === "speed" && roundWon ? "×3" : combo >= 4 ? "×2" : "×1.5"}
                    </span>
                  )}
                </motion.div>
              )}

              {/* Personal best result — shown on final round */}
              {round >= maxRounds && bestResult && (
                <motion.div
                  key="personal-best"
                  initial={{ scale: 0.8, opacity: 0 }}
                  animate={{ scale: 1, opacity: 1 }}
                  transition={{ type: "spring", bounce: 0.55, delay: 0.3 }}
                  className="flex flex-col items-center justify-center mb-3 py-3 px-4 rounded-2xl gap-1"
                  style={
                    bestResult.isNew
                      ? { background: "linear-gradient(135deg,rgba(249,168,37,0.25),rgba(181,48,26,0.2))", border: "2px solid rgba(249,168,37,0.6)" }
                      : { background: "rgba(255,255,255,0.06)", border: "1px solid rgba(255,255,255,0.12)" }
                  }
                >
                  {bestResult.isNew ? (
                    <>
                      <span className="text-2xl">🏆</span>
                      <p className="text-yellow-300 font-black text-base text-center">
                        {lang === "en" ? "NEW PERSONAL RECORD!" : lang === "pt" ? "NOVO RECORDE PESSOAL!" : lang === "fr" ? "NOUVEAU RECORD PERSO !" : "¡NUEVO RÉCORD PERSONAL!"}
                      </p>
                      <p className="text-yellow-200/70 text-xs font-bold text-center">
                        {totalScore} {lang === "en" ? "pts — your best ever" : lang === "pt" ? "pts — o teu melhor" : lang === "fr" ? "pts — ton meilleur" : "pts — ¡tu mejor marca!"}
                      </p>
                    </>
                  ) : personalBest > 0 ? (
                    <>
                      <p className="text-white/50 text-xs font-bold text-center">
                        🏆 {lang === "en" ? "Record" : lang === "pt" ? "Recorde" : lang === "fr" ? "Record" : "Récord"}: {personalBest} pts
                      </p>
                      {bestResult.diff > -20 ? (
                        <p className="text-white/80 font-black text-sm text-center">
                          {lang === "en" ? `So close! ${Math.abs(bestResult.diff)} pts away 😤` : lang === "pt" ? `Tão perto! Faltaram ${Math.abs(bestResult.diff)} pts 😤` : lang === "fr" ? `Si proche ! ${Math.abs(bestResult.diff)} pts de plus 😤` : `¡Tan cerca! Te faltaron ${Math.abs(bestResult.diff)} pts 😤`}
                        </p>
                      ) : (
                        <p className="text-white/60 text-xs text-center">
                          {lang === "en" ? "Can you beat your record? 🎯" : lang === "pt" ? "Consegues bater o teu recorde? 🎯" : lang === "fr" ? "Peux-tu battre ton record ? 🎯" : "¿Puedes superar tu récord? 🎯"}
                        </p>
                      )}
                    </>
                  ) : null}
                </motion.div>
              )}

              {/* Level up notification */}
              <AnimatePresence>
                {levelUpInfo && (
                  <motion.div
                    initial={{ opacity: 0, y: -10, scale: 0.9 }}
                    animate={{ opacity: 1, y: 0, scale: 1 }}
                    exit={{ opacity: 0, scale: 0.9 }}
                    className="flex items-center justify-center gap-2 mb-3 py-2 px-4 rounded-xl cursor-pointer"
                    style={{ background: "linear-gradient(135deg, rgba(249,168,37,0.3), rgba(181,48,26,0.2))", border: "2px solid rgba(249,168,37,0.5)" }}
                    onClick={clearLevelUp}
                  >
                    <span className="text-2xl">🎉</span>
                    <span className="text-white font-black text-sm">{t.game.newLevel} {levelUpInfo.from} → {levelUpInfo.to}</span>
                  </motion.div>
                )}
              </AnimatePresence>

              {/* RAGE message — final game loss (taunt = repeat) */}
              {round >= maxRounds && totalScore < aiTotalScore && (() => {
                const diff = aiTotalScore - totalScore;
                const rageMsgs = {
                  es: diff <= 15
                    ? ["¿Lo ves? Estabas TAN cerca 💀", "Eso dolió, ¿verdad? 💀", "Una palabra más y ganabas 😤"]
                    : diff <= 40
                    ? ["¿En serio perdiste eso? 💀", "La IA te aplastó 😬", "¿Así nomas? ¿Sin luchar? 💀"]
                    : ["Eso fue doloroso de ver 💀", "La IA lo da todo, tú no 😂", "¿Seguro que esto es lo tuyo? 💀"],
                  en: diff <= 15
                    ? ["You were SO close 💀", "That hurt, didn't it? 💀", "One more word and you had it 😤"]
                    : diff <= 40
                    ? ["Seriously? You lost that? 💀", "The AI destroyed you 😬", "You gave up that easily? 💀"]
                    : ["That was painful to watch 💀", "The AI goes all in, you don't 😂", "Is this really your game? 💀"],
                  pt: diff <= 15
                    ? ["Estavas TÃO perto 💀", "Isso doeu, não? 💀", "Mais uma palavra e tinhas ganho 😤"]
                    : diff <= 40
                    ? ["A sério? Perdeste isso? 💀", "A IA destruiu-te 😬", "Desististe assim tão fácil? 💀"]
                    : ["Foi doloroso de ver 💀", "A IA dá tudo, tu não 😂", "Tens a certeza que isto é o teu jogo? 💀"],
                  fr: diff <= 15
                    ? ["T'étais SI près 💀", "Ça fait mal, non ? 💀", "Un mot de plus et t'avais gagné 😤"]
                    : diff <= 40
                    ? ["Sérieusement ? T'as perdu ça ? 💀", "L'IA t'a écrasé 😬", "T'as abandonné aussi facilement ? 💀"]
                    : ["C'était douloureux à regarder 💀", "L'IA met tout, pas toi 😂", "T'es sûr que c'est ton jeu ? 💀"],
                };
                const pool = (rageMsgs as any)[lang] ?? rageMsgs.es;
                const msg = pool[Math.floor(totalScore * 7 % pool.length)];
                return (
                  <motion.div
                    key="rage-msg"
                    initial={{ opacity: 0, y: 8 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{ delay: 1.2, type: "spring", bounce: 0.4 }}
                    className="mb-3 px-4 py-2.5 rounded-xl text-center"
                    style={{ background: "rgba(239,68,68,0.1)", border: "1px solid rgba(239,68,68,0.25)" }}
                  >
                    <p className="text-red-300 font-black text-sm">{msg}</p>
                    <p className="text-white/40 text-xs mt-0.5 font-bold">
                      {lang === "en" ? "— The game nobody beats" : lang === "pt" ? "— O jogo que ninguém vence" : lang === "fr" ? "— Le jeu que personne ne bat" : "— El juego que nadie supera"}
                    </p>
                  </motion.div>
                );
              })()}

              {/* A player without a local profile must create one before a score can be saved. */}
              {round >= maxRounds && !player && (
                <motion.div
                  initial={{ opacity: 0, y: 8, scale: 0.97 }}
                  animate={{ opacity: 1, y: 0, scale: 1 }}
                  transition={{ delay: 0.6, type: "spring", bounce: 0.4 }}
                  className="mb-3 rounded-2xl px-4 py-4"
                  style={{
                    background: "linear-gradient(135deg, rgba(249,168,37,0.22), rgba(181,48,26,0.18))",
                    border: "2px solid rgba(249,168,37,0.6)",
                    boxShadow: "0 4px 20px rgba(249,168,37,0.18)",
                  }}
                >
                  <div className="flex items-start gap-3 mb-3">
                    <span className="text-2xl mt-0.5">🏆</span>
                    <div>
                      <p className="text-yellow-300 font-black text-sm leading-tight">
                        {lang === "pt"
                          ? `Os teus ${totalScore} pontos não foram guardados`
                          : lang === "en"
                          ? `Your ${totalScore} points weren't saved`
                          : lang === "fr"
                          ? `Tes ${totalScore} points n'ont pas été enregistrés`
                          : `Tus ${totalScore} puntos no se han guardado`}
                      </p>
                      <p className="text-yellow-200/80 text-xs mt-1 leading-snug">
                        {lang === "pt"
                          ? "Inicia sessão para guardar a pontuação e aparecer no ranking. É grátis!"
                          : lang === "en"
                          ? "Sign in to save your score and appear on the leaderboard. It's free!"
                          : lang === "fr"
                          ? "Connecte-toi pour sauvegarder ton score et apparaître au classement. C'est gratuit !"
                          : "Inicia sesión para guardar tu puntuación y aparecer en el ranking. ¡Es gratis!"}
                      </p>
                    </div>
                  </div>
                  <motion.button
                    whileHover={{ scale: 1.02 }}
                    whileTap={{ scale: 0.98 }}
                    onClick={() => {
                      trackGuestConversion();
                      showAuth();
                    }}
                    className="w-full py-3 rounded-xl font-black text-sm tracking-wide flex items-center justify-center gap-2"
                    style={{
                      background: "linear-gradient(135deg, #f9a825, #f57f17)",
                      color: "#0d1757",
                      boxShadow: "0 3px 14px rgba(249,168,37,0.4)",
                    }}
                  >
                    <Star size={16} />
                    {lang === "pt"
                      ? "Iniciar sessão e guardar"
                      : lang === "en"
                      ? "Sign in & save my score"
                      : lang === "fr"
                      ? "Se connecter et sauvegarder"
                      : "Iniciar sesión y guardar"}
                  </motion.button>
                </motion.div>
              )}

              {round >= maxRounds && !doubleUsed && totalScore > 0 && !isDailyMode && !isPremium && !REWARDED_ADS_DISABLED && (
                <motion.button
                  initial={{ opacity: 0, scale: 0.9 }}
                  animate={{ opacity: 1, scale: 1 }}
                  whileHover={{ scale: 1.02 }}
                  onClick={() => setRewardedAdType("double")}
                  className="w-full mb-3 py-3 px-4 rounded-xl flex items-center justify-center gap-2 font-black text-sm"
                  style={{
                    background: "linear-gradient(135deg, rgba(249,168,37,0.25), rgba(181,48,26,0.2))",
                    border: "2px solid rgba(249,168,37,0.6)",
                    color: "#fde047",
                  }}
                >
                  <Tv2 className="w-4 h-4" />
                  {lang === "en" ? `Watch ad → DOUBLE your ${totalScore} pts!` :
                   lang === "pt" ? `Vê anúncio → DUPLICA os teus ${totalScore} pts!` :
                   lang === "fr" ? `Voir pub → DOUBLE tes ${totalScore} pts !` :
                   `Ver anuncio → ¡DUPLICA tus ${totalScore} pts!`}
                </motion.button>
              )}
              {round >= maxRounds && doubleUsed && (
                <div className="w-full mb-3 py-2 px-4 rounded-xl text-center text-xs font-bold text-yellow-300 bg-yellow-500/10 border border-yellow-500/30">
                  ✨ {lang === "en" ? "Score doubled!" : lang === "pt" ? "Pontuação duplicada!" : lang === "fr" ? "Score doublé !" : "¡Puntuación duplicada!"}
                </div>
              )}

              <div className="grid grid-cols-2 gap-3">
                {round >= maxRounds ? (
                  isDailyMode ? (
                    <Button size="lg" className="col-span-2" onClick={nextRound}>
                      {t.daily.seeRanking ?? "Ver ranking del día"}
                    </Button>
                  ) : (
                    <>
                      <Button size="lg" onClick={nextRound}>
                        {t.game.playAgain}
                      </Button>
                      <Button
                        variant="secondary"
                        size="lg"
                        onClick={() => setShowShareModal(true)}
                        className="flex items-center justify-center gap-2"
                      >
                        <Star size={16} /> {t.game.shareResults}
                      </Button>
                      <Button
                        size="lg"
                        onClick={() => setShowClipModal(true)}
                        className="col-span-2 flex items-center justify-center gap-2 font-black"
                        style={{ background: "linear-gradient(135deg, #a855f7, #4f46e5)", color: "white" }}
                      >
                        🎬 {(t as any).game.shareClip ?? "Crear clip para TikTok"}
                      </Button>
                    </>
                  )
                ) : (
                  <Button size="lg" className="col-span-2" onClick={nextRound}>
                    {t.game.nextRound} ({round + 1}/{maxRounds})
                  </Button>
                )}
              </div>
            </motion.div>
          )}

        </AnimatePresence>
      </div>
    </Layout>
  );
}
import { useState, useEffect, useRef } from "react";
import { Link, useLocation } from "wouter";
import { Layout } from "@/components/Layout";
import { motion } from "framer-motion";
import { useT } from "@/i18n/useT";
import { usePlayer } from "@/hooks/use-player";
import { ArrowLeft, Trophy, Calendar, Flame } from "lucide-react";
import { useDisplayStreak } from "@/hooks/useDisplayStreak";
import { useReviewPrompt } from "@/hooks/useReviewPrompt";
import { ReviewPromptCard } from "@/components/ReviewPromptCard";
import { getApiUrl, authHeaders } from "@/lib/utils";
import { trackClientError } from "@/lib/analyticsClient";

interface DailyChallenge {
  letter: string;
  categories: string[];
  date: string;
}

interface DailyRanking {
  isMe: boolean;
  rank: number;
  playerName: string;
  avatarColor: string;
  score: number;
}

const API_BASE = getApiUrl();

function getPlayerTimeZone() {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"; } catch { return "UTC"; }
}

function getTodayStr() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: getPlayerTimeZone(),
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

function getTimeUntilMidnight(): string {
  const now = new Date();
  const timeZone = getPlayerTimeZone();
  const today = new Intl.DateTimeFormat("en-CA", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit",
  }).format(now);
  const [year, month, day] = today.split("-").map(Number);
  const nextDay = new Date(Date.UTC(year, month - 1, day + 1, 12, 0, 0));
  const nextDate = new Intl.DateTimeFormat("en-CA", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit",
  }).format(nextDay);

  // Find the first instant whose player-local calendar date is the next day.
  // This remains correct when a timezone changes its offset at midnight,
  // where applying the noon offset to 00:00 would produce the wrong instant.
  const localDateAt = (instant: number) => new Intl.DateTimeFormat("en-CA", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit",
  }).format(new Date(instant));

  let low = nextDay.getTime() - 36 * 3600000;
  let high = nextDay.getTime() + 36 * 3600000;
  for (let i = 0; i < 48; i++) {
    const mid = Math.floor((low + high) / 2);
    if (localDateAt(mid) >= nextDate) high = mid;
    else low = mid + 1;
  }

  const diff = Math.max(0, high - now.getTime());
  const h = Math.floor(diff / 3600000);
  const m = Math.floor((diff % 3600000) / 60000);
  return `${h}h ${m}m`;
}

export default function DailyChallenge() {
  const { t, lang } = useT();
  const { player } = usePlayer();
  const { streak } = useDisplayStreak();
  const [, setLocation] = useLocation();
  const [challenge, setChallenge] = useState<DailyChallenge | null>(null);
  const [challengeError, setChallengeError] = useState(false);
  const [challengeRetry, setChallengeRetry] = useState(0);
  const [rankings, setRankings] = useState<DailyRanking[]>([]);
  const [rankingsError, setRankingsError] = useState(false);
  const [playedToday, setPlayedToday] = useState(false);
  const [myScore, setMyScore] = useState<number | null>(null);
  const [timeLeft, setTimeLeft] = useState(getTimeUntilMidnight());
  const reviewPrompt = useReviewPrompt();
  const reviewTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    const challengeController = new AbortController();
    let challengeTimedOut = false;
    setChallenge(null);
    setChallengeError(false);
    const challengeTimeout = setTimeout(() => {
      challengeTimedOut = true;
      challengeController.abort();
    }, 12000);
    fetch(`${API_BASE}/api/daily?language=${lang}`, { headers: { "X-Stop-Timezone": getPlayerTimeZone() }, signal: challengeController.signal })
      .then(async (r) => {
        if (!r.ok) throw new Error(`Daily challenge request failed: ${r.status}`);
        const data = await r.json();
        if (!data || typeof data.letter !== "string" || !data.letter.trim() ||
            typeof data.date !== "string" || !data.date.trim() ||
            !Array.isArray(data.categories) || data.categories.length === 0 ||
            !data.categories.every((category: unknown) => typeof category === "string" && category.trim().length > 0)) {
          throw new Error("Invalid daily challenge response");
        }
        if (challengeController.signal.aborted) return;
        clearTimeout(challengeTimeout);
        setChallenge(data as DailyChallenge);
        setChallengeError(false);
      })
      .catch((error: unknown) => {
        if (challengeTimedOut || !challengeController.signal.aborted) {
          trackClientError(error instanceof Error ? error : new Error("Daily challenge load failed"));
          setChallenge(null);
          setChallengeError(true);
        }
      })
      .finally(() => clearTimeout(challengeTimeout));

    const rankingParams = new URLSearchParams({ language: lang });
    if (player?.id) rankingParams.set("playerId", player.id);
    fetch(`${API_BASE}/api/daily/rankings?${rankingParams.toString()}`, {
      headers: { ...authHeaders(), "X-Stop-Timezone": getPlayerTimeZone() },
      credentials: "include",
      signal: controller.signal,
    })
      .then(async (r) => {
        if (!r.ok) throw new Error(`Daily rankings request failed: ${r.status}`);
        return r.json();
      })
      .then((d) => {
        if (!Array.isArray(d?.rankings)) throw new Error("Invalid daily rankings response");
        setRankings(d.rankings);
        setRankingsError(false);
      })
      .catch(() => {
        if (!controller.signal.aborted) setRankingsError(true);
      });

    // The server stores daily results for registered players and signed guests.
    // Keep local storage as an offline fallback for guests only.
    const guestDailyKey = `stop_daily_${getTodayStr()}_${lang}_${player?.id || "guest"}`;
    const localPlayed = localStorage.getItem(guestDailyKey);
    if (!player) {
      if (localPlayed) {
        setPlayedToday(true);
        setMyScore(Number(localPlayed));
      }
    } else {
      fetch(`${API_BASE}/api/daily/status?playerId=${encodeURIComponent(player.id)}&language=${encodeURIComponent(lang)}`, {
        headers: { ...authHeaders(), "X-Stop-Timezone": getPlayerTimeZone() },
        credentials: "include",
        signal: controller.signal,
        cache: "no-store",
      })
        .then(r => {
          if (r.ok) return r.json();
          const error = new Error("daily-status") as Error & { status?: number; requestId?: string };
          error.status = r.status;
          error.requestId = r.headers.get("X-Request-Id") || undefined;
          throw error;
        })
        .then(d => {
          if (d.played) {
            setPlayedToday(true);
            setMyScore(typeof d.score === "number" ? d.score : null);
          } else {
            setPlayedToday(false);
            setMyScore(null);
          }
        })
        .catch((error: unknown) => {
          if (controller.signal.aborted) return;
          if (player.loginMethod === "guest" && localPlayed) {
            setPlayedToday(true);
            setMyScore(Number(localPlayed));
            return;
          }
          setPlayedToday(false);
          setMyScore(null);
          const status = error && typeof error === "object" && "status" in error
            ? Number((error as { status?: unknown }).status)
            : null;
          const requestId = error && typeof error === "object" && "requestId" in error
            ? String((error as { requestId?: unknown }).requestId ?? "")
            : "";
          trackClientError(
            error instanceof Error ? error : new Error("daily-status"),
            null,
            { endpoint: "/api/daily/status", method: "GET", phase: "daily_challenge_status", status, requestId: requestId || null },
          );
        });
      // NOTE: do NOT increment the games-played counter here. The daily
      // match itself already runs through SoloGame.tsx (which calls
      // recordGamePlayed() at game end). Counting again on this landing
      // page would let users hit the ≥3 games threshold without actually
      // playing 3 matches.
      // Try the review prompt at this happy moment (after they've seen
      // their daily score). Eligibility logic in the hook handles
      // games-played threshold, snooze and per-month frequency.
      reviewTimerRef.current = setTimeout(() => {
        reviewPrompt.maybeShow({
          streakDays: streak.current,
        });
      }, 1500);
    }

    const timer = setInterval(() => {
      setTimeLeft(getTimeUntilMidnight());
    }, 60000);
    return () => {
      controller.abort();
      challengeController.abort();
      clearTimeout(challengeTimeout);
      clearInterval(timer);
      if (reviewTimerRef.current) clearTimeout(reviewTimerRef.current);
    };
  }, [lang, player?.id, player?.loginMethod, challengeRetry]);

  function handlePlay() {
    if (!challenge) return;
    const params = new URLSearchParams({
      daily: "true",
      letter: challenge.letter,
      cats: challenge.categories.join(","),
    });
    setLocation(`/solo?${params.toString()}`);
  }

  // The API supplies the authoritative rank (including ties). Only show it
  // when the player is actually present in the visible top-10; otherwise do
  // not invent a rank from the array index.
  const myRank = player
    ? (rankings.find(r => r.isMe)?.rank ?? 0)
    : 0;

  return (
    <Layout>
      <div className="max-w-md mx-auto w-full space-y-4 py-4 px-2">

        {/* Header */}
        <div className="flex items-center gap-3">
          <Link href="/">
            <motion.button
              whileTap={{ scale: 0.92 }}
              className="w-10 h-10 rounded-full flex items-center justify-center"
              style={{ background: "rgba(255,255,255,0.1)" }}
            >
              <ArrowLeft className="w-5 h-5 text-white" />
            </motion.button>
          </Link>
          <div>
            <h1 className="text-white font-black text-xl" style={{ fontFamily: "'Baloo 2', sans-serif" }}>
              {t.daily.title}
            </h1>
            <p className="text-white/50 text-xs">{t.daily.subtitle}</p>
          </div>
          {streak.current > 0 && (
            <div className="ml-auto flex items-center gap-1 px-3 py-1.5 rounded-full"
              style={{ background: "rgba(249,168,37,0.15)", border: "1px solid rgba(249,168,37,0.4)" }}>
              <Flame className="w-4 h-4 text-[#f9a825]" />
              <span className="text-[#f9a825] font-black text-sm">{streak.current}</span>
            </div>
          )}
        </div>

        {/* Challenge card */}
        {!challenge && challengeError && (
          <div className="rounded-2xl border border-white/10 bg-white/5 p-5 text-center space-y-3">
            <p className="text-white/70 text-sm">{t.daily.challengeLoadError}</p>
            <button
              type="button"
              onClick={() => setChallengeRetry((value) => value + 1)}
              className="rounded-xl bg-white/10 px-5 py-2 font-bold text-white"
            >
              {t.daily.retry}
            </button>
          </div>
        )}
        {challenge && (
          <motion.div
            initial={{ opacity: 0, y: 16 }}
            animate={{ opacity: 1, y: 0 }}
            className="rounded-3xl p-5 space-y-4"
            style={{
              background: "linear-gradient(135deg, rgba(181,48,26,0.25), rgba(26,35,126,0.35))",
              border: "1px solid rgba(255,255,255,0.12)",
            }}
          >
            {/* Letter */}
            <div className="flex items-center justify-between">
              <div>
                <p className="text-white/60 text-xs font-bold uppercase tracking-widest">{t.daily.letter}</p>
                <div
                  className="w-20 h-20 rounded-2xl flex items-center justify-center text-5xl font-black mt-1"
                  style={{
                    background: "linear-gradient(135deg, hsl(6 90% 55%), hsl(6 90% 40%))",
                    fontFamily: "'Baloo 2', sans-serif",
                    color: "white",
                    boxShadow: "0 8px 24px rgba(181,48,26,0.4)",
                  }}
                >
                  {challenge.letter}
                </div>
              </div>
              <div className="text-right">
                <div className="flex items-center gap-1 justify-end text-white/50 text-xs">
                  <Calendar className="w-3 h-3" />
                  <span>{challenge.date}</span>
                </div>
                <p className="text-white/40 text-xs mt-1">{t.daily.ends}: <span className="text-white/70 font-bold">{timeLeft}</span></p>
              </div>
            </div>

            {/* Play / played */}
            {playedToday ? (
              <div className="text-center space-y-1">
                <p className="text-[#f9a825] font-black text-lg">✓ {t.daily.played}</p>
                {myScore !== null && (
                  <p className="text-white/70 text-sm">{t.daily.yourScore}: <span className="font-black text-white">{myScore} pts</span></p>
                )}
                {myRank > 0 && (
                  <p className="text-white/50 text-xs">#{myRank} {t.daily.rankings}</p>
                )}
              </div>
            ) : (
              <motion.button
                whileHover={{ scale: 1.02 }}
                whileTap={{ scale: 0.97 }}
                onClick={handlePlay}
                className="w-full py-4 rounded-2xl font-black text-xl"
                style={{
                  background: "linear-gradient(135deg, hsl(6 90% 55%), hsl(6 90% 42%))",
                  color: "white",
                  boxShadow: "0 6px 24px rgba(181,48,26,0.45)",
                  fontFamily: "'Baloo 2', sans-serif",
                }}
              >
                {t.daily.play} →
              </motion.button>
            )}
          </motion.div>
        )}

        {/* Rankings */}
        <motion.div
          initial={{ opacity: 0, y: 16 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.15 }}
          className="rounded-3xl p-5 space-y-3"
          style={{
            background: "rgba(0,0,0,0.25)",
            border: "1px solid rgba(255,255,255,0.1)",
          }}
        >
          <div className="flex items-center gap-2">
            <Trophy className="w-5 h-5 text-[#f9a825]" />
            <h2 className="text-white font-black">{t.daily.rankings}</h2>
          </div>

          {!playedToday && (
            <p className="text-white/40 text-sm text-center py-2">{t.daily.playFirst}</p>
          )}

          {playedToday && rankingsError && (
            <p className="text-white/40 text-sm text-center py-2">{t.daily.loadError}</p>
          )}

          {playedToday && !rankingsError && rankings.length === 0 && (
            <p className="text-white/40 text-sm text-center py-2">{t.daily.noResults}</p>
          )}

          {playedToday && rankings.map((r, i) => {
            const isMe = !!player && r.isMe;
            return (
              <motion.div
                key={i}
                initial={{ opacity: 0, x: -10 }}
                animate={{ opacity: 1, x: 0 }}
                transition={{ delay: i * 0.05 }}
                className="flex items-center gap-3 py-2 px-3 rounded-xl"
                style={{
                  background: isMe ? "rgba(249,168,37,0.12)" : "rgba(255,255,255,0.04)",
                  border: isMe ? "1px solid rgba(249,168,37,0.3)" : "1px solid transparent",
                }}
              >
                <span className="text-white/40 font-black text-sm w-6 text-center">
                  {r.rank <= 3 ? ["🥇","🥈","🥉"][r.rank - 1] : `#${r.rank}`}
                </span>
                <div
                  className="w-8 h-8 rounded-full flex items-center justify-center text-white font-black text-sm flex-shrink-0"
                  style={{ background: r.avatarColor }}
                >
                  {r.playerName.charAt(0).toUpperCase()}
                </div>
                <span className={`flex-1 font-bold text-sm ${isMe ? "text-[#f9a825]" : "text-white"}`}>
                  {r.playerName} {isMe && "⭐"}
                </span>
                <span className="text-white font-black text-sm">{r.score} pts</span>
              </motion.div>
            );
          })}

          <p className="text-white/30 text-xs text-center pt-1">{t.daily.newChallenge}</p>
        </motion.div>

      </div>

      <ReviewPromptCard
        open={reviewPrompt.open}
        onClose={reviewPrompt.close}
        onRated={reviewPrompt.markRated}
        onSnooze={reviewPrompt.snooze}
        onDismissForever={reviewPrompt.dontAskAgain}
      />
    </Layout>
  );
}

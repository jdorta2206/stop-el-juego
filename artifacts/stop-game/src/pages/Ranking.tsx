import { useState, useEffect, useRef, useCallback } from "react";
import { useQuery } from "@tanstack/react-query";
import { Layout, ProfilePhotoAvatar } from "@/components/Layout";
import { Card } from "@/components/ui";
import { useGetLeaderboard, useGetPlayerStats } from "@workspace/api-client-react";
import { Trophy, Users, UserPlus, UserCheck, Swords, Clock, Copy, Check, CalendarClock, Star, Flame, Crown } from "lucide-react";
import { usePlayer, ensureGuestSession } from "@/hooks/use-player";
import { motion } from "framer-motion";
import { useT } from "@/i18n/useT";
import { authHeaders, getApiUrl } from "@/lib/utils";
import { usePresence, sendChallenge, pollChallengeStatus, type OnlinePlayer } from "@/lib/usePresence";
import { useFollows } from "@/lib/useFollows";
import { ChallengeNotification } from "@/components/ChallengeNotification";
import { useLocation } from "wouter";
import { trackClientError } from "@/lib/analyticsClient";

type ChallengeState = "idle" | "sending" | "waiting";

async function fetchRankingJson(path: string, signal?: AbortSignal, allowUnauthorized = false): Promise<any> {
  const controller = new AbortController();
  const forwardAbort = () => controller.abort();
  if (signal?.aborted) controller.abort();
  else signal?.addEventListener("abort", forwardAbort, { once: true });
  const timeout = window.setTimeout(() => controller.abort(), 8_000);
  try {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const response = await fetch(getApiUrl() + path, {
        credentials: "include",
        headers: authHeaders(),
        signal: controller.signal,
      });
      if (response.status === 503 && attempt < 2) {
        await new Promise((resolve) => window.setTimeout(resolve, 350 * (attempt + 1)));
        if (controller.signal.aborted) throw new Error("La clasificación tardó más de 8 segundos.");
        continue;
      }
      if (response.status === 401 && allowUnauthorized) return null;
      if (!response.ok) throw new Error("No se pudo cargar el ranking (HTTP " + response.status + ").");
      return await response.json();
    }
    throw new Error("El servidor sigue ocupado. Pulsa Reintentar.");
  } catch (error) {
    if (controller.signal.aborted && !signal?.aborted) {
      throw new Error("La clasificación tardó más de 8 segundos. Pulsa Reintentar.");
    }
    throw error;
  } finally {
    window.clearTimeout(timeout);
    signal?.removeEventListener("abort", forwardAbort);
  }
}

function OnlineDot({ isOnline }: { isOnline: boolean }) {
  if (!isOnline) return null;
  return (
    <span className="inline-block w-2 h-2 rounded-full bg-green-400 shadow-[0_0_5px_#4ade80] flex-shrink-0" title="Online" />
  );
}

function FollowBtn({
  isFollowing,
  onToggle,
}: {
  isFollowing: boolean;
  onToggle: () => void;
}) {
  return (
    <button
      onClick={(e) => { e.stopPropagation(); onToggle(); }}
      className="flex-shrink-0 flex items-center gap-1 px-2 py-1 rounded-lg text-[11px] font-bold transition-all"
      style={
        isFollowing
          ? { background: "rgba(74,222,128,0.12)", border: "1px solid rgba(74,222,128,0.3)", color: "#4ade80" }
          : { background: "rgba(255,255,255,0.07)", border: "1px solid rgba(255,255,255,0.15)", color: "rgba(255,255,255,0.7)" }
      }
      title={isFollowing ? "Dejar de seguir" : "Agregar amigo"}
    >
      {isFollowing ? <UserCheck size={11} /> : <UserPlus size={11} />}
      {isFollowing ? "Amigo" : "Agregar"}
    </button>
  );
}

function ChallengeBtn({
  onlinePlayer,
  currentPlayer,
  lang,
}: {
  onlinePlayer: OnlinePlayer;
  currentPlayer: any;
  lang?: string;
}) {
  const [, setLocation] = useLocation();
  const [state, setState] = useState<ChallengeState>("idle");
  const pendingRef = useRef<string | null>(null);
  const challengeAbortRef = useRef<AbortController | null>(null);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    if (pollRef.current) clearInterval(pollRef.current);
    if (timeoutRef.current) clearTimeout(timeoutRef.current);
    pollRef.current = null;
    timeoutRef.current = null;
    challengeAbortRef.current?.abort();
    pendingRef.current = null;
  }, []);

  const handleChallenge = useCallback(async () => {
    if (state !== "idle" || !currentPlayer) return;
    setState("sending");
    const result = await sendChallenge(currentPlayer, onlinePlayer.playerId, lang);
    if (!result) { setState("idle"); return; }
    pendingRef.current = result.challengeId;
    setState("waiting");
    challengeAbortRef.current?.abort();
    if (pollRef.current) clearInterval(pollRef.current);
    if (timeoutRef.current) clearTimeout(timeoutRef.current);
    const controller = new AbortController();
    challengeAbortRef.current = controller;
    const poll = setInterval(async () => {
      if (!pendingRef.current || controller.signal.aborted) return;
      const status = await pollChallengeStatus(pendingRef.current, controller.signal);
      if (!pendingRef.current || controller.signal.aborted) return;
      if (status.status === "accepted") {
        clearInterval(poll);
        pollRef.current = null;
        if (timeoutRef.current) clearTimeout(timeoutRef.current);
        timeoutRef.current = null;
        pendingRef.current = null;
        setLocation(`/room/${status.roomCode}`);
      } else if (status.status === "declined" || status.status === "expired") {
        clearInterval(poll);
        pollRef.current = null;
        if (timeoutRef.current) clearTimeout(timeoutRef.current);
        timeoutRef.current = null;
        pendingRef.current = null;
        setState("idle");
      }
    }, 2500);
    pollRef.current = poll;
    timeoutRef.current = setTimeout(() => {
      controller.abort();
      clearInterval(poll);
      pollRef.current = null;
      timeoutRef.current = null;
      pendingRef.current = null;
      setState("idle");
    }, 60000);
  }, [state, currentPlayer, onlinePlayer.playerId, lang, setLocation]);

  if (onlinePlayer.roomCode) {
    return (
      <CopyJoinBtn roomCode={onlinePlayer.roomCode} />
    );
  }

  if (state === "waiting") {
    return (
      <span className="flex items-center gap-1 px-2 py-1 text-[11px] text-yellow-400/80 font-bold flex-shrink-0">
        <Clock size={11} /> Esperando…
      </span>
    );
  }

  return (
    <button
      onClick={(e) => { e.stopPropagation(); handleChallenge(); }}
      disabled={state === "sending"}
      className="flex-shrink-0 flex items-center gap-1 px-2 py-1 rounded-lg text-[11px] font-bold transition-all"
      style={{ background: "rgba(249,168,37,0.12)", border: "1px solid rgba(249,168,37,0.3)", color: "#f9a825" }}
      title="Retar a este jugador"
    >
      {state === "sending"
        ? <div className="w-3 h-3 border border-yellow-400/40 border-t-yellow-400 rounded-full animate-spin" />
        : <Swords size={11} />}
      Retar
    </button>
  );
}

function CopyJoinBtn({ roomCode }: { roomCode: string }) {
  const [copied, setCopied] = useState(false);
  const handleCopy = (e: React.MouseEvent) => {
    e.stopPropagation();
    navigator.clipboard.writeText(roomCode).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    });
  };
  return (
    <button
      onClick={handleCopy}
      className="flex-shrink-0 flex items-center gap-1 px-2 py-1 rounded-lg text-[11px] font-bold transition-all"
      style={
        copied
          ? { background: "rgba(74,222,128,0.15)", border: "1px solid rgba(74,222,128,0.3)", color: "#4ade80" }
          : { background: "rgba(249,168,37,0.12)", border: "1px solid rgba(249,168,37,0.3)", color: "#f9a825" }
      }
      title={`Unirse a sala ${roomCode}`}
    >
      {copied ? <><Check size={11} />Copiado</> : <><Copy size={11} />Unirse</>}
    </button>
  );
}

function useWeekCountdown(nextReset?: string) {
  const [timeLeft, setTimeLeft] = useState("");
  useEffect(() => {
    if (!nextReset) return;
    const target = new Date(nextReset).getTime();
    const update = () => {
      const diff = target - Date.now();
      if (diff <= 0) { setTimeLeft("0h 0m"); return; }
      const h = Math.floor(diff / 3600000);
      const m = Math.floor((diff % 3600000) / 60000);
      setTimeLeft(h >= 24 ? `${Math.floor(h / 24)}d ${h % 24}h` : `${h}h ${m}m`);
    };
    update();
    const t = setInterval(update, 60000);
    return () => clearInterval(t);
  }, [nextReset]);
  return timeLeft;
}

export default function Ranking() {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, isLoading, isFetching: globalFetching, isError: globalError, refetch: refetchGlobal } = useGetLeaderboard({ limit: 100 }, {
    query: { queryFn: ({ signal }) => fetchRankingJson("/api/ranking/scores?limit=100", signal), refetchOnMount: "always", staleTime: 0, retry: false } as any
  });
  const { player } = usePlayer();
  const [guestSessionReady, setGuestSessionReady] = useState(false);
  useEffect(() => {
    let active = true;
    if (player?.loginMethod === "guest") {
      void ensureGuestSession(player).then((id) => {
        if (active) setGuestSessionReady(Boolean(id));
      });
    } else {
      setGuestSessionReady(false);
    }
    return () => { active = false; };
  }, [player?.id, player?.loginMethod]);
  const { t, lang } = useT();
  const [, setLocation] = useLocation();
  const isLoggedInPlayer = !!(player && (player.loginMethod !== "guest" || /^(google_|fb_|ig_|apple_|tt_)/.test(player.id)));
  // Always fetch the current player's own stats (works even if outside top 100)
  const { data: myStats } = useGetPlayerStats(
    player?.id ?? "",
    { query: {
      enabled: isLoggedInPlayer,
      queryFn: ({ signal }) => fetchRankingJson("/api/ranking/scores/" + encodeURIComponent(player?.id ?? ""), signal, true),
      refetchOnMount: "always",
      staleTime: 0,
      retry: false,
    } as any }
  );
  // Weekly ranking
  const { data: weeklyData, isLoading: weeklyLoading, isFetching: weeklyFetching, isError: weeklyError, refetch: refetchWeekly } = useQuery({
    queryKey: ["/api/ranking/weekly"],
    queryFn: ({ signal }) => fetchRankingJson("/api/ranking/weekly", signal),
    refetchOnMount: true,
    staleTime: 0,
    retry: false,
  });
  const weeklyPlayers: any[] = weeklyData?.players ?? [];
  const weekCountdown = useWeekCountdown(weeklyData?.nextReset);
  const { data: weeklyMe } = useQuery({
    queryKey: ["/api/ranking/weekly/me", player?.id],
    queryFn: async ({ signal }) => {
      return fetchRankingJson("/api/ranking/weekly/me", signal, true);
    },
    enabled: isLoggedInPlayer || guestSessionReady,
    refetchOnMount: "always",
    staleTime: 0,
    retry: false,
  });

  // Monthly ranking
  const { data: monthlyData, isLoading: monthlyLoading, isFetching: monthlyFetching, isError: monthlyError, refetch: refetchMonthly } = useQuery({
    queryKey: ["/api/ranking/monthly"],
    queryFn: ({ signal }) => fetchRankingJson("/api/ranking/monthly", signal),
    refetchOnMount: true,
    staleTime: 0,
    retry: false,
  });
  const monthlyPlayers: any[] = monthlyData?.players ?? [];
  const monthCountdown = useWeekCountdown(monthlyData?.nextReset);
  const { data: monthlyMe } = useQuery({
    queryKey: ["/api/ranking/monthly/me", player?.id],
    queryFn: async ({ signal }) => {
      return fetchRankingJson("/api/ranking/monthly/me", signal, true);
    },
    enabled: isLoggedInPlayer || guestSessionReady,
    refetchOnMount: "always",
    staleTime: 0,
    retry: false,
  });

  const [filter, setFilter] = useState<"global" | "weekly" | "monthly" | "friends">("weekly");
  const activeRankingLoading = filter === "weekly" ? weeklyFetching : filter === "monthly" ? monthlyFetching : filter === "global" ? globalFetching : false;
  const [showSlowRetry, setShowSlowRetry] = useState(false);
  useEffect(() => {
    if (!activeRankingLoading) {
      setShowSlowRetry(false);
      return;
    }
    const timer = window.setTimeout(() => setShowSlowRetry(true), 3_000);
    return () => window.clearTimeout(timer);
  }, [activeRankingLoading, filter]);
  const activeRankingError = filter === "weekly" ? weeklyError : filter === "monthly" ? monthlyError : filter === "global" ? globalError : false;
  const retryActiveRanking = () => {
    if (filter === "weekly") void refetchWeekly();
    else if (filter === "monthly") void refetchMonthly();
    else if (filter === "global") void refetchGlobal();
  };

  // Presence: online players + incoming challenge notifications
  const { onlinePlayers, incomingChallenge, dismissChallenge } = usePresence(
    player?.loginMethod !== "guest" ? player || null : null,
    null,
    lang
  );
  const onlineMap = new Map(onlinePlayers.map((p) => [p.playerId, p]));

  // Follows: who we follow + follow/unfollow actions
  const { isFollowing, follow, unfollow } = useFollows(
    player?.loginMethod !== "guest" ? player?.id || null : null,
    onlinePlayers
  );

  // Friends list for the friends tab (separate fetch to avoid duplicate)
  const [followedIds, setFollowedIds] = useState<Set<string>>(new Set());
  const [followedFriends, setFollowedFriends] = useState<any[]>([]);
  const [friendsLoadError, setFriendsLoadError] = useState(false);
  const [friendsRetry, setFriendsRetry] = useState(0);
  const [previewPlayer, setPreviewPlayer] = useState<any | null>(null);
  const friendsOwnerRef = useRef(player?.id);

  useEffect(() => {
    if (friendsOwnerRef.current !== player?.id) {
      friendsOwnerRef.current = player?.id;
      setFollowedFriends([]);
      setFollowedIds(new Set());
    }
    setFriendsLoadError(false);
    if (!player?.id) return;
    const controller = new AbortController();
    fetch(`${getApiUrl()}/api/friends/list/${encodeURIComponent(player.id)}`, {
      headers: authHeaders(),
      credentials: "include",
      signal: controller.signal,
    })
      .then((r) => {
        if (!r.ok) throw new Error(`Friends request failed: ${r.status}`);
        return r.json();
      })
      .then((data: { friends?: any[] }) => {
        if (controller.signal.aborted) return;
        if (!Array.isArray(data?.friends) || !data.friends.every((friend) =>
          friend && typeof friend.followedId === "string" && friend.followedId.length > 0
        )) {
          throw new Error("Invalid friends response");
        }
        const friends = data.friends;
        setFollowedFriends(friends);
        setFollowedIds(new Set(friends.map((friend) => friend.followedId)));
        setFriendsLoadError(false);
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted || (error instanceof DOMException && error.name === "AbortError")) return;
        trackClientError(error);
        setFriendsLoadError(true);
      });
    return () => controller.abort();
  }, [player?.id, isFollowing, friendsRetry]);

  // Follow an offline ranking player (no OnlinePlayer data available)
  const followOffline = useCallback(async (p: { playerId: string; playerName: string; avatarColor: string }) => {
    if (!player?.id) return;
    const asOnlinePlayer: OnlinePlayer = {
      playerId: p.playerId,
      name: p.playerName,
      picture: null,
      avatarColor: p.avatarColor || "#e53e3e",
      provider: null,
      roomCode: null,
      lastSeen: Date.now(),
    };
    const succeeded = await follow(asOnlinePlayer);
    if (!succeeded) {
      // The server may have saved the follow even if the response was lost.
      // Re-read the authoritative friends list to reconcile the UI.
      setFriendsRetry((retry) => retry + 1);
      return;
    }
    setFollowedIds(prev => new Set([...prev, p.playerId]));
  }, [player?.id, follow]);

  const unfollowPlayer = useCallback(async (targetId: string) => {
    const succeeded = await unfollow(targetId);
    if (!succeeded) return;
    setFollowedIds(prev => { const s = new Set(prev); s.delete(targetId); return s; });
    setFollowedFriends((prev) => prev.filter((friend) => friend.followedId !== targetId));
  }, [unfollow]);

  const allPlayers = data?.players || [];

  const friendsTabPlayers = (() => {
    if (filter !== "friends") return [];
    const inLeaderboard = allPlayers.filter((p: any) =>
      followedIds.has(p.playerId) || p.playerId === player?.id
    );
    const inLeaderboardIds = new Set(inLeaderboard.map((p: any) => p.playerId));
    const notInLeaderboard: any[] = followedFriends
      .filter((f: any) => !inLeaderboardIds.has(f.followedId) && f.followedId !== player?.id)
      .map((f: any) => ({
        playerId: f.followedId,
        playerName: f.followedName,
        avatarColor: f.followedAvatarColor,
        totalScore: 0,
        gamesPlayed: 0,
        wins: 0,
        noGames: true,
      }));
    return [...inLeaderboard, ...notInLeaderboard];
  })();

  const players =
    filter === "friends" ? friendsTabPlayers :
    filter === "weekly"  ? weeklyPlayers :
    filter === "monthly" ? monthlyPlayers :
    allPlayers;
  const top3 = players.slice(0, 3);
  const rest = players.slice(3);
  const baseList = filter === "weekly" ? weeklyPlayers : filter === "monthly" ? monthlyPlayers : allPlayers;
  // Guest sessions use a server-derived canonical ID that can differ from the
  // locally stored profile ID. The private period endpoint is authoritative.
  const currentRankingPlayerId =
    (filter === "weekly" ? weeklyMe?.playerId : filter === "monthly" ? monthlyMe?.playerId : null) ??
    player?.id;
  const myEntry = baseList.find((p: any) => p.playerId === currentRankingPlayerId);
  const myRank = myEntry ? baseList.indexOf(myEntry) + 1 : null;
  const isLoggedIn = player && player.loginMethod !== "guest";
  // If not in the top-100 list, build an entry from personal stats
  const myFallbackEntry = !myEntry && myStats?.score && myStats.score.gamesPlayed > 0
    ? {
        playerId: player?.id,
        playerName: myStats.score.playerName,
        avatarColor: myStats.score.avatarColor || player?.avatarColor,
        picture: (myStats.score as any).picture || (player as any)?.picture || null,
        avatarFrame: (myStats.score as any).avatarFrame || null,
        totalScore: myStats.score.totalScore,
        gamesPlayed: myStats.score.gamesPlayed,
        wins: myStats.score.wins,
        globalRank: myStats.score.globalRank,
        bestScore: myStats.score.bestScore,
      }
    : null;
  const myDisplayStats = (myFallbackEntry ?? myStats?.score ?? null) as any;

  function RankingAvatar({ p, size="w-9 h-9", className="" }: { p: any; size?: string; className?: string }) {
    return <ProfilePhotoAvatar picture={p.picture} glyph={p.avatarGlyph} name={p.playerName || ""} color={p.avatarColor} frame={p.avatarFrame} title={p.equippedTitle} size={size} className={className} />;
  }

const PODIUM_ORDER = [1, 0, 2];
  const medalColors: Record<number, { bg: string; border: string; size: string; label: string }> = {
    0: { bg: "linear-gradient(135deg, #f9a825, #f57f17)", border: "#f9a825", size: "w-20 h-20 text-3xl", label: "🥇" },
    1: { bg: "linear-gradient(135deg, #9e9e9e, #757575)", border: "#9e9e9e",  size: "w-16 h-16 text-2xl", label: "🥈" },
    2: { bg: "linear-gradient(135deg, #a0522d, #795548)", border: "#a0522d", size: "w-14 h-14 text-xl",  label: "🥉" },
  };
  const openProfile = useCallback((playerId: string) => {
    setLocation(`/player/${encodeURIComponent(playerId)}`);
  }, [setLocation]);

  return (
    <Layout>
      {/* Incoming challenge overlay */}
      {incomingChallenge && (
        <ChallengeNotification challenge={incomingChallenge} onDismiss={dismissChallenge} />
      )}

      <div className="flex-1 flex flex-col max-w-3xl mx-auto w-full py-8 space-y-6">

        <div className="text-center">
          <h1 className="text-4xl md:text-5xl font-display font-black text-white flex items-center justify-center gap-4">
            <Trophy className="w-10 h-10 text-secondary" />
            {t.ranking.title}
            <Trophy className="w-10 h-10 text-secondary" />
          </h1>
          {onlinePlayers.length > 0 && (
            <p className="mt-2 text-xs text-green-400/70 font-bold flex items-center justify-center gap-1.5">
              <span className="inline-block w-1.5 h-1.5 rounded-full bg-green-400 shadow-[0_0_4px_#4ade80]" />
              {onlinePlayers.length} jugador{onlinePlayers.length !== 1 ? "es" : ""} online ahora
            </p>
          )}
          {isLoggedInPlayer && player && (
            <div className="mt-3 flex flex-col items-center gap-2">
              <button
                onClick={() => setLocation(`/player/${encodeURIComponent(player.id)}`)}
                className="inline-flex items-center gap-2 px-4 py-2 rounded-full text-sm font-bold transition-all hover:scale-105"
                style={{ background: "rgba(255,255,255,0.07)", border: "1px solid rgba(255,255,255,0.15)", color: "rgba(255,255,255,0.7)" }}
              >
                <div className="w-5 h-5 rounded-full flex items-center justify-center text-white text-[10px] font-black" style={{ backgroundColor: player.avatarColor || "#e53e3e" }}>
                  {player.name.charAt(0).toUpperCase()}
                </div>
                Mi Perfil
              </button>
              <div className="flex items-center gap-2 text-[11px] font-bold text-white/55">
                <span>Récord global:</span>
                <span className="text-secondary">
                  #{myDisplayStats?.globalRank ?? "—"}
                </span>
                <span>•</span>
                <span>Mejor partida:</span>
                <span className="text-secondary">
                  {myDisplayStats?.bestScore ?? 0}
                </span>
              </div>
            </div>
          )}
        </div>

        {(filter === "weekly" || filter === "monthly") && (
          <div className="mx-auto w-full max-w-md rounded-xl border border-white/10 bg-black/20 px-4 py-3 text-center">
            <p className="text-2xl font-black text-secondary tabular-nums">
              {Number(filter === "weekly" ? weeklyData?.participantsCount ?? 0 : monthlyData?.participantsCount ?? 0).toLocaleString()}
            </p>
            <p className="text-xs font-bold text-white/65">
              {lang === "en" ? "players who started at least one game" :
               lang === "pt" ? "jogadores que iniciaram pelo menos uma partida" :
               lang === "fr" ? "joueurs ayant commencé au moins une partie" :
               "jugadores que han iniciado al menos una partida"}
            </p>
            <p className="mt-1 text-[10px] text-white/35">
              {lang === "en" ? "Includes guests; participation is separate from verified ranking scores." :
               lang === "pt" ? "Inclui convidados; participação não equivale a pontos validados." :
               lang === "fr" ? "Invités inclus ; la participation est distincte des scores validés." :
               "Incluye invitados; participar no significa tener una puntuación validada en el ranking."}
            </p>
          </div>
        )}

        <div className="flex justify-center">
          <div className="bg-black/30 p-1 rounded-full flex gap-1">
            <button
              className={`px-4 py-2 rounded-full font-bold transition-all flex items-center gap-2 ${filter === "weekly" ? "bg-amber-500 text-black shadow-md" : "text-white hover:bg-white/10"}`}
              onClick={() => setFilter("weekly")}
            >
              <CalendarClock className="w-4 h-4" />
              {lang === "en" ? "Week" : lang === "pt" ? "Semana" : lang === "fr" ? "Semaine" : "Semana"}
            </button>
            <button
              className={`px-4 py-2 rounded-full font-bold transition-all flex items-center gap-2 ${filter === "monthly" ? "bg-purple-500 text-white shadow-md" : "text-white hover:bg-white/10"}`}
              onClick={() => setFilter("monthly")}
            >
              <Star className="w-4 h-4" />
              {lang === "en" ? "Month" : lang === "pt" ? "Mês" : lang === "fr" ? "Mois" : "Mes"}
            </button>
            <button
              className={`px-4 py-2 rounded-full font-bold transition-all flex items-center gap-2 ${filter === "global" ? "bg-secondary text-black shadow-md" : "text-white hover:bg-white/10"}`}
              onClick={() => setFilter("global")}
            >
              <Trophy className="w-4 h-4" />
              {lang === "en" ? "All-time" : lang === "pt" ? "Histórico" : lang === "fr" ? "Total" : "Histórico"}
            </button>
            <button
              className={`px-4 py-2 rounded-full font-bold transition-all flex items-center gap-2 ${filter === "friends" ? "bg-secondary text-black shadow-md" : "text-white hover:bg-white/10"}`}
              onClick={() => setFilter("friends")}
            >
              <Users className="w-4 h-4" />
              {lang === "en" ? "Friends" : lang === "pt" ? "Amigos" : lang === "fr" ? "Amis" : "Amigos"}
            </button>
          </div>
        </div>

        {/* Weekly countdown banner */}
        {filter === "weekly" && weekCountdown && (
          <motion.div
            initial={{ opacity: 0, y: -8 }}
            animate={{ opacity: 1, y: 0 }}
            className="flex items-center justify-center gap-2 py-2 px-4 rounded-2xl text-sm font-bold"
            style={{ background: "rgba(245,158,11,0.12)", border: "1px solid rgba(245,158,11,0.3)", color: "#f59e0b" }}
          >
            <CalendarClock className="w-4 h-4 flex-shrink-0" />
            {lang === "en" ? `Resets in ${weekCountdown}` :
             lang === "pt" ? `Reinicia em ${weekCountdown}` :
             lang === "fr" ? `Réinitialise dans ${weekCountdown}` :
             `Reinicia en ${weekCountdown}`}
            {" "}·{" "}
            {lang === "en" ? "Who will win this week?" :
             lang === "pt" ? "Quem vai ganhar esta semana?" :
             lang === "fr" ? "Qui va gagner cette semaine ?" :
             "¿Quién gana esta semana?"}
          </motion.div>
        )}

        {/* Monthly countdown banner */}
        {filter === "monthly" && monthCountdown && (
          <motion.div
            initial={{ opacity: 0, y: -8 }}
            animate={{ opacity: 1, y: 0 }}
            className="flex items-center justify-center gap-2 py-2 px-4 rounded-2xl text-sm font-bold"
            style={{ background: "rgba(168,85,247,0.12)", border: "1px solid rgba(168,85,247,0.3)", color: "#c084fc" }}
          >
            <Star className="w-4 h-4 flex-shrink-0" />
            {lang === "en" ? `Resets in ${monthCountdown}` :
             lang === "pt" ? `Reinicia em ${monthCountdown}` :
             lang === "fr" ? `Réinitialise dans ${monthCountdown}` :
             `Reinicia en ${monthCountdown}`}
            {" "}·{" "}
            {lang === "en" ? "Top monthly champions" :
             lang === "pt" ? "Campeões do mês" :
             lang === "fr" ? "Champions du mois" :
             "¡Campeones del mes!"}
          </motion.div>
        )}

        {filter === "friends" && friendsLoadError && players.length > 0 && (
          <div role="status" className="mb-3 rounded-xl border border-white/10 bg-black/20 p-3 text-center text-sm text-white/60">
            No se ha podido actualizar la lista de amigos. Se mantienen los datos anteriores.
            <button type="button" onClick={() => setFriendsRetry((retry) => retry + 1)} className="ml-2 font-black text-secondary underline">Reintentar</button>
          </div>
        )}
        {showSlowRetry && !activeRankingError && (
          <div className="mb-3 flex items-center justify-between gap-3 rounded-xl border border-white/10 bg-black/20 p-3">
            <span className="text-sm text-white/70">El ranking está tardando más de 3 segundos.</span>
            <button type="button" onClick={retryActiveRanking} className="px-4 py-2 rounded-xl font-black text-sm bg-secondary text-black">Reintentar</button>
          </div>
        )}
        {activeRankingError ? (
          <div className="p-8 text-center bg-black/20 rounded-2xl border border-white/10">
            <p className="text-white/70 font-bold mb-3">No se ha podido cargar el ranking. Comprueba la conexión e inténtalo de nuevo.</p>
            <button type="button" onClick={retryActiveRanking} className="px-5 py-3 rounded-xl font-black text-sm bg-secondary text-black">Reintentar</button>
          </div>
        ) : (filter === "weekly" ? weeklyLoading : filter === "monthly" ? monthlyLoading : isLoading) ? (
          <div className="space-y-3">
            {[1,2,3,4,5].map(i => (
              <div key={i} className="h-16 bg-white/10 rounded-xl animate-pulse" />
            ))}
          </div>
        ) : players.length === 0 && filter === "friends" && friendsLoadError ? (
          <div className="p-8 text-center text-white/60 font-bold bg-black/20 rounded-2xl border border-white/10">
            <p>No se ha podido actualizar la lista de amigos. Comprueba la conexión e inténtalo de nuevo.</p>
            <button type="button" onClick={() => setFriendsRetry((retry) => retry + 1)} className="mt-3 px-5 py-2 rounded-xl font-black text-sm bg-secondary text-black">Volver a cargar</button>
          </div>
        ) : players.length === 0 && filter === "friends" ? (
          <div className="p-16 text-center text-white/50 font-bold bg-black/20 rounded-2xl border border-white/10">
            <Users className="w-12 h-12 mx-auto mb-4 opacity-20" />
            <p>Ningún amigo aparece en el ranking aún.</p>
            <p className="text-sm mt-2 text-white/30">
              Agrega amigos desde el ranking global con el botón <UserPlus className="inline w-3 h-3" /> Agregar.
            </p>
          </div>
        ) : players.length === 0 && filter === "weekly" && Number(weeklyData?.participantsCount ?? 0) > 0 ? (
          <div role="status" className="p-8 text-center text-white/70 font-bold bg-black/20 rounded-2xl border border-white/10">
            <CalendarClock className="w-10 h-10 mx-auto mb-3 text-secondary" />
            <p className="text-lg">Ya han empezado a jugar {Number(weeklyData?.participantsCount ?? 0).toLocaleString()} jugadores esta semana.</p>
            <p className="mt-2 text-sm text-white/55">Aún no hay puntuaciones verificadas para mostrar. Las partidas de invitados cuentan como participación, pero no se convierten automáticamente en puntos del ranking.</p>
          </div>
        ) : players.length === 0 && filter === "weekly" ? (
          <div className="p-16 text-center text-white/50 font-bold bg-black/20 rounded-2xl border border-white/10">
            <CalendarClock className="w-12 h-12 mx-auto mb-4 opacity-20" />
            <p className="text-lg">
              {lang === "en" ? "No games this week yet. Be the first!" :
               lang === "pt" ? "Nenhum jogo esta semana ainda. Sê o primeiro!" :
               lang === "fr" ? "Aucune partie cette semaine. Sois le premier !" :
               "Nadie ha jugado esta semana aún. ¡Sé el primero!"}
            </p>
          </div>
        ) : players.length === 0 && filter === "monthly" && Number(monthlyData?.participantsCount ?? 0) > 0 ? (
          <div role="status" className="p-8 text-center text-white/70 font-bold bg-black/20 rounded-2xl border border-white/10">
            <Star className="w-10 h-10 mx-auto mb-3 text-secondary" />
            <p className="text-lg">Ya han empezado a jugar {Number(monthlyData?.participantsCount ?? 0).toLocaleString()} jugadores este mes.</p>
            <p className="mt-2 text-sm text-white/55">Aún no hay puntuaciones verificadas para mostrar. Las partidas de invitados cuentan como participación, pero no se convierten automáticamente en puntos del ranking.</p>
          </div>
        ) : players.length === 0 && filter === "monthly" ? (
          <div className="p-16 text-center text-white/50 font-bold bg-black/20 rounded-2xl border border-white/10">
            <Star className="w-12 h-12 mx-auto mb-4 opacity-20" />
            <p className="text-lg">
              {lang === "en" ? "No games this month yet. Be the first!" :
               lang === "pt" ? "Nenhum jogo este mês ainda. Sê o primeiro!" :
               lang === "fr" ? "Aucune partie ce mois. Sois le premier !" :
               "Nadie ha jugado este mes aún. ¡Sé el primero!"}
            </p>
          </div>
        ) : players.length === 0 ? (
          <div className="p-16 text-center text-white/50 font-bold bg-black/20 rounded-2xl border border-white/10">
            <Trophy className="w-12 h-12 mx-auto mb-4 opacity-20" />
            <p>{t.ranking.noRanking}</p>
          </div>
        ) : (
          <>
            {filter === "friends" && followedFriends.length > 0 && friendsTabPlayers.some((p: any) => p.noGames) && (
              <div className="px-3 py-2 bg-white/5 border border-white/10 rounded-xl text-xs text-white/40 text-center">
                {friendsTabPlayers.filter((p: any) => p.noGames).length === 1
                  ? "1 amigo aún no ha jugado una partida registrada."
                  : `${friendsTabPlayers.filter((p: any) => p.noGames).length} amigos aún no han jugado una partida registrada.`}
              </div>
            )}

            {/* ── MY POSITION CARD ── */}
            {(() => {
              // Public lists remain capped at 100. The authenticated player gets
              // a separate private period position when outside that visible list.
              const periodEntry =
                filter === "weekly" ? weeklyMe :
                filter === "monthly" ? monthlyMe : null;
              // When the private period endpoint and public list contain the
              // same player, use the public row if their totals disagree so the
              // highlighted card can never contradict that player's table row.
              const hasMatchingPublicEntry = Boolean(
                periodEntry?.playerId &&
                myEntry?.playerId === periodEntry.playerId
              );
              const privatePeriodEntryIsConsistent =
                !hasMatchingPublicEntry ||
                Number(periodEntry?.totalScore ?? 0) === Number(myEntry?.totalScore ?? 0);
              const usePrivatePeriodEntry =
                (filter === "weekly" || filter === "monthly") &&
                Number(periodEntry?.gamesPlayed ?? 0) > 0 &&
                privatePeriodEntryIsConsistent;
              const displayEntry =
                usePrivatePeriodEntry
                  ? periodEntry
                  : myEntry && myRank && myRank > 3
                    ? myEntry
                    : filter === "global"
                      ? myFallbackEntry
                      : null;
              const displayRank =
                filter === "weekly" || filter === "monthly"
                  ? usePrivatePeriodEntry
                    ? periodEntry?.rank ?? (myRank && myRank > 3 ? myRank : null)
                    : myRank && myRank > 3
                      ? myRank
                      : null
                  : myRank && myRank > 3
                    ? myRank
                    : myFallbackEntry?.globalRank ?? null;
              if (!displayEntry || filter === "friends") return null;
              return (
                <Card className="p-3 bg-secondary/10 border border-secondary/30">
                  <div className="flex items-center gap-3">
                    <span className="text-secondary font-black text-lg w-10 text-center">
                      {displayRank ? `#${displayRank}` : "—"}
                    </span>
                    <RankingAvatar p={displayEntry} />
                    <span className="flex-1 font-black">{(displayEntry as any).playerName} <span className="text-secondary text-xs">({t.game.you})</span></span>
                    <span className="text-white/60 text-sm">{(displayEntry as any).gamesPlayed}</span>
                    <span className="text-secondary font-black text-lg">{(displayEntry as any).totalScore} {t.game.points}</span>
                  </div>
                  {(displayEntry as any).globalRank != null && (
                    <p className="mt-2 text-[11px] text-white/45 font-bold">
                      Récord global: #{(displayEntry as any).globalRank} · Mejor partida: {(displayEntry as any).bestScore ?? 0}
                    </p>
                  )}
                </Card>
              );
            })()}


            {/* ── PODIUM ── */}
            {top3.length > 0 && (
              <div className="flex items-end justify-center gap-4 py-4">
                {PODIUM_ORDER.map(visualIdx => {
                  const p = top3[visualIdx];
                  if (!p) return <div key={visualIdx} className="w-24" />;
                  const m = medalColors[visualIdx];
                  const isMe = p.playerId === currentRankingPlayerId;
                  const podiumHeights = ["h-28", "h-20", "h-16"];
                  const isOnline = onlineMap.has(p.playerId);
                  const onlineData = onlineMap.get(p.playerId);
                  const alreadyFollowing = isFollowing(p.playerId) || followedIds.has(p.playerId);

                  return (
                    <motion.div
                      key={p.playerId}
                      initial={{ opacity: 0, y: 40 }}
                      animate={{ opacity: 1, y: 0 }}
                      transition={{ delay: visualIdx * 0.15, type: "spring", bounce: 0.4 }}
                      className="flex flex-col items-center gap-2 cursor-pointer"
                      onClick={() => setPreviewPlayer(p)}
                    >
                      <span className="text-2xl">{m.label}</span>
                      <motion.div
                        animate={visualIdx === 0 ? { y: [0, -4, 0] } : {}}
                        transition={{ repeat: Infinity, duration: 2 }}
                        className={`${m.size} rounded-full flex items-center justify-center font-black text-white shadow-xl border-4 relative overflow-hidden`}
                        style={{ background: p.avatarColor || "#555", borderColor: m.border }}
                      >
                        <RankingAvatar p={p} size="w-full h-full" />
                        {isMe && (
                          <span className="absolute -top-2 -right-2 bg-secondary text-black text-[9px] font-black px-1.5 py-0.5 rounded-full">{t.game.you.toUpperCase()}</span>
                        )}
                        {isOnline && !isMe && (
                          <span className="absolute -bottom-1 -right-1 w-3.5 h-3.5 rounded-full bg-green-400 border-2 border-[hsl(222_47%_11%)] shadow-[0_0_6px_#4ade80]" />
                        )}
                        {(p as any).isPremium && !isMe && (
                          <span className="absolute -bottom-1 -left-1 w-4 h-4 rounded-full flex items-center justify-center shadow" style={{ background: "linear-gradient(135deg, #f9a825, #f57c00)" }}>
                            <Crown className="w-2.5 h-2.5 text-white" />
                          </span>
                        )}
                      </motion.div>
                      <div className="text-center">
                        <p className="font-black text-sm truncate max-w-[80px]">{p.playerName}</p>
                        {(p as any).title && <p className="text-[10px] text-white/40 leading-tight truncate max-w-[80px]">{(p as any).title}</p>}
                        <p className={`font-black ${(p as any).noGames ? "text-white/30 text-xs" : "text-secondary"}`}>
                          {(p as any).noGames ? "Sin partidas" : `${p.totalScore} ${t.game.points}`}
                        </p>
                        {((p as any).currentStreak ?? 0) >= 2 && (
                          <p className="text-[10px] text-orange-400 font-bold flex items-center justify-center gap-0.5 mt-0.5">
                            <Flame size={9} /> {(p as any).currentStreak}
                          </p>
                        )}
                        {((p as any).achievementCount ?? 0) > 0 && (
                          <p className="text-[10px] text-yellow-300 font-black flex items-center justify-center gap-0.5 mt-0.5">
                            <Trophy size={9} /> {(p as any).achievementCount}/12
                          </p>
                        )}
                      </div>

                      {/* Podium action buttons */}
                      {!isMe && isLoggedIn && (
                        <div className="flex flex-col items-center gap-1">
                          <FollowBtn
                            isFollowing={alreadyFollowing}
                            onToggle={() =>
                              alreadyFollowing
                                ? unfollowPlayer(p.playerId)
                                : followOffline(p)
                            }
                          />
                          {isOnline && onlineData && (
                            <ChallengeBtn onlinePlayer={onlineData} currentPlayer={player} lang={lang} />
                          )}
                        </div>
                      )}

                      <div
                        className={`${podiumHeights[visualIdx]} w-24 rounded-t-xl flex items-end justify-center pb-2`}
                        style={{ background: `linear-gradient(to bottom, ${m.border}33, ${m.border}11)`, border: `1px solid ${m.border}44` }}
                      >
                        <span className="font-black text-2xl opacity-30">#{visualIdx + 1}</span>
                      </div>
                    </motion.div>
                  );
                })}
              </div>
            )}

            {previewPlayer && (
              <div
                className="fixed inset-0 z-50 flex items-end justify-center p-4 bg-black/60"
                onClick={() => setPreviewPlayer(null)}
              >
                <div
                  className="w-full max-w-sm rounded-3xl p-4 bg-[#0e0a2e] border border-white/10 shadow-2xl"
                  onClick={(e) => e.stopPropagation()}
                >
                  <div className="flex items-center gap-3">
                    <div className="w-14 h-14 rounded-full flex items-center justify-center text-white font-black text-xl"
                      style={{ backgroundColor: previewPlayer.avatarColor || "#555" }}>
                      <RankingAvatar p={previewPlayer} size="w-14 h-14" />
                    </div>
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2">
                        <p className="font-black text-white text-lg truncate">{previewPlayer.playerName}</p>
                        {(previewPlayer as any).isPremium && (
                          <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-full text-[9px] font-black flex-shrink-0" style={{ background: "rgba(249,168,37,0.2)", border: "1px solid rgba(249,168,37,0.4)", color: "#f9a825" }}>
                            <Crown className="w-2.5 h-2.5" /> PRO
                          </span>
                        )}
                      </div>
                      <p className="text-xs text-white/40 truncate">{(previewPlayer as any).title || "Jugador"}</p>
                    </div>
                    <button
                      className="px-3 py-1.5 rounded-full text-xs font-bold bg-white/10 text-white"
                      onClick={() => openProfile(previewPlayer.playerId)}
                    >
                      Ver perfil
                    </button>
                  </div>
                </div>
              </div>
            )}

            {/* ── REST OF LIST ── */}
            {rest.length > 0 && (
              <Card className="p-2 bg-black/20 border-white/10 shadow-xl">
                <div className="grid grid-cols-[36px_1fr_64px_auto] gap-2 px-3 py-2 text-xs font-bold text-white/40 uppercase tracking-wider">
                  <div className="text-center">#</div>
                  <div>{t.ranking.player}</div>
                  <div className="text-right">{t.ranking.score}</div>
                  <div />
                </div>
                <div className="flex flex-col gap-1">
                  {rest.map((p: any, idx: number) => {
                    const position = filter === "global" ? idx + 4 : players.indexOf(p) + 1;
                    const isMe = p.playerId === currentRankingPlayerId;
                    const isOnline = onlineMap.has(p.playerId);
                    const onlineData = onlineMap.get(p.playerId);
                    const alreadyFollowing = isFollowing(p.playerId) || followedIds.has(p.playerId);

                    return (
                      <motion.div
                        key={p.playerId}
                        initial={{ opacity: 0, x: -10 }}
                        animate={{ opacity: 1, x: 0 }}
                        transition={{ delay: idx * 0.04 }}
                        onClick={() => !isMe && !p.noGames && setLocation(`/player/${encodeURIComponent(p.playerId)}`)}
                        className={`grid grid-cols-[36px_1fr_64px_auto] gap-2 px-3 py-2.5 items-center rounded-xl transition-all ${
                          isMe
                            ? "bg-secondary text-black font-black shadow-md shadow-secondary/20"
                            : p.noGames
                            ? "bg-white/5 border border-white/5 text-white/40 font-bold"
                            : "bg-card/60 hover:bg-card border border-white/5 text-white font-bold cursor-pointer hover:border-secondary/30"
                        }`}
                      >
                        {/* Position */}
                        <div className={`text-center font-bold text-sm ${isMe ? "text-black/60" : "text-white/30"}`}>
                          {p.noGames ? "-" : position}
                        </div>

                        {/* Player name + online dot + streak + title */}
                        <div className="flex items-center gap-2 overflow-hidden">
                          <div className="relative flex-shrink-0">
                            <RankingAvatar p={p} size="w-7 h-7" />
                            {isOnline && (
                              <span className="absolute -bottom-0.5 -right-0.5 w-2.5 h-2.5 rounded-full bg-green-400 border-2 border-[hsl(222_47%_11%)] shadow-[0_0_4px_#4ade80]" />
                            )}
                            {(p as any).isPremium && (
                              <span className="absolute -top-0.5 -right-0.5 w-3.5 h-3.5 rounded-full flex items-center justify-center" style={{ background: "linear-gradient(135deg, #f9a825, #f57c00)" }}>
                                <Crown className="w-2 h-2 text-white" />
                              </span>
                            )}
                          </div>
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5 flex-wrap">
                              <span className="truncate text-sm">{p.playerName}</span>
                              {isMe && <span className={`text-[10px] font-bold ${isMe ? "text-black/50" : "text-white/40"}`}>({t.game.you})</span>}
                              {(p.currentStreak ?? 0) >= 2 && (
                                <span className={`flex items-center gap-0.5 text-[10px] font-bold ${isMe ? "text-black/60" : "text-orange-400"}`}>
                                  <Flame size={9} />{p.currentStreak}
                                </span>
                              )}
                              {((p as any).achievementCount ?? 0) > 0 && (
                                <span
                                  className={`flex items-center gap-0.5 text-[10px] font-black tracking-tight ${isMe ? "text-black/70" : "text-yellow-300/95"}`}
                                  title="Logros desbloqueados"
                                >
                                  <Trophy size={9} />
                                  {(p as any).achievementCount}/12
                                </span>
                              )}
                            </div>
                            {p.title && !isMe && (
                              <p className="text-[10px] text-white/40 font-medium leading-none mt-0.5 truncate">{p.title}</p>
                            )}
                            {isOnline && !isMe && (
                              <p className="text-[10px] text-green-400/80 font-medium leading-none mt-0.5">
                                {onlineData?.roomCode ? `En sala: ${onlineData.roomCode}` : "En el menú"}
                              </p>
                            )}
                          </div>
                        </div>

                        {/* Score */}
                        <div className={`text-right font-black ${isMe ? "text-black" : p.noGames ? "text-white/30" : "text-secondary"}`}>
                          {p.noGames ? "—" : p.totalScore}
                        </div>

                        {/* Actions */}
                        <div className="flex items-center gap-1 justify-end">
                          {!isMe && isLoggedIn && (
                            <>
                              <FollowBtn
                                isFollowing={alreadyFollowing}
                                onToggle={() =>
                                  alreadyFollowing
                                    ? unfollowPlayer(p.playerId)
                                    : followOffline(p)
                                }
                              />
                              {isOnline && onlineData && (
                                <ChallengeBtn onlinePlayer={onlineData} currentPlayer={player} lang={lang} />
                              )}
                            </>
                          )}
                        </div>
                      </motion.div>
                    );
                  })}
                </div>
              </Card>
            )}
          </>
        )}
      </div>
    </Layout>
  );
}
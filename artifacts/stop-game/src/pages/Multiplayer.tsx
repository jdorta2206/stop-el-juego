import { useState, useEffect, useRef } from "react";
import { useLocation } from "wouter";
import { Layout } from "@/components/Layout";
import { Button, Card, Input } from "@/components/ui";
import { createRoom, joinRoom, useCreateRoom, useJoinRoom } from "@workspace/api-client-react";
import { ensureGuestSession, usePlayer } from "@/hooks/use-player";
import { OnlineFriends } from "@/components/OnlineFriends";
import { InviteFriends } from "@/components/InviteFriends";
import { Users, Plus, LogIn, UserPlus, Globe, Lock, RefreshCw, Flag } from "lucide-react";
import { useT } from "@/i18n/useT";
import { getCurrentLang, getApiUrl, authHeaders } from "@/lib/utils";
import { loadActiveRoom, clearActiveRoom } from "@/lib/activeRoom";
import { AnimatePresence, motion } from "framer-motion";

type PublicRoomsError = { kind: "http"; status: number } | { kind: "network" };

interface PublicRoom {
  roomCode: string;
  hostId: string;
  hostName: string;
  maxRounds: number;
  language: string;
  playerCount: number;
  createdAt: string;
}

const LANG_FLAGS: Record<string, string> = { es: "🇪🇸", en: "🇬🇧", pt: "🇧🇷", fr: "🇫🇷" };

export default function Multiplayer() {
  const [, setLocation] = useLocation();
  const { player } = usePlayer();
  const { t } = useT();
  const [roomCode, setRoomCode] = useState(() => {
    const params = new URLSearchParams(window.location.search);
    return (params.get("room") || "").toUpperCase();
  });
  const [error, setError] = useState("");
  const [showInvite, setShowInvite] = useState(false);
  const [isPublic, setIsPublic] = useState(false);
  const [gameMode, setGameMode] = useState<"classic" | "blitz" | "challenge" | "random">("classic");
  const [maxPlayers, setMaxPlayers] = useState(8);
  const [publicRooms, setPublicRooms] = useState<PublicRoom[]>([]);
  const [loadingPublic, setLoadingPublic] = useState(false);
  const [publicRoomsError, setPublicRoomsError] = useState<PublicRoomsError | null>(null);
  const [resumeCode, setResumeCode] = useState<string | null>(null);

  // PWA share_target delivers the shared link as ?url=<encoded-url>.
  // Accept same-origin room links and personal invite links; never navigate
  // to an arbitrary external URL supplied through the share target.
  useEffect(() => {
    const shared = new URLSearchParams(window.location.search).get("url");
    if (!shared) return;
    try {
      const target = new URL(shared, window.location.origin);
      if (target.origin !== window.location.origin) return;

      const sharedRoom =
        target.searchParams.get("room") ??
        target.pathname.match(/^\/room\/([^/]+)$/i)?.[1];
      if (sharedRoom) {
        setRoomCode(sharedRoom.toUpperCase().slice(0, 6));
        return;
      }

      // Personal InviteFriends links land on "/?ref=...&from=...".
      // The share target action is /multiplayer, so restore that URL so the
      // existing Home invite-banner flow can process it normally.
      if (
        (target.pathname === "/" || target.pathname === "") &&
        (target.searchParams.has("ref") || target.searchParams.has("from"))
      ) {
        window.location.replace(target.pathname + target.search);
      }
    } catch {
      // Ignore malformed share-target payloads and keep the normal join UI.
    }
  }, []);
  const [resuming, setResuming] = useState(false);
  const publicRoomsAbortRef = useRef<AbortController | null>(null);

  // Room creation/join must carry the same signed identity used in the body.
  // Guest IDs are canonicalized by the API before the request is sent.
  const createMutation = useCreateRoom({
    mutation: {
      mutationFn: async ({ data }) => {
        const signedPlayerId = await ensureGuestSession({ id: data.hostId, loginMethod: "guest" });
        if (!signedPlayerId) throw new Error("Guest session unavailable");
        return createRoom({ ...data, hostId: signedPlayerId }, { headers: authHeaders() });
      },
    },
  });
  const joinMutation = useJoinRoom({
    mutation: {
      mutationFn: async ({ roomCode, data }) => {
        const signedPlayerId = await ensureGuestSession({ id: data.playerId, loginMethod: "guest" });
        if (!signedPlayerId) throw new Error("Guest session unavailable");
        return joinRoom(roomCode, { ...data, playerId: signedPlayerId }, { headers: authHeaders() });
      },
    },
  });

  // 🛟 Resume banner: if the player has a recent active room saved (closed app,
  // lost connection, switched device), offer one-tap rejoin. Validates against
  // the server first — if the room is gone or they're not a member, we clear
  // the stale pointer silently so we never show a dead button.
  useEffect(() => {
    if (!player) return;
    const saved = loadActiveRoom();
    if (!saved || saved.playerId !== player.id) {
      if (saved && saved.playerId !== player.id) clearActiveRoom();
      return;
    }
    const controller = new AbortController();
    (async () => {
      try {
        // Refresh a guest credential before checking membership. An expired
        // tab token otherwise makes the API return a sanitized room preview,
        // which this client could mistake for a room the player has left.
        const signedPlayerId = await ensureGuestSession(player);
        if (controller.signal.aborted) return;
        if (!signedPlayerId) return;
        const r = await fetch(getApiUrl() + "/api/rooms/" + saved.code + "?viewerId=" + encodeURIComponent(signedPlayerId), {
          signal: controller.signal,
          credentials: "include",
          headers: authHeaders(),
        });
        if (controller.signal.aborted) return;
        if (!r.ok) { clearActiveRoom(); return; }
        const room = await r.json() as { status?: string; players?: Array<{ playerId: string }> };
        if (controller.signal.aborted) return;
        if (room?.status === "finished") { clearActiveRoom(); return; }
        const isMember = (room?.players ?? []).some(p => p.playerId === signedPlayerId);
        if (!isMember) { clearActiveRoom(); return; }
        setResumeCode(saved.code);
      } catch {
        if (controller.signal.aborted) return;
      }
    })();
    return () => { controller.abort(); };
  }, [player?.id]);

  const handleResume = async () => {
    if (!player || !resumeCode || resuming) return;
    setResuming(true);
    try {
      await joinMutation.mutateAsync({
        roomCode: resumeCode,
        data: {
          playerId: player.id,
          playerName: player.name,
          avatarColor: player.avatarColor,
          picture: player.picture || null,
        } as import("@workspace/api-client-react").JoinRoomRequest & { loginMethod?: string | null },
      });
      setLocation(`/room/${resumeCode}`);
    } catch {
      clearActiveRoom();
      setResumeCode(null);
      setResuming(false);
    }
  };

  const dismissResume = () => {
    clearActiveRoom();
    setResumeCode(null);
  };

  const loadPublicRooms = async () => {
    // Do not abort a valid in-flight request just because the polling interval fired.
    if (publicRoomsAbortRef.current) return;
    const controller = new AbortController();
    publicRoomsAbortRef.current = controller;
    setLoadingPublic(true);
    try {
      const res = await fetch(`${getApiUrl()}/api/rooms/public`, { signal: controller.signal });
      if (!res.ok) {
        if (!controller.signal.aborted) {
          setPublicRoomsError({ kind: "http", status: res.status });
        }
        return;
      }
      const data = await res.json();
      if (!controller.signal.aborted) {
        setPublicRooms(data.rooms || []);
        setPublicRoomsError(null);
      }
    } catch {
      if (!controller.signal.aborted) {
        setPublicRoomsError({ kind: "network" });
      }
    }
    finally {
      if (publicRoomsAbortRef.current === controller) {
        publicRoomsAbortRef.current = null;
        setLoadingPublic(false);
      }
    }
  };

  // Load on mount and auto-refresh every 6 seconds
  useEffect(() => {
    loadPublicRooms();
    const interval = setInterval(loadPublicRooms, 6000);
    return () => { clearInterval(interval); publicRoomsAbortRef.current?.abort(); publicRoomsAbortRef.current = null; };
  }, []);

  const handleCreate = async () => {
    if (!player) return;
    setError("");
    try {
      const room = await createMutation.mutateAsync({
        data: {
          hostId: player.id,
          hostName: player.name,
          avatarColor: player.avatarColor,
          picture: player.picture || null,
          maxRounds: 3,
          language: getCurrentLang(),
          loginMethod: player.loginMethod ?? null,
          isPublic,
          gameMode,
          maxPlayers,
        } as any,
      });
      setLocation(`/room/${room.roomCode}`);
    } catch {
      setError(t.multiplayer.waitingForHost);
    }
  };

  // Translates a join error (in particular the new 409 name-collision) into a
  // friendly message in the active language. Falls back to the generic
  // "waiting for host" copy for everything else.
  // Reads both the ApiError shape (status + data) and the generic axios-ish
  // shape so this stays robust if the transport layer changes.
  const describeJoinError = (e: unknown): string => {
    const err = e as {
      status?: number;
      data?: { error?: string; message?: string };
      response?: { status?: number; data?: { error?: string; message?: string } };
    };
    const status = err?.status ?? err?.response?.status;
    const code = err?.data?.error ?? err?.response?.data?.error ?? "";
    // A 409 can mean several things (room started/full, invalid challenge, etc.).
    // Only the explicit name_taken code should be shown as a name collision.
    if (code === "name_taken") {
      return t.multiplayer.nameTaken ?? "Ese nombre ya está en uso en esta sala. Cambia tu nombre o añade un número.";
    }
    // The API commonly puts its human-readable conflict text in `error`,
    // not `message`. Preserve those details without mislabeling them as
    // duplicate-name errors.
    const serverMessage = err?.data?.message
      ?? err?.response?.data?.message
      ?? (typeof code === "string" && code !== "name_taken" ? code : "");
    if (typeof serverMessage === "string" && serverMessage.trim()) {
      return serverMessage;
    }
    return t.multiplayer.waitingForHost;
  };

  const handleJoin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!player || !roomCode.trim()) return;
    setError("");
    try {
      const room = await joinMutation.mutateAsync({
        roomCode: roomCode.toUpperCase(),
        data: {
          playerId: player.id,
          playerName: player.name,
          avatarColor: player.avatarColor,
        } as import("@workspace/api-client-react").JoinRoomRequest & { loginMethod?: string | null },
      });
      setLocation(`/room/${room.roomCode}`);
    } catch (err) {
      setError(describeJoinError(err));
    }
  };

  const handleJoinPublic = async (code: string) => {
    if (!player) return;
    setError("");
    try {
      const room = await joinMutation.mutateAsync({
        roomCode: code,
        data: {
          playerId: player.id,
          playerName: player.name,
          avatarColor: player.avatarColor,
        } as import("@workspace/api-client-react").JoinRoomRequest & { loginMethod?: string | null },
      });
      setLocation(`/room/${room.roomCode}`);
    } catch (err) {
      setError(describeJoinError(err));
      loadPublicRooms();
    }
  };

  return (
    <Layout>
      <AnimatePresence>
        {showInvite && player && (
          <InviteFriends player={player} onClose={() => setShowInvite(false)} />
        )}
      </AnimatePresence>

      <div className="flex-1 flex flex-col max-w-md mx-auto w-full space-y-5 py-4">

        <div className="text-center">
          <div className="bg-primary/20 w-20 h-20 rounded-full flex items-center justify-center mx-auto mb-4 backdrop-blur-sm border border-white/10">
            <Users className="w-10 h-10 text-secondary" />
          </div>
          <h1 className="text-4xl font-display font-bold">{t.home.multiplayer}</h1>

          {player && player.loginMethod !== "guest" && (
            <button
              onClick={() => setShowInvite(true)}
              className="mt-3 inline-flex items-center gap-1.5 px-4 py-2 rounded-full text-sm font-bold transition-all hover:scale-105"
              style={{
                background: "rgba(249,168,37,0.12)",
                border: "1px solid rgba(249,168,37,0.3)",
                color: "#f9a825",
              }}
            >
              <UserPlus size={14} />
              Invitar amigos
            </button>
          )}
        </div>

        {error && (
          <div className="bg-red-500/20 text-white border border-red-500 p-4 rounded-xl w-full text-center font-bold">
            {error}
          </div>
        )}

        {resumeCode && (
          <motion.div
            initial={{ opacity: 0, y: -8 }}
            animate={{ opacity: 1, y: 0 }}
            className="rounded-xl border border-secondary/40 bg-secondary/10 p-4 flex items-center gap-3"
          >
            <div className="flex-1">
              <p className="text-sm text-white/80 font-bold">Tienes una partida activa</p>
              <p className="text-xs text-white/60 font-mono">Sala {resumeCode}</p>
            </div>
            <button
              onClick={handleResume}
              disabled={resuming}
              className="px-4 py-2 rounded-lg bg-secondary text-black font-bold text-sm disabled:opacity-60"
            >
              {resuming ? "..." : "Volver"}
            </button>
            <button
              onClick={dismissResume}
              className="px-2 py-2 text-white/50 hover:text-white text-sm"
              aria-label="Descartar"
            >
              ✕
            </button>
          </motion.div>
        )}

        {player && <OnlineFriends player={player} />}

        <Card className="w-full p-6 space-y-6">
          <div>
            <h3 className="font-display font-bold text-xl mb-4 flex items-center gap-2">
              <Plus className="text-secondary" /> {t.multiplayer.createRoom}
            </h3>

            {/* Public / Private toggle */}
            <div className="flex items-center gap-3 mb-4 p-3 rounded-xl bg-black/20 border border-white/10">
              <button
                onClick={() => setIsPublic(false)}
                className={`flex-1 flex items-center justify-center gap-2 py-2 rounded-lg font-bold text-sm transition-all ${!isPublic ? "bg-secondary text-black shadow-md" : "text-white/50 hover:text-white"}`}
              >
                <Lock size={14} />
                Privada
              </button>
              <button
                onClick={() => setIsPublic(true)}
                className={`flex-1 flex items-center justify-center gap-2 py-2 rounded-lg font-bold text-sm transition-all ${isPublic ? "bg-secondary text-black shadow-md" : "text-white/50 hover:text-white"}`}
              >
                <Globe size={14} />
                Pública
              </button>
            </div>

            {isPublic && (
              <p className="text-xs text-white/50 mb-4 text-center">
                Cualquier jugador podrá unirse a tu sala desde el listado de salas abiertas.
              </p>
            )}

            {/* Game mode selector */}
            <div className="mb-4">
              <p className="text-xs font-bold text-white/40 uppercase tracking-wider mb-2">Modo de juego</p>
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                {(["classic", "blitz", "challenge", "random"] as const).map(mode => {
                  const meta: Record<string, { emoji: string; label: string }> = {
                    classic: { emoji: "🎯", label: "Clásico" },
                    blitz: { emoji: "⚡", label: "Blitz" },
                    challenge: { emoji: "🏆", label: "Reto" },
                    random: { emoji: "🎲", label: "Misterio" },
                  };
                  const active = gameMode === mode;
                  const isRandom = mode === "random";
                  return (
                    <button
                      key={mode}
                      onClick={() => setGameMode(mode)}
                      className={`flex flex-col items-center gap-1 py-3 px-2 rounded-xl font-bold text-sm transition-all border ${
                        active
                          ? isRandom
                            ? "bg-fuchsia-600/25 border-fuchsia-400/60 text-fuchsia-200"
                            : "bg-secondary/20 border-secondary/50 text-secondary"
                          : "bg-black/20 border-white/10 text-white/50 hover:text-white hover:border-white/20"
                      }`}
                    >
                      <span className="text-xl">{meta[mode].emoji}</span>
                      <span className="text-xs">{meta[mode].label}</span>
                    </button>
                  );
                })}
              </div>
              {gameMode === "random" && (
                <p className="text-xs text-fuchsia-300/80 mt-2 text-center">
                  El cronómetro está oculto. La ronda termina entre 15 y 55 segundos. ⏱️🎲
                </p>
              )}
            </div>

            {/* Max players selector */}
            <div className="mb-4">
              <p className="text-xs font-bold text-white/40 uppercase tracking-wider mb-2">
                Jugadores máx: <span className="text-white">{maxPlayers}</span>
              </p>
              <div className="flex items-center gap-2">
                {[2, 3, 4, 5, 6, 7, 8].map(n => (
                  <button
                    key={n}
                    onClick={() => setMaxPlayers(n)}
                    className={`flex-1 py-2 rounded-lg font-black text-sm transition-all border ${
                      maxPlayers === n
                        ? "bg-secondary text-black border-secondary shadow-md"
                        : "bg-black/20 border-white/10 text-white/50 hover:text-white hover:border-white/20"
                    }`}
                  >
                    {n}
                  </button>
                ))}
              </div>
            </div>

            <Button
              size="lg"
              className="w-full"
              onClick={handleCreate}
              isLoading={createMutation.isPending}
            >
              {isPublic ? <Globe size={16} className="mr-2" /> : <Lock size={16} className="mr-2" />}
              {t.multiplayer.create}
            </Button>
          </div>

          <div className="relative">
            <div className="absolute inset-0 flex items-center">
              <span className="w-full border-t border-white/10" />
            </div>
            <div className="relative flex justify-center text-xs uppercase">
              <span className="bg-card px-2 text-white/50 font-bold">o</span>
            </div>
          </div>

          <form onSubmit={handleJoin} className="space-y-4">
            <h3 className="font-display font-bold text-xl flex items-center gap-2">
              <LogIn className="text-secondary" /> {t.multiplayer.joinRoom}
            </h3>
            <Input
              placeholder={t.multiplayer.enterCode}
              value={roomCode}
              onChange={e => setRoomCode(e.target.value.toUpperCase())}
              maxLength={6}
              className="text-center tracking-[0.2em] font-display font-bold text-2xl uppercase"
            />
            <Button
              variant="secondary"
              size="lg"
              className="w-full"
              type="submit"
              disabled={roomCode.length < 4}
              isLoading={joinMutation.isPending}
            >
              {t.multiplayer.join}
            </Button>
          </form>
        </Card>

        {/* Public rooms browser */}
        <div>
          <div className="flex items-center justify-between mb-3">
            <h3 className="font-display font-bold text-lg flex items-center gap-2">
              <Globe className="w-5 h-5 text-secondary" />
              Salas públicas abiertas
            </h3>
            <button
              onClick={loadPublicRooms}
              className="p-2 rounded-lg hover:bg-white/10 transition-colors text-white/60 hover:text-white"
              disabled={loadingPublic}
            >
              <RefreshCw size={16} className={loadingPublic ? "animate-spin" : ""} />
            </button>
          </div>

          {publicRoomsError && publicRooms.length > 0 && (
            <p className="text-amber-300 text-xs text-center" role="alert">{publicRoomsError.kind === "http" ? `${t.multiplayer.publicRoomsLoadError} (HTTP ${publicRoomsError.status})` : t.multiplayer.publicRoomsLoadErrorDetails} {t.multiplayer.publicRoomsStale}</p>
          )}
          {loadingPublic && publicRooms.length === 0 ? (
            <div className="space-y-2">
              {[1,2].map(i => <div key={i} className="h-16 bg-white/10 rounded-xl animate-pulse" />)}
            </div>
          ) : publicRoomsError && publicRooms.length === 0 ? (
            <div className="p-6 text-center text-white/70 bg-black/20 rounded-2xl border border-white/10 space-y-3">
              <p className="text-sm" role="alert">{publicRoomsError.kind === "http" ? `${t.multiplayer.publicRoomsLoadError} (HTTP ${publicRoomsError.status})` : t.multiplayer.publicRoomsLoadErrorDetails}</p>
              <button onClick={loadPublicRooms} className="px-4 py-2 rounded-lg bg-secondary text-black font-bold text-sm">{t.multiplayer.retryPublicRooms}</button>
            </div>
          ) : publicRooms.length === 0 ? (
            <div className="p-8 text-center text-white/40 font-bold bg-black/20 rounded-2xl border border-white/10">
              <Globe className="w-8 h-8 mx-auto mb-2 opacity-30" />
              <p className="text-sm">No hay salas públicas abiertas ahora.</p>
              <p className="text-xs mt-1 text-white/25">¡Crea una sala pública para que otros se unan!</p>
            </div>
          ) : (
            <div className="space-y-2">
              {publicRooms.map((room, i) => (
                <motion.div
                  key={room.roomCode}
                  initial={{ opacity: 0, y: 10 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ delay: i * 0.06 }}
                  className="flex items-center gap-3 p-4 bg-black/20 rounded-2xl border border-white/10 hover:border-secondary/30 transition-all"
                >
                  <div className="w-10 h-10 rounded-full bg-primary/40 flex items-center justify-center text-white font-black text-lg flex-shrink-0">
                    {room.hostName.charAt(0).toUpperCase()}
                  </div>
                  <div className="flex-1 min-w-0">
                    <p className="font-black truncate">{room.hostName}</p>
                    <div className="flex items-center gap-2 text-xs text-white/50">
                      <span className="font-mono font-bold text-secondary/80">{room.roomCode}</span>
                      <span>·</span>
                      <Users size={10} />
                      <span>{room.playerCount}</span>
                      <span>·</span>
                      <Flag size={10} />
                      <span>{LANG_FLAGS[room.language] ?? room.language}</span>
                      <span>·</span>
                      <span>{room.maxRounds} rondas</span>
                    </div>
                  </div>
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => handleJoinPublic(room.roomCode)}
                    isLoading={joinMutation.isPending}
                    className="flex-shrink-0"
                  >
                    Unirse
                  </Button>
                </motion.div>
              ))}
            </div>
          )}
        </div>
      </div>
    </Layout>
  );
}

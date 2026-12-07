import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";
import { getLang, getT } from "@/i18n/index";

/**
 * Returns the API base URL. Production is same-origin. An old VITE_API_URL
 * pointing at the retired Replit host must never make the canonical site
 * perform a cross-origin request that fails with CORS.
 */
export function getApiUrl(): string {
  const env = (import.meta as { env?: { VITE_API_URL?: string } }).env;
  const configured = env?.VITE_API_URL?.trim();
  if (configured) {
    try {
      const url = new URL(configured, window.location.origin);
      if (/\.replit\.(app|dev)$/i.test(url.hostname)) return window.location.origin;
      return url.origin;
    } catch {
      // Malformed environment value: safe fallback is same-origin.
    }
  }
  return window.location.origin;
}

export function getSessionToken(): string | null {
  if (typeof window === "undefined") return null;
  try {
    const rawProfile = window.localStorage?.getItem("stop_player_v2");
    const storedProfile = rawProfile ? JSON.parse(rawProfile) as { id?: string; loginMethod?: string | null } : null;
    // The active tab identity is deliberately separate from the shared profile:
    // another tab may complete OAuth while this tab is finishing a guest round.
    const tabPlayerId = window.sessionStorage?.getItem("stop_tab_player_id") || storedProfile?.id || null;
    const isGuest = tabPlayerId?.startsWith("guest_") || (tabPlayerId === storedProfile?.id && storedProfile?.loginMethod === "guest");
    const localToken = window.localStorage?.getItem("stop_session_token") || null;
    const tabToken = window.sessionStorage?.getItem("stop_session_token") || null;
    if (isGuest) {
      return tabToken?.split(".")[0] === tabPlayerId ? tabToken : null;
    }
    if (tabPlayerId) {
      if (tabToken?.split(".")[0] === tabPlayerId) return tabToken;
      if (localToken?.split(".")[0] === tabPlayerId) return localToken;
      return null;
    }
    return localToken || tabToken;
  } catch {
    return null;
  }
}

export function authHeaders(): Record<string, string> {
  const tok = getSessionToken();
  return tok ? { "x-stop-token": tok } : {};
}

export const PUBLIC_SITE_URL = "https://www.stopjuegodepalabras.com";

export function publicLink(path = ""): string {
  const clean = path.replace(/^\/+/, "");
  return clean ? `${PUBLIC_SITE_URL}/${clean}` : `${PUBLIC_SITE_URL}/`;
}

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

export const CATEGORIES_ES = ["Nombre", "Lugar", "Animal", "Objeto", "Color", "Fruta", "Marca"];
export const ALPHABET_ES = "ABCDEFGHIJKLMNÑOPRSTUVWYZ".split("");

export function getCategories(): string[] {
  return [...getT().categories];
}

export function getAlphabet(): string[] {
  return [...getT().alphabet];
}

export function getCurrentLang(): string {
  return getLang();
}

export const VOWELS = new Set(["A", "E", "I", "O", "U"]);

export function isVowel(letter: string): boolean {
  return VOWELS.has(letter.toUpperCase());
}

export const AVATAR_COLORS = [
  "#b5301a", "#1a237e", "#f9a825", "#2e7d32", "#8e24aa",
  "#0097a7", "#e64a19", "#37474f", "#ad1457", "#00838f",
];

export function shareText(text: string, url: string) {
  const encodedText = encodeURIComponent(text);
  const encodedUrl = encodeURIComponent(url);
  return {
    whatsapp: `https://wa.me/?text=${encodedText}%20${encodedUrl}`,
    facebook: `https://www.facebook.com/sharer/sharer.php?u=${encodedUrl}&quote=${encodedText}`,
    instagram: `https://www.instagram.com/`,
    twitter: `https://twitter.com/intent/tweet?text=${encodedText}&url=${encodedUrl}`,
    native: () => {
      if (navigator.share) navigator.share({ title: "STOP - El Juego", text, url });
      else navigator.clipboard.writeText(`${text} ${url}`);
    },
  };
}

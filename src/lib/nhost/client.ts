"use client";

/**
 * Browser Nhost client.
 *
 * Sessions are persisted in a cookie rather than localStorage so the Next.js
 * proxy and server components can read the same session and refresh it. The
 * cookie is intentionally NOT httpOnly — the browser SDK has to read the access
 * token to attach it to requests and to the GraphQL WebSocket.
 */
import { createClient, type NhostClient } from "@nhost/nhost-js";
import { DEFAULT_SESSION_KEY, type StoredSession } from "@nhost/nhost-js/session";
import { publicEnv } from "@/lib/env";

const KEY = DEFAULT_SESSION_KEY;

function readCookie(name: string): string | null {
  if (typeof document === "undefined") return null;
  const match = document.cookie.match(new RegExp(`(?:^|; )${name}=([^;]*)`));
  return match ? decodeURIComponent(match[1]) : null;
}

const cookieStorage = {
  get(): StoredSession | null {
    const raw = readCookie(KEY);
    if (!raw) return null;
    try {
      return JSON.parse(raw) as StoredSession;
    } catch {
      return null;
    }
  },
  set(value: StoredSession) {
    const secure = window.location.protocol === "https:" ? "; Secure" : "";
    document.cookie =
      `${KEY}=${encodeURIComponent(JSON.stringify(value))}; path=/; max-age=${60 * 60 * 24 * 30}` +
      `; SameSite=Lax${secure}`;
  },
  remove() {
    document.cookie = `${KEY}=; path=/; max-age=0; SameSite=Lax`;
  },
};

let client: NhostClient | null = null;

export function getNhost(): NhostClient {
  if (!client) {
    client = createClient({
      subdomain: publicEnv.subdomain,
      region: publicEnv.region,
      storage: cookieStorage,
    });
  }
  return client;
}

/** GraphQL endpoint, derived from the same config the SDK uses. */
export function graphqlUrl(): string {
  return getNhost().graphql.url;
}

/**
 * Server-side Nhost client and proxy session handling.
 *
 * Mirrors the cookie storage used by the browser client so a session created in
 * either place is visible to the other.
 */
import { createServerClient, type NhostClient } from "@nhost/nhost-js";
import { DEFAULT_SESSION_KEY, type StoredSession } from "@nhost/nhost-js/session";
import { cookies } from "next/headers";
import type { NextRequest, NextResponse } from "next/server";
import { publicEnv } from "@/lib/env";

const KEY = DEFAULT_SESSION_KEY;

/** Nhost client for server components and server actions. */
export async function createNhostServerClient(): Promise<NhostClient> {
  const cookieStore = await cookies();

  return createServerClient({
    subdomain: publicEnv.subdomain,
    region: publicEnv.region,
    storage: {
      get: (): StoredSession | null => {
        const raw = cookieStore.get(KEY)?.value;
        if (!raw) return null;
        try {
          return JSON.parse(raw) as StoredSession;
        } catch {
          return null;
        }
      },
      set: (value: StoredSession) => {
        cookieStore.set(KEY, JSON.stringify(value), {
          path: "/",
          httpOnly: false,
          sameSite: "lax",
          secure: process.env.NODE_ENV === "production",
          maxAge: 60 * 60 * 24 * 30,
        });
      },
      remove: () => cookieStore.delete(KEY),
    },
  });
}

/**
 * Refreshes the session from the proxy so both server and client always see a
 * valid access token. Access tokens are short-lived (15 minutes by default);
 * refreshing here avoids every page having to handle an expired token.
 */
export async function handleNhostProxy(
  request: NextRequest,
  response: NextResponse<unknown>,
): Promise<StoredSession | null> {
  const nhost = createServerClient({
    subdomain: publicEnv.subdomain,
    region: publicEnv.region,
    storage: {
      get: (): StoredSession | null => {
        const raw = request.cookies.get(KEY)?.value;
        if (!raw) return null;
        try {
          return JSON.parse(raw) as StoredSession;
        } catch {
          return null;
        }
      },
      set: (value: StoredSession) => {
        response.cookies.set({
          name: KEY,
          value: JSON.stringify(value),
          path: "/",
          httpOnly: false, // the browser SDK must read this
          secure: process.env.NODE_ENV === "production",
          sameSite: "lax",
          maxAge: 60 * 60 * 24 * 30,
        });
      },
      remove: () => response.cookies.delete(KEY),
    },
  });

  // Refresh only when the token expires within the next 60 seconds.
  return nhost.refreshSession(60);
}

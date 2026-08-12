"use client";

/**
 * GraphQL subscriptions over WebSocket.
 *
 * The deprecated @nhost/react-apollo package is not used; graphql-ws talks to
 * Hasura directly, which is all a subscription needs and avoids pulling Apollo
 * in for one feature.
 *
 * The access token is sent in `connectionParams` on the WebSocket handshake, so
 * Hasura resolves the same row permissions it would for a query. Subscribing to
 * another org's run therefore yields an empty stream rather than data.
 */
import { useEffect, useState } from "react";
import { createClient, type Client } from "graphql-ws";
import { getNhost } from "@/lib/nhost/client";

function wsUrl(): string {
  const url = getNhost().graphql.url;
  return url.replace(/^http/, "ws");
}

let sharedClient: Client | null = null;
let sharedKey: string | null = null;

/**
 * One socket per (user, role).
 *
 * Hasura binds auth at connection time and `connectionParams` is only evaluated
 * when the socket actually connects — never per subscribe. So a cached socket
 * keeps the identity of whoever opened it.
 *
 * Keying on role alone was a cross-org leak: sign in as an owner of Org A, then
 * sign in as an owner of Org B in the same browser profile (the session cookie
 * is shared across tabs), and the cached socket is still authenticated as the
 * Org A user because both sessions resolve to the role string "owner". Org B's
 * UI would then stream Org A's live run data — the server is behaving correctly
 * and authorising the token it was given; the client simply handed it the wrong
 * one. Including the user id forces a fresh connection whenever the signed-in
 * user changes.
 */
function getClient(role: string, userId: string): Client {
  const key = `${userId}:${role}`;
  if (sharedClient && sharedKey === key) return sharedClient;

  if (sharedClient) {
    void sharedClient.dispose();
    sharedClient = null;
  }

  sharedKey = key;
  sharedClient = createClient({
    url: wsUrl(),
    lazy: true,
    retryAttempts: 10,
    connectionParams: () => {
      // Read the token at connect time, not at client construction: it is
      // refreshed periodically and a captured value would go stale.
      const token = getNhost().getUserSession()?.accessToken;
      return {
        headers: {
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          "x-hasura-role": role,
        },
      };
    },
  });

  return sharedClient;
}

export interface SubscriptionState<T> {
  data: T | null;
  error: string | null;
  connected: boolean;
}

/**
 * Subscribes while `enabled`, resubscribing when the query, variables or role
 * change.
 */
export function useSubscription<T>(
  query: string,
  variables: Record<string, unknown>,
  role: string | null,
  enabled = true,
): SubscriptionState<T> {
  const [state, setState] = useState<SubscriptionState<T>>({
    data: null,
    error: null,
    connected: false,
  });

  // Compared by value so a fresh object literal each render does not resubscribe.
  const variablesKey = JSON.stringify(variables);

  // Resubscribe when the signed-in user changes, not just the role — see
  // getClient. Read during render so a user switch re-runs the effect.
  const userId = getNhost().getUserSession()?.user?.id ?? null;

  useEffect(() => {
    if (!enabled || !role || !userId) return;

    let disposed = false;
    const client = getClient(role, userId);

    const unsubscribe = client.subscribe<T>(
      { query, variables: JSON.parse(variablesKey) as Record<string, unknown> },
      {
        next: (message) => {
          if (disposed) return;
          if (message.errors?.length) {
            setState((s) => ({
              ...s,
              error: message.errors!.map((e) => e.message).join("; "),
            }));
            return;
          }
          setState({ data: (message.data as T) ?? null, error: null, connected: true });
        },
        error: (err) => {
          if (disposed) return;
          const message =
            err instanceof Error
              ? err.message
              : Array.isArray(err)
                ? err.map((e) => (e as { message?: string }).message ?? String(e)).join("; ")
                : "Subscription error";
          setState((s) => ({ ...s, error: message, connected: false }));
        },
        complete: () => {
          if (!disposed) setState((s) => ({ ...s, connected: false }));
        },
      },
    );

    return () => {
      disposed = true;
      unsubscribe();
    };
  }, [query, variablesKey, role, userId, enabled]);

  return state;
}

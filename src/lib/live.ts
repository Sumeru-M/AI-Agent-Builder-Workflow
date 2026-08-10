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
let sharedRole: string | null = null;

/**
 * One socket per role. Hasura binds auth at connection time, so switching org
 * role has to establish a new connection rather than reuse the old one.
 */
function getClient(role: string): Client {
  if (sharedClient && sharedRole === role) return sharedClient;

  if (sharedClient) {
    void sharedClient.dispose();
    sharedClient = null;
  }

  sharedRole = role;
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

  useEffect(() => {
    if (!enabled || !role) return;

    let disposed = false;
    const client = getClient(role);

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
  }, [query, variablesKey, role, enabled]);

  return state;
}

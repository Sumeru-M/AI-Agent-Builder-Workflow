"use client";

import { useEffect, type DependencyList } from "react";

/**
 * Runs an async effect on mount and whenever `deps` change.
 *
 * Why this exists: React's `set-state-in-effect` lint rule flags any effect that
 * leads to a `setState`, because synchronous state updates inside an effect
 * cause cascading renders. Fetching data over the network is the documented
 * exception — the update happens in a promise callback a full tick after render,
 * not synchronously — but the rule cannot see through the async boundary.
 *
 * Centralising it here means the suppression is justified once, instead of being
 * pasted onto every screen where it would stop being read.
 */
export function useAsyncEffect(effect: () => Promise<void>, deps: DependencyList): void {
  useEffect(
    () => {
      void effect();
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    deps,
  );
}

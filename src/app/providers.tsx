"use client";

/**
 * App-wide session and organization context.
 *
 * The active org determines which Hasura role every request is made with. The
 * role is read from the user's own membership row — it is never chosen by the
 * UI. Even if it were tampered with, Hasura resolves it against org_members, so
 * asserting `owner` in an org where you are a `viewer` returns nothing.
 */
import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { getNhost } from "@/lib/nhost/client";
import { useAsyncEffect } from "@/lib/useAsyncEffect";
import { MY_ORGS } from "@/lib/graphql/operations";

export type OrgRole = "owner" | "editor" | "viewer";

export interface Membership {
  id: string;
  role: OrgRole;
  organization: { id: string; name: string; slug: string };
}

interface AppContextValue {
  userId: string | null;
  email: string | null;
  memberships: Membership[];
  activeOrgId: string | null;
  activeOrg: Membership | null;
  role: OrgRole | null;
  loading: boolean;
  error: string | null;
  setActiveOrgId: (id: string) => void;
  /** Runs a GraphQL operation as the caller's role in the active org. */
  gql: <T>(query: string, variables?: Record<string, unknown>, roleOverride?: string) => Promise<T>;
  reloadOrgs: () => Promise<void>;
  signOut: () => Promise<void>;
}

const AppContext = createContext<AppContextValue | null>(null);

const ACTIVE_ORG_KEY = "workflow-builder.activeOrgId";

export function AppProvider({ children }: { children: ReactNode }) {
  const [memberships, setMemberships] = useState<Membership[]>([]);
  const [activeOrgId, setActiveOrgIdState] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [session, setSession] = useState(() => getNhost().getUserSession());

  const activeOrg = useMemo(
    () => memberships.find((m) => m.organization.id === activeOrgId) ?? null,
    [memberships, activeOrgId],
  );
  const role = activeOrg?.role ?? null;

  /**
   * `roleOverride` exists for the bootstrap query only: listing your own
   * memberships happens under the default `user` role, before an org (and
   * therefore a role) has been chosen.
   */
  const gql = useCallback(
    async <T,>(
      query: string,
      variables: Record<string, unknown> = {},
      roleOverride?: string,
    ): Promise<T> => {
      const nhost = getNhost();
      const useRole = roleOverride ?? role;
      const response = await nhost.graphql.request<T>(
        { query, variables },
        useRole ? { headers: { "x-hasura-role": useRole } } : undefined,
      );
      const body = response.body;
      if (body?.errors?.length) {
        throw new Error(body.errors.map((e) => e.message).join("; "));
      }
      return body?.data as T;
    },
    [role],
  );

  const reloadOrgs = useCallback(async () => {
    const current = getNhost().getUserSession();
    setSession(current);
    if (!current) {
      setMemberships([]);
      setLoading(false);
      return;
    }

    try {
      setError(null);
      const data = await gql<{ org_members: Membership[] }>(MY_ORGS, {}, "user");
      const list = data?.org_members ?? [];
      setMemberships(list);

      setActiveOrgIdState((previous) => {
        if (previous && list.some((m) => m.organization.id === previous)) return previous;
        const stored =
          typeof window !== "undefined" ? window.localStorage.getItem(ACTIVE_ORG_KEY) : null;
        if (stored && list.some((m) => m.organization.id === stored)) return stored;
        return list[0]?.organization.id ?? null;
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [gql]);

  // Intentionally runs once: reloadOrgs depends on `role`, and re-running on
  // every role change would refetch memberships on each org switch.
  useAsyncEffect(reloadOrgs, []);

  const setActiveOrgId = useCallback((id: string) => {
    setActiveOrgIdState(id);
    if (typeof window !== "undefined") window.localStorage.setItem(ACTIVE_ORG_KEY, id);
  }, []);

  const signOut = useCallback(async () => {
    try {
      await getNhost().auth.signOut({
        refreshToken: getNhost().getUserSession()?.refreshToken ?? "",
      });
    } catch {
      // Signing out locally matters more than the server round-trip succeeding.
    }
    if (typeof window !== "undefined") {
      window.localStorage.removeItem(ACTIVE_ORG_KEY);
      // A full document load, not router.push: signing out must discard every
      // cached org, role and subscription held in React state. A client-side
      // navigation would keep them alive for the next user on this machine.
      // eslint-disable-next-line @next/next/no-location-assign-relative-destination
      window.location.href = "/signin";
    }
  }, []);

  const value: AppContextValue = {
    userId: session?.user?.id ?? null,
    email: session?.user?.email ?? null,
    memberships,
    activeOrgId,
    activeOrg,
    role,
    loading,
    error,
    setActiveOrgId,
    gql,
    reloadOrgs,
    signOut,
  };

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
}

export function useApp(): AppContextValue {
  const context = useContext(AppContext);
  if (!context) throw new Error("useApp must be used inside <AppProvider>");
  return context;
}

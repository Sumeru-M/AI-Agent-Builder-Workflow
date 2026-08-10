"use client";

import Link from "next/link";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { useApp } from "@/app/providers";
import { useAsyncEffect } from "@/lib/useAsyncEffect";
import { ORG_USAGE } from "@/lib/graphql/operations";

interface Usage {
  quota_limit: number;
  quota_used: number;
  quota_remaining: number;
  runs_this_month: number;
  runs_succeeded_this_month: number;
  runs_failed_this_month: number;
  runs_paused: number;
  avg_run_seconds_this_month: string | number;
}

/** Quota indicator, fed by the org_usage_summary aggregation view. */
function QuotaBadge() {
  const { gql, activeOrgId, role } = useApp();
  const [usage, setUsage] = useState<Usage | null>(null);

  const load = useCallback(async () => {
    if (!activeOrgId || !role) return;
    try {
      const data = await gql<{ org_usage_summary: Usage[] }>(ORG_USAGE, { orgId: activeOrgId });
      setUsage(data.org_usage_summary[0] ?? null);
    } catch {
      setUsage(null);
    }
  }, [gql, activeOrgId, role]);

  useAsyncEffect(load, [load]);

  // Cheap poll so the indicator follows runs started elsewhere — a webhook,
  // the cron dispatcher, or a database event — which no local action would
  // otherwise tell us about.
  useEffect(() => {
    const timer = setInterval(() => void load(), 10_000);
    return () => clearInterval(timer);
  }, [load]);

  if (!usage) return null;

  const pct = usage.quota_limit > 0 ? Math.min(100, (usage.quota_used / usage.quota_limit) * 100) : 0;
  const danger = usage.quota_remaining <= 0;
  const warn = !danger && pct >= 80;

  return (
    <div className="flex items-center gap-3" title={`${usage.runs_this_month} runs this month · avg ${Number(usage.avg_run_seconds_this_month).toFixed(1)}s`}>
      <div className="text-right">
        <div className="text-xs font-medium">
          {usage.quota_used} / {usage.quota_limit} runs
        </div>
        <div className="text-[11px] text-slate-500">
          {danger ? "quota exhausted" : `${usage.quota_remaining} left this month`}
        </div>
      </div>
      <div className="h-2 w-24 overflow-hidden rounded-full bg-slate-200 dark:bg-slate-800">
        <div
          className={`h-full rounded-full transition-all ${
            danger ? "bg-red-500" : warn ? "bg-amber-500" : "bg-emerald-500"
          }`}
          style={{ width: `${Math.max(pct, 2)}%` }}
        />
      </div>
    </div>
  );
}

const ROLE_STYLES: Record<string, string> = {
  owner: "bg-violet-100 text-violet-800 dark:bg-violet-950 dark:text-violet-300",
  editor: "bg-sky-100 text-sky-800 dark:bg-sky-950 dark:text-sky-300",
  viewer: "bg-slate-200 text-slate-700 dark:bg-slate-800 dark:text-slate-300",
};

export function RoleBadge({ role }: { role: string }) {
  return (
    <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${ROLE_STYLES[role] ?? ROLE_STYLES.viewer}`}>
      {role}
    </span>
  );
}

export function Shell({ children }: { children: ReactNode }) {
  const { memberships, activeOrg, activeOrgId, role, setActiveOrgId, signOut, email, loading, error } =
    useApp();

  if (loading) {
    return <div className="p-10 text-sm text-slate-500">Loading…</div>;
  }

  return (
    <div className="min-h-screen">
      <header className="border-b border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center gap-4 px-6 py-3">
          <Link href="/workflows" className="font-semibold">
            Workflow Builder
          </Link>

          {memberships.length > 0 && (
            <div className="flex items-center gap-2">
              <select
                value={activeOrgId ?? ""}
                onChange={(e) => setActiveOrgId(e.target.value)}
                className="rounded-lg border border-slate-300 bg-white px-2 py-1 text-sm dark:border-slate-700 dark:bg-slate-900"
              >
                {memberships.map((m) => (
                  <option key={m.organization.id} value={m.organization.id}>
                    {m.organization.name}
                  </option>
                ))}
              </select>
              {role && <RoleBadge role={role} />}
            </div>
          )}

          <div className="ml-auto flex items-center gap-4">
            <QuotaBadge />
            <div className="text-right">
              <div className="text-xs text-slate-500">{email}</div>
              <button onClick={signOut} className="text-xs underline">
                Sign out
              </button>
            </div>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-6xl px-6 py-8">
        {error && (
          <p className="mb-6 rounded-lg bg-red-50 px-4 py-3 text-sm text-red-700 dark:bg-red-950 dark:text-red-300">
            {error}
          </p>
        )}

        {memberships.length === 0 ? (
          <div className="rounded-xl border border-dashed border-slate-300 p-10 text-center dark:border-slate-700">
            <h2 className="text-lg font-medium">You are not a member of any organization</h2>
            <p className="mt-2 text-sm text-slate-600 dark:text-slate-400">
              Ask an owner to add you, or sign in with one of the seeded demo accounts listed in
              the README.
            </p>
          </div>
        ) : (
          <>
            {activeOrg && (
              <div className="mb-6 flex items-baseline gap-3">
                <h1 className="text-2xl font-semibold">{activeOrg.organization.name}</h1>
                <span className="text-sm text-slate-500">
                  you are {role === "owner" ? "an" : "a"} {role}
                </span>
              </div>
            )}
            {children}
          </>
        )}
      </main>
    </div>
  );
}

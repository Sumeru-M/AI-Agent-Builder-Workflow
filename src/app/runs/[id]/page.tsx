"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import { useCallback, useState } from "react";
import { Shell } from "@/components/Shell";
import { StatusBadge } from "@/app/workflows/page";
import { useApp } from "@/app/providers";
import { useSubscription } from "@/lib/live";
import { useAsyncEffect } from "@/lib/useAsyncEffect";
import { APPROVE_STEP, RUN_DETAIL, RUN_LIVE, STEP_RUNS_LIVE } from "@/lib/graphql/operations";

interface StepRun {
  id: string;
  position: number;
  type: string;
  name: string;
  status: string;
  output: unknown;
  error: string | null;
  attempt_count: number;
  approved_by: string | null;
  approved_at: string | null;
  started_at: string | null;
  finished_at: string | null;
}

const DOT: Record<string, string> = {
  succeeded: "bg-emerald-500",
  failed: "bg-red-500",
  running: "bg-sky-500 animate-pulse",
  awaiting_approval: "bg-amber-500 animate-pulse",
  skipped: "bg-slate-400",
  rejected: "bg-red-400",
  pending: "bg-slate-300",
};

function RunInner() {
  const params = useParams<{ id: string }>();
  const { gql, role } = useApp();
  const runId = params.id;

  const [meta, setMeta] = useState<{ name: string; trigger_type: string } | null>(null);
  const [accessError, setAccessError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [comment, setComment] = useState("");

  // Live per-step progress. Cross-org protection lives in the step_runs select
  // permission, so another org's run id simply produces an empty stream.
  const stepsSub = useSubscription<{ step_runs: StepRun[] }>(
    STEP_RUNS_LIVE,
    { runId },
    role,
    Boolean(role),
  );
  const runSub = useSubscription<{
    workflow_runs_by_pk: { id: string; status: string; error: string | null } | null;
  }>(RUN_LIVE, { runId }, role, Boolean(role));

  const loadMeta = useCallback(async () => {
    if (!role) return;
    try {
      const data = await gql<{
        workflow_runs_by_pk: { workflow: { name: string }; trigger_type: string } | null;
      }>(RUN_DETAIL, { id: runId });
      if (!data.workflow_runs_by_pk) {
        setAccessError("Run not found, or you do not have access to it.");
        return;
      }
      setMeta({
        name: data.workflow_runs_by_pk.workflow.name,
        trigger_type: data.workflow_runs_by_pk.trigger_type,
      });
    } catch (err) {
      setAccessError(err instanceof Error ? err.message : String(err));
    }
  }, [gql, runId, role]);

  useAsyncEffect(loadMeta, [loadMeta]);

  const steps = stepsSub.data?.step_runs ?? [];
  const run = runSub.data?.workflow_runs_by_pk ?? null;
  const gate = steps.find((s) => s.status === "awaiting_approval");
  const canApprove = role === "owner" || role === "editor";

  async function decide(decision: "approve" | "reject") {
    if (!gate) return;
    setBusy(decision);
    setActionError(null);
    try {
      await gql(APPROVE_STEP, {
        stepRunId: gate.id,
        decision,
        comment: comment || null,
      });
      setComment("");
      // No refetch needed — the subscription pushes the new state.
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }

  if (accessError) {
    return (
      <div className="flex flex-col gap-4">
        <p className="rounded-lg bg-red-50 px-4 py-3 text-sm text-red-700 dark:bg-red-950 dark:text-red-300">
          {accessError}
        </p>
        <Link href="/workflows" className="text-sm underline">
          Back to workflows
        </Link>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <Link href="/workflows" className="text-sm underline">
            ← Workflows
          </Link>
          <h2 className="mt-1 text-lg font-medium">{meta?.name ?? "Run"}</h2>
          <p className="text-xs text-slate-500">
            started via {meta?.trigger_type ?? "…"} · run {runId.slice(0, 8)}
          </p>
        </div>

        <div className="flex items-center gap-3">
          <span
            className={`flex items-center gap-1.5 text-xs ${
              stepsSub.connected ? "text-emerald-600" : "text-slate-400"
            }`}
            title={stepsSub.connected ? "Subscribed" : "Connecting"}
          >
            <span
              className={`h-2 w-2 rounded-full ${
                stepsSub.connected ? "bg-emerald-500" : "bg-slate-400"
              }`}
            />
            {stepsSub.connected ? "live" : "connecting…"}
          </span>
          {run && <StatusBadge status={run.status} />}
        </div>
      </div>

      {run?.error && (
        <p className="rounded-lg bg-red-50 px-4 py-3 text-sm text-red-700 dark:bg-red-950 dark:text-red-300">
          {run.error}
        </p>
      )}
      {stepsSub.error && (
        <p className="rounded-lg bg-amber-50 px-4 py-3 text-sm text-amber-800 dark:bg-amber-950 dark:text-amber-300">
          Subscription error: {stepsSub.error}
        </p>
      )}

      {/* ------------------------------------------------- approval prompt -- */}
      {gate && (
        <div className="rounded-xl border-2 border-amber-400 bg-amber-50 p-5 dark:bg-amber-950/40">
          <h3 className="font-medium text-amber-900 dark:text-amber-200">
            Paused — awaiting approval
          </h3>
          <p className="mt-1 text-sm text-amber-800 dark:text-amber-300">
            Step {gate.position + 1} ({gate.name}) needs a decision before the run continues.
          </p>

          {canApprove ? (
            <div className="mt-4 flex flex-wrap items-center gap-2">
              <input
                value={comment}
                onChange={(e) => setComment(e.target.value)}
                placeholder="Optional comment"
                className="flex-1 rounded-lg border border-amber-300 bg-white px-3 py-2 text-sm dark:border-amber-800 dark:bg-slate-900"
              />
              <button
                onClick={() => decide("approve")}
                disabled={busy !== null}
                className="rounded-lg bg-emerald-600 px-4 py-2 text-sm font-medium text-white hover:bg-emerald-500 disabled:opacity-50"
              >
                {busy === "approve" ? "Approving…" : "Approve"}
              </button>
              <button
                onClick={() => decide("reject")}
                disabled={busy !== null}
                className="rounded-lg border border-red-400 px-4 py-2 text-sm font-medium text-red-700 hover:bg-red-50 disabled:opacity-50 dark:text-red-300"
              >
                {busy === "reject" ? "Rejecting…" : "Reject"}
              </button>
            </div>
          ) : (
            <p className="mt-3 text-sm text-amber-800 dark:text-amber-300">
              You are a viewer in this organization and cannot approve this step.
            </p>
          )}

          {actionError && (
            <p className="mt-3 rounded-lg bg-red-100 px-3 py-2 text-sm text-red-800 dark:bg-red-950 dark:text-red-300">
              {actionError}
            </p>
          )}
        </div>
      )}

      {/* -------------------------------------------------------- timeline -- */}
      <ol className="flex flex-col gap-3">
        {steps.map((step) => (
          <li
            key={step.id}
            className="rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900"
          >
            <div className="flex flex-wrap items-center gap-2">
              <span className={`h-2.5 w-2.5 rounded-full ${DOT[step.status] ?? DOT.pending}`} />
              <span className="text-sm font-medium">
                {step.position + 1}. {step.name}
              </span>
              <span className="rounded-md bg-slate-100 px-2 py-0.5 text-xs dark:bg-slate-800">
                {step.type}
              </span>
              <span className="text-xs text-slate-500">{step.status}</span>
              {step.attempt_count > 1 && (
                <span className="rounded-md bg-amber-100 px-2 py-0.5 text-xs text-amber-800 dark:bg-amber-950 dark:text-amber-300">
                  {step.attempt_count} attempts
                </span>
              )}
              {step.approved_at && (
                <span className="text-xs text-emerald-600">
                  approved {new Date(step.approved_at).toLocaleTimeString()}
                </span>
              )}
              {step.started_at && step.finished_at && (
                <span className="ml-auto text-xs text-slate-400">
                  {(
                    (new Date(step.finished_at).getTime() -
                      new Date(step.started_at).getTime()) /
                    1000
                  ).toFixed(1)}
                  s
                </span>
              )}
            </div>

            {step.error && (
              <p className="mt-2 rounded-lg bg-red-50 px-3 py-2 text-xs text-red-700 dark:bg-red-950 dark:text-red-300">
                {step.error}
              </p>
            )}

            {step.output !== null && step.output !== undefined && (
              <pre className="mt-2 max-h-56 overflow-auto rounded-lg bg-slate-50 p-3 text-[11px] leading-relaxed dark:bg-slate-950">
                {JSON.stringify(step.output, null, 2)}
              </pre>
            )}
          </li>
        ))}
      </ol>

      {steps.length === 0 && (
        <p className="rounded-xl border border-dashed border-slate-300 p-8 text-center text-sm text-slate-500 dark:border-slate-700">
          {stepsSub.connected ? "Waiting for the first step…" : "Connecting to the live stream…"}
        </p>
      )}
    </div>
  );
}

export default function RunPage() {
  return (
    <Shell>
      <RunInner />
    </Shell>
  );
}

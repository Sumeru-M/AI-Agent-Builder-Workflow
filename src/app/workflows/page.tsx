"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useState } from "react";
import { Shell } from "@/components/Shell";
import { useApp } from "../providers";
import { useAsyncEffect } from "@/lib/useAsyncEffect";
import { ORG_WORKFLOWS, TRIGGER_WORKFLOW_RUN } from "@/lib/graphql/operations";

interface WorkflowRow {
  id: string;
  name: string;
  description: string | null;
  is_active: boolean;
  steps: { id: string; position: number; type: string; name: string }[];
  triggers: { id: string; type: string; is_active: boolean }[];
  runs: { id: string; status: string; trigger_type: string; started_at: string }[];
}

const STATUS_STYLES: Record<string, string> = {
  succeeded: "bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300",
  failed: "bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-300",
  paused: "bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300",
  running: "bg-sky-100 text-sky-800 dark:bg-sky-950 dark:text-sky-300",
  pending: "bg-slate-200 text-slate-700 dark:bg-slate-800 dark:text-slate-300",
  cancelled: "bg-slate-200 text-slate-700 dark:bg-slate-800 dark:text-slate-300",
};

export function StatusBadge({ status }: { status: string }) {
  return (
    <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${STATUS_STYLES[status] ?? STATUS_STYLES.pending}`}>
      {status === "paused" ? "paused · awaiting approval" : status}
    </span>
  );
}

function WorkflowsInner() {
  const router = useRouter();
  const { gql, activeOrgId, role } = useApp();
  const [workflows, setWorkflows] = useState<WorkflowRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [runningId, setRunningId] = useState<string | null>(null);

  const canEdit = role === "owner" || role === "editor";

  const load = useCallback(async () => {
    if (!activeOrgId || !role) return;
    setLoading(true);
    try {
      setError(null);
      const data = await gql<{ workflows: WorkflowRow[] }>(ORG_WORKFLOWS, { orgId: activeOrgId });
      setWorkflows(data.workflows ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [gql, activeOrgId, role]);

  useAsyncEffect(load, [load]);

  async function run(workflowId: string) {
    setRunningId(workflowId);
    setError(null);
    try {
      const data = await gql<{ triggerWorkflowRun: { workflow_run_id: string } }>(
        TRIGGER_WORKFLOW_RUN,
        { workflowId, input: {} },
      );
      // Navigate immediately so the subscription picks up the run as it executes.
      router.push(`/runs/${data.triggerWorkflowRun.workflow_run_id}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setRunningId(null);
    }
  }

  if (loading) return <p className="text-sm text-slate-500">Loading workflows…</p>;

  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center justify-between">
        <h2 className="text-lg font-medium">Workflows</h2>
        {canEdit && (
          <Link
            href="/workflows/new"
            className="rounded-lg bg-slate-900 px-4 py-2 text-sm font-medium text-white dark:bg-slate-100 dark:text-slate-900"
          >
            New workflow
          </Link>
        )}
      </div>

      {error && (
        <p className="rounded-lg bg-red-50 px-4 py-3 text-sm text-red-700 dark:bg-red-950 dark:text-red-300">
          {error}
        </p>
      )}

      {workflows.length === 0 && (
        <p className="rounded-xl border border-dashed border-slate-300 p-8 text-center text-sm text-slate-500 dark:border-slate-700">
          No workflows in this organization yet.
        </p>
      )}

      {workflows.map((workflow) => {
        const latest = workflow.runs[0];
        return (
          <div
            key={workflow.id}
            className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900"
          >
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <div className="flex items-center gap-2">
                  <h3 className="font-medium">{workflow.name}</h3>
                  {!workflow.is_active && (
                    <span className="rounded-full bg-slate-200 px-2 py-0.5 text-xs dark:bg-slate-800">
                      inactive
                    </span>
                  )}
                </div>
                {workflow.description && (
                  <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
                    {workflow.description}
                  </p>
                )}
              </div>

              <div className="flex items-center gap-2">
                {latest && (
                  <Link href={`/runs/${latest.id}`} className="flex items-center gap-2">
                    <StatusBadge status={latest.status} />
                  </Link>
                )}
                <Link
                  href={`/workflows/${workflow.id}`}
                  className="rounded-lg border border-slate-300 px-3 py-1.5 text-sm dark:border-slate-700"
                >
                  {canEdit ? "Edit" : "View"}
                </Link>
                {/* Hidden for viewers. The Action's permissions and the handler's
                    membership check are what actually enforce this. */}
                {canEdit && (
                  <button
                    onClick={() => run(workflow.id)}
                    disabled={runningId === workflow.id}
                    className="rounded-lg bg-emerald-600 px-3 py-1.5 text-sm font-medium text-white transition hover:bg-emerald-500 disabled:opacity-50"
                  >
                    {runningId === workflow.id ? "Starting…" : "Run"}
                  </button>
                )}
              </div>
            </div>

            <div className="mt-4 flex flex-wrap gap-1.5">
              {workflow.steps.map((step) => (
                <span
                  key={step.id}
                  className="rounded-md bg-slate-100 px-2 py-1 text-xs dark:bg-slate-800"
                  title={step.name}
                >
                  {step.position + 1}. {step.type}
                </span>
              ))}
              {workflow.steps.length === 0 && (
                <span className="text-xs text-slate-500">no steps yet</span>
              )}
            </div>

            {workflow.triggers.length > 0 && (
              <div className="mt-2 flex flex-wrap gap-1.5 text-xs text-slate-500">
                triggers:
                {workflow.triggers.map((t) => (
                  <span key={t.id} className={t.is_active ? "" : "line-through"}>
                    {t.type}
                  </span>
                ))}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

export default function WorkflowsPage() {
  return (
    <Shell>
      <WorkflowsInner />
    </Shell>
  );
}

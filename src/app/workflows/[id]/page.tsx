"use client";

import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useCallback, useMemo, useState } from "react";
import { Shell } from "@/components/Shell";
import { StatusBadge } from "../page";
import { useApp } from "@/app/providers";
import { useAsyncEffect } from "@/lib/useAsyncEffect";
import {
  INSERT_LEAD,
  SAVE_WORKFLOW,
  TRIGGER_WORKFLOW_RUN,
  TYPE_CATALOG,
  workflowDetailQuery,
} from "@/lib/graphql/operations";

interface StepDraft {
  key: string;
  position: number;
  type: string;
  name: string;
  configText: string;
}

interface TriggerDraft {
  key: string;
  type: string;
  is_active: boolean;
  cron_expression: string;
  watched_table: string;
}

interface TypeRow {
  value: string;
  description: string;
  privileged: boolean;
}

/** Sensible starting config per step type, so a new step is runnable. */
const STEP_TEMPLATES: Record<string, unknown> = {
  llm_call: {
    prompt:
      "Classify the urgency of this request as exactly one word, URGENT or NORMAL:\n{{ input.text }}",
    // Budget for the model's internal reasoning, not just the answer — see
    // the note in tools/seed.mjs.
    max_output_tokens: 1024,
  },
  http_request: { method: "GET", url: "https://api.github.com/repos/hasura/graphql-engine" },
  conditional_branch: {
    source: "last.text",
    operator: "contains",
    value: "URGENT",
    on_true: "continue",
    on_false: "skip_next",
  },
  approval_gate: { required_role: "owner", instructions: "Approve to continue the run." },
  db_write: { key: "classification", value: "{{ last.text }}" },
  notify: { channel: "slack", subject: "Workflow alert", body: "Result: {{ last.text }}" },
};

const uid = () => Math.random().toString(36).slice(2, 10);

function BuilderInner() {
  const params = useParams<{ id: string }>();
  const router = useRouter();
  const { gql, activeOrgId, role } = useApp();

  const isNew = params.id === "new";
  const canEdit = role === "owner" || role === "editor";
  const isOwner = role === "owner";

  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [steps, setSteps] = useState<StepDraft[]>([]);
  const [triggers, setTriggers] = useState<TriggerDraft[]>([]);
  const [catalog, setCatalog] = useState<{ step_types: TypeRow[]; trigger_types: TypeRow[] } | null>(null);
  const [runs, setRuns] = useState<{ id: string; status: string; trigger_type: string; started_at: string }[]>([]);
  const [webhookSecret, setWebhookSecret] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!role) return;
    setLoading(true);
    try {
      setError(null);
      const cat = await gql<{ step_types: TypeRow[]; trigger_types: TypeRow[] }>(TYPE_CATALOG);
      setCatalog(cat);

      if (!isNew) {
        const data = await gql<{
          workflows_by_pk: {
            id: string;
            name: string;
            description: string | null;
            steps: { id: string; position: number; type: string; name: string; config: unknown }[];
            triggers: {
              id: string;
              type: string;
              is_active: boolean;
              cron_expression: string | null;
              watched_table: string | null;
              webhook_secret: string | null;
            }[];
            runs: { id: string; status: string; trigger_type: string; started_at: string }[];
          } | null;
        }>(workflowDetailQuery(isOwner), { id: params.id });

        const wf = data.workflows_by_pk;
        if (!wf) {
          // Either it does not exist or it belongs to another org — the
          // permission layer makes those indistinguishable from here.
          setError("Workflow not found, or you do not have access to it.");
          return;
        }

        setName(wf.name);
        setDescription(wf.description ?? "");
        setSteps(
          wf.steps.map((s) => ({
            key: s.id,
            position: s.position,
            type: s.type,
            name: s.name,
            configText: JSON.stringify(s.config ?? {}, null, 2),
          })),
        );
        setTriggers(
          wf.triggers.map((t) => ({
            key: t.id,
            type: t.type,
            is_active: t.is_active,
            cron_expression: t.cron_expression ?? "",
            watched_table: t.watched_table ?? "",
          })),
        );
        setRuns(wf.runs);
        setWebhookSecret(wf.triggers.find((t) => t.type === "webhook")?.webhook_secret ?? null);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [gql, isNew, params.id, role, isOwner]);

  useAsyncEffect(load, [load]);

  const allowedStepTypes = useMemo(
    () => (catalog?.step_types ?? []).filter((t) => isOwner || !t.privileged),
    [catalog, isOwner],
  );
  const allowedTriggerTypes = useMemo(
    () => (catalog?.trigger_types ?? []).filter((t) => isOwner || !t.privileged),
    [catalog, isOwner],
  );

  function addStep() {
    const type = allowedStepTypes[0]?.value ?? "llm_call";
    setSteps((prev) => [
      ...prev,
      {
        key: uid(),
        position: prev.length,
        type,
        name: `${type} ${prev.length + 1}`,
        configText: JSON.stringify(STEP_TEMPLATES[type] ?? {}, null, 2),
      },
    ]);
  }

  function updateStep(key: string, patch: Partial<StepDraft>) {
    setSteps((prev) =>
      prev.map((s) => {
        if (s.key !== key) return s;
        const next = { ...s, ...patch };
        // Swap in the template when the type changes and the config was untouched.
        if (patch.type && patch.type !== s.type) {
          next.configText = JSON.stringify(STEP_TEMPLATES[patch.type] ?? {}, null, 2);
          next.name = `${patch.type} ${s.position + 1}`;
        }
        return next;
      }),
    );
  }

  function move(key: string, delta: number) {
    setSteps((prev) => {
      const index = prev.findIndex((s) => s.key === key);
      const target = index + delta;
      if (index < 0 || target < 0 || target >= prev.length) return prev;
      const next = [...prev];
      [next[index], next[target]] = [next[target], next[index]];
      return next.map((s, i) => ({ ...s, position: i }));
    });
  }

  function removeStep(key: string) {
    setSteps((prev) => prev.filter((s) => s.key !== key).map((s, i) => ({ ...s, position: i })));
  }

  async function save() {
    if (!activeOrgId) return;
    setSaving(true);
    setError(null);
    setNotice(null);

    try {
      const parsedSteps = steps.map((s, index) => {
        let config: unknown;
        try {
          config = s.configText.trim() ? JSON.parse(s.configText) : {};
        } catch {
          throw new Error(`Step ${index + 1} (${s.name}) has invalid JSON config`);
        }
        return { position: index, type: s.type, name: s.name, config };
      });

      const data = await gql<{ saveWorkflow: { workflow_id: string } }>(SAVE_WORKFLOW, {
        workflow: {
          id: isNew ? null : params.id,
          org_id: activeOrgId,
          name,
          description: description || null,
          steps: parsedSteps,
          triggers: triggers.map((t) => ({
            type: t.type,
            is_active: t.is_active,
            config: {},
            cron_expression: t.type === "scheduled" ? t.cron_expression : null,
            watched_table: t.type === "database_event" ? t.watched_table : null,
          })),
        },
      });

      if (isNew) {
        router.push(`/workflows/${data.saveWorkflow.workflow_id}`);
      } else {
        setNotice("Saved.");
        await load();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  async function runNow() {
    try {
      const data = await gql<{ triggerWorkflowRun: { workflow_run_id: string } }>(
        TRIGGER_WORKFLOW_RUN,
        { workflowId: params.id, input: { text: "The production database is down right now." } },
      );
      router.push(`/runs/${data.triggerWorkflowRun.workflow_run_id}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function insertDemoLead() {
    if (!activeOrgId) return;
    setNotice(null);
    setError(null);
    try {
      await gql(INSERT_LEAD, {
        object: {
          org_id: activeOrgId,
          email: `demo+${Date.now()}@example.com`,
          company: "Acme Corp",
          note: "Inserted from the builder to fire the database_event trigger",
        },
      });
      setNotice(
        "Lead inserted. The Hasura Event Trigger will start a run for any workflow watching 'leads' — refresh run history in a moment.",
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  const field =
    "rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm outline-none focus:border-slate-900 dark:border-slate-700 dark:bg-slate-900 dark:focus:border-slate-300";

  if (loading) return <p className="text-sm text-slate-500">Loading…</p>;

  if (error && !catalog) {
    return (
      <div className="flex flex-col gap-4">
        <p className="rounded-lg bg-red-50 px-4 py-3 text-sm text-red-700 dark:bg-red-950 dark:text-red-300">
          {error}
        </p>
        <Link href="/workflows" className="text-sm underline">
          Back to workflows
        </Link>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-6">
      <div className="flex items-center justify-between">
        <Link href="/workflows" className="text-sm underline">
          ← Workflows
        </Link>
        <div className="flex gap-2">
          {!isNew && canEdit && (
            <button
              onClick={runNow}
              className="rounded-lg bg-emerald-600 px-4 py-2 text-sm font-medium text-white hover:bg-emerald-500"
            >
              Run now
            </button>
          )}
          {canEdit && (
            <button
              onClick={save}
              disabled={saving || !name.trim()}
              className="rounded-lg bg-slate-900 px-4 py-2 text-sm font-medium text-white disabled:opacity-50 dark:bg-slate-100 dark:text-slate-900"
            >
              {saving ? "Saving…" : "Save workflow"}
            </button>
          )}
        </div>
      </div>

      {error && (
        <p className="rounded-lg bg-red-50 px-4 py-3 text-sm text-red-700 dark:bg-red-950 dark:text-red-300">
          {error}
        </p>
      )}
      {notice && (
        <p className="rounded-lg bg-emerald-50 px-4 py-3 text-sm text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300">
          {notice}
        </p>
      )}
      {!canEdit && (
        <p className="rounded-lg bg-slate-100 px-4 py-3 text-sm dark:bg-slate-800">
          You have the <strong>viewer</strong> role in this organization, so this workflow is
          read-only and you cannot start runs.
        </p>
      )}

      <section className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
        <div className="grid gap-4 sm:grid-cols-2">
          <label className="flex flex-col gap-1.5">
            <span className="text-sm font-medium">Name</span>
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              disabled={!canEdit}
              className={field}
            />
          </label>
          <label className="flex flex-col gap-1.5">
            <span className="text-sm font-medium">Description</span>
            <input
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              disabled={!canEdit}
              className={field}
            />
          </label>
        </div>
      </section>

      {/* ---------------------------------------------------------- steps -- */}
      <section className="flex flex-col gap-3">
        <div className="flex items-center justify-between">
          <h2 className="font-medium">Steps</h2>
          {canEdit && (
            <button onClick={addStep} className="rounded-lg border border-slate-300 px-3 py-1.5 text-sm dark:border-slate-700">
              Add step
            </button>
          )}
        </div>

        {!isOwner && canEdit && (
          <p className="text-xs text-slate-500">
            Privileged step types (<code>db_write</code>, <code>notify</code>) are hidden because
            you are an editor. Only owners can add them.
          </p>
        )}

        {steps.map((step, index) => (
          <div
            key={step.key}
            className="rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900"
          >
            <div className="flex flex-wrap items-center gap-2">
              <span className="rounded-md bg-slate-100 px-2 py-1 text-xs font-medium dark:bg-slate-800">
                {index + 1}
              </span>
              <select
                value={step.type}
                onChange={(e) => updateStep(step.key, { type: e.target.value })}
                disabled={!canEdit}
                className={field}
              >
                {allowedStepTypes.map((t) => (
                  <option key={t.value} value={t.value}>
                    {t.value}
                  </option>
                ))}
                {/* Keep an existing privileged type visible to an editor rather
                    than silently rewriting it on save. */}
                {!allowedStepTypes.some((t) => t.value === step.type) && (
                  <option value={step.type}>{step.type} (owner only)</option>
                )}
              </select>
              <input
                value={step.name}
                onChange={(e) => updateStep(step.key, { name: e.target.value })}
                disabled={!canEdit}
                className={`${field} flex-1`}
                placeholder="Step name"
              />
              {canEdit && (
                <div className="flex gap-1">
                  <button onClick={() => move(step.key, -1)} className="rounded-md border border-slate-300 px-2 py-1 text-xs dark:border-slate-700">
                    ↑
                  </button>
                  <button onClick={() => move(step.key, 1)} className="rounded-md border border-slate-300 px-2 py-1 text-xs dark:border-slate-700">
                    ↓
                  </button>
                  <button onClick={() => removeStep(step.key)} className="rounded-md border border-red-300 px-2 py-1 text-xs text-red-600 dark:border-red-800">
                    ✕
                  </button>
                </div>
              )}
            </div>

            <textarea
              value={step.configText}
              onChange={(e) => updateStep(step.key, { configText: e.target.value })}
              disabled={!canEdit}
              rows={Math.min(12, step.configText.split("\n").length + 1)}
              spellCheck={false}
              className={`${field} mt-3 w-full font-mono text-xs`}
            />
            <p className="mt-1 text-xs text-slate-500">
              Use <code>{"{{ last.text }}"}</code>, <code>{"{{ input.text }}"}</code> or{" "}
              <code>{"{{ steps.<name>.text }}"}</code> to reference earlier output.
            </p>
          </div>
        ))}

        {steps.length === 0 && (
          <p className="rounded-xl border border-dashed border-slate-300 p-6 text-center text-sm text-slate-500 dark:border-slate-700">
            No steps yet.
          </p>
        )}
      </section>

      {/* ------------------------------------------------------- triggers -- */}
      <section className="flex flex-col gap-3">
        <div className="flex items-center justify-between">
          <h2 className="font-medium">Triggers</h2>
          {canEdit && (
            <button
              onClick={() =>
                setTriggers((prev) => [
                  ...prev,
                  {
                    key: uid(),
                    type: allowedTriggerTypes[0]?.value ?? "manual",
                    is_active: true,
                    cron_expression: "*/5 * * * *",
                    watched_table: "leads",
                  },
                ])
              }
              className="rounded-lg border border-slate-300 px-3 py-1.5 text-sm dark:border-slate-700"
            >
              Add trigger
            </button>
          )}
        </div>

        {triggers.map((trigger) => (
          <div
            key={trigger.key}
            className="flex flex-wrap items-center gap-2 rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900"
          >
            <select
              value={trigger.type}
              onChange={(e) =>
                setTriggers((prev) =>
                  prev.map((t) => (t.key === trigger.key ? { ...t, type: e.target.value } : t)),
                )
              }
              disabled={!canEdit}
              className={field}
            >
              {allowedTriggerTypes.map((t) => (
                <option key={t.value} value={t.value}>
                  {t.value}
                </option>
              ))}
              {!allowedTriggerTypes.some((t) => t.value === trigger.type) && (
                <option value={trigger.type}>{trigger.type} (owner only)</option>
              )}
            </select>

            {trigger.type === "scheduled" && (
              <input
                value={trigger.cron_expression}
                onChange={(e) =>
                  setTriggers((prev) =>
                    prev.map((t) =>
                      t.key === trigger.key ? { ...t, cron_expression: e.target.value } : t,
                    ),
                  )
                }
                disabled={!canEdit}
                placeholder="*/5 * * * *"
                className={`${field} font-mono`}
              />
            )}

            {trigger.type === "database_event" && (
              <input
                value={trigger.watched_table}
                onChange={(e) =>
                  setTriggers((prev) =>
                    prev.map((t) =>
                      t.key === trigger.key ? { ...t, watched_table: e.target.value } : t,
                    ),
                  )
                }
                disabled={!canEdit}
                placeholder="leads"
                className={field}
              />
            )}

            {canEdit && (
              <button
                onClick={() => setTriggers((prev) => prev.filter((t) => t.key !== trigger.key))}
                className="rounded-md border border-red-300 px-2 py-1 text-xs text-red-600 dark:border-red-800"
              >
                Remove
              </button>
            )}
          </div>
        ))}

        {webhookSecret && (
          <div className="rounded-xl border border-slate-200 bg-slate-50 p-4 text-xs dark:border-slate-800 dark:bg-slate-900">
            <p className="font-medium">Webhook endpoint (owner-only)</p>
            <p className="mt-1 text-slate-600 dark:text-slate-400">
              POST the <code>startWorkflowByWebhook</code> mutation with this token to start a run
              without signing in:
            </p>
            <pre className="mt-2 overflow-x-auto rounded-lg bg-slate-900 p-3 text-[11px] text-slate-100">
{`curl -X POST "$NHOST_GRAPHQL_URL" \\
  -H 'content-type: application/json' \\
  -d '{"query":"mutation($t:String!){startWorkflowByWebhook(token:$t){workflow_run_id status}}",
       "variables":{"t":"${webhookSecret}"}}'`}
            </pre>
          </div>
        )}

        {triggers.some((t) => t.type === "database_event") && canEdit && (
          <button
            onClick={insertDemoLead}
            className="self-start rounded-lg border border-slate-300 px-3 py-1.5 text-sm dark:border-slate-700"
          >
            Insert a demo lead (fires the database_event trigger)
          </button>
        )}
      </section>

      {/* ----------------------------------------------------- run history -- */}
      {!isNew && (
        <section className="flex flex-col gap-2">
          <h2 className="font-medium">Recent runs</h2>
          {runs.length === 0 && <p className="text-sm text-slate-500">No runs yet.</p>}
          {runs.map((run) => (
            <Link
              key={run.id}
              href={`/runs/${run.id}`}
              className="flex items-center justify-between rounded-lg border border-slate-200 bg-white px-4 py-2.5 text-sm dark:border-slate-800 dark:bg-slate-900"
            >
              <span className="text-slate-500">
                {new Date(run.started_at).toLocaleString()} · {run.trigger_type}
              </span>
              <StatusBadge status={run.status} />
            </Link>
          ))}
        </section>
      )}
    </div>
  );
}

export default function BuilderPage() {
  return (
    <Shell>
      <BuilderInner />
    </Shell>
  );
}

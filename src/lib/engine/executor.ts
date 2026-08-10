/**
 * Workflow executor.
 *
 * Owns every status transition on workflow_runs and step_runs. Step handlers
 * only compute; the executor records. That split is what keeps the live
 * subscription honest — a step is marked `running` before its side effect
 * starts and `failed` even when the handler throws.
 *
 * Resumability is the reason `current_position` lives on the run row rather
 * than in memory: an approval_gate pause ends the HTTP request entirely, and
 * `approveStep` arrives later as a separate invocation.
 */
import { adminGraphQL } from "@/lib/hasura/admin";
import { RETRYABLE, StepFailure, stepHandlers, withRetry } from "./steps";
import type {
  ControlDirective,
  Json,
  RunContext,
  StepType,
  TriggerType,
  WorkflowStepRow,
} from "./types";

/** Backstop against a conditional_branch `goto` that loops forever. */
const MAX_STEP_EXECUTIONS = 100;

const RUN_WITH_STEPS = /* GraphQL */ `
  query RunWithSteps($id: uuid!) {
    workflow_runs_by_pk(id: $id) {
      id
      workflow_id
      org_id
      status
      context
      current_position
      workflow {
        id
        name
        steps(order_by: { position: asc }) {
          id
          position
          type
          name
          config
        }
      }
    }
  }
`;

const INSERT_RUN = /* GraphQL */ `
  mutation InsertRun($object: workflow_runs_insert_input!) {
    insert_workflow_runs_one(object: $object) {
      id
    }
  }
`;

const UPDATE_RUN = /* GraphQL */ `
  mutation UpdateRun($id: uuid!, $set: workflow_runs_set_input!) {
    update_workflow_runs_by_pk(pk_columns: { id: $id }, _set: $set) {
      id
      status
    }
  }
`;

const INSERT_STEP_RUN = /* GraphQL */ `
  mutation InsertStepRun($object: step_runs_insert_input!) {
    insert_step_runs_one(object: $object) {
      id
    }
  }
`;

const UPDATE_STEP_RUN = /* GraphQL */ `
  mutation UpdateStepRun($id: uuid!, $set: step_runs_set_input!) {
    update_step_runs_by_pk(pk_columns: { id: $id }, _set: $set) {
      id
    }
  }
`;

interface LoadedRun {
  id: string;
  workflow_id: string;
  org_id: string;
  status: string;
  context: RunContext | null;
  current_position: number;
  workflow: { id: string; name: string; steps: WorkflowStepRow[] } | null;
}

const now = () => new Date().toISOString();

export async function loadRun(runId: string): Promise<LoadedRun | null> {
  const data = await adminGraphQL<{ workflow_runs_by_pk: LoadedRun | null }>(RUN_WITH_STEPS, {
    id: runId,
  });
  return data.workflow_runs_by_pk;
}

/** Creates the run row. Authorisation and quota are the caller's job. */
export async function createRun(params: {
  workflowId: string;
  orgId: string;
  triggerType: TriggerType;
  triggeredBy: string | null;
  input?: Record<string, Json>;
}): Promise<string> {
  const data = await adminGraphQL<{ insert_workflow_runs_one: { id: string } }>(INSERT_RUN, {
    object: {
      workflow_id: params.workflowId,
      org_id: params.orgId,
      trigger_type: params.triggerType,
      triggered_by: params.triggeredBy,
      status: "pending",
      current_position: 0,
      context: { input: params.input ?? {} },
    },
  });
  return data.insert_workflow_runs_one.id;
}

async function updateRun(id: string, set: Record<string, unknown>) {
  await adminGraphQL(UPDATE_RUN, { id, set });
}

async function insertStepRun(
  runId: string,
  step: WorkflowStepRow,
  status: string,
  extra: Record<string, unknown> = {},
): Promise<string> {
  const data = await adminGraphQL<{ insert_step_runs_one: { id: string } }>(INSERT_STEP_RUN, {
    object: {
      workflow_run_id: runId,
      workflow_step_id: step.id,
      position: step.position,
      type: step.type,
      name: step.name,
      status,
      ...extra,
    },
  });
  return data.insert_step_runs_one.id;
}

async function updateStepRun(id: string, set: Record<string, unknown>) {
  await adminGraphQL(UPDATE_STEP_RUN, { id, set });
}

export interface ExecutionResult {
  status: "succeeded" | "failed" | "paused";
  /** Set when the run paused at an approval_gate. */
  awaitingStepRunId?: string;
  message?: string;
}

/**
 * Executes a run from its persisted cursor to completion, failure, or the next
 * approval_gate. Safe to call again after an approval to resume.
 */
export async function executeRun(runId: string): Promise<ExecutionResult> {
  const run = await loadRun(runId);
  if (!run) throw new Error(`Run ${runId} not found`);

  if (run.status === "succeeded" || run.status === "failed" || run.status === "cancelled") {
    return { status: run.status as "succeeded" | "failed", message: "Run already finished" };
  }

  const steps = run.workflow?.steps ?? [];
  let context: RunContext = run.context ?? {};
  let position = run.current_position ?? 0;
  let executions = 0;

  if (steps.length === 0) {
    await updateRun(runId, {
      status: "failed",
      error: "Workflow has no steps",
      finished_at: now(),
    });
    return { status: "failed", message: "Workflow has no steps" };
  }

  await updateRun(runId, { status: "running" });

  while (position < steps.length) {
    if (++executions > MAX_STEP_EXECUTIONS) {
      const message = `Run exceeded ${MAX_STEP_EXECUTIONS} step executions; aborting (likely a conditional_branch loop)`;
      await updateRun(runId, { status: "failed", error: message, finished_at: now(), context });
      return { status: "failed", message };
    }

    const step = steps[position];

    // ---- approval_gate: persist the pause and hand control back -------------
    if (step.type === "approval_gate") {
      const stepRunId = await insertStepRun(runId, step, "awaiting_approval", {
        input: context.last ?? null,
        started_at: now(),
      });
      await updateRun(runId, {
        status: "paused",
        current_position: position,
        context,
      });
      return {
        status: "paused",
        awaitingStepRunId: stepRunId,
        message: `Paused at step ${position} (${step.name}) awaiting approval`,
      };
    }

    // ---- ordinary step ------------------------------------------------------
    const stepRunId = await insertStepRun(runId, step, "running", {
      input: context.last ?? null,
      started_at: now(),
    });

    const attempts = Number(
      (step.config as Record<string, Json>)?.retry_attempts ??
        (RETRYABLE.has(step.type as StepType) ? 2 : 1),
    );

    let control: ControlDirective = { kind: "continue" };

    try {
      const result = await withRetry(
        () =>
          stepHandlers[step.type as StepType]({
            run: {
              id: run.id,
              workflow_id: run.workflow_id,
              org_id: run.org_id,
              status: "running",
              context,
              current_position: position,
            },
            step,
            stepRunId,
            context,
          }),
        Math.max(1, Math.min(attempts, 5)),
        async (attempt) => {
          await updateStepRun(stepRunId, { attempt_count: attempt });
        },
      );

      await updateStepRun(stepRunId, {
        status: "succeeded",
        output: result.output,
        finished_at: now(),
      });

      context = {
        ...context,
        last: result.output,
        steps: { ...(context.steps ?? {}), [step.name]: result.output },
      };
      control = result.control ?? { kind: "continue" };
    } catch (error) {
      const message =
        error instanceof StepFailure || error instanceof Error
          ? error.message
          : String(error);

      await updateStepRun(stepRunId, {
        status: "failed",
        error: message,
        finished_at: now(),
      });
      await updateRun(runId, {
        status: "failed",
        error: `Step ${position} (${step.name}) failed: ${message}`,
        finished_at: now(),
        current_position: position,
        context,
      });
      return { status: "failed", message };
    }

    // Persist context after every step so a crash mid-run leaves an accurate
    // record, and so the subscription reflects progress immediately.
    await updateRun(runId, { context, current_position: position + 1 });

    // ---- control flow -------------------------------------------------------
    if (control.kind === "stop") break;

    if (control.kind === "skip_next") {
      const skipped = steps[position + 1];
      if (skipped) {
        await insertStepRun(runId, skipped, "skipped", {
          finished_at: now(),
          output: { skipped_by: step.name },
        });
      }
      position += 2;
    } else if (control.kind === "goto") {
      position = control.position;
    } else {
      position += 1;
    }

    await updateRun(runId, { current_position: position });
  }

  await updateRun(runId, {
    status: "succeeded",
    finished_at: now(),
    context,
    current_position: steps.length,
  });

  return { status: "succeeded" };
}

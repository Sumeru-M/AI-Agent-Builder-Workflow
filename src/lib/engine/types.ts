export type StepType =
  | "llm_call"
  | "http_request"
  | "db_write"
  | "notify"
  | "conditional_branch"
  | "approval_gate";

export type TriggerType = "manual" | "webhook" | "scheduled" | "database_event";

export type RunStatus =
  | "pending"
  | "running"
  | "paused"
  | "succeeded"
  | "failed"
  | "cancelled";

export type StepRunStatus =
  | "pending"
  | "running"
  | "awaiting_approval"
  | "succeeded"
  | "failed"
  | "skipped"
  | "rejected";

export type OrgRole = "owner" | "editor" | "viewer";

export type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

export interface WorkflowStepRow {
  id: string;
  position: number;
  type: StepType;
  name: string;
  config: Record<string, Json>;
}

export interface WorkflowRunRow {
  id: string;
  workflow_id: string;
  org_id: string;
  status: RunStatus;
  context: RunContext;
  current_position: number;
}

/**
 * Data threaded between steps.
 *
 * `last` is the previous step's output, which is what `conditional_branch`
 * reads by default. `steps` is keyed by step name so a later step can reach
 * back past its immediate predecessor.
 */
export interface RunContext {
  input?: Record<string, Json>;
  steps?: Record<string, Json>;
  last?: Json;
  [key: string]: Json | undefined;
}

/** What a step handler returns to the executor. */
export interface StepResult {
  output: Json;
  /** Set by conditional_branch to redirect the executor. */
  control?: ControlDirective;
}

export type ControlDirective =
  | { kind: "continue" }
  | { kind: "stop" }
  | { kind: "skip_next" }
  | { kind: "goto"; position: number };

export interface StepContext {
  run: WorkflowRunRow;
  step: WorkflowStepRow;
  stepRunId: string;
  context: RunContext;
}

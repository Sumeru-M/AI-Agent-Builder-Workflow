/**
 * Hasura Action: approveStep(step_run_id, decision, comment)
 *
 * This is the clearest case for permission Layer 2. "May this person clear this
 * gate right now" depends on the run being paused at THIS step — state that a
 * Hasura row permission cannot see, because a permission is a predicate over
 * the row being read or written, not over where execution currently sits.
 *
 * The corresponding Layer 1 half is the absence of any update permission on
 * step_runs: approved_by/approved_at cannot be written by a client mutation at
 * all, so this handler is the only door.
 */
import { NextResponse } from "next/server";
import { parseActionRequest, requireUserId, actionError, HandlerError } from "@/lib/actions/handler";
import { adminGraphQL } from "@/lib/hasura/admin";
import { AuthzError, getMembership } from "@/lib/engine/authz";
import { executeRun } from "@/lib/engine/executor";
import type { Json, OrgRole } from "@/lib/engine/types";

export const maxDuration = 90;
export const dynamic = "force-dynamic";

interface Input {
  step_run_id: string;
  decision: string;
  comment?: string | null;
}

const STEP_RUN_FOR_APPROVAL = /* GraphQL */ `
  query StepRunForApproval($id: uuid!) {
    step_runs_by_pk(id: $id) {
      id
      status
      position
      type
      name
      workflow_run_id
      workflow_run {
        id
        org_id
        status
        current_position
      }
      workflow_step {
        id
        config
      }
    }
  }
`;

const RESOLVE_GATE = /* GraphQL */ `
  mutation ResolveGate(
    $stepRunId: uuid!
    $stepSet: step_runs_set_input!
    $runId: uuid!
    $runSet: workflow_runs_set_input!
  ) {
    update_step_runs_by_pk(pk_columns: { id: $stepRunId }, _set: $stepSet) {
      id
    }
    update_workflow_runs_by_pk(pk_columns: { id: $runId }, _set: $runSet) {
      id
    }
  }
`;

interface StepRunRow {
  id: string;
  status: string;
  position: number;
  type: string;
  name: string;
  workflow_run_id: string;
  workflow_run: { id: string; org_id: string; status: string; current_position: number } | null;
  workflow_step: { id: string; config: Record<string, Json> } | null;
}

export async function POST(request: Request) {
  try {
    const payload = await parseActionRequest<Input>(request);
    const userId = requireUserId(payload.session_variables);
    const { step_run_id: stepRunId, decision, comment } = payload.input ?? {};

    if (!stepRunId) throw new HandlerError("step_run_id is required");
    const normalised = String(decision ?? "").toLowerCase();
    if (normalised !== "approve" && normalised !== "reject") {
      throw new HandlerError("decision must be 'approve' or 'reject'");
    }

    const data = await adminGraphQL<{ step_runs_by_pk: StepRunRow | null }>(
      STEP_RUN_FOR_APPROVAL,
      { id: stepRunId },
    );
    const stepRun = data.step_runs_by_pk;

    // Same opaque error for "no such step run" and "belongs to another org", so
    // this endpoint cannot be used to probe for valid IDs across tenants.
    const notFound = new AuthzError(
      "Approval step not found, or you do not have access to it",
      "not_found",
    );
    if (!stepRun || !stepRun.workflow_run) throw notFound;

    const orgId = stepRun.workflow_run.org_id;
    const role = await getMembership(userId, orgId);
    if (!role || role === "viewer") throw notFound;

    // Step-level gating: a gate may demand a stricter role than the baseline
    // owner/editor. Enforced here because it is per-step configuration, not a
    // property of the table.
    const requiredRole = String(stepRun.workflow_step?.config?.required_role ?? "any");
    if (requiredRole !== "any" && role !== (requiredRole as OrgRole)) {
      throw new AuthzError(
        `This approval gate requires the '${requiredRole}' role in this organization`,
        "insufficient_role",
      );
    }

    if (stepRun.type !== "approval_gate") {
      throw new HandlerError("That step is not an approval gate", "not_a_gate");
    }

    // Guards against double-approval and against approving a run that has since
    // failed or been cancelled.
    if (stepRun.status !== "awaiting_approval") {
      throw new HandlerError(
        `This step is no longer awaiting approval (current status: ${stepRun.status})`,
        "not_awaiting",
      );
    }
    if (stepRun.workflow_run.status !== "paused") {
      throw new HandlerError(
        `This run is not paused (current status: ${stepRun.workflow_run.status})`,
        "not_paused",
      );
    }

    const now = new Date().toISOString();
    const approved = normalised === "approve";

    await adminGraphQL(RESOLVE_GATE, {
      stepRunId,
      stepSet: {
        status: approved ? "succeeded" : "rejected",
        approved_by: userId,
        approved_at: now,
        finished_at: now,
        output: { decision: normalised, comment: comment ?? null, approver_role: role },
        ...(approved ? {} : { error: `Rejected by approver${comment ? `: ${comment}` : ""}` }),
      },
      runId: stepRun.workflow_run_id,
      runSet: approved
        ? // Advance past the gate so executeRun resumes at the next step.
          { status: "running", current_position: stepRun.position + 1 }
        : { status: "cancelled", finished_at: now, error: "Approval rejected" },
    });

    if (!approved) {
      return NextResponse.json({
        workflow_run_id: stepRun.workflow_run_id,
        step_run_id: stepRunId,
        status: "cancelled",
        message: "Run cancelled: approval rejected",
      });
    }

    const result = await executeRun(stepRun.workflow_run_id);

    return NextResponse.json({
      workflow_run_id: stepRun.workflow_run_id,
      step_run_id: stepRunId,
      status: result.status,
      message: result.message ?? null,
    });
  } catch (error) {
    return actionError(error);
  }
}

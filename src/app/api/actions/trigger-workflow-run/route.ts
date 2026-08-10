/**
 * Hasura Action: triggerWorkflowRun(workflow_id, input)
 *
 * 1. Verifies the caller is owner/editor in the workflow's org
 * 2. Reserves quota atomically
 * 3. Creates the run and executes steps in order
 * 4. Stops and marks the run `paused` at an approval_gate
 * 5. Records status throughout, so the subscription streams it live
 */
import { NextResponse } from "next/server";
import { parseActionRequest, requireUserId, actionError } from "@/lib/actions/handler";
import { requireWorkflowAccess, reserveQuota, releaseQuota } from "@/lib/engine/authz";
import { createRun, executeRun } from "@/lib/engine/executor";
import type { Json } from "@/lib/engine/types";

// Runs execute inline, and llm_call/http_request steps are network-bound.
export const maxDuration = 90;
export const dynamic = "force-dynamic";

interface Input {
  workflow_id: string;
  input?: Record<string, Json> | null;
}

export async function POST(request: Request) {
  try {
    const payload = await parseActionRequest<Input>(request);
    const userId = requireUserId(payload.session_variables);
    const workflowId = payload.input?.workflow_id;

    if (!workflowId) {
      return NextResponse.json({ message: "workflow_id is required" }, { status: 400 });
    }

    // Layer 1 re-checked server-side. The Action's own permission list already
    // excludes `viewer`, but that only controls who may *call* the mutation —
    // it says nothing about WHICH org's workflow the id refers to. This is the
    // check that stops an Org B editor triggering an Org A workflow by id.
    const { workflow } = await requireWorkflowAccess(userId, workflowId, ["owner", "editor"]);

    if (!workflow.is_active) {
      return NextResponse.json(
        { message: "This workflow is not active", extensions: { code: "inactive" } },
        { status: 400 },
      );
    }

    const quota = await reserveQuota(workflow.org_id);
    if (!quota.reserved) {
      return NextResponse.json(
        {
          message: `Monthly run quota exhausted (${quota.used}/${quota.limit}). Runs reset at the start of next month.`,
          extensions: { code: "quota_exhausted", used: quota.used, limit: quota.limit },
        },
        { status: 429 },
      );
    }

    let runId: string;
    try {
      runId = await createRun({
        workflowId: workflow.id,
        orgId: workflow.org_id,
        triggerType: "manual",
        triggeredBy: userId,
        input: payload.input?.input ?? {},
      });
    } catch (error) {
      // The run never existed, so give the reservation back.
      await releaseQuota(workflow.org_id).catch(() => {});
      throw error;
    }

    const result = await executeRun(runId);

    return NextResponse.json({
      workflow_run_id: runId,
      status: result.status,
      message: result.message ?? null,
    });
  } catch (error) {
    return actionError(error);
  }
}

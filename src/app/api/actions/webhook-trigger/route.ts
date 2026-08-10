/**
 * Hasura Action: startWorkflowByWebhook(token, payload)
 *
 * The inbound endpoint external systems call to start a run. Exposed to the
 * `public` role, so there is no JWT and no user identity — authorisation comes
 * entirely from the opaque per-trigger token.
 *
 * The resulting run has `triggered_by = null` and `trigger_type = 'webhook'`,
 * so a webhook-started run is always distinguishable from a user-started one
 * in the audit trail.
 */
import { NextResponse } from "next/server";
import { parseActionRequest, actionError, HandlerError } from "@/lib/actions/handler";
import { adminGraphQL } from "@/lib/hasura/admin";
import { reserveQuota, releaseQuota } from "@/lib/engine/authz";
import { createRun, executeRun } from "@/lib/engine/executor";
import type { Json } from "@/lib/engine/types";

export const maxDuration = 90;
export const dynamic = "force-dynamic";

interface Input {
  token: string;
  payload?: Record<string, Json> | null;
}

const FIND_TRIGGER = /* GraphQL */ `
  query FindWebhookTrigger($token: String!) {
    workflow_triggers(
      where: {
        webhook_secret: { _eq: $token }
        type: { _eq: "webhook" }
        is_active: { _eq: true }
      }
      limit: 1
    ) {
      id
      workflow_id
      workflow {
        id
        org_id
        is_active
      }
    }
  }
`;

const TOUCH_TRIGGER = /* GraphQL */ `
  mutation TouchTrigger($id: uuid!, $firedAt: timestamptz!) {
    update_workflow_triggers_by_pk(pk_columns: { id: $id }, _set: { last_fired_at: $firedAt }) {
      id
    }
  }
`;

interface TriggerRow {
  id: string;
  workflow_id: string;
  workflow: { id: string; org_id: string; is_active: boolean } | null;
}

export async function POST(request: Request) {
  try {
    const payload = await parseActionRequest<Input>(request);
    const token = payload.input?.token;

    if (!token || token.length < 16) {
      throw new HandlerError("Invalid webhook token", "invalid_token", 401);
    }

    // Looked up by equality rather than compared in constant time. The token is
    // 24 random bytes generated server-side, so the search space defeats a
    // timing oracle; a low-entropy or user-chosen token would need different
    // handling.
    const data = await adminGraphQL<{ workflow_triggers: TriggerRow[] }>(FIND_TRIGGER, { token });
    const trigger = data.workflow_triggers[0];

    // One opaque error for a bad token, a disabled trigger and an inactive
    // workflow — an external caller learns nothing about which it was.
    if (!trigger?.workflow || !trigger.workflow.is_active) {
      throw new HandlerError("Invalid webhook token", "invalid_token", 401);
    }

    const orgId = trigger.workflow.org_id;

    const quota = await reserveQuota(orgId);
    if (!quota.reserved) {
      return NextResponse.json(
        {
          message: `Monthly run quota exhausted (${quota.used}/${quota.limit})`,
          extensions: { code: "quota_exhausted" },
        },
        { status: 429 },
      );
    }

    let runId: string;
    try {
      runId = await createRun({
        workflowId: trigger.workflow_id,
        orgId,
        triggerType: "webhook",
        triggeredBy: null,
        input: payload.input?.payload ?? {},
      });
    } catch (error) {
      await releaseQuota(orgId).catch(() => {});
      throw error;
    }

    await adminGraphQL(TOUCH_TRIGGER, {
      id: trigger.id,
      firedAt: new Date().toISOString(),
    }).catch(() => {});

    const result = await executeRun(runId);

    return NextResponse.json({ workflow_run_id: runId, status: result.status });
  } catch (error) {
    return actionError(error);
  }
}

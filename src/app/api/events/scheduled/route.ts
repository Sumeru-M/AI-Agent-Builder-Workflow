/**
 * Hasura cron trigger handler: the scheduled-workflow dispatcher.
 *
 * A single Hasura cron trigger fires this every minute; the endpoint decides
 * which workflow_triggers are actually due. Workflow schedules are user data
 * that changes at runtime, whereas Hasura cron triggers are metadata that
 * changes at deploy time — binding them one-to-one would require a metadata
 * migration every time a user edited a schedule.
 */
import { NextResponse } from "next/server";
import { CronExpressionParser } from "cron-parser";
import { parseEventRequest, actionError } from "@/lib/actions/handler";
import { adminGraphQL } from "@/lib/hasura/admin";
import { reserveQuota, releaseQuota } from "@/lib/engine/authz";
import { createRun, executeRun } from "@/lib/engine/executor";

export const maxDuration = 90;
export const dynamic = "force-dynamic";

/** Bounds work per invocation so one tick cannot exceed the function timeout. */
const MAX_RUNS_PER_TICK = 5;

/**
 * How far back a missed schedule may still fire. Without this, a trigger that
 * has never fired would run immediately on creation regardless of its cron
 * expression, and a long outage would stampede every overdue workflow at once.
 */
const CATCHUP_WINDOW_MS = 10 * 60 * 1000;

interface TriggerRow {
  id: string;
  cron_expression: string | null;
  last_fired_at: string | null;
  workflow_id: string;
  workflow: { id: string; org_id: string } | null;
}

const SCHEDULED_TRIGGERS = /* GraphQL */ `
  query ScheduledTriggers {
    workflow_triggers(
      where: {
        type: { _eq: "scheduled" }
        is_active: { _eq: true }
        workflow: { is_active: { _eq: true } }
      }
    ) {
      id
      cron_expression
      last_fired_at
      workflow_id
      workflow {
        id
        org_id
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

export async function POST(request: Request) {
  try {
    await parseEventRequest<unknown>(request);

    const now = new Date();
    const data = await adminGraphQL<{ workflow_triggers: TriggerRow[] }>(SCHEDULED_TRIGGERS);

    const started: { workflow_id: string; run_id: string; status: string }[] = [];
    let considered = 0;

    for (const trigger of data.workflow_triggers) {
      if (started.length >= MAX_RUNS_PER_TICK) break;
      if (!trigger.cron_expression || !trigger.workflow) continue;
      considered++;

      // Most recent scheduled occurrence at or before now.
      let previous: Date;
      try {
        previous = CronExpressionParser.parse(trigger.cron_expression, {
          currentDate: now,
          tz: "UTC",
        })
          .prev()
          .toDate();
      } catch {
        console.warn(
          `[scheduled] trigger ${trigger.id} has an invalid cron expression: ${trigger.cron_expression}`,
        );
        continue;
      }

      if (now.getTime() - previous.getTime() > CATCHUP_WINDOW_MS) continue;

      // Already fired for this occurrence.
      const lastFired = trigger.last_fired_at ? new Date(trigger.last_fired_at) : null;
      if (lastFired && lastFired >= previous) continue;

      // Claim the occurrence BEFORE executing. Marking it afterwards would let
      // a slow run overlap the next tick and start twice.
      await adminGraphQL(TOUCH_TRIGGER, { id: trigger.id, firedAt: now.toISOString() });

      const orgId = trigger.workflow.org_id;
      const quota = await reserveQuota(orgId);
      if (!quota.reserved) {
        console.warn(`[scheduled] quota exhausted for org ${orgId}; skipping`);
        continue;
      }

      let runId: string;
      try {
        runId = await createRun({
          workflowId: trigger.workflow_id,
          orgId,
          triggerType: "scheduled",
          triggeredBy: null,
          input: { scheduled_for: previous.toISOString() },
        });
      } catch (error) {
        await releaseQuota(orgId).catch(() => {});
        throw error;
      }

      const result = await executeRun(runId);
      started.push({ workflow_id: trigger.workflow_id, run_id: runId, status: result.status });
    }

    return NextResponse.json({ ok: true, considered, started });
  } catch (error) {
    return actionError(error);
  }
}

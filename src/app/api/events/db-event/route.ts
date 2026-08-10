/**
 * Hasura Event Trigger handler: leads INSERT.
 *
 * The `database_event` trigger type — a row change in a watched table starts a
 * run with no button click. Runs started this way are scoped to the org of the
 * row that changed, so a lead inserted into Org A can never start an Org B
 * workflow even if Org B watches the same table.
 */
import { NextResponse } from "next/server";
import { parseEventRequest, actionError } from "@/lib/actions/handler";
import { adminGraphQL } from "@/lib/hasura/admin";
import { reserveQuota, releaseQuota } from "@/lib/engine/authz";
import { createRun, executeRun } from "@/lib/engine/executor";

export const maxDuration = 90;
export const dynamic = "force-dynamic";

interface LeadRow {
  id: string;
  org_id: string;
  email: string;
  company: string | null;
  note: string | null;
}

interface EventPayload {
  event: { op: string; data: { new: LeadRow | null } };
  table: { schema: string; name: string };
  trigger: { name: string };
}

const MATCHING_TRIGGERS = /* GraphQL */ `
  query MatchingTriggers($orgId: uuid!, $table: String!) {
    workflow_triggers(
      where: {
        type: { _eq: "database_event" }
        is_active: { _eq: true }
        watched_table: { _eq: $table }
        workflow: { is_active: { _eq: true }, org_id: { _eq: $orgId } }
      }
    ) {
      id
      workflow_id
    }
  }
`;

export async function POST(request: Request) {
  try {
    const payload = await parseEventRequest<EventPayload>(request);
    const row = payload.event?.data?.new;
    const table = payload.table?.name;

    if (!row || !table) return NextResponse.json({ ok: true, skipped: "no row" });

    const data = await adminGraphQL<{ workflow_triggers: { id: string; workflow_id: string }[] }>(
      MATCHING_TRIGGERS,
      { orgId: row.org_id, table },
    );

    const started: { workflow_id: string; run_id: string; status: string }[] = [];

    for (const trigger of data.workflow_triggers) {
      const quota = await reserveQuota(row.org_id);
      if (!quota.reserved) {
        console.warn(
          `[db-event] quota exhausted for org ${row.org_id}; skipping workflow ${trigger.workflow_id}`,
        );
        continue;
      }

      let runId: string;
      try {
        runId = await createRun({
          workflowId: trigger.workflow_id,
          orgId: row.org_id,
          triggerType: "database_event",
          triggeredBy: null,
          input: {
            table,
            record: {
              id: row.id,
              email: row.email,
              company: row.company,
              note: row.note,
            },
          },
        });
      } catch (error) {
        await releaseQuota(row.org_id).catch(() => {});
        throw error;
      }

      const result = await executeRun(runId);
      started.push({ workflow_id: trigger.workflow_id, run_id: runId, status: result.status });
    }

    return NextResponse.json({ ok: true, started });
  } catch (error) {
    return actionError(error);
  }
}

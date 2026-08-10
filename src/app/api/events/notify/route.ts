/**
 * Hasura Event Trigger handler: notifications INSERT.
 *
 * This is what makes `notify` an Event Trigger step rather than an inline HTTP
 * call. The step only records intent; delivery happens here, asynchronously,
 * and Hasura retries this endpoint on failure independently of the run. A
 * flaky Slack endpoint therefore cannot fail an otherwise-successful workflow.
 */
import { NextResponse } from "next/server";
import { parseEventRequest, actionError } from "@/lib/actions/handler";
import { adminGraphQL } from "@/lib/hasura/admin";
import { serverEnv } from "@/lib/env";
import { safeFetch } from "@/lib/security";

export const maxDuration = 30;
export const dynamic = "force-dynamic";

interface NotificationRow {
  id: string;
  org_id: string;
  channel: string;
  subject: string | null;
  body: string;
  status: string;
}

interface EventPayload {
  event: { op: string; data: { new: NotificationRow | null; old: NotificationRow | null } };
  trigger: { name: string };
}

const MARK_DELIVERED = /* GraphQL */ `
  mutation MarkNotification($id: uuid!, $set: notifications_set_input!) {
    update_notifications_by_pk(pk_columns: { id: $id }, _set: $set) {
      id
    }
  }
`;

export async function POST(request: Request) {
  try {
    const payload = await parseEventRequest<EventPayload>(request);
    const row = payload.event?.data?.new;

    if (!row) return NextResponse.json({ ok: true, skipped: "no row" });
    // Idempotency: Hasura retries deliver the same event id more than once.
    if (row.status === "delivered") {
      return NextResponse.json({ ok: true, skipped: "already delivered" });
    }

    const text = `*${row.subject ?? "Workflow notification"}*\n${row.body}`;

    try {
      if (serverEnv.slackWebhookUrl) {
        const response = await safeFetch(serverEnv.slackWebhookUrl, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text }),
          timeoutMs: 10_000,
        });
        if (!response.ok) {
          throw new Error(`Slack returned HTTP ${response.status}`);
        }
      } else {
        // No Slack webhook configured. Log and mark delivered so the demo runs
        // end-to-end; the notification row itself is the visible artifact.
        console.log(`[notify] (no SLACK_WEBHOOK_URL set) org=${row.org_id} ${text}`);
      }

      await adminGraphQL(MARK_DELIVERED, {
        id: row.id,
        set: {
          status: "delivered",
          delivered_at: new Date().toISOString(),
          error: null,
        },
      });

      return NextResponse.json({ ok: true, delivered: true });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await adminGraphQL(MARK_DELIVERED, {
        id: row.id,
        set: { status: "failed", error: message },
      });
      // Non-2xx so Hasura retries per the trigger's retry_conf.
      return NextResponse.json({ ok: false, error: message }, { status: 500 });
    }
  } catch (error) {
    return actionError(error);
  }
}

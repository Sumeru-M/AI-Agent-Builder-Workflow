/**
 * Hasura Action: saveWorkflow(workflow)
 *
 * Creates or replaces a workflow with its steps and triggers in one
 * transaction, and re-applies the privileged-type gating server-side.
 *
 * The Hasura insert/update checks on workflow_steps and workflow_triggers
 * already block an editor from adding a db_write, notify or webhook. This
 * handler repeats the check rather than relying on it, because the handler
 * writes with the admin secret — which bypasses row permissions entirely. Any
 * admin-privileged write path has to carry its own copy of the rule.
 */
import { NextResponse } from "next/server";
import { randomBytes } from "node:crypto";
import { parseActionRequest, requireUserId, actionError, HandlerError } from "@/lib/actions/handler";
import { adminGraphQL } from "@/lib/hasura/admin";
import { AuthzError, requireOrgRole, getWorkflow } from "@/lib/engine/authz";
import type { Json } from "@/lib/engine/types";

export const maxDuration = 30;
export const dynamic = "force-dynamic";

interface StepInput {
  position: number;
  type: string;
  name: string;
  config?: Record<string, Json> | null;
}

interface TriggerInput {
  type: string;
  is_active?: boolean | null;
  config?: Record<string, Json> | null;
  cron_expression?: string | null;
  watched_table?: string | null;
}

interface Input {
  workflow: {
    id?: string | null;
    org_id: string;
    name: string;
    description?: string | null;
    steps: StepInput[];
    triggers: TriggerInput[];
  };
}

const TYPE_CATALOG = /* GraphQL */ `
  query TypeCatalog {
    step_types {
      value
      privileged
    }
    trigger_types {
      value
      privileged
    }
  }
`;

const CREATE_WORKFLOW = /* GraphQL */ `
  mutation CreateWorkflow($object: workflows_insert_input!) {
    insert_workflows_one(object: $object) {
      id
    }
  }
`;

const REPLACE_WORKFLOW = /* GraphQL */ `
  mutation ReplaceWorkflow(
    $workflowId: uuid!
    $set: workflows_set_input!
    $steps: [workflow_steps_insert_input!]!
    $triggers: [workflow_triggers_insert_input!]!
  ) {
    update_workflows_by_pk(pk_columns: { id: $workflowId }, _set: $set) {
      id
    }
    delete_workflow_steps(where: { workflow_id: { _eq: $workflowId } }) {
      affected_rows
    }
    delete_workflow_triggers(where: { workflow_id: { _eq: $workflowId } }) {
      affected_rows
    }
    insert_workflow_steps(objects: $steps) {
      affected_rows
    }
    insert_workflow_triggers(objects: $triggers) {
      affected_rows
    }
  }
`;

export async function POST(request: Request) {
  try {
    const payload = await parseActionRequest<Input>(request);
    const userId = requireUserId(payload.session_variables);
    const input = payload.input?.workflow;

    if (!input?.org_id || !input?.name?.trim()) {
      throw new HandlerError("org_id and name are required");
    }

    const role = await requireOrgRole(userId, input.org_id, ["owner", "editor"]);

    const catalog = await adminGraphQL<{
      step_types: { value: string; privileged: boolean }[];
      trigger_types: { value: string; privileged: boolean }[];
    }>(TYPE_CATALOG);

    const stepTypes = new Map(catalog.step_types.map((t) => [t.value, t.privileged]));
    const triggerTypes = new Map(catalog.trigger_types.map((t) => [t.value, t.privileged]));

    // ---- Layer 2, re-applied --------------------------------------------
    for (const step of input.steps ?? []) {
      const privileged = stepTypes.get(step.type);
      if (privileged === undefined) {
        throw new HandlerError(`Unknown step type: ${step.type}`);
      }
      if (privileged && role !== "owner") {
        throw new AuthzError(
          `Only an owner can add a '${step.type}' step`,
          "privileged_step_type",
        );
      }
    }

    for (const trigger of input.triggers ?? []) {
      const privileged = triggerTypes.get(trigger.type);
      if (privileged === undefined) {
        throw new HandlerError(`Unknown trigger type: ${trigger.type}`);
      }
      if (privileged && role !== "owner") {
        throw new AuthzError(
          `Only an owner can add a '${trigger.type}' trigger`,
          "privileged_trigger_type",
        );
      }
      if (trigger.type === "scheduled" && !trigger.cron_expression?.trim()) {
        throw new HandlerError("A scheduled trigger needs a cron expression");
      }
      if (trigger.type === "database_event" && !trigger.watched_table?.trim()) {
        throw new HandlerError("A database_event trigger needs a watched table");
      }
    }

    // ---- resolve the target workflow -------------------------------------
    let workflowId = input.id ?? null;

    if (workflowId) {
      const existing = await getWorkflow(workflowId);
      // Reject an id belonging to another org even though the caller is a
      // legitimate member of the org they named.
      if (!existing || existing.org_id !== input.org_id) {
        throw new AuthzError(
          "Workflow not found, or you do not have access to it",
          "not_found",
        );
      }
    } else {
      const created = await adminGraphQL<{ insert_workflows_one: { id: string } }>(
        CREATE_WORKFLOW,
        {
          object: {
            org_id: input.org_id,
            name: input.name.trim(),
            description: input.description ?? null,
            created_by: userId,
          },
        },
      );
      workflowId = created.insert_workflows_one.id;
    }

    const steps = (input.steps ?? []).map((step, index) => ({
      workflow_id: workflowId,
      position: Number.isInteger(step.position) ? step.position : index,
      type: step.type,
      name: step.name?.trim() || `Step ${index + 1}`,
      config: step.config ?? {},
    }));

    const triggers = (input.triggers ?? []).map((trigger) => ({
      workflow_id: workflowId,
      type: trigger.type,
      is_active: trigger.is_active ?? true,
      config: trigger.config ?? {},
      cron_expression: trigger.type === "scheduled" ? trigger.cron_expression : null,
      watched_table: trigger.type === "database_event" ? trigger.watched_table : null,
      // Generated server-side. A client-supplied webhook token would let a
      // caller choose a guessable secret, or reuse one across orgs.
      webhook_secret: trigger.type === "webhook" ? randomBytes(24).toString("base64url") : null,
    }));

    await adminGraphQL(REPLACE_WORKFLOW, {
      workflowId,
      set: { name: input.name.trim(), description: input.description ?? null },
      steps,
      triggers,
    });

    return NextResponse.json({ workflow_id: workflowId });
  } catch (error) {
    return actionError(error);
  }
}

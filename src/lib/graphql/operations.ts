/**
 * GraphQL documents used by the frontend.
 *
 * Every one of these runs under a role/org-scoped Hasura permission, so none of
 * them filters by org_id in the document itself. That is deliberate: if scoping
 * lived in the query, removing a `where` clause would leak data. Instead the
 * permission layer scopes it, and an unscoped query simply returns nothing the
 * caller is not entitled to.
 */

/** Organizations the signed-in user belongs to, with their role in each. */
export const MY_ORGS = /* GraphQL */ `
  query MyOrgs {
    org_members {
      id
      role
      organization {
        id
        name
        slug
      }
    }
  }
`;

/**
 * REQUIRED QUERY: an org's workflows with their steps, triggers and most recent
 * run status.
 *
 * `runs(limit: 1, order_by: started_at desc)` gives the latest run without a
 * computed field — Hasura pushes the limit into a lateral join per workflow.
 */
export const ORG_WORKFLOWS = /* GraphQL */ `
  query OrgWorkflows($orgId: uuid!) {
    workflows(where: { org_id: { _eq: $orgId } }, order_by: { updated_at: desc }) {
      id
      name
      description
      is_active
      updated_at
      steps(order_by: { position: asc }) {
        id
        position
        type
        name
        config
      }
      triggers {
        id
        type
        is_active
        cron_expression
        watched_table
      }
      runs(limit: 1, order_by: { started_at: desc }) {
        id
        status
        trigger_type
        started_at
        finished_at
      }
    }
  }
`;

/**
 * A single workflow for the builder.
 *
 * Built per-role rather than as one constant, because `webhook_secret` is
 * readable only by `owner` (it is a bearer credential — anyone holding it can
 * start runs without signing in). Hasura removes a column a role cannot select
 * from that role's schema entirely, so asking for it as an editor or viewer is
 * a *validation* error — "field 'webhook_secret' not found" — which fails the
 * whole query, not just that field.
 *
 * A `@include(if: $isOwner)` directive does not help: validation happens
 * against the schema before directives are evaluated, so the field must be
 * absent from the document itself.
 */
export function workflowDetailQuery(isOwner: boolean): string {
  return /* GraphQL */ `
    query WorkflowDetail($id: uuid!) {
      workflows_by_pk(id: $id) {
        id
        org_id
        name
        description
        is_active
        steps(order_by: { position: asc }) {
          id
          position
          type
          name
          config
        }
        triggers {
          id
          type
          is_active
          config
          cron_expression
          watched_table
          ${isOwner ? "webhook_secret" : ""}
        }
        runs(limit: 10, order_by: { started_at: desc }) {
          id
          status
          trigger_type
          started_at
          finished_at
        }
      }
    }
  `;
}

/** Reference data for the builder's dropdowns. */
export const TYPE_CATALOG = /* GraphQL */ `
  query TypeCatalog {
    step_types(order_by: { value: asc }) {
      value
      description
      privileged
    }
    trigger_types(order_by: { value: asc }) {
      value
      description
      privileged
    }
  }
`;

/** Required aggregation, surfaced as the quota indicator. */
export const ORG_USAGE = /* GraphQL */ `
  query OrgUsage($orgId: uuid!) {
    org_usage_summary(where: { org_id: { _eq: $orgId } }) {
      org_id
      quota_limit
      quota_used
      quota_remaining
      runs_this_month
      runs_succeeded_this_month
      runs_failed_this_month
      runs_paused
      avg_run_seconds_this_month
    }
  }
`;

export const RUN_DETAIL = /* GraphQL */ `
  query RunDetail($id: uuid!) {
    workflow_runs_by_pk(id: $id) {
      id
      status
      trigger_type
      started_at
      finished_at
      error
      current_position
      workflow {
        id
        name
        org_id
      }
    }
  }
`;

/**
 * REQUIRED SUBSCRIPTION: live per-step progress for one run, including the
 * "paused, awaiting approval" state.
 *
 * Scoped by workflow_run_id only. Cross-org protection comes from the select
 * permission on step_runs, so subscribing with another org's run id yields an
 * empty stream rather than an error.
 */
export const STEP_RUNS_LIVE = /* GraphQL */ `
  subscription StepRunsLive($runId: uuid!) {
    step_runs(where: { workflow_run_id: { _eq: $runId } }, order_by: { position: asc, created_at: asc }) {
      id
      position
      type
      name
      status
      output
      error
      attempt_count
      approved_by
      approved_at
      started_at
      finished_at
    }
  }
`;

/** Live status of the run row itself, so the header reflects paused/failed. */
export const RUN_LIVE = /* GraphQL */ `
  subscription RunLive($runId: uuid!) {
    workflow_runs_by_pk(id: $runId) {
      id
      status
      error
      current_position
      started_at
      finished_at
    }
  }
`;

// --------------------------------- Actions ---------------------------------

export const TRIGGER_WORKFLOW_RUN = /* GraphQL */ `
  mutation TriggerWorkflowRun($workflowId: uuid!, $input: jsonb) {
    triggerWorkflowRun(workflow_id: $workflowId, input: $input) {
      workflow_run_id
      status
      message
    }
  }
`;

export const APPROVE_STEP = /* GraphQL */ `
  mutation ApproveStep($stepRunId: uuid!, $decision: String!, $comment: String) {
    approveStep(step_run_id: $stepRunId, decision: $decision, comment: $comment) {
      workflow_run_id
      step_run_id
      status
      message
    }
  }
`;

export const SAVE_WORKFLOW = /* GraphQL */ `
  mutation SaveWorkflow($workflow: WorkflowInput!) {
    saveWorkflow(workflow: $workflow) {
      workflow_id
    }
  }
`;

/** Demonstrates the database_event trigger: inserting a lead starts a run. */
export const INSERT_LEAD = /* GraphQL */ `
  mutation InsertLead($object: leads_insert_input!) {
    insert_leads_one(object: $object) {
      id
      email
    }
  }
`;

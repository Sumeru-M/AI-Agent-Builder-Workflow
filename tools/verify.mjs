#!/usr/bin/env node
/**
 * Verifies both permission layers against the running stack.
 *
 * This exercises the boundary at the API level rather than through the UI, so a
 * pass means the enforcement is real and not merely a hidden button. Run after
 * `node tools/seed.mjs`.
 *
 *   node tools/verify.mjs
 */

const AUTH_URL = process.env.NHOST_AUTH_URL || "https://local.auth.local.nhost.run/v1";
const GRAPHQL_URL =
  process.env.NHOST_GRAPHQL_URL || "https://local.hasura.local.nhost.run/v1/graphql";
const ADMIN_SECRET = process.env.HASURA_GRAPHQL_ADMIN_SECRET || "nhost-admin-secret";
const PASSWORD = "Password123!";

let passed = 0;
let failed = 0;

function check(name, condition, detail = "") {
  if (condition) {
    passed++;
    console.log(`  \x1b[32mPASS\x1b[0m  ${name}`);
  } else {
    failed++;
    console.log(`  \x1b[31mFAIL\x1b[0m  ${name}${detail ? `\n          ${detail}` : ""}`);
  }
}

async function signIn(email) {
  const response = await fetch(`${AUTH_URL}/signin/email-password`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password: PASSWORD }),
  });
  if (!response.ok) throw new Error(`Cannot sign in ${email}`);
  const body = await response.json();
  return body.session.accessToken;
}

/** Runs an operation as a user, asserting a specific Hasura role. */
async function asUser(token, role, query, variables = {}) {
  const response = await fetch(GRAPHQL_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
      "x-hasura-role": role,
    },
    body: JSON.stringify({ query, variables }),
  });
  return response.json();
}

async function asAdmin(query, variables = {}) {
  const response = await fetch(GRAPHQL_URL, {
    method: "POST",
    headers: { "content-type": "application/json", "x-hasura-admin-secret": ADMIN_SECRET },
    body: JSON.stringify({ query, variables }),
  });
  return response.json();
}

const errText = (r) => (r.errors ?? []).map((e) => e.message).join("; ");

async function main() {
  console.log(`Verifying against ${GRAPHQL_URL}\n`);

  const ids = await asAdmin(/* GraphQL */ `
    query {
      organizations(order_by: { slug: asc }) {
        id
        slug
      }
      workflows(order_by: { name: asc }) {
        id
        name
        org_id
      }
    }
  `);
  const orgA = ids.data.organizations.find((o) => o.slug === "acme-robotics");
  const orgB = ids.data.organizations.find((o) => o.slug === "globex-health");
  const wfA = ids.data.workflows.find((w) => w.org_id === orgA.id);
  const wfB = ids.data.workflows.find((w) => w.org_id === orgB.id);

  const ownerA = await signIn("owner-a@demo.test");
  const editorA = await signIn("editor-a@demo.test");
  const viewerA = await signIn("viewer-a@demo.test");
  const ownerB = await signIn("owner-b@demo.test");

  // =====================================================================
  console.log("Layer 1 — org scoping (cross-tenant isolation)");
  // =====================================================================

  const Q_WF = /* GraphQL */ `
    query ($id: uuid!) {
      workflows_by_pk(id: $id) {
        id
        name
      }
    }
  `;

  let r = await asUser(ownerA, "owner", Q_WF, { id: wfA.id });
  check("Org A owner reads their own workflow", r.data?.workflows_by_pk?.id === wfA.id, errText(r));

  // The headline check: a legitimate owner of another org, guessing a valid ID.
  r = await asUser(ownerB, "owner", Q_WF, { id: wfA.id });
  check(
    "Org B owner CANNOT read Org A's workflow by direct ID",
    r.data?.workflows_by_pk === null,
    `got ${JSON.stringify(r.data ?? r.errors)}`,
  );

  r = await asUser(ownerA, "owner", Q_WF, { id: wfB.id });
  check(
    "Org A owner CANNOT read Org B's workflow by direct ID",
    r.data?.workflows_by_pk === null,
    `got ${JSON.stringify(r.data ?? r.errors)}`,
  );

  // Role forgery: viewerA asserts `owner`. Allowed by the JWT, but must resolve
  // against org_members and therefore see nothing an owner would see.
  r = await asUser(viewerA, "owner", /* GraphQL */ `
    query {
      organizations {
        id
      }
    }
  `);
  check(
    "Viewer asserting x-hasura-role: owner resolves to zero orgs",
    (r.data?.organizations?.length ?? -1) === 0,
    `got ${JSON.stringify(r.data ?? r.errors)}`,
  );

  r = await asUser(viewerA, "viewer", /* GraphQL */ `
    query {
      organizations {
        id
      }
    }
  `);
  const viewerOrgs = r.data?.organizations ?? [];
  check(
    "...but the same user as `viewer` sees exactly their own org",
    viewerOrgs.length === 1 && viewerOrgs[0].id === orgA.id,
    `saw ${JSON.stringify(viewerOrgs)} ${errText(r)}`,
  );

  // Asserts the invariant, not a count. An earlier version required exactly one
  // workflow, which failed as soon as someone created a second one through the
  // UI — reporting a broken isolation boundary when nothing was wrong. What
  // matters is that every row returned belongs to the caller's org and that
  // Org A's workflow is absent, however many exist.
  r = await asUser(ownerB, "owner", /* GraphQL */ `
    query {
      workflows {
        id
        org_id
      }
    }
  `);
  const visibleToB = r.data?.workflows ?? [];
  check(
    "Org B owner listing workflows sees only Org B's",
    visibleToB.length > 0 &&
      visibleToB.every((w) => w.org_id === orgB.id) &&
      !visibleToB.some((w) => w.id === wfA.id),
    `saw ${visibleToB.length}: ${JSON.stringify(visibleToB)}`,
  );

  // =====================================================================
  console.log("\nLayer 1 — run state is not client-writable");
  // =====================================================================

  r = await asUser(ownerA, "owner", /* GraphQL */ `
    mutation ($id: uuid!) {
      insert_workflow_runs_one(object: { workflow_id: $id, org_id: $org, trigger_type: "manual" }) {
        id
      }
    }
  `, { id: wfA.id });
  check(
    "Even an owner cannot INSERT a workflow_run directly (bypassing quota)",
    Boolean(r.errors),
    "expected a permission error",
  );

  r = await asUser(ownerA, "owner", /* GraphQL */ `
    mutation {
      update_step_runs(where: {}, _set: { status: "succeeded" }) {
        affected_rows
      }
    }
  `);
  check(
    "Even an owner cannot UPDATE step_runs directly (bypassing approval)",
    Boolean(r.errors),
    "expected a permission error",
  );

  // =====================================================================
  console.log("\nLayer 2 — privileged step and trigger types");
  // =====================================================================

  const INSERT_STEP = /* GraphQL */ `
    mutation ($object: workflow_steps_insert_input!) {
      insert_workflow_steps_one(object: $object) {
        id
      }
    }
  `;

  r = await asUser(editorA, "editor", INSERT_STEP, {
    object: { workflow_id: wfA.id, position: 90, type: "db_write", name: "editor db_write", config: {} },
  });
  check("Editor CANNOT add a db_write step", Boolean(r.errors), "expected a permission error");

  r = await asUser(editorA, "editor", INSERT_STEP, {
    object: { workflow_id: wfA.id, position: 91, type: "notify", name: "editor notify", config: {} },
  });
  check("Editor CANNOT add a notify step", Boolean(r.errors), "expected a permission error");

  r = await asUser(editorA, "editor", INSERT_STEP, {
    object: { workflow_id: wfA.id, position: 92, type: "llm_call", name: "editor llm", config: {} },
  });
  const editorStepId = r.data?.insert_workflow_steps_one?.id;
  check("Editor CAN add a non-privileged llm_call step", Boolean(editorStepId), errText(r));

  // The edit-after-create bypass: create something allowed, then convert it.
  if (editorStepId) {
    r = await asUser(editorA, "editor", /* GraphQL */ `
      mutation ($id: uuid!) {
        update_workflow_steps_by_pk(pk_columns: { id: $id }, _set: { type: "db_write" }) {
          id
        }
      }
    `, { id: editorStepId });
    check(
      "Editor CANNOT convert an existing step to db_write",
      Boolean(r.errors) || r.data?.update_workflow_steps_by_pk === null,
      `got ${JSON.stringify(r.data ?? r.errors)}`,
    );
    await asAdmin(
      /* GraphQL */ `
        mutation ($id: uuid!) {
          delete_workflow_steps_by_pk(id: $id) {
            id
          }
        }
      `,
      { id: editorStepId },
    );
  }

  r = await asUser(ownerA, "owner", INSERT_STEP, {
    object: { workflow_id: wfA.id, position: 93, type: "db_write", name: "owner db_write", config: {} },
  });
  const ownerStepId = r.data?.insert_workflow_steps_one?.id;
  check("Owner CAN add a db_write step", Boolean(ownerStepId), errText(r));
  if (ownerStepId) {
    await asAdmin(
      /* GraphQL */ `
        mutation ($id: uuid!) {
          delete_workflow_steps_by_pk(id: $id) {
            id
          }
        }
      `,
      { id: ownerStepId },
    );
  }

  r = await asUser(editorA, "editor", /* GraphQL */ `
    mutation ($id: uuid!) {
      insert_workflow_triggers_one(
        object: { workflow_id: $id, type: "webhook", webhook_secret: "editor-chosen-secret-value" }
      ) {
        id
      }
    }
  `, { id: wfA.id });
  check("Editor CANNOT create a webhook trigger", Boolean(r.errors), "expected a permission error");

  // Bearer credential must not leak to lower roles.
  r = await asUser(editorA, "editor", /* GraphQL */ `
    query {
      workflow_triggers {
        webhook_secret
      }
    }
  `);
  check("Editor CANNOT read webhook_secret", Boolean(r.errors), "expected a field-permission error");

  r = await asUser(ownerA, "owner", /* GraphQL */ `
    query {
      workflow_triggers(where: { type: { _eq: "webhook" } }) {
        webhook_secret
      }
    }
  `);
  check("Owner CAN read webhook_secret", Boolean(r.data?.workflow_triggers?.[0]?.webhook_secret), errText(r));

  // =====================================================================
  console.log("\nLayer 2 — Action handler checks");
  // =====================================================================

  const TRIGGER = /* GraphQL */ `
    mutation ($id: uuid!) {
      triggerWorkflowRun(workflow_id: $id, input: { text: "Production database is down right now." }) {
        workflow_run_id
        status
      }
    }
  `;

  r = await asUser(viewerA, "viewer", TRIGGER, { id: wfA.id });
  check("Viewer CANNOT call triggerWorkflowRun", Boolean(r.errors), "expected the action to be denied");

  // The important one: a real owner, a real workflow — just not theirs.
  r = await asUser(ownerB, "owner", TRIGGER, { id: wfA.id });
  check(
    "Org B owner CANNOT trigger Org A's workflow by ID",
    Boolean(r.errors),
    `got ${JSON.stringify(r.data ?? r.errors)}`,
  );

  r = await asUser(ownerA, "owner", TRIGGER, { id: wfA.id });
  const runId = r.data?.triggerWorkflowRun?.workflow_run_id;
  check("Org A owner CAN trigger their own workflow", Boolean(runId), errText(r));

  if (runId) {
    check(
      "Run pauses at the approval gate",
      r.data.triggerWorkflowRun.status === "paused",
      `status was ${r.data.triggerWorkflowRun.status}`,
    );

    const gate = await asAdmin(
      /* GraphQL */ `
        query ($runId: uuid!) {
          step_runs(where: { workflow_run_id: { _eq: $runId } }, order_by: { position: asc }) {
            id
            position
            type
            status
          }
        }
      `,
      { runId },
    );
    const gateStep = gate.data.step_runs.find((s) => s.status === "awaiting_approval");
    check("A step_run is awaiting_approval", Boolean(gateStep), JSON.stringify(gate.data.step_runs));

    r = await asUser(ownerB, "owner", /* GraphQL */ `
      query ($id: uuid!) {
        workflow_runs_by_pk(id: $id) {
          id
        }
      }
    `, { id: runId });
    check("Org B owner CANNOT see Org A's run", r.data?.workflow_runs_by_pk === null, errText(r));

    if (gateStep) {
      const APPROVE = /* GraphQL */ `
        mutation ($id: uuid!, $d: String!) {
          approveStep(step_run_id: $id, decision: $d) {
            status
          }
        }
      `;

      r = await asUser(ownerB, "owner", APPROVE, { id: gateStep.id, d: "approve" });
      check("Org B owner CANNOT approve Org A's gate", Boolean(r.errors), `got ${JSON.stringify(r.data ?? r.errors)}`);

      r = await asUser(viewerA, "viewer", APPROVE, { id: gateStep.id, d: "approve" });
      check("Viewer CANNOT approve the gate", Boolean(r.errors), `got ${JSON.stringify(r.data ?? r.errors)}`);

      r = await asUser(editorA, "editor", APPROVE, { id: gateStep.id, d: "approve" });
      check("Org A editor CAN approve and resume the run", !r.errors, errText(r));

      r = await asUser(editorA, "editor", APPROVE, { id: gateStep.id, d: "approve" });
      check("Approving the same gate twice is rejected", Boolean(r.errors), "expected a not_awaiting error");

      const final = await asAdmin(
        /* GraphQL */ `
          query ($runId: uuid!) {
            workflow_runs_by_pk(id: $runId) {
              status
            }
            step_runs(where: { workflow_run_id: { _eq: $runId } }, order_by: { position: asc }) {
              position
              type
              status
              attempt_count
            }
          }
        `,
        { runId },
      );
      const status = final.data.workflow_runs_by_pk.status;
      check(
        "Run reaches a terminal state after approval",
        ["succeeded", "failed"].includes(status),
        `status was ${status}; steps: ${JSON.stringify(final.data.step_runs)}`,
      );
      console.log(
        `        steps: ${final.data.step_runs.map((s) => `${s.position}:${s.type}=${s.status}`).join("  ")}`,
      );
    }
  }

  // =====================================================================
  console.log("\nQuota");
  // =====================================================================

  const usage = await asUser(ownerA, "owner", /* GraphQL */ `
    query {
      org_usage_summary {
        quota_used
        quota_limit
        quota_remaining
        runs_this_month
      }
    }
  `);
  const row = usage.data?.org_usage_summary?.[0];
  check("Aggregation view is readable and reflects runs", Boolean(row && row.quota_used > 0), JSON.stringify(usage.data ?? usage.errors));

  r = await asUser(ownerA, "owner", /* GraphQL */ `
    mutation ($id: uuid!) {
      update_organizations_by_pk(pk_columns: { id: $id }, _set: { quota_limit: 999999 }) {
        id
      }
    }
  `, { id: orgA.id });
  check("Owner CANNOT raise their own quota_limit", Boolean(r.errors), "expected a permission error");

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error("\nVerification error:", error.message);
  process.exit(1);
});

#!/usr/bin/env node
/**
 * Seeds the two organizations, their users, and a demo workflow.
 *
 * Deliberately NOT a SQL seed file: users must be created through Nhost Auth so
 * they get proper password hashes and refresh tokens. Inserting rows into
 * auth.users directly produces accounts that cannot sign in.
 *
 * Idempotent — safe to re-run. Existing users are signed in rather than
 * recreated, and the demo workflows are replaced.
 *
 * Usage:
 *   node tools/seed.mjs
 *
 * Reads NHOST_AUTH_URL / NHOST_GRAPHQL_URL / HASURA_GRAPHQL_ADMIN_SECRET,
 * defaulting to the local CLI stack.
 */

const AUTH_URL = process.env.NHOST_AUTH_URL || "https://local.auth.local.nhost.run/v1";
const GRAPHQL_URL =
  process.env.NHOST_GRAPHQL_URL || "https://local.hasura.local.nhost.run/v1/graphql";
const ADMIN_SECRET = process.env.HASURA_GRAPHQL_ADMIN_SECRET || "nhost-admin-secret";

const PASSWORD = "Password123!";
const ALLOWED_ROLES = ["user", "me", "owner", "editor", "viewer"];

// Display names avoid parentheses: Nhost Auth validates displayName against
// ^[\p{L}\p{N}\p{S} ,.'-]+$ , which excludes brackets.
const USERS = [
  { key: "ownerA", email: "owner-a@demo.test", name: "Ana Owner - Org A" },
  { key: "editorA", email: "editor-a@demo.test", name: "Eli Editor - Org A" },
  { key: "viewerA", email: "viewer-a@demo.test", name: "Vic Viewer - Org A" },
  { key: "ownerB", email: "owner-b@demo.test", name: "Ben Owner - Org B" },
];

async function adminGql(query, variables = {}) {
  const response = await fetch(GRAPHQL_URL, {
    method: "POST",
    headers: { "content-type": "application/json", "x-hasura-admin-secret": ADMIN_SECRET },
    body: JSON.stringify({ query, variables }),
  });
  const payload = await response.json();
  if (payload.errors) {
    throw new Error(`GraphQL: ${payload.errors.map((e) => e.message).join("; ")}`);
  }
  return payload.data;
}

async function ensureUser({ email, name }) {
  // Try signup first; fall back to signin when the account already exists.
  let response = await fetch(`${AUTH_URL}/signup/email-password`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      email,
      password: PASSWORD,
      options: { displayName: name, allowedRoles: ALLOWED_ROLES, defaultRole: "user" },
    }),
  });

  if (response.ok) {
    const body = await response.json();
    const id = body?.session?.user?.id;
    if (id) {
      console.log(`  created ${email}`);
      return id;
    }
  } else {
    // Surface the real reason. Falling straight through to signin would report
    // "incorrect password" for what is actually a validation error.
    const body = await response.json().catch(() => ({}));
    if (body?.error && body.error !== "email-already-in-use") {
      console.warn(`  signup for ${email} returned ${body.error}: ${body.reason ?? ""}`);
    }
  }

  response = await fetch(`${AUTH_URL}/signin/email-password`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password: PASSWORD }),
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Could not create or sign in ${email}: HTTP ${response.status} ${text}`);
  }

  const body = await response.json();
  const id = body?.session?.user?.id;
  if (!id) throw new Error(`No user id returned for ${email}`);
  console.log(`  reused  ${email}`);
  return id;
}

const UPSERT_ORG = /* GraphQL */ `
  mutation UpsertOrg($object: organizations_insert_input!) {
    insert_organizations_one(
      object: $object
      on_conflict: { constraint: organizations_slug_key, update_columns: [name, quota_limit] }
    ) {
      id
      name
      slug
    }
  }
`;

const UPSERT_MEMBER = /* GraphQL */ `
  mutation UpsertMember($object: org_members_insert_input!) {
    insert_org_members_one(
      object: $object
      on_conflict: { constraint: org_members_org_id_user_id_key, update_columns: [role] }
    ) {
      id
    }
  }
`;

const DELETE_WORKFLOW_BY_NAME = /* GraphQL */ `
  mutation DeleteWorkflowByName($orgId: uuid!, $name: String!) {
    delete_workflows(where: { org_id: { _eq: $orgId }, name: { _eq: $name } }) {
      affected_rows
    }
  }
`;

const CREATE_WORKFLOW = /* GraphQL */ `
  mutation CreateWorkflow($object: workflows_insert_input!) {
    insert_workflows_one(object: $object) {
      id
      name
    }
  }
`;

/**
 * The Final Task workflow.
 *
 * Order matters: the conditional_branch reads the llm_call's output and decides
 * whether the approval gate is reached at all, so an URGENT classification
 * pauses the run and a NORMAL one skips straight past it.
 */
function demoSteps() {
  return [
    {
      position: 0,
      type: "llm_call",
      name: "Classify urgency",
      config: {
        system:
          "You are a triage assistant. Answer with exactly one word and nothing else.",
        prompt:
          "Classify the urgency of this incident report as exactly one word, either URGENT or NORMAL.\n\nReport: {{ input.text }}",
        // Sized for the model, not the answer. Current Gemini models are
        // thinking models and consume output budget on internal reasoning
        // before emitting text; a budget of ~16 returns no text at all.
        // thinking_budget: 0 keeps the reply immediate and deterministic.
        max_output_tokens: 256,
        thinking_budget: 0,
      },
    },
    {
      position: 1,
      type: "conditional_branch",
      name: "Urgent?",
      config: {
        source: "last.text",
        operator: "contains",
        value: "URGENT",
        // Urgent  -> fall through to the approval gate.
        on_true: "continue",
        // Normal  -> skip the gate and go straight to the HTTP enrichment.
        on_false: "skip_next",
      },
    },
    {
      position: 2,
      type: "approval_gate",
      name: "Human sign-off",
      config: {
        required_role: "any",
        instructions:
          "The classifier flagged this incident as urgent. Approve to page the on-call service.",
      },
    },
    {
      position: 3,
      type: "http_request",
      name: "Fetch incident context",
      config: {
        method: "GET",
        // Deliberately not httpbin.org: it returns 503 under load often enough
        // to break a live demo. The GitHub API is stable and needs no auth
        // (60 requests/hour per IP unauthenticated, ample for a walkthrough).
        url: "https://api.github.com/repos/nhost/nhost",
        retry_attempts: 2,
      },
    },
    {
      position: 4,
      type: "notify",
      name: "Alert the channel",
      config: {
        channel: "slack",
        subject: "Incident triaged",
        body: "Classification: {{ steps.Classify urgency.text }}",
      },
    },
    {
      position: 5,
      type: "db_write",
      name: "Persist classification",
      config: { key: "classification", value: "{{ steps.Classify urgency.text }}" },
    },
  ];
}

async function seedWorkflow(orgId, createdBy, name, description, steps, triggers) {
  await adminGql(DELETE_WORKFLOW_BY_NAME, { orgId, name });
  const data = await adminGql(CREATE_WORKFLOW, {
    object: {
      org_id: orgId,
      name,
      description,
      created_by: createdBy,
      steps: { data: steps },
      triggers: { data: triggers },
    },
  });
  return data.insert_workflows_one;
}

async function main() {
  console.log(`Seeding against ${GRAPHQL_URL}\n`);

  console.log("Users:");
  const userIds = {};
  for (const user of USERS) {
    userIds[user.key] = await ensureUser(user);
  }

  console.log("\nOrganizations:");
  const orgA = (
    await adminGql(UPSERT_ORG, {
      object: { name: "Acme Robotics", slug: "acme-robotics", quota_limit: 100 },
    })
  ).insert_organizations_one;
  const orgB = (
    await adminGql(UPSERT_ORG, {
      object: { name: "Globex Health", slug: "globex-health", quota_limit: 100 },
    })
  ).insert_organizations_one;
  console.log(`  ${orgA.name} (${orgA.id})`);
  console.log(`  ${orgB.name} (${orgB.id})`);

  console.log("\nMemberships:");
  const memberships = [
    [orgA.id, userIds.ownerA, "owner"],
    [orgA.id, userIds.editorA, "editor"],
    [orgA.id, userIds.viewerA, "viewer"],
    [orgB.id, userIds.ownerB, "owner"],
  ];
  for (const [org_id, user_id, role] of memberships) {
    await adminGql(UPSERT_MEMBER, { object: { org_id, user_id, role } });
  }
  console.log(`  ${memberships.length} memberships`);

  console.log("\nWorkflows:");
  const incident = await seedWorkflow(
    orgA.id,
    userIds.ownerA,
    "Incident triage",
    "Classifies an incident with an LLM, branches on the result, pauses for human sign-off, enriches over HTTP, then alerts and records the outcome.",
    demoSteps(),
    [
      { type: "manual", is_active: true },
      {
        type: "webhook",
        is_active: true,
        webhook_secret: "demo-webhook-token-org-a-0123456789",
      },
      { type: "database_event", is_active: true, watched_table: "leads" },
    ],
  );
  console.log(`  Org A: ${incident.name} (${incident.id})`);

  // Org B gets its own workflow so cross-org isolation can be demonstrated in
  // both directions rather than only "B cannot see A".
  const orgBWorkflow = await seedWorkflow(
    orgB.id,
    userIds.ownerB,
    "Patient intake summary",
    "Org B's private workflow. Org A users must not be able to see or run this.",
    [
      {
        position: 0,
        type: "llm_call",
        name: "Summarise intake",
        config: { prompt: "Summarise this patient intake note: {{ input.text }}" },
      },
    ],
    [{ type: "manual", is_active: true }],
  );
  console.log(`  Org B: ${orgBWorkflow.name} (${orgBWorkflow.id})`);

  console.log(`
─────────────────────────────────────────────────────────────
Demo accounts (password: ${PASSWORD})

  owner-a@demo.test    owner  in Acme Robotics
  editor-a@demo.test   editor in Acme Robotics
  viewer-a@demo.test   viewer in Acme Robotics
  owner-b@demo.test    owner  in Globex Health

Cross-org isolation check — sign in as owner-b@demo.test and open:
  /workflows/${incident.id}
  Expected: "Workflow not found, or you do not have access to it."

Webhook trigger for Org A's workflow:
  token: demo-webhook-token-org-a-0123456789
─────────────────────────────────────────────────────────────`);
}

main().catch((error) => {
  console.error("\nSeed failed:", error.message);
  process.exit(1);
});

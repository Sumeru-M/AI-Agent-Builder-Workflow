# AI Agent Workflow Builder

A multi-tenant workflow engine — a small n8n for chaining AI agent steps — built on
**Nhost** (Postgres + Hasura + Auth), **Hasura GraphQL** and **Next.js**.

Users inside an organization compose workflows from six step types, start them four
different ways, and every action is checked against **two independent permission
layers**.

---

## Contents

- [Architecture](#architecture)
- [Local setup](#local-setup)
- [Demo accounts](#demo-accounts)
- [The Final Task walkthrough](#the-final-task-walkthrough)
- [Deploying](#deploying)
- [Environment variables](#environment-variables)
- [Project layout](#project-layout)

---

## Architecture

```
┌────────────────┐   GraphQL (JWT, role = org role)   ┌──────────────────────┐
│  Next.js app   │ ─────────────────────────────────► │  Hasura / Postgres   │
│  (Vercel)      │ ◄───── subscriptions (graphql-ws) ─┤  (Nhost)             │
└───────┬────────┘                                    └───────┬──────────────┘
        │                                                     │
        │  Action handlers, Event Trigger + cron targets      │
        │  /api/actions/*   /api/events/*                     │
        └◄────────────────────────────────────────────────────┘
                     Hasura calls back into the app
```

Handlers run as Next.js route handlers in the same deployment as the frontend, so
there is a single deploy target and one log stream. Hasura reaches them via
`WORKFLOW_HANDLER_BASE_URL`, which means the same metadata works locally and in the
cloud with no edits.

**Step types** — `llm_call` (Gemini), `http_request`, `db_write`, `notify`
(delivered by a Hasura Event Trigger), `conditional_branch`, `approval_gate`.

**Trigger types** — `manual`, `webhook` (a Hasura Action exposed to the `public`
role), `scheduled` (a Hasura cron trigger dispatches to the app every minute), and
`database_event` (a Hasura Event Trigger on `leads`).

For the reasoning behind the schema, the two permission layers and the
pause/resume mechanism, see **[WRITEUP.md](WRITEUP.md)**.

---

## Local setup

**Prerequisites:** Node 20+, Docker Desktop running, and the
[Nhost CLI](https://docs.nhost.io/platform/cli).

```bash
npm install
```

Start the backend. On first run this pulls several Docker images and takes a few
minutes:

```bash
npx nhost up
```

This applies `nhost/migrations` and `nhost/metadata`, so the schema, both
permission layers, the Actions, the Event Triggers and the cron trigger are all
live. Local URLs:

| Service | URL |
| --- | --- |
| Hasura console | https://local.hasura.local.nhost.run/console |
| GraphQL | https://local.hasura.local.nhost.run/v1/graphql |
| Auth | https://local.auth.local.nhost.run/v1 |

Copy the environment file — the committed defaults already match the local stack:

```bash
cp .env.example .env.local
```

Seed the two organizations, their users and the demo workflow:

```bash
node tools/seed.mjs
```

Run the app:

```bash
npm run dev
```

Open http://localhost:3000.

> **Why `host.docker.internal`?** Hasura runs inside Docker, so `localhost:3000`
> would resolve to the Hasura container. `.secrets` sets
> `WORKFLOW_HANDLER_BASE_URL=http://host.docker.internal:3000` so the container
> can reach the Next.js dev server on your machine.

### LLM key (optional but recommended)

`llm_call` steps call **Gemini**. Get a free key at
[Google AI Studio](https://aistudio.google.com/apikey) and set `GEMINI_API_KEY` in
`.env.local`.

**Without a key the app still works.** `llm_call` returns a clearly-labelled stub
after an artificial ~1.2 second delay, and the output carries `"stubbed": true`
so a stubbed run is never mistaken for a real one.

The stub deliberately does **not** echo the prompt. An echo would trivially
satisfy the downstream `conditional_branch` test (`contains "URGENT"`), so the
branch would match the *instructions* rather than any classification — a demo
that looks like it passes while testing nothing. Instead, when a prompt offers
exactly two ALL-CAPS labels, the stub picks between them with a keyword
heuristic over the incident text. The branch therefore still responds to input:

| Input | Stub output | Path taken |
| --- | --- | --- |
| "Production database is down right now." | `URGENT` | pauses at the approval gate |
| "Customer asked a question about pricing tiers." | `NORMAL` | skips the gate, runs to completion |

A step can also set `"stub_response": "..."` in its config to pin the fallback
exactly. With a real key, none of this applies — the branch reads Gemini's
actual output.

---

## Demo accounts

All use the password **`Password123!`**.

| Email | Organization | Role |
| --- | --- | --- |
| `owner-a@demo.test` | Acme Robotics (Org A) | `owner` |
| `editor-a@demo.test` | Acme Robotics (Org A) | `editor` |
| `viewer-a@demo.test` | Acme Robotics (Org A) | `viewer` |
| `owner-b@demo.test` | Globex Health (Org B) | `owner` |

---

## The Final Task walkthrough

The seeded **Incident triage** workflow in Org A exercises the whole system:

| # | Step | Type |
| --- | --- | --- |
| 1 | Classify urgency | `llm_call` |
| 2 | Urgent? | `conditional_branch` |
| 3 | Human sign-off | `approval_gate` |
| 4 | Fetch incident context | `http_request` |
| 5 | Alert the channel | `notify` |
| 6 | Persist classification | `db_write` |

**1 — Two organizations, separate users and roles.** Sign in as any account above;
the org switcher shows only the orgs you belong to, with your role beside it.

**2 — Org A owner builds a workflow.** Open *Incident triage* → **Edit**. It has an
`llm_call`, an `http_request` and a `conditional_branch` that reads the LLM's own
output (`source: last.text`, `operator: contains`, `value: URGENT`). Urgent reports
fall through to the approval gate; normal ones skip it (`on_false: skip_next`).

**3 — Started two ways.**
- *Manually*: press **Run now**. The seeded input is an urgent incident.
- *By webhook*: no sign-in required —
  ```bash
  curl -X POST https://local.hasura.local.nhost.run/v1/graphql \
    -H 'content-type: application/json' \
    -d '{"query":"mutation($t:String!,$p:jsonb){startWorkflowByWebhook(token:$t,payload:$p){workflow_run_id status}}",
         "variables":{"t":"demo-webhook-token-org-a-0123456789",
                      "p":{"text":"Production database is down right now."}}}'
  ```
- *By database event*: in the builder, press **Insert a demo lead**. The Event
  Trigger on `leads` starts a run with no button click.

**4 — The run pauses at the approval gate.** Only an `owner` or `editor` of Org A
sees Approve/Reject. Signed in as `viewer-a@demo.test` the controls are replaced
with an explanation — and the underlying Action rejects a viewer regardless of what
the UI shows.

**5 — Live status, no refresh.** The run page subscribes to `step_runs` filtered by
`workflow_run_id`. Steps flip pending → running → succeeded as they execute, retries
show an attempt counter, and the paused state renders as
*"paused · awaiting approval"*. Approving resumes the run in the same stream.

**6 — Cross-org isolation.** Sign in as `owner-b@demo.test` and paste Org A's
workflow or run ID into the URL directly. You get *"not found, or you do not have
access to it"* — the same message for a nonexistent ID and a forbidden one, so the
endpoint cannot be used to enumerate another org's IDs. `tools/seed.mjs` prints the
exact URL to try.

### Verifying it at the API level

A hidden button proves nothing. `tools/verify.mjs` exercises both permission
layers directly against the GraphQL API — signing in as each demo user and
asserting what they can and cannot do:

```bash
npm run verify
```

29 checks, including the ones that matter most:

```
Layer 1 — org scoping (cross-tenant isolation)
  PASS  Org B owner CANNOT read Org A's workflow by direct ID
  PASS  Viewer asserting x-hasura-role: owner resolves to zero orgs
Layer 1 — run state is not client-writable
  PASS  Even an owner cannot INSERT a workflow_run directly (bypassing quota)
  PASS  Even an owner cannot UPDATE step_runs directly (bypassing approval)
Layer 2 — privileged step and trigger types
  PASS  Editor CANNOT add a db_write step
  PASS  Editor CANNOT convert an existing step to db_write
  PASS  Editor CANNOT read webhook_secret
Layer 2 — Action handler checks
  PASS  Org B owner CANNOT trigger Org A's workflow by ID
  PASS  Org B owner CANNOT approve Org A's gate
  PASS  Approving the same gate twice is rejected
Quota
  PASS  Owner CANNOT raise their own quota_limit
```

The suite requires the dev server to be running, since the Action handlers live
in it. See also [WRITEUP.md](WRITEUP.md#verifying-isolation) for the raw curl
equivalent.

---

## Deploying

Deployment is two independent pieces. **Deploy Nhost first** — you need its
subdomain before the app can be configured, and the app's URL before Hasura can
call back into it.

### 1. Nhost Cloud (backend)

1. Create a free project at [app.nhost.io](https://app.nhost.io). Note the
   **subdomain** and **region**.
2. Connect this GitHub repo to the project (**Settings → Git**). Nhost deploys
   `nhost/migrations` and `nhost/metadata` on every push to the connected branch.
3. Set the project secrets (**Settings → Secrets**) — these are what
   `nhost/nhost.toml` interpolates:

   | Secret | Value |
   | --- | --- |
   | `WORKFLOW_HANDLER_BASE_URL` | your Vercel URL, e.g. `https://your-app.vercel.app` |
   | `WORKFLOW_ACTION_SECRET` | `openssl rand -base64 32` |
   | `WORKFLOW_WEBHOOK_SECRET` | `openssl rand -base64 32` |

   Set `WORKFLOW_HANDLER_BASE_URL` to a placeholder for now and correct it after
   step 2 below, then redeploy the backend.

### 2. Vercel (frontend + handlers)

1. Import the repo at [vercel.com/new](https://vercel.com/new). It is a standard
   Next.js app at the repo root — no root-directory or build-command overrides.
2. Add the environment variables from
   [Environment variables](#environment-variables). `WORKFLOW_ACTION_SECRET` and
   `WORKFLOW_WEBHOOK_SECRET` **must match** the Nhost secrets exactly, or Hasura's
   calls into the app are rejected with 401.
3. Deploy, then put the resulting URL into Nhost's `WORKFLOW_HANDLER_BASE_URL` and
   redeploy the Nhost project.

### 3. Seed the cloud database

```bash
NHOST_AUTH_URL=https://<subdomain>.auth.<region>.nhost.run/v1 \
NHOST_GRAPHQL_URL=https://<subdomain>.hasura.<region>.nhost.run/v1/graphql \
HASURA_GRAPHQL_ADMIN_SECRET=<your cloud admin secret> \
node tools/seed.mjs
```

Finally set `clientUrl` in `nhost/nhost.toml` (`[auth.redirections]`) to your
Vercel URL and push, so auth redirects land on the deployed app.

---

## Environment variables

See [`.env.example`](.env.example) for the annotated list. Summary:

| Variable | Where | Required | Purpose |
| --- | --- | --- | --- |
| `NEXT_PUBLIC_NHOST_SUBDOMAIN` | Vercel | yes | Nhost project subdomain |
| `NEXT_PUBLIC_NHOST_REGION` | Vercel | yes | Nhost project region |
| `NHOST_GRAPHQL_URL` | Vercel | yes | GraphQL endpoint for handlers |
| `HASURA_GRAPHQL_ADMIN_SECRET` | Vercel | yes | Admin access for handlers — server only |
| `WORKFLOW_ACTION_SECRET` | Vercel **and** Nhost | yes | Shared secret on Action calls |
| `WORKFLOW_WEBHOOK_SECRET` | Vercel **and** Nhost | yes | Shared secret on Event/cron calls |
| `WORKFLOW_HANDLER_BASE_URL` | Nhost | yes | Where Hasura reaches the handlers |
| `GEMINI_API_KEY` | Vercel | no | Real LLM calls; stubbed when absent |
| `SLACK_WEBHOOK_URL` | Vercel | no | Real Slack delivery for `notify` |

---

## Project layout

```
nhost/
  nhost.toml                     backend config: roles, auth, handler env vars
  migrations/default/…/up.sql    the full schema, commented
  metadata/
    actions.yaml, actions.graphql        4 Hasura Actions
    cron_triggers.yaml                   scheduled dispatcher
    databases/default/tables/*.yaml      tables, relationships, BOTH permission layers
src/
  app/api/actions/*    triggerWorkflowRun · approveStep · saveWorkflow · webhook
  app/api/events/*     notify · db-event · scheduled
  lib/engine/          executor, step handlers, authz + quota, templating
  lib/security.ts      SSRF guard, constant-time comparison
  lib/live.ts          graphql-ws subscriptions
  app/…                auth, builder, live run view
tools/
  gen-metadata.mjs     generates the table metadata (see WRITEUP.md)
  seed.mjs             two orgs, four users, demo workflows
```

### Regenerating Hasura table metadata

Permission rules are generated rather than hand-written, so the org-scoping
invariant is applied identically to every table:

```bash
node tools/gen-metadata.mjs
```

The generated YAML is committed and readable; the generator exists so a single
forgotten `org_members` join cannot silently open a cross-tenant read. See
[WRITEUP.md](WRITEUP.md) for why that matters.

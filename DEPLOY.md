# Deployment guide

Step-by-step instructions to get this running on **Nhost Cloud** (backend) and
**Vercel** (frontend + Action handlers), then verify the Final Task scenario on
the live URL.

Budget ~30 minutes. Follow the parts in order — Part 2 needs a value from
Part 1, and Part 3 closes the loop back to Nhost.

> **The one thing that trips everyone up:** `WORKFLOW_ACTION_SECRET` and
> `WORKFLOW_WEBHOOK_SECRET` must be **byte-identical** in Nhost and Vercel. If
> they differ, Hasura's calls into your app are rejected with `401` and every
> run fails with a generic error. Generate them once (Part 0) and paste the same
> values in both places.

---

## Part 0 — Before you start

### 0.1 Generate your two shared secrets

Run this once and keep the output somewhere you can paste from:

```bash
echo "WORKFLOW_ACTION_SECRET=$(openssl rand -base64 32)"
echo "WORKFLOW_WEBHOOK_SECRET=$(openssl rand -base64 32)"
```

You will paste each value **twice** — once into Nhost, once into Vercel.

### 0.2 (Recommended) Get a Gemini API key

Free at [Google AI Studio](https://aistudio.google.com/apikey). Without it the
app still runs, but `llm_call` returns a documented stub instead of calling a
real model — and the `conditional_branch` is the part the assignment weights
most heavily.

### 0.3 Make sure your work is pushed

```bash
git status          # should say: nothing to commit, working tree clean
git push
```

Nhost deploys from GitHub, so anything uncommitted will not be deployed.

---

## Part 1 — Nhost Cloud (backend)

### 1.1 Create the project

1. Go to [app.nhost.io](https://app.nhost.io) and sign in with GitHub.
2. **New Project** → free plan → pick any region → create.
3. Wait until the project shows as live (about a minute).

### 1.2 Record your subdomain and region

On the project's **Overview** page, note:

- **Subdomain** — a random string like `abcdefghijklmnop`
- **Region** — e.g. `eu-central-1`

You need both in Part 2. Your service URLs are:

```
GraphQL   https://<subdomain>.hasura.<region>.nhost.run/v1/graphql
Auth      https://<subdomain>.auth.<region>.nhost.run/v1
```

### 1.3 Get the admin secret

**Settings → Hasura** → copy the **Admin Secret**. You need it in Part 2 and
Part 4. Treat it like a root password — it bypasses every row permission.

### 1.4 Connect the GitHub repository

1. **Settings → Git** → **Connect to GitHub**.
2. Authorise Nhost and pick this repository.
3. Choose the `main` branch.

From now on, every push to `main` deploys `nhost/migrations` and
`nhost/metadata` automatically.

### 1.5 Add the backend secrets

**Settings → Secrets** → add these three:

| Name | Value |
| --- | --- |
| `WORKFLOW_HANDLER_BASE_URL` | `https://placeholder.vercel.app` — corrected in Part 3 |
| `WORKFLOW_ACTION_SECRET` | your value from step 0.1 |
| `WORKFLOW_WEBHOOK_SECRET` | your value from step 0.1 |

The placeholder is fine for now: you cannot know the Vercel URL until Part 2,
and the backend must exist before Vercel can talk to it.

### 1.6 Trigger the first deployment

If a deployment did not start when you connected the repo, push an empty commit:

```bash
git commit --allow-empty -m "Trigger Nhost deployment" && git push
```

Watch **Deployments** until it succeeds.

> ### ✅ Checkpoint
>
> Open **Database → Data**. You should see `organizations`, `workflows`,
> `workflow_runs`, `step_runs`, `step_types` and the rest.
>
> Open **Hasura Console → Actions**. You should see four actions:
> `triggerWorkflowRun`, `approveStep`, `saveWorkflow`, `startWorkflowByWebhook`.
>
> If the deployment failed, jump to [Troubleshooting](#troubleshooting).

---

## Part 2 — Vercel (frontend + handlers)

### 2.1 Import the repository

1. Go to [vercel.com/new](https://vercel.com/new) and import this repo.
2. Framework preset: **Next.js** (auto-detected).
3. **Do not** change the root directory or build command — the app is at the
   repo root.

### 2.2 Add environment variables

Before clicking Deploy, expand **Environment Variables** and add all of these.
Substitute your own subdomain, region, admin secret and generated secrets:

| Name | Value |
| --- | --- |
| `NEXT_PUBLIC_NHOST_SUBDOMAIN` | your subdomain from 1.2 |
| `NEXT_PUBLIC_NHOST_REGION` | your region from 1.2 |
| `NHOST_GRAPHQL_URL` | `https://<subdomain>.hasura.<region>.nhost.run/v1/graphql` |
| `HASURA_GRAPHQL_ADMIN_SECRET` | admin secret from 1.3 |
| `WORKFLOW_ACTION_SECRET` | **same value** as in Nhost |
| `WORKFLOW_WEBHOOK_SECRET` | **same value** as in Nhost |
| `GEMINI_API_KEY` | your key from 0.2 (omit to use the stub) |

Optional: `SLACK_WEBHOOK_URL` for real Slack delivery on `notify` steps.

### 2.3 Deploy

Click **Deploy** and wait for the build. Note the production URL, e.g.
`https://ai-agent-builder-workflow.vercel.app`.

> ### ✅ Checkpoint
>
> Open the URL. You should see the landing page with **Sign in** and
> **Create an account**. Signing in will not work yet — the database has no
> users until Part 4.

---

## Part 3 — Close the loop

Nhost is still pointing at the placeholder URL, so Hasura cannot reach your
Action handlers. Fix that now.

1. In Nhost: **Settings → Secrets** → edit `WORKFLOW_HANDLER_BASE_URL`.
2. Set it to your Vercel production URL from 2.3, with **no trailing slash**:
   ```
   https://ai-agent-builder-workflow.vercel.app
   ```
3. Redeploy the Nhost project so the new value is picked up (**Deployments →
   Redeploy**, or push an empty commit).

### 3.1 Point auth redirects at the deployed app

`nhost.toml` sets `clientUrl` to `http://localhost:3000`, which is correct for
local development. Rather than editing it — which would break local dev — add a
configuration overlay for your cloud subdomain:

Create `nhost/overlays/<your-subdomain>.json`:

```json
[
  {
    "op": "replace",
    "path": "/auth/redirections/clientUrl",
    "value": "https://ai-agent-builder-workflow.vercel.app"
  }
]
```

Validate and push:

```bash
npx nhost config validate --subdomain <your-subdomain>
git add nhost/overlays && git commit -m "Add cloud config overlay" && git push
```

Overlays are RFC6902 patches applied per subdomain at runtime, so local and
cloud stay correct at the same time.

---

## Part 4 — Seed the cloud database

This creates the two organizations, four users and the demo workflows. Run it
from your machine, pointed at the cloud project:

```bash
NHOST_AUTH_URL=https://<subdomain>.auth.<region>.nhost.run/v1 \
NHOST_GRAPHQL_URL=https://<subdomain>.hasura.<region>.nhost.run/v1/graphql \
HASURA_GRAPHQL_ADMIN_SECRET=<your cloud admin secret> \
node tools/seed.mjs
```

Expected output ends with the demo account list and the Org A workflow ID.
**Copy that workflow ID** — you need it for the cross-org isolation demo.

> ### ✅ Checkpoint
>
> Sign in to your Vercel URL as `owner-a@demo.test` / `Password123!`.
> You should see **Acme Robotics**, an `owner` badge, a quota indicator, and the
> **Incident triage** workflow with six steps.

---

## Part 5 — Verify the whole thing

Run the permission suite against production. This is the strongest evidence
that both layers work:

```bash
NHOST_AUTH_URL=https://<subdomain>.auth.<region>.nhost.run/v1 \
NHOST_GRAPHQL_URL=https://<subdomain>.hasura.<region>.nhost.run/v1/graphql \
HASURA_GRAPHQL_ADMIN_SECRET=<your cloud admin secret> \
node tools/verify.mjs
```

Expected: **29 passed, 0 failed**.

If Action-related checks fail but the plain query checks pass, your two shared
secrets do not match between Nhost and Vercel. Recheck Part 1.5 and 2.2.

---

## Part 6 — Record the Final Task walkthrough

All six requirements, in an order that reads well on video. Use two browsers (or
one normal + one private window) so you can hold two sessions at once.

**1. Two organizations with their own users and roles.**
Sign in as `owner-a@demo.test`. Point out the org switcher and the `owner`
badge. Mention `owner-b@demo.test` belongs to a different org entirely.

**2. A workflow with three-plus step types.**
Open **Incident triage → Edit**. Show the six steps: `llm_call`,
`conditional_branch`, `approval_gate`, `http_request`, `notify`, `db_write`.
Highlight that the branch reads `last.text` — the LLM's own output.

**3. Started two ways.**

*Manually:* press **Run now**.

*By webhook* (no sign-in at all):

```bash
curl -X POST https://<subdomain>.hasura.<region>.nhost.run/v1/graphql \
  -H 'content-type: application/json' \
  -d '{"query":"mutation($t:String!,$p:jsonb){startWorkflowByWebhook(token:$t,payload:$p){workflow_run_id status}}",
       "variables":{"t":"demo-webhook-token-org-a-0123456789",
                    "p":{"text":"Production database is down right now."}}}'
```

*Or by database event:* in the builder, press **Insert a demo lead**.

**4. The run pauses for approval.**
The run stops at *Human sign-off* and shows **paused · awaiting approval**.
Sign in as `viewer-a@demo.test` in the second browser and open the same run —
the Approve/Reject buttons are gone. Back as owner or editor, click **Approve**.

**5. Live status with no refresh.**
Keep the run page visible the whole time. Steps flip pending → running →
succeeded on their own, the paused state appears and clears, and the green
**live** dot shows the subscription is connected. Never press reload.

**6. Cross-org isolation.**
Sign in as `owner-b@demo.test`. Paste Org A's workflow URL directly:

```
https://<your-vercel-url>/workflows/<ORG_A_WORKFLOW_ID>
```

You get *"Workflow not found, or you do not have access to it."* Same for the
run URL. Emphasise that a nonexistent ID and a forbidden one return the
**identical** message, so the API cannot be used to enumerate another org's IDs.

### Worth showing if you have time

Run it a second time with calm input to prove the branch is real, not decorative:

```bash
curl -X POST https://<subdomain>.hasura.<region>.nhost.run/v1/graphql \
  -H 'content-type: application/json' \
  -d '{"query":"mutation($t:String!,$p:jsonb){startWorkflowByWebhook(token:$t,payload:$p){workflow_run_id status}}",
       "variables":{"t":"demo-webhook-token-org-a-0123456789",
                    "p":{"text":"Customer asked a question about pricing tiers."}}}'
```

This one classifies as `NORMAL`, **skips** the approval gate entirely, and runs
straight to completion.

---

## Troubleshooting

| Symptom | Cause | Fix |
| --- | --- | --- |
| Runs fail immediately; Vercel logs show `401 Unauthorized` | `WORKFLOW_ACTION_SECRET` differs between Nhost and Vercel | Re-paste the identical value in both, redeploy both |
| `triggerWorkflowRun` times out or returns a network error | `WORKFLOW_HANDLER_BASE_URL` is wrong, has a trailing slash, or Nhost was not redeployed after changing it | Fix the secret and redeploy Nhost |
| Nhost deployment fails on metadata | Migrations and metadata are out of sync | Check **Deployments** logs; run `npx nhost config validate` locally |
| Hasura Console shows "Metadata is inconsistent" | An object references a table that failed to track | Open **Hasura Console → Settings → Metadata Status** for the specific reason |
| Sign-in returns `429` | Auth rate limit | Wait five minutes. The local overlay raises this; production limits are intentionally left strict |
| Sign-up rejects a display name | Nhost validates against `^[\p{L}\p{N}\p{S} ,.'-]+$` | Avoid brackets and punctuation in display names |
| `llm_call` output says `"stubbed": true` | `GEMINI_API_KEY` is not set in Vercel | Add it and redeploy, or accept the documented stub |
| `llm_call` fails with `Gemini returned HTTP 429` | The API key's free quota is exhausted | See [LLM quota](#llm-quota-429) below |
| First request after a quiet period hangs, then works | Nhost free-tier projects sleep when idle; the first call wakes them | Warm the project before demoing — see [Cold starts](#cold-starts) |
| `http_request` step fails with 5xx | The external API is down; the engine already retried | Point the step at a different URL in the builder |
| Empty org switcher after signing in | The seed did not run against this database | Re-run Part 4 with the cloud URLs |
| `nhost: command not found` | CLI not on `PATH` | Use `npx nhost …`, or `export PATH="$HOME/.local/bin:$PATH"` |

### Which build is actually live?

Environment-variable changes only take effect on a **new deployment** — editing
them in the dashboard does nothing to the running build. Vercel also refuses to
redeploy an older deployment ("This deployment can not be redeployed. Please try
again from a fresh commit"), so the fix is always to push a commit.

Rather than guessing, ask the app:

```bash
curl -s https://<your-app>.vercel.app/api/health | python3 -m json.tool
```

```json
{
  "commit": "20e4f63",
  "environment": "production",
  "config": {
    "llm_model": "gemini-2.0-flash-lite",
    "gemini_key_present": true,
    "action_secret_set": true
  }
}
```

Compare `commit` against `git log -1 --format=%h`. If they differ, the build is
stale and no amount of dashboard editing will change its behaviour. The endpoint
reports only whether secrets are *present*, never their values.

### Cold starts

Nhost free-tier projects sleep after a period of inactivity. The first request
after that connects (TLS completes) but then hangs for up to a minute while the
services wake — which looks exactly like a broken deployment. Subsequent
requests are fast.

**Before recording or demoing, warm it up** and confirm you get a fast response:

```bash
curl -s -o /dev/null -w "%{http_code} in %{time_total}s\n" \
  -X POST https://<subdomain>.hasura.<region>.nhost.run/v1/graphql \
  -H 'content-type: application/json' -d '{"query":"{__typename}"}'
```

Run it twice. The second call should return `200` in well under a second.

### LLM quota (429)

A `429` from Gemini means the key's free allowance is spent, not that anything
is misconfigured — the request reached Google and was refused. The step retries
(2 attempts by default) and then fails the run, which is deliberate: silently
substituting a stub would fake a model response and hide the failure.

The full error is recorded on the `step_runs` row and names the exact quota,
so check there first — a per-minute limit clears in about a minute, a per-day
limit does not:

```graphql
{ step_runs(order_by: {created_at: desc}, limit: 1) { status attempt_count error } }
```

Three ways out, cheapest first:

1. **Wait**, if the message names a per-minute limit.
2. **Switch model** — set `GEMINI_MODEL` in Vercel to a model with a more
   generous free tier (e.g. `gemini-2.0-flash-lite`) and redeploy. No code
   change; the model is already read from the environment.
3. **Unset `GEMINI_API_KEY`** and redeploy to fall back to the documented stub.
   The workflow still runs end to end and the `conditional_branch` still flips
   on input — the output is just labelled `"stubbed": true`.

### Reading logs

- **Vercel** → project → **Logs** — Action handler errors, LLM and HTTP failures
- **Nhost** → **Logs** — Hasura, Auth and Postgres
- **Hasura Console** → **Events** — Event Trigger and cron delivery attempts,
  including retries

---

## Submission checklist

- [ ] GitHub repo pushed, `README.md` and `WRITEUP.md` present
- [ ] Nhost Cloud project deployed, metadata consistent
- [ ] Vercel URL live and reachable
- [ ] Cloud database seeded (four demo users exist)
- [ ] `node tools/verify.mjs` reports 29 passed against production
- [ ] Recording covers all six Final Task points
- [ ] Submit: GitHub URL + Vercel URL

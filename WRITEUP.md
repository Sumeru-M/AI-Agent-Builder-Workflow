# Design write-up

## Schema reasoning

The relationship spine is `organizations → org_members → workflows → steps/triggers`
and `workflow → runs → step_runs`. Three decisions are worth calling out.

**Enum-like values live in FK-backed reference tables, not Postgres `ENUM` types.**
Hasura exposes them as GraphQL enums, they extend without an `ALTER TYPE` migration,
and — most importantly — they can carry *attributes*. `step_types.privileged` and
`trigger_types.privileged` are what permission Layer 2 actually reads, so "only an
owner may add a `db_write`" is a row in a table rather than a list of type names
hardcoded across several metadata files. Adding a privileged step type later is a
data change.

**`workflow_runs.org_id` is denormalised from `workflows`.** Every permission rule
and every subscription filter scopes by organization, so this turns a
run → workflow → org walk into a single join. It is the hottest path in the system
(the live subscription re-evaluates it constantly), and the value is immutable once
the run is created, so the usual denormalisation risk does not apply.

**`workflow_runs.current_position` is a persisted cursor, not in-memory state.** An
`approval_gate` ends the HTTP request entirely; the approval arrives minutes later as
a separate invocation. Execution position therefore has to survive in the database.

`org_members` has `UNIQUE (org_id, user_id)` — exactly one role per user per org. That
is what makes the role-join in every permission rule unambiguous.

## The two permission layers are enforced differently

**Layer 1 — Hasura row permissions (declarative, per-row).** There are three Hasura
roles, `owner` / `editor` / `viewer`, and every authenticated user is *allowed* to
assume all three. The role name alone therefore grants nothing. What enforces access
is that **every rule joins `org_members` on both `user_id` and `role`**:

```yaml
filter:
  workflow:
    organization:
      members:
        user_id: { _eq: X-Hasura-User-Id }
        role:    { _eq: editor }
```

Hasura compiles an array-relationship filter to a single `EXISTS`, so both conditions
land on the same membership row. Asserting `x-hasura-role: owner` without a matching
row resolves to zero rows rather than an error — which is exactly why guessing another
org's workflow ID fails. Cross-org isolation is *structural*, not a check that could be
forgotten on one endpoint.

Because that invariant is load-bearing and repeated across 16 tables, the table
metadata is generated from one predicate (`tools/gen-metadata.mjs`, function `member()`)
rather than hand-written. A single forgotten join would silently open a cross-tenant
read, and reviewing 16 near-identical YAML files by eye is exactly how that gets
missed. The generated YAML is committed and readable.

Two deliberate exceptions:

- The reference tables (`step_types`, `run_statuses`, …) use an unscoped `{}` filter.
  They hold no tenant data — they are the dropdown contents.
- A narrow bootstrap rule on the default `user` role lets a user read *their own*
  `org_members` rows. Without it, someone who is `owner` in Org A and `viewer` in Org B
  could not enumerate both memberships under any single role, and the org switcher
  would show only one. It reveals which orgs you belong to, which you already know.

We deliberately did **not** put org membership into the JWT as custom claims, though
Nhost supports it. A JWT-embedded role goes stale on revocation until the token
refreshes, leaving a window in which a demoted user keeps their old powers. Joining
`org_members` on every request makes revocation take effect immediately.

**Layer 2 — the Action handler (imperative, per-operation).** Two things Layer 1
structurally cannot express:

1. *Privileged step types.* Expressible as a row check on insert — and it is
   implemented that way, via `step_type: { privileged: { _eq: false } }` on the
   `editor` rules. The subtlety is that it must appear on **both** `filter` and
   `check` for updates; with only `filter`, an editor could create an `llm_call` and
   then update its `type` to `db_write`. The `saveWorkflow` handler repeats the check
   because it writes with the admin secret, which bypasses row permissions entirely —
   any admin-privileged path has to carry its own copy of the rule.

2. *Clearing an approval gate.* "May this person clear this gate right now" depends on
   the run currently being paused at this step. That is execution state, not a property
   of the row being read or written, so no row permission can see it.

The Layer 1 half that makes Layer 2 unbypassable is an **absence**: `workflow_runs` and
`step_runs` have *no* insert, update or delete permission for any role. Run state can
only be advanced by code holding the admin secret. If `editor` could update
`step_runs.approved_by` directly, the gate would be clearable with a hand-written
mutation and every check in the handler would be decorative.

Handlers read identity from `session_variables` in the Hasura Action payload — derived
from the verified JWT — never from the action input, and `forward_client_headers` is
`false` everywhere. Each handler is additionally gated on a shared secret so the public
Vercel endpoints cannot be driven directly with a forged `session_variables` block.

## Approval-gate pause and resume

`executeRun` walks steps from `current_position`. On reaching an `approval_gate` it
does not dispatch a handler:

1. inserts a `step_runs` row with status `awaiting_approval`,
2. sets the run to `paused` with `current_position` pinned to the gate,
3. **returns** — the HTTP request completes and nothing is held open.

The subscription on `step_runs` pushes both writes to every connected client, so the
UI shows *"paused · awaiting approval"* with no polling.

`approveStep` then, in order: verifies the shared secret; resolves the caller from
session variables; loads the step run with its parent run; checks org membership
(rejecting `viewer`); applies any per-gate `required_role` from the step config; and
rejects unless the step is still `awaiting_approval` **and** the run is still `paused`
— which is what makes double-approval and approving an already-failed run impossible.
It then writes `approved_by` / `approved_at`, sets `current_position` to `gate + 1`,
and calls `executeRun` again. Execution resumes from the cursor as an ordinary
continuation. Rejecting instead marks the step `rejected` and the run `cancelled`.

"Not found" and "not yours" return the **same** message, so the endpoint cannot be used
to enumerate another org's IDs by comparing error text.

## Quota

Reservation is a single guarded `UPDATE`, not a read-then-write:

```graphql
update_organizations(
  where: { id: { _eq: $orgId }, quota_exhausted: { _eq: false } }
  _inc:  { quota_used: 1 }
) { affected_rows }
```

`quota_exhausted` is a generated column (`quota_used >= quota_limit`) that exists
because Hasura's `where` cannot compare two columns of the same row. Postgres evaluates
the predicate against the pre-update row, so concurrent triggers serialise on the row
lock and exactly one wins; `affected_rows = 0` means the quota is spent. A
check-then-increment would let two simultaneous webhook calls both observe room and
both proceed. The reservation is taken *before* execution and released if the run row
is never created — the spec describes incrementing on completion, but that cannot bound
concurrent starts.

Quota columns are not client-writable: `owner` may update only `organizations.name`.
Letting an owner raise their own limit would make enforcement decorative.

## Other security notes

- **SSRF.** `http_request` lets a user name any URL, which from the server's network
  position includes cloud metadata (`169.254.169.254`) and internal services. Hostnames
  are resolved and *every* returned address checked against private ranges, and
  redirects are followed manually so each hop is re-validated — `redirect: "follow"`
  would let a public URL bounce to a private one.
- **`db_write` targets a fixed table.** The step config chooses a `key`, never a table
  name. A workflow that could name its own target table could write outside its tenancy.
- **Webhook tokens** are 24 random bytes generated server-side, never client-supplied.
- **Template rendering is a dumb lookup**, not an expression evaluator: step configs are
  user-authored and rendered server-side, so anything that could evaluate code would be
  RCE.

## Verifying isolation

Beyond the UI walkthrough, the boundary can be checked directly. Sign in as
`owner-b@demo.test`, take the access token, and query Org A's workflow ID:

```bash
curl -s https://local.hasura.local.nhost.run/v1/graphql \
  -H "Authorization: Bearer $ORG_B_TOKEN" \
  -H 'x-hasura-role: owner' \
  -H 'content-type: application/json' \
  -d '{"query":"query($id:uuid!){workflows_by_pk(id:$id){id name}}","variables":{"id":"<ORG_A_WORKFLOW_ID>"}}'
# => {"data":{"workflows_by_pk":null}}
```

`null`, not an authorization error — the row is not visible, so there is nothing to
deny. The same holds for `triggerWorkflowRun` and `approveStep` against Org A IDs, and
for a subscription on an Org A `workflow_run_id`, which yields an empty stream.

## Known limitations

- Runs execute inline inside the Action handler, bounded by the function timeout
  (`maxDuration = 90`). A production system would enqueue and run them on a worker;
  the executor is already resumable from `current_position`, so that change is
  contained.
- The scheduled dispatcher polls once a minute and starts at most five runs per tick,
  so a large backlog drains gradually rather than stampeding.
- `notify` delivers to Slack or the server log. Email would be another channel on the
  same `notifications` Event Trigger.

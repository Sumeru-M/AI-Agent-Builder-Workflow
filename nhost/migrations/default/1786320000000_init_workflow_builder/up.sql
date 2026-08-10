-- =============================================================================
-- AI Agent Workflow Builder — core schema
--
-- Design notes that matter for review:
--
--  * Enum-like values live in FK-backed *reference tables*, not Postgres ENUM
--    types. Hasura exposes them as GraphQL enums, they extend without an
--    ALTER TYPE migration, and they give real referential integrity.
--
--  * `step_types.privileged` / `trigger_types.privileged` are the data-driven
--    backbone of permission Layer 2. Hasura's insert/update *checks* join to
--    these tables rather than hardcoding a list of type names, so adding a new
--    privileged step type is a data change, not a metadata rewrite.
--
--  * `workflow_runs.org_id` is denormalised from workflows. Every permission
--    rule and every subscription filter walks org scope, and denormalising
--    keeps those to a single join instead of run -> workflow -> org.
--
--  * Quota is reserved atomically via the `quota_exhausted` generated column.
--    A read-then-write check/increment races under concurrent triggers and
--    lets an org exceed its limit.
-- =============================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- -----------------------------------------------------------------------------
-- Shared updated_at trigger
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.set_updated_at()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$;

-- =============================================================================
-- Reference tables
-- =============================================================================

CREATE TABLE public.org_roles (
  value       text PRIMARY KEY,
  description text NOT NULL
);
COMMENT ON TABLE public.org_roles IS 'Role a user holds within a single organization.';

INSERT INTO public.org_roles (value, description) VALUES
  ('owner',  'Full control over workflows, steps, triggers and org membership'),
  ('editor', 'Create/edit workflows and steps, trigger runs; cannot manage members'),
  ('viewer', 'Read-only; cannot trigger a run');

CREATE TABLE public.step_types (
  value       text PRIMARY KEY,
  description text NOT NULL,
  -- Privileged step types reach outside the sandbox. Only an `owner` may add
  -- them. Hasura's insert/update checks read this column.
  privileged  boolean NOT NULL DEFAULT false
);

INSERT INTO public.step_types (value, description, privileged) VALUES
  ('llm_call',           'Call a real LLM API',                                  false),
  ('http_request',       'Call an arbitrary external HTTP API',                  false),
  ('conditional_branch', 'Branch on the previous step''s output',                false),
  ('approval_gate',      'Pause the run until an authorised member approves',    false),
  ('db_write',           'Persist a result into the org''s own tables',          true),
  ('notify',             'Send a Slack/email alert via a Hasura Event Trigger',  true);

CREATE TABLE public.trigger_types (
  value       text PRIMARY KEY,
  description text NOT NULL,
  privileged  boolean NOT NULL DEFAULT false
);

INSERT INTO public.trigger_types (value, description, privileged) VALUES
  ('manual',         'A user clicks Run',                                  false),
  ('scheduled',      'Cron schedule, driven by a Hasura cron trigger',     false),
  ('database_event', 'Row change in a watched table',                      false),
  ('webhook',        'Inbound HTTP call from an external system',          true);

CREATE TABLE public.run_statuses (value text PRIMARY KEY, description text NOT NULL);
INSERT INTO public.run_statuses (value, description) VALUES
  ('pending',   'Created, not yet started'),
  ('running',   'Executing steps'),
  ('paused',    'Stopped at an approval_gate, awaiting a decision'),
  ('succeeded', 'All steps completed'),
  ('failed',    'A step failed after exhausting retries'),
  ('cancelled', 'Cancelled, or an approval was rejected');

CREATE TABLE public.step_run_statuses (value text PRIMARY KEY, description text NOT NULL);
INSERT INTO public.step_run_statuses (value, description) VALUES
  ('pending',           'Not started'),
  ('running',           'In flight'),
  ('awaiting_approval', 'approval_gate reached; run is paused'),
  ('succeeded',         'Completed successfully'),
  ('failed',            'Failed after exhausting retries'),
  ('skipped',           'Skipped by a conditional_branch'),
  ('rejected',          'An approver rejected this gate');

-- =============================================================================
-- Organizations and membership
-- =============================================================================

CREATE TABLE public.organizations (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name               text NOT NULL,
  slug               text NOT NULL UNIQUE,
  -- Usage quota: runs allowed per calendar month.
  quota_limit        integer NOT NULL DEFAULT 100 CHECK (quota_limit >= 0),
  quota_used         integer NOT NULL DEFAULT 0   CHECK (quota_used  >= 0),
  quota_period_start date    NOT NULL DEFAULT date_trunc('month', now())::date,
  -- Materialises the quota_used >= quota_limit comparison.
  --
  -- Hasura's `where` cannot compare two columns of the same row, so without
  -- this the atomic reservation would need an untracked SQL function. With it,
  -- reserving a run is a single guarded UPDATE expressed in plain GraphQL:
  --
  --   update_organizations(
  --     where: {id: {_eq: $org}, quota_exhausted: {_eq: false}},
  --     _inc:  {quota_used: 1}
  --   ) { affected_rows }
  --
  -- affected_rows = 0 means the quota was exhausted and the run must not start.
  -- Postgres evaluates the WHERE against the pre-update row, so concurrent
  -- callers serialise on the row lock and exactly one wins.
  quota_exhausted    boolean GENERATED ALWAYS AS (quota_used >= quota_limit) STORED,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);

CREATE TRIGGER organizations_set_updated_at
  BEFORE UPDATE ON public.organizations
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

CREATE TABLE public.org_members (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id     uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  user_id    uuid NOT NULL REFERENCES auth.users(id)           ON DELETE CASCADE,
  role       text NOT NULL REFERENCES public.org_roles(value),
  created_at timestamptz NOT NULL DEFAULT now(),
  -- Exactly one role per user per org. This is what makes the role-join in
  -- every Hasura permission rule unambiguous.
  UNIQUE (org_id, user_id)
);

CREATE INDEX org_members_user_id_idx ON public.org_members(user_id);
CREATE INDEX org_members_org_id_idx  ON public.org_members(org_id);
-- Permission rules always filter on (user_id, role) together.
CREATE INDEX org_members_user_role_idx ON public.org_members(user_id, role);

-- =============================================================================
-- Workflows, steps, triggers
-- =============================================================================

CREATE TABLE public.workflows (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id      uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  name        text NOT NULL,
  description text,
  is_active   boolean NOT NULL DEFAULT true,
  created_by  uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX workflows_org_id_idx ON public.workflows(org_id);

CREATE TRIGGER workflows_set_updated_at
  BEFORE UPDATE ON public.workflows
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

CREATE TABLE public.workflow_steps (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workflow_id uuid NOT NULL REFERENCES public.workflows(id) ON DELETE CASCADE,
  -- 0-based execution order.
  position    integer NOT NULL CHECK (position >= 0),
  type        text NOT NULL REFERENCES public.step_types(value),
  name        text NOT NULL,
  config      jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  -- DEFERRABLE so a reorder can shuffle positions inside one transaction
  -- without tripping the constraint mid-update.
  CONSTRAINT workflow_steps_unique_position
    UNIQUE (workflow_id, position) DEFERRABLE INITIALLY DEFERRED
);

CREATE INDEX workflow_steps_workflow_id_idx ON public.workflow_steps(workflow_id, position);

CREATE TRIGGER workflow_steps_set_updated_at
  BEFORE UPDATE ON public.workflow_steps
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

CREATE TABLE public.workflow_triggers (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workflow_id uuid NOT NULL REFERENCES public.workflows(id) ON DELETE CASCADE,
  type        text NOT NULL REFERENCES public.trigger_types(value),
  is_active   boolean NOT NULL DEFAULT true,
  config      jsonb NOT NULL DEFAULT '{}'::jsonb,
  -- webhook triggers: the shared secret an external caller must present.
  -- Never exposed to `viewer`; see metadata column permissions.
  webhook_secret   text,
  -- scheduled triggers: 5-field cron expression, evaluated in UTC.
  cron_expression  text,
  -- database_event triggers: the table whose row changes start a run.
  watched_table    text,
  last_fired_at    timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),

  -- Each trigger kind carries its own required configuration.
  CONSTRAINT workflow_triggers_shape CHECK (
    (type = 'webhook'        AND webhook_secret  IS NOT NULL) OR
    (type = 'scheduled'      AND cron_expression IS NOT NULL) OR
    (type = 'database_event' AND watched_table   IS NOT NULL) OR
    (type = 'manual')
  )
);

CREATE INDEX workflow_triggers_workflow_id_idx ON public.workflow_triggers(workflow_id);
CREATE INDEX workflow_triggers_type_idx        ON public.workflow_triggers(type) WHERE is_active;
-- Webhook secrets are looked up on every inbound call.
CREATE UNIQUE INDEX workflow_triggers_webhook_secret_idx
  ON public.workflow_triggers(webhook_secret) WHERE webhook_secret IS NOT NULL;

CREATE TRIGGER workflow_triggers_set_updated_at
  BEFORE UPDATE ON public.workflow_triggers
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- =============================================================================
-- Runs
-- =============================================================================

CREATE TABLE public.workflow_runs (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workflow_id   uuid NOT NULL REFERENCES public.workflows(id) ON DELETE CASCADE,
  -- Denormalised from workflows.org_id: every permission rule and subscription
  -- filter scopes by org, and this keeps that to one join.
  org_id        uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  status        text NOT NULL DEFAULT 'pending' REFERENCES public.run_statuses(value),
  trigger_type  text NOT NULL REFERENCES public.trigger_types(value),
  -- NULL for runs started by a webhook/cron/db-event rather than a person.
  triggered_by  uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  -- Accumulated step outputs, used for templating and conditional branching.
  context       jsonb NOT NULL DEFAULT '{}'::jsonb,
  -- Resume cursor: the position the executor should run next. This is what
  -- makes an approval_gate pause resumable across separate HTTP invocations.
  current_position integer NOT NULL DEFAULT 0,
  error         text,
  started_at    timestamptz NOT NULL DEFAULT now(),
  finished_at   timestamptz
);

CREATE INDEX workflow_runs_workflow_id_idx ON public.workflow_runs(workflow_id, started_at DESC);
CREATE INDEX workflow_runs_org_id_idx      ON public.workflow_runs(org_id, started_at DESC);

CREATE TABLE public.step_runs (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workflow_run_id  uuid NOT NULL REFERENCES public.workflow_runs(id) ON DELETE CASCADE,
  workflow_step_id uuid REFERENCES public.workflow_steps(id) ON DELETE SET NULL,
  position         integer NOT NULL,
  type             text NOT NULL REFERENCES public.step_types(value),
  name             text NOT NULL,
  status           text NOT NULL DEFAULT 'pending' REFERENCES public.step_run_statuses(value),
  input            jsonb,
  output           jsonb,
  error            text,
  attempt_count    integer NOT NULL DEFAULT 0,
  -- Approval-gate bookkeeping. Written only by the approveStep Action handler;
  -- no Hasura role has update permission on this table.
  approved_by      uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  approved_at      timestamptz,
  started_at       timestamptz,
  finished_at      timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now()
);

-- The live subscription filters on workflow_run_id and orders by position.
CREATE INDEX step_runs_workflow_run_id_idx ON public.step_runs(workflow_run_id, position);

-- =============================================================================
-- Side-effect tables
-- =============================================================================

-- `db_write` steps write here, and only here. Letting a workflow step name an
-- arbitrary target table would be an injection vector; the step config selects
-- a key, not a table.
CREATE TABLE public.workflow_outputs (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id       uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  workflow_run_id uuid NOT NULL REFERENCES public.workflow_runs(id) ON DELETE CASCADE,
  step_run_id  uuid REFERENCES public.step_runs(id) ON DELETE SET NULL,
  key          text NOT NULL,
  value        jsonb NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX workflow_outputs_org_id_idx ON public.workflow_outputs(org_id, created_at DESC);
CREATE INDEX workflow_outputs_run_id_idx ON public.workflow_outputs(workflow_run_id);

-- `notify` steps insert here. A Hasura Event Trigger on this table delivers the
-- alert, which is what makes notify an Event Trigger rather than an inline call.
CREATE TABLE public.notifications (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id       uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  workflow_run_id uuid REFERENCES public.workflow_runs(id) ON DELETE CASCADE,
  step_run_id  uuid REFERENCES public.step_runs(id) ON DELETE SET NULL,
  channel      text NOT NULL DEFAULT 'slack',
  subject      text,
  body         text NOT NULL,
  status       text NOT NULL DEFAULT 'pending',
  delivered_at timestamptz,
  error        text,
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX notifications_org_id_idx ON public.notifications(org_id, created_at DESC);

-- Demo table for the `database_event` trigger type: inserting a lead starts any
-- workflow whose active database_event trigger watches 'leads'.
CREATE TABLE public.leads (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id     uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  email      text NOT NULL,
  company    text,
  note       text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX leads_org_id_idx ON public.leads(org_id, created_at DESC);

-- =============================================================================
-- Aggregation (required): org usage for the current month
-- =============================================================================

CREATE OR REPLACE VIEW public.org_usage_summary AS
SELECT
  o.id                                            AS org_id,
  date_trunc('month', now())::date                AS period_start,
  o.quota_limit                                   AS quota_limit,
  o.quota_used                                    AS quota_used,
  GREATEST(o.quota_limit - o.quota_used, 0)::int  AS quota_remaining,
  COUNT(r.id) FILTER (
    WHERE r.started_at >= date_trunc('month', now())
  )::int AS runs_this_month,
  COUNT(r.id) FILTER (
    WHERE r.status = 'succeeded' AND r.started_at >= date_trunc('month', now())
  )::int AS runs_succeeded_this_month,
  COUNT(r.id) FILTER (
    WHERE r.status = 'failed' AND r.started_at >= date_trunc('month', now())
  )::int AS runs_failed_this_month,
  COUNT(r.id) FILTER (
    WHERE r.status = 'paused'
  )::int AS runs_paused,
  COALESCE(
    AVG(EXTRACT(EPOCH FROM (r.finished_at - r.started_at))) FILTER (
      WHERE r.finished_at IS NOT NULL AND r.started_at >= date_trunc('month', now())
    ), 0
  )::numeric(10,2) AS avg_run_seconds_this_month
FROM public.organizations o
LEFT JOIN public.workflow_runs r ON r.org_id = o.id
GROUP BY o.id, o.quota_limit, o.quota_used;

COMMENT ON VIEW public.org_usage_summary IS
  'Per-org usage aggregation for the current calendar month. Tracked in Hasura and scoped to members via a manual relationship to organizations.';

-- =============================================================================
-- Quota reservation
--
-- There is deliberately no reserve_org_quota() function here. Hasura can only
-- track functions that return SETOF a *tracked table*, so a function returning
-- an ad-hoc record would have to be invoked out-of-band. The `quota_exhausted`
-- generated column on `organizations` (above) lets the whole reservation be a
-- single guarded UPDATE issued as an ordinary Hasura mutation, which keeps one
-- access path to the database instead of two.
--
-- Releasing a reservation for a run that never executed is the same mutation
-- with `_inc: {quota_used: -1}`, guarded by `quota_used: {_gt: 0}`.
-- =============================================================================

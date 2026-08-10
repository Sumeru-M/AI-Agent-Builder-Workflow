-- Reverse of up.sql. Dropped in FK-dependency order.

DROP VIEW IF EXISTS public.org_usage_summary;

DROP TABLE IF EXISTS public.leads;
DROP TABLE IF EXISTS public.notifications;
DROP TABLE IF EXISTS public.workflow_outputs;
DROP TABLE IF EXISTS public.step_runs;
DROP TABLE IF EXISTS public.workflow_runs;
DROP TABLE IF EXISTS public.workflow_triggers;
DROP TABLE IF EXISTS public.workflow_steps;
DROP TABLE IF EXISTS public.workflows;
DROP TABLE IF EXISTS public.org_members;
DROP TABLE IF EXISTS public.organizations;

DROP TABLE IF EXISTS public.step_run_statuses;
DROP TABLE IF EXISTS public.run_statuses;
DROP TABLE IF EXISTS public.trigger_types;
DROP TABLE IF EXISTS public.step_types;
DROP TABLE IF EXISTS public.org_roles;

DROP FUNCTION IF EXISTS public.set_updated_at();

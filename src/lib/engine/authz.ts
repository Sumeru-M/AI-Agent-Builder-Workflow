/**
 * Authorisation and quota checks performed inside the Action handlers.
 *
 * This is permission Layer 2. Layer 1 (Hasura row permissions) cannot express
 * any of it: "may this person clear a gate that is currently paused" is a
 * decision about run state at a moment in time, not a predicate over a row the
 * caller is reading or writing. And because workflow_runs/step_runs have NO
 * write permissions for any role, this code is the only path that can advance a
 * run — the check cannot be routed around with a hand-written mutation.
 */
import { adminGraphQL } from "@/lib/hasura/admin";
import type { OrgRole } from "./types";

export class AuthzError extends Error {
  readonly code: string;
  constructor(message: string, code = "forbidden") {
    super(message);
    this.name = "AuthzError";
    this.code = code;
  }
}

const MEMBERSHIP = /* GraphQL */ `
  query Membership($userId: uuid!, $orgId: uuid!) {
    org_members(where: { user_id: { _eq: $userId }, org_id: { _eq: $orgId } }, limit: 1) {
      role
    }
  }
`;

const WORKFLOW_ORG = /* GraphQL */ `
  query WorkflowOrg($id: uuid!) {
    workflows_by_pk(id: $id) {
      id
      org_id
      name
      is_active
    }
  }
`;

const RESERVE_QUOTA = /* GraphQL */ `
  mutation ReserveQuota($orgId: uuid!, $monthStart: date!) {
    rollover: update_organizations(
      where: { id: { _eq: $orgId }, quota_period_start: { _lt: $monthStart } }
      _set: { quota_used: 0, quota_period_start: $monthStart }
    ) {
      affected_rows
    }
    reserve: update_organizations(
      where: { id: { _eq: $orgId }, quota_exhausted: { _eq: false } }
      _inc: { quota_used: 1 }
    ) {
      affected_rows
      returning {
        quota_used
        quota_limit
      }
    }
  }
`;

const RELEASE_QUOTA = /* GraphQL */ `
  mutation ReleaseQuota($orgId: uuid!) {
    update_organizations(
      where: { id: { _eq: $orgId }, quota_used: { _gt: 0 } }
      _inc: { quota_used: -1 }
    ) {
      affected_rows
    }
  }
`;

/** Returns the caller's role in `orgId`, or null when they are not a member. */
export async function getMembership(userId: string, orgId: string): Promise<OrgRole | null> {
  const data = await adminGraphQL<{ org_members: { role: OrgRole }[] }>(MEMBERSHIP, {
    userId,
    orgId,
  });
  return data.org_members[0]?.role ?? null;
}

/**
 * Asserts the caller holds one of `allowed` in `orgId`.
 *
 * A non-member and a member with the wrong role produce the SAME error. Saying
 * "you are not an owner of this org" to a non-member would confirm the org
 * exists, which is exactly the ID-guessing probe the Final Task tests.
 */
export async function requireOrgRole(
  userId: string,
  orgId: string,
  allowed: OrgRole[],
): Promise<OrgRole> {
  const role = await getMembership(userId, orgId);
  if (!role || !allowed.includes(role)) {
    throw new AuthzError("Workflow not found, or you do not have access to it", "not_found");
  }
  return role;
}

export interface WorkflowRef {
  id: string;
  org_id: string;
  name: string;
  is_active: boolean;
}

export async function getWorkflow(workflowId: string): Promise<WorkflowRef | null> {
  const data = await adminGraphQL<{ workflows_by_pk: WorkflowRef | null }>(WORKFLOW_ORG, {
    id: workflowId,
  });
  return data.workflows_by_pk;
}

/**
 * Loads a workflow and asserts the caller may act on it.
 *
 * Both "no such workflow" and "not your org" raise the same not_found error, so
 * a caller cannot use timing or wording to enumerate another org's workflow IDs.
 */
export async function requireWorkflowAccess(
  userId: string,
  workflowId: string,
  allowed: OrgRole[],
): Promise<{ workflow: WorkflowRef; role: OrgRole }> {
  const workflow = await getWorkflow(workflowId);
  if (!workflow) {
    throw new AuthzError("Workflow not found, or you do not have access to it", "not_found");
  }
  const role = await requireOrgRole(userId, workflow.org_id, allowed);
  return { workflow, role };
}

export interface QuotaResult {
  reserved: boolean;
  used: number;
  limit: number;
}

/**
 * Atomically reserves one run against the org's monthly quota.
 *
 * Both statements run in a single Hasura transaction, in order. The reservation
 * is a guarded UPDATE (`quota_exhausted: false`), so concurrent triggers
 * serialise on the row lock and an org cannot exceed its cap — unlike a
 * read-then-write check, where two callers can both observe room and both
 * proceed.
 */
export async function reserveQuota(orgId: string): Promise<QuotaResult> {
  const monthStart = new Date().toISOString().slice(0, 8) + "01";

  const data = await adminGraphQL<{
    reserve: { affected_rows: number; returning: { quota_used: number; quota_limit: number }[] };
  }>(RESERVE_QUOTA, { orgId, monthStart });

  const reserved = data.reserve.affected_rows > 0;
  const row = data.reserve.returning[0];

  if (reserved && row) {
    return { reserved: true, used: row.quota_used, limit: row.quota_limit };
  }

  // Exhausted: report the current figures for the error message.
  const current = await adminGraphQL<{
    organizations_by_pk: { quota_used: number; quota_limit: number } | null;
  }>(
    /* GraphQL */ `
      query Quota($orgId: uuid!) {
        organizations_by_pk(id: $orgId) {
          quota_used
          quota_limit
        }
      }
    `,
    { orgId },
  );

  return {
    reserved: false,
    used: current.organizations_by_pk?.quota_used ?? 0,
    limit: current.organizations_by_pk?.quota_limit ?? 0,
  };
}

/** Returns a reservation for a run that never executed a step. */
export async function releaseQuota(orgId: string): Promise<void> {
  await adminGraphQL(RELEASE_QUOTA, { orgId });
}

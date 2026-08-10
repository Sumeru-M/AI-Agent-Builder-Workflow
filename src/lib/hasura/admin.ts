/**
 * Admin-privileged Hasura client.
 *
 * SERVER ONLY. This bypasses every row permission, so it must never be
 * imported from a "use client" module.
 *
 * The Action handlers use it deliberately: workflow_runs and step_runs have no
 * write permissions for any role (see nhost/metadata), so run state can only be
 * advanced through code that has already performed its own authorisation check.
 * Using admin here is what makes "the handler is the only way in" true, rather
 * than a convention.
 */
import { serverEnv } from "@/lib/env";

export class HasuraError extends Error {
  readonly errors: unknown;
  constructor(message: string, errors: unknown) {
    super(message);
    this.name = "HasuraError";
    this.errors = errors;
  }
}

interface GraphQLResponse<T> {
  data?: T;
  errors?: { message: string }[];
}

export async function adminGraphQL<T = unknown>(
  query: string,
  variables: Record<string, unknown> = {},
): Promise<T> {
  const response = await fetch(serverEnv.graphqlUrl, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-hasura-admin-secret": serverEnv.adminSecret,
    },
    body: JSON.stringify({ query, variables }),
    cache: "no-store",
  });

  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new HasuraError(`Hasura returned HTTP ${response.status}: ${text.slice(0, 500)}`, null);
  }

  const payload = (await response.json()) as GraphQLResponse<T>;

  if (payload.errors?.length) {
    throw new HasuraError(
      payload.errors.map((e) => e.message).join("; "),
      payload.errors,
    );
  }

  if (payload.data === undefined) {
    throw new HasuraError("Hasura returned no data", null);
  }

  return payload.data;
}

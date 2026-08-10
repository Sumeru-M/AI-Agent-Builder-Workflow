/**
 * Shared plumbing for Hasura Action and Event Trigger handlers.
 */
import { NextResponse } from "next/server";
import { serverEnv } from "@/lib/env";
import { safeEqual } from "@/lib/security";
import { AuthzError } from "@/lib/engine/authz";

/** Shape Hasura POSTs to an Action handler. */
export interface ActionPayload<TInput> {
  action: { name: string };
  input: TInput;
  session_variables: Record<string, string>;
  request_query?: string;
}

export class HandlerError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(message: string, code = "bad_request", status = 400) {
    super(message);
    this.name = "HandlerError";
    this.code = code;
    this.status = status;
  }
}

/**
 * Hasura surfaces `message` to the GraphQL client verbatim, so these strings
 * are user-facing. Keep them free of internal detail.
 */
export function actionError(error: unknown) {
  if (error instanceof AuthzError) {
    return NextResponse.json({ message: error.message, extensions: { code: error.code } }, { status: 403 });
  }
  if (error instanceof HandlerError) {
    return NextResponse.json(
      { message: error.message, extensions: { code: error.code } },
      { status: error.status },
    );
  }

  // Never leak an unexpected stack or Hasura error text to the client.
  console.error("[action] unhandled error:", error);
  return NextResponse.json(
    { message: "Internal error executing the action", extensions: { code: "internal" } },
    { status: 500 },
  );
}

/**
 * Verifies the shared secret Hasura presents, then returns the parsed payload.
 *
 * Without this, the Vercel endpoints are open to anyone who learns the URL and
 * could be called with a forged `session_variables` block — which would defeat
 * every check downstream, since the handlers trust session_variables as
 * identity.
 */
export async function parseActionRequest<TInput>(
  request: Request,
): Promise<ActionPayload<TInput>> {
  const presented = request.headers.get("x-workflow-action-secret");
  if (!safeEqual(presented, serverEnv.actionSecret)) {
    throw new HandlerError("Unauthorized", "unauthorized", 401);
  }

  let payload: ActionPayload<TInput>;
  try {
    payload = (await request.json()) as ActionPayload<TInput>;
  } catch {
    throw new HandlerError("Malformed request body");
  }

  return payload;
}

/** Same shared-secret check for Event Trigger and cron deliveries. */
export async function parseEventRequest<T>(request: Request): Promise<T> {
  const presented = request.headers.get("x-workflow-webhook-secret");
  if (!safeEqual(presented, serverEnv.webhookSecret)) {
    throw new HandlerError("Unauthorized", "unauthorized", 401);
  }
  try {
    return (await request.json()) as T;
  } catch {
    throw new HandlerError("Malformed request body");
  }
}

/**
 * Extracts the caller's user id from the session variables Hasura derived from
 * the verified JWT.
 *
 * Identity is NEVER read from the action input. A `user_id` argument would be
 * client-controlled and trivially forged; `session_variables` is populated by
 * Hasura from the signed token.
 */
export function requireUserId(sessionVariables: Record<string, string>): string {
  const userId = sessionVariables?.["x-hasura-user-id"];
  if (!userId) {
    throw new HandlerError("Not authenticated", "unauthenticated", 401);
  }
  return userId;
}

export function sessionRole(sessionVariables: Record<string, string>): string | null {
  return sessionVariables?.["x-hasura-role"] ?? null;
}

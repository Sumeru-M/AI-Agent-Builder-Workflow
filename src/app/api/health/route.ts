/**
 * Deployment health and provenance.
 *
 * Exists because "which build is actually live?" is otherwise guesswork —
 * during deployment we were reduced to inferring it from whitespace in an error
 * message. One request now answers it definitively.
 *
 * Deliberately reports only non-sensitive facts: the commit SHA, which model is
 * configured, and whether credentials are *present* — never their values.
 */
import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";

export async function GET() {
  return NextResponse.json({
    ok: true,
    // Vercel injects these automatically on every deployment.
    commit: process.env["VERCEL_GIT_COMMIT_SHA"]?.slice(0, 7) ?? "local",
    branch: process.env["VERCEL_GIT_COMMIT_REF"] ?? "local",
    environment: process.env["VERCEL_ENV"] ?? process.env.NODE_ENV ?? "unknown",
    // Booleans only. Knowing a secret is configured is useful; its value is not.
    config: {
      llm_model: process.env["GEMINI_MODEL"] || "gemini-2.0-flash (default)",
      gemini_key_present: Boolean(process.env["GEMINI_API_KEY"]),
      slack_webhook_present: Boolean(process.env["SLACK_WEBHOOK_URL"]),
      graphql_url_set: Boolean(process.env["NHOST_GRAPHQL_URL"]),
      admin_secret_set: Boolean(process.env["HASURA_GRAPHQL_ADMIN_SECRET"]),
      action_secret_set: Boolean(process.env["WORKFLOW_ACTION_SECRET"]),
      webhook_secret_set: Boolean(process.env["WORKFLOW_WEBHOOK_SECRET"]),
    },
    time: new Date().toISOString(),
  });
}

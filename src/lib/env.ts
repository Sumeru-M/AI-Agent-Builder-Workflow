/**
 * Environment access.
 *
 * Everything here is read lazily. Reading (and validating) at module scope
 * would make `next build` fail on any machine without a full secret set, which
 * breaks CI and Vercel's build step for no benefit — these values are only
 * needed at request time.
 */

function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(
      `Missing required environment variable ${name}. See README.md for the full list.`,
    );
  }
  return value;
}

function optional(name: string): string | null {
  return process.env[name] || null;
}

/** Public config, safe to expose to the browser. */
export const publicEnv = {
  get subdomain() {
    return process.env["NEXT_PUBLIC_NHOST_SUBDOMAIN"] || "local";
  },
  get region() {
    return process.env["NEXT_PUBLIC_NHOST_REGION"] || "local";
  },
};

/**
 * Server-only config. Never import this from a "use client" module — the
 * admin secret must not reach the browser bundle.
 */
export const serverEnv = {
  /**
   * Hasura GraphQL endpoint. Set explicitly rather than derived, because the
   * local CLI and Nhost Cloud use different host shapes and a wrong guess
   * fails in a confusing way at request time.
   */
  get graphqlUrl() {
    return required("NHOST_GRAPHQL_URL");
  },
  get adminSecret() {
    return required("HASURA_GRAPHQL_ADMIN_SECRET");
  },
  /** Shared secret Hasura presents on Action calls. */
  get actionSecret() {
    return required("WORKFLOW_ACTION_SECRET");
  },
  /** Shared secret Hasura presents on Event Trigger / cron calls. */
  get webhookSecret() {
    return required("WORKFLOW_WEBHOOK_SECRET");
  },
  /**
   * Gemini key for `llm_call` steps. Optional: when absent the step falls back
   * to a clearly-labelled stub so the app still runs. See README.
   */
  get geminiApiKey() {
    return optional("GEMINI_API_KEY");
  },
  get geminiModel() {
    return process.env["GEMINI_MODEL"] || "gemini-2.0-flash";
  },
  /** Optional Slack incoming-webhook URL for `notify` steps. */
  get slackWebhookUrl() {
    return optional("SLACK_WEBHOOK_URL");
  },
};

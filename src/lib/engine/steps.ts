/**
 * Step handlers.
 *
 * Each handler receives the resolved run context and returns a StepResult.
 * Handlers never write run state themselves — the executor owns status
 * transitions so that every step is recorded consistently, including failures.
 */
import { adminGraphQL } from "@/lib/hasura/admin";
import { serverEnv } from "@/lib/env";
import { safeFetch, assertPublicUrl, BlockedUrlError } from "@/lib/security";
import { renderTemplate, renderDeep, resolvePath, asString } from "./template";
import type { Json, StepContext, StepResult, StepType } from "./types";

/** Step types whose failures are worth retrying: network-bound, side-effect free. */
export const RETRYABLE: ReadonlySet<StepType> = new Set<StepType>([
  "llm_call",
  "http_request",
]);

export class StepFailure extends Error {
  readonly retryable: boolean;
  constructor(message: string, retryable = true) {
    super(message);
    this.name = "StepFailure";
    this.retryable = retryable;
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Runs `fn` with bounded retries and exponential backoff.
 *
 * `onAttempt` persists attempt_count so the UI shows retries as they happen
 * rather than only in the final record.
 */
export async function withRetry<T>(
  fn: () => Promise<T>,
  attempts: number,
  onAttempt: (attempt: number) => Promise<void>,
): Promise<T> {
  let lastError: unknown;

  for (let attempt = 1; attempt <= attempts; attempt++) {
    await onAttempt(attempt);
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      const retryable = !(error instanceof StepFailure) || error.retryable;
      if (!retryable || attempt === attempts) break;
      // 500ms, 1s, 2s ...
      await sleep(500 * 2 ** (attempt - 1));
    }
  }

  throw lastError;
}

// ---------------------------------------------------------------------------
// llm_call
// ---------------------------------------------------------------------------

interface GeminiResponse {
  candidates?: {
    content?: { parts?: { text?: string }[] };
    finishReason?: string;
  }[];
  promptFeedback?: { blockReason?: string };
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    thoughtsTokenCount?: number;
    totalTokenCount?: number;
  };
}

/** Words that make an incident report read as urgent. */
const URGENCY_SIGNALS =
  /\b(down|outage|urgent|critical|breach|emergency|failing|failure|sev-?1|p0|data loss)\b/i;

/**
 * Deterministic stand-in for a completion when no API key is configured.
 *
 * It must NOT echo the prompt. An echo trivially satisfies a downstream
 * `conditional_branch` that tests `contains "URGENT"` — the branch then matches
 * the instructions rather than any classification, which looks like a passing
 * demo while actually testing nothing.
 *
 * A step may set `stub_response` to pin the output exactly. Otherwise, when the
 * prompt offers exactly two ALL-CAPS labels (the classification shape), one is
 * chosen by keyword. That keeps the branch genuinely responsive to the input:
 * changing the incident text flips the path taken.
 */
function stubCompletion(prompt: string, config: Record<string, Json>): string {
  const pinned = asString(config.stub_response).trim();
  if (pinned) return pinned;

  const labels = [...new Set(prompt.match(/\b[A-Z]{3,}\b/g) ?? [])];
  if (labels.length === 2) {
    const [first, second] = labels;
    const urgentish = labels.find((l) => URGENCY_SIGNALS.test(l)) ?? first;
    const calm = labels.find((l) => l !== urgentish) ?? second;

    // Strip the label words themselves before scoring. They appear in the
    // instructions ("answer URGENT or NORMAL"), so leaving them in would make
    // every prompt score as urgent regardless of the incident text.
    const body = labels.reduce((acc, label) => acc.split(label).join(" "), prompt);
    return URGENCY_SIGNALS.test(body) ? urgentish : calm;
  }

  return "[stubbed] No GEMINI_API_KEY is configured, so no model was called.";
}

async function llmCall(ctx: StepContext): Promise<StepResult> {
  const config = renderDeep(ctx.step.config as Json, ctx.context) as Record<string, Json>;
  const prompt = asString(config.prompt).trim();
  const system = asString(config.system).trim();

  // Generous default. Current Gemini models are "thinking" models: they spend
  // output budget on internal reasoning before emitting any visible text, so a
  // budget sized for the answer alone ("one word") returns a candidate with no
  // text at all and finishReason MAX_TOKENS. Headroom is cheap; a starved
  // budget fails the whole run.
  const maxOutputTokens = Math.max(64, Number(config.max_output_tokens ?? 1024));

  // thinkingConfig is sent ONLY when a step asks for it. It is not universally
  // accepted — models that do not support it reject the whole request with
  // 400 INVALID_ARGUMENT rather than ignoring the field, so sending it by
  // default breaks every model that lacks it. Omitting it lets each model
  // apply its own default, which is the portable behaviour.
  const rawThinking = config.thinking_budget;
  const thinkingBudget =
    rawThinking === undefined || rawThinking === null ? null : Number(rawThinking);

  if (!prompt) throw new StepFailure("llm_call step has an empty prompt", false);

  // Stub path, used when GEMINI_API_KEY is absent. Always disclosed via
  // `stubbed: true` so a stubbed run is never mistaken for a real one.
  if (!serverEnv.geminiApiKey) {
    await sleep(1200); // artificial delay, see README
    return {
      output: { text: stubCompletion(prompt, config), model: "stub", stubbed: true, prompt },
    };
  }

  const model = serverEnv.geminiModel;
  const url =
    `https://generativelanguage.googleapis.com/v1beta/models/` +
    `${encodeURIComponent(model)}:generateContent`;

  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      // Header rather than ?key= so the secret never lands in a URL that could
      // be logged by an intermediary.
      "x-goog-api-key": serverEnv.geminiApiKey,
    },
    body: JSON.stringify({
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
      generationConfig: {
        maxOutputTokens,
        temperature: 0.2,
        ...(thinkingBudget === null ? {} : { thinkingConfig: { thinkingBudget } }),
      },
    }),
    signal: AbortSignal.timeout(30_000),
  });

  if (!response.ok) {
    const body = await response.text().catch(() => "");
    // 4xx other than 429 is a bad request; retrying will not help.
    const retryable = response.status === 429 || response.status >= 500;

    // Collapse whitespace and keep enough of the body to be actionable. A 429
    // names the specific quota that was exhausted (per-minute vs per-day) and
    // often a retryDelay — truncating that away leaves an operator unable to
    // tell a 60-second blip from a spent daily allowance.
    const detail = body.replace(/\s+/g, " ").trim().slice(0, 1200);
    const retryAfter = response.headers.get("retry-after");

    throw new StepFailure(
      `Gemini returned HTTP ${response.status}` +
        (retryAfter ? ` (retry-after: ${retryAfter}s)` : "") +
        `: ${detail}`,
      retryable,
    );
  }

  const payload = (await response.json()) as GeminiResponse;

  if (payload.promptFeedback?.blockReason) {
    throw new StepFailure(
      `Gemini blocked the prompt: ${payload.promptFeedback.blockReason}`,
      false,
    );
  }

  const candidate = payload.candidates?.[0];
  const text = candidate?.content?.parts?.map((p) => p.text ?? "").join("") ?? "";

  if (!text) {
    const reason = candidate?.finishReason ?? "unknown";
    const thoughts = payload.usageMetadata?.thoughtsTokenCount ?? 0;

    // MAX_TOKENS with no text means the budget was spent before any answer was
    // produced — retrying identical parameters just burns quota.
    const budgetExhausted = reason === "MAX_TOKENS";

    throw new StepFailure(
      `Gemini returned no text (finishReason: ${reason}` +
        (thoughts ? `, ${thoughts} thinking tokens` : "") +
        `, maxOutputTokens: ${maxOutputTokens}).` +
        (budgetExhausted
          ? " The output budget was consumed before any text was emitted." +
            " Raise max_output_tokens on this step, or keep thinking_budget at 0."
          : ""),
      !budgetExhausted,
    );
  }

  return {
    output: {
      text: text.trim(),
      model,
      stubbed: false,
      prompt,
      finish_reason: candidate?.finishReason ?? null,
    },
  };
}

// ---------------------------------------------------------------------------
// http_request
// ---------------------------------------------------------------------------

async function httpRequest(ctx: StepContext): Promise<StepResult> {
  const config = renderDeep(ctx.step.config as Json, ctx.context) as Record<string, Json>;
  const url = asString(config.url).trim();
  const method = (asString(config.method, "GET") || "GET").toUpperCase();

  if (!url) throw new StepFailure("http_request step has no url", false);

  const headers: Record<string, string> = { accept: "application/json" };
  if (config.headers && typeof config.headers === "object" && !Array.isArray(config.headers)) {
    for (const [k, v] of Object.entries(config.headers)) headers[k.toLowerCase()] = asString(v);
  }

  let body: string | undefined;
  if (config.body !== undefined && config.body !== null && method !== "GET" && method !== "HEAD") {
    body = typeof config.body === "string" ? config.body : JSON.stringify(config.body);
    headers["content-type"] ??= "application/json";
  }

  let response: Response;
  try {
    response = await safeFetch(url, { method, headers, body, timeoutMs: 20_000 });
  } catch (error) {
    if (error instanceof BlockedUrlError) {
      // A blocked target is a configuration problem, not a transient one.
      throw new StepFailure(error.message, false);
    }
    throw new StepFailure(
      `http_request failed: ${error instanceof Error ? error.message : String(error)}`,
      true,
    );
  }

  const text = await response.text();
  let parsed: Json;
  try {
    parsed = JSON.parse(text) as Json;
  } catch {
    parsed = text.slice(0, 10_000);
  }

  if (!response.ok) {
    throw new StepFailure(
      `http_request got HTTP ${response.status} from ${url}`,
      response.status === 429 || response.status >= 500,
    );
  }

  return { output: { status: response.status, body: parsed } };
}

// ---------------------------------------------------------------------------
// db_write
// ---------------------------------------------------------------------------

const INSERT_OUTPUT = /* GraphQL */ `
  mutation InsertWorkflowOutput($object: workflow_outputs_insert_input!) {
    insert_workflow_outputs_one(object: $object) {
      id
      key
    }
  }
`;

async function dbWrite(ctx: StepContext): Promise<StepResult> {
  const config = renderDeep(ctx.step.config as Json, ctx.context) as Record<string, Json>;
  const key = asString(config.key).trim() || ctx.step.name;
  // Default to the previous step's output, which is the common case.
  const value = config.value === undefined ? (ctx.context.last ?? null) : config.value;

  // NOTE: the target table is fixed. A step config selects a `key`, never a
  // table name — letting workflow config name an arbitrary table would let an
  // org write outside its own tenancy.
  const data = await adminGraphQL<{ insert_workflow_outputs_one: { id: string } }>(
    INSERT_OUTPUT,
    {
      object: {
        org_id: ctx.run.org_id,
        workflow_run_id: ctx.run.id,
        step_run_id: ctx.stepRunId,
        key,
        value,
      },
    },
  );

  return { output: { written: true, key, output_id: data.insert_workflow_outputs_one.id } };
}

// ---------------------------------------------------------------------------
// notify — implemented as an Event Trigger
// ---------------------------------------------------------------------------

const INSERT_NOTIFICATION = /* GraphQL */ `
  mutation InsertNotification($object: notifications_insert_input!) {
    insert_notifications_one(object: $object) {
      id
    }
  }
`;

async function notify(ctx: StepContext): Promise<StepResult> {
  const config = renderDeep(ctx.step.config as Json, ctx.context) as Record<string, Json>;
  const channel = asString(config.channel, "slack") || "slack";
  const subject = asString(config.subject, `Workflow ${ctx.run.workflow_id}`);
  const body = asString(config.body, asString(ctx.context.last));

  // The step only records the intent to notify. A Hasura Event Trigger on
  // `notifications` performs the delivery, which is what makes this an Event
  // Trigger step rather than an inline HTTP call — and means delivery is
  // retried by Hasura independently of the run.
  const data = await adminGraphQL<{ insert_notifications_one: { id: string } }>(
    INSERT_NOTIFICATION,
    {
      object: {
        org_id: ctx.run.org_id,
        workflow_run_id: ctx.run.id,
        step_run_id: ctx.stepRunId,
        channel,
        subject,
        body,
      },
    },
  );

  return {
    output: { queued: true, channel, notification_id: data.insert_notifications_one.id },
  };
}

// ---------------------------------------------------------------------------
// conditional_branch
// ---------------------------------------------------------------------------

function compare(left: Json | undefined, operator: string, right: Json): boolean {
  const leftStr = asString(left);
  const rightStr = asString(right);
  const leftNum = Number(leftStr);
  const rightNum = Number(rightStr);

  switch (operator) {
    case "equals":
      return leftStr.trim().toLowerCase() === rightStr.trim().toLowerCase();
    case "not_equals":
      return leftStr.trim().toLowerCase() !== rightStr.trim().toLowerCase();
    case "contains":
      return leftStr.toLowerCase().includes(rightStr.toLowerCase());
    case "not_contains":
      return !leftStr.toLowerCase().includes(rightStr.toLowerCase());
    case "gt":
      return Number.isFinite(leftNum) && Number.isFinite(rightNum) && leftNum > rightNum;
    case "lt":
      return Number.isFinite(leftNum) && Number.isFinite(rightNum) && leftNum < rightNum;
    case "regex":
      try {
        return new RegExp(rightStr, "i").test(leftStr);
      } catch {
        throw new StepFailure(`Invalid regex in conditional_branch: ${rightStr}`, false);
      }
    case "is_truthy":
      return Boolean(left) && leftStr.trim() !== "" && leftStr !== "false";
    default:
      throw new StepFailure(`Unknown conditional_branch operator: ${operator}`, false);
  }
}

function parseDirective(raw: Json | undefined, fallback: string) {
  const value = asString(raw, fallback) || fallback;
  if (value === "stop") return { kind: "stop" as const };
  if (value === "skip_next") return { kind: "skip_next" as const };
  if (value.startsWith("goto:")) {
    const position = Number(value.slice(5));
    if (!Number.isInteger(position) || position < 0) {
      throw new StepFailure(`Invalid goto target in conditional_branch: ${value}`, false);
    }
    return { kind: "goto" as const, position };
  }
  return { kind: "continue" as const };
}

async function conditionalBranch(ctx: StepContext): Promise<StepResult> {
  const config = ctx.step.config as Record<string, Json>;
  const sourcePath = asString(config.source, "last") || "last";
  const operator = asString(config.operator, "is_truthy") || "is_truthy";
  // The comparison value may itself reference the context.
  const expected = renderDeep(config.value ?? "", ctx.context);

  const actual = resolvePath(ctx.context, sourcePath);
  const matched = compare(actual, operator, expected);

  const control = matched
    ? parseDirective(config.on_true, "continue")
    : parseDirective(config.on_false, "skip_next");

  return {
    output: {
      matched,
      source: sourcePath,
      operator,
      expected,
      actual: actual ?? null,
      branch: matched ? "on_true" : "on_false",
      action: control.kind === "goto" ? `goto:${control.position}` : control.kind,
    },
    control,
  };
}

// ---------------------------------------------------------------------------

export type StepHandler = (ctx: StepContext) => Promise<StepResult>;

export const stepHandlers: Record<StepType, StepHandler> = {
  llm_call: llmCall,
  http_request: httpRequest,
  db_write: dbWrite,
  notify,
  conditional_branch: conditionalBranch,
  // approval_gate never reaches a handler: the executor detects it and pauses
  // the run before dispatching. Present so the record stays exhaustive.
  approval_gate: async () => {
    throw new StepFailure("approval_gate must be handled by the executor", false);
  },
};

export { assertPublicUrl, renderTemplate };

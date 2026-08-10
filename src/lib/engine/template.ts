import type { Json, RunContext } from "./types";

/**
 * Resolves a dotted path against the run context.
 *
 * Supports `steps.Classify.text`, `last.text`, `input.email`, and array
 * indexing via `items.0.name`.
 */
export function resolvePath(context: RunContext, path: string): Json | undefined {
  const segments = path.split(".").map((s) => s.trim()).filter(Boolean);
  let current: unknown = context;

  for (const segment of segments) {
    if (current === null || current === undefined) return undefined;
    if (typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[segment];
  }

  return current as Json | undefined;
}

/**
 * Interpolates `{{ path }}` placeholders in a string.
 *
 * Deliberately a dumb lookup rather than an expression evaluator: step configs
 * are user-authored and get rendered server-side, so anything that could
 * evaluate code here would be remote code execution.
 *
 * A placeholder that is the ENTIRE string resolves to the raw typed value, so
 * `{"value": "{{ last }}"}` keeps an object as an object instead of stringifying
 * it. Mixed strings always produce a string.
 */
export function renderTemplate(template: string, context: RunContext): Json {
  const whole = template.match(/^\s*\{\{\s*([^}]+?)\s*\}\}\s*$/);
  if (whole) {
    const value = resolvePath(context, whole[1]);
    return value === undefined ? "" : value;
  }

  return template.replace(/\{\{\s*([^}]+?)\s*\}\}/g, (_match, path: string) => {
    const value = resolvePath(context, path);
    if (value === undefined || value === null) return "";
    return typeof value === "string" ? value : JSON.stringify(value);
  });
}

/** Recursively renders every string in a config value. */
export function renderDeep(value: Json, context: RunContext): Json {
  if (typeof value === "string") return renderTemplate(value, context);
  if (Array.isArray(value)) return value.map((v) => renderDeep(v, context));
  if (value !== null && typeof value === "object") {
    const out: Record<string, Json> = {};
    for (const [k, v] of Object.entries(value)) out[k] = renderDeep(v, context);
    return out;
  }
  return value;
}

export function asString(value: Json | undefined, fallback = ""): string {
  if (value === undefined || value === null) return fallback;
  return typeof value === "string" ? value : JSON.stringify(value);
}

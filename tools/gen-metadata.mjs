#!/usr/bin/env node
/**
 * Generates Hasura table metadata for the AI Agent Workflow Builder.
 *
 * Why generate: permission Layer 1 rests on a single invariant — every rule for
 * owner/editor/viewer must join through org_members on BOTH user_id AND role.
 * Hand-writing ~15 files invites exactly one forgotten join, which silently
 * opens cross-org reads. Here the predicate exists once, in member().
 */
import { writeFileSync, mkdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const REPO = "/Users/sumerumoudgal/Downloads/AI-Agent-Workflow-Builder";
const TDIR = join(REPO, "nhost/metadata/databases/default/tables");
mkdirSync(TDIR, { recursive: true });

const USER = "X-Hasura-User-Id";
const ROLES = ["owner", "editor", "viewer"];
const WRITERS = ["owner", "editor"]; // viewer is read-only, everywhere

// ---------------------------------------------------------------------------
// The Layer 1 invariant, expressed exactly once.
//
// member('editor', ['workflow','organization']) =>
//   { workflow: { organization: { members: {
//       user_id: {_eq: X-Hasura-User-Id}, role: {_eq: editor} } } } }
//
// Both conditions land on the SAME org_members row (Hasura compiles an array
// relationship filter to a single EXISTS), so holding `editor` in org A grants
// nothing in org B, and asserting x-hasura-role: owner without a matching
// membership row resolves to zero rows.
// ---------------------------------------------------------------------------
function member(role, path = []) {
  let node = { members: { user_id: { _eq: USER }, role: { _eq: role } } };
  for (let i = path.length - 1; i >= 0; i--) node = { [path[i]]: node };
  return node;
}

const and = (...parts) => ({ _and: parts.filter(Boolean) });

// ------------------------------- YAML emitter ------------------------------
const pad = (n) => " ".repeat(n);
const BARE = /^[A-Za-z_][A-Za-z0-9_\-.\/]*$/;
const RESERVED = ["true", "false", "null", "yes", "no", "on", "off", "y", "n"];

function scalar(v) {
  if (typeof v === "boolean" || typeof v === "number") return String(v);
  const s = String(v);
  if (BARE.test(s) && !RESERVED.includes(s.toLowerCase())) return s;
  return '"' + s.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
}

function lines(value, indent) {
  const out = [];
  if (Array.isArray(value)) {
    for (const item of value) {
      if (item !== null && typeof item === "object") {
        const sub = lines(item, indent + 2);
        sub[0] = pad(indent) + "- " + sub[0].trimStart();
        out.push(...sub);
      } else {
        out.push(pad(indent) + "- " + scalar(item));
      }
    }
    return out;
  }
  for (const [k, v] of Object.entries(value)) {
    if (v === undefined) continue;
    if (Array.isArray(v)) {
      if (v.length === 0) out.push(pad(indent) + k + ": []");
      else {
        out.push(pad(indent) + k + ":");
        out.push(...lines(v, indent));
      }
    } else if (v !== null && typeof v === "object") {
      if (Object.keys(v).length === 0) out.push(pad(indent) + k + ": {}");
      else {
        out.push(pad(indent) + k + ":");
        out.push(...lines(v, indent + 2));
      }
    } else if (v === null) {
      out.push(pad(indent) + k + ": null");
    } else {
      out.push(pad(indent) + k + ": " + scalar(v));
    }
  }
  return out;
}

function writeTable(file, doc, banner) {
  const body = lines(doc, 0).join("\n");
  const head = banner ? banner.split("\n").map((l) => "# " + l).join("\n") + "\n" : "";
  writeFileSync(join(TDIR, file), head + body + "\n");
  return file;
}

// --------------------------- permission builders ---------------------------
const sel = (role, path, columns, extra) => ({
  role,
  permission: {
    columns,
    filter: extra ? and(member(role, path), extra) : member(role, path),
    allow_aggregations: true,
  },
});

const ins = (role, path, columns, extra, presets) => ({
  role,
  permission: {
    check: extra ? and(member(role, path), extra) : member(role, path),
    columns,
    ...(presets ? { set: presets } : {}),
  },
});

const upd = (role, path, columns, extra) => ({
  role,
  permission: {
    // filter = rows they may target; check = what the row must still satisfy
    // afterwards. Both are needed: without `check`, an editor could UPDATE an
    // existing llm_call step's type to db_write and escape Layer 2.
    filter: extra ? and(member(role, path), extra) : member(role, path),
    check: extra ? and(member(role, path), extra) : member(role, path),
    columns,
  },
});

const del = (role, path, extra) => ({
  role,
  permission: { filter: extra ? and(member(role, path), extra) : member(role, path) },
});

const tbl = (name, schema = "public") => ({ name, schema });
const files = [];

// ===========================================================================
// Reference tables.
//
// These are the ONLY tables with an unscoped `{}` filter. They hold no tenant
// data — just the closed sets of step types, trigger types and statuses that
// the builder UI renders as dropdowns. Scoping them by org would be meaningless.
// ===========================================================================
for (const [t, cols] of [
  ["org_roles", ["value", "description"]],
  ["step_types", ["value", "description", "privileged"]],
  ["trigger_types", ["value", "description", "privileged"]],
  ["run_statuses", ["value", "description"]],
  ["step_run_statuses", ["value", "description"]],
]) {
  files.push(
    writeTable(
      `public_${t}.yaml`,
      {
        table: tbl(t),
        // NOT marked `is_enum`. Hasura only accepts an enum table with exactly
        // one primary key plus at most one comment column, and step_types /
        // trigger_types carry the `privileged` flag that permission Layer 2
        // reads. Keeping them as ordinary lookup tables preserves both the
        // foreign-key integrity and the attribute, at the cost of GraphQL enum
        // types we do not need — every code path passes these as strings.
        select_permissions: ROLES.map((r) => ({
          role: r,
          permission: { columns: cols, filter: {} },
        })),
      },
      `Reference/lookup table. Deliberately unscoped: contains no tenant data.`,
    ),
  );
}

// =============================== organizations =============================
files.push(
  writeTable(
    "public_organizations.yaml",
    {
      table: tbl("organizations"),
      array_relationships: [
        { name: "members", using: { foreign_key_constraint_on: { table: tbl("org_members"), column: "org_id" } } },
        { name: "workflows", using: { foreign_key_constraint_on: { table: tbl("workflows"), column: "org_id" } } },
        { name: "runs", using: { foreign_key_constraint_on: { table: tbl("workflow_runs"), column: "org_id" } } },
      ],
      object_relationships: [
        {
          name: "usage",
          using: {
            manual_configuration: {
              remote_table: tbl("org_usage_summary"),
              column_mapping: { id: "org_id" },
            },
          },
        },
      ],
      select_permissions: [
        // Bootstrap rule, paired with the one on org_members: lets the org
        // switcher render names for every org you belong to, regardless of
        // which role you hold in each. Still scoped to your own memberships.
        {
          role: "user",
          permission: {
            columns: ["id", "name", "slug"],
            filter: { members: { user_id: { _eq: USER } } },
          },
        },
        ...ROLES.map((r) =>
          sel(r, [], [
            "id", "name", "slug", "quota_limit", "quota_used",
            "quota_exhausted", "quota_period_start", "created_at", "updated_at",
          ]),
        ),
      ],
      // Owners may rename their org but NOT edit quota columns. Quota is a
      // billing concern; letting an owner raise their own limit would make
      // enforcement decorative.
      update_permissions: [upd("owner", [], ["name"])],
    },
    "Owner update is restricted to 'name': quota_limit/quota_used are\nbilling-owned and are never client-writable.",
  ),
);

// ================================ org_members ==============================
files.push(
  writeTable(
    "public_org_members.yaml",
    {
      table: tbl("org_members"),
      object_relationships: [
        { name: "organization", using: { foreign_key_constraint_on: "org_id" } },
        { name: "user", using: { foreign_key_constraint_on: "user_id" } },
        { name: "org_role", using: { foreign_key_constraint_on: "role" } },
      ],
      select_permissions: [
        // Bootstrap rule. A user who is `owner` in org A and `viewer` in org B
        // cannot enumerate both under any single org role, so the org switcher
        // would only ever show one of them. The default `user` role sees its
        // OWN membership rows and nothing else — it reveals which orgs you
        // belong to and with what role, which you already know.
        {
          role: "user",
          permission: {
            columns: ["id", "org_id", "user_id", "role", "created_at"],
            filter: { user_id: { _eq: USER } },
          },
        },
        ...ROLES.map((r) =>
          sel(r, ["organization"], ["id", "org_id", "user_id", "role", "created_at"]),
        ),
      ],
      // Membership management is owner-only — this is the `editor cannot manage
      // members` rule from Layer 1.
      insert_permissions: [ins("owner", ["organization"], ["org_id", "user_id", "role"])],
      update_permissions: [upd("owner", ["organization"], ["role"])],
      delete_permissions: [del("owner", ["organization"])],
    },
    `Membership is owner-only. editor/viewer get select within their own org.`,
  ),
);

// ================================= workflows ===============================
files.push(
  writeTable(
    "public_workflows.yaml",
    {
      table: tbl("workflows"),
      object_relationships: [
        { name: "organization", using: { foreign_key_constraint_on: "org_id" } },
      ],
      array_relationships: [
        { name: "steps", using: { foreign_key_constraint_on: { table: tbl("workflow_steps"), column: "workflow_id" } } },
        { name: "triggers", using: { foreign_key_constraint_on: { table: tbl("workflow_triggers"), column: "workflow_id" } } },
        { name: "runs", using: { foreign_key_constraint_on: { table: tbl("workflow_runs"), column: "workflow_id" } } },
      ],
      select_permissions: ROLES.map((r) =>
        sel(r, ["organization"], [
          "id", "org_id", "name", "description", "is_active",
          "created_by", "created_at", "updated_at",
        ]),
      ),
      insert_permissions: WRITERS.map((r) =>
        ins(r, ["organization"], ["org_id", "name", "description", "is_active"], null, {
          created_by: USER,
        }),
      ),
      update_permissions: WRITERS.map((r) =>
        upd(r, ["organization"], ["name", "description", "is_active"]),
      ),
      delete_permissions: WRITERS.map((r) => del(r, ["organization"])),
    },
    `created_by is a column preset, so a client cannot forge authorship.`,
  ),
);

// =============================== workflow_steps ============================
// Layer 2 lives here. `step_type.privileged` is read from the reference table
// rather than hardcoding names, so adding a privileged type is a data change.
const NOT_PRIVILEGED_STEP = { step_type: { privileged: { _eq: false } } };

files.push(
  writeTable(
    "public_workflow_steps.yaml",
    {
      table: tbl("workflow_steps"),
      object_relationships: [
        { name: "workflow", using: { foreign_key_constraint_on: "workflow_id" } },
        { name: "step_type", using: { foreign_key_constraint_on: "type" } },
      ],
      select_permissions: ROLES.map((r) =>
        sel(r, ["workflow", "organization"], [
          "id", "workflow_id", "position", "type", "name", "config",
          "created_at", "updated_at",
        ]),
      ),
      insert_permissions: [
        // owner: any step type, including db_write and notify
        ins("owner", ["workflow", "organization"], ["workflow_id", "position", "type", "name", "config"]),
        // editor: non-privileged step types only
        ins("editor", ["workflow", "organization"], ["workflow_id", "position", "type", "name", "config"], NOT_PRIVILEGED_STEP),
      ],
      update_permissions: [
        upd("owner", ["workflow", "organization"], ["position", "type", "name", "config"]),
        upd("editor", ["workflow", "organization"], ["position", "type", "name", "config"], NOT_PRIVILEGED_STEP),
      ],
      delete_permissions: [
        del("owner", ["workflow", "organization"]),
        del("editor", ["workflow", "organization"], NOT_PRIVILEGED_STEP),
      ],
    },
    `LAYER 2: editor rules carry step_type.privileged = false, so only an owner\ncan add or convert a step to db_write / notify. The update rule applies the\nconstraint to BOTH filter and check, closing the edit-after-create bypass.`,
  ),
);

// ============================= workflow_triggers ===========================
const NOT_PRIVILEGED_TRIGGER = { trigger_type: { privileged: { _eq: false } } };
const TRIGGER_COLS = [
  "id", "workflow_id", "type", "is_active", "config",
  "cron_expression", "watched_table", "last_fired_at", "created_at", "updated_at",
];

files.push(
  writeTable(
    "public_workflow_triggers.yaml",
    {
      table: tbl("workflow_triggers"),
      object_relationships: [
        { name: "workflow", using: { foreign_key_constraint_on: "workflow_id" } },
        { name: "trigger_type", using: { foreign_key_constraint_on: "type" } },
      ],
      select_permissions: [
        // Only owners may read webhook_secret — it is a bearer credential that
        // starts runs without authentication.
        sel("owner", ["workflow", "organization"], [...TRIGGER_COLS, "webhook_secret"]),
        sel("editor", ["workflow", "organization"], TRIGGER_COLS),
        sel("viewer", ["workflow", "organization"], TRIGGER_COLS),
      ],
      insert_permissions: [
        ins("owner", ["workflow", "organization"], [
          "workflow_id", "type", "is_active", "config",
          "webhook_secret", "cron_expression", "watched_table",
        ]),
        ins("editor", ["workflow", "organization"], [
          "workflow_id", "type", "is_active", "config",
          "cron_expression", "watched_table",
        ], NOT_PRIVILEGED_TRIGGER),
      ],
      update_permissions: [
        upd("owner", ["workflow", "organization"], [
          "type", "is_active", "config", "webhook_secret", "cron_expression", "watched_table",
        ]),
        upd("editor", ["workflow", "organization"], [
          "is_active", "config", "cron_expression", "watched_table",
        ], NOT_PRIVILEGED_TRIGGER),
      ],
      delete_permissions: [
        del("owner", ["workflow", "organization"]),
        del("editor", ["workflow", "organization"], NOT_PRIVILEGED_TRIGGER),
      ],
    },
    `LAYER 2: webhook is a privileged trigger type, so only an owner can create\none. webhook_secret is additionally hidden from editor/viewer select — it is\na bearer token that starts runs with no user identity attached.`,
  ),
);

// ============================== workflow_runs ==============================
// Read-only for every role. Runs are created and advanced exclusively by the
// Action handlers using the admin secret. If `editor` could insert a run
// directly it would bypass the role check AND the quota reservation.
files.push(
  writeTable(
    "public_workflow_runs.yaml",
    {
      table: tbl("workflow_runs"),
      object_relationships: [
        { name: "workflow", using: { foreign_key_constraint_on: "workflow_id" } },
        { name: "organization", using: { foreign_key_constraint_on: "org_id" } },
      ],
      array_relationships: [
        { name: "step_runs", using: { foreign_key_constraint_on: { table: tbl("step_runs"), column: "workflow_run_id" } } },
      ],
      select_permissions: ROLES.map((r) =>
        sel(r, ["organization"], [
          "id", "workflow_id", "org_id", "status", "trigger_type", "triggered_by",
          "context", "current_position", "error", "started_at", "finished_at",
        ]),
      ),
    },
    `NO insert/update/delete for any role — see the write-up. Runs are written\nonly by the Action handlers, so triggering always passes the role check and\nthe atomic quota reservation.`,
  ),
);

// ================================= step_runs ===============================
// Also read-only. Critically, `approved_by`/`approved_at` are not client-
// writable: if they were, an editor could approve a gate with a plain mutation
// and never go through approveStep's role check.
files.push(
  writeTable(
    "public_step_runs.yaml",
    {
      table: tbl("step_runs"),
      object_relationships: [
        { name: "workflow_run", using: { foreign_key_constraint_on: "workflow_run_id" } },
        { name: "workflow_step", using: { foreign_key_constraint_on: "workflow_step_id" } },
        { name: "approver", using: { foreign_key_constraint_on: "approved_by" } },
      ],
      select_permissions: ROLES.map((r) =>
        sel(r, ["workflow_run", "organization"], [
          "id", "workflow_run_id", "workflow_step_id", "position", "type", "name",
          "status", "input", "output", "error", "attempt_count",
          "approved_by", "approved_at", "started_at", "finished_at", "created_at",
        ]),
      ),
    },
    `NO write permissions. approved_by/approved_at are set only by the approveStep\nAction handler, which is what makes the approval gate unbypassable by a raw\nGraphQL mutation. This is the table the live subscription reads.`,
  ),
);

// ---------------------- side-effect / supporting tables --------------------
files.push(
  writeTable("public_workflow_outputs.yaml", {
    table: tbl("workflow_outputs"),
    object_relationships: [
      { name: "organization", using: { foreign_key_constraint_on: "org_id" } },
      { name: "workflow_run", using: { foreign_key_constraint_on: "workflow_run_id" } },
    ],
    select_permissions: ROLES.map((r) =>
      sel(r, ["organization"], ["id", "org_id", "workflow_run_id", "step_run_id", "key", "value", "created_at"]),
    ),
  }, `Written only by db_write steps in the executor (admin). Read-scoped by org.`),
);

files.push(
  writeTable("public_notifications.yaml", {
    table: tbl("notifications"),
    object_relationships: [
      { name: "organization", using: { foreign_key_constraint_on: "org_id" } },
      { name: "workflow_run", using: { foreign_key_constraint_on: "workflow_run_id" } },
    ],
    select_permissions: ROLES.map((r) =>
      sel(r, ["organization"], [
        "id", "org_id", "workflow_run_id", "step_run_id", "channel",
        "subject", "body", "status", "delivered_at", "error", "created_at",
      ]),
    ),
    // A `notify` step inserts here; this Event Trigger performs the delivery.
    // That is what makes notify an Event Trigger rather than an inline HTTP call.
    event_triggers: [
      {
        name: "notification_created",
        definition: { enable_manual: true, insert: { columns: "*" } },
        retry_conf: { interval_sec: 10, num_retries: 3, timeout_sec: 60 },
        webhook_from_env: "WORKFLOW_HANDLER_NOTIFY_URL",
        headers: [{ name: "x-workflow-webhook-secret", value_from_env: "WORKFLOW_WEBHOOK_SECRET" }],
      },
    ],
  }, `notify steps insert here; the Event Trigger below delivers the alert.`),
);

files.push(
  writeTable("public_leads.yaml", {
    table: tbl("leads"),
    object_relationships: [{ name: "organization", using: { foreign_key_constraint_on: "org_id" } }],
    select_permissions: ROLES.map((r) =>
      sel(r, ["organization"], ["id", "org_id", "email", "company", "note", "created_at"]),
    ),
    insert_permissions: WRITERS.map((r) =>
      ins(r, ["organization"], ["org_id", "email", "company", "note"]),
    ),
    // Database-event trigger type: inserting a lead starts any workflow whose
    // active database_event trigger watches 'leads'.
    event_triggers: [
      {
        name: "lead_created",
        definition: { enable_manual: true, insert: { columns: "*" } },
        retry_conf: { interval_sec: 10, num_retries: 2, timeout_sec: 60 },
        webhook_from_env: "WORKFLOW_HANDLER_DB_EVENT_URL",
        headers: [{ name: "x-workflow-webhook-secret", value_from_env: "WORKFLOW_WEBHOOK_SECRET" }],
      },
    ],
  }, `Watched table demonstrating the database_event trigger type.`),
);

// ---------------------------- aggregation view -----------------------------
files.push(
  writeTable("public_org_usage_summary.yaml", {
    table: tbl("org_usage_summary"),
    object_relationships: [
      {
        name: "organization",
        using: {
          manual_configuration: {
            remote_table: tbl("organizations"),
            column_mapping: { org_id: "id" },
          },
        },
      },
    ],
    select_permissions: ROLES.map((r) =>
      sel(r, ["organization"], [
        "org_id", "period_start", "quota_limit", "quota_used", "quota_remaining",
        "runs_this_month", "runs_succeeded_this_month", "runs_failed_this_month",
        "runs_paused", "avg_run_seconds_this_month",
      ]),
    ),
  }, `Required aggregation: per-org usage for the current month.\nA view has no FKs, so org scope is reached through a manual relationship.`),
);

// --------------------------------- indexes ---------------------------------
// Merge into tables.yaml rather than replacing it. The Nhost CLI tracks the
// auth_* and storage_* tables and lists them here too; overwriting would
// untrack them and break Auth and Storage.
{
  const path = join(TDIR, "tables.yaml");
  const existing = existsSync(path) ? readFileSync(path, "utf8") : "";
  const foreign = existing
    .split("\n")
    .map((line) => line.match(/^-\s*"!include\s+(.+?)"\s*$/)?.[1])
    .filter((name) => name && !name.startsWith("public_"));

  const all = [...new Set([...foreign, ...files])].sort();
  writeFileSync(path, all.map((f) => `- "!include ${f}"`).join("\n") + "\n");
}

mkdirSync(join(REPO, "nhost/metadata/databases/default/functions"), { recursive: true });
writeFileSync(join(REPO, "nhost/metadata/databases/default/functions/functions.yaml"), "[]\n");

writeFileSync(
  join(REPO, "nhost/metadata/databases/databases.yaml"),
  `- name: default
  kind: postgres
  configuration:
    connection_info:
      database_url:
        from_env: HASURA_GRAPHQL_DATABASE_URL
      isolation_level: read-committed
      use_prepared_statements: true
  tables: "!include default/tables/tables.yaml"
  functions: "!include default/functions/functions.yaml"
`,
);

writeFileSync(join(REPO, "nhost/metadata/version.yaml"), "version: 3\n");

console.log(`Wrote ${files.length} table files:`);
for (const f of files.sort()) console.log("  " + f);

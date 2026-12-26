// Family Board API — private shortcut for Muse (the assistant) to read and
// update the board without a browser sign-in.
//
// Security model:
//   * Caller must send header `x-board-key` equal to env BOARD_API_KEY.
//     Missing env or mismatched key => 401, fail closed.
//   * Database access uses the new secret key (SUPABASE_SECRET_KEYS
//     JSON, ['default'], apikey header only — sb_secret keys are not JWTs
//     and must not go in Authorization), falling back to legacy
//     SUPABASE_SERVICE_ROLE_KEY (apikey + Bearer) if secret keys are
//     absent. Supabase injects both into Edge Functions automatically.
//     Either bypasses RLS, so this
//     function is the gate: it only ever touches the one fixed household,
//     only performs the whitelisted actions below, and authors everything
//     as the Muse member. The service-role key never leaves this function
//     and is never logged.
//   * Deploy with Verify JWT OFF (the caller is a server script with its
//     own key, not a signed-in user). See README.md in this folder.
//
// No external imports: Deno.serve + fetch to PostgREST only.

const HOUSEHOLD_ID = "11111111-1111-1111-1111-111111111111";
const MUSE_MEMBER_ID = "66666666-6666-6666-6666-666666666666";

const STATUSES = ["todo", "doing", "question", "waiting", "done"];
const CATEGORIES = ["project", "fix", "buy", "errand", "chore", "homework"];
const REPEAT_TYPES = ["none", "daily", "weekly", "monthly"];
function repeatColumns(body: Record<string, unknown>, fallbackDaily: boolean) {
  const inferred = body.repeat_weekdays !== undefined || body.repeat_weekday !== undefined
    ? "weekly"
    : body.repeat_monthday !== undefined ? "monthly"
    : fallbackDaily ? "daily" : "none";
  const repeat = oneOf(body.repeat_type, REPEAT_TYPES, inferred);
  if (!repeat) return null;
  const wd = body.repeat_weekday, md = body.repeat_monthday;
  // Weekly: repeat_weekdays array (e.g. [0,3,5] Sun/Wed/Fri) wins;
  // legacy single repeat_weekday still accepted. First day is stored
  // in repeat_weekday as the fallback for older clients.
  let weekdays: number[] | null = null;
  if (repeat === "weekly") {
    if (body.repeat_weekdays !== undefined && body.repeat_weekdays !== null) {
      const arr = body.repeat_weekdays;
      if (!Array.isArray(arr) || arr.length < 1 || arr.length > 7 ||
          !arr.every((d) => Number.isInteger(d) && d >= 0 && d <= 6)) return null;
      weekdays = [...new Set(arr as number[])].sort((a, b) => a - b);
    } else if (Number.isInteger(wd) && (wd as number) >= 0 && (wd as number) <= 6) {
      weekdays = [wd as number];
    } else return null;
  }
  if (repeat === "monthly" && !(Number.isInteger(md) && (md as number) >= 1 && (md as number) <= 31)) return null;
  return { repeat_type: repeat,
    repeat_weekday: weekdays ? weekdays[0] : null,
    repeat_weekdays: weekdays,
    repeat_monthday: repeat === "monthly" ? md : null, daily: repeat === "daily" };
}
const PRIORITIES = ["low", "medium", "high", "urgent"];

// Single assignees by friendly name -> member id.
const ASSIGNEE_MEMBERS: Record<string, string> = {
  jesse: "22222222-2222-2222-2222-222222222222",
  kristen: "33333333-3333-3333-3333-333333333333",
  sereane: "44444444-4444-4444-4444-444444444444",
};
// Combo assignees stored in items.assignee_group.
const ASSIGNEE_GROUPS = [
  "mom_or_dad", "mom_or_sereane", "dad_or_sereane",
  "mom_and_dad", "mom_and_sereane", "dad_and_sereane", "everyone",
];

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function fail(status: number, error: string): Response {
  return json({ ok: false, error }, status);
}

// Constant-time-ish compare: always walks the longer string so the loop
// count does not leak where the first mismatch is.
function keysMatch(given: string, expected: string): boolean {
  const len = Math.max(given.length, expected.length);
  let diff = given.length ^ expected.length;
  for (let i = 0; i < len; i++) {
    diff |= (given.charCodeAt(i) || 0) ^ (expected.charCodeAt(i) || 0);
  }
  return diff === 0;
}

// --- PostgREST helpers -------------------------------------------------------

function secretKey(): string {
  // New-style keys: SUPABASE_SECRET_KEYS is a JSON object keyed by name.
  try {
    const parsed = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") ?? "");
    if (parsed && typeof parsed === "object" &&
        typeof parsed.default === "string") {
      return parsed.default;
    }
  } catch { /* fall through to legacy */ }
  return "";
}

function dbHeaders(): Record<string, string> {
  const secret = secretKey();
  if (secret) {
    // sb_secret_... is not a JWT: apikey header ONLY, no Bearer.
    return { apikey: secret, "content-type": "application/json" };
  }
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  return {
    apikey: key,
    authorization: `Bearer ${key}`,
    "content-type": "application/json",
  };
}

// Sanitized PostgREST error for debugging: code/message/hint only,
// truncated, with anything key-shaped scrubbed. Never includes headers.
function dbFail(label: string, status: number, data: unknown): Response {
  let detail = "";
  if (data && typeof data === "object") {
    const d = data as Record<string, unknown>;
    const parts = [d.code, d.message, d.hint]
      .filter((v) => typeof v === "string" && v)
      .map((v) => String(v));
    detail = parts.join(": ");
  } else if (typeof data === "string") {
    detail = data;
  }
  detail = detail
    .replace(/sb_(secret|publishable)_[A-Za-z0-9_-]+/g, "[redacted]")
    .replace(/eyJ[A-Za-z0-9_-]{10,}(\.[A-Za-z0-9_-]+){0,2}/g, "[redacted]")
    .slice(0, 300);
  return fail(502, detail ? `${label} (${status}: ${detail})` : `${label} (${status})`);
}

async function db(
  path: string,
  init: { method?: string; body?: unknown; prefer?: string } = {},
): Promise<{ status: number; data: unknown }> {
  const base = (Deno.env.get("SUPABASE_URL") ?? "").replace(/\/$/, "");
  const headers = dbHeaders();
  if (init.prefer) headers["prefer"] = init.prefer;
  const res = await fetch(`${base}/rest/v1/${path}`, {
    method: init.method ?? "GET",
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status: res.status, data };
}

// Next sort_order at the end of a column: current max + 1 (1 if empty).
async function nextSortOrder(status: string): Promise<number> {
  const q = `items?household_id=eq.${HOUSEHOLD_ID}&status=eq.${status}` +
    `&select=sort_order&order=sort_order.desc&limit=1`;
  const { status: code, data } = await db(q);
  if (code >= 300 || !Array.isArray(data) || data.length === 0) return 1;
  const max = Number((data[0] as { sort_order?: unknown }).sort_order);
  return Number.isFinite(max) ? max + 1 : 1;
}

// --- Validation helpers ------------------------------------------------------

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

// Returns the trimmed string, or null if absent/not a string/too long.
function str(
  v: unknown,
  max: number,
  required: boolean,
): string | null | undefined {
  if (v === undefined) return required ? null : undefined;
  if (typeof v !== "string") return null;
  const t = v.trim();
  if (required && t.length === 0) return null;
  if (t.length > max) return null;
  return t;
}

function oneOf(
  v: unknown,
  allowed: string[],
  fallback?: string,
): string | null {
  if (v === undefined) return fallback ?? null;
  return typeof v === "string" && allowed.includes(v) ? v : null;
}

function boolOr(v: unknown, fallback: boolean): boolean | null {
  if (v === undefined) return fallback;
  return typeof v === "boolean" ? v : null;
}

// due_date: undefined = leave alone, null = clear, "YYYY-MM-DD" = set.
function dueDate(v: unknown): string | null | undefined | false {
  if (v === undefined) return undefined;
  if (v === null) return null;
  if (typeof v !== "string" || !DATE_RE.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== v) {
    return false;
  }
  return v;
}

// Map the friendly assignee input to the two storage columns.
// Returns null on an unrecognized value.
function assigneeColumns(
  v: unknown,
): { assignee_member_id: string | null; assignee_group: string | null } | null {
  if (v === undefined || v === null) {
    // Legacy encoding: both null displays as "Mom or Dad".
    return { assignee_member_id: null, assignee_group: null };
  }
  if (typeof v !== "string") return null;
  const name = v.toLowerCase();
  if (name in ASSIGNEE_MEMBERS) {
    return { assignee_member_id: ASSIGNEE_MEMBERS[name], assignee_group: null };
  }
  if (ASSIGNEE_GROUPS.includes(name)) {
    return { assignee_member_id: null, assignee_group: name };
  }
  return null;
}

function uuid(v: unknown): string | null {
  return typeof v === "string" && UUID_RE.test(v) ? v : null;
}

// --- Actions -----------------------------------------------------------------

async function actionList(): Promise<Response> {
  const items = await db(
    `items?household_id=eq.${HOUSEHOLD_ID}` +
      `&select=id,title,notes,status,category,priority,assignee_member_id,` +
      `assignee_group,created_by_member_id,due_date,show_reminder,flagged,daily,repeat_type,` +
      `repeat_weekday,repeat_weekdays,repeat_monthday,streak,` +
      `times_done,last_done_date,sort_order,created_at,updated_at` +
      `&order=status.asc,sort_order.asc`,
  );
  if (items.status >= 300) return dbFail("items query failed", items.status, items.data);
  const comments = await db(
    `comments?household_id=eq.${HOUSEHOLD_ID}` +
      `&select=id,item_id,author_member_id,parent_id,body,created_at` +
      `&order=created_at.asc`,
  );
  if (comments.status >= 300) return dbFail("comments query failed", comments.status, comments.data);
  return json({ ok: true, items: items.data, comments: comments.data });
}

async function actionAdd(body: Record<string, unknown>): Promise<Response> {
  const title = str(body.title, 300, true);
  if (!title) return fail(400, "title is required (1-300 chars)");
  const notes = str(body.notes, 10000, false);
  if (notes === null) return fail(400, "notes must be a string <= 10000 chars");
  const status = oneOf(body.status, STATUSES, "todo");
  if (!status) return fail(400, `status must be one of ${STATUSES.join("/")}`);
  const category = oneOf(body.category, CATEGORIES, "errand");
  if (!category) {
    return fail(400, `category must be one of ${CATEGORIES.join("/")}`);
  }
  const priority = oneOf(body.priority, PRIORITIES, "medium");
  if (!priority) {
    return fail(400, `priority must be one of ${PRIORITIES.join("/")}`);
  }
  const assignee = assigneeColumns(body.assignee);
  if (!assignee) {
    return fail(
      400,
      "assignee must be jesse/kristen/sereane, a group id " +
        `(${ASSIGNEE_GROUPS.join("/")}), or null`,
    );
  }
  const due = dueDate(body.due_date);
  if (due === false) return fail(400, "due_date must be YYYY-MM-DD or null");
  const flagged = boolOr(body.flagged, false);
  if (flagged === null) return fail(400, "flagged must be a boolean");
  const showReminder = boolOr(body.show_reminder, true);
  if (showReminder === null) return fail(400, "show_reminder must be a boolean");
  const daily = boolOr(body.daily, false);
  if (daily === null) return fail(400, "daily must be a boolean");
  const repeat = repeatColumns(body, daily);
  if (!repeat) return fail(400, "repeat_type none/daily/weekly/monthly; weekly needs repeat_weekdays [0-6,...] or repeat_weekday 0-6, monthly needs repeat_monthday 1-31");

  const row = {
    household_id: HOUSEHOLD_ID,
    title,
    notes: notes ?? "",
    status,
    category,
    priority,
    ...assignee,
    created_by_member_id: MUSE_MEMBER_ID,
    due_date: due ?? null,
    show_reminder: showReminder,
    flagged,
    ...repeat,
    sort_order: await nextSortOrder(status),
  };
  const { status: code, data } = await db("items", {
    method: "POST",
    body: row,
    prefer: "return=representation",
  });
  if (code >= 300) return dbFail("insert failed", code, data);
  const item = Array.isArray(data) ? data[0] : data;
  return json({ ok: true, item }, 201);
}

async function actionComment(
  body: Record<string, unknown>,
): Promise<Response> {
  const itemId = uuid(body.item_id);
  if (!itemId) return fail(400, "item_id must be a uuid");
  const text = str(body.body, 5000, true);
  if (!text) return fail(400, "body is required (1-5000 chars)");
  let parentId: string | null = null;
  if (body.parent_id !== undefined && body.parent_id !== null) {
    parentId = uuid(body.parent_id);
    if (!parentId) return fail(400, "parent_id must be a uuid or null");
  }
  // The item must exist in this household (service role bypasses RLS, so
  // check explicitly rather than trusting the caller's id).
  const found = await db(
    `items?id=eq.${itemId}&household_id=eq.${HOUSEHOLD_ID}&select=id`,
  );
  if (found.status >= 300) return dbFail("item lookup failed", found.status, found.data);
  if (!Array.isArray(found.data) || found.data.length === 0) {
    return fail(404, "item not found");
  }
  const { status: code, data } = await db("comments", {
    method: "POST",
    body: {
      item_id: itemId,
      household_id: HOUSEHOLD_ID,
      author_member_id: MUSE_MEMBER_ID,
      parent_id: parentId,
      body: text,
    },
    prefer: "return=representation",
  });
  if (code >= 300) return dbFail("comment insert failed", code, data);
  const comment = Array.isArray(data) ? data[0] : data;
  return json({ ok: true, comment }, 201);
}

async function actionMove(body: Record<string, unknown>): Promise<Response> {
  const itemId = uuid(body.item_id);
  if (!itemId) return fail(400, "item_id must be a uuid");
  const status = oneOf(body.status, STATUSES);
  if (!status) return fail(400, `status must be one of ${STATUSES.join("/")}`);
  const { status: code, data } = await db(
    `items?id=eq.${itemId}&household_id=eq.${HOUSEHOLD_ID}`,
    {
      method: "PATCH",
      body: { status, sort_order: await nextSortOrder(status) },
      prefer: "return=representation",
    },
  );
  if (code >= 300) return dbFail("move failed", code, data);
  if (!Array.isArray(data) || data.length === 0) {
    return fail(404, "item not found");
  }
  return json({ ok: true, item: data[0] });
}

async function actionUpdate(body: Record<string, unknown>): Promise<Response> {
  const itemId = uuid(body.item_id);
  if (!itemId) return fail(400, "item_id must be a uuid");
  if (!isRecord(body.fields)) return fail(400, "fields object is required");
  const f = body.fields;
  const patch: Record<string, unknown> = {};

  if (f.title !== undefined) {
    const title = str(f.title, 300, true);
    if (!title) return fail(400, "title must be 1-300 chars");
    patch.title = title;
  }
  if (f.notes !== undefined) {
    const notes = str(f.notes, 10000, false);
    if (notes === null) return fail(400, "notes must be a string <= 10000 chars");
    patch.notes = notes ?? "";
  }
  if (f.priority !== undefined) {
    const priority = oneOf(f.priority, PRIORITIES);
    if (!priority) {
      return fail(400, `priority must be one of ${PRIORITIES.join("/")}`);
    }
    patch.priority = priority;
  }
  if (f.category !== undefined) {
    const category = oneOf(f.category, CATEGORIES);
    if (!category) {
      return fail(400, `category must be one of ${CATEGORIES.join("/")}`);
    }
    patch.category = category;
  }
  if (f.due_date !== undefined) {
    const due = dueDate(f.due_date);
    if (due === false) return fail(400, "due_date must be YYYY-MM-DD or null");
    patch.due_date = due ?? null;
  }
  if (f.flagged !== undefined) {
    const flagged = boolOr(f.flagged, false);
    if (flagged === null) return fail(400, "flagged must be a boolean");
    patch.flagged = flagged;
  }
  if (f.show_reminder !== undefined) {
    const showReminder = boolOr(f.show_reminder, true);
    if (showReminder === null) return fail(400, "show_reminder must be a boolean");
    patch.show_reminder = showReminder;
  }
  if (f.repeat_type !== undefined || f.daily !== undefined ||
      f.repeat_weekday !== undefined || f.repeat_weekdays !== undefined ||
      f.repeat_monthday !== undefined) {
    const repeat = repeatColumns(f, f.daily === true);
    if (!repeat) return fail(400, "repeat_type none/daily/weekly/monthly; weekly needs repeat_weekdays [0-6,...] or repeat_weekday 0-6, monthly needs repeat_monthday 1-31");
    Object.assign(patch, repeat);
  }
  // Anything else in fields is ignored on purpose (whitelist only).
  if (Object.keys(patch).length === 0) {
    return fail(
      400,
      "no updatable fields (title/notes/priority/category/due_date/show_reminder/flagged/repeat_type)",
    );
  }
  const { status: code, data } = await db(
    `items?id=eq.${itemId}&household_id=eq.${HOUSEHOLD_ID}`,
    { method: "PATCH", body: patch, prefer: "return=representation" },
  );
  if (code >= 300) return dbFail("update failed", code, data);
  if (!Array.isArray(data) || data.length === 0) {
    return fail(404, "item not found");
  }
  return json({ ok: true, item: data[0] });
}

// --- Entry point -------------------------------------------------------------

Deno.serve(async (req: Request): Promise<Response> => {
  if (req.method === "OPTIONS") {
    // Server-to-server caller; no CORS grant needed, just answer the probe.
    return new Response(null, { status: 204 });
  }
  if (req.method !== "POST") return fail(405, "POST only");

  const expected = Deno.env.get("BOARD_API_KEY") ?? "";
  const given = req.headers.get("x-board-key") ?? "";
  if (!expected || !keysMatch(given, expected)) {
    return fail(401, "unauthorized");
  }
  if (!Deno.env.get("SUPABASE_URL") ||
      (!secretKey() && !Deno.env.get("SUPABASE_SERVICE_ROLE_KEY"))) {
    return fail(500, "function not configured");
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return fail(400, "body must be JSON");
  }
  if (!isRecord(body)) return fail(400, "body must be a JSON object");

  try {
    switch (body.action) {
      case "list":
        return await actionList();
      case "add":
        return await actionAdd(body);
      case "comment":
        return await actionComment(body);
      case "move":
        return await actionMove(body);
      case "update":
        return await actionUpdate(body);
      default:
        return fail(400, "action must be list/add/comment/move/update");
    }
  } catch {
    // Never echo internals (or anything key-shaped) to the caller or logs.
    return fail(500, "internal error");
  }
});

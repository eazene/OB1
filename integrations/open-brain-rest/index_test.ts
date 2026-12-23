// Restricted-tier gate tests. Runs the real function in-process against a fake
// database; no secrets, no network. From this folder:
//   deno test --allow-env --allow-read --allow-sys --no-lock --no-check
import assert from "node:assert/strict";

const KEY = "test-access-key";
const DB = "http://fake-supabase.test";
const OPEN = "11111111-1111-4111-8111-111111111111";
const HIDDEN = "22222222-2222-4222-8222-222222222222";
// Joined from pieces so secret scanners do not mistake this file for a leak.
const SECRET = ["sk", "-ant-api03-", "a1B2c3D4e5F6g7H8i9J0k1L2m3N4"].join("");

type Row = Record<string, unknown>;
type Call = { method: string; url: URL; body: Row };
let rows: Row[] = [];
let calls: Call[] = [];
let extracted: Row = {};
let rpcMissing = false;
let ingestReply: { status: number; body: Row } = { status: 200, body: {} };
let jobRow: Row = {};
let items: Row[] = [];
let reflections: Row[] = [];
let shiftedRows = 0;
let onRead: (() => void) | undefined;

for (
  const [k, v] of Object.entries({
    SUPABASE_URL: DB,
    SUPABASE_SERVICE_ROLE_KEY: "fake",
    MCP_ACCESS_KEY: KEY,
    OPENROUTER_API_KEY: "fake",
  })
) Deno.env.set(k, v);

function field(row: Row, name: string): string | null {
  const [col, key] = name.split("->>");
  const value = key ? (row[col] as Row | null)?.[key] : row[col];
  return value === null || value === undefined ? null : String(value);
}

function test(row: Row, name: string, expr: string): boolean {
  const value = field(row, name);
  if (expr === "is.null") return value === null;
  if (value === null) return false; // SQL: NULL never satisfies a comparison
  const [, op, arg] = expr.match(/^(\w+)\.(.*)$/s)!;
  if (op === "eq") return value === arg;
  if (op === "neq") return value !== arg;
  if (op === "in") return arg.slice(1, -1).split(",").map((s) => s.replace(/"/g, "")).includes(value);
  if (op === "ilike") return value.toLowerCase().includes(arg.replace(/%/g, "").toLowerCase());
  throw new Error(`fake database does not support ${name}=${expr}`);
}

function matches(row: Row, params: URLSearchParams): boolean {
  for (const [name, expr] of params) {
    if (["select", "columns", "order", "limit", "offset"].includes(name)) continue;
    if (name === "or") {
      const terms = expr.slice(1, -1).split(/,(?![^(]*\))/);
      if (!terms.some((t) => test(row, t.slice(0, t.indexOf(".")), t.slice(t.indexOf(".") + 1)))) return false;
    } else if (!test(row, name, expr)) return false;
  }
  return true;
}

function rpc(name: string, args: Row): unknown {
  if (name === "match_thoughts") return rows.map((r) => ({ id: r.id, similarity: 0.9 }));
  if (name === "upsert_thought") return { id: OPEN, fingerprint: "f" };
  if (name === "get_thought_connections") return rows.map((r) => ({ id: r.id, preview: r.content }));
  if (name === "brain_stats_aggregate") return { total: args.p_exclude_restricted === true ? 1 : 2 };
  if (name === "search_thoughts_text") {
    const hits = rows.filter((r) => String(r.content).includes(String(args.p_query)));
    // shiftedRows imitates ranks moving between batches, so rows repeat.
    const start = Math.max(0, Number(args.p_offset) - shiftedRows);
    return hits.slice(start, start + Number(args.p_limit)).map((r) => ({ ...r, rank: 1, total_count: hits.length }));
  }
  throw new Error(`unexpected rpc ${name}`);
}

globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
  const req = new Request(input, init);
  const url = new URL(req.url);
  const text = await req.text();
  const body = text ? JSON.parse(text) : {};
  calls.push({ method: req.method, url, body });
  if (url.origin !== DB) {
    return url.pathname.endsWith("/embeddings")
      ? Response.json({ data: [{ embedding: [0.1] }] })
      : Response.json({ choices: [{ message: { content: JSON.stringify(extracted) } }] });
  }
  if (url.pathname.startsWith("/functions/v1/smart-ingest")) {
    return Response.json(ingestReply.body, { status: ingestReply.status });
  }
  if (url.pathname === "/rest/v1/ingestion_jobs") return Response.json([jobRow]);
  if (url.pathname === "/rest/v1/ingestion_items") return Response.json(items);
  if (url.pathname.startsWith("/rest/v1/rpc/")) {
    if (rpcMissing) return Response.json({ message: "no such function" }, { status: 404 });
    return Response.json(rpc(url.pathname.split("/").pop()!, body));
  }
  const single = req.headers.get("accept")?.includes("vnd.pgrst.object");
  if (url.pathname === "/rest/v1/reflections") {
    return Response.json(single ? reflections[0] : reflections);
  }
  const found = rows.filter((r) => matches(r, url.searchParams));
  if (req.method === "PATCH") for (const r of found) Object.assign(r, body);
  const copy = structuredClone(found);
  if (req.method === "GET") onRead?.();
  if (single) {
    return copy.length ? Response.json(copy[0]) : Response.json(
      { code: "PGRST116", message: "no rows", details: "The result contains 0 rows" },
      { status: 406 },
    );
  }
  return Response.json(copy, { headers: { "content-range": `0-${copy.length}/${copy.length}` } });
};

let handler: (req: Request) => Response | Promise<Response>;
// deno-lint-ignore no-explicit-any
(Deno as any).serve = (fn: typeof handler) => (handler = fn, {});
await import("./index.ts");

function thought(over: Row = {}): Row {
  return {
    id: OPEN,
    content: "needle in the open",
    type: "idea",
    sensitivity_tier: "standard",
    metadata: {},
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2026-12-01T00:00:00Z",
    ...over,
  };
}
const hidden = (over: Row = {}) => thought({ id: HIDDEN, content: "needle PRIVATE", sensitivity_tier: "restricted", ...over });

function reset(next: Row[] = []) {
  rows = next;
  calls = [];
  extracted = { type: "idea", topics: ["t"] };
  rpcMissing = false;
  ingestReply = { status: 200, body: { job_id: 7, status: "complete" } };
  onRead = undefined;
  jobRow = { id: 7 };
  items = [];
  reflections = [{ id: "r1", conclusion: "fine", metadata: {} }];
  shiftedRows = 0;
}

async function send(method: string, path: string, body?: unknown) {
  const res = await handler(
    new Request(`http://local.test/open-brain-rest${path}`, {
      method,
      headers: { "x-brain-key": KEY, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );
  const text = await res.text();
  let json: Row = {};
  try {
    json = JSON.parse(text);
  } catch { /* plain-text error page */ }
  // deno-lint-ignore no-explicit-any
  return { status: res.status, text, json: json as any };
}

const writes = () =>
  calls.filter((c) =>
    c.url.origin === DB && c.url.pathname.startsWith("/rest/v1/") && (["PATCH", "DELETE"].includes(c.method) ||
      c.method === "POST" && (c.url.pathname.endsWith("/upsert_thought") || !c.url.pathname.includes("/rpc/")))
  );
const external = () => calls.filter((c) => c.url.origin !== DB);

// Restricted by column, by metadata only, and by a tier this gateway does not know.
const HIDDEN_ROWS: Record<string, Row> = {
  "restricted column": hidden(),
  "restricted metadata": hidden({ sensitivity_tier: "standard", metadata: { sensitivity_tier: "restricted" } }),
  "unknown tier": hidden({ sensitivity_tier: "Restricted" }),
};

for (const [name, row] of Object.entries(HIDDEN_ROWS)) {
  Deno.test(`reads ignore exclude_restricted=false: ${name}`, async () => {
    for (const path of ["/thoughts?exclude_restricted=false", "/duplicates?exclude_restricted=false&threshold=0"]) {
      reset([thought(), structuredClone(row)]);
      const r = await send("GET", path);
      assert.equal(r.status, 200, r.text);
      assert.ok(!r.text.includes("PRIVATE"), `${path} leaked`);
      if (path.startsWith("/thoughts")) assert.equal(r.json.total, 1);
    }
    for (const missing of [false, true]) {
      reset([thought(), structuredClone(row)]);
      rpcMissing = missing;
      const r = await send("POST", "/search", { query: "needle", mode: "text", exclude_restricted: false });
      assert.equal(r.status, 200, r.text);
      assert.ok(!r.text.includes("PRIVATE"), "text search leaked");
      assert.equal(r.json.count, 1);
      assert.equal(r.json.total, 1, "the total may not reveal hidden matches");
    }
    reset([thought(), structuredClone(row)]);
    const semantic = await send("POST", "/search", { query: "needle", exclude_restricted: false });
    assert.equal(semantic.json.total, 1, semantic.text);
    assert.ok(!semantic.text.includes("PRIVATE"));
  });

  Deno.test(`a hidden thought cannot be opened by id: ${name}`, async () => {
    for (const suffix of ["", "/connections", "/reflection"]) {
      reset([structuredClone(row)]);
      const r = await send("GET", `/thought/${HIDDEN}${suffix}?exclude_restricted=false`);
      assert.equal(r.status, 403, `${suffix}: ${r.text}`);
      assert.ok(!r.text.includes("PRIVATE"));
    }
  });

  Deno.test(`a hidden thought cannot be updated: ${name}`, async () => {
    for (const change of [{ content: "harmless" }, { sensitivity_tier: "standard" }, { status: "done" }]) {
      reset([structuredClone(row)]);
      const r = await send("PUT", `/thought/${HIDDEN}`, change);
      assert.equal(r.status, 403, r.text);
      assert.equal(writes().length, 0);
      assert.equal(external().length, 0);
    }
    reset([structuredClone(row)]);
    assert.equal((await send("POST", `/thought/${HIDDEN}/reflection`, { conclusion: "x" })).status, 403);
    assert.equal(writes().length, 0);
  });
}

Deno.test("stats and connections always ask the database to exclude restricted", async () => {
  reset([thought()]);
  assert.equal((await send("GET", "/stats?exclude_restricted=false")).json.total_thoughts, 1);
  await send("GET", `/thought/${OPEN}/connections?exclude_restricted=false`);
  const call = calls.find((c) => c.url.pathname.endsWith("/get_thought_connections"));
  assert.equal(call?.body.p_exclude_restricted, true);
});

Deno.test("connections drop rows the database filter does not know are restricted", async () => {
  for (const row of Object.values(HIDDEN_ROWS)) {
    reset([thought(), structuredClone(row)]);
    const r = await send("GET", `/thought/${OPEN}/connections`);
    assert.ok(!r.text.includes("PRIVATE"), r.text);
    assert.equal(r.json.connections.length, 1);
  }
});

Deno.test("text search pages stay full and complete around hidden rows", async () => {
  const many = Array.from({ length: 250 }, (_, i) =>
    i % 50 === 0 ? hidden({ id: `h${i}` }) : thought({ id: `v${i}`, content: `needle ${i}` }));
  for (const shift of [0, 5]) {
    const seen: string[] = [];
    for (const [page, count, total] of [[1, 100, 101], [2, 100, 201], [3, 45, 245]]) {
      reset(structuredClone(many));
      shiftedRows = shift;
      const r = await send("POST", "/search", { query: "needle", mode: "text", limit: 100, page });
      assert.ok(!r.text.includes("PRIVATE"));
      assert.equal(r.json.results.length, count);
      assert.equal(r.json.total, total);
      seen.push(...r.json.results.map((t: Row) => t.id));
    }
    assert.equal(new Set(seen).size, 245);
  }
});

Deno.test("search totals are the same with and without a hidden match", async () => {
  const open = Array.from({ length: 99 }, (_, i) => thought({ id: `v${i}` }));
  for (const mode of ["text", "semantic"]) {
    const answers = [];
    for (const set of [open, [hidden(), ...open]]) {
      reset(structuredClone(set));
      const { total, total_pages, count } = (await send("POST", "/search", { query: "needle", mode, limit: 25 })).json;
      answers.push({ total, total_pages, count });
    }
    assert.deepEqual(answers[0], { total: 26, total_pages: 2, count: 25 });
    assert.deepEqual(answers[1], answers[0], mode);
  }
});

Deno.test("capture refuses restricted content, tiers and secrets before storing or sending anything", async () => {
  for (
    const body of [
      { content: `key ${SECRET}` },
      { content: "ok", metadata: { a: [{ b: SECRET }] } },
      { content: "ok", source_type: SECRET },
      { content: "ok", sensitivity_tier: "restricted" },
      { content: "ok", sensitivity_tier: "Restricted" },
      { content: "ok", sensitivity_tier: " standard " },
      { content: "ok", metadata: { sensitivity_tier: ["standard"] } },
      { content: "ok", sensitivity_tier: "standard", metadata: { sensitivity_tier: "restricted" } },
    ]
  ) {
    reset();
    const r = await send("POST", "/capture", body);
    assert.equal(r.status, 403, r.text);
    assert.equal(writes().length, 0);
    assert.equal(external().length, 0);
    assert.ok(!r.text.includes(SECRET));
  }
});

Deno.test("capture refuses when the extracted metadata is restricted", async () => {
  for (const meta of [{ sensitivity_tier: "restricted" }, { topics: [SECRET] }]) {
    reset();
    extracted = meta;
    assert.equal((await send("POST", "/capture", { content: "ok" })).status, 403);
    assert.equal(writes().length, 0);
  }
});

Deno.test("re-capturing a restricted thought's text cannot declassify it", async () => {
  // sha256 of "same text", the fingerprint upsert_thought computes for this content.
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("same text"));
  const content_fingerprint = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  reset([hidden({ content_fingerprint })]);
  const r = await send("POST", "/capture", { content: "  Same \n TEXT " });
  assert.equal(r.status, 403, r.text);
  assert.equal(writes().length, 0);
});

Deno.test("ingest hands ordinary captures to smart-ingest", async () => {
  reset();
  const r = await send("POST", "/ingest", { text: "plain note", source_type: "codex_ambient", source_label: "codex:x" });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.job_id, 7);
  assert.equal(writes().length, 0, "the gateway may not store the raw transcript itself");
  assert.equal(calls[0].url.pathname, "/functions/v1/smart-ingest");
  assert.equal(calls[0].body.text, "plain note");
  assert.equal(calls[0].body.source_type, "codex_ambient");
});

Deno.test("ingest forwards the caller's source_metadata untouched", async () => {
  // The shape the Chrome capture extension sends.
  const source_metadata = {
    platform: "claude",
    conversation_id: "3f2b8c1e-5d4a-4c6b-9e7f-0a1b2c3d4e5f",
    model: "m",
    page_url: "https://claude.ai/chat/3f2b8c1e-5d4a-4c6b-9e7f-0a1b2c3d4e5f",
    extension_capture_mode: "manual",
    content_fingerprint: "ab".repeat(32),
  };
  reset();
  const r = await send("POST", "/ingest", { text: "plain note", source_metadata });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(calls[0].body.source_metadata, source_metadata);
});

Deno.test("ingest keeps the dashboard defaults for plain text callers", async () => {
  for (const extra of [{}, { source_metadata: null }, { source_metadata: "x" }, { source_metadata: ["x"] }]) {
    reset();
    assert.equal((await send("POST", "/ingest", { text: "plain note", ...extra })).status, 200);
    assert.deepEqual(calls[0].body, {
      text: "plain note",
      dry_run: false,
      skip_classification: false,
      source_label: "dashboard",
      source_type: "dashboard_ingest",
      source_metadata: { source_client: "dashboard", capture_mode: "add_to_brain" },
    });
  }
});

Deno.test("ingest refuses source_metadata that sets a tier", async () => {
  // smart-ingest reads both keys as a tier for every thought it stores.
  for (const key of ["sensitivity_tier", "sensitivity"]) {
    for (const value of ["restricted", "Restricted", "personal", "standard", "made-up", "", null, ["restricted"]]) {
      reset();
      const r = await send("POST", "/ingest", { text: "plain note", source_metadata: { platform: "claude", [key]: value } });
      assert.equal(r.status, 403, `${key}=${JSON.stringify(value)}: ${r.text}`);
      assert.equal(calls.length, 0);
    }
  }
});

Deno.test("ingest refuses a secret in any forwarded field", async () => {
  for (
    const extra of [
      { source_metadata: { a: [{ b: SECRET }] } },
      { source_metadata: { [SECRET]: "x" } },
      { source_label: SECRET },
      { source_type: SECRET },
    ]
  ) {
    reset();
    const r = await send("POST", "/ingest", { text: "plain note", ...extra });
    assert.equal(r.status, 403, r.text);
    assert.equal(calls.length, 0);
    assert.ok(!r.text.includes(SECRET));
  }
});

Deno.test("ingest forwards its two flags only as booleans", async () => {
  // Neither flag is scanned for secrets, so no other value may pass through.
  for (const flag of ["dry_run", "skip_classification"]) {
    for (const value of [true, false, SECRET, { k: SECRET }, [SECRET], "true", 1, null]) {
      reset();
      const r = await send("POST", "/ingest", { text: "plain note", [flag]: value });
      assert.equal(r.status, 200, r.text);
      assert.equal(calls[0].body[flag], value === true, `${flag}=${JSON.stringify(value)}`);
      assert.ok(!JSON.stringify(calls[0].body).includes(SECRET));
    }
  }
});

Deno.test("ingest does not refuse a capture over a field it never forwards", async () => {
  reset();
  const r = await send("POST", "/ingest", { text: "plain note", import_key: "claude:123456789" });
  assert.equal(r.status, 200, r.text);
  assert.ok(!("import_key" in calls[0].body));
});

Deno.test("a smart-ingest refusal reaches the capture hook with its status and reason", async () => {
  reset();
  ingestReply = { status: 403, body: { error: "Input contains restricted content (x)" } };
  const r = await send("POST", "/ingest", { text: "plain note" });
  assert.equal(r.status, 403);
  assert.match(r.json.error, /restricted content/);
});

Deno.test("job details leave restricted items out", async () => {
  reset([thought(), hidden()]);
  items = [
    { id: 1, extracted_content: "open fact", metadata: {}, matched_thought_id: OPEN, result_thought_id: null },
    { id: 2, extracted_content: "PRIVATE a", metadata: { sensitivity_tier: "restricted" } },
    { id: 3, extracted_content: "PRIVATE b", metadata: {}, result_thought_id: HIDDEN },
    { id: 4, extracted_content: "PRIVATE c", metadata: {}, matched_thought_id: HIDDEN },
    { id: 5, extracted_content: `PRIVATE ${SECRET}`, metadata: {} },
  ];
  const r = await send("GET", "/ingestion-jobs/7");
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.json.items.map((i: Row) => i.id), [1]);
  assert.ok(!r.text.includes("PRIVATE"));
});

Deno.test("restricted jobs and reflections are left out", async () => {
  reset([thought()]);
  jobRow = { id: 7, source_label: "PRIVATE", metadata: { sensitivity_tier: "restricted" } };
  reflections.push({ id: "r2", conclusion: "PRIVATE", metadata: { sensitivity_tier: "restricted" } });
  assert.equal((await send("GET", "/ingestion-jobs")).json.count, 0);
  assert.equal((await send("GET", "/ingestion-jobs/7")).status, 403);
  assert.equal((await send("GET", `/thought/${OPEN}/reflection`)).json.reflections.length, 1);
});

Deno.test("ingest refuses a restricted label instead of dropping it", async () => {
  for (const body of [{ sensitivity_tier: "restricted" }, { metadata: { sensitivity_tier: "restricted" } }]) {
    reset();
    assert.equal((await send("POST", "/ingest", { text: "plain note", ...body })).status, 403);
    assert.equal(calls.length, 0);
  }
});

Deno.test("ingest refuses secrets with 403, not a retryable 500", async () => {
  reset();
  const r = await send("POST", "/ingest", { text: `key ${SECRET}` });
  assert.equal(r.status, 403, r.text);
  assert.equal(calls.length, 0);
});

Deno.test("update and reflection refuse secrets and restricted tiers", async () => {
  for (
    const body of [
      { content: `key ${SECRET}` },
      { metadata: { note: SECRET } },
      { sensitivity_tier: "restricted" },
      { metadata: { sensitivity_tier: "restricted" } },
    ]
  ) {
    reset([thought()]);
    const r = await send("PUT", `/thought/${OPEN}`, body);
    assert.equal(r.status, 403, r.text);
    assert.equal(writes().length, 0);
    assert.equal(external().length, 0);
    assert.ok(!r.text.includes(SECRET));
  }
  reset([thought()]);
  assert.equal((await send("POST", `/thought/${OPEN}/reflection`, { conclusion: SECRET })).status, 403);
  assert.equal(writes().length, 0);
});

Deno.test("update refuses a thought marked restricted between read and write", async () => {
  for (const mark of [{ sensitivity_tier: "restricted" }, { metadata: { sensitivity_tier: "restricted" } }]) {
    reset([thought()]);
    onRead = () => Object.assign(rows[0], mark);
    const r = await send("PUT", `/thought/${OPEN}`, { content: "edit" });
    assert.equal(r.status, 409, r.text);
    assert.equal(rows[0].content, "needle in the open");
  }
});

Deno.test("ordinary reads and writes still work", async () => {
  for (const sensitivity_tier of ["standard", "personal", null]) {
    reset([thought({ sensitivity_tier })]);
    assert.equal((await send("GET", `/thought/${OPEN}`)).status, 200);
    assert.equal((await send("PUT", `/thought/${OPEN}`, { content: "edit", status: "done" })).status, 200);
    assert.equal(rows[0].content, "edit");
    assert.equal((await send("GET", `/thought/${OPEN}/connections`)).json.connections.length, 1);
    assert.equal((await send("GET", `/thought/${OPEN}/reflection`)).json.reflections.length, 1);
    assert.equal((await send("POST", `/thought/${OPEN}/reflection`, { conclusion: "fine" })).status, 200);
  }
  reset([thought()]);
  const r = await send("POST", "/capture", { content: "Rotate the key and store it in Bitwarden.", sensitivity_tier: "personal" });
  assert.equal(r.status, 200, r.text);
  assert.equal(rows[0].sensitivity_tier, "personal");
});

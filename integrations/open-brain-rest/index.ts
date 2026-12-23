import "jsr:@supabase/functions-js/edge-runtime.d.ts";

import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { createClient } from "@supabase/supabase-js";
import { z } from "zod";

import { restrictedReasonInMetadata } from "./sensitivity.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const OPENROUTER_API_KEY = Deno.env.get("OPENROUTER_API_KEY") || "";
const MCP_ACCESS_KEY = Deno.env.get("MCP_ACCESS_KEY")!;
const OPENROUTER_BASE = "https://openrouter.ai/api/v1";

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-brain-key",
  "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
};

const thoughtSelect =
  "id, content, metadata, created_at, updated_at, type, source_type, importance, quality_score, sensitivity_tier, status, status_updated_at";

type DbThought = {
  id: string;
  content: string;
  metadata: Record<string, unknown> | null;
  created_at: string;
  updated_at?: string | null;
  type?: string | null;
  source_type?: string | null;
  importance?: number | string | null;
  quality_score?: number | string | null;
  sensitivity_tier?: string | null;
  status?: string | null;
  status_updated_at?: string | null;
};

type NormalizedThought = {
  id: string;
  uuid: string;
  content: string;
  type: string;
  source_type: string;
  importance: number;
  quality_score: number;
  sensitivity_tier: string;
  metadata: Record<string, unknown>;
  created_at: string;
  updated_at: string;
  status: string | null;
  status_updated_at: string | null;
};

const captureSchema = z.object({
  content: z.string().min(1),
  metadata: z.record(z.string(), z.unknown()).optional(),
  type: z.string().optional(),
  source_type: z.string().optional(),
  importance: z.number().min(0).max(100).optional(),
  quality_score: z.number().min(0).max(100).optional(),
  sensitivity_tier: z.string().optional(),
  status: z.string().nullable().optional(),
});

const updateSchema = z.object({
  content: z.string().min(1).optional(),
  type: z.string().optional(),
  importance: z.number().min(0).max(100).optional(),
  quality_score: z.number().min(0).max(100).optional(),
  sensitivity_tier: z.string().optional(),
  status: z.string().nullable().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

const searchSchema = z.object({
  query: z.string().min(1),
  mode: z.enum(["semantic", "text"]).default("semantic"),
  limit: z.number().int().min(1).max(100).default(25),
  page: z.number().int().min(1).default(1),
  threshold: z.number().min(0).max(1).default(0.35),
});

const reflectionSchema = z.object({
  trigger_context: z.string().optional().default(""),
  options: z.array(z.unknown()).optional().default([]),
  factors: z.array(z.unknown()).optional().default([]),
  conclusion: z.string().optional().default(""),
  confidence: z.number().min(0).max(1).optional().default(0.75),
  reflection_type: z.string().optional().default("reflection"),
  metadata: z.record(z.string(), z.unknown()).optional().default({}),
});

function auth(c: { req: { header: (name: string) => string | undefined; url: string } }) {
  const provided = c.req.header("x-brain-key") || new URL(c.req.url).searchParams.get("key");
  return Boolean(provided && provided === MCP_ACCESS_KEY);
}

function intParam(value: string | null, fallback: number, min = 0, max = 1000) {
  const parsed = Number.parseInt(value || "", 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
}

function numberValue(value: unknown, fallback: number) {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function metadataOf(row: Pick<DbThought, "metadata">): Record<string, unknown> {
  return row.metadata && typeof row.metadata === "object" ? row.metadata : {};
}

function normalizeThought(row: DbThought, extra: Record<string, unknown> = {}): NormalizedThought & Record<string, unknown> {
  const metadata = metadataOf(row);
  const type = row.type || stringMeta(metadata, "type") || "observation";
  const sourceType = row.source_type || stringMeta(metadata, "source") || stringMeta(metadata, "source_type") || "unknown";
  const sensitivity = row.sensitivity_tier || stringMeta(metadata, "sensitivity_tier") || "standard";

  return {
    id: row.id,
    uuid: row.id,
    content: row.content,
    type,
    source_type: sourceType,
    importance: numberValue(row.importance, numberValue(metadata.importance, 50)),
    quality_score: numberValue(row.quality_score, numberValue(metadata.quality_score, 50)),
    sensitivity_tier: sensitivity,
    metadata: {
      ...metadata,
      type,
      source: sourceType,
    },
    created_at: row.created_at,
    updated_at: row.updated_at || row.created_at,
    status: row.status ?? null,
    status_updated_at: row.status_updated_at ?? null,
    ...extra,
  };
}

function stringMeta(metadata: Record<string, unknown>, key: string): string | null {
  const value = metadata[key];
  return typeof value === "string" && value.trim() ? value : null;
}

// Restricted thoughts never pass through this gateway, and no caller flag changes
// that. Only these tiers are served or stored; an unknown tier counts as restricted.
const PERMITTED_TIERS = ["standard", "personal"];

function tierBlocked(value: unknown) {
  if (value === null || value === undefined || value === "") return false;
  return typeof value !== "string" || !PERMITTED_TIERS.includes(value);
}

function isRestricted(row: { sensitivity_tier?: unknown; metadata?: Record<string, unknown> | null }) {
  return tierBlocked(row.sensitivity_tier) || tierBlocked(row.metadata?.sensitivity_tier);
}

const METADATA_TIER_PERMITTED =
  `metadata->>sensitivity_tier.is.null,metadata->>sensitivity_tier.in.(${PERMITTED_TIERS.join(",")})`;

// deno-lint-ignore no-explicit-any
function onlyPermitted(query: any) {
  return query.in("sensitivity_tier", PERMITTED_TIERS).or(METADATA_TIER_PERMITTED);
}

// A larger number would shift by one when a restricted thought matches, so search
// totals say only whether there is another page. Exact on the last page.
function visibleTotal(count: number, pageEnd: number) {
  return Math.min(count, pageEnd + 1);
}

/** True when the thought is restricted, or when that could not be checked. */
async function isHiddenThought(id: string) {
  const { data, error } = await supabase.from("thoughts").select("sensitivity_tier, metadata").eq("id", id).maybeSingle();
  return Boolean(error) || (data !== null && isRestricted(data));
}

class RestrictedError extends Error {}

/** Refuse a write that holds a secret or a restricted tier. Names the reason, never the value. */
function refuseRestricted(fields: { sensitivity_tier?: unknown; metadata?: Record<string, unknown> | null }) {
  const reason = isRestricted(fields) ? "restricted_tier" : restrictedReasonInMetadata(fields);
  if (reason) throw new RestrictedError(`Refused: restricted content (${reason}) cannot be stored through this gateway.`);
}

function failure(error: unknown, fallback: string) {
  const status: 403 | 500 = error instanceof RestrictedError ? 403 : 500;
  return [{ error: error instanceof Error ? error.message : fallback }, status, corsHeaders] as const;
}

// Same fingerprint as the upsert_thought RPC, which resets the tier of a row it matches.
async function contentFingerprint(content: string) {
  const normalized = content.replace(/\s+/g, " ").trim().toLowerCase();
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(normalized));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function applyThoughtFilters(query: ReturnType<typeof supabase.from> extends { select: (...args: unknown[]) => infer Q } ? Q : any, url: URL) {
  const type = url.searchParams.get("type");
  const sourceType = url.searchParams.get("source_type");
  const status = url.searchParams.get("status");
  const importanceMin = url.searchParams.get("importance_min");
  const qualityMax = url.searchParams.get("quality_score_max");

  let q = onlyPermitted(query);
  if (type) q = q.eq("type", type);
  if (sourceType) q = q.eq("source_type", sourceType);
  if (status) {
    const statuses = status.split(",").map((s) => s.trim()).filter(Boolean);
    if (statuses.length > 1) q = q.in("status", statuses);
    else if (statuses.length === 1) q = q.eq("status", statuses[0]);
  }
  if (importanceMin !== null) q = q.gte("importance", Number(importanceMin));
  if (qualityMax !== null) q = q.lte("quality_score", Number(qualityMax));
  return q;
}

function applySort(query: ReturnType<typeof supabase.from> extends { select: (...args: unknown[]) => infer Q } ? Q : any, url: URL) {
  const requested = url.searchParams.get("sort") || "created_at";
  const allowed = new Set(["created_at", "updated_at", "importance", "quality_score", "type", "source_type", "status"]);
  const sort = allowed.has(requested) ? requested : "created_at";
  const ascending = url.searchParams.get("order") === "asc";
  return query.order(sort, { ascending, nullsFirst: false });
}

async function getEmbedding(text: string): Promise<number[]> {
  if (!OPENROUTER_API_KEY) throw new Error("OPENROUTER_API_KEY is not configured");
  const response = await fetch(`${OPENROUTER_BASE}/embeddings`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${OPENROUTER_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: "openai/text-embedding-3-small",
      input: text,
    }),
  });
  if (!response.ok) throw new Error(`OpenRouter embeddings failed: ${response.status} ${await response.text()}`);
  const data = await response.json();
  return data.data[0].embedding;
}

async function extractMetadata(text: string): Promise<Record<string, unknown>> {
  if (!OPENROUTER_API_KEY) return fallbackMetadata(text);
  const response = await fetch(`${OPENROUTER_BASE}/chat/completions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${OPENROUTER_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: "openai/gpt-4o-mini",
      response_format: { type: "json_object" },
      messages: [
        {
          role: "system",
          content:
            'Extract metadata from this Open Brain thought. Return JSON with "people", "topics", "action_items", "dates_mentioned", and "type". Type must be one of observation, task, idea, reference, person_note, decision, lesson, meeting, journal. Only extract what is explicit.',
        },
        { role: "user", content: text },
      ],
    }),
  });
  if (!response.ok) return fallbackMetadata(text);
  const data = await response.json();
  try {
    return JSON.parse(data.choices[0].message.content);
  } catch {
    return fallbackMetadata(text);
  }
}

function fallbackMetadata(text: string): Record<string, unknown> {
  const lower = text.toLowerCase();
  const type = /\b(todo|next step|ship|implement|fix|review|publish)\b/.test(lower)
    ? "task"
    : /\b(decided|decision|must|should)\b/.test(lower)
      ? "decision"
      : /\b(recipe|docs|reference|guide|url|http)\b/.test(lower)
        ? "reference"
        : "observation";
  const topics = [
    lower.includes("openclaw") ? "OpenClaw" : null,
    lower.includes("agent memory") ? "agent memory" : null,
    lower.includes("dashboard") ? "dashboard" : null,
    lower.includes("nate") ? "Nate Jones" : null,
  ].filter(Boolean);
  return { type, topics: topics.length ? topics : ["open brain"], people: [], action_items: [], dates_mentioned: [] };
}

async function getStructuredRows(ids: string[]) {
  if (ids.length === 0) return new Map<string, DbThought>();
  const { data, error } = await supabase.from("thoughts").select(thoughtSelect).in("id", ids);
  if (error) throw new Error(error.message);
  return new Map((data || []).map((row) => [(row as DbThought).id, row as DbThought]));
}

function tokenSimilarity(a: string, b: string) {
  const aTokens = new Set(a.toLowerCase().match(/[a-z0-9]{3,}/g) || []);
  const bTokens = new Set(b.toLowerCase().match(/[a-z0-9]{3,}/g) || []);
  if (aTokens.size === 0 || bTokens.size === 0) return 0;
  let intersection = 0;
  for (const token of aTokens) if (bTokens.has(token)) intersection += 1;
  const union = new Set([...aTokens, ...bTokens]).size;
  return intersection / union;
}

function compactFingerprint(text: string) {
  return text.toLowerCase().replace(/\s+/g, " ").replace(/[^\w\s]/g, "").trim();
}

async function listThoughts(url: URL) {
  const page = intParam(url.searchParams.get("page"), 1, 1, 100000);
  const perPage = intParam(url.searchParams.get("per_page"), 25, 1, 100);
  const offset = (page - 1) * perPage;
  let query = supabase.from("thoughts").select(thoughtSelect, { count: "exact" });
  query = applySort(applyThoughtFilters(query, url), url);
  const { data, error, count } = await query.range(offset, offset + perPage - 1);
  if (error) throw new Error(error.message);
  return {
    data: (data || []).map((row) => normalizeThought(row as DbThought)),
    total: count || 0,
    page,
    per_page: perPage,
  };
}

async function stats(url: URL) {
  const days = intParam(url.searchParams.get("days"), 0, 0, 3650);
  const { data, error } = await supabase.rpc("brain_stats_aggregate", {
    p_since_days: days,
    p_exclude_restricted: true,
  });

  if (!error && data) {
    const typeEntries = Array.isArray(data.top_types) ? data.top_types : [];
    return {
      total_thoughts: Number(data.total || 0),
      window_days: days || "all",
      types: Object.fromEntries(typeEntries.map((item: { type: string; count: number }) => [item.type || "unknown", Number(item.count || 0)])),
      top_topics: Array.isArray(data.top_topics) ? data.top_topics : [],
    };
  }

  const allUrl = new URL(url);
  allUrl.searchParams.delete("page");
  allUrl.searchParams.set("per_page", "100");
  const fallback = await listThoughts(allUrl);
  const types: Record<string, number> = {};
  const topics: Record<string, number> = {};
  for (const thought of fallback.data) {
    types[thought.type] = (types[thought.type] || 0) + 1;
    for (const topic of Array.isArray(thought.metadata.topics) ? thought.metadata.topics as string[] : []) {
      topics[topic] = (topics[topic] || 0) + 1;
    }
  }
  return {
    total_thoughts: fallback.total,
    window_days: days || "all",
    types,
    top_topics: Object.entries(topics).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([topic, count]) => ({ topic, count })),
  };
}

async function semanticSearch(body: z.infer<typeof searchSchema>) {
  const embedding = await getEmbedding(body.query);
  const matchCount = Math.min(100, Math.max(body.limit * body.page * 3, body.limit));
  const { data, error } = await supabase.rpc("match_thoughts", {
    query_embedding: embedding,
    match_threshold: body.threshold,
    match_count: matchCount,
    filter: {},
  });
  if (error) throw new Error(error.message);

  const matches = (data || []) as Array<{ id: string; similarity: number }>;
  const rows = await getStructuredRows(matches.map((match) => match.id));
  const ordered = matches
    .map((match) => ({ match, row: rows.get(match.id) }))
    .filter((item): item is { match: { id: string; similarity: number }; row: DbThought } => Boolean(item.row))
    .filter((item) => !isRestricted(item.row))
    .map((item, index) => normalizeThought(item.row, { similarity: item.match.similarity, rank: index + 1 }));

  const offset = (body.page - 1) * body.limit;
  const total = visibleTotal(ordered.length, offset + body.limit);
  return {
    results: ordered.slice(offset, offset + body.limit),
    count: Math.min(body.limit, Math.max(0, ordered.length - offset)),
    total,
    page: body.page,
    per_page: body.limit,
    total_pages: Math.max(1, Math.ceil(total / body.limit)),
    mode: "semantic",
  };
}

async function textSearch(body: z.infer<typeof searchSchema>) {
  const offset = (body.page - 1) * body.limit;
  // The RPC cannot filter by tier and its total_count includes restricted matches, so
  // read from the top until the page plus one row is filled, counting visible rows only.
  // Ranks can shift between batches, so skip rows already seen.
  const batch = 100;
  const visible: Array<DbThought & { rank: number }> = [];
  const seen = new Set<string>();
  let rpcFailed = false;
  for (let start = 0, more = true; more && visible.length <= offset + body.limit; start += batch) {
    const { data, error } = await supabase.rpc("search_thoughts_text", {
      p_query: body.query,
      p_limit: batch,
      p_filter: {},
      p_offset: start,
    });
    if (error || !data) {
      rpcFailed = true;
      break;
    }
    for (const row of data as Array<DbThought & { rank: number }>) {
      if (!seen.has(row.id) && !isRestricted(row)) visible.push(row);
      seen.add(row.id);
    }
    more = data.length === batch;
  }

  if (!rpcFailed) {
    const rows = visible.slice(offset, offset + body.limit).map((row) => normalizeThought(row, { rank: row.rank }));
    const total = visibleTotal(visible.length, offset + body.limit);
    return {
      results: rows,
      count: rows.length,
      total,
      page: body.page,
      per_page: body.limit,
      total_pages: Math.max(1, Math.ceil(total / body.limit)),
      mode: "text",
    };
  }

  const query = onlyPermitted(
    supabase.from("thoughts").select(thoughtSelect, { count: "exact" }).ilike("content", `%${body.query}%`),
  );
  const { data: fallback, error: fallbackError, count } = await query
    .order("created_at", { ascending: false })
    .range(offset, offset + body.limit - 1);
  if (fallbackError) throw new Error(fallbackError.message);
  return {
    results: (fallback || []).map((row: unknown, index: number) => normalizeThought(row as DbThought, { rank: offset + index + 1 })),
    count: (fallback || []).length,
    total: count || 0,
    page: body.page,
    per_page: body.limit,
    total_pages: Math.max(1, Math.ceil((count || 0) / body.limit)),
    mode: "text",
  };
}

async function createThought(body: z.infer<typeof captureSchema>) {
  refuseRestricted(body);
  const content = body.content.trim();
  const { data: twin, error: twinError } = await supabase
    .from("thoughts")
    .select("sensitivity_tier, metadata")
    .eq("content_fingerprint", await contentFingerprint(content))
    .maybeSingle();
  if (twinError) throw new Error(twinError.message);
  if (twin && isRestricted(twin)) throw new RestrictedError("Refused: this thought is restricted.");

  const extracted = body.metadata ? body.metadata : await extractMetadata(content);
  const type = body.type || stringMeta(extracted, "type") || "observation";
  const sourceType = body.source_type || stringMeta(extracted, "source") || "dashboard";
  const metadata = {
    ...extracted,
    type,
    source: sourceType,
    source_type: sourceType,
  };
  refuseRestricted({ metadata });

  const [embedding, upsert] = await Promise.all([
    getEmbedding(content),
    supabase.rpc("upsert_thought", {
      p_content: content,
      p_payload: { metadata },
    }),
  ]);
  if (upsert.error) throw new Error(upsert.error.message);

  const thoughtId = String(upsert.data?.id || "");
  if (!thoughtId) throw new Error("upsert_thought did not return an id");

  const status = body.status !== undefined
    ? body.status
    : ["task", "idea"].includes(type)
      ? "new"
      : null;

  const update = {
    embedding,
    metadata,
    type,
    source_type: sourceType,
    importance: body.importance ?? numberValue(extracted.importance, 50),
    quality_score: body.quality_score ?? numberValue(extracted.quality_score, 70),
    sensitivity_tier: body.sensitivity_tier || stringMeta(extracted, "sensitivity_tier") || "standard",
    status,
    status_updated_at: status ? new Date().toISOString() : null,
  };

  const { error } = await supabase.from("thoughts").update(update).eq("id", thoughtId);
  if (error) throw new Error(error.message);

  return {
    thought_id: thoughtId,
    action: "created_or_updated",
    type,
    sensitivity_tier: update.sensitivity_tier,
    content_fingerprint: String(upsert.data?.fingerprint || ""),
    message: "Thought captured",
  };
}

const app = new Hono();

app.options("*", (c) => c.text("ok", 200, corsHeaders));

app.use("*", async (c, next) => {
  if (!auth(c)) return c.json({ error: "Invalid or missing access key" }, 401, corsHeaders);
  await next();
});

app.get("/health", (c) => c.json({ ok: true, status: "ok", service: "open-brain-rest", version: "0.1.0" }, 200, corsHeaders));

app.get("/stats", async (c) => {
  try {
    return c.json(await stats(new URL(c.req.url)), 200, corsHeaders);
  } catch (error) {
    return c.json({ error: error instanceof Error ? error.message : "Failed to load stats" }, 500, corsHeaders);
  }
});

app.get("/thoughts", async (c) => {
  try {
    return c.json(await listThoughts(new URL(c.req.url)), 200, corsHeaders);
  } catch (error) {
    return c.json({ error: error instanceof Error ? error.message : "Failed to load thoughts" }, 500, corsHeaders);
  }
});

app.get("/thought/:id", async (c) => {
  const { data, error } = await supabase.from("thoughts").select(thoughtSelect).eq("id", c.req.param("id")).single();
  if (error) return c.json({ error: error.message }, 404, corsHeaders);
  if (isRestricted(data as DbThought)) return c.json({ error: "Restricted thought" }, 403, corsHeaders);
  return c.json(normalizeThought(data as DbThought), 200, corsHeaders);
});

app.put("/thought/:id", async (c) => {
  try {
    const parsed = updateSchema.safeParse(await c.req.json());
    if (!parsed.success) return c.json({ error: "Invalid update payload", details: parsed.error.flatten() }, 400, corsHeaders);
    refuseRestricted(parsed.data);

    const id = c.req.param("id");
    const { data: existing, error: existingError } = await supabase.from("thoughts").select(thoughtSelect).eq("id", id).single();
    if (existingError) return c.json({ error: existingError.message }, 404, corsHeaders);
    if (isRestricted(existing as DbThought)) return c.json({ error: "Restricted thought" }, 403, corsHeaders);

    const metadata = {
      ...metadataOf(existing as DbThought),
      ...(parsed.data.metadata || {}),
    };
    if (parsed.data.type) metadata.type = parsed.data.type;

    const update: Record<string, unknown> = { metadata };
    if (parsed.data.content !== undefined) {
      update.content = parsed.data.content;
      update.embedding = await getEmbedding(parsed.data.content);
    }
    if (parsed.data.type !== undefined) update.type = parsed.data.type;
    if (parsed.data.importance !== undefined) update.importance = parsed.data.importance;
    if (parsed.data.quality_score !== undefined) update.quality_score = parsed.data.quality_score;
    if (parsed.data.sensitivity_tier !== undefined) update.sensitivity_tier = parsed.data.sensitivity_tier;
    if (parsed.data.status !== undefined) {
      update.status = parsed.data.status;
      update.status_updated_at = new Date().toISOString();
    }

    // Only write if the thought is still not restricted.
    const tier = (existing as DbThought).sensitivity_tier ?? null;
    const target = supabase.from("thoughts").update(update).eq("id", id).or(METADATA_TIER_PERMITTED);
    const { data: updated, error } = await (tier === null ? target.is("sensitivity_tier", null) : target.eq("sensitivity_tier", tier))
      .select("id")
      .maybeSingle();
    if (error) return c.json({ error: error.message }, 500, corsHeaders);
    if (!updated) return c.json({ error: "Thought changed while updating; reload and retry" }, 409, corsHeaders);
    return c.json({ id, action: "updated", message: "Thought updated" }, 200, corsHeaders);
  } catch (error) {
    return c.json(...failure(error, "Update failed"));
  }
});

app.delete("/thought/:id", async (c) => {
  const id = c.req.param("id");
  const { error } = await supabase.from("thoughts").delete().eq("id", id);
  if (error) return c.json({ error: error.message }, 500, corsHeaders);
  return c.json({ id, action: "deleted", message: "Thought deleted" }, 200, corsHeaders);
});

app.post("/capture", async (c) => {
  try {
    const parsed = captureSchema.safeParse(await c.req.json());
    if (!parsed.success) return c.json({ error: "Invalid capture payload", details: parsed.error.flatten() }, 400, corsHeaders);
    return c.json(await createThought(parsed.data), 200, corsHeaders);
  } catch (error) {
    return c.json(...failure(error, "Capture failed"));
  }
});

app.post("/search", async (c) => {
  try {
    const parsed = searchSchema.safeParse(await c.req.json());
    if (!parsed.success) return c.json({ error: "Invalid search payload", details: parsed.error.flatten() }, 400, corsHeaders);
    const data = parsed.data.mode === "text" ? await textSearch(parsed.data) : await semanticSearch(parsed.data);
    return c.json(data, 200, corsHeaders);
  } catch (error) {
    return c.json({ error: error instanceof Error ? error.message : "Search failed" }, 500, corsHeaders);
  }
});

app.get("/duplicates", async (c) => {
  try {
    const url = new URL(c.req.url);
    const threshold = Number(url.searchParams.get("threshold") || 0.85);
    const limit = intParam(url.searchParams.get("limit"), 50, 1, 100);
    const offset = intParam(url.searchParams.get("offset"), 0, 0, 10000);
    const listUrl = new URL(url);
    listUrl.searchParams.set("per_page", "250");
    listUrl.searchParams.set("page", "1");
    listUrl.searchParams.delete("quality_score_max");
    const thoughts = (await listThoughts(listUrl)).data;
    const pairs = [];

    for (let i = 0; i < thoughts.length; i += 1) {
      for (let j = i + 1; j < thoughts.length; j += 1) {
        const a = thoughts[i];
        const b = thoughts[j];
        const exact = compactFingerprint(a.content) === compactFingerprint(b.content);
        const similarity = exact ? 1 : tokenSimilarity(a.content, b.content);
        if (similarity >= threshold) {
          pairs.push({
            thought_id_a: a.id,
            thought_id_b: b.id,
            similarity,
            content_a: a.content,
            content_b: b.content,
            type_a: a.type,
            type_b: b.type,
            quality_a: a.quality_score,
            quality_b: b.quality_score,
            created_a: a.created_at,
            created_b: b.created_at,
          });
        }
      }
    }

    pairs.sort((a, b) => b.similarity - a.similarity || b.quality_a + b.quality_b - (a.quality_a + a.quality_b));
    return c.json({ pairs: pairs.slice(offset, offset + limit), threshold, limit, offset }, 200, corsHeaders);
  } catch (error) {
    return c.json({ error: error instanceof Error ? error.message : "Duplicate scan failed" }, 500, corsHeaders);
  }
});

app.get("/thought/:id/connections", async (c) => {
  const id = c.req.param("id");
  const url = new URL(c.req.url);
  const limit = intParam(url.searchParams.get("limit"), 20, 1, 50);
  if (await isHiddenThought(id)) return c.json({ error: "Restricted thought" }, 403, corsHeaders);
  const { data, error } = await supabase.rpc("get_thought_connections", {
    p_thought_id: id,
    p_limit: limit,
    p_exclude_restricted: true,
  });
  if (!error && data) {
    // The RPC hides only the exact column value "restricted", so check each row here too.
    const rows = await getStructuredRows(data.map((item: { id: string }) => item.id));
    const connections = data.filter((item: { id: string }) => {
      const row = rows.get(item.id);
      return row && !isRestricted(row);
    });
    return c.json({ connections }, 200, corsHeaders);
  }
  return c.json({ connections: [] }, 200, corsHeaders);
});

app.get("/thought/:id/reflection", async (c) => {
  if (await isHiddenThought(c.req.param("id"))) return c.json({ error: "Restricted thought" }, 403, corsHeaders);
  const { data, error } = await supabase
    .from("reflections")
    .select("*")
    .eq("thought_id", c.req.param("id"))
    .order("created_at", { ascending: false });
  if (error) return c.json({ reflections: [] }, 200, corsHeaders);
  return c.json({ reflections: (data || []).filter((row) => !isRestricted(row)) }, 200, corsHeaders);
});

app.post("/thought/:id/reflection", async (c) => {
  const parsed = reflectionSchema.safeParse(await c.req.json());
  if (!parsed.success) return c.json({ error: "Invalid reflection payload", details: parsed.error.flatten() }, 400, corsHeaders);
  try {
    refuseRestricted(parsed.data);
  } catch (error) {
    return c.json(...failure(error, "Reflection failed"));
  }
  if (await isHiddenThought(c.req.param("id"))) return c.json({ error: "Restricted thought" }, 403, corsHeaders);
  const payload = { ...parsed.data, thought_id: c.req.param("id") };
  const { data, error } = await supabase.from("reflections").insert(payload).select("*").single();
  if (error) return c.json({ error: error.message }, 501, corsHeaders);
  return c.json(data, 200, corsHeaders);
});

// ── Smart Ingest wiring ──────────────────────────────────────────────────────────────────────────────
// These routes proxy the dashboard's "Add to Brain" extract path to the
// deployed `smart-ingest` Edge Function and expose the ingestion_jobs /
// ingestion_items pipeline tables. The gateway calls smart-ingest
// server-to-server with the shared MCP access key (smart-ingest runs
// verify_jwt=false and authenticates via x-brain-key).

const SMART_INGEST_URL = `${SUPABASE_URL}/functions/v1/smart-ingest`;

async function callSmartIngest(path: string, payload: unknown) {
  const res = await fetch(`${SMART_INGEST_URL}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-brain-key": MCP_ACCESS_KEY },
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => ({ error: "smart-ingest returned non-JSON" }));
  return { status: res.status, data };
}

app.get("/ingestion-jobs", async (c) => {
  const limit = intParam(new URL(c.req.url).searchParams.get("limit"), 50, 1, 200);
  const { data, error } = await supabase
    .from("ingestion_jobs")
    .select("*")
    .order("created_at", { ascending: false })
    .limit(limit);
  if (error) return c.json({ error: error.message }, 500, corsHeaders);
  const jobs = (data ?? []).filter((job) => !isRestricted(job));
  return c.json({ jobs, count: jobs.length }, 200, corsHeaders);
});

app.get("/ingestion-jobs/:id", async (c) => {
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id) || id <= 0) return c.json({ error: "Invalid id" }, 400, corsHeaders);
  const { data: job, error: jobErr } = await supabase
    .from("ingestion_jobs")
    .select("*")
    .eq("id", id)
    .maybeSingle();
  if (jobErr) return c.json({ error: jobErr.message }, 500, corsHeaders);
  if (!job) return c.json({ error: "Job not found" }, 404, corsHeaders);
  if (isRestricted(job)) return c.json({ error: "Restricted job" }, 403, corsHeaders);
  const { data: items, error: itemsErr } = await supabase
    .from("ingestion_items")
    .select("*")
    .eq("job_id", id)
    .order("id", { ascending: true });
  if (itemsErr) return c.json({ error: itemsErr.message }, 500, corsHeaders);
  // An item repeats text from the thoughts it links to, so it is hidden when they are.
  const linkedIds = (item: Record<string, unknown>) =>
    [item.matched_thought_id, item.result_thought_id].filter(Boolean).map(String);
  const linked = await getStructuredRows([...new Set((items ?? []).flatMap(linkedIds))]);
  const visible = (items ?? []).filter((item) =>
    !isRestricted(item) &&
    !restrictedReasonInMetadata({ content: item.extracted_content, metadata: item.metadata }) &&
    linkedIds(item).every((thoughtId) => {
      const row = linked.get(thoughtId);
      return !row || !isRestricted(row); // a deleted thought is not restricted
    })
  );
  return c.json({ job, items: visible }, 200, corsHeaders);
});

app.post("/ingestion-jobs/:id/execute", async (c) => {
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id) || id <= 0) return c.json({ error: "Invalid id" }, 400, corsHeaders);
  const body = await c.req.json().catch(() => ({}));
  try {
    const { status, data } = await callSmartIngest("/execute", {
      job_id: id,
      skip_classification: body.skip_classification,
    });
    return c.json(data, status as ContentfulStatusCode, corsHeaders);
  } catch (error) {
    return c.json({ error: error instanceof Error ? error.message : "Execute failed" }, 502, corsHeaders);
  }
});

app.post("/ingest", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const text = String(body.text || "").trim();
  if (!text) return c.json({ error: "text is required" }, 400, corsHeaders);

  // Capture-source provenance: clients like the Chrome capture extension send
  // a source_metadata block (conversation IDs, model, page URL, platform,
  // client-side content fingerprint). Forward it to smart-ingest — which
  // spreads it into the persisted thought metadata — instead of overwriting
  // it with the dashboard block. Plain {text} callers (dashboard "Add to
  // Brain") keep the old defaults exactly.
  const callerMetadata =
    body.source_metadata && typeof body.source_metadata === "object" && !Array.isArray(body.source_metadata)
      ? body.source_metadata as Record<string, unknown>
      : null;

  try {
    // smart-ingest reads either key as the tier of every thought it stores. No client
    // needs that, so any value is refused.
    if (callerMetadata && ("sensitivity_tier" in callerMetadata || "sensitivity" in callerMetadata)) {
      throw new RestrictedError("Refused: source_metadata may not set a sensitivity tier.");
    }
    // smart-ingest runs the same secret check; refusing here keeps the text inside this
    // gateway. Only forwarded fields are scanned, so nothing else can block a capture.
    const { source_label, source_type } = body;
    refuseRestricted({ metadata: { text, source_label, source_type, source_metadata: callerMetadata } });
    if (isRestricted(body)) throw new RestrictedError("Refused: restricted content (restricted_tier) cannot be stored through this gateway.");
    const { status, data } = await callSmartIngest("", {
      text,
      // Not scanned above, so only a boolean may pass. smart-ingest acts on nothing but true.
      dry_run: body.dry_run === true,
      skip_classification: body.skip_classification === true,
      source_label: body.source_label ?? "dashboard",
      source_type: body.source_type ?? "dashboard_ingest",
      source_metadata: callerMetadata ?? { source_client: "dashboard", capture_mode: "add_to_brain" },
    });
    return c.json(data, status as ContentfulStatusCode, corsHeaders);
  } catch (error) {
    if (error instanceof RestrictedError) return c.json(...failure(error, "Ingest failed"));
    return c.json({ error: error instanceof Error ? error.message : "Ingest failed" }, 502, corsHeaders);
  }
});

Deno.serve((req) => {
  const url = new URL(req.url);
  if (url.pathname === "/open-brain-rest") {
    url.pathname = "/";
  } else if (url.pathname.startsWith("/open-brain-rest/")) {
    url.pathname = url.pathname.slice("/open-brain-rest".length);
  }
  return app.fetch(new Request(url, req));
});

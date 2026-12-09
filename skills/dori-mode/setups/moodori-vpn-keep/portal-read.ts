// Phase-2 named reads on the MIS status pattern: IRIS project status and company
// board / library / education lists. Read-only: no login, draft, submit, detail
// view of a document body, caller URL/selector or free search text. Each read
// opens its own tab in the keeper's Edge under the keeper's lock, loads the
// fixed page from the root-only private policy, reads configured columns and
// closes that tab. The owner's other tabs are never listed, attached or closed.
import { existsSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { run } from "../../scripts/src/run.ts";
import { inWindow, keepConfig, realDeps, stopTunnel, type Tunnel } from "./keep.ts";
import { evaluate, guardedRead, type Load, load, ownTab, pageState, type Probe, probeRead } from "./mis-status.ts";
import { lockPath, readyPath, socketPath } from "./vault-edge.ts";

export const requests = { iris: "portal.iris.lookup", company: "portal.company.lookup" } as const;
type Group = keyof typeof requests;
const sourcesOf: Record<Group, readonly string[]> = { iris: ["iris"], company: ["board", "library", "education"] };
export const STATES = ["planned", "active", "closed", "not_started", "draft", "submitted", "pending", "in_progress",
  "returned", "accepted", "completed", "open"] as const;
type State = typeof STATES[number];
type FieldType = "date" | "state" | "number" | "title";
export const FIELDS: Record<string, FieldType> = {
  title: "title", date: "date", start: "date", end: "date", due: "date",
  state: "state", evaluation: "state", budget: "state", report: "state",
  required_hours: "number", done_hours: "number",
};
// Which answer fields a source may ever expose. Nothing else leaves the page.
export const ALLOWED: Record<string, readonly string[]> = {
  iris: ["title", "start", "end", "due", "evaluation", "budget", "report"],
  board: ["title", "date"],
  library: ["title", "date"],
  education: ["title", "date", "due", "state", "required_hours", "done_hours"],
};

type Col = string | number;
export type Source = {
  url: string; mode: "nexacro" | "table";
  dataset?: string[]; total?: string[];
  table?: number; skip?: number; cols?: number;
  key?: Col; owner?: { column: Col; value: string };
  columns: Record<string, Col>; mapping?: Record<string, State>;
};
export type Query = {
  request: string; source: string; kind: "record" | "list"; owner_text: string; url?: string;
  key?: string; fields?: string[]; match?: string; from?: string; to?: string; limit?: number;
};
export type Answer =
  | { fields: Record<string, string | number>; as_of: string }
  | { rows: { title: string; date: string }[]; count: number; complete: boolean; as_of: string };
const realLoad: Load = { sleep: ms => Bun.sleep(ms), deadlineMs: 12_000 };

const AUTH = "owner_auth_required";
const fail = (): never => { throw new Error("unavailable"); };
const ident = /^[A-Za-z_]\w{0,63}$/;
const day = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d\d-\d\d$/.test(v)
  && new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) === v;
const propPath = (p: unknown): p is string[] => Array.isArray(p) && p.length > 0 && p.length <= 24
  && p.every(k => typeof k === "string" && ident.test(k) && !["__proto__", "prototype", "constructor"].includes(k));
const int = (v: unknown, lo: number, hi: number): v is number => Number.isSafeInteger(v) && (v as number) >= lo && (v as number) <= hi;
const text = (v: unknown, max: number): v is string => typeof v === "string" && v.length > 0 && v.length <= max;
const httpsUrl = (v: unknown): v is string => {
  if (!text(v, 2048)) return false;
  try { const u = new URL(v); return u.protocol === "https:" && !u.username && !u.password; } catch { return false; }
};

export function validSource(name: string, s: Source): boolean {
  const allowed = ALLOWED[name];
  if (!allowed || !s || typeof s !== "object" || !httpsUrl(s.url) || !s.columns || typeof s.columns !== "object") return false;
  const col = s.mode === "nexacro" ? (c: unknown) => typeof c === "string" && ident.test(c)
    : s.mode === "table" ? (c: unknown) => int(c, 0, (s.cols ?? 0) - 1) : undefined;
  if (!col) return false;
  if (s.mode === "nexacro" ? !propPath(s.dataset) || !propPath(s.total)
      : !int(s.table, 0, 63) || !int(s.skip, 0, 20) || !int(s.cols, 1, 64)) return false;
  const fields = Object.keys(s.columns);
  if (!fields.length || !fields.every(f => allowed.includes(f) && col(s.columns[f]))) return false;
  if (s.key !== undefined && !col(s.key)) return false;
  if (s.owner !== undefined && (!col(s.owner.column) || !text(s.owner.value, 200))) return false;
  const states = fields.some(f => FIELDS[f] === "state");
  return !states || (!!s.mapping && Object.keys(s.mapping).length > 0
    && Object.entries(s.mapping).every(([k, v]) => text(k, 200) && STATES.includes(v)));
}

export function validQuery(q: Query, s: Source): boolean {
  if (!q || !text(q.owner_text, 2000)) return false;
  if (q.url !== undefined && (!httpsUrl(q.url) || new URL(q.url).origin !== new URL(s.url).origin)) return false;
  if (q.kind === "record") {
    return s.key !== undefined && text(q.key, 200) && Array.isArray(q.fields) && q.fields.length > 0 && q.fields.length <= 8
      && new Set(q.fields).size === q.fields.length && q.fields.every(f => Object.hasOwn(s.columns, f));
  }
  if (q.kind !== "list" || !Object.hasOwn(s.columns, "title") || !Object.hasOwn(s.columns, "date") || !int(q.limit, 1, 20)) return false;
  if (q.match !== undefined && !text(q.match, 100)) return false;
  if ((q.from === undefined) !== (q.to === undefined)) return false;
  return q.from === undefined || (day(q.from) && day(q.to) && q.from <= q.to!);
}

// Serialized into our own tab after #607's pageState has ruled out a sign-in
// (it alone decides "auth" and "off", which load() counts as a sign-in only if
// the off-page persists, so SSO hops pass). An HTML table page is ready once the configured
// table (or, for the probe, any table) has a row past its header: a data row
// or the one-cell "no results" line. A table that never fills in times out.
function tableState(s: { url: string; table?: number; skip?: number }) {
  const g = globalThis as unknown as {
    location: { href: string }; nexacro?: { getApplication?: unknown };
    document: { readyState: string; querySelectorAll(q: string): ArrayLike<{ rows: ArrayLike<{ cells: ArrayLike<{ tagName: string }> }> }> };
  };
  if (g.location.href !== s.url || g.document.readyState !== "complete") return "wait";
  const all = Array.from(g.document.querySelectorAll("table"));
  if (s.table === undefined) {
    return typeof g.nexacro?.getApplication === "function"
      || all.some(t => Array.from(t.rows).some(r => Array.from(r.cells).some(c => c.tagName === "TD"))) ? "ready" : "wait";
  }
  const t = all[s.table];
  return t && t.rows.length > s.skip! ? "ready" : "wait";
}

const check = (url: string, src?: Source) => src?.mode === "nexacro"
  ? `(${pageState.toString()})(${JSON.stringify({ url, dataset: src.dataset, total: src.total })})`
  : `((m, t) => { const a = m(${JSON.stringify({ url })}); return a === "auth" || a === "off" ? a : t(${JSON.stringify({ url, table: src?.table, skip: src?.skip })}); })`
    + `(${pageState.toString()}, ${tableState.toString()})`;

type PageSpec = Omit<Source, "url" | "mapping"> & { url: string; types: Record<string, string>; mapping: Record<string, string> };
type PageQuery = Pick<Query, "kind" | "key" | "fields" | "match" | "from" | "to" | "limit">;
// Serialized into our own tab. Reads only the configured columns and returns
// only converted values (date, mapped state, number, title); never a row, page
// text, owner value or unmapped label. Fails closed (null) on any surprise.
function readPage(s: PageSpec, q: PageQuery) {
  const g = globalThis as unknown as {
    location: { href: string }; window: { top: unknown };
    nexacro: { getApplication(): Record<string, unknown> };
    document: { querySelectorAll(q: string): ArrayLike<{ rows: ArrayLike<{ cells: ArrayLike<{ textContent: string | null }> }> }> };
  };
  if (g.location.href !== s.url || g.window.top !== g.window) return null;
  const norm = (v: unknown) => typeof v === "number" ? String(v) : typeof v === "string" ? v.replace(/\s+/g, " ").trim() : null;
  const dates = (v: string) => v.length > 64 ? [] : [...v.matchAll(/(?<!\d)(\d{4})(?:\s*[-./년]\s*(\d{1,2})\s*[-./월]\s*(\d{1,2})|(\d\d)(\d\d))(?!\d)/g)]
    .map(m => `${m[1]}-${(m[2] ?? m[4])!.padStart(2, "0")}-${(m[3] ?? m[5])!.padStart(2, "0")}`)
    .filter(d => !Number.isNaN(Date.parse(`${d}T00:00:00Z`)) && new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) === d);
  const convert = (field: string, raw: unknown) => {
    const v = norm(raw);
    if (v === null) return null;
    const type = s.types[field];
    if (type === "title") return v && v.length <= 200 ? v : null;
    if (type === "state") return Object.hasOwn(s.mapping, v) ? s.mapping[v] : null;
    if (type === "number") {
      const m = v.match(/^(\d{1,4}(?:\.\d{1,2})?)(?:\s*[^\d\s.]{1,4})?$/);
      return m ? Number(m[1]) : null;
    }
    const d = dates(v);
    return d.length ? (field === "end" ? d[d.length - 1]! : d[0]!) : null;
  };
  let n: number, cell: (i: number, c: string | number) => unknown;
  if (s.mode === "nexacro") {
    type Data = { getRowCount(): number; getColumn(i: number, c: string): unknown };
    const app = g.nexacro.getApplication();
    const at = (path: string[]) => path.reduce<unknown>((o, k) => (o as Record<string, unknown>)[k], app);
    const d = at(s.dataset!) as Data;
    n = d.getRowCount();
    if (!Number.isSafeInteger(n) || n < 0 || n > 9999 || at(s.total!) !== n) return null;
    cell = (i, c) => d.getColumn(i, c as string);
  } else {
    const rows = Array.from(g.document.querySelectorAll("table")[s.table!]!.rows).slice(s.skip);
    // A single one-cell row is the page's "no results" line.
    const empty = rows.length === 1 && rows[0]!.cells.length === 1 && s.cols! > 1;
    if (!empty && rows.some(r => r.cells.length !== s.cols)) return null;
    n = empty ? 0 : rows.length;
    if (n > 9999) return null;
    cell = (i, c) => rows[i]!.cells[c as number]!.textContent;
  }
  const mine = (i: number) => !s.owner || norm(cell(i, s.owner.column)) === s.owner.value;
  if (q.kind === "record") {
    let found: Record<string, unknown> | undefined;
    for (let i = 0; i < n; ++i) {
      if (!mine(i) || norm(cell(i, s.key!)) !== q.key) continue;
      if (found) return null;
      found = {};
      for (const f of q.fields!) {
        const v = convert(f, cell(i, s.columns[f]!));
        if (v === null) return null;
        found[f] = v;
      }
    }
    return found ? { fields: found } : { missing: true };
  }
  const hits: { title: string; date: string }[] = [];
  for (let i = 0; i < n; ++i) {
    if (!mine(i)) continue;
    const title = convert("title", cell(i, s.columns["title"]!)), date = convert("date", cell(i, s.columns["date"]!));
    if (typeof title !== "string" || typeof date !== "string") return null;
    if (q.match !== undefined && !title.includes(q.match)) continue;
    if (q.from !== undefined && (date < q.from || date > q.to!)) continue;
    hits.push({ title, date });
  }
  hits.sort((a, b) => a.date < b.date ? 1 : a.date > b.date ? -1 : 0);
  return { rows: hits.slice(0, q.limit), count: hits.length, complete: s.mode === "nexacro" };
}

const title = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 200
  && !/[\p{Cc}\p{Cf}]/u.test(v) && v.trim() === v;
const typed: Record<FieldType, (v: unknown) => boolean> = {
  date: day,
  state: v => STATES.includes(v as State),
  number: v => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 9999 && Math.round(v * 100) === v * 100,
  title,
};

// Second projection outside the page: rebuilt from scratch, unknown keys and
// any value that is not of its field's type end the read.
export function project(raw: unknown, q: Query, now = Date.now()): Answer {
  const as_of = new Date(now).toISOString().slice(0, 10);
  if (!raw || typeof raw !== "object") return fail();
  const r = raw as { missing?: unknown; fields?: Record<string, unknown>; rows?: unknown; count?: unknown; complete?: unknown };
  if (q.kind === "record") {
    if (r.missing === true) throw new Error("not_found");
    if (!r.fields || typeof r.fields !== "object") return fail();
    const fields: Record<string, string | number> = {};
    for (const f of q.fields!) {
      const v = r.fields[f];
      if (!typed[FIELDS[f]!](v)) return fail();
      fields[f] = v as string | number;
    }
    return { fields, as_of };
  }
  if (!Array.isArray(r.rows) || r.rows.length > q.limit! || !int(r.count, r.rows.length, 9999) || typeof r.complete !== "boolean") return fail();
  const rows = r.rows.map((x: { title?: unknown; date?: unknown } | null) =>
    x && title(x.title) && day(x.date) ? { title: x.title, date: x.date } : fail());
  return { rows, count: r.count as number, complete: r.complete, as_of };
}

export async function sourceRead(name: string, src: Source, q: Query, sock: string, o: Load = realLoad): Promise<Answer> {
  if (!validSource(name, src) || q.source !== name || !validQuery(q, src)) return fail();
  const url = q.url ?? src.url;
  const types = Object.fromEntries(Object.keys(src.columns).map(f => [f, FIELDS[f]!]));
  const spec: PageSpec = { ...src, url, types, mapping: src.mapping ?? {} };
  const { kind, key, fields, match, from, to, limit } = q;
  return ownTab(sock, async tab => {
    await load(tab, url, check(url, src), o);
    const value = await evaluate(tab, `(${readPage.toString()})(${JSON.stringify(spec)},${JSON.stringify({ kind, key, fields, match, from, to, limit })})`);
    return project(value, q);
  });
}

// Serialized into our own tab for the structure probe of a non-Nexacro page:
// per table only row counts, the header row index, and per column of the first
// data row the header length plus the value's shape class and length.
function shape() {
  const g = globalThis as unknown as {
    nexacro?: { getApplication?: unknown };
    document: { querySelectorAll(q: string): ArrayLike<{ rows: ArrayLike<{ cells: ArrayLike<{ tagName: string; textContent: string | null }> }> }> };
  };
  if (typeof g.nexacro?.getApplication === "function") return { nexacro: true, tables: [] };
  const kind = (v: string) => !v ? "empty" : /^\d{4}(\s*[-./년]|\d{4}(?!\d))/.test(v) ? "date" : /^\d[\d,]*(\.\d+)?$/.test(v) ? "number" : "text";
  const tables = Array.from(g.document.querySelectorAll("table")).slice(0, 64).map(t => {
    const rows = Array.from(t.rows);
    const head = rows.findIndex(r => Array.from(r.cells).some(c => c.tagName === "TD"));
    const first = head < 0 ? undefined : rows[head];
    const label = head > 0 ? rows[head - 1] : undefined;
    return {
      rows: rows.length, head: head < 0 ? rows.length : head, cols: first ? first.cells.length : 0,
      columns: first ? Array.from(first.cells).slice(0, 64).map((c, i) => {
        const v = (c.textContent ?? "").replace(/\s+/g, " ").trim();
        return { t: kind(v), len: v.length, head: (label?.cells[i]?.textContent ?? "").replace(/\s+/g, " ").trim().length };
      }) : [],
    };
  });
  return { nexacro: false, tables };
}

export type TableProbe = { rows: number; head: number; cols: number; columns: { t: string; len: number; head: number }[] };
export type PortalProbe = { mode: "nexacro"; nexacro: Probe } | { mode: "table"; tables: TableProbe[] };
// Rebuilt outside the page: only small integers and the four shape names survive.
export function cleanTables(raw: unknown): TableProbe[] {
  const r = raw as { tables?: unknown } | null;
  if (!r || !Array.isArray(r.tables)) return fail();
  const n = (v: unknown, max: number) => int(v, 0, max) ? v as number : fail();
  return r.tables.slice(0, 64).map((t: { rows?: unknown; head?: unknown; cols?: unknown; columns?: unknown } | null) => ({
    rows: n(t?.rows, 1e6), head: n(t?.head, 1e6), cols: n(t?.cols, 64),
    columns: (Array.isArray(t?.columns) ? t.columns : fail()).slice(0, 64).map((c: { t?: unknown; len?: unknown; head?: unknown } | null) => ({
      t: ["empty", "date", "number", "text"].includes(c?.t as string) ? c!.t as string : fail(), len: n(c?.len, 1e6), head: n(c?.head, 1e6) })),
  }));
}

export async function portalProbe(url: string, sock: string, o: Load = realLoad): Promise<PortalProbe> {
  if (!httpsUrl(url)) return fail();
  const first = await ownTab(sock, async tab => {
    await load(tab, url, check(url), o);
    // Lists render after the document: keep looking until a table has data rows.
    for (const end = Date.now() + o.deadlineMs; ;) {
      const raw = await evaluate(tab, `(${shape.toString()})()`) as { nexacro?: unknown } | null;
      if (raw?.nexacro === true) return "nexacro" as const;
      const tables = cleanTables(raw);
      if (tables.some(t => t.rows > t.head) || Date.now() > end) return tables;
      await o.sleep(250);
    }
  });
  // A Nexacro application gets #607's masked dataset probe in a tab of its own.
  return first === "nexacro" ? { mode: "nexacro", nexacro: await probeRead(url, sock, o) } : { mode: "table", tables: first };
}

if (import.meta.main) {
  try {
    const [first, second, third, ...extra] = process.argv.slice(2);
    if (process.geteuid?.() !== 994 || !first || !second || extra.length) fail();
    let read: () => Promise<unknown>;
    // `--probe` is reachable only by root/vault directly: both request
    // allowlists put a fixed group word first.
    if (first === "--probe" && third === undefined) read = () => portalProbe(second!, socketPath);
    else {
      if (!Object.hasOwn(requests, first!) || !/^[a-f0-9]{32}$/.test(second!) || !/^[1-9]\d{16,19}\/[1-9]\d{16,19}$/.test(third ?? "")) fail();
      const group = first as Group;
      const profile = readFileSync("/etc/dori-vault/portal-sources.json");
      const digest = createHash("sha256").update(profile).digest("hex");
      if (spawnSync("/usr/local/libexec/dori-vault/portal-owner-read", [requests[group], second!, third!, digest],
        { stdio: "ignore", timeout: 7500 }).status !== 0) fail();
      const policy = JSON.parse(profile.toString("utf8")) as { sources: Record<string, Source>; queries: Record<string, Query> };
      const q = policy.queries[second!];
      if (!q || q.request !== requests[group] || !sourcesOf[group].includes(q.source) || !Object.hasOwn(policy.sources, q.source)) fail();
      read = () => sourceRead(q!.source, policy.sources[q!.source]!, q!, socketPath);
    }
    // Same keeper gate as mis-status.ts (its v2 payload is pinned byte-for-byte).
    const c = keepConfig(JSON.parse(readFileSync("/etc/dori-vault/vpn-keep.json", "utf8")));
    if (!c.on) throw new Error("vpn_unavailable");
    const tunnel: Tunnel = {};
    const d = realDeps(c.options, (args, opts) => run(args, { ...opts, timeoutMs: 3500 }), undefined, tunnel, undefined, socketPath);
    const allowed = () => {
      if (!inWindow(new Date(), c.options) || existsSync(c.options.pauseFile)) return false;
      const pid = Number(readFileSync(readyPath, "utf8"));
      if (!Number.isSafeInteger(pid) || pid <= 1) return false;
      return readFileSync(`/proc/${pid}/cgroup`, "utf8").split("\n").some(l => l.endsWith("/dori-vault-vpn-keep.service"));
    };
    const answer = await guardedRead(lockPath, allowed, d.state, async () => {
      try {
        await d.ensureAgents("existing-edge"); // tunnel only; never launch Edge, submit credentials or retry login
        return await read();
      } finally { await stopTunnel(tunnel); }
    });
    console.log(JSON.stringify(answer));
  } catch (err) {
    const reason = err instanceof Error && ["keeper_busy", "vpn_unavailable", AUTH, "not_found"].includes(err.message) ? err.message : "unavailable";
    console.log(JSON.stringify({ error: reason })); process.exitCode = 2;
  }
}

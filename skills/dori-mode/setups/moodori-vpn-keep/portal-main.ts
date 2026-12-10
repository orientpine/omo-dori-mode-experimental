// portal.main: the portal main page and root's boards (/etc/dori-vault/portal-main.json), by links only, in a tab of our own under the
// keeper's lock as mis-status.ts. No typing, form fill, submit, post, comment or like. A script-only link (the SSO
// hand-off, the JS pager, the post opener) is clicked with window.open captured and the address navigated in our tab;
// windows our tab opened are closed. Attachments are fetched in our tab (the Edge is on the owner's PC) into OUT_DIR.
import { closeSync, constants, fchmodSync, fsyncSync, linkSync, lstatSync, openSync, readdirSync, readFileSync, rmSync, writeSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { join, resolve } from "node:path";
import { run } from "../../scripts/src/run.ts";
import { keepConfig, realDeps, stopTunnel, type Tunnel, vaultReadAllowed } from "./keep.ts";
import { evaluate, guardedRead, type Load, load, ownTab } from "./mis-status.ts";
import { askKeeperSso, lockPath, readWithSso, socketPath, SSO_WAIT_MS } from "./vault-edge.ts";

type Tab = Parameters<Parameters<typeof ownTab>[2]>[0];
const POLICY_PATH = "/etc/dori-vault/portal-main.json";
const OUT_DIR = "/var/lib/dori-portal-out/portal-main"; // dori-vault:oriclaw 2750, made by the installer
const VAULT_HOME = "/var/lib/dori-vault";
export const MAX_FILES = 200;
const MAX_FILE = 64 << 20, MAX_PAGE = 200, FIND_PAGES = 10, MAX_ROWS = 50, MAX_BODY = 20_000, MAX_TEXT = 300;
const MAX_ANSWER = 256 << 10, CHUNK = 256 << 10, OFF_POLLS = 4, MAX_HOPS = 25;
const BUDGET = { list: 45_000, find: 90_000, post: 45_000, attach: 150_000 } as const;
const AUTH = "owner_auth_required";
const CATEGORIES = ["keeper_busy", "vpn_unavailable", AUTH, "not_found", "refused", "too_large", "out_full"];
const fail = (why = "unavailable"): never => { throw new Error(why); };
export const category = (e: unknown) => e instanceof Error && CATEGORIES.includes(e.message) ? e.message : "unavailable";

const FIELDS = ["title", "author", "date", "attach"] as const;
type Field = typeof FIELDS[number];
const LABELS: Record<Field, string[]> = {
  title: ["제목", "글제목"], author: ["작성자", "등록자", "글쓴이", "게시자", "작성부서"],
  date: ["등록일", "작성일", "게시일", "등록일자", "작성일자", "일자", "날짜"], attach: ["첨부", "파일", "첨부파일"],
};
const NEXT = ["다음", "다음 페이지", "다음페이지", "next", "Next", ">", "▶"];
type Board = { path: string[]; attach: string[]; idArg?: number };
export type Policy = { main: string; hosts: string[]; boards: Record<string, Board> };
export type Args = { op: "list"; board: string; page: number } | { op: "find"; board: string; text: string }
  | { op: "post"; board: string; page: number; id: string } | { op: "attach"; board: string; page: number; id: string; n: number };

const BOARD = /^[a-z][a-z0-9_]{0,31}$/, ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/, PAGE = /^[1-9]\d{0,2}$/;
const HOST = /^[a-z0-9-]+(\.[a-z0-9-]+)+(:\d{1,5})?$/, FRAGMENT = /^[\w./-]{1,64}$/;
const clean = (s: string) => s.length > 0 && s.trim() === s && !/[\p{Cc}\p{Cf}]/u.test(s);
const words = (v: unknown, max: number): v is string[] => Array.isArray(v) && v.length > 0 && v.length <= max
  && v.every(s => typeof s === "string" && s.length <= 60 && clean(s));
const allowed = (url: unknown, hosts: readonly string[]): url is string => {
  if (typeof url !== "string" || url.length > 4096) return false;
  try { const u = new URL(url); return u.protocol === "https:" && !u.username && !u.password && hosts.includes(u.host); } catch { return false; }
};

function validPolicy(p: unknown): p is Policy {
  const q = p as Policy | null;
  if (!q || typeof q !== "object" || !Array.isArray(q.hosts) || q.hosts.length < 1 || q.hosts.length > 8
      || !q.hosts.every(h => typeof h === "string" && HOST.test(h)) || !allowed(q.main, q.hosts) || !q.boards || typeof q.boards !== "object") return false;
  const boards = Object.entries(q.boards);
  return boards.length > 0 && boards.length <= 32 && boards.every(([key, b]) => BOARD.test(key) && !!b && typeof b === "object"
    && words(b.path, 6) && Array.isArray(b.attach) && b.attach.length > 0 && b.attach.length <= 4
    && b.attach.every(f => typeof f === "string" && FRAGMENT.test(f))
    && (b.idArg === undefined || (Number.isSafeInteger(b.idArg) && b.idArg >= 0 && b.idArg <= 9)));
}

// argv and policy gate: refused before any navigation
export function plan(argv: readonly string[], profile: Uint8Array): { args: Args; policy: Policy } {
  const [op, board = "", a, b, c, ...extra] = argv;
  const page = (v?: string) => v !== undefined && PAGE.test(v) && Number(v) <= MAX_PAGE ? Number(v) : fail("refused");
  const id = (v?: string) => v !== undefined && ID.test(v) ? v : fail("refused");
  if (extra.length || !BOARD.test(board)) fail("refused");
  const args: Args = op === "list" && b === undefined ? { op, board, page: page(a) }
    : op === "find" && b === undefined && a !== undefined && a.length <= 60 && a.trim() !== "" && !/[\p{Cc}\p{Cf}]/u.test(a) ? { op, board, text: a }
    : op === "post" && c === undefined ? { op, board, page: page(a), id: id(b) }
    : op === "attach" && c !== undefined && /^[1-9]\d?$/.test(c) ? { op, board, page: page(a), id: id(b), n: Number(c) }
    : fail("refused");
  let policy: unknown;
  try { policy = JSON.parse(Buffer.from(profile).toString("utf8")); } catch { return fail("refused"); }
  if (!validPolicy(policy) || !Object.hasOwn(policy.boards, board)) fail("refused");
  return { args, policy: policy as Policy };
}

type Cmd = { kind: "state" | "settle" | "title" | "follow" | "list" | "post" | "chunk"; hosts: string[]; label?: string; id?: string;
  page?: number; next?: string[]; labels?: Record<string, string[]>; idArg?: number | null; attach?: string[]; from?: number; size?: number };
// Serialized into our tab, synchronous (load() polls "state"), over every same-origin frame. Clicks only in
// "follow", only an <a> found by its label, row id or pager number.
function pm(c: Cmd): unknown {
  type Q = { querySelector(q: string): Node | null; querySelectorAll(q: string): ArrayLike<Node> };
  type Node = Q & { textContent: string | null; href?: string; parentElement: Node | null; click(): void; getAttribute(n: string): string | null;
    rows?: ArrayLike<{ cells: ArrayLike<Node> }> };
  type Win = { document: Q & { readyState: string; title: string; body: { innerText?: string } | null; };
    location: { href: string; assign(u: string): void }; frames: ArrayLike<Win>; name: string; open: unknown; __pmMark?: number };
  const top = globalThis as unknown as Win & { __pmOpened?: string; __pmFile?: Uint8Array };
  const norm = (v: string | null | undefined) => (v ?? "").replace(/\s+/g, " ").trim();
  const ok = (u: string) => { try { const x = new URL(u); return x.protocol === "https:" && !x.username && !x.password && c.hosts.includes(x.host); } catch { return false; } };
  const wins = () => {
    const out: Win[] = [], todo: Win[] = [top];
    while (todo.length && out.length < 32) {
      const w = todo.shift()!;
      try { if (!w.document) continue; out.push(w); for (let i = 0; i < w.frames.length; i++) todo.push(w.frames[i]!); } catch { /* another origin */ }
    }
    return out;
  };
  const all = (w: Win, q: string) => Array.from(w.document.querySelectorAll(q));
  const label = (a: Node) => norm(a.textContent) || norm(a.getAttribute("title")) || norm(a.querySelector("img")?.getAttribute("alt"));
  const ws = wins();
  const signIn = ws.some(w => w.document.querySelector("input[type=password]"));
  if (c.kind === "state" || c.kind === "settle") {
    const st = signIn ? "auth" : top.location.href === "about:blank" || ws.some(w => w.document.readyState !== "complete") ? "wait"
      : ok(top.location.href) ? "ready" : "off";
    return c.kind === "state" ? st : { st, opened: top.__pmOpened, changed: ws.some(w => w.__pmMark !== 1) };
  }
  if (c.kind === "title") return top.document.title;
  if (c.kind === "chunk") {
    const part = top.__pmFile!.subarray(c.from!, c.from! + c.size!);
    let s = "";
    for (let i = 0; i < part.length; i += 8192) s += String.fromCharCode(...part.subarray(i, i + 8192));
    return btoa(s);
  }
  const args = (a: Node) => {
    const call = /\(([^()]*)\)/.exec(norm(a.getAttribute("onclick")) || norm(a.getAttribute("href")));
    if (call) return call[1]!.split(",").map(s => s.trim().replace(/^(['"])(.*)\1$/, "$2"));
    try { return [...new URL(a.href ?? "").searchParams.values()]; } catch { return []; }
  };
  // the first table whose header holds a title and a date label; a row's id is an argument of its title link
  const list = () => {
    for (const w of ws) for (const t of all(w, "table")) {
      const rows = Array.from(t.rows ?? []);
      const has = (r: { cells: ArrayLike<Node> }, f: string) => Array.from(r.cells).some(x => c.labels![f]!.includes(norm(x.textContent)));
      const h = rows.findIndex(r => has(r, "title") && has(r, "date"));
      if (h < 0) continue;
      const head = Array.from(rows[h]!.cells).map(x => norm(x.textContent));
      const col = (f: string) => head.findIndex(x => c.labels![f]!.includes(x));
      const out: { a: Node; id: string; title: string; author: string; date: string; attach: boolean }[] = [];
      for (const r of rows.slice(h + 1)) {
        const cells = Array.from(r.cells);
        const a = cells.length === head.length ? cells[col("title")]!.querySelector("a") : null;
        const v = a ? args(a) : [];
        const id = c.idArg != null ? v[c.idArg] : v.find(x => /^[A-Za-z0-9][A-Za-z0-9_.-]{1,63}$/.test(x) && /\d/.test(x));
        if (!a || !id) continue;
        const text = (f: string) => col(f) < 0 ? "" : norm(cells[col(f)]!.textContent);
        const at = col("attach") < 0 ? null : cells[col("attach")]!;
        out.push({ a, id, title: norm(a.textContent) || text("title"), author: text("author"), date: text("date"),
          attach: !!at && (!!at.querySelector("img") || !!at.querySelector("a") || norm(at.textContent) !== "") });
      }
      return { w, rows: out, title: w.document.title };
    }
    return null;
  };
  // the pager's current page: a plain number beside numbered page links
  const current = (w: Win) => {
    for (const e of all(w, "strong,b,em,span")) {
      const t = norm(e.textContent);
      if (/^\d{1,3}$/.test(t) && !e.querySelector("a") && Array.from(e.parentElement?.querySelectorAll("a") ?? []).some(a => /^\d{1,3}$/.test(label(a)))) return Number(t);
    }
    return null;
  };
  if (c.kind === "list") {
    if (signIn) return "auth";
    const l = list();
    return l && { title: l.title, sig: l.rows.map(r => r.id).join(","), current: current(l.w), rows: l.rows.map(({ a: _, ...r }) => r) };
  }
  if (c.kind === "post") {
    const body = ws.map(w => w.document.body?.innerText ?? "").join("\n");
    const seen = new Set<string>(), files: { name: string; size: string | null; href: string }[] = [];
    for (const w of ws) for (const a of all(w, "a")) {
      const href = a.href ?? "";
      if (!ok(href) || seen.has(href) || !c.attach!.some(p => new URL(href).pathname.includes(p))) continue;
      seen.add(href);
      const name = label(a);
      const size = /(\d[\d,.]*\s*(?:[KMGT]i?B|bytes?|B))(?![A-Za-z])/i.exec(norm(a.parentElement?.textContent).replace(name, " "));
      files.push({ name, size: size?.[1] ?? null, href });
    }
    return { title: top.document.title, body, files };
  }
  let hit: [Win, Node, string] | undefined;
  if (c.label !== undefined) for (const w of ws) { const a = all(w, "a").find(x => label(x) === c.label); if (a && !hit) hit = [w, a, "label"]; }
  else {
    const l = list();
    if (l && c.id !== undefined) { const r = l.rows.find(x => x.id === c.id); if (r) hit = [l.w, r.a, "row"]; }
    else if (l) for (const [want, via] of [[String(c.page), "page"], ...(c.next ?? []).map(n => [n, "next"])] as [string, string][]) {
      const a = all(l.w, "a").find(x => label(x) === want);
      if (a) { hit = [l.w, a, via]; break; }
    }
  }
  if (!hit) return { missing: true };
  const [w, a, via] = hit;
  const raw = norm(a.getAttribute("href"));
  for (const x of ws) x.__pmMark = 1;
  if (raw && !raw.startsWith("#") && !/^javascript:/i.test(raw) && a.getAttribute("onclick") === null) {
    const url = a.href ?? "";
    if (!ok(url)) return { foreign: true };
    const t = norm(a.getAttribute("target")).toLowerCase();
    const into = t === "" || t === "_self" ? w : ws.find(x => x.name && x.name.toLowerCase() === t);
    if (!into || into === top) return { go: url, via };
    into.location.assign(url);
    return { moved: true, via };
  }
  delete top.__pmOpened;
  for (const x of ws) x.open = (u?: unknown) => {
    top.__pmOpened = typeof u === "string" && u ? new URL(u, x.location.href).href : "";
    return { closed: false, focus() {}, blur() {}, close() {} };
  };
  a.click();
  return { clicked: true, via };
}

// Serialized into our tab: one attachment by its link with the session's cookies, at most `max` bytes.
async function pmFetch(c: { href: string; hosts: string[]; max: number }) {
  const g = globalThis as unknown as { fetch(u: string, o: object): Promise<Response>; __pmFile?: Uint8Array };
  const ok = (u: string) => { try { const x = new URL(u); return x.protocol === "https:" && c.hosts.includes(x.host); } catch { return false; } };
  if (!ok(c.href)) return { error: "refused" };
  const r = await g.fetch(c.href, { credentials: "include", redirect: "follow" });
  if (!r.ok || (r.url && !ok(r.url)) || /text\/html/i.test(r.headers.get("content-type") ?? "") || !r.body) return { error: "unavailable" };
  if (Number(r.headers.get("content-length") ?? 0) > c.max) return { error: "too_large" };
  const reader = r.body.getReader(), parts: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.length;
    if (n > c.max) { await reader.cancel(); return { error: "too_large" }; }
    parts.push(value);
  }
  const out = new Uint8Array(n);
  parts.reduce((at, p) => { out.set(p, at); return at + p.length; }, 0);
  g.__pmFile = out;
  return { bytes: n };
}

type List = { title: string; sig: string; current: number | null; rows: { id: string; title: string; author: string; date: string; attach: boolean }[] };
type Ctx = { tab: Tab; own: string; sock: string; opened: Set<string>; p: Policy; b: Board; o: Load };
const js = (c: Partial<Cmd>) => `(${pm.toString()})(${JSON.stringify(c)})`;
const due = (o: Load) => { if (Date.now() > o.end) fail(); };
const page = (x: Ctx, c: Partial<Cmd>) => evaluate(x.tab, js({ hosts: x.p.hosts, labels: LABELS, idArg: x.b.idArg ?? null, ...c }));

async function go(x: Ctx, url: string) {
  if (!allowed(url, x.p.hosts)) fail();
  await load(x.tab, url, js({ kind: "state", hosts: x.p.hosts }), x.o);
}

// The page windows our tab opened, by their opener only.
async function windows(x: Ctx): Promise<{ id: string; url: string }[]> {
  const infos = (await x.tab.call("Target.getTargets") as { targetInfos?: unknown }).targetInfos;
  if (!Array.isArray(infos)) return [];
  return infos.flatMap((t: { type?: unknown; targetId?: unknown; openerId?: unknown; url?: unknown }) =>
    t.type === "page" && t.openerId === x.own && typeof t.targetId === "string" && /^[A-Za-z0-9-]{1,80}$/.test(t.targetId)
      && typeof t.url === "string" ? [{ id: t.targetId, url: t.url }] : []);
}
const shut = (x: Ctx, id: string) => fetch(`http://localhost/json/close/${id}`, { unix: x.sock, redirect: "error",
  signal: AbortSignal.timeout(2000) }).then(() => undefined, () => undefined);

// After an in-page move: until the captured address (or one a window of ours kept OFF_POLLS looks on a policy host) is
// navigated, a document was replaced, or the list's rows changed. A sign-in is owner_auth_required, as in load().
async function settle(x: Ctx, before?: string) {
  const seen = new Map<string, { url: string; n: number }>();
  for (let off = 0; ;) {
    const s = await page(x, { kind: "settle" }) as { st?: string; opened?: unknown; changed?: boolean } | null;
    off = s?.st === "off" ? off + 1 : 0;
    if (x.tab.auth() || s?.st === "auth" || off >= OFF_POLLS) throw new Error(AUTH);
    if (typeof s?.opened === "string") return s.opened ? go(x, s.opened) : fail();
    for (const w of await windows(x)) {
      x.opened.add(w.id);
      const n = seen.get(w.id)?.url === w.url ? seen.get(w.id)!.n + 1 : 1;
      seen.set(w.id, { url: w.url, n });
      if (n >= OFF_POLLS && allowed(w.url, x.p.hosts)) { await shut(x, w.id); return go(x, w.url); }
    }
    if (s?.st === "ready" && (s.changed || (before !== undefined && (await listOf(x, true))?.sig !== before))) return;
    due(x.o);
    await x.o.sleep(250);
  }
}

async function move(x: Ctx, c: Partial<Cmd>, missing: string, before?: string): Promise<string> {
  const r = await page(x, { ...c, kind: "follow" }) as { go?: string; moved?: true; clicked?: true; missing?: true; via?: string } | null;
  if (r?.missing) return missing === "ok" ? "missing" : fail(missing);
  if (r?.go) await go(x, r.go);
  else if (r?.moved || r?.clicked) await settle(x, before);
  else fail();
  return r?.via ?? fail();
}

async function listOf(x: Ctx, once: true): Promise<List | null>;
async function listOf(x: Ctx): Promise<List>;
async function listOf(x: Ctx, once = false): Promise<List | null> {
  for (;;) {
    const l = await page(x, { kind: "list" }) as List | "auth" | null;
    if (l === "auth") throw new Error(AUTH);
    if (l || once) return l;
    due(x.o);
    await x.o.sleep(250);
  }
}

// The pager's number link, else its next-block link; the page reached must be the pager's current one. Null when no
// link leads there (past the last page).
async function pageTo(x: Ctx, l: List, to: number): Promise<List | null> {
  for (let hops = 0; hops < MAX_HOPS; hops++) {
    if (l.current === to) return l;
    const r = await move(x, { page: to, next: NEXT }, "ok", l.sig);
    if (r === "missing") return null;
    l = await listOf(x);
    if (r === "page") return l.current === null || l.current === to ? l : fail();
  }
  return null;
}

const text = (v: unknown, max = MAX_TEXT, lines = false) => typeof v === "string"
  ? v.replace(lines ? /(?!\n)[\p{Cc}\p{Cf}]/gu : /[\p{Cc}\p{Cf}]/gu, " ").trim().slice(0, max) : fail();
const rows = (l: List, max = MAX_ROWS) => l.rows.slice(0, max).map(r => ID.test(r.id) && typeof r.attach === "boolean"
  ? { title: text(r.title), author: text(r.author, 100), date: text(r.date, 40), attach: r.attach, id: r.id } : fail());
const capped = <T>(a: T): T => JSON.stringify(a).length <= MAX_ANSWER ? a : fail();

export async function portalMain(p: Policy, args: Args, sock: string, o: Load, out = OUT_DIR): Promise<Record<string, unknown>> {
  if (!validPolicy(p) || !Object.hasOwn(p.boards, args.board)) fail("refused");
  const b = p.boards[args.board]!;
  if (o.end - Date.now() < 2000) fail();
  return capped(await ownTab(sock, o.end, async (tab, own) => {
    const x: Ctx = { tab, own, sock, opened: new Set(), p, b, o };
    try { return await walk(x, args, out); } finally { for (const id of x.opened) await shut(x, id); }
  }, 2 << 20));
}

async function walk(x: Ctx, args: Args, out: string): Promise<Record<string, unknown>> {
  const { tab, p, b, o } = x;
  await go(x, p.main);
  const main = text(await page(x, { kind: "title" }));
  for (const label of b.path) await move(x, { label }, "unavailable");
  let l = await listOf(x);
  if (args.op === "find") {
    const want = args.text.toLowerCase(), hits: Record<string, unknown>[] = [];
    let n = 1, last = false;
    for (;; n++) {
      hits.push(...rows(l, l.rows.length).filter(r => r.title.toLowerCase().includes(want)).map(r => ({ ...r, page: n })));
      const next = n < FIND_PAGES ? await pageTo(x, l, n + 1) : null;
      if (!next) { last = n < FIND_PAGES; break; }
      l = next;
    }
    // complete: the last page was reached and no match was cut
    return { main, title: text(l.title), rows: hits.slice(0, MAX_ROWS), count: hits.length, pages: n, complete: last && hits.length <= MAX_ROWS };
  }
  if (args.page !== 1) l = await pageTo(x, l, args.page) ?? fail("not_found");
  if (args.op === "list") return { main, title: text(l.title), page: args.page, rows: rows(l), more: l.rows.length > MAX_ROWS };
  if (!l.rows.some(r => r.id === args.id)) fail("not_found");
  await move(x, { id: args.id }, "not_found");
  const post = await page(x, { kind: "post", attach: b.attach }) as { title?: unknown; body?: unknown; files?: { name: string; size: string | null; href: string }[] } | null;
  if (!post || !Array.isArray(post.files)) return fail();
  const files = post.files.slice(0, 50);
  if (args.op === "post") {
    const body = text(typeof post.body === "string" ? post.body.replace(/[^\S\n]+/g, " ").replace(/\n\s*\n\s*/g, "\n\n") : null, MAX_BODY + 1, true);
    return { main, title: text(post.title), body: body.slice(0, MAX_BODY), truncated: body.length > MAX_BODY,
      attachments: files.map(f => ({ name: text(f.name, 200), size: f.size === null ? null : text(f.size, 40) })) };
  }
  const f = files[args.n - 1] ?? fail("not_found");
  const ms = Math.max(1000, o.end - Date.now());
  const got = (await tab.call("Runtime.evaluate", { expression: `(${pmFetch.toString()})(${JSON.stringify({ href: f.href, hosts: p.hosts, max: MAX_FILE })})`,
    awaitPromise: true, returnByValue: true, silent: true }, ms)).result?.value as { bytes?: unknown; error?: unknown } | undefined;
  if (typeof got?.error === "string") fail(got.error);
  const size = Number.isSafeInteger(got?.bytes) && (got!.bytes as number) <= MAX_FILE ? got!.bytes as number : fail();
  const data = new Uint8Array(size);
  for (let at = 0; at < size; at += CHUNK) {
    due(o);
    const part = Buffer.from(text(await page(x, { kind: "chunk", from: at, size: CHUNK }), CHUNK * 2), "base64");
    if (part.length !== Math.min(CHUNK, size - at)) fail();
    data.set(part, at);
  }
  return saveOut(out, args.board, args.id, args.n, f.name, data);
}

const safeName = (raw: string) => {
  let s = raw.normalize("NFC").replace(/[^\p{L}\p{N} ._()+,-]/gu, "_").replace(/\s+/g, " ").replace(/^[ .]+|[ .]+$/g, "");
  while (Buffer.byteLength(s) > 150) s = [...s].slice(0, -1).join("");
  return s || "file";
};

// One attachment into a 2750 directory of ours, never under the vault's home: MAX_FILES entries at most, a sanitized
// name, created exclusively (" (2)".." (9)" when taken).
export function saveOut(dir: string, board: string, id: string, n: number, name: string, data: Uint8Array) {
  const d = resolve(dir);
  if (d === VAULT_HOME || d.startsWith(`${VAULT_HOME}/`)) fail("refused");
  const st = lstatSync(d);
  if (!st.isDirectory() || st.uid !== process.geteuid?.() || (st.mode & 0o7777) !== 0o2750) fail();
  if (readdirSync(d).length >= MAX_FILES) fail("out_full");
  if (data.length > MAX_FILE) fail("too_large");
  const safe = safeName(name), dot = safe.lastIndexOf(".");
  const [stem, ext] = [`${board}-${id}-${n}-${dot > 0 ? safe.slice(0, dot) : safe}`, dot > 0 ? safe.slice(dot) : ""];
  const base = stem + ext;
  const tmp = join(d, `.part-${randomBytes(8).toString("hex")}`);
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    try {
      fchmodSync(fd, 0o640);
      for (let at = 0; at < data.length;) at += writeSync(fd, data, at);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    for (let k = 1; k <= 9; k++) {
      const file = k === 1 ? base : `${stem} (${k})${ext}`;
      try { linkSync(tmp, join(d, file)); } catch (e) { if ((e as { code?: string }).code === "EEXIST") continue; throw e; }
      return { file, bytes: data.length, sha256: createHash("sha256").update(data).digest("hex") };
    }
    return fail();
  } finally { rmSync(tmp, { force: true }); }
}

export const withKeeperSso = <T>(attempt: () => Promise<T>, askSso: () => Promise<string>, o: Load, op: Args["op"]) =>
  readWithSso(attempt, askSso, () => { o.end = Date.now() + BUDGET[op]; });

if (import.meta.main) {
  const op = process.argv[2] ?? "";
  const budget: Load = { sleep: ms => Bun.sleep(ms), end: Date.now() + (Object.hasOwn(BUDGET, op) ? BUDGET[op as Args["op"]] : 0) };
  try {
    if (process.geteuid?.() !== 994) fail();
    const { args, policy } = plan(process.argv.slice(2), readFileSync(POLICY_PATH));
    // Same keeper gate as mis-status.ts and portal-read.ts.
    const c = keepConfig(JSON.parse(readFileSync("/etc/dori-vault/vpn-keep.json", "utf8")));
    if (!c.on) throw new Error("vpn_unavailable");
    const tunnel: Tunnel = {};
    const d = realDeps(c.options, (a, opts) => run(a, { ...opts, timeoutMs: 3500 }), undefined, tunnel, undefined, socketPath);
    const inWindow = () => vaultReadAllowed(c.options, new Date());
    const answer = await withKeeperSso(() => guardedRead(lockPath, inWindow, d.state, async () => {
      try {
        await d.ensureAgents("existing-edge"); // tunnel only; never launch Edge, submit credentials or retry login
        return await portalMain(policy, args, socketPath, budget);
      } finally { await stopTunnel(tunnel); }
    }), () => askKeeperSso(ms => Bun.sleep(ms), SSO_WAIT_MS), budget, args.op);
    console.log(JSON.stringify(answer));
  } catch (err) {
    console.log(JSON.stringify({ error: category(err) })); process.exitCode = 2;
  }
}

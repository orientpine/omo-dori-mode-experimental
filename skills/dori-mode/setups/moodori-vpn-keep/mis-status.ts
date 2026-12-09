// No portal login, navigation, submission, detail view, arbitrary command or
// caller-provided URL/selector. The only target is the owner's dedicated MIS
// list view identified in the private site policy. A stale view is not status.
import { existsSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { run } from "../../scripts/src/run.ts";
import { inWindow, keepConfig, realDeps, stopTunnel, type Tunnel } from "./keep.ts";
import { lockPath, pageSocket, readyPath, socketPath, tryEdgeLock } from "./vault-edge.ts";

const states = ["draft", "pending", "in_progress", "completed", "returned", "withdrawn"] as const;
type State = typeof states[number];
type Answer = { status: State; date: string } | { count: number; date: string };
type Query = { kind: "document" | "count"; key: string; status: State; from: string; to: string; owner_text: string };
type Site = {
  url: string; target: string; dataset: string[]; ownerColumn: string; ownerValue: string;
  idColumn: string; stateColumn: string; dateColumn: string; mapping: Record<string, State>;
  stamp: string[]; total: string[]; queries: Record<string, Query>;
};

const fail = (): never => { throw new Error("unavailable"); };
const day = (value: unknown): value is string => typeof value === "string" && /^\d{4}-\d\d-\d\d$/.test(value)
  && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;
export function project(raw: unknown, kind: Query["kind"]): Answer {
  if (!raw || typeof raw !== "object" || !("date" in raw) || !day(raw.date)) return fail();
  if (kind === "document" && "status" in raw && states.includes(raw.status as State))
    return { status: raw.status as State, date: raw.date };
  if (kind === "count" && "count" in raw && typeof raw.count === "number" && Number.isInteger(raw.count)
      && raw.count >= 0 && raw.count <= 9999) return { count: raw.count, date: raw.date };
  return fail();
}

// Serialized into the *fixed* first-party list page; must be self-contained.
// Read specific columns, never serialize a row or page text. Fail closed if
// the complete list or its authoritative last-refresh time cannot be checked.
function snapshot(s: Omit<Site, "queries">, q: Omit<Query, "owner_text">, now: number) {
  const { location, window } = globalThis as unknown as { location: { href: string }; window: { top: unknown } };
  if (location.href !== s.url || window.top !== window) return null;
  type Data = { getRowCount(): number; getColumn(i: number, c: string): unknown };
  const app = (globalThis as unknown as { nexacro: { getApplication(): Record<string, unknown> } }).nexacro.getApplication();
  const at = (path: string[]) => path.reduce<unknown>((o, k) => (o as Record<string, unknown>)[k], app);
  const d = at(s.dataset) as Data;
  const n = d.getRowCount(), total = at(s.total), stamp = at(s.stamp);
  if (!Number.isSafeInteger(n) || n < 0 || n > 9999 || total !== n || typeof stamp !== "string") return null;
  const t = Date.parse(stamp);
  if (!Number.isFinite(t) || !/(?:Z|[+-]\d\d:\d\d)$/.test(stamp) || t > now + 5000 || now - t > 60000) return null;
  let count = 0, found;
  for (let i = 0; i < n; ++i) {
    if (d.getColumn(i, s.ownerColumn) !== s.ownerValue) continue;
    if (q.kind === "document" && d.getColumn(i, s.idColumn) !== q.key) continue;
    const val = d.getColumn(i, s.stateColumn), date = d.getColumn(i, s.dateColumn);
    if (typeof val !== "string" || !Object.hasOwn(s.mapping, val) || typeof date !== "string") return null;
    const iso = date.replace(/^(\d{4})(\d\d)(\d\d)$/, "$1-$2-$3");
    if (!/^\d{4}-\d\d-\d\d$/.test(iso) || new Date(`${iso}T00:00:00Z`).toISOString().slice(0, 10) !== iso) return null;
    if (q.kind === "document") {
      if (found) return null;
      found = { status: s.mapping[val], date: iso };
    } else if (q.from <= iso && iso <= q.to && s.mapping[val] === q.status) count++;
  }
  return q.kind === "document" ? found ?? null : { count, date: new Date(t).toISOString().slice(0, 10) };
}

export async function listRead(site: Site, q: Query, sock: string): Promise<Answer> {
  if (new URL(site.url).protocol !== "https:" || !/^[A-Za-z0-9-]{1,80}$/.test(site.target)
      || !["document", "count"].includes(q.kind) || !site.ownerValue || !q.owner_text
      || (q.kind === "document" ? !q.key : !day(q.from) || !day(q.to) || q.from > q.to || !states.includes(q.status))) return fail();
  const { url, target, dataset, ownerColumn, ownerValue, idColumn, stateColumn, dateColumn, mapping, stamp, total } = site;
  const s = { url, target, dataset, ownerColumn, ownerValue, idColumn, stateColumn, dateColumn, mapping, stamp, total };
  const { kind, key, status, from, to } = q;
  const query = { kind, key, status, from, to };
  for (const path of [s.dataset, s.total, s.stamp]) {
    if (!Array.isArray(path) || !path.length || path.length > 24 || path.some(k => !/^[A-Za-z_]\w{0,63}$/.test(k)
        || ["__proto__", "prototype", "constructor"].includes(k))) return fail();
  }
  const res = await fetch("http://localhost/json/list", { unix: sock, redirect: "error", signal: AbortSignal.timeout(2000) });
  if (!res.ok) return fail();
  const pages = await res.json() as { id: string; type: string; url: string; webSocketDebuggerUrl: string }[];
  const matches = pages.filter(p => p.id === s.target && p.type === "page" && p.url === s.url);
  const p = matches[0];
  if (!p || matches.length !== 1 || new URL(p.webSocketDebuggerUrl).pathname !== `/devtools/page/${s.target}`) return fail();
  const ws = new WebSocket(pageSocket(p.webSocketDebuggerUrl, sock));
  try {
    return await new Promise<Answer>((resolve, reject) => {
      const refuse = () => reject(new Error("unavailable"));
      const timer = setTimeout(refuse, 3500);
      ws.onclose = ws.onerror = () => { clearTimeout(timer); refuse(); };
      ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: {
        expression: `(${snapshot.toString()})(${JSON.stringify(s)},${JSON.stringify(query)},${Date.now()})`,
        returnByValue: true, silent: true, timeout: 1500,
      } }));
      ws.onmessage = e => {
        try {
          if (typeof e.data !== "string" || e.data.length > 8192) return refuse();
          const packet = JSON.parse(e.data);
          if (packet.id !== 1) return;
          clearTimeout(timer);
          if (packet.error || packet.result?.exceptionDetails) return refuse();
          resolve(project(packet.result.result.value, q.kind));
        } catch { refuse(); }
      };
    });
  } finally { ws.close(); }
}

export async function guardedRead<T>(lock: string, allowed: () => boolean, vpn: () => Promise<string>, read: () => Promise<T>) {
  const release = tryEdgeLock(lock);
  if (!release) throw new Error("keeper_busy");
  try {
    if (!allowed() || await vpn() !== "UP" || !allowed()) throw new Error("vpn_unavailable");
    const result = await read();
    if (!allowed()) throw new Error("vpn_unavailable");
    return result;
  } finally { release(); }
}

if (import.meta.main) {
  try {
    const [ref, basis, ...extra] = process.argv.slice(2);
    if (process.geteuid?.() !== 994 || !ref || !basis || extra.length || !/^[a-f0-9]{32}$/.test(ref)
        || !/^[1-9]\d{16,19}\/[1-9]\d{16,19}$/.test(basis)) fail();
    const profile = readFileSync("/etc/dori-vault/mis-status.json");
    const digest = createHash("sha256").update(profile).digest("hex");
    if (spawnSync("/usr/local/libexec/dori-vault/mis-owner-read", [ref!, basis!, digest], { stdio: "ignore", timeout: 7500 }).status !== 0) fail();
    const c = keepConfig(JSON.parse(readFileSync("/etc/dori-vault/vpn-keep.json", "utf8")));
    if (!c.on) throw new Error("vpn_unavailable");
    const site: Site = JSON.parse(profile.toString("utf8"));
    const q = site.queries[ref!]; if (!q) throw new Error("unavailable");
    const tunnel: Tunnel = {};
    const d = realDeps(c.options, (args, opts) => run(args, { ...opts, timeoutMs: 3500 }), undefined, tunnel, undefined, socketPath);
    const allowed = () => {
      if (!inWindow(new Date(), c.options) || existsSync(c.options.pauseFile)) return false;
      const pid = Number(readFileSync(readyPath, "utf8"));
      if (!Number.isSafeInteger(pid) || pid <= 1) return false;
      // Stale permit after a service stop or rollback is not a usable session.
      return readFileSync(`/proc/${pid}/cgroup`, "utf8").split("\n").some(l => l.endsWith("/dori-vault-vpn-keep.service"));
    };
    const answer = await guardedRead(lockPath, allowed, d.state, async () => {
      try {
        await d.ensureAgents("existing-edge"); // tunnel only; never launch Edge, submit credentials or retry login
        return await listRead(site, q, socketPath);
      } finally { await stopTunnel(tunnel); }
    });
    console.log(JSON.stringify(answer));
  } catch (err) {
    const reason = err instanceof Error && ["keeper_busy", "vpn_unavailable"].includes(err.message) ? err.message : "unavailable";
    console.log(JSON.stringify({ error: reason })); process.exitCode = 2;
  }
}

import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { cleanProbe, guardedRead, listRead, probeRead, project } from "../../setups/moodori-vpn-keep/mis-status.ts";
import { tryEdgeLock } from "../../setups/moodori-vpn-keep/vault-edge.ts";

const dirs: string[] = [];
function makeDir() {
  const d = mkdtempSync(join(tmpdir(), "mis-"));
  dirs.push(d);
  return d;
}
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

test.skipIf(process.platform !== "linux")("conflicting open description prevents even the VPN probe; DOWN and STOP prevent reads", async () => {
  const lock = join(makeDir(), "lock");
  writeFileSync(lock, "", { mode: 0o600 });
  const release = tryEdgeLock(lock)!;
  let probes = 0, reads = 0;
  const probe = async () => { ++probes; return "DOWN"; };
  const read = async () => ++reads;
  try { await expect(guardedRead(lock, () => true, probe, read)).rejects.toThrow("keeper_busy"); }
  finally { release(); }
  expect(probes).toBe(0);
  await expect(guardedRead(lock, () => true, probe, read)).rejects.toThrow("vpn_unavailable");
  await expect(guardedRead(lock, () => false, probe, read)).rejects.toThrow("vpn_unavailable");
  expect([probes, reads]).toEqual([1, 0]);
  expect(await guardedRead(lock, () => true, async () => "UP", read)).toBe(1);
});

test("second projection discards upstream secrets and refuses unrecognized status/date", () => {
  expect(project({ status: "completed", date: "2026-12-01", body: "private", session: "private" }, "document"))
    .toEqual({ status: "completed", date: "2026-12-01" });
  expect(() => project({ status: "body text", date: "2026-12-01" }, "document")).toThrow();
  expect(() => project({ count: 3, date: "2026-02-30" }, "count")).toThrow();
});

const url = "https://example.invalid/list";
const OWNER_TABS = ["owner-mail", "owner-mis"];
const SECRET = ["Fiction Person", "DOC2026120700002", "20261201", "done-label"] as const;
type Scenario = { href?: string; password?: boolean; dialog?: boolean; status?: number; total?: number; loadingPolls?: number; hop?: number };

// Fake Edge DevTools on a Unix socket: owner tabs exist, our tab starts blank,
// navigation and page evaluation run against a fictional Nexacro list.
function fakeEdge(lock: string, sc: Scenario = {}) {
  const sock = join(makeDir(), "edge.sock");
  const rows = [
    { owner: "other", id: SECRET[1], phase: "unknown", day: "20260101" },
    { owner: SECRET[0], id: SECRET[1], phase: SECRET[3], day: SECRET[2] },
  ];
  const log = { created: [] as string[], closed: [] as string[], attached: [] as string[], listed: 0, lockHeld: [] as boolean[], cmds: [] as string[] };
  const held = () => { const r = tryEdgeLock(lock); r?.(); log.lockHeld.push(!r); };
  const tabs = new Map<string, { href: string }>();
  let evals = 0, hops = 0;
  const data = { getRowCount: () => rows.length, getColCount: () => 4,
    getColID: (i: number) => ["owner", "id", "phase", "day"][i],
    getColumnInfo: () => ({ type: "STRING", size: 32 }),
    getColumn: (i: number, c: keyof typeof rows[number]) => rows[i]?.[c] };
  const app = {
    mainframe: { form: { ds_list: data, grid: { binddataset: "ds_list" },
      cache: { [SECRET[1]]: { n: rows.length } }, [SECRET[0]]: 7 } },
    get total() { return evals <= (sc.loadingPolls ?? 0) ? undefined : sc.total ?? rows.length; },
  };
  const server = Bun.serve({
    unix: sock,
    fetch(req, srv) {
      const u = new URL(req.url);
      if (u.pathname === "/json/list") { log.listed++; return Response.json(OWNER_TABS.map(id => ({ id, type: "page", url, webSocketDebuggerUrl: `ws://localhost/devtools/page/${id}` }))); }
      if (u.pathname === "/json/new" && req.method === "PUT" && u.search === "?about:blank") {
        held();
        const id = `own-${log.created.length + 1}`;
        log.created.push(id);
        tabs.set(id, { href: "about:blank" });
        return Response.json({ id, type: "page", url: "about:blank", webSocketDebuggerUrl: `ws://localhost/devtools/page/${id}` });
      }
      const close = u.pathname.match(/^\/json\/close\/(.+)$/);
      if (close && tabs.delete(close[1]!)) { held(); log.closed.push(close[1]!); return new Response("Target is closing"); }
      const page = u.pathname.match(/^\/devtools\/page\/(.+)$/);
      if (page?.[1] && srv.upgrade(req, { data: page[1] })) { log.attached.push(page[1]); return; }
      return new Response(null, { status: 404 });
    },
    websocket: { data: "" as string, message(ws, msg) {
      const p = JSON.parse(String(msg));
      const tab = tabs.get(ws.data)!;
      log.cmds.push(p.method);
      const reply = (result: object) => ws.send(JSON.stringify({ id: p.id, result }));
      if (p.method === "Page.navigate") {
        tab.href = sc.href ?? p.params.url;
        if (sc.status) ws.send(JSON.stringify({ method: "Network.responseReceived", params: { type: "Document", response: { status: sc.status } } }));
        if (sc.dialog) ws.send(JSON.stringify({ method: "Page.javascriptDialogOpening", params: { type: "alert" } }));
        else reply({ frameId: "f" });
        return;
      }
      if (p.method !== "Runtime.evaluate") { reply({}); return; }
      evals++;
      const win = {}; Object.assign(win, { top: win });
      const href = sc.hop && hops < sc.hop ? (hops++, "https://sso.example.invalid/ticket") : tab.href;
      const value = runInNewContext(p.params.expression, { window: win, location: { href },
        document: { readyState: "complete", querySelector: (q: string) => sc.password && q === "input[type=password]" ? {} : null },
        nexacro: { getApplication: () => app } });
      reply({ result: { value } });
    } },
  });
  return { sock, log, stop: () => server.stop(true) };
}

const site = { url, dataset: ["mainframe", "form", "ds_list"], total: ["total"], ownerColumn: "owner", ownerValue: SECRET[0]!,
  idColumn: "id", stateColumn: "phase", dateColumn: "day", mapping: { [SECRET[3]!]: "completed" as const }, queries: {} };
const q = { kind: "document" as "document" | "count", key: SECRET[1]!, status: "completed" as const, from: "2026-01-01", to: "2026-12-31", owner_text: "private owner request" };
const now = { sleep: async () => {}, deadlineMs: 60_000 };

function lockFile() {
  const lock = join(makeDir(), "lock");
  writeFileSync(lock, "", { mode: 0o600 });
  return lock;
}

test.skipIf(process.platform !== "linux")("each read opens, loads and closes its own tab under the edge lock; owner tabs untouched", async () => {
  const lock = lockFile();
  const edge = fakeEdge(lock, { loadingPolls: 2 });
  try {
    const read = (query: typeof q) => guardedRead(lock, () => true, async () => "UP", () => listRead(site, query, edge.sock, now));
    expect(await read(q)).toEqual({ status: "completed", date: "2026-12-01" });
    expect(await read({ ...q, kind: "count", from: "2026-12-01", to: "2026-12-01" })).toMatchObject({ count: 1 });
    expect(edge.log.created).toEqual(["own-1", "own-2"]);
    expect(edge.log.closed).toEqual(["own-1", "own-2"]);
    expect(edge.log.attached).toEqual(["own-1", "own-2"]);
    expect(edge.log.lockHeld).toEqual([true, true, true, true]);
    expect(edge.log.listed).toBe(0);
    expect(edge.log.cmds.filter(c => c === "Page.navigate")).toHaveLength(2);
    for (const id of OWNER_TABS) expect([...edge.log.attached, ...edge.log.closed]).not.toContain(id);
  } finally { await edge.stop(); }
});

test.skipIf(process.platform === "win32")("a sign-in page or auth prompt closes our tab and fails with the fixed code", async () => {
  for (const sc of [{ href: "https://sso.example.invalid/login" }, { password: true }, { dialog: true }, { status: 401 }]) {
    const edge = fakeEdge(lockFile(), sc);
    try {
      await expect(listRead(site, q, edge.sock, now)).rejects.toThrow("owner_auth_required");
      await expect(probeRead(url, edge.sock, now)).rejects.toThrow("owner_auth_required");
      expect(edge.log.closed).toEqual(edge.log.created);
      expect(edge.log.created).toHaveLength(2);
      expect(edge.log.cmds).not.toContain("Input.insertText");
      expect(edge.log.cmds).not.toContain("Input.dispatchKeyEvent");
    } finally { await edge.stop(); }
  }
});

test.skipIf(process.platform === "win32")("a transient sign-in hop that returns to the list is not a sign-in page", async () => {
  const edge = fakeEdge(lockFile(), { hop: 3 });
  try {
    expect(await listRead(site, q, edge.sock, now)).toEqual({ status: "completed", date: "2026-12-01" });
    expect(edge.log.closed).toEqual(["own-1"]);
  } finally { await edge.stop(); }
});

test.skipIf(process.platform === "win32")("an incomplete list never answers and the tab is still closed", async () => {
  const edge = fakeEdge(lockFile(), { total: 3 });
  try {
    await expect(listRead(site, q, edge.sock, { sleep: async () => {}, deadlineMs: -1 })).rejects.toThrow("unavailable");
    expect(edge.log.closed).toEqual(["own-1"]);
  } finally { await edge.stop(); }
});

test.skipIf(process.platform === "win32")("structure probe prints paths, column ids and types, never a value or data-derived key", async () => {
  const edge = fakeEdge(lockFile());
  try {
    const p = await probeRead(url, edge.sock, now);
    const text = JSON.stringify(p);
    for (const s of [...SECRET, "other", "unknown", "20260101"]) expect(text).not.toContain(s);
    expect(p.datasets).toEqual([{ path: ["mainframe", "form", "ds_list"], rows: 2, columns: ["owner", "id", "phase", "day"].map((id, i) => ({
      id, type: "STRING", size: 32, first: { t: "string", len: ["other", SECRET[1]!, "unknown", "20260101"][i]!.length } })) }]);
    expect(p.grids).toEqual([{ path: ["mainframe", "form", "grid"], binds: "ds_list" }]);
    expect(p.totals).toEqual([{ path: ["total"], rows_of: [0] }]);
    expect(edge.log.closed).toEqual(["own-1"]);
  } finally { await edge.stop(); }
});

test("probe output is rebuilt outside the page: values, data-shaped names and extra fields are dropped", () => {
  const hostile = {
    datasets: [
      { path: ["form", "ds"], rows: 1, value: SECRET[0], columns: [
        { id: "NAME", type: "STRING", size: 10, first: { t: "string", len: 14, v: SECRET[0] } },
        { id: SECRET[0], type: SECRET[3], size: 1 }, { id: SECRET[1] }, { id: "STAT", type: "STRING", first: { t: SECRET[0], len: 3 } }] },
      { path: ["form", SECRET[1]], rows: 1, columns: [] },
    ],
    grids: [{ path: ["form", "grid"], binds: SECRET[0] }, { path: [SECRET[1]], binds: "ds" }],
    totals: [{ path: ["form", "cache", SECRET[1], "n"], rows_of: [0] }, { path: ["form", "cnt"], rows_of: [0], n: 1 }],
  };
  const p = cleanProbe(hostile);
  for (const s of SECRET) expect(JSON.stringify(p)).not.toContain(s);
  expect(p).toEqual({
    datasets: [{ path: ["form", "ds"], rows: 1, columns: [
      { id: "NAME", type: "STRING", size: 10, first: { t: "string", len: 14 } }, { id: null }, { id: null },
      { id: "STAT", type: "STRING", size: null, first: null }] }],
    grids: [],
    totals: [{ path: ["form", "cnt"], rows_of: [0] }],
  });
});

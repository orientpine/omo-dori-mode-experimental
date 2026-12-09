import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createContext, runInContext } from "node:vm";
import { cleanMenuTree, cleanProbe, guardedRead, listRead, menuTreeRead, probeRead, project } from "../../setups/moodori-vpn-keep/mis-status.ts";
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
type Scenario = { href?: string; password?: boolean; dialog?: boolean; status?: number; total?: number; loadingPolls?: number; hop?: number; spa?: boolean;
  late?: "rows" | "empty" | "never"; slow?: number; emptyList?: boolean; mute?: boolean; refill?: boolean; searchFill?: boolean };

// Fake Edge DevTools on a Unix socket: owner tabs exist, our tab starts blank,
// navigation and page evaluation run against a fictional Nexacro list.
function fakeEdge(lock: string, sc: Scenario = {}) {
  const sock = join(makeDir(), "edge.sock");
  const rows = sc.emptyList ? [] : [
    { owner: "other", id: SECRET[1], phase: "unknown", day: "20260101" },
    { owner: SECRET[0], id: SECRET[1], phase: SECRET[3], day: SECRET[2] },
  ];
  const log = { created: [] as string[], closed: [] as string[], attached: [] as string[], listed: 0, lockHeld: [] as boolean[], cmds: [] as string[], invoked: [] as string[] };
  const held = () => { const r = tryEdgeLock(lock); r?.(); log.lockHeld.push(!r); };
  // One persistent JS context per tab, like a real page: page-side globals survive between evaluations.
  const tabs = new Map<string, { href: string; ctx: Record<string, unknown> }>();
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
  // Single-page app: the list form only exists after the app's own navigation opens it.
  const table = (rs: Record<string, string>[]) => ({ getRowCount: () => rs.length, getColCount: () => Object.keys(rs[0]!).length,
    getColID: (i: number) => Object.keys(rs[0]!)[i], getColumn: (r: number, c: string) => rs[r]?.[c] });
  // Nexacro-style load events: the fake's search can refill the same object and fire them.
  const onloads: (() => void)[] = [];
  Object.assign(data, { addEventHandler: (e: string, f: () => void) => { if (e === "onload") onloads.push(f); } });
  const empty = { ...data, getRowCount: () => 0 };
  // late: the opened form first shows an empty list with total 0 (rows) or no total
  // yet (empty); its own server load lands three evaluations later.
  const listForm = () => {
    const opened = evals;
    const landed = () => sc.late !== "never" && evals - opened > 3;
    // searchFill: the list is empty with total 0 until the form's own search runs.
    let current: typeof data = sc.searchFill ? empty : data, searched = false;
    return {
      get ds_list() { return !sc.late || (landed() && sc.late === "rows") ? current : empty; },
      get cnt() {
        if (sc.searchFill) return searched ? rows.length : 0;
        return !sc.late ? rows.length : landed() ? (sc.late === "rows" ? rows.length : 0) : sc.late === "rows" ? 0 : undefined;
      },
      fn_search() {
        log.invoked.push("fn_search");
        searched = true;
        if (sc.refill) for (const f of onloads) f(); else current = { ...data };
      },
      fn_save() { log.invoked.push("fn_save"); },
    };
  };
  const frame: Record<string, unknown> = { form: {}, set_formurl(u: string) { log.invoked.push(`set_formurl ${u}`); frame["form"] = listForm(); } };
  const spa = { mainframe: {
    frame,
    gfn_openMenu(id: string) { log.invoked.push(`open ${id}`); frame["form"] = listForm(); },
    fn_menuDelete() { log.invoked.push("delete"); },
    fn_menuDel() { log.invoked.push("del"); },
    fn_openAprv() { log.invoked.push("aprv"); },
    ds_menu: table([{ MENU_ID: "M100", MENU_NM: "외부활동 신청 목록", MENU_URL: "work::ext_list.xfdl" },
      { MENU_ID: "M200", MENU_NM: "결재함", MENU_URL: "work::appr.xfdl" }, { MENU_ID: "M900", MENU_NM: "폴더", MENU_URL: "" },
      { MENU_ID: "M300", MENU_NM: "공지", MENU_URL: "board::notice.xfdl" }]),
    ds_user: table([{ USER_NM: SECRET[0], USER_URL: "work::x.xfdl", MENU_ID: SECRET[1] }]),
  } };
  const server = Bun.serve({
    unix: sock,
    fetch(req, srv) {
      const u = new URL(req.url);
      if (u.pathname === "/json/list") { log.listed++; return Response.json(OWNER_TABS.map(id => ({ id, type: "page", url, webSocketDebuggerUrl: `ws://localhost/devtools/page/${id}` }))); }
      if (u.pathname === "/json/new" && req.method === "PUT" && u.search === "?about:blank") {
        held();
        const id = `own-${log.created.length + 1}`;
        log.created.push(id);
        tabs.set(id, { href: "about:blank", ctx: createContext({}) });
        return Response.json({ id, type: "page", url: "about:blank", webSocketDebuggerUrl: `ws://localhost/devtools/page/${id}` });
      }
      const close = u.pathname.match(/^\/json\/close\/(.+)$/);
      if (close && tabs.delete(close[1]!)) { held(); log.closed.push(close[1]!); return new Response("Target is closing"); }
      const page = u.pathname.match(/^\/devtools\/page\/(.+)$/);
      if (page?.[1] && srv.upgrade(req, { data: page[1] })) { log.attached.push(page[1]); return; }
      return new Response(null, { status: 404 });
    },
    websocket: { data: "" as string, async message(ws, msg) {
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
      if (sc.slow) await Bun.sleep(sc.slow);
      if (sc.mute) return;
      evals++;
      const win = {}; Object.assign(win, { top: win });
      const href = sc.hop && hops < sc.hop ? (hops++, "https://sso.example.invalid/ticket") : tab.href;
      const value = runInContext(p.params.expression, Object.assign(tab.ctx, { window: win, location: { href },
        document: { readyState: "complete", querySelector: (q: string) => sc.password && q === "input[type=password]" ? {} : null },
        nexacro: { getApplication: () => sc.spa ? spa : app } }));
      reply({ result: { value } });
    } },
  });
  return { sock, log, stop: () => server.stop(true) };
}

const site = { url, dataset: ["mainframe", "form", "ds_list"], total: ["total"], ownerColumn: "owner", ownerValue: SECRET[0]!,
  idColumn: "id", stateColumn: "phase", dateColumn: "day", mapping: { [SECRET[3]!]: "completed" as const }, queries: {} };
const q = { kind: "document" as "document" | "count", key: SECRET[1]!, status: "completed" as const, from: "2026-01-01", to: "2026-12-31", owner_text: "private owner request" };
const now = { sleep: async () => {}, end: Date.now() + 600_000 };
// Time is the behaviour under test here: a short absolute end, polled every 5 ms.
const budget = (ms: number) => ({ sleep: () => Bun.sleep(5), end: Date.now() + ms });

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
    await expect(listRead(site, q, edge.sock, budget(2100))).rejects.toThrow("unavailable");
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
    expect(p.calls).toEqual([]);
    expect(edge.log.closed).toEqual(["own-1"]);
  } finally { await edge.stop(); }
});

const listMenu = { call: ["mainframe", "frame", "set_formurl"], arg: "work::ext_list.xfdl" };
const spaSite = { ...site, dataset: ["mainframe", "frame", "form", "ds_list"], total: ["mainframe", "frame", "form", "cnt"], menu: listMenu };

test.skipIf(process.platform === "win32")("a single-page app opens the list form through its own navigation, then reads it", async () => {
  const edge = fakeEdge(lockFile(), { spa: true });
  try {
    expect(await listRead(spaSite, q, edge.sock, now)).toEqual({ status: "completed", date: "2026-12-01" });
    expect(await listRead({ ...spaSite, menu: { call: ["mainframe", "gfn_openMenu"], arg: "M100", search: ["mainframe", "frame", "form", "fn_search"] } }, q, edge.sock, now))
      .toEqual({ status: "completed", date: "2026-12-01" });
    expect(edge.log.invoked).toEqual(["set_formurl work::ext_list.xfdl", "open M100", "fn_search"]);
    expect(edge.log.closed).toEqual(edge.log.created);
  } finally { await edge.stop(); }
});

test.skipIf(process.platform === "win32")("a write-named navigation or search function is refused before any tab opens", async () => {
  const edge = fakeEdge(lockFile(), { spa: true });
  try {
    for (const menu of [{ call: ["mainframe", "fn_menuDelete"], arg: "M100" },
      { ...listMenu, search: ["mainframe", "frame", "form", "fn_save"] }, { call: ["mainframe", "__proto__"], arg: "x" }]) {
      await expect(listRead({ ...spaSite, menu }, q, edge.sock, now)).rejects.toThrow("unavailable");
      await expect(probeRead(url, edge.sock, now, menu)).rejects.toThrow("unavailable");
    }
    expect(edge.log.created).toEqual([]);
    expect(edge.log.invoked).toEqual([]);
  } finally { await edge.stop(); }
});

test.skipIf(process.platform === "win32")("menu-tree probe prints menu rows and navigation paths only; the opened form's probe lists its search", async () => {
  const edge = fakeEdge(lockFile(), { spa: true });
  try {
    const t = await menuTreeRead(url, edge.sock, now);
    expect(t).toEqual({ menus: [{ path: ["mainframe", "ds_menu"], rows: [
      { id: "M100", label: "외부활동 신청 목록", form: "work::ext_list.xfdl" }, { id: "M200", label: "결재함", form: "work::appr.xfdl" },
      { id: "M300", label: "공지", form: "board::notice.xfdl" }] }],
      calls: [["mainframe", "frame", "set_formurl"], ["mainframe", "gfn_openMenu"]] });
    expect(JSON.stringify(t)).not.toContain(SECRET[0]);
    const p = await probeRead(url, edge.sock, now, listMenu);
    expect(p.datasets.map(d => d.path)).toContainEqual(["mainframe", "frame", "form", "ds_list"]);
    expect(JSON.stringify(p)).not.toContain(SECRET[0]);
    expect(p.calls).toEqual([["mainframe", "frame", "form", "fn_search"]]);
    expect(edge.log.invoked).toEqual(["set_formurl work::ext_list.xfdl"]);
    expect(edge.log.closed).toEqual(["own-1", "own-2"]);
  } finally { await edge.stop(); }
});

test.skipIf(process.platform === "win32")("an opened list that first shows 0 rows with total 0 is not read until its own load lands", async () => {
  const count = { ...q, kind: "count" as const, from: "2026-12-01", to: "2026-12-01" };
  const late = fakeEdge(lockFile(), { spa: true, late: "rows" });
  try { expect(await listRead(spaSite, count, late.sock, now)).toMatchObject({ count: 1 }); }
  finally { await late.stop(); }
  const empty = fakeEdge(lockFile(), { spa: true, late: "empty" });
  try { expect(await listRead(spaSite, count, empty.sock, now)).toMatchObject({ count: 0 }); }
  finally { await empty.stop(); }
});

test.skipIf(process.platform === "win32")("a menu argument the app's own menu does not offer is never called", async () => {
  const edge = fakeEdge(lockFile(), { spa: true });
  try {
    await expect(listRead({ ...spaSite, menu: { ...listMenu, arg: "work::payroll_edit.xfdl" } }, q, edge.sock, budget(2100)))
      .rejects.toThrow("unavailable");
    expect(edge.log.invoked).toEqual([]);
    expect(edge.log.closed).toEqual(edge.log.created);
  } finally { await edge.stop(); }
});

async function slowRead(sc: Scenario, s: typeof site) {
  const edge = fakeEdge(lockFile(), sc);
  try {
    const at = Date.now();
    await expect(listRead(s, q, edge.sock, budget(2100))).rejects.toThrow("unavailable");
    // The end time plus at most one evaluate (3 s) and the tab close (2 s) is the hard bound.
    expect(Date.now() - at).toBeLessThan(2100 + 3000 + 2000);
    expect(edge.log.created).toEqual(["own-1"]);
    expect(edge.log.closed).toEqual(["own-1"]);
  } finally { await edge.stop(); }
}
test.skipIf(process.platform === "win32")("a slow menu-opened list ends as the fixed unavailable within one end time, its tab closed",
  () => slowRead({ spa: true, late: "never", slow: 20 }, spaSite));
test.skipIf(process.platform === "win32")("a slow plain list ends as the fixed unavailable within one end time, its tab closed",
  () => slowRead({ loadingPolls: 1e9, slow: 20 }, site));

test.skipIf(process.platform === "win32")("a read with too little time left opens no tab", async () => {
  const edge = fakeEdge(lockFile(), { spa: true });
  try {
    await expect(listRead(spaSite, q, edge.sock, budget(1000))).rejects.toThrow("unavailable");
    await expect(menuTreeRead(url, edge.sock, budget(1000))).rejects.toThrow("unavailable");
    expect(edge.log.created).toEqual([]);
  } finally { await edge.stop(); }
});

test.skipIf(process.platform === "win32")("without a menu, an empty list counts only after its load was seen", async () => {
  const count = { ...q, kind: "count" as const };
  const instant = fakeEdge(lockFile(), { emptyList: true });
  try { await expect(listRead(site, count, instant.sock, budget(2100))).rejects.toThrow("unavailable"); }
  finally { await instant.stop(); }
  const seen = fakeEdge(lockFile(), { emptyList: true, loadingPolls: 2 });
  try { expect(await listRead(site, count, seen.sock, now)).toMatchObject({ count: 0 }); }
  finally { await seen.stop(); }
});

test.skipIf(process.platform === "win32")("policy calls are held to the probes' open and search name lists", async () => {
  const edge = fakeEdge(lockFile(), { spa: true });
  try {
    for (const menu of [{ call: ["mainframe", "fn_apply"], arg: "M100" },
      { ...listMenu, search: ["mainframe", "frame", "form", "transaction"] }]) {
      await expect(listRead({ ...spaSite, menu }, q, edge.sock, now)).rejects.toThrow("unavailable");
    }
    expect(edge.log.created).toEqual([]);
  } finally { await edge.stop(); }
});

test.skipIf(process.platform !== "linux")("a page that never answers ends by the end time plus the tab close, tab closed and tunnel stopped", async () => {
  const lock = lockFile();
  const edge = fakeEdge(lock, { spa: true, mute: true });
  let stopped = false;
  try {
    const o = budget(2100), at = Date.now();
    await expect(guardedRead(lock, () => true, async () => "UP", async () => {
      try { return await listRead(spaSite, q, edge.sock, o); } finally { stopped = true; }
    })).rejects.toThrow("unavailable");
    expect(Date.now()).toBeLessThan(o.end + 5000);
    expect(Date.now() - at).toBeGreaterThanOrEqual(2000);
    expect([edge.log.created, edge.log.closed, stopped]).toEqual([["own-1"], ["own-1"], true]);
  } finally { await edge.stop(); }
});

test.skipIf(process.platform === "win32")("a search that refills the same list object with identical rows still counts as a load", async () => {
  const edge = fakeEdge(lockFile(), { spa: true, refill: true });
  try {
    const menu = { call: ["mainframe", "gfn_openMenu"], arg: "M100", search: ["mainframe", "frame", "form", "fn_search"] };
    expect(await listRead({ ...spaSite, menu }, q, edge.sock, budget(2100))).toEqual({ status: "completed", date: "2026-12-01" });
    expect(edge.log.invoked).toEqual(["open M100", "fn_search"]);
  } finally { await edge.stop(); }
});

async function mismatched(menu: { call: string[]; arg: string }) {
  const edge = fakeEdge(lockFile(), { spa: true });
  try {
    await expect(listRead({ ...spaSite, menu }, q, edge.sock, budget(2100))).rejects.toThrow("unavailable");
    expect(edge.log.invoked).toEqual([]);
    expect(edge.log.closed).toEqual(edge.log.created);
  } finally { await edge.stop(); }
}
test.skipIf(process.platform === "win32")("set_formurl takes only a listed form path, not a menu id",
  () => mismatched({ call: ["mainframe", "frame", "set_formurl"], arg: "M100" }));
test.skipIf(process.platform === "win32")("an app open function takes only a listed menu id, not a form path",
  () => mismatched({ call: ["mainframe", "gfn_openMenu"], arg: "work::ext_list.xfdl" }));

test.skipIf(process.platform === "win32")("abbreviated write names (del, aprv) are refused as calls and never offered", async () => {
  const edge = fakeEdge(lockFile(), { spa: true });
  try {
    for (const call of [["mainframe", "fn_menuDel"], ["mainframe", "fn_openAprv"]])
      await expect(listRead({ ...spaSite, menu: { call, arg: "M100" } }, q, edge.sock, now)).rejects.toThrow("unavailable");
    expect(edge.log.created).toEqual([]);
    expect((await menuTreeRead(url, edge.sock, now)).calls).toEqual([["mainframe", "frame", "set_formurl"], ["mainframe", "gfn_openMenu"]]);
    expect(edge.log.invoked).toEqual([]);
  } finally { await edge.stop(); }
});

test.skipIf(process.platform === "win32")("a page without a menu table gets an empty menu tree at the scan end, not a failure", async () => {
  const edge = fakeEdge(lockFile());
  try {
    expect(await menuTreeRead(url, edge.sock, budget(3300))).toEqual({ menus: [], calls: [] });
    expect(edge.log.closed).toEqual(["own-1"]);
  } finally { await edge.stop(); }
});

test.skipIf(process.platform === "win32")("a list that fills only after its search: the probe runs that search, without it the empty structure comes back", async () => {
  const edge = fakeEdge(lockFile(), { spa: true, searchFill: true });
  try {
    const list = ["mainframe", "frame", "form", "ds_list"];
    const before = await probeRead(url, edge.sock, budget(3300), listMenu);
    expect(before.datasets.find(d => d.path.join() === list.join())?.rows).toBe(0);
    expect(before.calls).toEqual([["mainframe", "frame", "form", "fn_search"]]);
    const after = await probeRead(url, edge.sock, now, { ...listMenu, search: ["mainframe", "frame", "form", "fn_search"] });
    const i = after.datasets.findIndex(d => d.path.join() === list.join());
    expect(after.datasets[i]?.rows).toBe(2);
    expect(after.totals).toContainEqual({ path: ["mainframe", "frame", "form", "cnt"], rows_of: [i] });
    expect(edge.log.invoked).toEqual(["set_formurl work::ext_list.xfdl", "set_formurl work::ext_list.xfdl", "fn_search"]);
    expect(edge.log.closed).toEqual(["own-1", "own-2"]);
  } finally { await edge.stop(); }
});

test.skipIf(process.platform === "win32")("a list that fills only after its search is read through that search", async () => {
  const edge = fakeEdge(lockFile(), { spa: true, searchFill: true });
  try {
    const menu = { ...listMenu, search: ["mainframe", "frame", "form", "fn_search"] };
    expect(await listRead({ ...spaSite, menu }, q, edge.sock, now)).toEqual({ status: "completed", date: "2026-12-01" });
    expect(edge.log.invoked).toEqual(["set_formurl work::ext_list.xfdl", "fn_search"]);
  } finally { await edge.stop(); }
});

test("menu-tree output is rebuilt outside the page: control characters, long or non-form values, bad paths and write calls dropped", () => {
  const ok = { id: "M1", label: "list", form: "work::a.xfdl" };
  expect(cleanMenuTree({
    menus: [
      { path: ["mainframe", "ds_menu"], rows: [ok, { ...ok, label: "a\u0007b" }, { ...ok, id: "x".repeat(101) }, { ...ok, form: "javascript:alert(1)" },
        { ...ok, form: "work::a.xfdl\n" }, { ...ok, label: "" }, { id: 7, label: "n", form: "work::b.xfdl" },
        { ...ok, label: "a\u009b2Jb" }, { ...ok, label: "list\u202egnp.exe" }, { ...ok, label: "x\u2066y" }], extra: SECRET[0] },
      { path: ["mainframe", SECRET[1]], rows: [ok] }, { path: ["__proto__"], rows: [ok] },
    ],
    calls: [["mainframe", "gfn_openMenu"], ["mainframe", "fn_menuSave"], ["mainframe", SECRET[1]], ["constructor"], "mainframe.x"],
  })).toEqual({ menus: [{ path: ["mainframe", "ds_menu"], rows: [ok] }], calls: [["mainframe", "gfn_openMenu"]] });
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
    calls: [["form", "fn_search"], ["form", "fn_save"], ["form", SECRET[1]]],
  };
  const p = cleanProbe(hostile);
  for (const s of SECRET) expect(JSON.stringify(p)).not.toContain(s);
  expect(p).toEqual({
    datasets: [{ path: ["form", "ds"], rows: 1, columns: [
      { id: "NAME", type: "STRING", size: 10, first: { t: "string", len: 14 } }, { id: null }, { id: null },
      { id: "STAT", type: "STRING", size: null, first: null }] }],
    grids: [],
    totals: [{ path: ["form", "cnt"], rows_of: [0] }],
    calls: [["form", "fn_search"]],
  });
});

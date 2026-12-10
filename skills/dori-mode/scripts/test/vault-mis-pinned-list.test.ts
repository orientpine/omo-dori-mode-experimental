import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createContext, runInContext } from "node:vm";
import { listRead, probeRead } from "../../setups/moodori-vpn-keep/mis-status.ts";

// MIS's indexQ.jsp?target=mis.hrm::hrm_7071_008M.xfdl as read live on 2026-12-10 (names, counts and codes only), at a
// tenth of its speed: the form's code table loads first (3.5 s live), its list fills later from the form's own search
// (6.1 s live, 12 rows), and the session table gds_userInfo holds the signed-in employee number the list rows carry.
const URL_Q = "https://mis.example.invalid/nxui/kimmis/indexQ.jsp?target=mis.hrm::hrm_7071_008M.xfdl";
const COLUMNS = ("RQST_NO PRV_RQST_NO SRIC_RQST_NO RQST_DT RQST_EMP_NO EMP_NM WORK_FG WORK_FG_NM RQST_DEPT_CD UNTY_GRD_NM EXT_LCTE_YN "
  + "CTS_FG_NM ETC_CTS_TP_DTS ACTV_DTS_NM ETC_ACTV_DTS DMND_ORG_NM DMND_INSTT_REPRSER DMND_INSTT_DEPT_NM DMND_INSTT_CTTPC_INFO DMND_RSN "
  + "WORK_PLC TERM_FRM_DT FRM_HM TERM_TO_DT TO_HM TOT_TIME TOT_HCNT RTVL_CLS_CD HCNT_AVG AVG_TIME ETC_CTS_CND PICE_YN PICE_YN_NM "
  + "PICE_TOT_AMT PER_AVG_PICE PICE_TRF_EXP PICE_MNSCRTFE PICE_MTRL_EXP APV_STAT_FG GW_DOC_NO SRV_APV_STAT_FG SRV_GW_DOC_NO PRV_RQST_YN "
  + "CTS_RQST_NO PRV_RQST_NO2 UPP_RQST_NO WRK_FG_NM SRV_FG PLAN_RSLT_CLS CHD_CNT LEV IMG SRV_IMG CHG_YN GW_DOC_ID SRV_GW_DOC_ID").split(" ");
const EMP = "E20991234", NAME = "Fiction Owner";
const LIST = ["_p_all", "mainframe", "_p_all", "ChildFrame", "_p_form", "_p_all", "ds_datagrid1"];
const CODES: Record<string, string> = {
  "000-010-010": "draft", "000-010-030": "in_progress", "000-010-060": "in_progress", "000-010-070": "in_progress",
  "000-010-040": "completed", "000-010-050": "returned", "000-010-051": "returned", "000-010-080": "returned", "000-010-090": "returned",
  "000-010-100": "withdrawn", "000-010-110": "withdrawn",
};

type Row = Record<string, string>;
const dataset = (cols: string[], start: Row[] = []) => {
  let rows = start;
  const handlers: (() => void)[] = [];
  return {
    getRowCount: () => rows.length, getColCount: () => cols.length, getColID: (i: number) => cols[i], getColumn: (r: number, c: string) => rows[r]?.[c],
    addEventHandler: (e: string, f: () => void) => { if (e === "onload") handlers.push(f); },
    fill: (next: Row[]) => { rows = next; for (const f of handlers) f(); },
  };
};
const listRows = (n: number) => Array.from({ length: n }, (_, i) => Object.fromEntries(COLUMNS.map(c => [c,
  c === "RQST_NO" ? `R2026${String(i).padStart(4, "0")}` : c === "RQST_DT" ? "20261201" : c === "RQST_EMP_NO" ? EMP : c === "EMP_NM" ? NAME
    : c === "APV_STAT_FG" ? "000-010-040" : ""])));

// The keeper's Edge with one MIS app per navigation: code table at 350 ms, list at 610 ms (`rows` of them).
function fakeEdge(rows: number) {
  const dir = mkdtempSync(join(tmpdir(), "mis-pinned-"));
  const sock = join(dir, "edge.sock");
  const tabs = new Map<string, { ctx: Record<string, unknown>; tick: () => void }>();
  const closed: string[] = [];
  const page = (id: string, url: string) => {
    const t0 = Date.now();
    const form: Record<string, unknown> = {};
    const app = { _p_all: { gds_userInfo: dataset(["SESS_EMP_NO", "SESS_EMP_NM"], [{ SESS_EMP_NO: EMP, SESS_EMP_NM: NAME }]),
      mainframe: { _p_all: { ChildFrame: { _p_form: { _p_all: form } } } } } };
    const list = dataset(COLUMNS);
    let step = 0;
    const tick = () => {
      if (step === 0 && Date.now() - t0 >= 350) { Object.assign(form, { ds_code: dataset(["CD", "CD_NM"], [{ CD: "x", CD_NM: "y" }]), ds_datagrid1: list }); step = 1; }
      if (step === 1 && Date.now() - t0 >= 610) { list.fill(listRows(rows)); step = 2; }
    };
    const ctx = createContext({ location: { href: url }, document: { readyState: "complete", querySelector: () => null }, nexacro: { getApplication: () => app } });
    runInContext("globalThis.window = globalThis; globalThis.top = globalThis;", ctx);
    tabs.set(id, { ctx, tick });
  };
  const server = Bun.serve<{ id: string }>({
    unix: sock,
    fetch(req, srv) {
      const u = new URL(req.url);
      if (u.pathname === "/json/new") { const id = `own${tabs.size + closed.length + 1}`; page(id, "about:blank"); return Response.json({ id, type: "page", webSocketDebuggerUrl: `ws://localhost/devtools/page/${id}` }); }
      if (u.pathname.startsWith("/json/close/")) { closed.push(u.pathname.slice(12)); tabs.delete(u.pathname.slice(12)); return new Response("ok"); }
      const id = /^\/devtools\/page\/(\w+)$/.exec(u.pathname)?.[1];
      return id && srv.upgrade(req, { data: { id } }) ? undefined : new Response("no", { status: 404 });
    },
    websocket: { message(ws, data) {
      const m = JSON.parse(String(data)) as { id: number; method: string; params?: { url?: string; expression?: string } };
      if (m.method === "Page.navigate") page(ws.data.id, m.params!.url!);
      const tab = tabs.get(ws.data.id)!;
      tab.tick();
      const value = m.method === "Runtime.evaluate" ? runInContext(m.params!.expression!, tab.ctx) : undefined;
      ws.send(JSON.stringify({ id: m.id, result: m.method === "Runtime.evaluate" ? { result: { value } } : {} }));
    } },
  });
  return { sock, closed, stop: () => { server.stop(true); rmSync(dir, { recursive: true, force: true }); } };
}
const budget = () => ({ sleep: (ms: number) => Bun.sleep(Math.min(ms, 20)), end: Date.now() + 4500 });
const SESSION = ["_p_all", "gds_userInfo", "SESS_EMP_NO"];

test("the probe waits for the pinned list, not for the first dataset with rows, and finds the session's value only by column", async () => {
  const e = fakeEdge(12);
  try {
    const p = await probeRead(URL_Q, e.sock, budget(), undefined, undefined, { list: "ds_datagrid1", session: SESSION });
    const i = p.datasets.findIndex(d => d.path.join(".") === LIST.join("."));
    expect([i >= 0, p.datasets[i]?.rows, p.datasets[i]?.columns.length, p.list, p.session]).toEqual([true, 12, 56, { index: i, loaded: true }, true]);
    expect(p.datasets[i]?.owner).toEqual(["RQST_EMP_NO"]);
    expect(JSON.stringify(p)).not.toContain(EMP);
    expect(e.closed).toEqual(["own1"]);
  } finally { e.stop(); }
});

test("an empty pinned list counts as loaded once its own load lands, and the probe still lists its columns", async () => {
  const e = fakeEdge(0);
  try {
    const p = await probeRead(URL_Q, e.sock, budget(), undefined, undefined, { list: LIST.join("."), session: SESSION });
    expect([p.list?.loaded, p.datasets[p.list!.index]?.rows, p.datasets[p.list!.index]?.columns.length]).toEqual([true, 0, 56]);
  } finally { e.stop(); }
});

test("a list with no server total and the owner value from the session is read, 12 rows or none", async () => {
  const site = { url: URL_Q, dataset: LIST, ownerColumn: "RQST_EMP_NO", ownerValue: { session: SESSION }, idColumn: "RQST_NO",
    stateColumn: "APV_STAT_FG", dateColumn: "RQST_DT", mapping: CODES, queries: {} };
  const count = { kind: "count" as const, key: "", status: "completed" as const, from: "2026-01-01", to: "2026-12-31", owner_text: "x" };
  for (const [rows, want] of [[12, 12], [0, 0]] as const) {
    const e = fakeEdge(rows);
    try {
      expect((await listRead(site as never, count, e.sock, budget()) as { count: number }).count).toBe(want);
      if (rows) expect(await listRead(site as never, { ...count, kind: "document", key: "R20260003" }, e.sock, budget()))
        .toMatchObject({ status: "completed" });
    } finally { e.stop(); }
  }
});

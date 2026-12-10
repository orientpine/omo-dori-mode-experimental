// A fake keeper Edge for portal.main: own tabs on a unix socket, a CDP websocket and a tiny DOM with frames,
// script links (a menu hand-off, a JS pager, a post opener), plain links and attachment downloads. Fictional data only.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createContext, runInContext } from "node:vm";
import type { Policy } from "../../setups/moodori-vpn-keep/portal-main.ts";
import { tryEdgeLock } from "../../setups/moodori-vpn-keep/vault-edge.ts";

export const SECRET = { token: "tok-SECRET-1234", body: "confidential body text", key: "sekrit-K", author: "Fiction Person" };
const MAIN = "https://portal.example.invalid/prt/main";
const GW = "https://gw.example.invalid";
export const policy: Policy = { main: MAIN, hosts: ["portal.example.invalid", "gw.example.invalid"],
  boards: { kimmon: { path: ["KIMM:ON"], attach: ["AttView.jsp"] } } };
export const FILE = new Uint8Array(300_000).map((_, i) => (i * 7) & 255);

type Log = { created: string[]; closed: string[]; listed: number; lockHeld: boolean[]; cmds: string[]; navs: string[];
  clicks: { tag: string; label: string }[]; popups: number; submits: number; fetches: number };
// savedOpen: the portal menu opens its window through its own reference to window.open (the capture misses it).
export type Site = { session: boolean; hugeFile?: boolean; htmlFile?: boolean; savedOpen?: boolean; pages?: number; many?: boolean };

type El = { tagName: string; textContent: string; attrs: Record<string, string>; parentElement: El | null; kids: El[];
  rows?: { cells: El[] }[]; base: string; onClick?: () => void };
const el = (tagName: string, textContent = "", attrs: Record<string, string> = {}, kids: El[] = []): El =>
  ({ tagName, textContent, attrs, parentElement: null, kids, base: "" });

export function fakeEdge(lock: string, site: Site) {
  const sock = join(mkdtempSync(join(tmpdir(), "pmain-")), "edge.sock");
  const log: Log = { created: [], closed: [], listed: 0, lockHeld: [], cmds: [], navs: [], clicks: [], popups: 0, submits: 0, fetches: 0 };
  const held = () => { const r = tryEdgeLock(lock); r?.(); log.lockHeld.push(!r); };
  type Win = Record<string, unknown> & { frames: Win[]; location: { href: string; assign(u: string): void } };
  const node = (e: El, win: Win): object => ({
    tagName: e.tagName.toUpperCase(), textContent: e.textContent + e.kids.map(k => k.textContent).join(""),
    get href() { return e.attrs["href"] === undefined ? "" : new URL(e.attrs["href"], e.base).href; },
    getAttribute: (n: string) => e.attrs[n] ?? null,
    get parentElement() { return e.parentElement ? node(e.parentElement, win) : null; },
    querySelector: (q: string) => { const k = e.kids.find(x => x.tagName === q); return k ? node(k, win) : null; },
    querySelectorAll: (q: string) => e.kids.filter(x => q.split(",").includes(x.tagName)).map(k => node(k, win)),
    get rows() { return e.rows?.map(r => ({ cells: r.cells.map(c => node(c, win)) })); },
    click: () => { log.clicks.push({ tag: e.tagName, label: e.textContent }); e.onClick?.(); },
    submit: () => { log.submits++; },
  });
  const doc = (win: Win, href: string, title: string, els: El[], text = "") => {
    const flat: El[] = [];
    const walk = (e: El, parent: El | null) => {
      e.parentElement = parent; e.base = href; flat.push(e);
      for (const k of [...e.kids, ...(e.rows ?? []).flatMap(r => r.cells)]) walk(k, e);
    };
    for (const e of els) walk(e, null);
    const pick = (q: string) => flat.filter(e => q === "input[type=password]" ? e.tagName === "input" && e.attrs["type"] === "password" : q.split(",").includes(e.tagName));
    win.location = { href, assign: (u: string) => { log.navs.push(u); go(win, u); } };
    win["document"] = { readyState: "complete", title, body: { innerText: text || flat.map(e => e.textContent).join(" ") },
      querySelectorAll: (q: string) => pick(q).map(e => node(e, win)), querySelector: (q: string) => pick(q).map(e => node(e, win))[0] ?? null };
  };
  const win = (): Win => {
    const w = { frames: [] as Win[], name: "", location: { href: "about:blank", assign: () => {} } } as unknown as Win;
    w["open"] = () => { log.popups++; return null; };
    w["fetch"] = async (u: string) => { log.fetches++; return download(u); };
    return w;
  };
  const download = (u: string) => !u.startsWith(`${GW}/jsp/AttView.jsp`) ? new Response("no", { status: 404 })
    : site.htmlFile ? new Response("<html>viewer</html>", { headers: { "content-type": "text/html" } })
    : new Response(site.hugeFile ? new Uint8Array(10) : FILE, { headers: site.hugeFile ? { "content-length": String(1 << 30) } : {} });
  const row = (n: number, id: string, title: string, attach: boolean, w: () => Win) => ({ cells: [el("td", String(n)),
    el("td", "", {}, [Object.assign(el("a", title, { href: "javascript:void(0)", onclick: `BBSMtrlList.openBMRead('${id}','bbs')` }),
      { onClick: () => (w()["open"] as (u: string) => void)(`${GW}/servlet/HIServlet?SLET=bbs.BBSMtrlRead.java&ID=${id}&K=${SECRET.key}`) })]),
    el("td", "", {}, attach ? [el("img", "", { alt: "file" })] : []), el("td", SECRET.author), el("td", "2026.12.0" + n)] });
  // The board list in the groupware's "main" frame; the pager reloads that frame (a new window object).
  const listPage = (top: Win, page: number): Win => {
    const f = win(); f["name"] = "main";
    const me = () => top.frames[0]!;
    const rows = site.many ? Array.from({ length: 30 }, (_, i) => row(i, `BM${page}${i + 10}`, `AX item ${page}-${i}`, false, me))
      : page === 1 ? [row(3, "BM1003", "Winter notice", false, me), row(2, "BM1002", "Lab schedule", true, me)]
      : page === 2 ? [row(1, "BM2002", "AX-MVP 발표자료 (1등, 2등)", true, me)] : [row(1, `BM${page}01`, "Notice", false, me)];
    // pages in blocks of ten: the current one is plain text, the next block a 다음 link
    const total = site.pages ?? 2, block = page - 1 - ((page - 1) % 10);
    const link = (label: string, n: number) => Object.assign(el("a", label, { href: `javascript:bbslistGotoPage(${n})` }),
      { onClick: () => { top.frames[0] = listPage(top, n); } });
    const pager = el("div", "", {}, [...Array.from({ length: Math.min(10, total - block) }, (_, i) => block + i + 1)
      .map(n => n === page ? el("strong", String(n)) : link(String(n), n)), ...(block + 10 < total ? [link("다음", block + 11)] : [])]);
    doc(f, `${GW}/jsp/bbs/list.jsp`, "KIMM:ON board", [
      Object.assign(el("table"), { rows: [{ cells: ["번호", "제목", "첨부", "작성자", "등록일"].map(h => el("th", h)) }, ...rows] }),
      pager, el("form")]);
    return f;
  };
  const go = (w: Win, url: string) => {
    const u = new URL(url);
    for (const k of Object.keys(w)) if (k.startsWith("__pm")) delete w[k];
    w.frames = [];
    w["open"] = () => { log.popups++; return null; };
    if (!site.session) return doc(w, "https://sso.example.invalid/login", "Sign in", [el("input", "", { type: "password" })]);
    if (url === MAIN) {
      const handOff = `${GW}/custom/sso/index.jsp?pni_token=${SECRET.token}&BRDID=7`;
      const menu = Object.assign(el("a", "KIMM:ON", { href: "javascript:void(0)", onclick: "goMenu('kimmon')" }),
        { onClick: () => site.savedOpen ? popup(w, `${GW}/jsp/user/frame.jsp`) : (w["open"] as (u: string) => void)(handOff) });
      return doc(w, MAIN, "Portal Main", [menu, el("form")]);
    }
    if (u.origin === GW && (u.pathname === "/custom/sso/index.jsp" || u.pathname === "/jsp/user/frame.jsp")) {
      doc(w, `${GW}/jsp/user/frame.jsp`, "KIMM Groupware", []);
      w.frames = [listPage(w, 1)];
      return;
    }
    if (u.origin === GW && u.pathname === "/servlet/HIServlet") {
      const id = u.searchParams.get("ID")!;
      const att = (seq: number, name: string, size: string) => el("li", ` (${size})`, {}, [el("a", name, { href: `/jsp/AttView.jsp?APP=bbs&ID=${id}&SEQ=${seq}&K=${SECRET.key}` })]);
      return doc(w, url, "AX-MVP post", [el("ul", "", {}, [att(1, "AX-MVP_1st.pptx", "1.5MB"), att(2, "../../etc/passwd", "12 bytes")]),
        el("a", "Reply", { href: "javascript:reply()" })], `발표 자료입니다.\n${SECRET.body}`);
    }
    return doc(w, url, "", []);
  };
  const tabs = new Map<string, Win>();
  const targets = new Map<string, { targetId: string; type: string; openerId: string; url: string }>();
  const popup = (opener: Win, url: string) => {
    log.popups++;
    const openerId = [...tabs].find(([, t]) => t === opener)![0];
    const targetId = `pop-${log.popups}`;
    targets.set(targetId, { targetId, type: "page", openerId, url });
  };
  const server = Bun.serve({
    unix: sock,
    fetch(req, srv) {
      const u = new URL(req.url);
      if (u.pathname === "/json/list") { log.listed++; return Response.json([]); }
      if (u.pathname === "/json/new" && req.method === "PUT" && u.search === "?about:blank") {
        held();
        const id = `own-${log.created.length + 1}`;
        log.created.push(id);
        const w = win(); tabs.set(id, createContext(Object.assign(w, { URL, btoa, Response })) as Win);
        return Response.json({ id, type: "page", url: "about:blank", webSocketDebuggerUrl: `ws://localhost/devtools/page/${id}` });
      }
      const close = u.pathname.match(/^\/json\/close\/(.+)$/);
      if (close && tabs.delete(close[1]!)) { held(); log.closed.push(close[1]!); return new Response("Target is closing"); }
      if (close && targets.delete(close[1]!)) { log.closed.push(close[1]!); return new Response("Target is closing"); }
      const page = u.pathname.match(/^\/devtools\/page\/(.+)$/);
      if (page?.[1] && tabs.has(page[1]) && srv.upgrade(req, { data: page[1] })) return;
      return new Response(null, { status: 404 });
    },
    websocket: { data: "" as string, async message(ws, msg) {
      const p = JSON.parse(String(msg));
      const w = tabs.get(ws.data)!;
      log.cmds.push(p.method);
      const reply = (result: object) => ws.send(JSON.stringify({ id: p.id, result }));
      if (p.method === "Page.navigate") { log.navs.push(p.params.url); go(w, p.params.url); reply({ frameId: "f" }); return; }
      if (p.method === "Target.getTargets") { reply({ targetInfos: [...targets.values()] }); return; }
      if (p.method !== "Runtime.evaluate") { reply({}); return; }
      const value = await runInContext(p.params.expression, w as object);
      reply({ result: { value } });
    } },
  });
  return { sock, log, stop: () => server.stop(true) };
}

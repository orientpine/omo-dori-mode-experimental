import { afterEach, expect, spyOn, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { guardedRead, type Load } from "../../setups/moodori-vpn-keep/mis-status.ts";
import { type Args, category, MAX_FILES, plan, portalMain, saveOut, withKeeperSso } from "../../setups/moodori-vpn-keep/portal-main.ts";
import { FILE, fakeEdge, policy, SECRET, type Site } from "./portal-main-fake.ts";

const dirs: string[] = [];
const makeDir = () => { const d = mkdtempSync(join(tmpdir(), "pmain-t-")); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const outDir = () => { const d = join(makeDir(), "out"); mkdirSync(d); chmodSync(d, 0o2750); return d; };
const fast = (): Load => ({ sleep: async () => {}, end: Date.now() + 60_000 });
const AX = "AX-MVP 발표자료 (1등, 2등)", F1 = "kimmon-BM2002-1-AX-MVP_1st.pptx";
const ONLY = ["Page.enable", "Network.enable", "Page.navigate", "Runtime.evaluate", "Target.getTargets"];
const L = (page = 1): Args => ({ op: "list", board: "kimmon", page });
const P = (id = "BM2002"): Args => ({ op: "post", board: "kimmon", page: 2, id });
const A = (n: number): Args => ({ op: "attach", board: "kimmon", page: 2, id: "BM2002", n });
const linux = test.skipIf(process.platform !== "linux");

async function withEdge(site: Site, use: (e: ReturnType<typeof fakeEdge>, lock: string) => Promise<void>) {
  const lock = join(makeDir(), "lock");
  writeFileSync(lock, "", { mode: 0o600 });
  const edge = fakeEdge(lock, site);
  try { await use(edge, lock); } finally { await edge.stop(); }
}
const read = (sock: string, args: Args, out = outDir()) => portalMain(policy, args, sock, fast(), out);
const onlyReads = (cmds: string[]) => expect([...new Set(cmds)].every(c => ONLY.includes(c))).toBe(true);

linux("the portal main title and the KIMM:ON list are read when the session is set", async () => {
  await withEdge({ session: true }, async (edge, lock) => {
    expect(await guardedRead(lock, () => true, async () => "UP", () => read(edge.sock, L()))).toMatchObject({ main: "Portal Main", title: "KIMM:ON board",
      page: 1, rows: [{ title: "Winter notice", author: SECRET.author, date: "2026.12.03", attach: false, id: "BM1003" },
        { title: "Lab schedule", author: SECRET.author, date: "2026.12.02", attach: true, id: "BM1002" }] });
    expect(await read(edge.sock, L(2))).toMatchObject({ page: 2, rows: [{ title: AX, attach: true, id: "BM2002" }] });
    expect(await read(edge.sock, { op: "find", board: "kimmon", text: "ax-mvp" })).toMatchObject({ rows: [{ title: AX, id: "BM2002", page: 2 }], pages: 2, complete: true });
    const post = await read(edge.sock, P());
    expect(post).toMatchObject({ title: "AX-MVP post", attachments: [{ name: "AX-MVP_1st.pptx", size: "1.5MB" }, { name: "../../etc/passwd", size: "12 bytes" }] });
    expect((post as { body: string }).body).toContain("발표 자료입니다.\n");
    expect(edge.log.closed).toEqual(edge.log.created);
    expect([edge.log.lockHeld[0], edge.log.listed, edge.log.popups]).toEqual([true, 0, 0]);
  });
});

linux("a page past the first block is reached by the next-block link and checked; a page past the last is not_found", async () => {
  await withEdge({ session: true, pages: 12 }, async (edge) => {
    expect(await read(edge.sock, L(11))).toMatchObject({ page: 11, rows: [{ id: "BM1101" }] });
    expect(await read(edge.sock, L(12))).toMatchObject({ page: 12, rows: [{ id: "BM1201" }] });
    await expect(read(edge.sock, L(200))).rejects.toThrow("not_found");
  });
});

linux("find reads every row and says when matches were cut: never complete past the 50-row cap", async () => {
  await withEdge({ session: true, many: true }, async (edge) => {
    const r = await read(edge.sock, { op: "find", board: "kimmon", text: "ax item" }) as { rows: unknown[] };
    expect(r).toMatchObject({ count: 60, pages: 2, complete: false });
    expect(r.rows).toHaveLength(50);
    expect(await read(edge.sock, L())).toMatchObject({ more: false });
  });
});

linux("a sign-in page asks the keeper's SSO login once and reads once more; a second sign-in is owner_auth_required", async () => {
  for (const signs of [true, false]) {
    const site: Site = { session: false };
    await withEdge(site, async (edge) => {
      let asks = 0;
      const o = fast();
      const r = withKeeperSso(() => portalMain(policy, L(), edge.sock, o, outDir()), async () => { asks++; site.session = signs; return "ok"; }, o, "list");
      if (signs) expect(await r).toMatchObject({ main: "Portal Main", rows: [{ id: "BM1003" }, { id: "BM1002" }] });
      else await expect(r).rejects.toThrow("owner_auth_required");
      expect([asks, edge.log.created.length]).toEqual([1, 2]);
      expect(edge.log.closed).toEqual(edge.log.created);
    });
  }
});

linux("a board not on the list, or a bad page, id or text, is refused before any navigation", async () => {
  const bytes = Buffer.from(JSON.stringify(policy));
  const bad = "list other 1|list kimmon 0|list kimmon 201|list kimmon 1 x|post kimmon 1 ../x|post kimmon 1 -a|attach kimmon 1 BM1 0|delete kimmon 1|list Kimmon 1";
  for (const argv of [...bad.split("|").map(a => a.split(" ")), ["find", "kimmon", "a\nb"], ["find", "kimmon", "x".repeat(61)]])
    expect(() => plan(argv, bytes)).toThrow("refused");
  expect(() => plan(["list", "kimmon", "1"], Buffer.from("{}"))).toThrow("refused");
  expect(plan(["attach", "kimmon", "2", "BM2002", "1"], bytes).args).toEqual(A(1));
  await withEdge({ session: true }, async (edge) => {
    await expect(read(edge.sock, { ...L(), board: "other" })).rejects.toThrow("refused");
    await expect(portalMain({ ...policy, main: "https://evil.example.invalid/" }, L(), edge.sock, fast(), outDir())).rejects.toThrow("refused");
    expect([edge.log.created, edge.log.navs]).toEqual([[], []]);
  });
});

linux("only navigation and reading: no typing, no form submit, no click except a script link move", async () => {
  await withEdge({ session: true }, async (edge) => {
    await read(edge.sock, A(1));
    onlyReads(edge.log.cmds);
    expect([edge.log.submits, edge.log.popups, edge.log.fetches]).toEqual([0, 0, 1]);
    // the menu hand-off, the JS pager and the post opener: anchors whose target only the site's script knows
    expect(edge.log.clicks).toEqual([{ tag: "a", label: "KIMM:ON" }, { tag: "a", label: "2" }, { tag: "a", label: AX }]);
    expect(edge.log.navs.every(u => policy.hosts.includes(new URL(u).host))).toBe(true);
  });
});

linux("a window the site opens itself is followed once it settles, and every window our tab opened is closed", async () => {
  await withEdge({ session: true, savedOpen: true }, async (edge) => {
    expect(await read(edge.sock, L())).toMatchObject({ title: "KIMM:ON board", rows: [{ id: "BM1003" }, { id: "BM1002" }] });
    expect([edge.log.popups, edge.log.closed]).toEqual([1, ["pop-1", "own-1"]]);
    onlyReads(edge.log.cmds);
  });
});

linux("an attachment lands in the out folder within the caps with a safe name; nothing is written in the vault", async () => {
  await withEdge({ session: true }, async (edge) => {
    const out = outDir();
    expect(await read(edge.sock, A(1), out)).toMatchObject({ file: F1, bytes: FILE.length });
    expect(new Uint8Array(readFileSync(join(out, F1)))).toEqual(FILE);
    expect(statSync(join(out, F1)).mode & 0o777).toBe(0o640);
    const b = (await read(edge.sock, A(2), out) as { file: string }).file;
    expect(b.startsWith("kimmon-BM2002-2-") && !b.includes("/")).toBe(true);
    expect(await read(edge.sock, A(1), out)).toMatchObject({ file: "kimmon-BM2002-1-AX-MVP_1st (2).pptx" });
    expect(readdirSync(out).sort()).toEqual([b, "kimmon-BM2002-1-AX-MVP_1st (2).pptx", F1].sort());
    await expect(read(edge.sock, A(3), out)).rejects.toThrow("not_found");
    await expect(read(edge.sock, P("BM9999"), out)).rejects.toThrow("not_found");
  });
  for (const site of [{ session: true, hugeFile: true }, { session: true, htmlFile: true }])
    await withEdge(site, async (edge) => {
      const out = outDir();
      await expect(read(edge.sock, A(1), out)).rejects.toThrow(site.hugeFile ? "too_large" : "unavailable");
      expect(readdirSync(out)).toEqual([]);
    });
  const full = outDir();
  for (let i = 0; i < MAX_FILES; i++) writeFileSync(join(full, `f${i}`), "");
  expect(() => saveOut(full, "kimmon", "BM1", 1, "x.pdf", FILE)).toThrow("out_full");
  for (const vault of ["/var/lib/dori-vault", "/var/lib/dori-vault/../dori-vault/x"]) expect(() => saveOut(vault, "kimmon", "BM1", 1, "x.pdf", FILE)).toThrow("refused");
  const loose = join(makeDir(), "loose");
  mkdirSync(loose);
  chmodSync(loose, 0o777);
  expect(() => saveOut(loose, "kimmon", "BM1", 1, "x.pdf", FILE)).toThrow("unavailable");
  expect(readdirSync(loose)).toEqual([]);
});

linux("no value, query or page text appears in any log; failures are categories only", async () => {
  const spies = (["log", "error", "warn", "info", "debug"] as const).map(m => spyOn(console, m));
  try {
    await withEdge({ session: true }, async (edge) => {
      const answers = JSON.stringify([await read(edge.sock, P()), await read(edge.sock, A(1))]);
      for (const s of [SECRET.token, SECRET.key, "pni_token", "K=", "HIServlet", "AttView"]) expect(answers).not.toContain(s);
    });
    await withEdge({ session: false }, async (edge) => { await expect(read(edge.sock, L())).rejects.toThrow("owner_auth_required"); });
    for (const s of spies) expect(s).not.toHaveBeenCalled();
  } finally { for (const s of spies) s.mockRestore(); }
  for (const e of [new Error(SECRET.body), new Error(`https://gw.example.invalid/?K=${SECRET.key}`), "x", null]) expect(category(e)).toBe("unavailable");
  for (const c of ["keeper_busy", "vpn_unavailable", "owner_auth_required", "not_found", "refused", "too_large", "out_full"])
    expect(category(new Error(c))).toBe(c);
});

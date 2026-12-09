import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { guardedRead, listRead, project } from "../../setups/moodori-vpn-keep/mis-status.ts";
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

test.skipIf(process.platform === "win32")("private HTTP + WS fake executes only the list projection; incomplete snapshots refuse", async () => {
  const sock = join(makeDir(), "fake.sock");
  const url = "https://example.invalid/list", target = "test-view";
  const q = { kind: "document" as const, key: "fiction", status: "completed" as const, from: "2026-01-01", to: "2026-12-31", owner_text: "private owner request" };
  const site = { url, target, dataset: ["data"], ownerColumn: "owner", ownerValue: "self", idColumn: "id",
    stateColumn: "phase", dateColumn: "day", mapping: { done: "completed" as const }, stamp: ["stamp"], total: ["total"], queries: { fixture: q } };
  let total = 2;
  // The UI finished refreshing *before* the vault captured its request time.
  // Generating stamp in the WS callback instead makes the fixture intermittently future-dated.
  let stamp = new Date(Date.now() - 1000).toISOString();
  const rows = [
    { owner: "other", id: "fiction", phase: "unknown", day: "20260101" },
    { owner: "self", id: "fiction", phase: "done", day: "20261201" },
  ];
  const cmds: string[] = [];
  const server = Bun.serve({
    unix: sock,
    fetch(req, srv) {
      const path = new URL(req.url).pathname;
      if (path === "/json/list") return Response.json([{ id: target, type: "page", url, webSocketDebuggerUrl: `ws://localhost/devtools/page/${target}` }]);
      if (path === `/devtools/page/${target}` && srv.upgrade(req)) return;
      return new Response(null, { status: 400 });
    },
    websocket: { message(ws, msg) {
      const packet = JSON.parse(String(msg));
      cmds.push(packet.method);
      const win = {}; Object.assign(win, { top: win });
      const app = { stamp, total, data: { getRowCount: () => rows.length,
        getColumn: (i: number, c: keyof typeof rows[number]) => rows[i]?.[c] } };
      const value = runInNewContext(packet.params.expression, { window: win, location: { href: url }, nexacro: { getApplication: () => app } });
      ws.send(JSON.stringify({ id: packet.id, result: { result: { value } } }));
    } },
  });
  try {
    expect(await listRead(site, q, sock)).toEqual({ status: "completed", date: "2026-12-01" });
    expect((await listRead(site, { ...q, kind: "count" }, sock))).toMatchObject({ count: 1 });
    ++total;
    await expect(listRead(site, q, sock)).rejects.toThrow();
    --total;
    stamp = new Date(Date.now() + 3000).toISOString();
    expect(await listRead(site, q, sock)).toMatchObject({ status: "completed" });
    stamp = new Date(Date.now() - 61000).toISOString();
    await expect(listRead(site, q, sock)).rejects.toThrow();
    stamp = new Date(Date.now() + 60000).toISOString();
    await expect(listRead(site, q, sock)).rejects.toThrow();
    expect(cmds).toEqual(Array(6).fill("Runtime.evaluate"));
  } finally { await server.stop(true); }
});

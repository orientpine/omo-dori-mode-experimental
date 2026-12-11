import { expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EDGE_NO_THROTTLE, edgePids, edgeThrottled, keepConfig, keepTick, psQuote, realDeps, type KeepDeps, type KeepOptions } from "../../setups/moodori-vpn-keep/keep.ts";

// A fake owner's PC behind the real keep path (ssh PowerShell, CDP over a websocket): after a VPN drop MooDori's Edge
// keeps its portal tab on the agent check page (activexloading) until that Edge is started again; a restarted Secuway
// agent does not move it (vpn-keep.log 2026-11-08T23:03:52Z and 23:41:17Z).
// msedge processes as the PC lists them (pid, a tab, the command line): MooDori's browser and renderer, the owner's own
// Edge, and two other profiles whose names only start like hers
const EDGES = [
  '101\t"C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe" --remote-debugging-port=9222 --user-data-dir="C:\\Users\\orien\\AppData\\Local\\moodori-edge"',
  '102\t"C:\\x\\msedge.exe" --type=renderer --user-data-dir="C:\\Users\\orien\\AppData\\Local\\moodori-edge" --lang=ko',
  '201\t"C:\\x\\msedge.exe" --profile-directory=Default',
  '202\t"C:\\x\\msedge.exe" --user-data-dir="C:\\profiles\\moodori-edge personal"',
  '203\t"C:\\x\\msedge.exe" --user-data-dir=C:\\profiles\\moodori-edge2 --type=gpu-process',
].join("\r\n");
// endsAtBookmark false: after the OTP is sent the portal shows some other page than bookmark, while the tunnel comes up
// (vpn-keep.log 2026-11-11T08:43:36Z RELOGIN FAIL with sslvpn.log Completed at 17:43:05 KST).
// page: the tab is on login.jsp from the start, not on the agent check page (ready); login.jsp reads not complete for
// that many checks (loading); the MOTP choice reads PUSH again right before the login button (reset); the portal
// answers the account on login.jsp (noCert), with a dialog as for a wrong password (dialog); the tunnel never comes up
// (noTunnel); login.jsp has no login button (noButton).
type PcPage = { ready?: boolean; loading?: number; reset?: boolean; noCert?: boolean; dialog?: boolean; noTunnel?: boolean; noButton?: boolean; unreachableLink?: boolean; credsExit?: number; motpMissing?: boolean; pageException?: boolean; prepExit?: number };
const fakePc = (edgeRestartHelps: boolean, endsAtBookmark = true, page: PcPage = {}) => {
  const pc = { stuck: !page.ready, stage: "login", focused: "", dialog: false, value: {} as Record<string, number>, agentRestarts: 0, edgeRestarts: [] as string[], loading: page.loading ?? 0, steps: [] as string[], links: 0, taskCalls: 0 };
  const up = () => pc.stage === "done" && !page.noTunnel; // sslvpn.log has a Completed start
  const url = () => `https://vpn.example.com/${pc.stuck ? "activexloading" : pc.stage === "login" ? "login" : pc.stage === "cert" ? "flag3_cert" : endsAtBookmark ? "bookmark" : "main"}.jsp`;
  const val = (value: unknown) => ({ result: { type: typeof value, value } });
  const answer = (method: string, params: Record<string, unknown>): unknown => {
    if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "top", url: "https://vpn.example.com/" }, childFrames: [{ frame: { id: "f", url: url() } }] } };
    if (method === "Page.navigate") return { frameId: "top" };
    if (method === "Page.createIsolatedWorld") return { executionContextId: 7 };
    if (method === "Input.insertText") { pc.value[pc.focused] = String(params["text"]).length; pc.steps.push(pc.focused); return {}; }
    if (method !== "Runtime.evaluate") return {};
    const x = String(params["expression"]);
    const name = /\[name=(\w+)\]/.exec(x)?.[1] ?? "";
    if (x.includes("readyState")) { pc.steps.push("ready?"); return page.pageException ? { exceptionDetails: { text: "fake page echo must stay private" } } : val(pc.loading-- > 0 ? "interactive" : "ready"); }
    if (x.includes("vxs") && x.includes("e.click()")) { pc.steps.push("MOTP"); return val(true); }
    if (x.includes("vxs")) return val(!page.reset); // the choice read again right before the login button
    if (x.startsWith("!!")) return val(true);
    if (x.includes("e.focus()")) { pc.focused = name; return val(true); }
    if (x.includes("e.value.length")) return val(pc.value[name] ?? 0);
    if (x.includes("go(")) { if (page.noButton) return val(false); pc.steps.push("login"); if (!page.noCert) pc.stage = "cert"; pc.dialog = page.dialog === true; return val(true); }
    if (x.includes("전송")) { pc.steps.push("OTP"); pc.stage = "done"; return val(true); }
    return val(undefined);
  };
  const edge = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req, srv) {
      const path = new URL(req.url).pathname;
      if (path === "/json/version") return Response.json({});
      if (path === "/json/list") return Response.json([{ type: "page", url: url(), webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/1" }]);
      return srv.upgrade(req) ? undefined : new Response("not found", { status: 404 });
    },
    websocket: {
      message(ws, data) {
        const m = JSON.parse(String(data)) as { id: number; method: string; params?: Record<string, unknown> };
        ws.send(JSON.stringify({ id: m.id, result: answer(m.method, m.params ?? {}) }));
        if (pc.dialog) { pc.dialog = false; ws.send(JSON.stringify({ method: "Page.javascriptDialogOpening", params: { message: "fake wrong password dialog" } })); }
      },
    },
  });
  const runner = async (argv: readonly string[]) => {
    if (argv[0] !== "ssh") { pc.steps.push("creds"); return { code: page.credsExit ?? 0, out: "the-id\nthe-pw\n", err: "" }; } // credsCommand
    const ps = Buffer.from(argv.at(-1) ?? "", "base64").toString("utf16le");
    if (ps.includes("Start-ScheduledTask")) {
      pc.taskCalls++;
      if (page.prepExit) return { code: page.prepExit, out: "", err: "fake Windows SSH detail" };
    }
    if (ps.includes("Stop-Process -Name SecuwayUPort")) pc.agentRestarts++;
    if (ps.includes("Win32_Process")) return { code: 0, out: EDGES, err: "" };
    if (ps.includes("Stop-Process -Id")) {
      pc.edgeRestarts.push(ps);
      if (edgeRestartHelps) pc.stuck = false;
    }
    // sslvpn.log as the PC writes it: local time (KST, offset 540 min); the round began at 08:41:00 KST
    if (ps.startsWith("$q=")) {
      pc.links++;
      if (page.unreachableLink) return { code: 255, out: "", err: "fake SSH disconnect" };
      return { code: 0, out: `C|${up() ? "2026-11-09 08:41:20 Initialization Sequence Completed" : "2026-11-09 08:37:00 SIGTERM[soft]"}\r\n540\r\nT|True\r\n`, err: "" };
    }
    if (ps.startsWith("$p=")) return { code: 0, out: up() ? "L|Mon Nov 09 08:40:00 2026 Initialization Sequence Completed\r\n1" : "L|Mon Nov 09 08:37:00 2026 SIGTERM[soft]\r\n0", err: "" };
    return { code: 0, out: "", err: "" };
  };
  return { pc, edge, runner };
};

const MON_0841_KST = new Date("2026-11-08T23:41:00Z");
// a login that did not end OK: on the agent check page, on login.jsp before the account went (every step at 0 s: the
// clock below stands still)
const DIAG_STUCK = "RELOGIN_DIAG dialogs=0 frames=other page=- account=- cert=- code=- end=0";
const DIAG_FORM = "RELOGIN_DIAG dialogs=0 frames=login.jsp+other page=0 account=- cert=- code=- end=0";
// every wait of the flow is instant and the 10 s CDP timeouts never fire; at 15 s into a TOTP period the flow
// itself never waits 10 s or more for a fresh code
const clock = { now: () => 15_000, sleep: (ms: number) => (ms >= 10_000 ? new Promise<void>(() => {}) : Promise.resolve()) };
// pauseIsDir, inboxIsDir: that path is a folder, so writing it fails (EISDIR)
const tick = async (edgeRestartHelps: boolean, endsAtBookmark = true, page: PcPage = {}, ticks = 1, pauseIsDir = false, inboxIsDir = false) => {
  const { pc, edge, runner } = fakePc(edgeRestartHelps, endsAtBookmark, page);
  const dir = mkdtempSync(join(tmpdir(), "vpn-keep-edge-"));
  const motp = join(dir, "motp.json");
  writeFileSync(motp, JSON.stringify(page.motpMissing ? {} : { secret: "00112233" }));
  const pauseFile = join(dir, "pause"); // never the host's own /tmp/moodori-vpn-keep.pause
  if (pauseIsDir) mkdirSync(pauseFile);
  const inbox = join(dir, "state", "discord", "inbox.jsonl"); // never the host's own inbox
  if (inboxIsDir) mkdirSync(inbox, { recursive: true });
  const c = keepConfig({ enabled: true, pcSsh: "user@pc.example", vpnUrl: "https://vpn.example.com/", credsCommand: ["creds"], motpFile: motp, cdpPort: edge.port, pauseFile, inbox });
  if (!c.on) throw new Error("expected on");
  const o: KeepOptions = c.options;
  const logs: string[] = [];
  const spawn = () => { throw new Error("the fake Edge answers, no tunnel is started"); };
  const d: KeepDeps = { ...realDeps(o, runner, clock, {}, spawn), log: (line) => logs.push(line) };
  const s = { fails: 0 };
  try {
    for (let i = 0; i < ticks; i++) await keepTick(o, s, d, MON_0841_KST);
  } finally {
    edge.stop(true);
  }
  const pause = existsSync(pauseFile) && !pauseIsDir ? readFileSync(pauseFile, "utf8") : null;
  const notices = existsSync(inbox) && !inboxIsDir ? readFileSync(inbox, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
  return { logs, agentRestarts: pc.agentRestarts, edgeRestarts: pc.edgeRestarts, steps: pc.steps, links: pc.links, taskCalls: pc.taskCalls, pauseFile, pause, notices };
};

test("a portal tab left on the agent check page after the agent restart gets MooDori's Edge started again, then the login goes on", async () => {
  const r = await tick(true);
  expect({ logs: r.logs, agentRestarts: r.agentRestarts, edgeRestarts: r.edgeRestarts.length }).toEqual({
    logs: ["DOWN", DIAG_STUCK, "RELOGIN_DIRECT FAIL", "EDGE_THROTTLED", "AGENT_RESTART", DIAG_STUCK, "VPN_EDGE_RESTART", "RELOGIN OK"],
    agentRestarts: 1,
    edgeRestarts: 1,
  });
});

test("a login whose portal never shows bookmark but whose sslvpn.log has a Completed start after the round began is RELOGIN OK", async () => {
  expect((await tick(true, false)).logs).toEqual(["DOWN", DIAG_STUCK, "RELOGIN_DIRECT FAIL", "EDGE_THROTTLED", "AGENT_RESTART", DIAG_STUCK, "VPN_EDGE_RESTART", "RELOGIN_DIAG dialogs=0 frames=other page=0 account=0 cert=0 code=0 end=0", "RELOGIN OK connected 2026-11-08T23:41:20.000Z (portal flow: FAIL)"]);
});

test("an Edge restart that does not help is tried once per round and the round fails as before", async () => {
  const r = await tick(false);
  expect({ logs: r.logs, edgeRestarts: r.edgeRestarts.length }).toEqual({ logs: ["DOWN", DIAG_STUCK, "RELOGIN_DIRECT FAIL", "EDGE_THROTTLED", "AGENT_RESTART", DIAG_STUCK, "VPN_EDGE_RESTART", DIAG_STUCK, "RELOGIN no login page"], edgeRestarts: 1 });
});

test("the Edge restart stops only the msedge processes of MooDori's profile, never every Edge of the owner", async () => {
  const [ps = ""] = (await tick(true)).edgeRestarts;
  expect({ stops: /Stop-Process -Id ([\d,]+) /.exec(ps)?.[1], byName: /-Name\s+msedge|taskkill/i.test(ps), startsTask: ps.includes("Start-ScheduledTask -TaskName 'moodori-edge'") }).toEqual({ stops: "101,102", byName: false, startsTask: true });
});

test("MooDori's Edge is the one whose --user-data-dir ends in exactly edgeProfile, however the argument is quoted", () => {
  expect(edgePids(EDGES, "moodori-edge")).toEqual([101, 102]);
  expect(edgePids(EDGES, "MOODORI-EDGE")).toEqual([101, 102]); // Windows paths ignore case
  expect(edgePids(EDGES, "moodori-edge personal")).toEqual([202]);
  expect(edgePids('7\tmsedge.exe "--user-data-dir=C:\\a b\\moodori-edge\\"\nx\tmsedge.exe --user-data-dir=C:\\moodori-edge\n8', "moodori-edge")).toEqual([7]);
});

// 2026-12-11 01:21-01:23Z: MooDori's Edge tab reported visibilityState hidden; its agent check page sent one agent
// request in 35 s where its own loop sends one a second, so the page never reached login.jsp until Edge was started
// again. Started without these flags a hidden Edge throttles the page's timers.
test("MooDori's Edge is throttled when its browser process lacks any of the no-throttle flags; renderers and other profiles do not count", () => {
  const flagged = EDGES.replace('--remote-debugging-port=9222', `--remote-debugging-port=9222 ${EDGE_NO_THROTTLE}`);
  expect([
    edgeThrottled(EDGES, "moodori-edge"),
    edgeThrottled(flagged, "moodori-edge"),
    edgeThrottled(flagged.replace("--disable-renderer-backgrounding", ""), "moodori-edge"),
    edgeThrottled(EDGES, "no-such-profile"),
    // features in another order and with one more: still unthrottled
    edgeThrottled(flagged.replace("--disable-features=IntensiveWakeUpThrottling,CalculateNativeWinOcclusion", "--disable-features=CalculateNativeWinOcclusion,Foo,IntensiveWakeUpThrottling"), "moodori-edge"),
    // a later --disable-features wins in Chromium and drops ours
    edgeThrottled(flagged.replace("--remote-debugging-port=9222 --", "--remote-debugging-port=9222 --x --").replace('moodori-edge" --lang', 'moodori-edge" --lang').replace(EDGE_NO_THROTTLE, `${EDGE_NO_THROTTLE} --disable-features=Foo`), "moodori-edge"),
  ]).toEqual([true, false, true, false, false, true]);
});

test("a PowerShell single-quoted string keeps an apostrophe in a task name, straight or curly", () => {
  expect([psQuote("moodori-edge"), psQuote("MooDori's Edge"), psQuote("MooDori\u2019s")]).toEqual(["'moodori-edge'", "'MooDori''s Edge'", "'MooDori\u2019\u2019s'"]);
});

// vpn-keep.log 2026-11-24T23:43:05Z: right after an agent restart the MOTP choice was clicked 1.5 s after login.jsp
// showed up, before its scripts and its onload (which chooses PUSH) were done, and that error gave up the day.
test("MOTP is chosen only once login.jsp reads complete, and only then is the account read, typed and sent", async () => {
  const r = await tick(true, true, { ready: true, loading: 3 });
  expect({ logs: r.logs, steps: r.steps, taskCalls: r.taskCalls }).toEqual({
    logs: ["DOWN", "RELOGIN_DIRECT OK", "RELOGIN OK"],
    taskCalls: 0,
    steps: ["ready?", "ready?", "ready?", "ready?", "MOTP", "creds", "userid", "userpw", "login", "usersms", "OTP"],
  });
});

test("a login.jsp that never reads complete fails the round before the account is even read, and is no stop", async () => {
  const r = await tick(true, true, { ready: true, loading: Number.POSITIVE_INFINITY });
  expect({ logs: r.logs, checks: r.steps.filter((x) => x === "ready?").length, other: r.steps.filter((x) => x !== "ready?"), pause: r.pause }).toEqual({
    logs: ["DOWN", DIAG_FORM, "RELOGIN_DIRECT FAIL", DIAG_FORM, "RELOGIN ERR OTP login choice not found or not chosen (login page not ready)"],
    checks: 60, // 30 for the login and 30 for the one more try, 15 s each
    other: [],
    pause: null,
  });
});

test("a MOTP choice read as PUSH again right before the login button stops the login before the account is sent", async () => {
  const r = await tick(true, true, { ready: true, reset: true });
  expect({ logs: r.logs, logins: r.steps.filter((x) => x === "login").length, pause: r.pause }).toEqual({
    logs: ["DOWN", DIAG_FORM, "RELOGIN_DIRECT FAIL", DIAG_FORM, "RELOGIN ERR OTP login choice was set back before the login"],
    logins: 0,
    pause: null,
  });
});

test("a round that sent the account and did not connect is a stop: no second login, the pause file says why, one inbox row tells the lead, no check logs in while it is there", async () => {
  const r = await tick(true, false, { ready: true, noTunnel: true }, 2);
  expect({ logs: r.logs, logins: r.steps.filter((x) => x === "login").length, links: r.links, pause: r.pause, notices: r.notices }).toEqual({
    logs: ["DOWN", "RELOGIN_DIAG dialogs=0 frames=other page=0 account=0 cert=0 code=0 end=0", "RELOGIN_DIRECT FAIL", "RELOGIN FAIL", `STOP the account was sent and the VPN did not come up; no login until ${r.pauseFile} is removed`],
    logins: 1,
    links: 24, // no dialog: 120 s of link checks before the stop
    pause: "1970-01-01T00:00:15.000Z RELOGIN FAIL\n",
    notices: [{
      ts: "1970-01-01T00:00:15.000Z", id: "vpn-keep-stop-1970-01-01T00:00:15.000Z", kind: "vpn-keep-stop", reason: "RELOGIN FAIL", pauseFile: r.pauseFile,
      content: `VPN keep stopped (RELOGIN FAIL): the account was sent and the VPN did not come up; no login until ${r.pauseFile} is removed`,
    }],
  });
});

test("an account the portal answers on login.jsp with a dialog (as for a wrong password) is a stop after the 30 s link check", async () => {
  const r = await tick(true, true, { ready: true, noCert: true, dialog: true });
  expect({ logs: r.logs, logins: r.steps.filter((x) => x === "login").length, links: r.links }).toEqual({
    logs: ["DOWN", "RELOGIN_DIAG dialogs=1 frames=login.jsp+other page=0 account=0 cert=- code=- end=0", "RELOGIN_DIRECT FAIL", "RELOGIN no cert", `STOP the account was sent and the VPN did not come up; no login until ${r.pauseFile} is removed`],
    logins: 1,
    links: 6,
  });
});

test("an account the portal leaves on login.jsp without a dialog is a stop only after the 120 s link check", async () => {
  const r = await tick(true, true, { ready: true, noCert: true });
  expect({ logs: r.logs, logins: r.steps.filter((x) => x === "login").length, links: r.links }).toEqual({
    logs: ["DOWN", "RELOGIN_DIAG dialogs=0 frames=login.jsp+other page=0 account=0 cert=- code=- end=0", "RELOGIN_DIRECT FAIL", "RELOGIN no cert", `STOP the account was sent and the VPN did not come up; no login until ${r.pauseFile} is removed`],
    logins: 1,
    links: 24,
  });
});

test("a bookmark page whose tunnel does not come up is a failed round, not a stop: the portal took the account and the code", async () => {
  const r = await tick(true, true, { ready: true, noTunnel: true });
  expect({ logs: r.logs, pause: r.pause, notices: r.notices }).toEqual({ logs: ["DOWN", "RELOGIN_DIRECT FAIL", "RELOGIN OK portal, VPN still down after 30 s (no Completed start after the last stop)"], pause: null, notices: [] });
});

test("a login.jsp without a login button sends no account: the round is tried again and is no stop", async () => {
  const r = await tick(true, true, { ready: true, noButton: true });
  expect({ logs: r.logs, creds: r.steps.filter((x) => x === "creds").length, pause: r.pause }).toEqual({ logs: ["DOWN", DIAG_FORM, "RELOGIN_DIRECT FAIL", DIAG_FORM, "RELOGIN ERR login button not found"], creds: 2, pause: null });
});

test("a submitted FAIL with unreachable link writes the pause file and prevents a second submission", async () => {
  const r = await tick(true, false, { ready: true, noTunnel: true, unreachableLink: true }, 2);
  expect(r.pause).toBe("1970-01-01T00:00:15.000Z RELOGIN FAIL (PC unreachable during link verification)\n");
  expect(r.steps.filter((step) => step === "login")).toHaveLength(1);
  expect(r.links).toBe(1);
  expect(r.logs.filter((line) => line.startsWith("STOP "))).toHaveLength(1);
  expect(r.notices.map((notice) => notice.reason)).toEqual(["RELOGIN FAIL"]);
});

test("keeper-authored diagnostics survive while CDP and page text are not logged", async () => {
  for (const [page, reason] of [
    [{ credsExit: 7 }, "credsCommand gave no id and password (exit 7)"],
    [{ motpMissing: true }, "motpFile has no secret"],
    [{ pageException: true }, "CDP/page failure"],
    [{ pageException: true, prepExit: 255 }, "Windows SSH/PowerShell failed (exit 255)"],
  ] as const) {
    const r = await tick(true, true, { ready: true, ...page });
    expect(r.logs.filter((line) => line.startsWith("RELOGIN ERR"))).toEqual([`RELOGIN ERR ${reason}`]);
    expect(r.logs.join("\n")).not.toContain("fake page echo");
    expect(r.agentRestarts).toBe(0);
  }
});

test("a stop whose pause file cannot be written still tells the lead, says the stop holds only until the keep restarts, and logs in no more", async () => {
  const r = await tick(true, false, { ready: true, noTunnel: true }, 2, true);
  const why = r.logs.find((l) => l.startsWith("STOP_NOT_SAVED"))?.match(/\((.*)\): the account/)?.[1] ?? "";
  expect({ logins: r.steps.filter((x) => x === "login").length, notices: r.notices.map((n) => ({ kind: n.kind, pauseNotSaved: n.pauseNotSaved === why && why !== "", content: n.content })) }).toEqual({
    logins: 1,
    notices: [{ kind: "vpn-keep-stop", pauseNotSaved: true, content: `VPN keep stopped (RELOGIN FAIL): the account was sent and the VPN did not come up; ${r.pauseFile} could not be written, so no login until the keep is restarted` }],
  });
});

test("an inbox that cannot be written logs STOP_NOTICE_FAILED and the stop holds, whether or not the pause file was written", async () => {
  const printed: string[] = [];
  const spy = spyOn(console, "log").mockImplementation((line: unknown) => { printed.push(String(line)); });
  try {
    const saved = await tick(true, false, { ready: true, noTunnel: true }, 2, false, true);
    const unsaved = await tick(true, false, { ready: true, noTunnel: true }, 2, true, true);
    expect([saved, unsaved].map((r) => ({ logins: r.steps.filter((x) => x === "login").length, stop: r.logs.filter((l) => l.startsWith("STOP")).map((l) => l.split(" ")[0]), pauseWritten: r.pause !== null }))).toEqual([
      { logins: 1, stop: ["STOP"], pauseWritten: true },
      { logins: 1, stop: ["STOP_NOT_SAVED"], pauseWritten: false },
    ]);
    expect(printed.filter((l) => / STOP_NOTICE_FAILED .*inbox\.jsonl \(.+\)$/.test(l)).length).toBe(2);
  } finally {
    spy.mockRestore();
  }
});

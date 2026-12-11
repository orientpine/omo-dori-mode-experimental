import { expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tryEdgeLock } from "../../setups/moodori-vpn-keep/vault-edge.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentFrom, credsFrom, inWindow, keepConfig, keepRun, keepTick, loginFlow, realDeps, totp, typeInto, vpnState, type Cdp, type KeepDeps, type KeepOptions, type Tunnel, type TunnelProc, type VpnState } from "../../setups/moodori-vpn-keep/keep.ts";

const KEEP = join(import.meta.dir, "../../setups/moodori-vpn-keep/keep.ts");

test("--once with a disabled config exits successfully without entering a recovery round", () => {
  const home = mkdtempSync(join(tmpdir(), "vpn-keep-off-"));
  try {
    const path = join(home, "disabled.json");
    writeFileSync(path, JSON.stringify({ enabled: false }));
    const p = Bun.spawnSync([process.execPath, KEEP, "--once"], {
      cwd: home,
      env: { HOME: home, PATH: home, DORI_ENV_FILE: "/dev/null", DORI_VPN_KEEP_CONFIG: path },
      timeout: 3000,
    });
    expect(p.exitCode).toBe(0);
    expect(p.stderr.toString()).toBe("");
    expect(p.stdout.toString().trim().split("\n")).toHaveLength(1);
    expect(p.stdout.toString()).toContain(`VPN_KEEP_OFF ${path} (enabled is not true)`);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("unsupported status and mixed flags are rejected before loading the keeper configuration", () => {
  for (const flags of [["--status"], ["--dry-run"], ["--once", "--status"], ["--unknown"]]) {
    const p = Bun.spawnSync([process.execPath, KEEP, ...flags], {
      env: { ...process.env, DORI_VPN_KEEP_CONFIG: "/dev/null", DORI_ENV_FILE: "/dev/null" },
    });
    expect(p.exitCode).toBe(2);
    expect(p.stderr.toString()).toContain("usage: keep.ts");
    expect(p.stdout.toString()).toBe("");
  }
});

const BASE = { enabled: true, pcSsh: "user@pc.example", vpnUrl: "https://vpn.example.com/", credsCommand: ["printf", "id\\npw\\n"], motpFile: "~/motp.json" };
const options = (over: Record<string, unknown> = {}): KeepOptions => {
  const c = keepConfig({ ...BASE, ...over }, "/home/x", {});
  if (!c.on) throw new Error("expected on");
  return c.options;
};

test("vpn keep is off without a config file or without enabled: true, and an enabled config fills MooDori's defaults", () => {
  expect(keepConfig(undefined)).toEqual({ on: false, reason: "no config file" });
  expect(keepConfig({ ...BASE, enabled: "yes" })).toEqual({ on: false, reason: "enabled is not true" });
  expect(() => keepConfig({ enabled: true, vpnUrl: "https://vpn.example.com/" })).toThrow("credsCommand must be a non-empty argv array");
  expect(options()).toEqual({
    pcSsh: "user@pc.example", vpnUrl: "https://vpn.example.com/", credsCommand: ["printf", "id\\npw\\n"], motpFile: "/home/x/motp.json",
    secuwayTask: "moodori-secuway", edgeTask: "moodori-edge", edgeProfile: "moodori-edge", edgePort: 9222, cdpPort: 9224,
    days: [1, 2, 3, 4, 5], hours: [8, 20], timeZone: "Asia/Seoul", intervalMs: 60000, maxFails: 3, restMs: 900000, pauseFile: "/tmp/moodori-vpn-keep.pause", inbox: "/home/x/.dori/state/discord/inbox.jsonl",
  });
});

test("the VPN is up only when sslvpn.log's last start/stop line is a completed start and a SecuwaySSL process runs", () => {
  expect(vpnState("L|Thu Nov 05 08:01:02 2026 Initialization Sequence Completed\r\n1")).toBe("UP");
  expect(vpnState("L|Thu Nov 05 12:15:00 2026 SIGTERM[soft,exit-with-notification] received, process exiting\r\n1")).toBe("DOWN");
  expect(vpnState("L|Thu Nov 05 08:01:02 2026 Initialization Sequence Completed\r\n0")).toBe("DOWN");
  expect(vpnState("L|\r\n0")).toBe("DOWN");
  expect(vpnState("NOLOG\r\n0")).toBe("NOLOG");
  expect(vpnState("")).toBe("UNREACHABLE");
  expect(vpnState("L|")).toBe("UNREACHABLE"); // incomplete reply, not evidence that the process is absent
});

test("the window is weekdays 08:00-19:59 in Seoul time, whatever the host's zone", () => {
  const o = options();
  const at = (iso: string) => inWindow(new Date(iso), o);
  expect(at("2026-11-01T22:59:00Z")).toBe(false); // Mon 07:59 KST
  expect(at("2026-11-01T23:00:00Z")).toBe(true); // Mon 08:00 KST (still Sunday in UTC)
  expect(at("2026-11-05T10:59:00Z")).toBe(true); // Thu 19:59 KST
  expect(at("2026-11-05T11:00:00Z")).toBe(false); // Thu 20:00 KST
  expect(at("2026-11-06T23:30:00Z")).toBe(false); // Sat 08:30 KST
  expect(at("2026-11-07T23:30:00Z")).toBe(false); // Sun 08:30 KST
});

test("the account lines keep every byte but the line ends: a password may start or end in a space", () => {
  expect(credsFrom("id\n pw with spaces \n")).toEqual(["id", " pw with spaces "]);
  expect(credsFrom("id\r\npw \r\n")).toEqual(["id", "pw "]);
  expect(credsFrom("id\n")).toBeNull();
  expect(credsFrom("")).toBeNull();
});

test("a running keep reads its config before every check and exits 0 once enabled is no longer true", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vpn-keep-"));
  const path = join(dir, "vpn-keep.json");
  writeFileSync(path, JSON.stringify({ ...BASE, days: [0, 1, 2, 3, 4, 5, 6], hours: [0, 24] }));
  const printed: string[] = [];
  let checks = 0;
  let sleeps = 0;
  let killed = 0;
  const code = await keepRun(path, {
    once: false,
    makeDeps: (_o, tunnel) => {
      tunnel.proc ??= { kill: () => { killed++; }, exited: Promise.resolve(0) };
      return deps("UP", [], { state: async () => { checks++; return "UP"; } }).d;
    },
    sleep: async () => {
      if (++sleeps > 1) throw new Error(`still checking after enabled: false (${checks} checks)`);
      writeFileSync(path, JSON.stringify({ ...BASE, enabled: false }));
    },
    now: () => MON_10_KST,
    print: (line) => printed.push(line),
  });
  expect({ code, checks, killed, printed }).toEqual({ code: 0, checks: 1, killed: 1, printed: [`VPN_KEEP_OFF ${path} (enabled is not true)`] });
});

test("the tunnel keeps its PC: a config naming another PC or port stops the old tunnel even while it answers", async () => {
  const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("{}") });
  const port = probe.port;
  probe.stop(true);
  const spawned: string[] = [];
  let kills = 0;
  const spawn = (argv: readonly string[]): TunnelProc => { spawned.push(argv.slice(-2).join(" ")); return { kill: () => { kills++; }, exited: Promise.resolve(0) }; };
  const tunnel: Tunnel = {};
  const clock = { now: () => Date.now(), sleep: async () => {} };
  const quiet = async () => ({ code: 0, out: "", err: "" });
  const ensure = (over: Record<string, unknown>) => realDeps(options({ cdpPort: port, ...over }), quiet, clock, tunnel, spawn).ensureAgents();
  await ensure({ pcSsh: "a@pc-one" }); // nothing answers: start the tunnel
  const old = Bun.serve({ ...(port === undefined ? {} : { port }), hostname: "127.0.0.1", fetch: () => new Response("{}") }); // the started tunnel answers
  try {
    await ensure({ pcSsh: "a@pc-one" });
    const before = { spawned: [...spawned], kills };
    await ensure({ pcSsh: "b@pc-two" });
    expect({ before, after: { spawned, kills, key: tunnel.key } }).toEqual({
      before: { spawned: [`${port}:127.0.0.1:9222 a@pc-one`], kills: 0 },
      after: { spawned: [`${port}:127.0.0.1:9222 a@pc-one`], kills: 1, key: undefined },
    });
  } finally {
    old.stop(true);
  }
});

test("keep.ts takes DORI_VPN_KEEP_CONFIG from dori.env (DORI_ENV_FILE) like the other setups", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vpn-keep-env-"));
  writeFileSync(join(dir, "dori.env"), `DORI_VPN_KEEP_CONFIG=${join(dir, "from-env-file.json")}\n`);
  const env: Record<string, string | undefined> = { ...process.env, DORI_ENV_FILE: join(dir, "dori.env") };
  delete env["DORI_VPN_KEEP_CONFIG"];
  const p = Bun.spawn([process.execPath, KEEP, "--once"], { env: env as Record<string, string>, stdout: "pipe", stderr: "pipe" });
  const [out, code] = await Promise.all([new Response(p.stdout).text(), p.exited]);
  expect({ code, off: out.includes(`VPN_KEEP_OFF ${join(dir, "from-env-file.json")} (no config file)`) }).toEqual({ code: 0, off: true });
});

test("MOTP is RFC 6238 TOTP-SHA256 with 6 digits", () => {
  const secret = Buffer.from("12345678901234567890123456789012").toString("hex");
  expect(totp(secret, 59_000)).toBe("119246");
  expect(totp(secret, 1111111109_000)).toBe("084774");
});

const MON_10_KST = new Date("2026-11-02T01:00:00Z");
// state: one answer for every check (a link check after a round too), or answers in turn (the last one repeats); no login here reaches the login button (sent is false), so no round is a stop
const deps = (state: VpnState | VpnState[], logins: string[], over: Partial<KeepDeps> = {}) => {
  const calls: string[] = [];
  const states = Array.isArray(state) ? [...state] : [state];
  const d: KeepDeps = {
    paused: async () => false,
    state: async () => { calls.push("state"); return (states.length > 1 ? states.shift() : states[0]) ?? "DOWN"; },
    link: async (since) => { calls.push("link"); const up = ((states.length > 1 ? states.shift() : states[0]) ?? "DOWN") === "UP"; return up ? { up, at: since + 1000 } : { up, why: "no Completed start after the last stop" }; },
    wait: async () => { calls.push("wait"); }, ensureAgents: async (mode) => { calls.push(mode ?? "agents"); },
    login: async () => { const r = logins.shift() ?? "FAIL"; calls.push(`login:${r}`); if (r.startsWith("throw")) throw new Error(r); return r; },
    restartAgent: async () => { calls.push("restart"); }, restartEdge: async () => { calls.push("restartEdge"); }, sent: () => false, stop: async (why) => { calls.push(`stop:${why}`); },
    log: (line) => calls.push(`log:${line}`),
    ...over,
  };
  return { d, calls };
};

test.skipIf(process.platform !== "linux")("vault keepRun publishes only a verified in-window round under lock", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vault-round-")), lock = join(dir, "edge.lock"), ready = join(dir, "ready");
  const cfg = join(dir, "config");
  writeFileSync(cfg, JSON.stringify({ ...BASE, maxFails: 1 }));
  try {
    for (const mode of ["healthy", "failed", "stopped", "outside", "contended", "missing"] as const) {
      const fake = deps(mode === "healthy" ? "UP" : "DOWN", ["FAIL"], { sent: () => mode === "stopped" });
      const seen: { hadPermit: boolean; hadLock: boolean }[] = [];
      const pause = mode === "contended" ? tryEdgeLock(lock, true) : undefined;
      writeFileSync(ready, "old");
      try {
        const rc = await keepRun(cfg, { once: true, vaultRound: { lock: mode === "missing" ? join(dir, "missing", "lock") : lock, ready },
          makeDeps: () => ({ ...fake.d, state: async () => {
            const competing = tryEdgeLock(lock);
            seen.push({ hadPermit: existsSync(ready), hadLock: !competing });
            competing?.();
            return fake.d.state();
          } }), print: () => {}, sleep: async () => {}, now: () => mode === "outside" ? new Date("2026-11-02T11:00:00Z") : MON_10_KST });
        expect(rc).toBe(mode === "missing" ? 2 : 0);
        expect(fake.calls.includes("log:VPN_KEEP_LOCK_UNAVAILABLE")).toBe(mode === "missing");
        const ran = mode === "healthy" || mode === "failed" || mode === "stopped";
        expect(seen).toEqual(ran ? [{ hadPermit: false, hadLock: true }] : []);
        if (mode === "healthy") expect(readFileSync(ready, "utf8")).toBe(String(process.pid));
        else if (mode === "contended" || mode === "missing") expect(readFileSync(ready, "utf8")).toBe("old");
        else expect(existsSync(ready)).toBe(false);
        if (mode === "stopped") expect(fake.calls).toContain("stop:RELOGIN FAIL");
        if (mode === "failed") expect(fake.calls.some(c => c.startsWith("log:GIVEUP"))).toBe(true);
      } finally { pause?.(); }
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("an up VPN, a pause file or the time outside the window does nothing but wait the interval", async () => {
  const o = options();
  const up = deps("UP", []);
  expect(await keepTick(o, { fails: 0 }, up.d, MON_10_KST)).toBe(60000);
  expect(up.calls).toEqual(["state"]);
  const paused = deps("DOWN", ["OK"], { paused: async () => true });
  expect(await keepTick(o, { fails: 0 }, paused.d, MON_10_KST)).toBe(60000);
  expect(paused.calls).toEqual([]);
  const evening = deps("DOWN", ["OK"]);
  expect(await keepTick(o, { fails: 0 }, evening.d, new Date("2026-11-02T11:00:00Z"))).toBe(60000);
  expect(evening.calls).toEqual([]);
});

test("failed state probes log one unreachable episode, preserve the failed-round budget, and resume on usable evidence", async () => {
  const o = options();
  const s = { fails: 0 };
  const up = "L|Initialization Sequence Completed\n1";
  const replies = [
    { code: 0, out: " \r\n", err: "" },
    { code: 255, out: "L|SIGTERM\n0", err: "fake SSH disconnect" },
    { code: 124, out: "", err: "fake timeout" },
    new Error("fake runner rejection"),
    { code: 0, out: up, err: "" },
    { code: 0, out: "", err: "" },
    { code: 0, out: "L|SIGTERM\n0", err: "" },
  ];
  const real = realDeps(o, async () => {
    const reply = replies.shift();
    if (!reply || reply instanceof Error) throw reply ?? new Error("unexpected probe");
    return reply;
  });
  const r = deps("UP", ["OK"], {
    state: real.state,
    link: async (since) => ({ up: true, at: since }),
  });
  for (let i = 0; i < 4; i++) {
    expect(await keepTick(o, s, r.d, MON_10_KST)).toBe(o.intervalMs);
    expect(s.fails).toBe(0);
  }
  expect(r.calls).toEqual(["log:PC_UNREACHABLE"]); // four unreachable rounds: no GIVEUP, no recovery
  r.calls.length = 0;
  await keepTick(o, s, r.d, MON_10_KST);
  expect(r.calls).toEqual(["log:PC_REACHABLE"]);
  expect(s.fails).toBe(0);
  r.calls.length = 0;
  await keepTick(o, s, r.d, MON_10_KST);
  await keepTick(o, s, r.d, MON_10_KST);
  expect(r.calls).toEqual([
    "log:PC_UNREACHABLE", "log:PC_REACHABLE", "log:DOWN", "existing-edge",
    "login:OK", "wait", "log:RELOGIN_DIRECT OK", "log:RELOGIN OK",
  ]);
});

test("an unreachable link probe after submission stops without retrying, even when the portal says OK", async () => {
  const o = options();
  for (const reply of [
    { code: 0, out: "", err: "" },
    { code: 255, out: "C|2026-11-02 01:00:05 Initialization Sequence Completed\n0\nT|True", err: "fake SSH disconnect" },
    { code: 124, out: "", err: "fake timeout" },
  ]) {
    for (const result of ["FAIL", "OK"]) {
      const s = { fails: o.maxFails - 1 };
      let probes = 0;
      const { link } = realDeps(o, async () => { probes++; return reply; });
      const r = deps("DOWN", [result], { link, sent: () => true });
      expect(await keepTick(o, s, r.d, MON_10_KST)).toBe(o.intervalMs);
      expect(probes).toBe(1);
      expect(s.fails).toBe(0);
      const reason = `RELOGIN ${result === "OK" ? "ERR portal OK" : "FAIL"} (PC unreachable during link verification)`;
      expect(r.calls).toEqual(["state", "log:DOWN", "existing-edge", `login:${result}`, "wait", "log:RELOGIN_DIRECT FAIL", `log:${reason}`, `stop:${reason}`, `log:STOP the account was sent and the VPN did not come up; no login until ${o.pauseFile} is removed`]);
    }
  }
});

test("three attempted recoveries with unreachable link verification rest without pausing", async () => {
  const o = options();
  for (const attempts of [
    ["ERR no login form", "ERR no login form"],
    ["no login page", "no login page", "no login page"],
  ]) {
    const s = { fails: 0 };
    const waits = [];
    const calls: string[] = [];
    for (let i = 0; i < 3; i++) {
      const r = deps("DOWN", [...attempts], {
        link: async () => ({ up: false, unreachable: true }),
      });
      waits.push(await keepTick(o, s, r.d, MON_10_KST));
      calls.push(...r.calls);
    }
    expect(waits).toEqual([o.intervalMs, o.intervalMs, o.restMs]);
    expect(s.fails).toBe(0);
    expect(calls.filter((call) => call === "log:RELOGIN ERR PC unreachable during link verification")).toHaveLength(3);
    expect(calls.filter((call) => call.startsWith("log:GIVEUP "))).toHaveLength(1);
    expect(calls.some((call) => /PC_UNREACHABLE|^stop:/.test(call))).toBe(false);
  }
});

test("a down VPN first uses existing Edge and a verified direct login skips both restarts", async () => {
  const o = options();
  const ok = deps(["DOWN", "DOWN", "UP"], ["OK"]);
  const s = { fails: 2 };
  expect(await keepTick(o, s, ok.d, MON_10_KST)).toBe(60000);
  expect(ok.calls).toEqual(["state", "log:DOWN", "existing-edge", "login:OK", "wait", "link", "wait", "link", "log:RELOGIN_DIRECT OK", "log:RELOGIN OK"]);
  expect(s.fails).toBe(0);
});

test("a stuck agent check falls back to one agent restart then one Edge restart", async () => {
  const stuck = deps(["DOWN", "UP"], ["no login page", "no login page", "OK"]);
  await keepTick(options(), { fails: 0 }, stuck.d, MON_10_KST);
  expect(stuck.calls).toEqual([
    "state", "log:DOWN", "existing-edge", "login:no login page", "log:RELOGIN_DIRECT FAIL",
    "log:AGENT_RESTART", "restart", "after-agent-restart", "login:no login page",
    "log:VPN_EDGE_RESTART", "restartEdge", "login:OK", "wait", "link", "log:RELOGIN OK",
  ]);
});

test("a direct login that finds no login page in a throttled Edge says EDGE_THROTTLED once per keeper run, then recovers as before", async () => {
  const s = { fails: 0 };
  const calls: string[] = [];
  for (let i = 0; i < 2; i++) {
    const r = deps(["DOWN", "UP"], ["no login page", "no login page", "OK"], { edgeThrottled: async () => true });
    await keepTick(options(), s, r.d, MON_10_KST);
    calls.push(...r.calls);
  }
  expect(calls.filter((c) => c === "log:EDGE_THROTTLED")).toHaveLength(1);
  let asked = 0;
  const once = { fails: 0 };
  for (let i = 0; i < 2; i++) await keepTick(options(), once, deps(["DOWN", "UP"], ["no login page", "OK"], { edgeThrottled: async () => { asked++; throw new Error("ssh"); } }).d, MON_10_KST);
  expect(asked).toBe(1);
  expect(calls.slice(0, 7)).toEqual(["state", "log:DOWN", "existing-edge", "login:no login page", "log:RELOGIN_DIRECT FAIL", "log:EDGE_THROTTLED", "log:AGENT_RESTART"]);
  const fine = deps(["DOWN", "UP"], ["no login page", "OK"], { edgeThrottled: async () => false });
  await keepTick(options(), { fails: 0 }, fine.d, MON_10_KST);
  expect(fine.calls).not.toContain("log:EDGE_THROTTLED");
});

// What the PC answers for the agent: is SecuwayUPort running, and the body its local port gives the portal's own check
// (2026-12-11 09:19 KST, a freshly started agent: checkdriver "1").
const READY = 'P|True\r\nB|sslcallback({"check":[{"version":"20250131","checkdriver":"1"}]})\r\n';

test("the agent is ready only when its local port gives the portal's check checkdriver 1", () => {
  expect([
    agentFrom(READY),
    agentFrom('P|True\r\nB|sslcallback({"check":[{"version":"20250131","checkdriver":"0"}]})\r\n'),
    agentFrom("P|True\r\nB|\r\n"),
    agentFrom("P|False\r\nB|\r\n"),
    agentFrom(""),
    agentFrom("warning line\nP|True\nB|sslcallback({\"check\":[{\"checkdriver\":\"1\"}]})\r"),
    agentFrom("P|True\r\n"),
  ]).toEqual(["ready", "not ready", "no answer", "gone", "unreachable", "ready", "no answer"]);
});

// A fake PC for restartAgent: each Start-ScheduledTask launches an agent that answers `lives` in turn (true: ready from
// the next look; false: it crashes on start as SecuwayUPort did at 09:06 and 09:11 KST on 2026-12-11, c0000005).
// answer: what a started agent's look gives ("ready", "not ready": running with checkdriver 0, "gone": crashed);
// unreachable: every look after the first fails as an ssh that cannot reach the PC
const agentPc = (lives: ("ready" | "not ready" | "gone")[], unreachable = false, crashAtLook = 0) => {
  const pc = { starts: 0, now: "gone" as string, looks: 0 };
  const runner = async (argv: readonly string[]) => {
    const ps = Buffer.from(argv.at(-1) ?? "", "base64").toString("utf16le");
    if (ps.includes("Stop-Process -Name SecuwayUPort")) pc.now = "gone";
    if (ps.includes("Start-ScheduledTask")) pc.now = lives[pc.starts++] ?? "gone";
    if (ps.includes("127.0.0.1:34028")) {
      pc.looks++;
      if (crashAtLook && pc.looks === crashAtLook + 1 && pc.starts === 1) pc.now = "gone";
      if (unreachable && pc.looks > 1) return { code: 255, out: "", err: "fake ssh: no route to host" };
      const out = pc.now === "ready" ? READY : pc.now === "not ready" ? 'P|True\r\nB|sslcallback({"check":[{"checkdriver":"0"}]})\r\n' : "P|False\r\nB|\r\n";
      return { code: 0, out, err: "" };
    }
    return { code: 0, out: "", err: "" };
  };
  return { pc, runner };
};

const restartWith = async (pc: ReturnType<typeof agentPc>) => {
  const said = spyOn(console, "log").mockImplementation(() => {});
  try {
    await realDeps(options(), pc.runner, { now: () => 0, sleep: async () => {} }).restartAgent();
    return { starts: pc.pc.starts, looks: pc.pc.looks, logs: said.mock.calls.map((c) => String(c[0]).split(" ").slice(1).join(" ")) };
  } finally { said.mockRestore(); }
};

test("an agent that is gone on two looks in a row is started again, three starts at most; the restart ends once it is ready", async () => {
  expect(await restartWith(agentPc(["gone", "ready"]))).toEqual({ starts: 2, looks: 3, logs: ["AGENT_START_AGAIN 2"] });
  expect(await restartWith(agentPc(["gone", "gone", "gone", "gone"]))).toEqual({ starts: 3, looks: 6, logs: ["AGENT_START_AGAIN 2", "AGENT_START_AGAIN 3"] });
  // gone only on the last two looks: the start there still gets one look after it
  expect(await restartWith(agentPc(["not ready"], false, 10))).toEqual({ starts: 2, looks: 13, logs: ["AGENT_START_AGAIN 2"] });
});

test("an agent that runs but is not ready is waited for, never started again, for the twelve looks", async () => {
  expect(await restartWith(agentPc(["not ready"]))).toEqual({ starts: 1, looks: 12, logs: [] });
});

test("a PC that cannot be reached ends the agent restart at that look instead of trying every look", async () => {
  expect(await restartWith(agentPc(["not ready"], true))).toEqual({ starts: 1, looks: 2, logs: [] });
});

test("NOLOG still starts missing processes before the first login", async () => {
  const stuck = deps(["NOLOG", "UP"], ["no login page", "OK"]);
  await keepTick(options(), { fails: 0 }, stuck.d, MON_10_KST);
  expect(stuck.calls).toEqual(["state", "log:NOLOG", "agents", "login:no login page", "log:AGENT_RESTART", "restart", "login:OK", "wait", "link", "log:RELOGIN OK"]);
});

test("three failed rounds in a row rest 15 minutes and start counting again; a login that throws is a failed round; an up VPN ends the run", async () => {
  const o = options();
  const s = { fails: 0 };
  const waits: number[] = [];
  const logs: string[] = [];
  for (const pair of [["FAIL x", "FAIL y"], ["throw tunnel", "FAIL z"], ["no cert", "FAIL w"], ["FAIL v", "FAIL u"]]) {
    const r = deps("DOWN", [...pair]);
    waits.push(await keepTick(o, s, r.d, MON_10_KST));
    expect(r.calls.filter((c) => c.startsWith("login:"))).toEqual(pair.map((result) => `login:${result}`));
    expect(r.calls).toContain("agents");
    expect(r.calls).not.toContain("restart");
    expect(r.calls).not.toContain("restartEdge");
    logs.push(...r.calls.filter((c) => c.startsWith("log:RELOGIN ") || c.startsWith("log:GIVEUP")));
  }
  expect(waits).toEqual([60000, 60000, 900000, 60000]);
  await keepTick(o, s, deps("UP", []).d, MON_10_KST);
  expect(s.fails).toBe(0); // an up VPN in between: the next failure is the first of a new run
  s.fails = 2;
  await keepTick(o, s, deps("UP", []).d, MON_10_KST);
  expect(await keepTick(o, s, deps("DOWN", ["FAIL a", "FAIL b"]).d, MON_10_KST)).toBe(60000);
  expect(logs).toEqual(["log:RELOGIN FAIL", "log:RELOGIN FAIL", "log:RELOGIN FAIL", "log:GIVEUP after 3 fails, resting 15 min", "log:RELOGIN FAIL"]);
  expect(s.fails).toBe(1);
});

test("a portal login whose tunnel never comes up within 30 s is a failed round, so three of them still rest", async () => {
  const o = options();
  const s = { fails: 0 };
  const waits: number[] = [];
  let r = deps("DOWN", []);
  for (let i = 0; i < 3; i++) {
    r = deps("DOWN", ["OK"]);
    waits.push(await keepTick(o, s, r.d, MON_10_KST));
  }
  expect(waits).toEqual([60000, 60000, 900000]);
  expect(r.calls.filter((c) => c === "wait").length).toBe(6);
  expect(r.calls).not.toContain("restart");
  expect(r.calls.filter((c) => c.startsWith("log:RELOGIN") || c.startsWith("log:GIVEUP"))).toEqual(["log:RELOGIN_DIRECT FAIL", "log:RELOGIN OK portal, VPN still down after 30 s (no Completed start after the last stop)", "log:GIVEUP after 3 fails, resting 15 min"]);
});

test("failed direct login after submission stops without retry, redacts portal text, and stays paused", async () => {
  for (const writable of [true, false]) {
    let paused = false;
    const s = { fails: 2 };
    const r = deps("DOWN", ["FAIL dialog-echo"], {
      sent: () => true,
      paused: async () => paused,
      stop: async (why) => {
        expect(why).toBe("RELOGIN FAIL");
        if (!writable) throw new Error("test pause write failure");
        paused = true;
      },
    });
    await keepTick(options(), s, r.d, MON_10_KST);
    expect(r.calls.filter((c) => c.startsWith("login:"))).toHaveLength(1);
    expect(r.calls.filter((c) => c.startsWith("log:")).join("\n")).not.toContain("dialog-echo");
    expect(r.calls.some((c) => c.startsWith(writable ? "log:STOP " : "log:STOP_NOT_SAVED "))).toBe(true);
    expect(r.calls).not.toContain("restart");
    expect(s.fails).toBe(0);
    const after = deps("DOWN", ["OK"], { paused: async () => paused });
    await keepTick(options(), s, after.d, MON_10_KST);
    expect(after.calls).toEqual([]);
  }
});

test("a pause raised during the direct attempt prevents fallback", async () => {
  let paused = false;
  const r = deps("DOWN", [], {
    paused: async () => paused,
    login: async () => { paused = true; return "no login page"; },
  });
  await keepTick(options(), { fails: 0 }, r.d, MON_10_KST);
  expect(r.calls).toContain("log:RELOGIN_DIRECT FAIL");
  expect(r.calls).not.toContain("restart");
});

// A scripted Secuway portal behind a fake CDP: frames move on after the login and the OTP send buttons are clicked.
type Page = { otpChoice?: boolean; focus?: Record<string, boolean>; throwOn?: string; holds?: Record<string, number>; noOtpField?: boolean; navError?: string; protocolError?: string; stuckAgentCheck?: boolean };
const fakePortal = (page: Page = {}) => {
  const typed: string[] = [];
  const clicked: string[] = [];
  let stage: "login" | "cert" | "done" = "login";
  let focused = "";
  const value: Record<string, number> = {};
  const frame = (url: string) => ({ frame: { id: "top", url: "https://vpn.example.com/" }, childFrames: [{ frame: { id: "f", url } }] });
  const send = async (method: string, params: Record<string, unknown> = {}): Promise<unknown> => {
    if (page.protocolError === method) throw new Error(`${method}: protocol error`);
    if (method === "Page.navigate") return { result: page.navError ? { errorText: page.navError } : { frameId: "top" } };
    if (method === "Page.getFrameTree") return { result: { frameTree: frame(page.stuckAgentCheck ? "https://vpn.example.com/activexloading" : stage === "login" ? "https://vpn.example.com/login.jsp" : stage === "cert" ? "https://vpn.example.com/flag3_cert.jsp" : "https://vpn.example.com/bookmark.jsp") } };
    if (method === "Page.createIsolatedWorld") return { result: { executionContextId: 7 } };
    if (method === "Input.insertText") { typed.push(`${focused}=${params["text"]}`); value[focused] = page.holds?.[focused] ?? String(params["text"]).length; return { result: {} }; }
    if (method !== "Runtime.evaluate") return { result: {} };
    const x = String(params["expression"]);
    const name = /\[name=(\w+)\]/.exec(x)?.[1] ?? "";
    if (page.throwOn && x.includes(`[name=${page.throwOn}]`)) return { result: { result: { type: "object" }, exceptionDetails: { text: "Uncaught", exception: { description: "TypeError: e is null" } } } };
    const val = (v: unknown) => ({ result: { result: { type: typeof v, value: v } } });
    if (x.includes("readyState")) return val("ready"); if (x.includes("vxs")) return val(page.otpChoice ?? true);
    if (x.startsWith("!!")) return val(!page.noOtpField);
    if (x.includes("e.focus()")) { const ok = page.focus?.[name] ?? true; if (ok) focused = name; return val(ok); }
    if (x.includes("e.value.length")) return val(focused === name ? value[name] ?? 0 : -1);
    if (x.includes("go(")) { clicked.push("login"); stage = "cert"; return val(true); }
    if (x.includes("전송")) { clicked.push("otp"); stage = "done"; return val(true); }
    return val(undefined);
  };
  const V: Cdp = { send, dialogs: [], close: () => {} };
  return { V, typed, clicked };
};
const instant = { now: () => 15_000, sleep: async () => {} };
const flow = (page: Page) => {
  const p = fakePortal(page);
  const run = loginFlow(p.V, "https://vpn.example.com/", async () => ["the-id", "the-pw"], () => "123456", instant).catch((e: Error) => `THROW ${e.message}`);
  return run.then((r) => ({ r, typed: p.typed, clicked: p.clicked }));
};

test("the login flow types the account and the MOTP code each into its own focused field and ends OK at the bookmark page", async () => {
  expect(await flow({})).toEqual({ r: "OK", typed: ["userid=the-id", "userpw=the-pw", "usersms=123456"], clicked: ["login", "otp"] });
});

test("a stuck agent check gives up sooner on the direct path without reading credentials", async () => {
  for (const [direct, limit] of [[true, 16_000], [false, 90_000]] as const) {
    const p = fakePortal({ stuckAgentCheck: true });
    let elapsed = 0;
    const clock = { ...instant, sleep: async (ms: number) => { elapsed += ms; } };
    const unexpected = (): never => { throw new Error("credentials must not be read on the agent check page"); };
    expect(await loginFlow(p.V, "https://vpn.example.com/", unexpected, unexpected, clock, undefined, direct)).toBe("no login page");
    expect(elapsed).toBe(limit);
    expect(p.typed).toEqual([]);
  }
});

test("a field that is missing, not focused, throws in the page or does not hold the text gets no secret and stops the login", async () => {
  expect(await flow({ otpChoice: false })).toEqual({ r: "THROW OTP login choice not found or not chosen", typed: [], clicked: [] });
  expect(await flow({ focus: { userpw: false } })).toEqual({ r: "THROW userpw field not found or not focused", typed: ["userid=the-id"], clicked: [] });
  expect(await flow({ throwOn: "userid" })).toEqual({ r: "THROW page script failed: TypeError: e is null", typed: [], clicked: [] });
  expect(await flow({ holds: { userpw: 3 } })).toEqual({ r: "THROW userpw field holds other text than was typed", typed: ["userid=the-id", "userpw=the-pw"], clicked: [] });
  expect(await flow({ focus: { usersms: false } })).toEqual({ r: "THROW usersms field not found or not focused", typed: ["userid=the-id", "userpw=the-pw"], clicked: ["login"] });
  expect(await flow({ noOtpField: true })).toEqual({ r: "no otp field", typed: ["userid=the-id", "userpw=the-pw"], clicked: ["login"] });
});

test("a navigation error or a CDP protocol error fails the login before anything is typed", async () => {
  expect(await flow({ navError: "net::ERR_NAME_NOT_RESOLVED" })).toEqual({ r: "THROW navigate: net::ERR_NAME_NOT_RESOLVED", typed: [], clicked: [] });
  expect(await flow({ protocolError: "Page.createIsolatedWorld" })).toEqual({ r: "THROW Page.createIsolatedWorld: protocol error", typed: [], clicked: [] });
});

test("typeInto sends no text when the page script throws", async () => {
  const sent: string[] = [];
  const send = async (method: string) => { sent.push(method); return { result: { result: { type: "object" }, exceptionDetails: { text: "Uncaught" } } }; };
  await expect(typeInto(send, 1, "userpw", "x")).rejects.toThrow("page script failed: Uncaught");
  expect(sent).toEqual(["Runtime.evaluate"]);
});

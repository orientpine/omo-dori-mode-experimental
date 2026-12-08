import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

// the tool and its wrapper live in setups/agy (README.md there); the fake agy below stands in for the real one
const TOOL = join(import.meta.dir, "../../setups/agy/dori-agy");
let dir = "";
let state = "";
let fakeDir = "";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "dori-agy-test-"));
  state = join(dir, "state");
  fakeDir = join(dir, "fake");
  Bun.spawnSync(["mkdir", "-p", fakeDir]);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

// The tool hands agy a fixed environment, so the fake's behaviour is written into the script itself.
const fake = (opts: { sleep?: number; mode?: "ok" | "ban" | "error" | "empty" | "quota"; child?: boolean; geminiLeft?: string } = {}): string => {
  const path = join(dir, "agy");
  const answer = `printf '%s\\n' '{"event":"init","conversation_id":"c-1","init":{}}' '{"event":"result","result":{"conversation_id":"c-1","status":"SUCCESS","response":"ANSWER-SECRET-42\\n","usage":{"total_tokens":42}}}'`;
  const ban = `printf '%s\\n' '{"event":"result","result":{"conversation_id":"","status":"ERROR","error":"403 This service has been disabled in this account for violation of Terms of Service."}}'; exit 1`;
  const error = `printf '%s\\n' '{"event":"result","result":{"conversation_id":"","status":"ERROR","error":"internal error"}}'; exit 1`;
  const quota = `printf '%s\\n' '{"event":"result","result":{"conversation_id":"","status":"ERROR","error":"429 RESOURCE_EXHAUSTED: You have exhausted your capacity on this model."}}'; exit 1`;
  const usage = `printf '%s\\n' '{"status":"SUCCESS","response":"Gemini Models\\tWeekly Limit Remaining\\t${opts.geminiLeft ?? "50%"}\\t2026-12-12T22:22:15Z\\nGemini Models\\tFive Hour Limit Remaining\\t90%\\t2026-12-08T02:31:49Z\\n"}'; touch "$D/usage.$$"; exit 0`;
  // 2026-11-26 82af13ee: the model asked for a tool, print mode soft-denied it and the turn ended with no text
  const empty = `printf '%s\\n' '{"event":"result","result":{"conversation_id":"c-2","status":"SUCCESS","response":"","usage":{"total_tokens":13761}}}'`;
  writeFileSync(path, `#!/bin/bash
D=${fakeDir}
if [ "$1" = usage ]; then ${usage}; fi
printf '%s\\n' "$@" > "$D/argv.$$"
env > "$D/env.$$"
cat > "$D/stdin.$$"
echo $$ > "$D/pid"
date +%s%N >> "$D/start"
touch "$D/started"
${opts.child ? `sleep 300 & echo $! > "$D/childpid"` : ""}
${opts.sleep ? `sleep ${opts.sleep}` : ""}
date +%s%N >> "$D/end"
${opts.mode === "ban" ? ban : opts.mode === "error" ? error : opts.mode === "quota" ? quota : opts.mode === "empty" ? empty : answer}
`);
  chmodSync(path, 0o755);
  return path;
};

const promptFile = (text = "PROMPT-SECRET-7 please answer"): string => {
  const p = join(dir, `ask-${crypto.randomUUID()}.txt`);
  writeFileSync(p, text);
  return p;
};

const ask = (file = promptFile(), data = "public"): string[] => ["-f", file, "--data", data];

const run = (bin: string, args: string[], extra: Record<string, string> = {}) =>
  Bun.spawn([TOOL, ...args], { env: { ...process.env, DORI_AGY_BIN: bin, DORI_AGY_STATE: state, ANTHROPIC_API_KEY: "LEAK-CANARY", ...extra }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });

const finish = async (p: ReturnType<typeof run>) => ({ code: await p.exited, out: await new Response(p.stdout).text(), err: await new Response(p.stderr).text() });

const calls = (): number => readdirSync(fakeDir).filter((f) => f.startsWith("argv.") && !existsSync(join(fakeDir, f.replace("argv.", "usage.")))).length;

const waitFor = (file: string, ms = 10_000): Promise<void> => new Promise((resolve, reject) => {
  if (existsSync(file)) return resolve();
  const w = watch(fakeDir, () => { if (existsSync(file)) { w.close(); clearTimeout(t); resolve(); } });
  const t = setTimeout(() => { w.close(); reject(new Error(`${file} did not appear`)); }, ms);
});

const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };

test("answer goes to stdout; prompt goes on stdin only; log, stderr and argv hold neither", async () => {
  const r = await finish(run(fake(), ask()));
  expect(r.code).toBe(0);
  expect(r.out).toBe("ANSWER-SECRET-42\n");
  expect(r.err).toContain("DORI_AGY_OK conversation=c-1");
  const log = readFileSync(join(state, "calls.jsonl"), "utf8");
  for (const leak of ["PROMPT-SECRET", "ANSWER-SECRET"]) {
    expect(log).not.toContain(leak);
    expect(r.err).not.toContain(leak);
  }
  const [argvFile] = readdirSync(fakeDir).filter((f) => f.startsWith("argv."));
  const argv = readFileSync(join(fakeDir, argvFile!), "utf8");
  expect(argv).not.toContain("PROMPT-SECRET");
  expect(argv).not.toContain("dangerously-skip-permissions");
  expect(argv).toContain("--mode\nplan\n");
  expect(readFileSync(join(fakeDir, argvFile!.replace("argv.", "stdin.")), "utf8")).toContain("PROMPT-SECRET-7");
  const childEnv = readFileSync(join(fakeDir, argvFile!.replace("argv.", "env.")), "utf8");
  expect(childEnv).not.toContain("LEAK-CANARY");
  expect(childEnv).toContain("AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1\n");
});

test("two calls at once run one after the other", async () => {
  const bin = fake({ sleep: 1 });
  const [a, b] = await Promise.all([finish(run(bin, ask())), finish(run(bin, ask()))]);
  expect([a.code, b.code]).toEqual([0, 0]);
  const starts = readFileSync(join(fakeDir, "start"), "utf8").trim().split("\n").map(BigInt);
  const ends = readFileSync(join(fakeDir, "end"), "utf8").trim().split("\n").map(BigInt);
  expect(starts[1]! >= ends[0]!).toBe(true);
});

test("with no lock wait, a second call while one runs is refused as busy and never reaches agy", async () => {
  const bin = fake({ sleep: 3 });
  const first = run(bin, ask(), { DORI_AGY_LOCK_WAIT: "0" });
  await waitFor(join(fakeDir, "started"));
  const second = await finish(run(bin, ask(), { DORI_AGY_LOCK_WAIT: "0" }));
  expect(second.code).toBe(75);
  expect((await finish(first)).code).toBe(0);
  expect(calls()).toBe(1);
});

test("there is no count cap: 21 calls in one day all reach agy", async () => {
  const bin = fake();
  for (let i = 0; i < 21; i++) expect((await finish(run(bin, ask()))).code).toBe(0);
  expect(calls()).toBe(21);
});

test("a call over its time cap is killed with everything it started", async () => {
  const r = await finish(run(fake({ sleep: 300, child: true }), [...ask(), "--timeout", "1"]));
  expect(r.code).toBe(5);
  expect(r.err).toContain("DORI_AGY_TIMEOUT");
  expect(alive(Number(readFileSync(join(fakeDir, "pid"), "utf8")))).toBe(false);
  expect(alive(Number(readFileSync(join(fakeDir, "childpid"), "utf8")))).toBe(false);
});

test("--timeout cannot raise the per-call cap", async () => {
  const r = await finish(run(fake({ sleep: 300 }), [...ask(), "--timeout", "999"], { DORI_AGY_TIMEOUT_MAX: "1" }));
  expect(r.code).toBe(5);
});

test("a suspension-style refusal halts this and every later call", async () => {
  const banned = await finish(run(fake({ mode: "ban" }), ask()));
  expect(banned.code).toBe(4);
  expect(existsSync(join(state, "HALTED"))).toBe(true);
  const later = await finish(run(fake(), ask()));
  expect(later.code).toBe(4);
  expect(calls()).toBe(1);
});

test("an ordinary agy error is reported without halting", async () => {
  const r = await finish(run(fake({ mode: "error" }), ask()));
  expect(r.code).toBe(6);
  expect(existsSync(join(state, "HALTED"))).toBe(false);
});

test("an empty answer is DORI_AGY_EMPTY with a non-zero exit", async () => {
  const r = await finish(run(fake({ mode: "empty" }), ask()));
  expect(r.code).toBe(7);
  expect(r.out).toBe("");
  expect(r.err).toContain("DORI_AGY_EMPTY conversation=c-2");
  expect(r.err).not.toContain("DORI_AGY_OK");
  expect(existsSync(join(state, "HALTED"))).toBe(false);
});

test("a text-only guard goes before the prompt by default; --raw sends the prompt as it is", async () => {
  const bin = fake();
  const prompt = "PROMPT-SECRET-7 please answer";
  expect((await finish(run(bin, ask(promptFile(prompt))))).code).toBe(0);
  expect((await finish(run(bin, [...ask(promptFile(prompt)), "--raw"]))).code).toBe(0);
  const sent = readdirSync(fakeDir).filter((f) => f.startsWith("stdin.")).map((f) => readFileSync(join(fakeDir, f), "utf8"))
    .map((s) => (JSON.parse(s) as { message: { content: string } }).message.content);
  const guarded = sent.filter((c) => c !== prompt);
  expect(guarded).toHaveLength(1);
  expect(guarded[0]!.endsWith(prompt)).toBe(true);
  expect(sent.filter((c) => c === prompt)).toHaveLength(1);
});

test("a missing prompt file, an empty one, or an unknown flag is a usage error that sends nothing", async () => {
  const bin = fake();
  expect((await finish(run(bin, []))).code).toBe(2);
  expect((await finish(run(bin, ask(promptFile("   \n"))))).code).toBe(2);
  expect((await finish(run(bin, [...ask(), "--dangerously-skip-permissions"]))).code).toBe(2);
  expect((await finish(run(bin, ["-f", promptFile()]))).code).toBe(2);
  expect((await finish(run(bin, ask(promptFile(), "secret")))).code).toBe(2);
  expect(calls()).toBe(0);
});

test("a quota answer stops at once with no retry, and later calls are refused while agy usage shows the quota used up", async () => {
  const stopped = await finish(run(fake({ mode: "quota" }), ask()));
  expect(stopped.code).toBe(8);
  expect(stopped.err).toContain("DORI_AGY_QUOTA");
  expect(calls()).toBe(1);
  expect(existsSync(join(state, "QUOTA_STOP"))).toBe(true);
  expect(existsSync(join(state, "HALTED"))).toBe(false);
  const later = await finish(run(fake({ geminiLeft: "0%" }), ask()));
  expect(later.code).toBe(8);
  expect(later.err).toContain("used up until 2026-12-12T22:22:15Z");
  expect(calls()).toBe(1);
});

test("the quota stop lifts by itself once agy usage shows the quota back", async () => {
  expect((await finish(run(fake({ mode: "quota" }), ask()))).code).toBe(8);
  const back = await finish(run(fake({ geminiLeft: "40%" }), ask()));
  expect(back.code).toBe(0);
  expect(existsSync(join(state, "QUOTA_STOP"))).toBe(false);
  expect(calls()).toBe(2);
});

test("personal and company material is refused before anything is sent, until PRIVATE_OK exists", async () => {
  const bin = fake();
  for (const data of ["personal", "company"]) {
    const r = await finish(run(bin, ask(promptFile(), data)));
    expect(r.code).toBe(9);
    expect(r.err).toContain(`DORI_AGY_PRIVATE --data ${data}`);
    expect(r.err).not.toContain("PROMPT-SECRET");
  }
  expect(calls()).toBe(0);
  writeFileSync(join(state, "PRIVATE_OK"), "owner turned training use off\n");
  expect((await finish(run(bin, ask(promptFile(), "personal")))).code).toBe(0);
  expect(calls()).toBe(1);
});

test("a prompt declared public is still refused when it sits under private/ or holds a resident or mobile number", async () => {
  const bin = fake();
  Bun.spawnSync(["mkdir", "-p", join(dir, "private")]);
  const underPrivate = join(dir, "private", "note.txt");
  writeFileSync(underPrivate, "plain text");
  expect((await finish(run(bin, ask(underPrivate)))).code).toBe(9);
  expect((await finish(run(bin, ask(promptFile("call 010-1234-5678 today"))))).code).toBe(9);
  expect((await finish(run(bin, ask(promptFile("id 900101-1234567"))))).code).toBe(9);
  expect(calls()).toBe(0);
  expect((await finish(run(bin, ask(promptFile("version 2026-12-08, build 1234567"))))).code).toBe(0);
});

// a host where agy was never set up: no DORI_AGY_BIN, a HOME with no agy, a PATH with only bun and the system tools
const bare = (home: string): Record<string, string> => ({ HOME: home, PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, DORI_AGY_STATE: state });
const runBare = (args: string[], home: string) => Bun.spawn([TOOL, ...args], { env: bare(home), stdin: "ignore", stdout: "pipe", stderr: "pipe" });

test("with no agy installed the call says how to connect Antigravity, sends nothing and exits 3", async () => {
  const r = await finish(runBare(ask(), dir));
  expect(r.code).toBe(3);
  expect(r.out).toBe("");
  expect(r.err).toContain("DORI_AGY_NOT_INSTALLED");
  expect(r.err).toContain("setups/agy/README.md");
  expect(r.err).not.toContain("PROMPT-SECRET");
  expect(existsSync(join(state, "calls.jsonl"))).toBe(false);
  const named = await finish(run(join(dir, "no-such-agy"), ask()));
  expect(named.code).toBe(3);
  expect(named.err).toContain("DORI_AGY_BIN=");
});

test("agy where the official installer puts it (~/.local/bin/agy) is found without DORI_AGY_BIN", async () => {
  Bun.spawnSync(["mkdir", "-p", join(dir, ".local/bin")]);
  Bun.spawnSync(["mv", fake(), join(dir, ".local/bin/agy")]);
  const r = await finish(runBare(ask(), dir));
  expect(r.code).toBe(0);
  expect(r.out).toBe("ANSWER-SECRET-42\n");
  expect(calls()).toBe(1);
});

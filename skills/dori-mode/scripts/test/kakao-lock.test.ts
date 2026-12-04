import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cliScript, kakaoOptions, kakaoTick, loadKakaoState, lockedRunner, startKakaoProofSocket } from "../../setups/discord-aoe/kakao-watch.ts";
import { holdAdmission } from "../src/checkpoint-lock.ts";
import type { Runner } from "../src/run.ts";

// kakao.lock without the flock program, which native Windows does not have: the fork's kernel lock (holdAdmission).
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), "kakao-lock-"));
  dirs.push(dir);
  return dir;
};
const held = (lock: string): boolean => {
  const free = holdAdmission(lock, "exclusive");
  free?.();
  return free === undefined;
};

test("a KakaoTalk call waits for kakao.lock while another holder has it, runs holding it, and fails with 124 having run nothing once its time is up", async () => {
  const lock = join(scratch(), "kakao.lock");
  const ran: string[] = [];
  const locked = lockedRunner(lock, async (argv) => {
    ran.push(`${argv.join(" ")} held=${held(lock)}`);
    return { code: 0, out: "ok", err: "" };
  });
  const other = holdAdmission(lock, "exclusive");
  if (!other) throw new Error("the lock was not free");
  expect(await locked(["am", "a"], { timeoutMs: 150 })).toEqual({ code: 124, out: "", err: `${lock} still held by another KakaoTalk call (timeout)` });
  const waiting = locked(["am", "b"], { timeoutMs: 60_000 });
  expect(ran).toEqual([]);
  other();
  expect(await waiting).toEqual({ code: 0, out: "ok", err: "" });
  expect([ran, held(lock)]).toEqual([["am b held=true"], false]);
});

test("every call of a tick (chat list, message list, the one-session mark) runs holding the account's kakao.lock", async () => {
  const dir = scratch();
  const o = kakaoOptions({ DORI_KAKAO_STATE_DIR: dir, DORI_KAKAO_INBOX: join(dir, "inbox.jsonl"), DORI_KAKAO_SELF_ID: "9", AGENT_MESSENGER_CONFIG_DIR: join(dir, "am") });
  writeFileSync(o.rooms, JSON.stringify({ R: { id: "100" } }));
  writeFileSync(o.cursors, JSON.stringify({ "100": "5" }));
  writeFileSync(o.marked, JSON.stringify({ "100": "5" }));
  const calls: string[] = [];
  const runner: Runner = async (argv) => {
    calls.push(`${argv[2]} held=${held(o.lock)}`);
    if (argv[2] === "--mark-read") return { code: 0, out: JSON.stringify({ status: 0, watermark: argv[4] }), err: "" };
    if (argv[2] === "chat") return { code: 0, out: "[]", err: "" };
    return { code: 0, out: JSON.stringify([{ log_id: "6", author_id: 2, message: "new", sent_at: 0 }]), err: "" };
  };
  await kakaoTick(o, loadKakaoState(o), runner, () => 0, () => undefined);
  expect(calls).toEqual(["chat held=true", "message held=true", "--mark-read held=true"]);
  expect(held(o.lock)).toBe(false);
});

test("the SDK is found beside the script an npm .cmd shim on native Windows starts; any other path is the script", () => {
  const dir = scratch();
  const shim = join(dir, "agent-messenger.cmd");
  writeFileSync(shim, '@ECHO off\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\agent-messenger\\dist\\src\\cli.js" %*\r\n');
  expect(cliScript(shim)).toBe(join(dir, "node_modules", "agent-messenger", "dist", "src", "cli.js"));
  expect(cliScript("/usr/lib/node_modules/agent-messenger/dist/src/cli.js")).toBe("/usr/lib/node_modules/agent-messenger/dist/src/cli.js");
});

test("on native Windows the proof socket is off with one KAKAO_PROOF_OFF line and the watcher goes on", () => {
  const lines: string[] = [];
  expect(startKakaoProofSocket("dori-kakao-proof", new Map(), (l) => lines.push(l), "win32")).toBeNull();
  expect(lines).toEqual(["KAKAO_PROOF_OFF win32: no abstract Unix sockets on native Windows"]);
});

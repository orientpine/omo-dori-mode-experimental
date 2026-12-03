import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { orderedReviewers } from "../src/challenge.ts";
import { defaultConfig } from "../src/config.ts";
import { runIntentCheck } from "../src/intent-check.ts";
import type { Lane } from "../src/registry.ts";
import type { Runner } from "../src/run.ts";
import { sessionDirFor } from "../src/session-id.ts";
import { depsFor, fakeClock, fakeRunner, newWorld, withState, type World } from "./fakes.ts";

const T0 = Date.parse("2026-10-10T00:00:00Z");
const at = (min: number): string => new Date(T0 + min * 60_000).toISOString();
const OPUS = "anthropic-subscription/claude-opus-5-5";
const FABLE = "anthropic-subscription/claude-fable-5-1";

let state: ReturnType<typeof withState>;
let world: World;
beforeEach(() => {
  state = withState();
  world = newWorld();
});
afterEach(() => state.done());

test("orderedReviewers puts reviewers.first in front and, with allowSameFamily, keeps the lane's family but not its own model", () => {
  const rev = { models: ["chatgpt-subscription/gpt-6-astra", FABLE, OPUS], first: "chatgpt-subscription/gpt-6.1-sol", allowSameFamily: false };
  expect(orderedReviewers(`${OPUS}:medium`, rev)).toEqual(["chatgpt-subscription/gpt-6.1-sol", "chatgpt-subscription/gpt-6-astra"]);
  expect(orderedReviewers(`${OPUS}:medium`, { ...rev, allowSameFamily: true })).toEqual(["chatgpt-subscription/gpt-6.1-sol", "chatgpt-subscription/gpt-6-astra", FABLE]);
});

test("intent-check on a Claude lane with only Claude reviewers fails without allowSameFamily and asks Claude Fable with it", async () => {
  writeFileSync(join(state.dir, "brief.md"), '# 브리프\n형: "클로드코드로 해"');
  const dir = sessionDirFor(join(state.dir, "sessions"), "/repo");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "2026-10-10T00-00-00-000Z_00000000-0000-0000-0000-000000000000.jsonl");
  const report = { type: "message", timestamp: at(1), message: { role: "assistant", content: [{ type: "toolCall", arguments: { command: 'tmux send-keys -t =lead: -l -- "[REPORT] rl-e7 | milestone | 설정을 바꿈"' } }] } };
  writeFileSync(file, `${JSON.stringify(report)}\n`);
  const asked: string[] = [];
  const base = fakeRunner(world);
  const run: Runner = async (argv, opts) => {
    if (argv[0] !== "omo") return base(argv, opts);
    asked.push(argv[argv.indexOf("--model") + 1] ?? "");
    return { code: 0, out: "VERDICT: OK", err: "" };
  };
  const defaults = defaultConfig("/home/test");
  const lane: Lane = { key: "rl-e7", title: "E7", thread: "none", pane: "w:p1", brief: join(state.dir, "brief.md"), done: "x", cwd: "/repo", openedAt: at(-60), model: OPUS };
  const depsWith = (allowSameFamily: boolean) => ({
    ...depsFor(world, fakeClock(T0 + 10 * 60_000), state.dir, { sessionsDir: join(state.dir, "sessions"), explore: { ...defaults.explore, modelsCommand: [] }, reviewers: { ...defaults.reviewers, models: [FABLE, OPUS], first: "", allowSameFamily } }),
    run,
  });
  const off = depsWith(false);
  await off.registry.write(lane);
  const failed = await runIntentCheck(off, lane, { files: [file] });
  expect(failed.skipped).toStartWith("INTENT_CHECK_FAILED rl-e7");
  expect(asked).toEqual([]);
  const on = depsWith(true);
  const r = await runIntentCheck(on, lane, { files: [file] });
  expect(r.skipped).toBeUndefined();
  expect(asked).toEqual([FABLE]);
  expect(r.lines[0]).toMatch(/^INTENT_CHECK rl-e7 OK .*\[reviewer anthropic-subscription\/claude-fable-5-1 \(anthropic\)\]$/);
});

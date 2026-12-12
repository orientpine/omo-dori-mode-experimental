import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { defaultConfig, loadConfig } from "../src/config.ts";
import type { UpdateFollow } from "../src/config-types.ts";
import { run } from "../src/run.ts";
import { followProblem } from "../src/update-follow.ts";
import { applyUpdate, type UpdateDeps } from "../src/update.ts";
import { withState } from "./fakes.ts";

// A real upstream (bare), a real followed clone and real checks: the fast-forward and the hold are git's own answers.
let state: ReturnType<typeof withState>;
let origin: string;
let clone: string;
let own: string;
let work: string;
let lines: string[];
let alerts: string[];
const pull = { pull: true, dryRun: false };
const git = async (...args: string[]): Promise<string> => {
  const result = await run(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args]);
  if (result.code !== 0) throw new Error(`git ${args.join(" ")}: ${result.err}`);
  return result.out;
};
// Pushes one commit to the upstream; `broken` makes the check below fail on that commit.
const publish = async (name: string, broken = false): Promise<string> => {
  writeFileSync(join(work, name), name);
  if (broken) writeFileSync(join(work, "broken"), "");
  else await run(["rm", "-f", join(work, "broken")]);
  await git("-C", work, "add", "-A");
  await git("-C", work, "commit", "-qm", name);
  await git("-C", work, "push", "-q", "origin", "main");
  return git("-C", work, "rev-parse", "HEAD");
};
const depsWith = (follow: Partial<UpdateFollow>): UpdateDeps => ({
  config: { ...defaultConfig(), stateDir: state.dir, watchLog: join(state.dir, "lanes.log"), update: {
    ...defaultConfig().update, repo: own, alertPane: "lead",
    follow: [{ repo: clone, branch: "main", check: [["sh", "-c", "echo ran >> ../checks.log; test ! -f broken"]], checkTimeoutSec: 30, ...follow }],
  } },
  configPath: join(state.dir, "config.json"), git: run, systemctl: run,
  clock: { now: () => 0, sleep: async () => {} },
  send: async (pane, text) => { alerts.push(`${pane} ${text}`); return true; },
  print: (line) => lines.push(line),
});
// update.repo, this Dori's own clone, is another clone of the same upstream with no services: its pull goes first and
// restarts nothing, as on a host whose own clone and followed clone are separate checkouts.
const settle = async (): Promise<void> => {
  writeFileSync(join(state.dir, "update.json"), JSON.stringify({ applied: await git("-C", own, "rev-parse", "HEAD"), keys: [] }));
};
const checkRuns = (): number => existsSync(join(state.dir, "checks.log")) ? readFileSync(join(state.dir, "checks.log"), "utf8").split("\n").filter(Boolean).length : 0;

beforeEach(async () => {
  state = withState();
  origin = join(state.dir, "origin.git");
  clone = join(state.dir, "clone");
  own = join(state.dir, "own");
  work = join(state.dir, "work");
  lines = [];
  alerts = [];
  await git("init", "-q", "--bare", "-b", "main", origin);
  await git("clone", "-q", origin, work);
  await git("-C", work, "checkout", "-q", "-b", "main");
  await publish("one");
  await git("clone", "-q", origin, clone);
  await git("clone", "-q", origin, own);
  await settle();
});
afterEach(() => state.done());

test("a new upstream commit whose checks pass is fast-forwarded, logged once, and alerts nobody", async () => {
  // Given
  const before = await git("-C", clone, "rev-parse", "HEAD");
  const next = await publish("two");
  // When
  const ok = await applyUpdate(depsWith({}), pull);
  // Then
  expect(ok).toBe(true);
  expect(await git("-C", clone, "rev-parse", "HEAD")).toBe(next);
  expect(lines).toContain(`FOLLOWED ${clone} ${before.slice(0, 7)}..${next.slice(0, 7)} checks=1`);
  expect(alerts).toEqual([]);
  expect(checkRuns()).toBe(1);
  expect(existsSync(join(state.dir, `follow-${clone.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "")}-check`))).toBe(false);
  expect((await git("-C", clone, "worktree", "list")).split("\n")).toHaveLength(1);
});

test("a commit whose check fails leaves the clone where it was, alerts the lead once, and is not checked again", async () => {
  // Given
  const before = await git("-C", clone, "rev-parse", "HEAD");
  const bad = await publish("two", true);
  // When
  const first = await applyUpdate(depsWith({}), pull);
  const second = await applyUpdate(depsWith({}), pull);
  // Then
  expect([first, second]).toEqual([false, false]);
  expect(await git("-C", clone, "rev-parse", "HEAD")).toBe(before);
  expect(alerts).toHaveLength(1);
  expect(alerts[0]).toStartWith(`lead [ALERT] dori update: FOLLOW_HELD ${clone} ${bad.slice(0, 7)} failed 'sh -c`);
  expect(alerts[0]).toEndWith(`(exit 1); ${before.slice(0, 7)} stays`);
  expect(checkRuns()).toBe(1);
  expect(lines.at(-1)).toBe(`FOLLOW_HELD ${clone} ${bad.slice(0, 7)} already failed its checks; ${before.slice(0, 7)} stays`);
});

test("a held alert names the first failing test and holds no backtick or $( that dori send would refuse to type", async () => {
  // Given
  await publish("two");
  const check = ["sh", "-c", "echo 'error: expect(received)'; echo '(fail) the `$(x)` test'; exit 1"];
  // When
  await applyUpdate(depsWith({ check: [check] }), pull);
  // Then
  expect(alerts).toHaveLength(1);
  expect(alerts[0]).toContain("(exit 1: (fail) the '$ (x)' test)");
  expect(alerts[0]).not.toMatch(/`|\$\(/);
});

test("after a held commit, the next upstream commit that passes is followed", async () => {
  // Given
  await publish("two", true);
  await applyUpdate(depsWith({}), pull);
  const fixed = await publish("three");
  // When
  const ok = await applyUpdate(depsWith({}), pull);
  // Then
  expect(ok).toBe(true);
  expect(await git("-C", clone, "rev-parse", "HEAD")).toBe(fixed);
  expect(alerts).toHaveLength(1);
});

test("a check does not see this Dori's DORI_ and HC_ variables", async () => {
  // Given
  process.env["DORI_FOLLOW_TEST_TOKEN"] = "secret";
  await publish("two");
  try {
    // When
    const ok = await applyUpdate(depsWith({ check: [["sh", "-c", "test -z \"$DORI_FOLLOW_TEST_TOKEN\""]] }), pull);
    // Then
    expect(ok).toBe(true);
  } finally {
    delete process.env["DORI_FOLLOW_TEST_TOKEN"];
  }
});

test("a clone off its branch is not fetched or moved, and a run without --pull follows nothing", async () => {
  // Given
  const before = await git("-C", clone, "rev-parse", "HEAD");
  await publish("two");
  await git("-C", clone, "checkout", "-q", "--detach");
  // When
  const detached = await applyUpdate(depsWith({}), pull);
  await git("-C", clone, "checkout", "-q", "main");
  const noPull = await applyUpdate(depsWith({}), { pull: false, dryRun: false });
  // Then
  expect([detached, noPull]).toEqual([true, true]);
  expect(lines).toContain(`FOLLOW_SKIPPED ${clone} off-branch detached: only main is followed`);
  expect(await git("-C", clone, "rev-parse", "HEAD")).toBe(before);
  expect(checkRuns()).toBe(0);
});

test("update.follow entries get their defaults and a home-relative repo, and a bad entry is refused", async () => {
  // Given
  const file = join(state.dir, "config.json");
  writeFileSync(file, JSON.stringify({ update: { repo: "~/own", follow: [{ repo: "~/upstream" }] } }));
  // When
  const config = await loadConfig(file, "/home/ana");
  // Then
  expect(config.update.follow).toEqual([{ repo: "/home/ana/upstream", branch: "main", check: [], checkTimeoutSec: 900 }]);
  expect(followProblem([{ repo: "~/x", check: ["bun run ci"] }])).toBe("update.follow[0].check must be a list of argv lists, e.g. [[\"bun\", \"run\", \"ci\"]]");
  expect(followProblem([{}])).toBe("update.follow[0].repo must be a clone path");
});

import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readHerdrSessions, recordHerdrSession } from "../src/herdr-sessions.ts";
import { laneModel, leadModel, resolveLeadModel, withThinking } from "../src/lane-model.ts";
import { launchLane } from "../src/launch.ts";
import type { Runner } from "../src/run.ts";
import { depsFor, fakeClock, newWorld, type World } from "./fakes.ts";

// A lane runs its lead's model (owner 2026-11-10): launch and handover read the lead's of now from herdr-sessions.json.
let world: World;
let dir: string;
beforeEach(() => {
  world = newWorld();
  dir = mkdtempSync(join(tmpdir(), "lane-model-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const LEAD = "kimi-coding/k3.1-pro:max";
const OPUS = "anthropic-subscription/claude-opus-5-5:medium";
const omo = (patch = {}) => depsFor(world, fakeClock(0), dir, { backend: "herdr", leadPane: "w1:p37", ...patch });
const leadRuns = (model: string) => recordHerdrSession(dir, "w1:p37", { session: "lead-sid", cwd: dir, model, at: new Date(0).toISOString() });

test("the lead's model is the one recorded for its pane, and none while nothing is recorded", () => {
  const { config } = omo();
  expect(leadModel(config)).toBeUndefined();
  leadRuns(LEAD);
  expect(leadModel(config)).toBe(LEAD);
  expect(leadModel({ ...config, leadPane: "w9:p9" })).toBeUndefined();
});

test("a model-less rewrite keeps the current pane's last model and leaves the old lead's record alone", () => {
  recordHerdrSession(dir, "w2:p2", { session: "previous-current", cwd: dir, model: LEAD, at: new Date(0).toISOString() });
  recordHerdrSession(dir, "w1:pA", { session: "old-lead", cwd: dir, model: OPUS, at: new Date(0).toISOString() });
  recordHerdrSession(dir, "w2:p2", { session: "new-current", cwd: dir, at: new Date(1).toISOString() });
  const all = readHerdrSessions(dir);
  expect(all["w2:p2"]?.model).toBe(LEAD);
  expect(all["w1:pA"]?.model).toBe(OPUS);
  recordHerdrSession(dir, "w2:p2", { session: "newer-current", cwd: dir, model: "x/startup", modelFrom: "argv", at: new Date(2).toISOString() });
  expect(readHerdrSessions(dir)["w2:p2"]).toMatchObject({ session: "newer-current", model: LEAD });
  expect(readHerdrSessions(dir)["w2:p2"]?.modelFrom).toBeUndefined();
});

test("a lane's next session takes the lead's model of now; a model chosen now or before wins; with no lead known the lane keeps its own", () => {
  const { config } = omo();
  const lane = { model: "anthropic-subscription/claude-opus-5-5:medium" };
  expect(laneModel(config, lane)).toEqual({ model: lane.model, lead: false });
  leadRuns(LEAD);
  expect(laneModel(config, lane)).toEqual({ model: LEAD, lead: true });
  // the lead moved to another model: the lane follows at its next move
  leadRuns("anthropic-subscription/claude-opus-5-5:medium");
  expect(laneModel(config, { model: LEAD })).toEqual({ model: "anthropic-subscription/claude-opus-5-5:medium", lead: true });
  expect(laneModel(config, { ...lane, modelPinned: true })).toEqual({ model: lane.model, lead: false });
  expect(laneModel(config, lane, "x/own:high")).toEqual({ model: "x/own:high", lead: false });
});

test("launch without --model starts the lane on its lead's model of now and leaves it unpinned; --model pins its own", async () => {
  const brief = join(dir, "brief.md");
  await Bun.write(brief, "# brief\n");
  const deps = omo({ agentCommand: ["omo", "--thinking", "low", "--model", "{model}", "{prompt}"] });
  leadRuns(LEAD);
  let n = 1;
  const run: Runner = async (argv, o) => (argv[1] === "tab" && argv[2] === "create" ? { code: 0, out: JSON.stringify({ result: { root_pane: { pane_id: `w1:p${++n}`, tab_id: `w1:t${n}` } } }), err: "" } : deps.run(argv, o));
  const launch = (key: string, model?: string) => launchLane({ ...deps, run, readGoal: async () => ({ status: "active" }) }, { noThread: "QA", key, title: key, brief, done: "file /x", cwd: "/tmp", ...(model ? { model } : {}) });
  const follow = (await launch("follow")).lane;
  expect(follow.model).toBe(LEAD);
  expect(follow.modelPinned).toBeUndefined();
  // an omo agent gets the level as its own --thinking, over the template's
  expect(world.calls.some((c) => c.join(" ").includes("--model kimi-coding/k3.1-pro --thinking max ") && !c.join(" ").includes("--thinking low"))).toBe(true);
  // the lead moving on while the brief renders (its work thread opens between two renders): the lane runs and records one model
  const moving = await launchLane({ ...deps, run, readGoal: async () => ({ status: "active" }), openThread: async () => {
      leadRuns("anthropic-subscription/claude-opus-5-5:medium");
      return "discord:9";
    } }, { thread: "new", key: "moving", title: "moving", brief, done: "file /x", cwd: "/tmp" });
  expect(moving.lane.model).toBe(LEAD);
  leadRuns(LEAD);
  const own = (await launch("own", "anthropic-subscription/claude-opus-5-5:medium")).lane;
  expect(own).toMatchObject({ model: "anthropic-subscription/claude-opus-5-5:medium", modelPinned: true });
});

test("an omo agent gets the model's level as its own --thinking, over one of the template; a model with no level leaves the argv as it is", () => {
  expect(withThinking(["omo", "--session-id", "s", "--model", LEAD, "do it"], LEAD)).toEqual(["omo", "--session-id", "s", "--model", "kimi-coding/k3.1-pro", "--thinking", "max", "do it"]);
  expect(withThinking(["omo", "--thinking", "low", `--model=${LEAD}`, "--thinking=high", "p"], LEAD)).toEqual(["omo", "--model=kimi-coding/k3.1-pro", "--thinking", "max", "p"]);
  expect(withThinking(["omo", "--thinking", "low", "--model", "p/m", "x"], "p/m")).toEqual(["omo", "--thinking", "low", "--model", "p/m", "x"]);
});

test("a lane with no --model starts on the lead's recorded model; an aoe lead with none recorded keeps defaultModel", async () => {
  const { config, run } = omo();
  leadRuns(OPUS);
  expect(await resolveLeadModel(run, { ...config, defaultModel: LEAD })).toBe(OPUS);
  rmSync(join(config.stateDir, "herdr-sessions.json"), { force: true });
  expect(await resolveLeadModel(run, { ...config, backend: "aoe", defaultModel: LEAD })).toBe(LEAD);
});

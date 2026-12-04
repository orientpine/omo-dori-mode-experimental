import { expect, test } from "bun:test";
import { rolloverDue } from "../src/freshness-rollover.ts";
import { appendRollover } from "../src/rollover.ts";
import type { RolloverDue } from "../src/registry.ts";
import { depsFor, fakeClock, newWorld, sent, withState } from "./fakes.ts";

const PANE = "aoe_demo_1a1a1a1a";

test("an automatic start refused as busy, on a session no longer past any threshold (a rung-4 stuck start from before the ladder went), asks the lane nothing and starts nothing", async () => {
  const state = withState();
  try {
    // Given: a start pending since before the upgrade, its run refused busy, and no threshold crossed now
    const T0 = Date.parse("2026-10-11T16:35:00Z");
    const clock = fakeClock(T0);
    const world = newWorld();
    world.tmux = [PANE];
    const base = depsFor(world, clock, state.dir, { backend: "aoe" });
    const deps = { ...base, config: { ...base.config, handover: { ...base.config.handover, laneContextPct: 80, autoRolloverLanes: true, autoRetryMin: 30 } } };
    const autoAt = new Date(T0 - 60 * 60_000).toISOString();
    let seen: RolloverDue = { pane: PANE, at: autoAt, crossed: ["STUCK rung 4"], autoAt, tries: 1 };
    appendRollover(state.dir, { kind: "rollover", who: "lane", at: new Date(T0 - 50 * 60_000).toISOString(), key: "demo", from: PANE, approvedBy: "auto:handover.autoRolloverLanes", signals: {}, steps: [], result: "refused", blocked: "busy", reasons: ["the lane stayed busy for 20 min. Ask the lane to reach a safe point and ..."] });
    let starts = 0;
    const hooks = { signals: async () => ({ contextPct: 10 }), auto: async () => { starts++; return "started"; } };
    // When: three sweeps, each past autoRetryMin
    const acts: string[] = [];
    for (const min of [0, 31, 62]) {
      clock.at = T0 + min * 60_000;
      const out = await rolloverDue(deps, hooks, "lane", "demo", PANE, "m", seen, async (due) => { seen = due; });
      acts.push(...out.map((a) => `${a.kind} ${a.detail}`));
    }
    // Then
    expect(acts).toEqual([]);
    expect(starts).toBe(0);
    expect(sent(world)).toEqual([]);
  } finally {
    state.done();
  }
});

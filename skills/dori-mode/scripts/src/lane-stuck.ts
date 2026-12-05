import { paneActivity } from "./aoe.ts";
import type { FlowDeps } from "./done-flow.ts";
import { isHerdrPane, paneRef, paneRuntime } from "./herdr.ts";
import { submitToPane } from "./panes.ts";
import { statusOf } from "./registry.ts";
import { Reports } from "./reports.ts";
import type { AgentStatus } from "./runtime/types.ts";

// Ported from dori-superagent #281 (carries #229), MIT: https://github.com/sisyphuslabs/dori-superagent/pull/281
// A pane that stands in blocked (an approval prompt, an open omo question) or error takes no input, so nothing would ever
// move it. dori watch remembers when the stall began and, once it lasted nudgeAfterMin (the first nudge's minutes, as
// upstream's STUCK_MINUTES is), tells the lead once per stall "[STUCK <key>] <pane> has been blocked|error for N min and
// needs a person". Nothing is typed into the lane. Any other state ends the stall, so a later one is told again; a paused
// lane or one whose last report is a question or blocker already named what it waits on and is left alone.
// The state: on herdr and hc the agent's own status word (as upstream reads it), on aoe aoe ps; an open omo question on
// screen is blocked on every backend (paneActivity).
const reported = async (deps: FlowDeps, pane: string): Promise<AgentStatus | undefined> =>
  isHerdrPane(pane) ? (await paneRuntime(deps.run, pane).probe(paneRef(pane)).catch(() => undefined))?.status : undefined;

export const stuckTick = async (deps: FlowDeps): Promise<string[]> => {
  const { leadPane: lead, ignorePanes, stateDir } = deps.config;
  const lanes = (await deps.registry.open()).filter((l) => l.pane && l.pane !== lead && !ignorePanes.includes(l.pane) && (statusOf(l) === "working" || statusOf(l) === "not-done"));
  const activity = await paneActivity(deps.run, lanes.map((l) => l.pane ?? ""));
  const now = deps.clock.now();
  const out: string[] = [];
  for (const lane of lanes) {
    const act = activity.get(lane.pane ?? "");
    const word = await reported(deps, lane.pane ?? "");
    if (act === undefined && word === undefined) continue;
    const st = word === "blocked" || act === "waiting" || act === "question" ? "blocked" : word === "error" || act === "error" ? "error" : undefined;
    const said = lane.reportProtocol === "jsonl-v1" && new Reports(stateDir).read(lane.key)?.state === "blocked";
    if (!st || said) {
      if (lane.blockedSince !== undefined) await deps.registry.patch(lane.key, { blockedSince: undefined, blockedAlerted: undefined });
      continue;
    }
    if (lane.blockedSince === undefined) {
      await deps.registry.patch(lane.key, { blockedSince: now });
      continue;
    }
    const min = Math.floor((now - lane.blockedSince) / 60_000);
    if (lane.blockedAlerted || min < deps.config.nudgeAfterMin) continue;
    await deps.registry.patch(lane.key, { blockedAlerted: true });
    out.push(`LANE_STUCK ${lane.key} ${lane.pane} ${st} for ${min} min`);
    const sent = lead ? await submitToPane(deps.run, deps.clock, deps.config, lead, `[STUCK ${lane.key}] ${lane.pane} has been ${st} for ${min} min and needs a person`) : { status: "NOT_SUBMITTED", reason: "no leadPane" };
    out.push(sent.status === "SUBMITTED" ? `LANE_STUCK_TOLD ${lane.key} ${lead}` : `LANE_STUCK_NOT_TOLD ${lane.key}: ${sent.reason}`);
  }
  return out;
};

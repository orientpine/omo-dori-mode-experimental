
import { isAbsolute, join } from "node:path";

import { appliesWhy, type Ledger, scopeContext } from "./directives.ts";
import type { FlowDeps } from "./done-flow.ts";
import { laneRepo } from "./launch.ts";
import type { Lane } from "./registry.ts";

// The directives in scope for a lane, which intent-check and the rollover audit read as the owner's words. dori
// directive-audit and dori directives (table, check, hint, links) were removed with owner Q740 (2026-12-04).

// A lane launched before briefs were stored absolute keeps the path the lead typed, relative to the lane's cwd.
const briefOf = (lane: Pick<Lane, "brief" | "cwd">, defaultCwd: string): string => (isAbsolute(lane.brief) ? lane.brief : join(lane.cwd ?? defaultCwd, lane.brief));

const readBrief = async (path: string): Promise<string> => ((await Bun.file(path).exists()) ? await Bun.file(path).text() : "");

// The directives in scope for a lane, as the owner's words: intent-check reads them next to the brief.
export const laneDirectiveWords = async (deps: Pick<FlowDeps, "run" | "config">, lane: Lane, ledger: Ledger): Promise<string[]> => {
  const brief = await readBrief(briefOf(lane, deps.config.defaultCwd));
  const ctx = scopeContext(brief, ledger, { repo: await laneRepo(deps, lane.cwd ?? deps.config.defaultCwd) });
  return ledger.entries.filter((e) => e.words && appliesWhy(e, ctx)).map((e) => `[${e.id}, ${e.date}] "${e.words}"`);
};

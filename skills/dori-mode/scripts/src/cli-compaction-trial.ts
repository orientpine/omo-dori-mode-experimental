import { trialActive, trialRows, trialTable } from "./compaction-keep.ts";
import type { Command } from "./cli-context.ts";

const compactionTrialCommand: Command = async (context) => {
  const { config, deps, flags } = context;
  const t = config.compactionTrial;
  const rows = trialRows(config, await deps.registry.list());
  if (flags.values["json"]) {
    console.log(JSON.stringify({ trial: t, rows }));
    return;
  }
  if (t.allLanes) console.log(`EARLY_COMPACTION every lane at ${t.atK}k, exclude /${t.exclude}/ (compactionTrial.allLanes); the trial below draws no new arms`);
  console.log(`COMPACTION_TRIAL ${t.until ? `${t.from || "-"} .. ${t.until}, early arm at ${t.atK}k, exclude /${t.exclude}/` : "off (compactionTrial.until is empty)"}; ${trialActive(t, Date.now()) ? "running" : "not running"}`);
  for (const line of trialTable(rows)) console.log(line);
  return;
};

export const compactionTrialCommands: Readonly<Record<string, Command>> = { "compaction-trial": compactionTrialCommand };

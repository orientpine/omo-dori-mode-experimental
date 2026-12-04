import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { currentTmuxSession } from "./aoe.ts";
import { resumeAfterThaw } from "./job-control.ts";
import { ackHandover, handover, LEAD_SUMMARY_TEMPLATE, windowsDetachRefusal } from "./handover.ts";
import { laneHandover, markReady, paneSignals, SUMMARY_TEMPLATE } from "./lane-handover.ts";
import { appendRollover, AUTO_GRANT_ENV, dueReasons, LEAD_PREFIX, limitsFor, peerStuckLines, readRollovers, rolloverStats, stuckOutcomeLines } from "./rollover.ts";
import { realClock, run } from "./run.ts";
import { watchLog } from "./watch-log.ts";
import { closeDueFrozen, closeFrozen, frozenLine, readFrozen, thawFrozen } from "./frozen.ts";
import { trialActive, trialRows, trialTable } from "./compaction-keep.ts";
import type { Command } from "./cli-context.ts";
import { die } from "./cli-context.ts";
import { makeHandoverDeps } from "./cli-deps-handover.ts";

const HANDOVER_KEYS = new Set(["ack", "frozen", "thaw", "close-frozen", "ready"]);

const handoverCommand: Command = async (context) => {
  const { key, opt, config, flags, lane, rest, cliPath } = context;
  // any other first word would fall through to the lead handover (audit, gap and audit-summary were removed, owner Q740)
  if (key !== undefined && !HANDOVER_KEYS.has(key)) die(`HANDOVER_REFUSED unknown subcommand ${key}: dori handover takes ${[...HANDOVER_KEYS].join(", ")}, --lane KEY, or no subcommand for the lead`);
  const { freezeDeps, sendSignal, laneDepsFor, leadDepsFor, passEnv } = makeHandoverDeps(context);
  const here = await currentTmuxSession(run);
  // the one-use grant of a run freshness started (auto hook); kept from the sessions and processes this run starts
  const autoGrant = process.env[AUTO_GRANT_ENV];
  delete process.env[AUTO_GRANT_ENV];
  if (key === "ack") {
    console.log(ackHandover(opt("state") ? resolve(opt("state") ?? "") : config.stateDir, flags.positionals[1]?.trim() || die("usage: dori handover ack <id> [--state DIR]"), here, new Date().toISOString()));
    return;
  }
  // the old lead frozen at a committed handover: list, resume one frozen by mistake, close one (or every due one)
  if (key === "frozen") {
    const recs = readFrozen(config.stateDir);
    console.log(recs.length ? recs.map(frozenLine).join("\n") : "FROZEN none");
    return;
  }
  if (key === "thaw") {
    const pane = flags.positionals[1]?.trim() || die("usage: dori handover thaw <pane>");
    const agent = readFrozen(config.stateDir).find((r) => r.pane === pane)?.agentPid;
    const thawed = thawFrozen(freezeDeps, config.stateDir, pane);
    // checked once resumed: the agent is again its tty's running foreground job, or is brought back to it
    const fg = agent && !thawed.startsWith("FROZEN_NONE") ? await resumeAfterThaw({ run, clock: realClock, signal: sendSignal }, pane, agent) : "";
    const line = fg ? `${thawed}; ${fg}` : thawed;
    watchLog(config.watchLog, realClock, { source: "handover", line });
    console.log(line);
    if (line.startsWith("FROZEN_NONE")) process.exit(1);
    return;
  }
  if (key === "close-frozen") {
    const pane = flags.positionals[1]?.trim();
    const rec = pane ? readFrozen(config.stateDir).find((r) => r.pane === pane) : undefined;
    if (pane && !rec) die(`FROZEN_NONE ${pane}: no frozen session recorded for this pane (dori handover frozen lists them)`);
    const lines = rec ? [await closeFrozen(freezeDeps, config.stateDir, rec)] : await closeDueFrozen(freezeDeps, config.stateDir, Date.now());
    for (const line of lines) watchLog(config.watchLog, realClock, { source: "handover", line });
    console.log(lines.join("\n") || "FROZEN_NONE_DUE");
    return;
  }
  if (key === "ready" || opt("lane")) {
    const laneDeps = laneDepsFor();
    if (key === "ready") {
      if (flags.values.template) {
        console.log(SUMMARY_TEMPLATE);
        return;
      }
      const r = await markReady(laneDeps, await lane(flags.positionals[1]), here, process.pid, opt("note"));
      console.log(r.line);
      process.exit(r.code);
    }
    const minutes = opt("minutes") ? Number(opt("minutes")) : undefined;
    if (minutes !== undefined && !(minutes > 0)) die("--minutes must be a positive number");
    const waitIdle = opt("wait-idle") ? Number(opt("wait-idle")) : undefined;
    if (waitIdle !== undefined && !(waitIdle > 0)) die("--wait-idle must be a positive number of minutes");
    const r = await laneHandover(laneDeps, opt("lane") ?? "", here, { approvedBy: opt("approved-by"), ...(autoGrant ? { autoGrant } : {}), note: opt("note"), model: opt("model"), thinking: opt("thinking"), force: Boolean(flags.values.force), keepOld: Boolean(flags.values["keep-old"]), dryRun: Boolean(flags.values["dry-run"]), verifyMin: minutes, ...(waitIdle ? { waitIdleMin: waitIdle } : {}), ...(opt("request-at") && opt("request-pane") ? { serves: { at: opt("request-at") ?? "", pane: opt("request-pane") ?? "" } } : {}) });
    process.exit(r.code);
  }
  if (flags.values.template) {
    console.log(LEAD_SUMMARY_TEMPLATE);
    return;
  }
  // closing the old lead ends every process in its tmux session, so a handover started there continues as a user unit
  // and since the old lead is frozen at the commit (--keep-old too), it must not run under the agent it stops
  if (here && here === config.leadPane && !flags.values["dry-run"] && !process.env["DORI_HANDOVER_DETACHED"]) {
    const refused = windowsDetachRefusal();
    if (refused) die(refused);
    const unit = `dori-handover-${Date.now()}`;
    const log = join(config.stateDir, "handover", "run.log");
    mkdirSync(join(config.stateDir, "handover"), { recursive: true });
    const pass = passEnv();
    const r = await run(["systemd-run", "--user", "--collect", `--unit=${unit}`, "--setenv=DORI_HANDOVER_DETACHED=1", ...pass, `--property=StandardOutput=append:${log}`, `--property=StandardError=append:${log}`, process.execPath, cliPath, "handover", ...rest]);
    if (r.code !== 0) die(`HANDOVER_DETACH_FAIL ${r.err || r.out}`);
    console.log(`HANDOVER_DETACHED unit=${unit} log=${log}; progress also goes to ${config.watchLog}`);
    return;
  }
  const minutes = opt("minutes") ? Number(opt("minutes")) : undefined;
  if (minutes !== undefined && !(minutes > 0)) die("--minutes must be a positive number");
  const r = await handover(leadDepsFor((line) => console.log(line)), { approvedBy: opt("approved-by"), ...(autoGrant ? { autoGrant } : {}), note: opt("note"), title: opt("title"), model: opt("model"), keepOld: Boolean(flags.values["keep-old"]), dryRun: Boolean(flags.values["dry-run"]), noMonitors: Boolean(flags.values["no-monitors"]), verifyMin: minutes });
  process.exit(r.code);
};

const rolloverProposeCommand: Command = async (context) => {
  const { key, lane, config, flags } = context;
  const { laneDepsFor, leadDepsFor } = makeHandoverDeps(context);
  const who = key === "lead" ? "lead" : "lane";
  const l = who === "lane" ? await lane(key) : undefined;
  const pane = l ? (l.pane ?? die(`lane ${l.key} has no pane`)) : config.leadPane || die("leadPane is not set");
  const model = l ? (l.model ?? config.defaultModel) : config.handover.model || config.defaultModel;
  const signals = await paneSignals(laneDepsFor(() => {}), pane, model);
  const h = config.handover;
  const hit = dueReasons(signals, limitsFor(who, h));
  const lines: string[] = [];
  const preview = l ? await laneHandover(laneDepsFor((line) => lines.push(line)), l.key, "", { dryRun: true }) : await handover(leadDepsFor((line) => lines.push(line)), { dryRun: true });
  const blockers = lines.filter((x) => x.startsWith("HANDOVER_REFUSED")).map((x) => x.replace(/^HANDOVER_REFUSED\s*/, "")).join("; ");
  const shown = [signals.contextPct !== undefined ? `context ${signals.contextPct}%` : "", signals.compactions !== undefined ? `${signals.compactions} compactions` : "", signals.afterCompactK !== undefined ? `${signals.afterCompactK}k after the last compaction` : "", signals.ageH !== undefined ? `${signals.ageH} h old` : ""].filter(Boolean).join(", ");
  const text = h.proposalText.replaceAll("{who}", l ? `lane ${l.key} (${l.title})` : "the lead").replaceAll("{signals}", hit.length ? `${shown} (${hit.join(", ")})` : `${shown || "no signals"} (no threshold crossed)`).replaceAll("{note}", preview.note ?? "(no note)").replaceAll("{blockers}", blockers ? `. Blocked now: ${blockers}` : "");
  const run = `dori handover ${l ? `--lane ${l.key} ` : ""}--approved-by "${LEAD_PREFIX}<your reason>, ${(hit[0] ?? "<the signal>").replaceAll('"', "'")}"`;
  if (flags.values["dry-run"]) {
    console.log(`ROLLOVER_PROPOSAL_DRY_RUN ${who} ${l?.key ?? "lead"}: ${text}; to go ahead: ${run}`);
    return;
  }
  appendRollover(config.stateDir, { kind: "proposal", who, at: new Date().toISOString(), key: l?.key ?? "lead", pane, signals, crossed: hit, ...(preview.note ? { note: preview.note } : {}), blockers });
  console.log(`ROLLOVER_PROPOSAL ${who} ${l?.key ?? "lead"}: ${text}; logged. Your decision: to go ahead, ${run} (the owner is told afterwards)`);
  return;
};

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

const rolloverStatsCommand: Command = async (context) => {
  const { opt, flags, config } = context;
  const window = opt("window") ? Number(opt("window")) : 24;
  if (!(window > 0)) die("--window must be a positive number of hours");
  if (flags.values.stuck) {
    for (const line of [...stuckOutcomeLines(readRollovers(config.stateDir)), ...(await peerStuckLines(run, config.handover.statsPeers))]) console.log(line);
    return;
  }
  const watch = existsSync(config.watchLog) ? readFileSync(config.watchLog, "utf8").split("\n") : [];
  for (const line of rolloverStats(readRollovers(config.stateDir), watch, Date.now(), window)) console.log(line);
  return;
};

export const handoverCommands: Readonly<Record<string, Command>> = {
  "handover": handoverCommand,
  "rollover-propose": rolloverProposeCommand,
  "compaction-trial": compactionTrialCommand,
  "rollover-stats": rolloverStatsCommand,
};

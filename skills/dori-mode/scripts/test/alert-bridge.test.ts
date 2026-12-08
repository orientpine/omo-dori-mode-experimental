import { expect, onTestFinished, test } from "bun:test";
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeAlertBridge } from "../src/alert-bridge.ts";
import { loadConfig } from "../src/config.ts";
import { inboxRows } from "../src/inbox-append.ts";
import { run } from "../src/run.ts";
import { withState } from "./fakes.ts";

const ts = "2026-01-01T12:00:00.000Z";
const mail = (id: string) => ({ kind: "mail", id, at: ts, body: "private message: 편지" });
const line = (row: unknown): string => `${JSON.stringify(row)}\n`;
const reportFile = "lanes/fake-lane/reports.jsonl";

const fixture = async () => {
  const root = withState();
  onTestFinished(root.done);
  const stateDir = join(root.dir, "lead");
  const vault = join(root.dir, "vault");
  const source = { name: "vault", account: "fixture-account", stateDir: vault, files: ["lead-inbox.json", reportFile] };
  mkdirSync(join(vault, "lanes/fake-lane"), { recursive: true });
  const input = join(vault, "lead-inbox.json");
  const reports = join(vault, reportFile);
  writeFileSync(reports, "");
  const logs: string[] = [];
  // Fixture prefix discards the account argument and runs the same tail as production, without sudo.
  const bridgeCommandPrefix = ["sh", "-c", 'shift; exec "$@"', "fixture", "{account}"];
  const configFile = join(root.dir, "config.json");
  writeFileSync(configFile, JSON.stringify({ stateDir, bridges: [source], bridgeCommandPrefix }));
  const config = await loadConfig(configFile, root.dir);
  const tick = () => makeAlertBridge(config, run, (msg) => logs.push(msg));
  return { input, reports, logs, tick, rows: () => inboxRows(join(stateDir, "lead-inbox.json"), () => {}), root: root.dir, configFile, stateDir };
};

test("new refs bridge once across source files and later ticks", async () => {
  const f = await fixture();
  writeFileSync(f.input, "");
  const tick = f.tick();
  await tick();
  appendFileSync(f.input, line(mail("mail-1")));
  appendFileSync(f.reports, line({ ...mail("mail-1"), kind: "milestone" }));
  await tick();
  await tick();
  expect(f.rows()).toEqual([{ source: "vault", kind: "mail", ref: "mail-1", ts }]);
});

test("a native lane report crosses with only source, kind, ref and time", async () => {
  const f = await fixture();
  writeFileSync(f.input, "");
  appendFileSync(f.reports, line({ type: "activity", key: "fake-lane", at: ts, state: "running", text: "private activity" }));
  appendFileSync(f.reports, line({ type: "report", key: "fake-lane", at: ts, kind: "blocker", text: "private blocker", content: "also private", extra: { nested: "private" } }));
  await f.tick()();
  expect(f.rows()).toEqual([{ source: "vault", kind: "blocker", ref: `fake-lane@${ts}:blocker`, ts }]);
});

test("after restart only appended bytes are processed, including a completed partial row", async () => {
  const f = await fixture();
  const partial = line(mail("mail-3"));
  writeFileSync(f.input, line(mail("mail-1")) + line(mail("mail-2")) + partial.slice(0, -4));
  await f.tick()();
  expect(f.rows()).toHaveLength(2);
  // An equal-sized edit before the last complete row is outside the tail cursor, not a new row.
  writeFileSync(f.input, line(mail("mail-X")) + line(mail("mail-2")) + partial);
  await f.tick()();
  expect(f.rows()).toEqual(["mail-1", "mail-2", "mail-3"].map((ref) => ({ source: "vault", kind: "mail", ref, ts })));
});

test("an unreadable source warns only on state transitions and does not stall other files", async () => {
  const f = await fixture();
  appendFileSync(f.reports, line({ ...mail("report-1"), kind: "milestone" }));
  const tick = f.tick();
  await tick();
  await tick();
  expect(f.logs).toEqual(["ALERT_BRIDGE_WARN vault/lead-inbox.json file missing"]);
  expect(f.rows()).toEqual([{ source: "vault", kind: "milestone", ref: "report-1", ts }]);
  writeFileSync(f.input, "");
  await tick();
  rmSync(f.input);
  await tick();
  await tick();
  expect(f.logs).toEqual([
    "ALERT_BRIDGE_WARN vault/lead-inbox.json file missing",
    "ALERT_BRIDGE_OK vault/lead-inbox.json recovered",
    "ALERT_BRIDGE_WARN vault/lead-inbox.json file missing",
  ]);
});

test("the freshness command bridges an alert using only fixture state", async () => {
  const f = await fixture();
  writeFileSync(f.input, line({ ...mail("order-1"), kind: "dashboard-order" }));
  const result = await run(["env", "-i", `PATH=${process.env["PATH"]}`, `HOME=${f.root}`,
    `DORI_CONFIG=${f.configFile}`, `DORI_STATE_DIR=${f.stateDir}`, `DORI_ENV_FILE=${join(f.root, "missing.env")}`,
    process.execPath, join(import.meta.dir, "../src/cli.ts"), "freshness"]);
  expect(result.code).toBe(0);
  expect(f.rows()).toEqual([{ source: "vault", kind: "dashboard-order", ref: "order-1", ts }]);
});

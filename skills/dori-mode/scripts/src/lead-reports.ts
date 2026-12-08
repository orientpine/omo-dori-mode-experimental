import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { liveSessions, sessionFor } from "./aoe.ts";
import { sessionFile } from "./background.ts";
import { CheckpointError, holdAdmission, holdLock } from "./checkpoint-lock.ts";
import { currentTranscript } from "./current-transcript.ts";
import type { FlowDeps } from "./done-flow-state.ts";
import { replacementOf } from "./frozen.ts";
import { inboxRows } from "./inbox-append.ts";
import { answerVersionAt, sawAnswerRedelivery } from "./missed-answers.ts";
import { omoPane, submitToPane, UnsafeTextError } from "./panes.ts";
import type { Submitted } from "./submit.ts";

const inboxPath = (deps: FlowDeps) => deps.ownerInbox?.path || join(deps.config.stateDir, "discord", "inbox.jsonl");
const spool = (deps: FlowDeps) => join(deps.config.stateDir, "lead-reports");
const ownerBoundary = (dir: string) => join(dir, "owner-since");
const queueLock = <T>(dir: string, lead: string, body: () => Promise<T>): Promise<T> =>
  holdLock(join(dir, "enqueue.lock"), "lead report queue", lead, body);
const missing = (e: unknown) => e instanceof Error && "code" in e && e.code === "ENOENT";
const queued = (dir: string): string[] => {
  try {
    return readdirSync(dir).filter((name) => /^\d+\.report$/.test(name)).sort();
  } catch (e) {
    if (missing(e)) return [];
    throw e;
  }
};
const parse = (line: string): unknown => {
  try { return JSON.parse(line); } catch (e) { if (e instanceof SyntaxError) return undefined; throw e; }
};

const rowKey = (row: unknown): string | undefined => {
  if (!row || typeof row !== "object" || !("id" in row) || typeof row.id !== "string" || !row.id) return undefined;
  if ("kind" in row && row.kind === "answer") {
    return "qid" in row && typeof row.qid === "string" && /^Q\d+$/.test(row.qid) &&
      "answer" in row && typeof row.answer === "string" && "answer_kind" in row && (row.answer_kind === "button" || row.answer_kind === "text")
      ? JSON.stringify(["answer", row.id, row.qid]) : undefined;
  }
  if (!("channel_id" in row) || typeof row.channel_id !== "string") return undefined;
  return JSON.stringify(["scope" in row ? row.scope : "", row.channel_id, row.id]);
};
type OwnerInput = { readonly key: string; readonly at: number; readonly card?: { readonly qid: string; readonly ts: number; readonly value: string; readonly kind: string } };
const ownerInput = (row: unknown, owner: string | undefined): OwnerInput[] => {
  if (!row || typeof row !== "object" || !("ts" in row) || typeof row.ts !== "string") return [];
  const key = rowKey(row);
  if (key === undefined) return [];
  // Only the Discord listener writes answer rows, after QuestionCards authenticates the interaction.
  if ("kind" in row && row.kind === "answer" && "qid" in row && typeof row.qid === "string" &&
    "answer" in row && typeof row.answer === "string" && "answer_kind" in row && typeof row.answer_kind === "string") {
    const ts = Date.parse(row.ts);
    return [{ key, at: ts, card: { qid: row.qid, ts, value: row.answer, kind: row.answer_kind } }];
  }
  const mine = "author_kind" in row ? row.author_kind === "owner" :
      !!owner && "author_id" in row && row.author_id === owner &&
      "scope" in row && ["channel", "dm", "thread", "mention", "pair"].includes(String(row.scope));
  const arrival = "arrived_at" in row && typeof row.arrived_at === "string" ? row.arrived_at : row.ts;
  return mine ? [{ key, at: Date.parse(arrival) }] : [];
};

const received = (entries: readonly unknown[]): Set<string> => {
  const keys = new Set<string>();
  for (const entry of entries) {
    if (!entry || typeof entry !== "object" || !("type" in entry) || entry.type !== "custom_message" ||
      !("customType" in entry) || entry.customType !== "senpi-monitor:notification" || !("content" in entry) || typeof entry.content !== "string") continue;
    for (const line of entry.content.split("\n")) {
      const body = line.replace(/^\s*(?:<system-reminder>\s*)?Monitor event\s*\([^)]*\):\s*/, "").replace(/\s*<\/system-reminder>\s*$/, "");
      const key = rowKey(parse(body));
      if (key !== undefined) keys.add(key);
    }
  }
  return keys;
};

const ownerRows = (deps: FlowDeps) => inboxRows(inboxPath(deps), () => {}).flatMap((r) => ownerInput(r, deps.ownerInbox?.discordId));
const leadTranscript = async (deps: FlowDeps, pane: string) => {
  const session = sessionFor(await liveSessions(deps.run), pane);
  const transcript = session?.path && await sessionFile(deps.run, deps.config.sessionsDir, pane, session.path, undefined, deps.config.stateDir);
  if (!transcript) return undefined;
  const entries = currentTranscript(transcript, session.title).split("\n").filter(Boolean);
  const head = parse(entries[0] ?? "");
  const since = head && typeof head === "object" && "timestamp" in head && typeof head.timestamp === "string" ? Date.parse(head.timestamp) : NaN;
  return Number.isFinite(since) ? { entries, since } : undefined;
};

// Read the transcript before the final inbox snapshot so an arrival during pane preflight still gets priority.
const ownerWaiting = async (deps: FlowDeps, pane: string): Promise<boolean> => {
  if (!ownerRows(deps).length) return false;
  const transcript = await leadTranscript(deps, pane);
  if (!transcript) return true;
  const { entries, since } = transcript;
  let cutoff = since;
  try { cutoff = Math.min(cutoff, Number(readFileSync(ownerBoundary(spool(deps)), "utf8"))); }
  catch (e) { if (!missing(e)) throw e; }
  const receiptFile = join(spool(deps), "owner-received.json");
  let previous: string[] = [];
  try {
    const saved: unknown = JSON.parse(readFileSync(receiptFile, "utf8"));
    if (!Array.isArray(saved) || !saved.every((key) => typeof key === "string")) throw new Error("invalid lead owner receipt file");
    previous = saved;
  } catch (e) { if (!missing(e)) throw e; }
  const saved = new Set(previous);
  const heard = received(entries.map(parse));
  const snapshot = ownerRows(deps);
  if (snapshot.some(({ key, card }) => card && !saved.has(key) && !heard.has(key))) {
    const history = deps.answerHistory?.() ?? [];
    for (const { key, card } of snapshot) {
      if (!card || saved.has(key) || heard.has(key)) continue;
      const version = answerVersionAt(history, card.qid, card.ts);
      if (version && version.answer === card.value && version.answerKind === card.kind && sawAnswerRedelivery(entries, version)) heard.add(key);
    }
  }
  const acknowledged = [...new Set(snapshot.filter(({ key }) => saved.has(key) || heard.has(key)).map(({ key }) => key))];
  if (acknowledged.length !== saved.size || acknowledged.some((key) => !saved.has(key))) {
    // Save before sending even the first report; a new lead transcript need not contain any of these events.
    const temp = `${receiptFile}.tmp`;
    writeFileSync(temp, JSON.stringify(acknowledged), { mode: 0o600 });
    renameSync(temp, receiptFile);
  }
  const settled = new Set(acknowledged);
  return snapshot.some(({ at, key }) => !(at < cutoff) && !settled.has(key));
};

export type LeadReportResult = { readonly status: "QUEUED"; readonly reason: string };
type Attempt = { readonly id: string; readonly result: Submitted | LeadReportResult };
const flush = async (deps: FlowDeps, lead: string): Promise<Attempt | undefined> => {
  const dir = spool(deps);
  if (!queued(dir).length) return undefined;
  const release = holdAdmission(join(dir, "drain.lock"), "exclusive");
  if (!release) return undefined;
  try {
    const id = queued(dir)[0];
    if (!id) return undefined;
    const path = join(dir, id);
    const held = `${path}.held`;
    let started = false;
    const result = await submitToPane(deps.run, deps.clock, deps.config, lead, readFileSync(path, "utf8"), async (to) => {
      if (omoPane(deps.config, to) && await ownerWaiting(deps, to)) return "owner input has not reached the lead";
      // Journal the attempt before the first byte. If the process dies or delivery is ambiguous, keep the file
      // for reconciliation rather than replaying text that might already be in omo's steering queue.
      renameSync(path, held);
      started = true;
      return undefined;
    });
    if (started && result.status === "SUBMITTED") rmSync(held);
    if (!queued(dir).length) await queueLock(dir, lead, async () => {
      if (!queued(dir).length) rmSync(ownerBoundary(dir), { force: true });
    });
    if (started && result.status !== "SUBMITTED") {
      return { id, result: { status: "QUEUED", reason: `delivery uncertain; check the pane and ${held} before resending` } };
    }
    if (!started) return { id, result: { status: "QUEUED", reason: `${result.reason}; kept in ${path}` } };
    return { id, result };
  } finally {
    release();
  }
};

export const leadReportTarget = (deps: FlowDeps, pane: string, text: string): string | undefined => {
  const lead = deps.leadPaneNow?.() || deps.config.leadPane;
  const to = replacementOf(deps.config.stateDir, pane) ?? pane;
  return lead && omoPane(deps.config, to) && to === (replacementOf(deps.config.stateDir, lead) ?? lead) &&
    /^\[REPORT\]\s/.test(text) ? lead : undefined;
};

export const submitLeadReport = async (deps: FlowDeps, lead: string, text: string): Promise<Submitted | LeadReportResult> => {
  if (/`|\$\(/.test(text)) throw new UnsafeTextError("refusing to send text containing a backtick or $(");
  const dir = spool(deps);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const id = await queueLock(dir, lead, async () => {
    const prior = Number(queued(dir).at(-1)?.split(".")[0] ?? 0);
    const boundary = ownerBoundary(dir);
    // Publish the cutoff before the report can be drained. If no lead transcript is readable, no existing owner row
    // can safely be classified as history. The drain clears this cutoff only when the queue is still empty under this lock.
    try { readFileSync(boundary, "utf8"); }
    catch (e) {
      if (!missing(e)) throw e;
      const pane = replacementOf(deps.config.stateDir, lead) ?? lead;
      const transcript = await leadTranscript(deps, pane).catch(() => undefined);
      const cutoff = transcript?.since ?? (ownerRows(deps).length ? Number.NEGATIVE_INFINITY : deps.clock.now());
      const temp = `${boundary}.tmp`;
      writeFileSync(temp, `${cutoff}\n`, { mode: 0o600 });
      renameSync(temp, boundary);
    }
    const name = `${Math.max(Date.now(), prior + 1)}.report`;
    // The drain ignores this file until the full report has been written.
    const temp = join(dir, `${randomUUID()}.tmp`);
    writeFileSync(temp, text, { mode: 0o600, flag: "wx" });
    renameSync(temp, join(dir, name));
    return name;
  }).catch((e: unknown) => { if (e instanceof CheckpointError) throw new CheckpointError(`${e.message}; report was not queued`); throw e; });
  const attempt = await flush(deps, lead).catch(() => undefined); // enqueue succeeded; a failed drain must not invite a resend
  return attempt?.id === id ? attempt.result : { status: "QUEUED", reason: "saved for dori watch" };
};

export const flushLeadReports = async (deps: FlowDeps): Promise<string[]> => {
  if (!deps.config.leadPane) return [];
  const attempt = await flush(deps, deps.config.leadPane);
  return attempt && (attempt.result.status === "SUBMITTED" || attempt.result.reason.startsWith("delivery uncertain")) ?
    [`LEAD_REPORT_${attempt.result.status} ${deps.config.leadPane} ${attempt.id} ${attempt.result.reason}`] : [];
};

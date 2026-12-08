import { afterEach, beforeEach, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { typeIntoPane, watchTick } from "../src/done-flow.ts";
import type { InboxAnswer } from "../src/messenger/discord-listener.ts";
import { depsFor, fakeClock, newWorld, sent, withState } from "./fakes.ts";

const LEAD = "aoe_Dori_0a1b2c3d";
const SID = "40ccbe13-33d4-4c1e-9d0e-0123456789ab";
const NOW = Date.parse("2026-01-01T12:00:00Z");
const FIRST = "[REPORT] first | milestone | one";
const SECOND = "[REPORT] second | done | two\nfull evidence";
const jsonl = (row: object) => `${JSON.stringify(row)}\n`;
const owner = { id: "101", channel_id: "channel", scope: "slack", author_kind: "owner", ts: new Date(NOW - 1000).toISOString(), content: "Owner request" };

let state: ReturnType<typeof withState>;
let world: ReturnType<typeof newWorld>;
let transcript: string;
let inbox: string;
let clock: ReturnType<typeof fakeClock>;
const deps = () => depsFor(world, clock, state.dir, { backend: "aoe", leadPane: LEAD, sessionsDir: join(state.dir, "sessions") });

beforeEach(() => {
  state = withState();
  clock = fakeClock(NOW);
  world = newWorld();
  world.aoe = [{ id: "0a1b2c3d4e5f6a7b", title: "Dori", path: "/home/test/dori", tool: "omo" }];
  world.tmux = [LEAD];
  world.ps = `10 1 /bin/bash /tmp/aoe-pane-env\n11 10 /x/senpi/dist/bundle/cli.js --session-id ${SID}\n`;
  transcript = join(state.dir, "sessions", "--home-test-dori--", `2026-01-01T11-00-00-000Z_${SID}.jsonl`);
  inbox = join(state.dir, "discord", "inbox.jsonl");
  mkdirSync(dirname(transcript), { recursive: true });
  mkdirSync(dirname(inbox), { recursive: true });
  writeFileSync(transcript, jsonl({ type: "session", id: SID, timestamp: "2026-01-01T11:00:00Z" }));
  writeFileSync(inbox, jsonl(owner));
});
afterEach(() => state.done());

const deliverOwner = (row: object = owner) => appendFileSync(transcript, jsonl({
  type: "custom_message", customType: "senpi-monitor:notification", content: `<system-reminder>Monitor event(Dori inbox): ${JSON.stringify(row)}</system-reminder>`,
}));

test("waiting owner input keeps a burst of lead reports out of the pane", async () => {
  // A quote by the assistant is not delivery of the owner's inbox row.
  appendFileSync(transcript, jsonl({ type: "message", message: { role: "assistant", content: JSON.stringify(owner) } }));
  const results = await Promise.all([typeIntoPane(deps(), LEAD, FIRST), typeIntoPane(deps(), LEAD, SECOND)]);
  expect(sent(world)).toEqual([]);
  expect(results.map((r) => r.status)).toEqual(["QUEUED", "QUEUED"]);
});

test("watch delivers both saved reports once, only after the lead receives the owner row", async () => {
  await typeIntoPane(deps(), LEAD, FIRST);
  await typeIntoPane(deps(), LEAD, SECOND);
  clock.at += 48 * 60 * 60_000;
  await watchTick(deps());
  const beforeOwner = sent(world);
  world.calls.length = 0;
  deliverOwner();
  await watchTick(deps());
  await watchTick(deps());
  await watchTick(deps());
  expect({ beforeOwner, afterOwner: sent(world) }).toEqual({ beforeOwner: [], afterOwner: [FIRST, SECOND] });
});

test("an owner row appended during prompt checks still precedes the report", async () => {
  writeFileSync(inbox, "");
  const base = deps();
  const result = await typeIntoPane({
    ...base,
    run: (argv, opts) => {
      if (argv[0] === "tmux" && argv[1] === "has-session") writeFileSync(inbox, jsonl(owner));
      return base.run(argv, opts);
    },
  }, LEAD, FIRST);
  expect(sent(world)).toEqual([]);
  expect(result.status).toBe("QUEUED");
});

test("a replacement lead session drains the rest after a partial drain acknowledged the owner row", async () => {
  await typeIntoPane(deps(), LEAD, FIRST);
  await typeIntoPane(deps(), LEAD, SECOND);
  deliverOwner();
  await watchTick(deps());
  expect(sent(world)).toEqual([FIRST]);

  const next = "51ddcf24-44e5-4d2d-8eaf-1234567890ab";
  world.ps = world.ps.replace(SID, next);
  writeFileSync(join(dirname(transcript), `2026-01-01T12-00-00-000Z_${next}.jsonl`), jsonl({ type: "session", id: next, timestamp: new Date(NOW).toISOString() }));
  await watchTick(deps());
  expect(sent(world)).toEqual([FIRST, SECOND]);
});

test("a late Discord append with a pre-session send time still waits for its receipt", async () => {
  writeFileSync(inbox, "");
  const target = { ...deps(), ownerInbox: { path: inbox, discordId: "900" } };
  expect((await typeIntoPane(target, LEAD, FIRST)).status).toBe("SUBMITTED");
  const late = { id: "102", channel_id: "channel", scope: "dm", author_id: "900", ts: "2025-12-31T00:00:00Z", arrived_at: new Date(NOW).toISOString(), content: "Delayed transcription" };
  appendFileSync(inbox, jsonl(late));
  const result = await typeIntoPane(target, LEAD, SECOND);
  expect(sent(world)).toEqual([FIRST]);
  expect(result.status).toBe("QUEUED");
  deliverOwner(late);
  await watchTick(target);
  expect(sent(world)).toEqual([FIRST, SECOND]);
});

test("a card answer keeps a report queued until the matching interaction and question arrive", async () => {
  const answer = { ts: new Date(NOW).toISOString(), id: "5002", kind: "answer", qid: "Q1", answer: "Yes", answer_kind: "button", question: "Ship?", thread: "123", session: SID, tmux: LEAD } satisfies InboxAnswer;
  writeFileSync(inbox, jsonl(answer));
  deliverOwner({ ...answer, id: "5001" });
  deliverOwner({ ...answer, qid: "Q2" });
  const result = await typeIntoPane(deps(), LEAD, FIRST);
  expect(sent(world)).toEqual([]);
  expect(result.status).toBe("QUEUED");
  deliverOwner(answer);
  await watchTick(deps());
  expect(sent(world)).toEqual([FIRST]);
});

import { afterEach, beforeEach, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { typeIntoPane, watchTick } from "../src/done-flow.ts";
import type { Question } from "../src/messenger/discord-cards.ts";
import type { InboxAnswer } from "../src/messenger/discord-listener.ts";
import { MISSED_ANSWER_GRACE_MS } from "../src/missed-answers.ts";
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

test.each(["no prompt", "gone"] as const)("a report queued with the lead %s waits for the owner receipt after replacement", async (unavailable) => {
  if (unavailable === "gone") {
    world.tmux = [];
    world.tmuxGone = [LEAD];
    world.ps = "";
  } else {
    world.screen = "starting";
  }
  const queued = await typeIntoPane(deps(), LEAD, FIRST);
  expect(queued.status).toBe("QUEUED");
  expect(queued.reason).toContain(unavailable === "gone" ? "PANE_GONE" : "no ❯ prompt");
  expect(sent(world)).toEqual([]);

  const next = "51ddcf24-44e5-4d2d-8eaf-1234567890ab";
  transcript = join(dirname(transcript), `2026-01-01T12-00-00-000Z_${next}.jsonl`);
  writeFileSync(transcript, jsonl({ type: "session", id: next, timestamp: new Date(NOW).toISOString() }));
  world.ps = `10 1 /bin/bash /tmp/aoe-pane-env\n11 10 /x/senpi/dist/bundle/cli.js --session-id ${next}\n`;
  world.tmux = [LEAD];
  world.tmuxGone = [];
  world.screen = "❯ ";
  await watchTick(deps());
  expect(sent(world)).toEqual([]);
  deliverOwner();
  await watchTick(deps());
  await watchTick(deps());
  expect(sent(world)).toEqual([FIRST]);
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

test("watch drains a report after redelivering the lost card answer, but not for a later answer to the same card", async () => {
  const answeredAt = new Date(NOW - 1000).toISOString();
  const card: Question = { id: "Q1", text: "Ship?", options: ["Yes"], status: "answered", channel: "123", message: "4001", thread: "123", session: SID, tmux: LEAD, answer: "Yes", answerKind: "button", answeredAt, created: "2026-01-01T11:55:00Z" };
  const row = { ts: new Date(NOW).toISOString(), id: "5002", kind: "answer", qid: card.id, answer: "Yes", answer_kind: "button", question: card.text, thread: card.thread, session: SID, tmux: LEAD } satisfies InboxAnswer;
  writeFileSync(inbox, jsonl(row));
  const base = deps();
  const target = {
    ...base,
    answeredCards: () => [card],
    answerHistory: () => [card],
    run: async (...args: Parameters<typeof base.run>) => {
      const result = await base.run(...args);
      const [argv] = args;
      const text = sent(world).at(-1);
      if (argv[0] === "tmux" && argv[1] === "send-keys" && argv.at(-1) === "Enter" && text?.startsWith("[DORI] ANSWER ")) {
        appendFileSync(transcript, jsonl({ type: "message", message: { role: "user", content: [{ type: "text", text }] } }));
      }
      return result;
    },
  };
  expect((await typeIntoPane(target, LEAD, FIRST)).status).toBe("QUEUED");
  clock.at += MISSED_ANSWER_GRACE_MS;
  expect(await watchTick(target)).toContainEqual(expect.stringContaining("CARD_ANSWER_REDELIVERED Q1"));
  const redelivery = expect.stringContaining(`[DORI] ANSWER Q1 (button, ${answeredAt}): Yes`);
  expect(sent(world)).toEqual([redelivery]);
  await watchTick(target);
  expect(sent(world)).toEqual([redelivery, FIRST]);

  const later = new Date(clock.at + 1000).toISOString();
  appendFileSync(inbox, jsonl({ ...row, id: "5003", ts: later }));
  const reopened = { ...card, answeredAt: later };
  expect((await typeIntoPane({ ...target, answeredCards: () => [reopened], answerHistory: () => [card, reopened] }, LEAD, SECOND)).status).toBe("QUEUED");
  expect(sent(world)).toEqual([redelivery, FIRST]);
});

test("a non-omo herdr lead submits a report normally despite existing owner inbox rows", async () => {
  const lead = "w1:p1";
  world.herdrFront = { [lead]: [{ name: "claude", argv: ["claude"] }] };
  const target = depsFor(world, clock, state.dir, { backend: "herdr", leadPane: lead, agentCommand: ["claude", "{prompt}"] });
  expect((await typeIntoPane(target, lead, FIRST)).status).toBe("SUBMITTED");
  expect(sent(world)).toEqual([FIRST]);
});

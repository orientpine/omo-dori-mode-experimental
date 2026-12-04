import { afterEach, beforeEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { type LaneFacts, renderLaneNote } from "../src/lane-handover.ts";
import { QuestionStore } from "../src/messenger/discord-cards.ts";
import type { Lane } from "../src/registry.ts";
import { ownerMessagesFor, ownerQuotes, userLines } from "../src/rollover.ts";
import { withState } from "./fakes.ts";

const NEW = "aoe_demo-10191000_5e5e5e5e";
const CWD = "/work/demo";
const QUOTE = "표는 받은 메일에서도 꼭 보여야 해";
const OWNER_MSG = "1561666271257436232";

let state: ReturnType<typeof withState>;
beforeEach(() => { state = withState(); });
afterEach(() => state.done());

const lane = (): Lane => ({ key: "demo", title: "Demo lane", thread: "discord:1", pane: NEW, session: "new-sid", brief: join(state.dir, "demo-brief.md"), done: "merged o/r#1", cwd: CWD, model: "anthropic-subscription/claude-opus-5-5:high", goal: "레인에도 적용", openedAt: "2026-10-18T00:00:00Z", status: "working" });

const said = (at: string, text: string): string => JSON.stringify({ type: "message", timestamp: at, message: { role: "user", content: [{ type: "text", text }] } });

test("a quote is the owner's only with proof: his message id in the inbox or an answered card; what the lead told him is the lead's words", async () => {
  const cards = new QuestionStore(join(state.dir, "discord"));
  const q = cards.create("Which name?", ["zzangdori-ops", "yoodori-ops"], "9", { thread: null, tmux: null, session: null }, "2026-10-18T14:48:00Z");
  cards.answer(q.id, "zzangdori-ops", "button", "2026-10-18T14:49:00Z");
  const said = userLines(undefined).concat([
    { line: 1, at: "2026-10-18T09:04:00Z", text: `[LEAD] 형(18:04 KST, ${OWNER_MSG}): "${QUOTE}" — 고쳐` },
    { line: 2, at: "2026-10-18T14:49:00Z", text: `[LEAD] 형 ${q.id}(23:49 KST 버튼): "zzangdori-ops" — 최종` },
    { line: 3, at: "2026-10-18T01:42:00Z", text: '[LEAD] X3 README가 그렇게 말했고 내가 형에게도 "유돌이 자기 게이트 못 건드리게"라고 말했어' },
    { line: 4, at: "2026-10-18T01:50:00Z", text: '[LEAD] 형 "네가 빨리 보내" — 바로' },
    { line: 5, at: "2026-10-18T01:51:00Z", text: '[LEAD] 형(1561000000000000000): "다른 사람이 쓴 글이라 형 것이 아님"' },
  ]);
  const inbox = new Set([OWNER_MSG]);
  const got = ownerQuotes(said, { message: (id) => inbox.has(id), card: (id) => cards.get(id)?.status === "answered" }).map((c) => [c.kind, c.text]);
  expect(got).toEqual([
    ["owner's words", QUOTE],
    ["owner's words", "zzangdori-ops"],
    ["lead's words", "유돌이 자기 게이트 못 건드리게"],
    ["lead's words", "네가 빨리 보내"],
    ["lead's words", "다른 사람이 쓴 글이라 형 것이 아님"],
  ]);
});

test("the lane handover note carries the owner's own messages since the last handover, with id and link; the lead's and others' do not count", () => {
  const inbox = join(state.dir, "inbox-note.jsonl");
  const row = (id: string, author: string, channel: string, ts: string, content: string) => JSON.stringify({ id, author_id: author, channel_id: channel, ts, content });
  writeFileSync(inbox, [
    row("1561000000000000001", "owner-1", "555", "2026-10-19T09:00:00.000000+00:00", "카드 E 이름은 zzangdori-ops로"),
    row("1561000000000000002", "owner-1", "777", "2026-10-19T09:10:00.000000+00:00", "이 lane은 \"표\"를 꼭 살려"),
    row("1561000000000000003", "lead-bot", "777", "2026-10-19T09:20:00.000000+00:00", "리드가 쓴 글"),
    row("1561000000000000004", "owner-1", "999", "2026-10-19T09:30:00.000000+00:00", "다른 곳의 형 글, 인용 안 됨"),
    row("1561000000000000005", "owner-1", "777", "2026-10-18T01:00:00.000000+00:00", "지난 교대 전의 글"),
  ].join("\n"));
  const log = join(state.dir, "old.jsonl");
  writeFileSync(log, [said("2026-10-19T09:01:00Z", "[LEAD] 형(18:00 KST, 1561000000000000001): \"카드 E 이름은 zzangdori-ops로\""), said("2026-10-19T09:21:00Z", "[LEAD] 1561000000000000003 참고")].join("\n"));
  const got = ownerMessagesFor({ inbox, ownerIds: ["owner-1"], oldLog: log, thread: "777", since: "2026-10-19T00:00:00Z", guild: "42" });
  expect(got.map((m) => [m.id, m.link])).toEqual([["1561000000000000001", "https://discord.com/channels/42/555/1561000000000000001"], ["1561000000000000002", "https://discord.com/channels/42/777/1561000000000000002"]]);
  const facts = { lane: lane(), from: { pane: "aoe_demo_old", aoeId: "1a", session: "old-sid", title: "demo", cwd: CWD }, cwd: CWD, model: "m", monitors: [], todos: [], chains: [], detached: [], laneNote: "", signals: {}, ownerMessages: got } as unknown as LaneFacts;
  const note = renderLaneNote(facts, "2026-10-19T10:00:00Z", state.dir);
  expect(note).toContain("## The owner's messages since the last handover (2)");
  expect(note).toContain('https://discord.com/channels/42/555/1561000000000000001: "카드 E 이름은 zzangdori-ops로"');
  expect(note).toContain('1561000000000000002: "이 lane은 \\"표\\"를 꼭 살려"');
  expect(note).not.toContain("리드가 쓴 글");
  expect(note).not.toContain("다른 곳의 형 글");
  expect(note).not.toContain("지난 교대 전의 글");
});

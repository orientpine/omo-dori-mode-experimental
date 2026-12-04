import { afterEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { leadLines, userLines } from "../src/rollover.ts";
import { withState } from "./fakes.ts";

// hc (runtime/hc/deliver.ts) hands a send from an agent terminal to the lane as <hc from="t29 lead">text</hc>: the lead's
// [LEAD] lines in an hc lane's log all start with that tag (ZzangDori ROLLOVER_AUDIT 2026-11-30: 16 of 18 left out)
let state: { dir: string; done: () => void } | undefined;
afterEach(() => {
  state?.done();
  state = undefined;
});

const said = (at: string, text: string): string => JSON.stringify({ type: "message", timestamp: at, message: { role: "user", content: [{ type: "text", text }] } });

const oldLog = (): string => {
  state = withState();
  const log = join(state.dir, "old.jsonl");
  writeFileSync(log, `${[
    said("2026-11-26T01:40:00Z", "[LEAD] h3-scene-chain: before the last handover"),
    said("2026-11-26T01:49:11Z", '<hc from="t29 zzangdori-lead-2">[LEAD] h3-scene-chain 새 세션: 형(1576742225528758376): "장면은 한 줄로"\n둘째 줄</hc>'),
    said("2026-11-26T05:01:42Z", "[LEAD] h3-scene-chain: typed through herdr, no tag"),
    said("2026-11-26T05:02:00Z", '<hc from="t34 zzangdori-lead">[LEAD] your work thread has had no update for 15 min</hc>'),
    said("2026-11-26T05:03:00Z", '<hc from="t12 other-lane">[REPORT] other | milestone | not the lead</hc>'),
    said("2026-11-26T05:04:00Z", '<hc from="t29 zzangdori-lead-2" reach="hc send t29 when done or stuck">[LEAD] h3-scene-chain: strip only the outer </hc> tag; keep the rest</hc>'),
  ].join("\n")}\n`);
  return log;
};

test("the lead's [LEAD] lines hc tagged with its sender are the lead's instructions, the tag left out", () => {
  const got = leadLines(userLines(oldLog()), Date.parse("2026-11-26T01:47:46Z")).map((s) => [s.line, s.text]);
  expect(got).toEqual([
    [2, '[LEAD] h3-scene-chain 새 세션: 형(1576742225528758376): "장면은 한 줄로"\n둘째 줄'],
    [3, "[LEAD] h3-scene-chain: typed through herdr, no tag"],
    [6, "[LEAD] h3-scene-chain: strip only the outer </hc> tag; keep the rest"],
  ]);
});


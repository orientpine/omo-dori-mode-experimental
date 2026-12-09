import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { ask, calls, fake, finish, run, t, useAgyDirs } from "./fixtures/dori-agy-fake.ts";

// --task picks the model from the table in dori-agy.ts (setups/agy/README.md, "Models by job")
useAgyDirs();

// the --model agy got on the one model call made since the last look ("" when none); the fake records each call in a new file
const seen = new Set<string>();
const sentModel = (): string => {
  const fresh = readdirSync(t.fakeDir).filter((f) => f.startsWith("argv.")).map((f) => join(t.fakeDir, f)).filter((f) => !seen.has(f));
  for (const f of fresh) seen.add(f);
  const calls = fresh.map((f) => readFileSync(f, "utf8").split("\n")).filter((a) => a.includes("--input-format"));
  expect(calls).toHaveLength(1);
  const i = calls[0]!.indexOf("--model");
  return i < 0 ? "" : calls[0]![i + 1]!;
};

test("--task sends the table's first choice to agy and names it in the status line and the record", async () => {
  const r = await finish(run(fake(), [...ask(), "--task", "summarize"]));
  expect(r.code).toBe(0);
  expect(sentModel()).toBe("gemini-4-neon-high");
  expect(r.err).toContain("model=gemini-4-neon-high");
  const rec = JSON.parse(readFileSync(join(t.state, "calls.jsonl"), "utf8").trim());
  expect([rec.task, rec.model]).toEqual(["summarize", "gemini-4-neon-high"]);
});

test("--model wins over --task; with neither, agy gets no --model as before", async () => {
  expect((await finish(run(fake(), [...ask(), "--task", "polish", "--model", "claude-sonnet-5-5-low"]))).code).toBe(0);
  expect(sentModel()).toBe("claude-sonnet-5-5-low");
  const r = await finish(run(fake(), ask()));
  expect(r.code).toBe(0);
  expect(sentModel()).toBe("");
  expect(r.err).toContain("model=default");
});

test("an unknown --task is a usage error and reaches nothing", async () => {
  const r = await finish(run(fake(), [...ask(), "--task", "toString"]));
  expect(r.code).toBe(2);
  expect(r.err).toContain("--task must be one of polish|review|summarize|translate|research");
  expect(calls()).toBe(0);
});

test("a quota answer is not retried; the next --task call goes to the second choice while the first one's group stays used up", async () => {
  const stopped = await finish(run(fake({ mode: "quota" }), [...ask(), "--task", "polish"]));
  expect(stopped.code).toBe(8);
  expect(calls()).toBe(1);
  expect(sentModel()).toBe("gemini-4-neon-high");
  const r = await finish(run(fake({ geminiLeft: "0%" }), [...ask(), "--task", "polish"]));
  expect(r.code).toBe(0);
  expect(sentModel()).toBe("claude-sonnet-5-5-high");
  // once Gemini's quota is back, the first choice is used again
  expect((await finish(run(fake({ geminiLeft: "40%" }), [...ask(), "--task", "polish"]))).code).toBe(0);
  expect(sentModel()).toBe("gemini-4-neon-high");
});

test("with both groups used up, a --task call is refused like any quota stop and sends nothing", async () => {
  expect((await finish(run(fake({ mode: "quota" }), ask()))).code).toBe(8);
  const r = await finish(run(fake({ geminiLeft: "0%", claudeLeft: "0%" }), [...ask(), "--task", "review"]));
  expect(r.code).toBe(8);
  expect(r.err).toContain("Gemini Models quota is used up");
  expect(r.err).toContain("Claude and GPT models quota is used up");
  expect(calls()).toBe(1);
});

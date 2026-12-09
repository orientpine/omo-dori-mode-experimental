import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { agyReview, dataOf, LIGHT_MAX_CHANGED_LINES, LIMITS, weightOf } from "../../setups/agy/agy-review.ts";
import type { Ran, Runner } from "../src/run.ts";

// agy-review (setups/agy/agy-review.ts) with gh and dori-agy faked: the receipt folder is real, as dori review writes it
const head = "a".repeat(40);
const pr = "o/r#7";
const small = "diff --git a/src/x.ts b/src/x.ts\n--- a/src/x.ts\n+++ b/src/x.ts\n@@ -1 +1 @@\n-old\n+new\n";
let receipts = "";
beforeEach(() => {
  receipts = mkdtempSync(join(tmpdir(), "agy-review-test-"));
  mkdirSync(receipts, { recursive: true });
});
afterEach(() => rmSync(receipts, { recursive: true, force: true }));

const receipt = (verdict: "CLEAR" | "BLOCK"): void =>
  writeFileSync(join(receipts, `o__r_7@${head}.json`), JSON.stringify({ pr, sha: head, verdict, model: "default", at: 1, summary: "s" }));

type Agy = (argv: readonly string[], prompt: string) => Ran;
const world = (agy: Agy, diff = small) => {
  const calls: { argv: readonly string[]; env?: Readonly<Record<string, string | undefined>>; timeoutMs?: number }[] = [];
  const run: Runner = async (argv, opts = {}) => {
    calls.push({ argv, ...(opts.env ? { env: opts.env } : {}), ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}) });
    if (argv[0] === "gh" && argv[2] === "view") return { code: 0, out: JSON.stringify({ state: "OPEN", headRefOid: head, title: "t" }), err: "" };
    if (argv[0] === "gh" && argv[2] === "diff") return diff === "FAIL" ? { code: 1, out: "", err: "diff too large" } : { code: 0, out: diff, err: "" };
    if (argv[0] === "fake-agy") return agy(argv, readFileSync(argv[argv.indexOf("-f") + 1]!, "utf8"));
    return { code: 1, out: "", err: "unexpected" };
  };
  return { calls, review: () => agyReview({ run }, pr, { agy: "fake-agy", receipts, limits: LIMITS }) };
};
const ok = (verdict: string): Agy => () => ({ code: 0, out: `MEDIUM src/x.ts:1 thing\nVERDICT: ${verdict}`, err: "DORI_AGY_OK conversation=c-9 seconds=40 tokens=99 weight=light model=gemini-4-hydrogen-high" });
const flag = (argv: readonly string[], name: string): string | undefined => argv[argv.indexOf(name) + 1];

test("both reviewers CLEAR: combined CLEAR, exit 0, the same diff and review prompt went to agy", async () => {
  receipt("CLEAR");
  let sent = "";
  const w = world((argv, prompt) => {
    sent = prompt;
    return ok("CLEAR")(argv, prompt);
  });
  const r = await w.review();
  expect(r.code).toBe(0);
  expect(r.lines.at(-1)).toBe(`AGY_REVIEW ${pr} head=${head} verdict=CLEAR conversation=c-9 model=gemini-4-hydrogen-high review=CLEAR combined=CLEAR weight=light data=public`);
  expect(sent).toContain("+new");
  expect(sent).toContain("VERDICT: CLEAR");
  const agy = w.calls.find((c) => c.argv[0] === "fake-agy")!;
  expect([flag(agy.argv, "--task"), flag(agy.argv, "--weight"), flag(agy.argv, "--data")]).toEqual(["review", "light", "public"]);
  expect(agy.env?.["DORI_AGY_LOCK_WAIT"]).toBe("300");
  expect(agy.timeoutMs).toBe((600 + 300 + 60) * 1000);
});

test("agy BLOCK blocks a CLEAR review: combined BLOCK, exit 1, agy's findings printed above the line", async () => {
  receipt("CLEAR");
  const r = await world(ok("BLOCK")).review();
  expect(r.code).toBe(1);
  expect(r.lines.at(-1)).toContain("verdict=BLOCK conversation=c-9");
  expect(r.lines.at(-1)).toContain("review=CLEAR combined=BLOCK");
  expect(r.lines[0]).toContain("MEDIUM src/x.ts:1");
});

test("agy unavailable (quota): the review receipt alone decides, marked agy 못 봄, and no stderr text leaks", async () => {
  receipt("CLEAR");
  const quota: Agy = () => ({ code: 8, out: "", err: "DORI_AGY_QUOTA group=gemini secret-ish detail token=abc" });
  const r = await world(quota).review();
  expect(r.code).toBe(0);
  expect(r.lines).toEqual([`AGY_REVIEW ${pr} head=${head} verdict=not-reviewed reason="agy 못 봄: quota (exit 8, DORI_AGY_QUOTA)" review=CLEAR combined=CLEAR weight=light data=public`]);
  receipt("BLOCK");
  const timedOut: Agy = () => ({ code: 124, out: "", err: "killed by SIGKILL (timeout)" });
  const t = await world(timedOut).review();
  expect(t.code).toBe(1);
  expect(t.lines.at(-1)).toContain('reason="agy 못 봄: timeout (exit 124)" review=BLOCK combined=BLOCK');
});

test("a BLOCK review is not cleared by agy; agy without a verdict keeps its conversation id; an unreadable diff leaves the review alone", async () => {
  receipt("BLOCK");
  expect((await world(ok("CLEAR")).review()).lines.at(-1)).toContain("verdict=CLEAR conversation=c-9 model=gemini-4-hydrogen-high review=BLOCK combined=BLOCK");
  receipt("CLEAR");
  const silent: Agy = () => ({ code: 0, out: "looks fine", err: "DORI_AGY_OK conversation=c-3 model=gemini-4-neon-high" });
  const s = await world(silent).review();
  expect(s.code).toBe(0);
  expect(s.lines).toEqual([`AGY_REVIEW ${pr} head=${head} verdict=not-reviewed reason="agy 못 봄: no VERDICT line" conversation=c-3 model=gemini-4-neon-high review=CLEAR combined=CLEAR weight=light data=public`]);
  const w = world(ok("BLOCK"), "FAIL");
  const f = await w.review();
  expect(f.code).toBe(0);
  expect(f.lines).toEqual([`AGY_REVIEW ${pr} head=${head} verdict=not-reviewed reason="agy 못 봄: the PR diff could not be read (exit 1)" review=CLEAR combined=CLEAR`]);
  expect(w.calls.some((c) => c.argv[0] === "fake-agy")).toBe(false);
  writeFileSync(join(receipts, `o__r_7@${head}.json`), "{not json");
  expect((await world(ok("CLEAR")).review()).code).toBe(3);
});

test("no dori review receipt at the head yet: no combined verdict, exit 3", async () => {
  const r = await world(ok("CLEAR")).review();
  expect(r.code).toBe(3);
  expect(r.lines.at(-1)).toContain("review=none combined=none");
});

test("--data follows the changed paths and lines; personal wins over company", async () => {
  const file = (path: string, line: string): string => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -0,0 +1 @@\n+${line}\n`;
  expect(dataOf(small)).toEqual({ data: "public" });
  expect(dataOf(file("notes/private/a.md", "x")).data).toBe("personal");
  expect(dataOf(file("src/a.ts", "call 010-1234-5678")).data).toBe("personal");
  expect(dataOf(file("src/a.ts", 'to: "kim@corp-mail.co.kr"')).data).toBe("personal");
  expect(dataOf(file("src/a.ts", "Co-authored-by: x <1+x@users.noreply.github.com>")).data).toBe("public");
  expect(dataOf(file("setups/vault-read/a.ts", "x")).data).toBe("company");
  expect(dataOf(file("setups/moodori-vpn-keep/mis-status.ts", "x")).data).toBe("company");
  expect(dataOf(file("src/permissions.ts", "x")).data).toBe("public");
  expect(dataOf(file("src/a.ts", "// 대외비 표")).data).toBe("company");
  expect(dataOf(file("setups/vault-read/a.ts", "x") + file("private/b.md", "y")).data).toBe("personal");
  expect(dataOf('diff --git "a/private/\\352\\260\\200.md" "b/private/\\352\\260\\200.md"\n--- "a/private/\\352\\260\\200.md"\n+++ "b/private/\\352\\260\\200.md"\n@@ -1 +1 @@\n-a\n+b\n').data).toBe("personal");
  expect(dataOf(file("private/my file.md", "x")).data).toBe("personal");
  expect(dataOf(file("src/vault_read/a.ts", "x")).data).toBe("company");
  expect(dataOf(`${small.replace("@@ -1 +1 @@", "@@ -1,2 +1,2 @@\n call 010-9876-5432")}`).data).toBe("personal");
  expect(dataOf(small, "대외비 자료 정리").data).toBe("company");
  expect(dataOf(file("src/a.ts", "id 900101-5234567")).data).toBe("personal");
  receipt("CLEAR");
  const w = world(ok("CLEAR"), file("setups/vault-read/a.ts", "x"));
  const r = await w.review();
  expect(flag(w.calls.find((c) => c.argv[0] === "fake-agy")!.argv, "--data")).toBe("company");
  expect(r.lines.at(-1)).toContain('data=company data_why="path part vault"');
});

test("weight: a small diff is light (Hydrogen), a larger one normal (Neon)", () => {
  const lines = (n: number, line = (i: number) => `+l${i}`): string => `diff --git a/a b/a\n--- a/a\n+++ b/a\n${Array.from({ length: n }, (_, i) => line(i)).join("\n")}\n`;
  expect(weightOf(lines(LIGHT_MAX_CHANGED_LINES))).toBe("light");
  expect(weightOf(lines(LIGHT_MAX_CHANGED_LINES + 1))).toBe("normal");
  // removed SQL comments ("--- x" in the diff) are changed lines, not file headers
  expect(weightOf(lines(LIGHT_MAX_CHANGED_LINES + 1, (i) => `--- note ${i}`))).toBe("normal");
});

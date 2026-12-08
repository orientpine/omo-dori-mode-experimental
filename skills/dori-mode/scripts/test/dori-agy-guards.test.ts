import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { alive, ask, calls, fake, finish, run, t, TOOL, useAgyDirs, waitFor } from "./fixtures/dori-agy-fake.ts";

// the guards review 1 of #582 found open: the private-path check, the quota group, a killed supervisor, raw agy errors
useAgyDirs();

test("a prompt in private/ is refused however it is named: relative from inside private/, or through a link from outside", async () => {
  const bin = fake();
  const priv = join(t.dir, "private");
  mkdirSync(priv);
  writeFileSync(join(priv, "note.txt"), "plain text");
  symlinkSync(join(priv, "note.txt"), join(t.dir, "link.txt"));
  const inside = Bun.spawn([TOOL, "-f", "note.txt", "--data", "public"], { cwd: priv, env: { ...process.env, DORI_AGY_BIN: bin, DORI_AGY_STATE: t.state }, stdout: "pipe", stderr: "pipe" });
  expect((await finish(inside)).code).toBe(9);
  expect((await finish(run(bin, ask(join(t.dir, "link.txt"))))).code).toBe(9);
  expect(calls()).toBe(0);
});

test("after a quota answer with no --model, a used-up group of any model keeps the stop, since agy may default to it", async () => {
  expect((await finish(run(fake({ mode: "quota" }), ask()))).code).toBe(8);
  const r = await finish(run(fake({ geminiLeft: "50%", claudeLeft: "0%" }), ask()));
  expect(r.code).toBe(8);
  expect(r.err).toContain("DORI_AGY_QUOTA");
  expect(calls()).toBe(1);
  expect((await finish(run(fake({ geminiLeft: "50%", claudeLeft: "0%" }), [...ask(), "--model", "gemini-4-neon-high"]))).code).toBe(0);
  expect(calls()).toBe(2);
});

test("killing the supervising bun ends agy and everything it started", async () => {
  const p = run(fake({ sleep: 300, child: true }), ask());
  await waitFor(join(t.fakeDir, "started"));
  // the wrapper execs flock, whose child is the bun process that supervises agy
  const bun = Number(Bun.spawnSync(["pgrep", "-P", String(p.pid)]).stdout.toString().trim().split("\n")[0]);
  expect(bun > 0).toBe(true);
  process.kill(bun, "SIGTERM");
  await finish(p);
  expect(alive(Number(readFileSync(join(t.fakeDir, "pid"), "utf8")))).toBe(false);
  expect(alive(Number(readFileSync(join(t.fakeDir, "childpid"), "utf8")))).toBe(false);
});

test("an agy error is reported by kind, never with agy's own text, which may quote the prompt or the answer", async () => {
  const quoted = await finish(run(fake({ mode: "error", errorText: "bad request near PROMPT-SECRET-7 and ANSWER-SECRET-42" }), ask()));
  expect(quoted.code).toBe(6);
  expect(quoted.err).toContain("DORI_AGY_ERROR status=ERROR");
  expect(quoted.err).not.toContain("SECRET");
  const auth = await finish(run(fake({ mode: "error", errorText: "You are not logged into Antigravity" }), ask()));
  expect(auth.code).toBe(6);
  expect(auth.err).toContain("kind=auth");
});

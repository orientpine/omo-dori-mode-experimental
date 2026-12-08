import { expect, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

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
  // that Gemini call lifted only Gemini's stop: the used-up Claude group stays stopped
  expect((await finish(run(fake({ geminiLeft: "50%", claudeLeft: "0%" }), [...ask(), "--model", "claude-opus-5-5"]))).code).toBe(8);
  expect(calls()).toBe(2);
});

test("a stop from one group never holds back another, and is still there when its own group is asked again", async () => {
  expect((await finish(run(fake({ mode: "quota" }), [...ask(), "--model", "claude-opus-5-5"]))).code).toBe(8);
  expect((await finish(run(fake({ claudeLeft: "0%" }), [...ask(), "--model", "gemini-4-neon-high"]))).code).toBe(0);
  expect((await finish(run(fake({ claudeLeft: "0%" }), [...ask(), "--model", "claude-opus-5-5"]))).code).toBe(8);
  expect(calls()).toBe(2);
});

test("stopping dori-agy by the pid it was started with ends agy and everything it started, and frees the lock", async () => {
  const bin = fake({ sleep: 300, child: true });
  const p = run(bin, ask());
  await waitFor(join(t.fakeDir, "childpid"));
  process.kill(p.pid, "SIGTERM");
  expect((await finish(p)).code).toBe(143);
  expect(alive(Number(readFileSync(join(t.fakeDir, "pid"), "utf8")))).toBe(false);
  expect(alive(Number(readFileSync(join(t.fakeDir, "childpid"), "utf8")))).toBe(false);
  expect((await finish(run(fake(), ask(), { DORI_AGY_LOCK_WAIT: "0" }))).code).toBe(0);
});

test("agy always works in the tool's own empty folder: there is no --cwd to point it at other files", async () => {
  const bin = fake();
  expect((await finish(run(bin, [...ask(), "--cwd", t.dir]))).code).toBe(2);
  expect(calls()).toBe(0);
  expect((await finish(run(bin, ask()))).code).toBe(0);
  const [cwdFile] = readdirSync(t.fakeDir).filter((f) => f.startsWith("cwd."));
  expect(readFileSync(join(t.fakeDir, cwdFile!), "utf8").trim()).toBe(join(t.state, "work"));
});

test("a prompt file that does not exist is a usage error, not a crash", async () => {
  const r = await finish(run(fake(), ask(join(t.dir, "no-such-prompt.txt"))));
  expect(r.code).toBe(2);
  expect(r.err).toContain("DORI_AGY_USAGE");
  expect(calls()).toBe(0);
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

test("a quota stop lifts only on a usage answer that reads: a failed agy usage or an unreadable value keeps it", async () => {
  expect((await finish(run(fake({ mode: "quota" }), ask()))).code).toBe(8);
  expect((await finish(run(fake({ usageFail: true }), ask()))).code).toBe(8);
  expect((await finish(run(fake({ geminiLeft: "n/a" }), ask()))).code).toBe(8);
  expect(calls()).toBe(1);
  expect((await finish(run(fake({ geminiLeft: "40%" }), ask()))).code).toBe(0);
});

test("saved agy settings that widen what it may read or run refuse the call before anything is sent; harmless ones do not", async () => {
  const bin = fake();
  const settings = join(t.dir, ".gemini/antigravity-cli/settings.json");
  mkdirSync(dirname(settings), { recursive: true });
  for (const widening of [{ permissions: { allow: ["read_file(/home)"] } }, { allowNonWorkspaceAccess: true }, { toolPermission: "always-proceed" }, { toolPermission: "proceed-in-sandbox" }, { toolPermission: "some-new-preset" }]) {
    writeFileSync(settings, JSON.stringify(widening));
    const r = await finish(run(bin, ask()));
    expect(r.code).toBe(10);
    expect(r.err).toContain("DORI_AGY_PERMISSIONS");
  }
  writeFileSync(settings, "{ not json");
  expect((await finish(run(bin, ask()))).code).toBe(10);
  expect(calls()).toBe(0);
  writeFileSync(settings, JSON.stringify({ altScreenMode: "never", toolPermission: "strict", permissions: { deny: ["read_file(*)"] } }));
  expect((await finish(run(bin, ask()))).code).toBe(0);
});

test("context agy would put into the prompt (personal rules, manifests, hooks, plugins, or rules in the workspace) refuses the call before anything is sent", async () => {
  const bin = fake();
  const work = join(t.state, "work");
  for (const source of [".gemini/GEMINI.md", ".gemini/config/AGENTS.md", ".gemini/config/rules/private.md", ".gemini/config/rules.json", ".gemini/config/hooks.json", ".gemini/config/plugins/p/plugin.json", "state/work/AGENTS.md", "state/work/.agents/rules/r.md"]) {
    const path = join(t.dir, source);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "{}");
    const r = await finish(run(bin, ask()));
    expect(r.code).toBe(11);
    expect(r.err).toContain("DORI_AGY_CONTEXT");
    // the first three parts are the file itself or the folder agy reads (rules/, plugins/, .agents/)
    rmSync(join(t.dir, source.split("/").slice(0, 3).join("/")), { recursive: true, force: true });
  }
  expect(calls()).toBe(0);
  mkdirSync(work, { recursive: true });
  expect((await finish(run(bin, ask()))).code).toBe(0);
});

test("folders above the work folder count only inside a repository, as in agy: the installer's ~/.agents is no obstacle", async () => {
  const bin = fake();
  mkdirSync(join(t.dir, ".agents/skills/dori-mode"), { recursive: true });
  writeFileSync(join(t.dir, ".agents/skills/dori-mode/SKILL.md"), "dori");
  writeFileSync(join(t.dir, "AGENTS.md"), "home rules");
  expect((await finish(run(bin, ask()))).code).toBe(0);
  mkdirSync(join(t.dir, ".git"));
  const inRepo = await finish(run(bin, ask()));
  expect(inRepo.code).toBe(11);
  expect(inRepo.err).toContain(join(t.dir, "AGENTS.md"));
});
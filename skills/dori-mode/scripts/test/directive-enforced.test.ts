import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";

import { enforcerGone } from "../src/directive-enforced.ts";
import { COMMON_LEDGER, ledgerProblems, ledgerTable, loadLedger, textDirectives } from "../src/directives.ts";
import { withState } from "./fakes.ts";

let state: ReturnType<typeof withState>;
beforeEach(() => {
  state = withState();
});
afterEach(() => state.done());

const write = async (name: string, text: string) => {
  const path = join(state.dir, name);
  await Bun.write(path, text);
  return path;
};
const entry = (id: string, enforced: { by: string; token: string } | undefined, mode = "code") => ({
  id,
  name: `${id} 이름`,
  by: "lead",
  basis: "fixture basis line",
  rule: `${id} 규칙 문장이다.`,
  date: "2026-11-17",
  source: "https://discord.com/channels/1/2/3",
  scope: { all: true },
  mode,
  ...(enforced ? { enforced } : {}),
});
// a local layer with one code entry whose check is in a file, and one whose token is not there (the check was removed)
const ledgerWith = async (checkText: string) => {
  const check = await write("check.ts", checkText);
  const local = { entries: [entry("kept-check", { by: `${check}:refuse`, token: "KEPT_REFUSED" }), entry("lost-check", { by: `${check}:refuse`, token: "LOST_REFUSED" })] };
  return { common: COMMON_LEDGER, local: await write("local.json", JSON.stringify(local)) };
};

test("a code entry needs its check named (enforced by and token); a host ledger may point a fork entry at a check outside the fork", async () => {
  const ledger = loadLedger({ directives: await ledgerWith('throw new Error("KEPT_REFUSED x");') });
  const base = ledger.entries.find((e) => e.id === "kept-check")!;
  const { enforced: _e, ...unchecked } = base;
  const { rule: _r, ...noText } = base;
  expect(ledgerProblems(ledger)).toEqual([]);
  expect(ledgerProblems({ ...ledger, entries: [unchecked] })).toEqual(["directive kept-check: a code directive needs enforced { by, token } (the check that enforces it)"]);
  expect(ledgerProblems({ ...ledger, entries: [{ ...base, enforced: { by: base.enforced!.by, token: "has space" } }] })[0]).toContain("enforced.token must be");
  expect(ledgerProblems({ ...ledger, entries: [{ ...noText, by: "owner" }] })).toEqual(["directive kept-check: a code directive needs words or a rule (it goes into the lead's hints again when its check is gone)"]);
  expect(ledgerProblems({ ...ledger, entries: [{ ...base, layer: "common" }] })).toEqual([]);
  expect(ledgerProblems({ ...ledger, entries: [{ ...base, mode: "nope" as "code" }] })[0]).toBe("directive kept-check: mode must be inject|require|lead|code");
});

test("a code entry stays out of the lead's hints while its check is in the code; a check that is gone puts it back as inject", async () => {
  const directives = await ledgerWith('throw new Error("KEPT_REFUSED x");');
  const loaded = loadLedger({ directives });
  expect(loaded.entries.find((e) => e.id === "kept-check")?.mode).toBe("code");
  expect(loaded.entries.find((e) => e.id === "lost-check")).toMatchObject({ mode: "inject", gone: { why: `token LOST_REFUSED is no longer in ${join(state.dir, "check.ts")}`, from: "code" } });
  // the lead's hints (an owner message, a thread he opens) leave it out while the check stands
  // both keyed to one word, as an owner message would call them
  const keyed = { ...loaded, entries: loaded.entries.map((e) => (e.id.endsWith("-check") ? { ...e, scope: { keywords: ["점검"] } } : e)) };
  expect(textDirectives("점검해", keyed).map((x) => x.e.id)).toEqual(expect.not.arrayContaining(["kept-check"]));
  expect(textDirectives("점검해", keyed).map((x) => x.e.id)).toContain("lost-check");
});

test("the ledger table says which check enforces an entry, and that a check is gone", async () => {
  const table = ledgerTable(loadLedger({ directives: await ledgerWith('"KEPT_REFUSED"') }));
  expect(table).toMatch(/\| kept-check \|.*\| 코드가 강제함\(KEPT_REFUSED\) \| 로컬 \|$/m);
  expect(table).toMatch(/\| lost-check \|.*\| 주입 · 검사 사라짐\(token LOST_REFUSED is no longer in .*check\.ts\) \| 로컬 \|$/m);
  expect(table).toMatch(/\| docs-same-pr \|.*\| 주입 · 코드가 강제함\(DOCS_UNTOUCHED\) \| 포크 \|$/m);
});

test("an entry of another mode whose check is gone keeps its mode, and the table says the check is gone (review 1 of #493)", async () => {
  const check = await write("check.ts", "nothing here");
  const local = { entries: [entry("lead-check", { by: `${check}:refuse`, token: "LEAD_REFUSED" }, "lead")].map((e) => ({ ...e, check: "none" })) };
  const directives = { common: COMMON_LEDGER, local: await write("local.json", JSON.stringify(local)) };
  const loaded = loadLedger({ directives });
  expect(loaded.entries.find((e) => e.id === "lead-check")).toMatchObject({ mode: "lead", gone: { from: "lead" } });
  expect(ledgerTable(loaded)).toMatch(/\| lead-check \|.*\| 리드 행동\(기계 확인 없음, intent-check가 읽음\) · 검사 사라짐\(token LEAD_REFUSED is no longer in .*check\.ts\) \| 로컬 \|$/m);
});

test("a host line whose enforced is not { by, token } is left out by the tolerant load and the fork entry stands (review 1 of #493)", async () => {
  const directives = { common: COMMON_LEDGER, local: await write("local.json", JSON.stringify({ entries: [{ id: "docs-same-pr", enforced: null }, { id: "skill-check", enforced: { by: 3, token: "X" } }] })) };
  const loaded = loadLedger({ directives }, { tolerant: true });
  expect(loaded.skipped?.filter((l) => l.includes("enforced"))).toEqual([
    "DIRECTIVES_LOCAL_SKIP docs-same-pr: its local line is left out and the fork entry stands (enforced must be { by, token })",
    "DIRECTIVES_LOCAL_SKIP skill-check: its local line is left out and the fork entry stands (enforced.by must name the file (and symbol) of the check; enforced.token must be the check's refusal or warning token (letters, digits, _ . -))",
  ]);
  expect(loaded.entries.find((e) => e.id === "docs-same-pr")?.enforced?.token).toBe("DOCS_UNTOUCHED");
});

test("a check path that is a directory or cannot be read does not stop the load: the entry falls back as gone (review 2 of #493)", async () => {
  const local = { entries: [entry("dir-check", { by: `${state.dir}:refuse`, token: "DIR_REFUSED" })] };
  const directives = { common: COMMON_LEDGER, local: await write("local.json", JSON.stringify(local)) };
  const e = loadLedger({ directives }).entries.find((x) => x.id === "dir-check");
  expect(e?.mode).toBe("inject");
  expect(e?.gone?.why).toStartWith(`${state.dir} cannot be read (`);
});

test("every check the fork ledger names is in this checkout (renaming a token means updating the ledger in the same change)", () => {
  const fork = loadLedger({ directives: { common: COMMON_LEDGER, local: "" } });
  const named = fork.entries.filter((e) => e.enforced);
  expect(named.length).toBeGreaterThan(0);
  expect(named.flatMap((e) => (enforcerGone(e.enforced!) ? [`${e.id}: ${enforcerGone(e.enforced!)}`] : []))).toEqual([]);
});

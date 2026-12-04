import { afterEach, beforeEach, expect, test } from "bun:test";
import { readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";

import { auditOrReport, auditStampPath, checkMeaning, dailyAuditHook, dailyAuditSince, leadThreadGaps, linkRows, meaningCachePath, memoryRepoFor, pushLinks, runDirectiveAudit } from "../src/directive-audit.ts";
import { loadConfig } from "../src/config.ts";
import { freshnessTick } from "../src/freshness.ts";
import { run as realRun } from "../src/run.ts";
import { appliesWhy, checkedLedger, COMMON_LEDGER, directiveLine, directiveText, ledgerProblems, loadLedger, retiredError, scopeContext, textDirectives, trimProblem } from "../src/directives.ts";
import type { Runner } from "../src/run.ts";
import { messageLines } from "../src/directive-hints.ts";
import { eightSteps, launchLane, renderBrief, uiSteps } from "../src/launch.ts";
import { depsFor, fakeClock, fakeRunner, newWorld, sent, withState, type World } from "./fakes.ts";

let state: ReturnType<typeof withState>;
let world: World;
beforeEach(() => {
  state = withState();
  world = newWorld();
});
afterEach(() => state.done());

const T0 = Date.parse("2026-10-16T06:00:00Z");
const fields = "ulw\n\n[목표] 로그인 고침\n[끝난 상태] x\n[사용자와 장면] y\n[넘으면 안 되는 선] 없음\n\n위치: ~/app\n";
const write = async (name: string, text: string) => {
  const path = join(state.dir, name);
  await Bun.write(path, text);
  return path;
};
// a host layer like the owner's: a repo directive, a learning one, and the names the lead uses for them
const local = {
  entries: [
    { id: "options-ledger", name: "옵션 장부·순서 기록", by: "owner", basis: "fixture basis line", words: "내가 이것저것 시도하는 옵션들이 실제로 얼마나 학습에 유용했는지 내가 요청할 때마다 다 표로 정리되어 있었으면 좋겠어", prompt: "형이 시도하는 옵션들이 학습에 얼마나 유용했는지 형이 요청할 때마다 모두 표로 정리되어 있게 한다.", rule: "같은 커밋에서 옵션 장부 줄을 갱신한다.", date: "2026-10-16", source: "https://discord.com/channels/1/2/3", scope: { repos: ["hr35-isaac"] }, mode: "inject" },
    { id: "no-rl-here", name: "이 PC 학습 금지", by: "owner", basis: "fixture basis line", words: "이 PC에서는 강화학습 자체는 하지 말고 테스트 같은 거는 가끔 가끔 돌려도 돼", prompt: "이 PC에서는 강화학습 자체는 하지 않는다. 테스트 같은 것은 가끔 돌려도 된다.", date: "2026-10-15", source: "https://discord.com/channels/1/2/4", scope: { kinds: ["learning", "gpu"] }, mode: "inject" },
    { id: "gpu-rule", name: "GPU 규칙", by: "owner", basis: "fixture basis line", words: "Gpu제한 같은거 모두 없애", prompt: "GPU 제한 같은 것은 모두 없앤다.", date: "2026-10-15", source: "x", scope: { kinds: ["gpu"] }, mode: "inject" },
    { id: "docs-same-pr", source: "https://discord.com/channels/1/2/5" },
  ],
  reviewed: ["900"],
};
const ledgerDeps = async (patch = {}) => depsFor(world, fakeClock(T0), state.dir, { directives: { common: COMMON_LEDGER, local: await write("local.json", JSON.stringify(local)) }, watchLog: join(state.dir, "watch.log"), ...patch });
const input = (brief: string, extra = {}) => ({ key: "lane-a", title: "t", brief, done: 'command ["bun","test"]', cwd: "/work/hr35-isaac", goal: "g", noThread: "test lane", ...extra });
const count = (text: string, s: string) => text.split(s).length - 1;

// owner Q738 (2026-12-04): what a lane must keep is held by checks in the code, not by text launch adds to its brief
test("launch puts the lead's brief in as written: no directive of the ledger, no step block, and a brief without the four fields still launches", async () => {
  const deps = await ledgerDeps({ backend: "aoe", leadPane: "aoe_Dori_0a1b2c3d" });
  // in scope for every directive kind the ledger had launch add: all lanes (docs-same-pr), the repo (options-ledger), UI words
  const bare = "ulw\n\n대시보드 화면의 프론트엔드 디자인을 고친다\n";
  const brief = await write("bare.md", bare);
  const r = await renderBrief(deps, input(brief));
  expect(r.text.startsWith(bare)).toBe(true);
  for (const block of [await eightSteps(), await uiSteps(), "## 형 지침", "[형 지침 ", "[리드 규칙 "]) expect(r.text).not.toContain(block);
  expect(r.lines).toEqual([]);
  const l = await launchLane(deps, input(brief));
  expect((await deps.registry.read("lane-a"))?.pane).toBe(l.lane.pane);
  expect(count(await Bun.file(brief).text(), "## Lane footer")).toBe(1);
});

test("the fork ledger validates, carries the template's directives and holds no links, paths or ids; a local entry overrides by id", async () => {
  const fork = loadLedger({ directives: { common: COMMON_LEDGER, local: "" } });
  expect(ledgerProblems(fork)).toEqual([]);
  expect(fork.entries.map((e) => e.id)).toEqual(expect.arrayContaining(["eight-steps", "four-fields", "ui-steps", "docs-same-pr", "lane-thread", "ledger-same-day"]));
  expect(await Bun.file(COMMON_LEDGER).text()).not.toMatch(/discord(?:app)?\.com|\/home\/|~\/|\d{15,}/);
  const both = loadLedger((await ledgerDeps()).config);
  expect(ledgerProblems(both)).toEqual([]);
  const docs = both.entries.find((e) => e.id === "docs-same-pr");
  expect(docs?.source).toBe("https://discord.com/channels/1/2/5");
  expect(docs?.words).toBe("세션에서 작업 시 문서를 업데이트 하게 해당 프로젝트 지침에 추가해");
  expect(docs?.layer).toBe("common");
  // a rule the lead set never carries the owner's words: what he said that led to it is its trigger
  expect(both.entries.filter((e) => e.by === "lead").every((e) => !e.words && e.rule)).toBe(true);
  const lead = both.entries.find((e) => e.by === "lead")!;
  expect(ledgerProblems({ ...both, entries: [{ ...lead, words: "형 말처럼 붙인 문장" }] })).toEqual([`directive ${lead.id}: a lead rule has no owner words (put what he said in trigger)`]);
  // his words are never cut short: an ellipsis in words is refused, and no entry of either layer has one
  expect(ledgerProblems({ ...both, entries: [{ ...both.entries.find((e) => e.by === "owner" && e.words)!, words: "앞부분 … 뒷부분" }] })[0]).toContain("words cut with an ellipsis");
  expect(ledgerProblems({ ...both, entries: [{ ...both.entries.find((e) => e.by === "owner" && e.words)!, words: "앞부분... 뒷부분" }] })[0]).toContain("words cut with an ellipsis");
  expect(both.entries.filter((e) => /…|\.\.\./.test(e.words ?? "")).map((e) => e.id)).toEqual([]);
  expect(directiveText(lead)).toBe(`[리드 규칙 ${lead.id}]\n${lead.rule}`);
  expect(ledgerProblems({ ...both, entries: [...both.entries, { ...both.entries[0], id: "Bad Id", mode: "inject", scope: { kinds: ["nope"] } } as never] })).toEqual(["directive Bad Id: id must be lowercase words with -", "directive Bad Id: unknown kind nope"]);
});

test("words are his original with only fillers and whole sentences left out: a reworded, reordered, added or half-cut sentence fails the check", async () => {
  const both = loadLedger((await ledgerDeps()).config);
  const fillers = ["알겠어", "아 그리고", "짱돌아"];
  const original = "짱돌아 알겠어 이건 꼭 해줘. 아 그리고 저것도 정리해 너무 원문 그대로다…..모든 지침은 유지해 / 오늘은 쉬어";
  const trim = (words: string) => trimProblem(original, words, fillers);
  // fillers, the ellipsis and his last message left out; or his first sentence
  expect(trim("이건 꼭 해줘. 저것도 정리해 너무 원문 그대로다 모든 지침은 유지해")).toBeUndefined();
  expect(trim("저것도 정리해 너무 원문 그대로다 모든 지침은 유지해 / 오늘은 쉬어")).toBeUndefined();
  for (const bad of [
    "이건 해줘. 저것도 정리해 너무 원문 그대로다 모든 지침은 유지해", // a word of his (꼭) left out
    "이건 꼭 해줘. 저것도 정리해 모든 지침은 유지해", // part of a sentence left out
    "이건 꼭 해줘. 저것도 정리해 너무 원문 그대로다 모든 지침은 반드시 유지해", // a word added
    "저것도 정리해 이건 꼭 해줘. 모든 지침은 유지해", // reordered
    "이건 꼭 해 줘. 저것도 정리해 너무 원문 그대로다 모든 지침은 유지해", // a word of his rewritten
  ])
    expect(trim(bad)).toContain("words is not his original");
  // the ledger check holds every entry with an original to it, with the ledger's fillers
  const owner = both.entries.find((e) => e.by === "owner" && e.words)!;
  expect(ledgerProblems({ ...both, fillers, entries: [{ ...owner, original, words: "이건 꼭 해줘. 저것도 정리해 모든 지침은 유지해" }] })[0]).toContain("words is not his original");
  expect(ledgerProblems({ ...both, fillers, entries: [{ ...owner, original, words: "이건 꼭 해줘. 저것도 정리해 너무 원문 그대로다 모든 지침은 유지해" }] })).toEqual([]);
  // a speech-to-text error is corrected only through fixes, each one found in original
  expect(trimProblem("기간 내 다이제스트 붙여줄게요", "기관메일 다이제스트 붙여줘", [], [["기간 내", "기관메일"], ["붙여줄게요", "붙여줘"]])).toBeUndefined();
  expect(trimProblem("기간 내 다이제스트 붙여줄게요", "기관메일 다이제스트 붙여줘", [])).toContain("words is not his original");
});

test("via must name another inject entry with its own text", async () => {
  const repoRule = (id: string, rule: string) => ({ id, name: id, by: "owner", basis: "fixture basis line", words: "", rule, date: "2026-07-14", source: "x", scope: { repos: ["hr35-isaac"] }, mode: "inject", via: "repo-rules" });
  const pointer = { id: "repo-rules", name: "저장소 규칙", by: "lead", basis: "fixture basis line", rule: "이 저장소 AGENTS.md의 규칙을 읽고 그대로 따른다.", date: "2026-10-20", source: "x", scope: { repos: ["hr35-isaac"] }, mode: "inject" };
  const withPointer = { ...local, entries: [...local.entries, repoRule("rule-a", "규칙 A 원문"), repoRule("rule-b", "규칙 B 원문"), pointer] };
  const deps = await ledgerDeps({ directives: { common: COMMON_LEDGER, local: await write("pointer.json", JSON.stringify(withPointer)) }, backend: "aoe" });
  const ledger = loadLedger(deps.config);
  expect(ledgerProblems(ledger)).toEqual([]);
  // via must name another inject entry with its own text
  const bad = (via: string) => ledgerProblems({ ...ledger, entries: ledger.entries.map((e) => (e.id === "rule-a" ? { ...e, via } : e)) });
  expect(bad("nope")).toEqual(["directive rule-a: via nope must name another inject entry with its own text and no via"]);
  expect(bad("rule-b")).toEqual(["directive rule-a: via rule-b must name another inject entry with its own text and no via"]);
});

test("scope comes from the work, not from names or quotes: a brief about directives is not UI, learning, GPU or autophagy work", async () => {
  const ledger = loadLedger((await ledgerDeps()).config);
  // the brief that opened this feature's lane: it names the UI steps, the PC rule and the scopes, and does none of that work
  const meta = [
    "[목표] 형 10/16 13:56 KST 원문: \"앞으로 내가 설정한 지침이 절대로 빠지지 않도록 강제하는 프로세스 만들고 도리에도 푸쉬해줘\". 형이 정한 지침이 lane 브리프에서 빠지지 않게 기계로 강제하는 프로세스를 dori 포크에 만들고 푸시.",
    "[끝난 상태] (1) 지침 장부: 적용 범위(모든 lane / UI / 학습 / 릴리스·외부효과 / 노드·GPU / 오토파지 / 특정 저장소 등). 지금 지침에서 채움: 8단계 틀, UI 7단계, 이 PC 학습 금지, GPU 규칙, 관문 통과 시 미룬 결정 찾기, 승인 표 \"코드에 있음\" 열, 결과 본 뒤 바꾼 정의 표시, 문서 갱신 규칙, 옵션 장부·순서 기록 등 — 출처는 각 저장소 AGENTS.md(hr35·cytoplasm). (2) 강제: dori launch가 --ui·--cwd 저장소로 판정. (5) 시험, 문서, PR 머지·푸시, 재시작.",
  ].join("\n");
  const ctx = scopeContext(meta, ledger, { repo: "src" });
  expect(ctx.uiFromText).toEqual([]);
  expect(ctx.kinds).toEqual({});
  // the same words as work
  expect(scopeContext("[목표] 대시보드 화면을 고친다. 프론트엔드 디자인", ledger, { repo: "app" }).uiFromText.length).toBeGreaterThan(0);
  const rl = scopeContext("E7 강화학습 학습을 노드에서 돌리고 보상 항을 고친다. 체크포인트는 iter 400.", ledger, { repo: "x" });
  expect(Object.keys(rl.kinds).sort()).toEqual(["learning"]);
});

test("directive-audit: gaps of the day go to the watch log and one summary to the lead; a day without gaps stays quiet; a brief is not read against the ledger", async () => {
  const deps = await ledgerDeps();
  const clean = { key: "clean", title: "c", thread: "discord:42", brief: await write("clean.md", "ulw\n\nfix the login loop\n"), done: "x", cwd: "/work/hr35-isaac", openedAt: "2026-10-16T05:00:00.000Z" };
  await deps.registry.write(clean);
  // an older lane is outside the window
  await deps.registry.write({ ...clean, key: "old", thread: "none", brief: "/nope.md", openedAt: "2026-10-14T00:00:00.000Z" });
  const inbox = await write("inbox.jsonl", "");
  const quiet = await runDirectiveAudit(deps, { since: "2026-10-15T06:00:00.000Z", inbox, owner: "7" });
  expect(quiet.lines).toEqual(["DIRECTIVE_AUDIT_OK since 2026-10-15T06:00:00.000Z: 1 lanes and the owner's messages read against 54 directives, no gap"]);
  expect(await Bun.file(deps.config.watchLog).exists()).toBe(false);
  expect(sent(world)).toEqual([]);
  // a lane with no thread, and a standing directive of the owner nobody put in the ledger
  const afterLedger = "2099-01-01T00:00:00.000Z";
  await deps.registry.write({ ...clean, key: "gappy", thread: "none", brief: await write("gappy.md", fields), cwd: "/work/hr35-isaac", openedAt: afterLedger });
  await Bun.write(inbox, [
    JSON.stringify({ ts: "2026-10-16T04:00:00.123456+00:00", id: "777", guild_id: "1", channel_id: "2", author_id: "7", content: "앞으로 lane 보고는 항상 표로 해" }),
    JSON.stringify({ ts: "2026-10-16T04:01:00+00:00", id: "900", author_id: "7", content: "앞으로 이건 지침 아님" }),
    JSON.stringify({ ts: "2026-10-16T04:02:00+00:00", id: "901", author_id: "8", content: "앞으로 항상 이렇게" }),
    JSON.stringify({ ts: "2026-10-16T04:03:00+00:00", id: "902", author_id: "7", content: "밥 먹었어?" }),
  ].join("\n"));
  const r = await runDirectiveAudit(deps, { since: "2026-10-15T06:00:00.000Z", inbox, owner: "7" });
  const kinds = r.gaps.map((g) => `${g.lane} ${g.id}`);
  expect(kinds.sort()).toEqual(["- 777", "gappy lane-thread", "gappy long-work-thread"]);
  expect(r.lines.find((l) => l.startsWith("DIRECTIVE_UNLEDGERED"))).toContain("https://discord.com/channels/1/2/777");
  const log = await Bun.file(deps.config.watchLog).text();
  expect(log).toMatch(/^\S+ directive-audit DIRECTIVE_LEAD gappy lane-thread:/m);
  expect(sent(world).filter((t) => t.startsWith("[DIRECTIVE_AUDIT] "))).toHaveLength(1);
  // a lane launched with --no-thread "<reason>" has no thread on the lead's word: not a thread gap
  await deps.registry.write({ ...clean, key: "gappy", thread: "none", openedAt: afterLedger, noThread: "an internal check", brief: await write("gappy.md", fields) });
  const threadGaps = (await runDirectiveAudit(deps, { since: "2026-10-15T06:00:00.000Z", inbox, owner: "7", dryRun: true })).gaps.filter((g) => g.lane === "gappy" && (g.id === "lane-thread" || g.id === "long-work-thread"));
  expect(threadGaps).toEqual([]);
});

test("directives.dailyAudit false keeps the freshness loop from auditing this Dori; omitted or true it runs; dori directive-audit by hand still runs", async () => {
  const off = await loadConfig(await write("off.json", JSON.stringify({ directives: { dailyAudit: false } })), "/home/test");
  const on = await loadConfig(await write("on.json", JSON.stringify({ directives: { dailyAudit: true } })), "/home/test");
  const omitted = await loadConfig(await write("omitted.json", "{}"), "/home/test");
  expect([off.directives.dailyAudit, on.directives.dailyAudit, omitted.directives.dailyAudit]).toEqual([false, true, true]);
  const clock = fakeClock(T0);
  const deps = { ...(await ledgerDeps()), clock };
  const ran: string[] = [];
  const audit = async (since: string) => (ran.push(since), [`ran ${since}`]);
  // no audit ran yet: due now
  for (const cfg of [omitted, on]) expect((await freshnessTick(deps, "/home/test", { signals: async () => ({}), directiveAudit: dailyAuditHook(cfg, audit) })).filter((a) => a.kind === "directive_audit")).toHaveLength(1);
  rmSync(auditStampPath(deps.config.stateDir), { force: true });
  ran.length = 0;
  expect((await freshnessTick(deps, "/home/test", { signals: async () => ({}), directiveAudit: dailyAuditHook(off, audit) })).filter((a) => a.kind === "directive_audit")).toEqual([]);
  expect(ran).toEqual([]);
  const manual = await auditOrReport({ ...deps, config: { ...deps.config, directives: { ...deps.config.directives, dailyAudit: false } } }, { since: "2026-10-15T06:00:00.000Z", inbox: await write("inbox.jsonl", ""), owner: "7", dryRun: true });
  expect(manual.lines.some((l) => /^DIRECTIVE_AUDIT_(OK|DONE) /.test(l))).toBe(true);
});

test("an owner entry with words carries a prompt: a prompt is required, may not ask, and is only for owner words", async () => {
  const both = loadLedger((await ledgerDeps()).config);
  expect(both.entries.filter((e) => e.by === "owner" && e.words && !e.prompt).map((e) => e.id)).toEqual([]);
  const owner = both.entries.find((e) => e.id === "docs-same-pr")!;
  const lead = both.entries.find((e) => e.by === "lead")!;
  expect(ledgerProblems({ ...both, entries: [{ ...owner, prompt: undefined }] })[0]).toContain("owner words without prompt");
  for (const asks of ["문서를 갱신해야 하지 않아?", "문서를 갱신하지 않아.", "문서도 같이 고칠까."])
    expect(ledgerProblems({ ...both, entries: [{ ...owner, prompt: asks }] })[0]).toContain("prompt is a question");
  expect(ledgerProblems({ ...both, entries: [{ ...lead, prompt: "무언가 한다." }] })[0]).toContain("prompt is for an owner entry with words");
  expect(directiveText(owner)).toBe(`[형 지침 docs-same-pr, 2026-10-10]\n${owner.prompt}`);
});

test("directives check: a reviewer of another family reads each new prompt against his words; CHANGED fails, SAME is not asked again", async () => {
  let reply = "VERDICT: SAME";
  const asked: string[] = [];
  const base = await ledgerDeps();
  const run: Runner = async (argv, opts) => {
    if (argv[0] !== "omo") return fakeRunner(world)(argv, opts);
    asked.push(argv.at(-1) ?? "");
    return { code: 0, out: reply, err: "" };
  };
  const deps = { ...base, run, config: { ...base.config, defaultModel: "anthropic/claude-opus-5-5", reviewers: { ...base.config.reviewers, models: ["anthropic/claude-x", "openai/gpt-6"], first: "" }, explore: { ...base.config.explore, modelsCommand: [] } } };
  const ledger = loadLedger(deps.config);
  const owner = ledger.entries.filter((e) => e.by === "owner" && e.words && e.prompt);
  const ok = await checkMeaning(deps, ledger);
  expect(ok.ok).toBe(true);
  expect(asked).toHaveLength(owner.length);
  // the reviewer is of another family than the lead's model, and reads his words and the prompt
  expect(asked[0]).toContain("PROMPT:");
  expect(ok.lines.every((l) => l.startsWith("DIRECTIVES_MEANING_OK") && l.includes("openai/gpt-6"))).toBe(true);
  expect(await Bun.file(meaningCachePath(deps.config.stateDir)).exists()).toBe(true);
  // a prompt that changes his meaning: CHANGED with what it lost fails the check; the others are not asked again
  reply = "VERDICT: CHANGED\n- STRENGTH: 반드시 꼭 vs 가능하면";
  const skill = ledger.entries.find((e) => e.id === "skill-check")!;
  const changed = { ...ledger, entries: ledger.entries.map((e) => (e.id === "skill-check" ? { ...skill, prompt: "가능하면 스킬을 불렀는지 확인한다." } : e)) };
  const bad = await checkMeaning(deps, changed);
  expect(bad.ok).toBe(false);
  expect(asked).toHaveLength(owner.length + 1);
  expect(bad.lines).toContain("DIRECTIVES_BAD directive skill-check: prompt does not mean what his words mean: STRENGTH: 반드시 꼭 vs 가능하면 [openai/gpt-6]");
  // no reviewer answers: not checked, and the check fails
  reply = "I think it is fine";
  const none = await checkMeaning(deps, { ...ledger, entries: [{ ...skill, prompt: "다음부터는 스킬을 반드시 확인한다." }] });
  expect(none.ok).toBe(false);
  expect(none.lines[0]).toStartWith("DIRECTIVES_MEANING_FAILED skill-check");
  // dori-superagent #71 (https://github.com/sisyphuslabs/dori-superagent/issues/71): the reply is kept in a 0600 file the line names
  const kept = /no VERDICT line; reviewer stdout kept in (\S+\.txt)/.exec(none.lines[0] ?? "")?.[1] ?? "";
  expect(kept.startsWith(`${deps.config.stateDir}/reviewer-output/`)).toBe(true);
  expect(statSync(kept).mode & 0o777).toBe(0o600);
  expect(readFileSync(kept, "utf8")).toBe("I think it is fine");
});

test("directive-audit: a bad local line is left out with DIRECTIVES_LOCAL_SKIP and the rest is audited; the lead gets it in the inbox and pane; the strict load still names it", async () => {
  // a source-only line for an id the fork does not have (Yoodori 2026-10-20), a fork override that breaks a field, and no entry at all
  const broken = { ...local, entries: [...local.entries, { id: "not-in-fork", source: "https://discord.com/channels/1/2/6" }, { id: "docs-same-pr", mode: "nope" }, "x"] };
  const deps = await ledgerDeps({ directives: { common: COMMON_LEDGER, local: await write("broken.json", JSON.stringify(broken)) } });
  expect(ledgerProblems(loadLedger(deps.config)).length).toBeGreaterThan(0);
  const inbox = await write("inbox.jsonl", "");
  const dry = await runDirectiveAudit(deps, { since: "2026-10-15T06:00:00.000Z", inbox, owner: "7", dryRun: true });
  const skips = dry.lines.filter((l) => l.startsWith("DIRECTIVES_LOCAL_SKIP "));
  expect(skips).toHaveLength(3);
  expect(skips[0]).toContain("entry 7: not an entry with an id");
  expect(skips.find((l) => l.startsWith("DIRECTIVES_LOCAL_SKIP not-in-fork:"))).toContain("no name");
  expect(skips.find((l) => l.startsWith("DIRECTIVES_LOCAL_SKIP docs-same-pr:"))).toContain("the fork entry stands");
  // the rest of the ledger is still read: the other local entries stand, the fork entry is back as the fork has it
  const ledger = loadLedger(deps.config, { tolerant: true });
  expect(ledger.entries.find((e) => e.id === "docs-same-pr")?.mode).toBe(loadLedger({ directives: { common: COMMON_LEDGER, local: "" } }).entries.find((e) => e.id === "docs-same-pr")?.mode);
  expect(ledger.entries.some((e) => e.id === "options-ledger")).toBe(true);
  expect(ledger.entries.some((e) => e.id === "not-in-fork")).toBe(false);
  const r = await runDirectiveAudit(deps, { since: "2026-10-15T06:00:00.000Z", inbox, owner: "7" });
  const rows = (await Bun.file(inbox).text()).trim().split("\n").map((l) => JSON.parse(l) as { kind: string; content: string });
  expect(rows.map((x) => x.kind)).toEqual(["directive-audit"]);
  expect(rows[0]?.content).toStartWith("[DIRECTIVE_AUDIT] 3 local ledger lines left out");
  expect(sent(world).filter((x) => x.startsWith("[DIRECTIVE_AUDIT] 3 local ledger lines left out"))).toHaveLength(1);
  expect(r.lines.at(-1)).toBe("DIRECTIVE_AUDIT_SENT lead:p1");
  expect(await Bun.file(deps.config.watchLog).text()).toMatch(/directive-audit DIRECTIVES_LOCAL_SKIP not-in-fork:/);
});

test("directive-audit: an audit that cannot run says DIRECTIVE_AUDIT_FAILED to the lead (inbox, pane, watch log) and runs again only a day later from freshness", async () => {
  const clock = fakeClock(T0);
  const deps = { ...(await ledgerDeps({ directives: { common: await write("bad-common.json", "{ not json"), local: "" } })), clock };
  const inbox = await write("inbox.jsonl", "");
  const r = await auditOrReport(deps, { since: "2026-10-15T06:00:00.000Z", inbox, owner: "7" });
  expect(r.failed).toBe(true);
  expect(r.lines[0]).toStartWith("DIRECTIVE_AUDIT_FAILED since 2026-10-15T06:00:00.000Z: directive ledger");
  expect(JSON.parse((await Bun.file(inbox).text()).trim()).kind).toBe("directive-audit");
  expect(sent(world).filter((x) => x.startsWith("[DIRECTIVE_AUDIT] 지침 감사가 돌지 못함"))).toHaveLength(1);
  expect(await Bun.file(deps.config.watchLog).text()).toContain("directive-audit DIRECTIVE_AUDIT_FAILED");
  expect(JSON.parse(await Bun.file(auditStampPath(deps.config.stateDir)).text()).ok).toBe(false);
  // freshness: the daily run is due a day after the last one, from that run on; not before
  const ran: string[] = [];
  const hooks = { signals: async () => ({}), directiveAudit: async (since: string) => (ran.push(since), [`ran ${since}`]) };
  expect((await freshnessTick(deps, "/home/test", hooks)).filter((a) => a.kind === "directive_audit")).toEqual([]);
  clock.at = T0 + 25 * 3_600_000;
  expect((await freshnessTick(deps, "/home/test", hooks)).filter((a) => a.kind === "directive_audit")).toEqual([{ kind: "directive_audit", lane: "lead", detail: `ran ${new Date(T0).toISOString()}` }]);
  expect(dailyAuditSince(join(state.dir, "fresh"), T0)).toBe(new Date(T0 - 86_400_000).toISOString());
});

test("directive links live in one place: the local ledger's links of fork ids are pushed to each peer, which reads them as sources only", async () => {
  const deps = await ledgerDeps();
  expect(linkRows(deps.config)).toEqual([{ id: "docs-same-pr", source: "https://discord.com/channels/1/2/5" }]);
  const peerFile = join(state.dir, "peer", "links.json");
  await Bun.write(join(state.dir, "peer", ".keep"), "");
  const calls: string[][] = [];
  // the peer account's sudo: the rest of the command runs as it would for that user
  const run = async (argv: readonly string[]) => (calls.push([...argv]), argv[0] === "sudo" ? realRun(argv.slice(4)) : { code: 1, out: "", err: "unexpected" });
  const pushDeps = { ...deps, run, config: { ...deps.config, directives: { ...deps.config.directives, linkPeers: [`okdori:${peerFile}`, "no-path"] } } };
  const first = await pushLinks(pushDeps);
  expect(first.ok).toBe(false);
  expect(first.lines).toEqual([`DIRECTIVE_LINKS_PUSHED okdori ${peerFile}: 1 links`, "DIRECTIVE_LINKS_PUSH_FAIL no-path: give <user>:<absolute path>"]);
  expect(calls.every((c) => c.slice(0, 4).join(" ") === "sudo -n -u okdori")).toBe(true);
  const again = await pushLinks({ ...pushDeps, config: { ...pushDeps.config, directives: { ...pushDeps.config.directives, linkPeers: [`okdori:${peerFile}`] } } });
  expect(again).toEqual({ lines: [`DIRECTIVE_LINKS_SAME okdori ${peerFile}: 1 links`], ok: true });
  // the peer: no local line for it, the pushed source only; a row for an id it does not have and other fields are left alone
  const pushed = JSON.parse(await Bun.file(peerFile).text());
  await Bun.write(peerFile, JSON.stringify({ entries: [...pushed.entries, { id: "docs-same-pr", source: "https://discord.com/channels/1/2/5", mode: "nope" }, { id: "not-merged-here", source: "https://discord.com/channels/1/2/8" }] }));
  const peer = loadLedger({ directives: { common: COMMON_LEDGER, local: "", links: peerFile } });
  expect(ledgerProblems(peer)).toEqual([]);
  expect(peer.entries.find((e) => e.id === "docs-same-pr")?.source).toBe("https://discord.com/channels/1/2/5");
  expect(peer.entries.some((e) => e.id === "not-merged-here")).toBe(false);
  // the fork ledger itself still holds no link
  expect(await Bun.file(COMMON_LEDGER).text()).not.toMatch(/discord(?:app)?\.com/);
});

test("the memory repo of a lead is its own account's: <cwd name>-<sha256(cwd) 8>/repo under that home", () => {
  expect(memoryRepoFor("/home/moodori/Documents/moodori", "/home/moodori")).toBe("/home/moodori/.omo/memory/agents/moodori-c8186be9/repo");
  expect(memoryRepoFor("/home/oriclaw/Documents/zzangdori", "/home/oriclaw")).toBe("/home/oriclaw/.omo/memory/agents/zzangdori-eccee897/repo");
});

test("directive-audit: a line of the lead's memory that keeps a ledger directive a second time, not as a pointer 장부:<id>, is DIRECTIVE_DUPLICATE", async () => {
  const msg = "1560000000000000005";
  const deps = await ledgerDeps({ directives: { common: COMMON_LEDGER, local: await write("dup-local.json", JSON.stringify({ entries: [{ id: "docs-same-pr", source: `https://discord.com/channels/100000000000000001/200000000000000002/${msg}` }] })) } });
  const repo = join(state.dir, "memory-repo");
  const human = (lines: string[]) => Bun.write(join(repo, "system", "human.md"), lines.join("\n"));
  await human([
    `INSTRUCTION: 문서 갱신은 같은 PR (${msg}).`,
    `INSTRUCTION: 장부:docs-same-pr (${msg})`,
    `INSTRUCTION: 장부:docs-same-pr "세션에서 작업 시 문서를 업데이트 하게 해당 프로젝트 지침에 추가해" ${msg}`,
    "INSTRUCTION: 말투는 반말 1560000000000000099",
    // the channel of his message is not his message
    "채널 https://discord.com/channels/100000000000000001/200000000000000002 에서 본다",
  ]);
  // the lead's journal about itself (reference/self/) is not where his directives were kept, and boundaries.md keeps his
  // "do not" in his own words by design
  await Bun.write(join(repo, "system", "boundaries.md"), `- [2026-10-10] "세션에서 작업 시 문서를 업데이트 하게 해당 프로젝트 지침에 추가해" ${msg}`);
  await Bun.write(join(repo, "reference", "self", "observations.md"), `문서 갱신 ${msg}`);
  const opts = { since: "2026-10-15T06:00:00.000Z", inbox: await write("inbox.jsonl", ""), owner: "7", dryRun: true };
  const dup = (await runDirectiveAudit(deps, { ...opts, memory: repo })).lines.filter((l) => l.startsWith("DIRECTIVE_DUPLICATE"));
  expect(dup.map((l) => l.split(":").slice(0, 2).join(":"))).toEqual(["DIRECTIVE_DUPLICATE system/human.md:1 docs-same-pr", "DIRECTIVE_DUPLICATE system/human.md:3 docs-same-pr"]);
  expect(dup[1]).toContain("still quotes his words");
  // pointers only: no duplicate, the audit is clean
  await human([`INSTRUCTION: 장부:docs-same-pr (${msg})`, "INSTRUCTION: 말투는 반말 1560000000000000099"]);
  const clean = await runDirectiveAudit(deps, { ...opts, memory: repo });
  expect(clean.lines.at(-1)).toStartWith("DIRECTIVE_AUDIT_OK");
  // no memory given, or "off": no check; a repo that is not there is said, not skipped silently
  expect((await runDirectiveAudit(deps, { ...opts, memory: "off" })).lines.some((l) => l.includes("DIRECTIVES_MEMORY_SKIP"))).toBe(false);
  expect((await runDirectiveAudit(deps, { ...opts, memory: join(state.dir, "no-repo") })).lines[0]).toStartWith("DIRECTIVES_MEMORY_SKIP");
});

test("a lane's brief is stored as an absolute path", async () => {
  const deps = await ledgerDeps();
  const here = process.cwd();
  process.chdir(state.dir);
  try {
    await write("rel-launch.md", fields);
    const l = await launchLane({ ...deps, config: { ...deps.config, backend: "aoe", leadPane: "aoe_Dori_0a1b2c3d" } }, input("rel-launch.md", { key: "rel-launch" }), () => {});
    expect(l.lane.brief).toBe(join(state.dir, "rel-launch.md"));
  } finally {
    process.chdir(here);
  }
});

// 2026-11-02: MooDori's lead got the owner's "그리고 카드처리해 서류 준비하고 있어" as a bare inbox line and answered as if he
// prepared the papers; the 10-19 directive (MooDori prepares them) was in no brief because no lane was launched
test("an owner message carries the directives its words call, the host's own first, never the ones for every lane; a thread gets those too", async () => {
  const card = { id: "card-docs", name: "카드 서류 준비", by: "owner", basis: "fixture basis line", words: "카드 미결재 항목 올라올때 서류 준비해줘", prompt: "카드 미결재 항목이 올라오면 서류를 준비한다.", date: "2026-10-19", source: "https://discord.com/channels/1/2/6", scope: { keywords: ["카드|결재"] }, mode: "inject" };
  const ledger = loadLedger({ directives: { common: COMMON_LEDGER, local: await write("card.json", JSON.stringify({ entries: [card] })) } });
  expect(ledgerProblems(ledger)).toEqual([]);
  const said = textDirectives("그리고 카드처리해 서류 준비하고 있어", ledger);
  expect(said.map(({ e, why }) => `${e.id} (${why})`)).toEqual(["card-docs (keyword 카드)", "request-thread (keyword 카드)"]);
  expect(directiveLine(said[0]!.e)).toBe("[형 지침 card-docs, 2026-10-19] 카드 미결재 항목이 올라오면 서류를 준비한다.");
  // a message that calls nothing gets nothing (not the every-lane entries), and a kind needs one hit in a message
  expect(textDirectives("오늘 점심 뭐 먹지", ledger)).toEqual([]);
  expect(textDirectives("이 PC에서 강화학습 돌려", ledger).map(({ e }) => e.id)).toEqual(["report-table", "gate-deferred", "approval-table", "redefined"]);
  // a thread the lead opens gets what a lane would: the every-lane entries after the ones its words call; no block or require
  const thread = textDirectives("Claude 10/29 카드 처리", ledger, { all: true }).map(({ e }) => e.id);
  expect(thread.slice(0, 2)).toEqual(["card-docs", "request-thread"]);
  expect(thread).toEqual(expect.arrayContaining(["docs-same-pr", "pair-route", "lane-thread"]));
  expect(thread.filter((id) => ["eight-steps", "four-fields", "ui-steps"].includes(id))).toEqual([]);
});

// owner Q480: every-lane entries narrowed for briefs. The lead's surfaces must not change: a keyword in an owner message
// doubled his rows' hints and pushed out what his words called (replay 2026-11-04: 26 of 2,060 rows).
test("a briefOnly entry reaches a brief only when its scope hits, and the lead's surfaces read it as an every-lane entry", async () => {
  const ledger = loadLedger({ directives: { common: COMMON_LEDGER, local: "" } });
  const ctx = (text: string) => scopeContext(text, ledger, { repo: "some-repo" });
  const entry = ledger.entries.find((e) => e.id === "pair-route")!;
  expect(entry.scope.briefOnly).toBe(true);
  expect(appliesWhy(entry, ctx("로그인 화면의 글자를 고친다"))).toBeUndefined();
  for (const room of ["#dori-pair에 결과를 올린다", "도리페어에 결과를 올린다", "도리 톡방에 올린다"]) for (const id of ["pair-route", "pair-efficient", "pair-owner-relay"]) expect(appliesWhy(ledger.entries.find((e) => e.id === id)!, ctx(room))).toStartWith("keyword ");
  expect(textDirectives("유돌한테 넘겨", ledger).map(({ e }) => e.id)).not.toContain("pair-route");
  const thread = textDirectives("로그인 화면의 글자를 고친다", ledger, { all: true });
  expect(thread.find(({ e }) => e.id === "pair-route")?.why).toBe("all lanes");
});

// the owner's "없는 건 없애" has no clause boundary to trim at: his entry stays on record for the lead
test("upstream-released-only is a lead record: the lead's hints never say to remove without the limit", async () => {
  const ledger = loadLedger({ directives: { common: COMMON_LEDGER, local: "" } });
  expect(textDirectives("원본 main에 들어간 것만 이식", ledger).map(({ e }) => e.id)).toContain("upstream-released-only");
  // what the lead reads (inbox hints, dori thread open) never says to remove without the limit
  const hint = messageLines("원본 main에 들어간 것만 이식", ledger).find((l) => l.includes("upstream-released-only"))!;
  const thread = textDirectives("원본 코드 적용", ledger, { all: true }).filter(({ e }) => e.id === "upstream-released-only").map(({ e }) => directiveLine(e));
  expect(thread).toHaveLength(1);
  for (const line of [hint, ...thread]) expect(line).not.toMatch(/없애|없앤/);
});

test("every-lane entries join an owner message's hints by their own keywords only", async () => {
  const kw = { id: "web-first", name: "웹 일 먼저 보기", by: "lead", basis: "fixture basis line", words: "", trigger: "t", rule: "웹 일은 이 도구를 먼저 쓴다.", date: "2026-11-07", source: "x", scope: { all: true, keywords: ["로그인", "사이트"] }, mode: "inject" };
  const ledger = loadLedger({ directives: { common: COMMON_LEDGER, local: await write("kw.json", JSON.stringify({ entries: [kw] })) } });
  const line = directiveLine(ledger.entries.find((x) => x.id === "web-first")!);
  expect(messageLines("이 사이트에서 이거 찾아서 정리해 로그인 돼 있어", ledger)).toContain(line);
  const everyLane = new Set(ledger.entries.filter((e) => e.scope.all && e.id !== "web-first").map((e) => e.id));
  for (const msg of ["이 사이트에서 이거 찾아서 정리해", "이 PC에서 강화학습 돌려", "오늘 점심 뭐 먹지"]) {
    expect(textDirectives(msg, ledger).filter(({ e }) => everyLane.has(e.id))).toEqual([]);
  }
  expect(messageLines("오늘 점심 뭐 먹지", ledger)).not.toContain(line);
});

test("no scope narrowed for briefs hits the eight-step template by itself: it would be every lane again", async () => {
  const ledger = loadLedger({ directives: { common: COMMON_LEDGER, local: "" } });
  const narrowed = ledger.entries.filter((e) => e.scope.briefOnly);
  expect(narrowed.map((e) => e.id).sort()).toEqual(["new-features-zzangdori", "pair-efficient", "pair-owner-relay", "pair-route"]);
  const ctx = scopeContext(await eightSteps(), ledger, { repo: "some-repo" });
  expect(narrowed.filter((e) => appliesWhy(e, ctx)).map((e) => e.id)).toEqual([]);
});

test("directive-audit: a thread the lead opened without reading the ledger and no lane works in is DIRECTIVE_LEAD; a checked one, a lane's and an older one are not", () => {
  const since = "2026-11-02T00:00:00.000Z";
  // a snowflake made 2026-11-02T05:09:08Z (MooDori's card thread, opened from the owner's message) and one from October
  const fresh = String((BigInt(Date.parse("2026-11-02T05:09:08Z")) - 1420070400000n) << 22n);
  const old = String((BigInt(Date.parse("2026-10-20T00:00:00Z")) - 1420070400000n) << 22n);
  const map = {
    [fresh]: { session: null, title: "Claude 10/29 카드 처리" },
    "300000000000000003": { session: null, title: "checked", directives: [], openedAt: "2026-11-02T06:00:00Z" },
    "300000000000000004": { session: null, title: "lane work", openedAt: "2026-11-02T06:00:00Z" },
    [old]: { session: null, title: "old" },
  };
  const gaps = leadThreadGaps(map, [{ thread: "discord:300000000000000004" }], since);
  expect(gaps.map((g) => g.line)).toEqual([`DIRECTIVE_LEAD thread:${fresh} -: the lead's thread "Claude 10/29 카드 처리" (2026-11-02T05:09:08.000Z) was opened without reading the directive ledger and no lane works in it; dori thread open reads it now, or open such work as a lane`]);
});

// 2026-11-02 (#239): the owner asked why dropped directives stayed in the ledger marked retired; they are deleted now, and an
// entry still marked retired stops every read the same way instead of applying again or half-applying
test("an entry marked retired stops every read of the ledger with one error: hint, audit, table, prompts, check", async () => {
  const local = await write("retired.json", JSON.stringify({ entries: [{ id: "request-thread", retired: "2026-10-21: test", source: "x" }] }));
  const error = retiredError(local, "request-thread");
  const cfg = { directives: { common: COMMON_LEDGER, local } };
  // table, prompts and check read it as is
  expect(() => loadLedger(cfg)).toThrow(error);
  // a message's hint and a lead's thread (tolerant, a bad local line left out otherwise)
  expect(() => checkedLedger(cfg, { tolerant: true })).toThrow(error);
  const deps = await ledgerDeps({ directives: cfg.directives });
  const audit = await auditOrReport(deps, { since: "2026-11-01T00:00:00.000Z", inbox: join(state.dir, "inbox.jsonl"), owner: "", dryRun: true });
  expect(audit.failed).toBe(true);
  expect(audit.lines).toEqual([`DIRECTIVE_AUDIT_FAILED since 2026-11-01T00:00:00.000Z: ${error}`]);
});

test("scope replay 2026-11-02: a lane that runs node (Node.js) or edits a gate's write policy is no GPU or learning work, one that runs JEV-9B is GPU work, and a node that trains stays GPU work", async () => {
  const ledger = loadLedger((await ledgerDeps()).config);
  // launch-node-path, cytoplasm-fw-fail: node is Node.js or a mail host, and heavy-headroom / gpu-free were put on them
  expect(scopeContext("[목표] dori launch가 띄우는 레인 PATH에 node가 잡히게 한다. nvm node를 찾고 node --version으로 확인한다.", ledger, { repo: "src" }).kinds["gpu"]).toBeUndefined();
  // yoodori-gate-gaps: an account-write policy put sim-frames and learn-combine on it
  expect(scopeContext("[목표] 유돌 게이트 정책을 고친다. 쓰기 policy는 승인 정책 표대로, policy 시험을 더한다.", ledger, { repo: "x" }).kinds["learning"]).toBeUndefined();
  // jev-shadow, jev-howto: a local model on the GPU, which only node made GPU work before
  expect(Object.keys(scopeContext("[목표] 로컬 JEV-9B로 형 글을 판단한다. GPU 메모리를 재고 GPU 한 장에서 JEV-9B를 돌린다.", ledger, { repo: "x" }).kinds)).toContain("gpu");
  expect(Object.keys(scopeContext("노드에서 GPU 학습을 돌리고 노드 두 대를 쓴다.", ledger, { repo: "x" }).kinds)).toContain("gpu");
});


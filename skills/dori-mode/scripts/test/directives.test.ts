import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";

import { appliesWhy, checkedLedger, COMMON_LEDGER, ledgerProblems, loadLedger, retiredError, scopeContext, trimProblem } from "../src/directives.ts";
import { eightSteps, launchLane, renderBrief, uiSteps } from "../src/launch.ts";
import { depsFor, fakeClock, newWorld, withState, type World } from "./fakes.ts";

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

test("an owner entry with words carries a prompt: a prompt is required, may not ask, and is only for owner words", async () => {
  const both = loadLedger((await ledgerDeps()).config);
  expect(both.entries.filter((e) => e.by === "owner" && e.words && !e.prompt).map((e) => e.id)).toEqual([]);
  const owner = both.entries.find((e) => e.id === "docs-same-pr")!;
  const lead = both.entries.find((e) => e.by === "lead")!;
  expect(ledgerProblems({ ...both, entries: [{ ...owner, prompt: undefined }] })[0]).toContain("owner words without prompt");
  for (const asks of ["문서를 갱신해야 하지 않아?", "문서를 갱신하지 않아.", "문서도 같이 고칠까."])
    expect(ledgerProblems({ ...both, entries: [{ ...owner, prompt: asks }] })[0]).toContain("prompt is a question");
  expect(ledgerProblems({ ...both, entries: [{ ...lead, prompt: "무언가 한다." }] })[0]).toContain("prompt is for an owner entry with words");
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
test("no scope narrowed for briefs hits the eight-step template by itself: it would be every lane again", async () => {
  const ledger = loadLedger({ directives: { common: COMMON_LEDGER, local: "" } });
  const narrowed = ledger.entries.filter((e) => e.scope.briefOnly);
  expect(narrowed.map((e) => e.id).sort()).toEqual(["new-features-zzangdori", "pair-efficient", "pair-owner-relay", "pair-route"]);
  const ctx = scopeContext(await eightSteps(), ledger, { repo: "some-repo" });
  expect(narrowed.filter((e) => appliesWhy(e, ctx)).map((e) => e.id)).toEqual([]);
});

// 2026-11-02 (#239): the owner asked why dropped directives stayed in the ledger marked retired; they are deleted now, and an
// entry still marked retired stops every read the same way instead of applying again or half-applying
test("an entry marked retired stops every read of the ledger with one error: hint, table, prompts, check", async () => {
  const local = await write("retired.json", JSON.stringify({ entries: [{ id: "request-thread", retired: "2026-10-21: test", source: "x" }] }));
  const error = retiredError(local, "request-thread");
  const cfg = { directives: { common: COMMON_LEDGER, local } };
  // table, prompts and check read it as is
  expect(() => loadLedger(cfg)).toThrow(error);
  // a message's hint and a lead's thread (tolerant, a bad local line left out otherwise)
  expect(() => checkedLedger(cfg, { tolerant: true })).toThrow(error);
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


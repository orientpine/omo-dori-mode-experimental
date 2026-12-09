import { expect, test } from "bun:test";
import { plan, project, validQuery, validSource } from "../../setups/moodori-vpn-keep/portal-read.ts";
import { ask, irisQ, SECRET, sources } from "./portal-fixtures.ts";

test("policy validation: fields per source, same-origin query URL, list bounds", () => {
  expect(validSource("board", sources["board"]!)).toBe(true);
  expect(validSource("board", { ...sources["board"]!, columns: { title: 1, date: 3, budget: 2 } })).toBe(false);
  expect(validSource("library", { ...sources["board"]!, columns: { title: 9, date: 3 } })).toBe(false);
  expect(validSource("iris", { ...sources["iris"]!, mapping: { x: "approved" as "accepted" } })).toBe(false);
  expect(validSource("iris", { ...sources["iris"]!, url: "http://iris.example.invalid/list" })).toBe(false);
  expect(validSource("payroll", sources["board"]!)).toBe(false);
  expect(validSource("iris", { ...sources["iris"]!, empty: "no results" })).toBe(false);
  expect(validSource("board", { ...sources["board"]!, empty: "" })).toBe(false);
  const { empty: _, ...oneColumn } = { ...sources["board"]!, cols: 1, columns: { title: 0, date: 0 } };
  expect(validSource("library", oneColumn)).toBe(true);
  expect(validSource("library", { ...oneColumn, empty: "no results" })).toBe(false);
  const b = sources["board"]!;
  expect(validQuery(ask({}), b)).toBe(true);
  expect(validQuery(ask({ url: "https://elsewhere.example.invalid/board" }), b)).toBe(false);
  expect(validQuery(ask({ limit: 21 }), b)).toBe(false);
  expect(validQuery(ask({ from: "2026-12-01" }), b)).toBe(false);
  expect(validQuery(ask({ kind: "record", key: "x", fields: ["title"] }), b)).toBe(false);
});

test("argv and policy gate refuses bad input before any owner message is spent", () => {
  const ref = "a".repeat(32), boardRef = "b".repeat(32), coord = `${"1".repeat(18)}/${"2".repeat(18)}`;
  const policy = { guild: "1".repeat(18), sources, queries: { [ref]: irisQ, [boardRef]: ask({}) } };
  const buf = Buffer.from(JSON.stringify(policy));
  const ok = plan(["iris", ref, coord], buf);
  expect(ok).toMatchObject({ request: "portal.iris.lookup", ref, coordinate: coord, name: "iris", query: irisQ });
  expect("digest" in ok && /^[a-f0-9]{64}$/.test(ok.digest)).toBe(true);
  expect(plan(["company", boardRef, coord], buf)).toMatchObject({ request: "portal.company.lookup", name: "board" });
  expect(plan(["--probe", "https://x.example.invalid/list"])).toEqual({ probe: "https://x.example.invalid/list" });
  // header labels come on stdin, never argv
  expect(plan(["--probe", "https://x.example.invalid/list"], undefined, JSON.stringify({ title: ["제목"], date: ["등록일", "작성일"] })))
    .toEqual({ probe: "https://x.example.invalid/list", labels: { title: ["제목"], date: ["등록일", "작성일"] } });
  expect(plan(["--probe", "https://x.example.invalid/list"], undefined, " \n")).toEqual({ probe: "https://x.example.invalid/list" });
  expect(() => plan(["--probe", "https://x.example.invalid/list", JSON.stringify({ title: ["제목"] })])).toThrow("unavailable");
  for (const labels of ["{", "[]", "null", JSON.stringify({ salary: ["x"] }), JSON.stringify({ title: [] }), JSON.stringify({ title: [""] }),
    JSON.stringify({ title: ["x".repeat(41)] }), JSON.stringify({ title: Array(13).fill("x") }), JSON.stringify({ title: "제목" })])
    expect(() => plan(["--probe", "https://x.example.invalid/list"], undefined, labels)).toThrow("unavailable");
  const bad: [string[], Uint8Array?][] = [
    [[]], [["--probe"]], [["--probe", "http://x.example.invalid/"]], [["--probe", "https://x.example.invalid/", coord]],
    [["--probe", "https://x.example.invalid/", "{}", "extra"]],
    [["iris", ref, coord, "extra"], buf], [["iris", ref], buf], [["iris", ref.toUpperCase(), coord], buf],
    [["iris", ref, "1/2"], buf], [["payroll", ref, coord], buf], [["iris", ref, coord]], [["iris", ref, coord], Buffer.from("{")],
    [["company", ref, coord], buf], [["iris", boardRef, coord], buf], [["iris", "c".repeat(32), coord], buf],
    [["company", boardRef, coord], Buffer.from(JSON.stringify({ ...policy, sources: { iris: sources["iris"] } }))],
    [["iris", ref, coord], Buffer.from(JSON.stringify({ ...policy, queries: { [ref]: { ...irisQ, fields: ["salary"] } } }))],
    [["iris", ref, coord], Buffer.from(JSON.stringify({ ...policy, sources: { ...sources, iris: { ...sources["iris"], url: "http://x.example.invalid/" } } }))],
    [["iris", ref, coord], Buffer.from("null")],
  ];
  for (const [argv, profile] of bad) expect(() => plan(argv, profile)).toThrow("unavailable");
});

test("second projection keeps only typed fields and drops everything else", () => {
  expect(() => project({ fields: { start: "2026-01-01", body: SECRET.body } }, irisQ)).toThrow();
  expect(() => project({ missing: true, complete: true }, irisQ)).toThrow("not_found");
  expect(() => project({ missing: true, complete: false }, irisQ)).toThrow("unavailable");
  expect(() => project({ missing: true }, irisQ)).toThrow("unavailable");
  expect(() => project({ fields: { title: "t", start: "2026-01-01", end: "2026-02-30", evaluation: "active", budget: "active", report: "active" } }, irisQ)).toThrow();
  expect(() => project({ fields: { title: "t", start: "2026-01-01", end: "2026-02-01", evaluation: "approved", budget: "active", report: "active" } }, irisQ)).toThrow();
  const ok = project({ fields: { title: "t", start: "2026-01-01", end: "2026-02-01", evaluation: "active", budget: "closed", report: "draft", body: SECRET.body } }, irisQ, Date.UTC(2026, 11, 9));
  expect(ok).toEqual({ fields: { title: "t", start: "2026-01-01", end: "2026-02-01", evaluation: "active", budget: "closed", report: "draft" }, as_of: "2026-12-09" });
  expect(() => project({ rows: [{ title: "a\u0000b", date: "2026-01-01" }], count: 1, complete: false }, ask({}))).toThrow();
  expect(() => project({ rows: [], count: 0, complete: false, extra: 1, rowsBody: [SECRET.body] }, ask({}))).not.toThrow();
  expect(JSON.stringify(project({ rows: [{ title: "a", date: "2026-01-01", body: SECRET.body }], count: 1, complete: true }, ask({})))).not.toContain(SECRET.body);
});

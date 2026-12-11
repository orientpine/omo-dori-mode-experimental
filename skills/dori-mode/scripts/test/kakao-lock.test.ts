import { afterEach, expect, test } from "bun:test";
import { LOCK_BUSY, underLock } from "../../setups/discord-aoe/kakao-watch.ts";
import { run, type Runner } from "../src/run.ts";
import { cleanScratch, inbox, setup, ticker } from "./fixtures/kakao-watch.ts";

afterEach(cleanScratch);

test("a command past its limit ends with the children it started, so none of them keeps the lock", async () => {
  // Given: a command whose child outlives it, as agent-messenger's cli.js child held kakao.lock for 4.5 hours
  const o = setup({});
  // When: it runs under the lock with a 1 s limit
  const r = await run(underLock(o.lock, 1, ["sh", "-c", "sleep 30 & wait"]), { timeoutMs: 20_000 });
  // Then: timeout ended it and the lock is free for the next caller
  expect(r.code).toBe(124);
  expect((await run(["flock", "-w", "5", o.lock, "true"])).code).toBe(0);
});

test("a lock that stays busy stops each tick, raises one alert for the lead after 15 minutes and clears once free", async () => {
  // Given: a watcher whose every call finds the lock busy until `free` is set
  const o = setup({ rooms: { R: { id: "100" } }, cursors: { "100": "5" }, marked: { "100": "5" } });
  const calls: string[][] = [];
  let free = false;
  const runner: Runner = async (argv) => {
    calls.push([...argv]);
    return free ? { code: 0, out: "[]", err: "" } : { code: LOCK_BUSY, out: "", err: "" };
  };
  const w = ticker(o, runner);
  // When: it ticks while the lock is busy, past the 15 minutes, and after the lock is let go
  for (const t of [0, 600_000, 780_000, 900_000]) await w.at(t);
  const busy = calls.length;
  free = true;
  await w.at(960_000);
  // Then: each busy tick made one call, under the lock and its limit, and the alert came once
  expect(busy).toBe(4);
  expect(calls[0]).toEqual(underLock(o.lock, 90, [o.cli, "kakaotalk", "chat", "list", "--all"]));
  expect(w.lines.map((l) => l.split(" ")[0])).toEqual(["KAKAO_LOCK_BUSY", "KAKAO_LOCK_STUCK", "KAKAO_LOCK_FREE"]);
  expect(w.lines[1]).toBe(`KAKAO_LOCK_STUCK ${o.lock} has been busy for 15 min: no KakaoTalk call (poll, send, upload) can run`);
  expect(inbox(o).map((row) => row.kind)).toEqual(["kakao-lock-stuck"]);
});

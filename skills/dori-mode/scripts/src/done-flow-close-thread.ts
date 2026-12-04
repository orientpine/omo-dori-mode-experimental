import { fill } from "./config.ts";
import type { FlowDeps } from "./done-flow-state.ts";
import { hasThread, type Lane } from "./registry.ts";
import { isRepeat } from "./send-dedupe.ts";

// The close's posts in the lane's work thread: its summary (or nothing, when its result is already there), then the
// done mark and archive, unless another open lane, an open card or a standing thread holds it (holders). Steps taken go
// to cleanup, problems that never keep a finished lane open to warnings. Returns why the summary did not go out, if so:
// the close then changes nothing more. It runs right before teardown, under the lane's lifecycle lock, so a close
// refused by a turn begun meanwhile has posted nothing (review 3 of #542).
export const postCloseThread = async (deps: FlowDeps, lane: Lane, already: string | undefined, threadText: string, holders: readonly string[], cleanup: string[], warnings: string[]): Promise<string | undefined> => {
  const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e)).slice(0, 160);
  const hook = deps.config.hooks.threadDone;
  // nothing to post: the result is already there, or the lane gave no summary (owner Q740)
  const quiet = already ? `result already posted (${already})` : hasThread(lane) && !threadText ? "no summary from the lane, nothing posted" : undefined;
  if (quiet) {
    if (holders.length) cleanup.push(`thread left open: ${holders.join("; ")}; ${quiet}`);
    else if (deps.markThreadDone && lane.thread.startsWith("discord:")) cleanup.push(quiet);
    else {
      // without a Discord token only the threadDone hook marks a thread done, and it posts a text: posting nothing wins
      warnings.push(`THREAD_DONE_WARN ${lane.key} ${lane.thread}: ${quiet} and no Discord token to mark the thread done without a post; mark it by hand`);
      cleanup.push(`${quiet}; thread not marked done`);
    }
  } else if (holders.length) {
    const text = `${lane.title}: ${threadText}`;
    const reply = deps.config.hooks.threadReply;
    if (deps.postInThread && lane.thread.startsWith("discord:")) {
      // straight to Discord, so a waiting (or any) mark stays; the reply hook would mark the thread working
      const why = await deps.postInThread(lane.thread, text).then(() => "", errText);
      if (why) return (why);
      cleanup.push(`thread left open: ${holders.join("; ")}; summary posted`);
    } else if (reply) {
      // the closing lane is still open while its hook runs: DORI_CLOSING_LANE tells dori thread reply not to count it as working
      const r = await deps.run(fill(reply, { thread: lane.thread, text, key: lane.key }), { env: { DORI_CLOSING_LANE: lane.key } });
      // the summary already the thread's last post (dori thread reply: SEND_DUPLICATE, exit 3) is there: not a failure
      if (isRepeat(r)) {
        cleanup.push(`thread left open: ${holders.join("; ")}; summary already the thread's last post`);
      } else if (r.code !== 0) return (`reply hook failed: ${r.err}`);
      else cleanup.push(`thread left open: ${holders.join("; ")}; summary posted`);
    } else return ("no Discord token and no threadReply hook: nothing can post in the thread");
  } else if (deps.postInThread && deps.markThreadDone && hasThread(lane) && lane.thread.startsWith("discord:")) {
    // straight to Discord, then the done mark and the archive below; the threadDone hook would post a second time
    const why = await deps.postInThread(lane.thread, threadText).then(() => "", errText);
    if (why) return (why);
    cleanup.push("summary posted");
  } else if (hook && hasThread(lane)) {
    // the closing lane is still open while its hook runs: DORI_CLOSING_LANE tells dori thread done not to count it as a user
    const r = await deps.run(fill(hook, { thread: lane.thread, text: threadText, key: lane.key }), { env: { DORI_CLOSING_LANE: lane.key } });
    if (r.code !== 0) return (`thread hook failed: ${r.err}`);
    cleanup.push("summary posted, thread marked done");
  } else if (hasThread(lane)) {
    return ("no Discord token and no threadDone hook: nothing can post in the thread");
  } else if (hook) {
    // a missing or broken thread ref would leave the work thread open without a word; say so
    warnings.push(`THREAD_MISSING ${lane.key} thread=${JSON.stringify(lane.thread ?? null)}; threadDone not run, close the thread by hand or set it with dori set-thread first`);
    cleanup.push("thread missing: threadDone not run");
  }
  if (deps.markThreadDone && !holders.length && hasThread(lane) && lane.thread.startsWith("discord:")) {
    try {
      await deps.markThreadDone(lane.thread);
      cleanup.push("thread set done and archived");
    } catch (e) {
      // the lane is finished either way; a thread that could not be renamed is the lead's to fix by hand
      const why = (e instanceof Error ? e.message : String(e)).slice(0, 200);
      warnings.push(`THREAD_DONE_WARN ${lane.key} ${lane.thread}: ${why}`);
      cleanup.push(`thread not set done: ${why}`);
    }
  }
  return undefined;
};

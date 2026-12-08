import { hasThread, type Registry } from "../registry.ts";

const REFRESH_MS = 5_000;
const DISCORD_PREFIX = "discord:";

export const cacheOpenDiscordLaneThreads = (registry: Pick<Registry, "open">, now: () => number, log: (line: string) => void) => {
  let cached: ReadonlySet<string> = new Set();
  let expires = -Infinity;
  let pending: Promise<ReadonlySet<string>> | undefined;
  return (): Promise<ReadonlySet<string>> => {
    if (now() < expires) return Promise.resolve(cached);
    pending ??= registry.open().then((lanes) => {
      // Older lane records can still use "done" rather than the current terminal status "closed".
      const open = lanes.filter(({ status }: { readonly status?: string }) => status !== "done");
      return new Set(open.filter((lane) => hasThread(lane) && lane.thread.startsWith(DISCORD_PREFIX)).map((lane) => lane.thread.slice(DISCORD_PREFIX.length)));
    }).catch((error: unknown) => {
      log(`DISCORD_LANE_THREADS_FAIL ${(error instanceof Error ? error.message : String(error)).slice(0, 200)}`);
      return new Set<string>(); // Only the original scopes apply if the registry is unavailable.
    }).then((threads) => {
      cached = threads;
      expires = now() + REFRESH_MS;
      return cached;
    }).finally(() => { pending = undefined; });
    return pending;
  };
};

// How long a running job's --mem can still count as loading. 2026-12-11: kins-llm (dori heavy kins-llm --mem 78G) runs its
// model in a docker container, so its own process tree (the docker client, 14M) never showed the 78G it loaded within three
// minutes; three hours later its whole estimate still counted as coming, beside the MemAvailable it had already taken, and
// an 8G job waited at -58% free.
export const LOAD_WINDOW_MS = 30 * 60_000;

// memKb: what the job said it needs; usedKb: what its process tree uses now; since: when it took its slot; claimAvailKb:
// the host's MemAvailable then (absent in a slot an older dori took)
export type LoadingJob = { readonly memKb: number; readonly usedKb: number; readonly since: number; readonly claimAvailKb?: number | undefined };

// What running jobs said they need and do not use yet. A job past the loading window holds nothing: whatever it took is in
// MemAvailable by then. Within it, what a job uses is the larger of its process tree and, when every loading job recorded
// MemAvailable at its claim, how far MemAvailable fell since the oldest of those claims (memory outside the tree: a
// container, a GPU driver's buffers).
export const loadingReserveKb = (jobs: readonly LoadingJob[], availNowKb: number, now: number): number => {
  const loading = jobs.filter((j) => j.memKb > 0 && now - j.since < LOAD_WINDOW_MS);
  const byTree = loading.reduce((a, j) => a + Math.max(0, j.memKb - j.usedKb), 0);
  const oldest = loading.reduce<LoadingJob | undefined>((a, j) => (a && a.since <= j.since ? a : j), undefined);
  if (oldest?.claimAvailKb === undefined || loading.some((j) => j.claimAvailKb === undefined)) return byTree;
  const byHost = loading.reduce((a, j) => a + Math.max(j.memKb, j.usedKb), 0) - (oldest.claimAvailKb - availNowKb);
  return Math.max(0, Math.min(byTree, byHost));
};

// keeper.sso: ZzangDori drives the keeper's signed-in Edge over CDP itself and, when that work meets the company
// sign-in page, asks the vault keeper for one SSO login through this request (run as dori-vault by vault-request, no
// argument). It asks once (vault-edge.ts askKeeperSso) and prints only the keeper's answer category; exit 0 only on ok.
// The keeper alone holds the ID, PW and OTP and keeps every rule (window, pause or stop, VPN up, SSO_GAP_MS, maxFails).
import { askKeeperSso, SSO_WAIT_MS } from "./vault-edge.ts";

// ssoTurn's answers and askKeeperSso's own; anything else is unavailable
const ANSWERS = ["ok", "failed", "stopped", "vpn_unavailable", "outside_window", "too_soon", "timeout", "unavailable"];

export const keeperSso = (ask: () => Promise<string>): Promise<string> =>
  ask().then(a => (ANSWERS.includes(a) ? a : "unavailable"), () => "unavailable");

if (import.meta.main) {
  const answer = process.argv.length > 2 || process.geteuid?.() !== 994 ? "unavailable"
    : await keeperSso(() => askKeeperSso(ms => Bun.sleep(ms), SSO_WAIT_MS));
  console.log(answer);
  process.exitCode = answer === "ok" ? 0 : 2;
}

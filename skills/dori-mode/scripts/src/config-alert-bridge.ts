import { posix } from "node:path";
import { ConfigError } from "./config-validation.ts";
import { LANE_KEY } from "./registry.ts";

type BridgeSource = {
  readonly name: string;
  readonly account: string;
  readonly stateDir: string;
  readonly files: readonly string[];
};

export type BridgeConfig = {
  readonly bridges: readonly BridgeSource[];
  readonly bridgeCommandPrefix: readonly string[];
};

export const DEFAULT_BRIDGE_PREFIX = ["sudo", "-n", "-u", "{account}"] as const;

const validFile = (file: unknown): file is string => {
  if (file === "lead-inbox.json" || file === "reports.jsonl") return true;
  if (typeof file !== "string") return false;
  const [dir, lane, name, extra] = file.split("/");
  return dir === "lanes" && lane !== undefined && LANE_KEY.test(lane) && name === "reports.jsonl" && extra === undefined;
};

export const parseBridges = (raw: { readonly bridges?: unknown; readonly bridgeCommandPrefix?: unknown }): BridgeConfig => {
  const bridges = raw.bridges === undefined ? [] : raw.bridges;
  const prefix = raw.bridgeCommandPrefix === undefined ? DEFAULT_BRIDGE_PREFIX : raw.bridgeCommandPrefix;
  if (!Array.isArray(prefix) || !prefix.every((part: unknown): part is string => typeof part === "string" && part.length > 0 && !part.includes("\0")) ||
    !prefix[0] || prefix[0] === "{account}" || !prefix.includes("{account}")) {
    throw new ConfigError("bridgeCommandPrefix must be an argv array with a command and a separate {account} argument");
  }
  if (!Array.isArray(bridges)) throw new ConfigError("bridges must be an array");
  const names = new Set<string>();
  return { bridgeCommandPrefix: prefix, bridges: bridges.map((source: unknown): BridgeSource => {
    if (typeof source !== "object" || source === null ||
      !("name" in source) || typeof source.name !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(source.name) || names.has(source.name) ||
      !("account" in source) || typeof source.account !== "string" || !/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(source.account) ||
      !("stateDir" in source) || typeof source.stateDir !== "string" || !/^\/[A-Za-z0-9_./-]+$/.test(source.stateDir) || posix.normalize(source.stateDir) !== source.stateDir ||
      !("files" in source) || !Array.isArray(source.files) || !source.files.length || !source.files.every(validFile)) {
      throw new ConfigError("each bridges entry needs a unique name, an OS account, a normalized absolute stateDir, and supported alert file paths");
    }
    names.add(source.name);
    return { name: source.name, account: source.account, stateDir: source.stateDir, files: [...new Set(source.files)] };
  }) };
};

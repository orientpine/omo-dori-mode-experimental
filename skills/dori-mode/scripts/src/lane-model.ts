import type { DoriConfig } from "./config.ts";
import { herdrLeadSession, readHerdrSessions } from "./herdr-sessions.ts";
import { splitModel } from "./model-ref.ts";
import type { Lane } from "./registry.ts";
import type { Runner } from "./run.ts";

// A lane launched without --model starts on the lead’s current model.

// The model and thinking the lead runs now ("<provider>/<model>:<level>"), as dori lead and dori watch's lead check last
// read it from its session (herdr-sessions.json); undefined while none is recorded (an aoe lead, a lead not read yet) or
// only its startup --model is (modelFrom argv: stale after a /model).
export const leadModel = (config: Pick<DoriConfig, "stateDir" | "leadPane">): string | undefined => {
  const rec = config.leadPane ? readHerdrSessions(config.stateDir)[config.leadPane] : undefined;
  return rec?.modelFrom === "argv" ? undefined : rec?.model || undefined;
};

// The model a lane's new session starts with: the one chosen now, else the lead's of now (lead: true) unless the lane's own
// was chosen, else the lane's own.
export const laneModel = (config: Pick<DoriConfig, "stateDir" | "leadPane" | "defaultModel">, lane: Pick<Lane, "model" | "modelPinned">, chosen?: string): { readonly model: string; readonly lead: boolean } => {
  const lead = !chosen && !lane.modelPinned ? leadModel(config) : undefined;
  return { model: chosen || lead || lane.model || config.defaultModel, lead: !!lead };
};

// An omo agent's argv with a model's level as its own --thinking, (aoe.ts herdrAgentArgv: omo
// can start at another level than a :suffix says): "--model p/m:high" becomes "--model p/m --thinking high", and a
// --thinking of the template gives way. A model with no level leaves the argv as it is.
export const withThinking = (argv: readonly string[], model: string): string[] => {
  const { base, thinking } = splitModel(model);
  if (!thinking) return [...argv];
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? "";
    if (a === "--thinking") i++;
    else if (a.startsWith("--thinking=")) continue;
    else if (a === "--model" && argv[i + 1] === model) {
      out.push(a, base, "--thinking", thinking);
      i++;
    } else if (a === `--model=${model}`) out.push(`--model=${base}`, "--thinking", thinking);
    else out.push(a);
  }
  return out;
};

// The model a lane started with no --model runs on, chosen once for both the backlog's quota check and the launch: the
// lead's of now. On herdr the lead's session is read again first (dori lead's read: its log, so a /model since the last
// record counts), and the record decides; undefined when neither tells: the launch stops rather than guess defaultModel. A
// read that fails leaves the record as it was, and only with no model in it does its error stop the launch. aoe records no
// lead model, so it keeps defaultModel.
export const resolveLeadModel = async (run: Runner, config: Pick<DoriConfig, "backend" | "stateDir" | "sessionsDir" | "leadPane" | "defaultModel">): Promise<string | undefined> => {
  if (config.backend !== "herdr") return leadModel(config) ?? config.defaultModel;
  if (!config.leadPane) return undefined;
  const failed = await herdrLeadSession(run, config, config.leadPane, true).then(() => undefined, (e: unknown) => e);
  const model = leadModel(config);
  if (!model && failed !== undefined) throw failed;
  return model;
};

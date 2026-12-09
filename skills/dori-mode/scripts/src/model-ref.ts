const THINKING = /^(.*):(off|minimal|low|medium|high|xhigh|max)$/;
export const splitModel = (model: string): { readonly base: string; readonly thinking?: string } => {
  const m = THINKING.exec(model);
  return m?.[1] && m[2] ? { base: m[1], thinking: m[2] } : { base: model };
};

// An argv template with its {model} left out, for a start with no model chosen (owner 2026-12-09: omo's own settings pick
// the model then): "--model {model}" and "--model={model}" go as a whole, so omo never sees an empty or literal {model}.
export const withoutModel = (template: readonly string[]): string[] => {
  const out: string[] = [];
  for (const a of template) {
    if (!a.includes("{model}")) out.push(a);
    else if (!a.startsWith("-") && out.at(-1)?.startsWith("-") && !out.at(-1)?.includes("=")) out.pop();
  }
  return out;
};

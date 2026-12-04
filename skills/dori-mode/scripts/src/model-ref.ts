const THINKING = /^(.*):(off|minimal|low|medium|high|xhigh|max)$/;
export const splitModel = (model: string): { readonly base: string; readonly thinking?: string } => {
  const m = THINKING.exec(model);
  return m?.[1] && m[2] ? { base: m[1], thinking: m[2] } : { base: model };
};

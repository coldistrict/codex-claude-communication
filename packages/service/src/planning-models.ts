import type { PlanningEffort, PlanningModelSelection, ProviderRole } from '@collab/contracts';

/** Resolve only an advertised model and effort. Never silently substitute. */
export function resolvePlanningProfile(
  provider: ProviderRole,
  selection: PlanningModelSelection,
  rows: any[],
): { model: string; effortValue: PlanningEffort } {
  // Apply the same planning effort check to default and explicit selections.
  // The optional execution adviser has its own narrower set of effort levels.
  const row = rows.find(candidate => {
    if (!candidate || candidate.hidden === true) return false;
    if (selection.model === 'default') {
      return provider === 'codex' ? candidate.isDefault === true : candidate.value === 'default';
    }
    return provider === 'codex'
      ? candidate.model === selection.model
      : candidate.value === selection.model || candidate.resolvedModel === selection.model;
  });
  const model = provider === 'codex' ? row?.model : row?.resolvedModel;
  if (provider === 'claude' && /fable/i.test(model) && !/fable/i.test(selection.model)) {
    throw new Error('PLANNING_MODEL_UNAVAILABLE:claude: Fable requires an explicit selection.');
  }
  if (typeof model !== 'string' || !model) throw new Error(`PLANNING_MODEL_UNAVAILABLE:${provider}:${selection.model}. Start a new collaboration with an available model.`);
  const efforts = provider === 'codex' ? row.supportedReasoningEfforts : row.supportedEffortLevels;
  const supported = Array.isArray(efforts) && efforts.some(entry =>
    (provider === 'codex' ? entry?.reasoningEffort ?? entry : entry) === selection.effort);
  if (!supported) throw new Error(`PLANNING_EFFORT_UNAVAILABLE:${provider}:${model}:${selection.effort}. Start a new collaboration with an available effort.`);
  return { model, effortValue: selection.effort };
}

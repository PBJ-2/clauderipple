// OpenCode Zen's presets.ts note documents jev's /systemone-only judging shape:
// it cannot answer an ordinary chat/Responses/Messages turn. Keep it configurable
// for judges, but never advertise it as a chat model or generate a worker for it.
export function isJudgeOnlyModel(modelId: string): boolean {
  return modelId.toLowerCase().startsWith("jev");
}

/**
 * The Antigravity agent's Orchestrator models (`agy-gemini-pro-orchestrator`, `-neon`, `-argon`), which
 * the router does not offer (owner decision 2026-12-11; ARCHITECTURE §4d-iii "Orchestrator models").
 * Measured the same day: each is plan-then-execute (a planner, Carbon, Neon or Argon, then a fixed
 * executor, `gemini-flash-worker-agy`), takes no thought level and answers in 20 to 170+ seconds; under
 * Claude Code the session and its workers already orchestrate. The probe never saves them, and one
 * saved earlier (the config file is never edited for this) is left out wherever a model is offered:
 * the picker, Model Links, the slots, the ladders, the generated agent types.
 *
 * Only an id of this connection (the `agy-` prefix its models are saved under, optionally qualified
 * with a provider name before a `:` or carrying an `@effort` suffix) whose agy id names an orchestrator.
 */
export function isOrchestratorModel(modelId: string): boolean {
  const bare = modelId.slice(modelId.indexOf(":") + 1).replace(/@[a-z]+$/i, "").toLowerCase();
  return bare.startsWith("agy-") && /(^|-)orchestrator(-|$)/.test(bare.slice(4));
}

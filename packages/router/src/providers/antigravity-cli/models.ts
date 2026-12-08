// What the rest of the router needs to know about the Antigravity agent's models, without loading the
// agent itself (its ACP machinery): worker generation and the effort catalogue import this.

/** agy's thought levels (`thought_level`, 1.5.26: low, medium, high, xhigh for Gemini; Claude stops at high). */
export const AGY_EFFORT_LEVELS = ["low", "medium", "high", "xhigh"] as const;

/**
 * Every model of this connection is offered under `agy-<agy's id>`. agy lists Gemini and, on the
 * same Antigravity quota, Claude (`claude-opus-5-5`) — ids other routes already own: a bare
 * `claude-*` id belongs to the Claude pool and passes through to Anthropic, and the Google provider
 * declares the same `gemini-*` ids. A declared id two providers share is ambiguous and is refused
 * unqualified (targets.ts `declaredBy`), so a prefix of its own keeps every worker name, marker and
 * slot on this connection. The prefix never reaches agy (`agyModelId`).
 */
export const AGY_MODEL_PREFIX = "agy-";

/** agy's own id for one of this connection's models: the `agy-` prefix taken off. */
export function agyModelId(model: string): string {
  return model.startsWith(AGY_MODEL_PREFIX) ? model.slice(AGY_MODEL_PREFIX.length) : model;
}

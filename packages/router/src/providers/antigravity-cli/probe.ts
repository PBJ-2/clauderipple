// The dashboard's check of an Antigravity agent connection: is `agy` installed and signed in, and
// which models does its agent offer (ARCHITECTURE §4d-iii). A plain `agy acp` session in a throwaway
// folder is opened, its model selector read, and each model selected once to read the context window
// agy reports (`usage_update.size`) and the thought levels it takes. No prompt is sent.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SessionConfigOption } from "@agentclientprotocol/sdk";
import type { ProviderModel } from "../../config.ts";
import { isOrchestratorModel } from "../../model-policy.ts";
import { redactErrorText, redactTokenLike } from "../../redact.ts";
import { isAcpAuthError, selector } from "../google/acp-session.ts";
import { AGY_MODEL_PREFIX, AGY_SIGN_IN_HINT, agyEnvironment, findAgy } from "./index.ts";
import { AgySession, SETUP_TIMEOUT_MS } from "./session.ts";

/**
 * How long the probe waits after a model switch for agy's context-window report, how long the whole
 * check may take, and how long one setup request may (as for a turn). Mutable for tests.
 */
export const agentProbeTiming = { settleMs: 200, timeoutMs: 30_000, setupMs: SETUP_TIMEOUT_MS };

export type AgentProbe = { ok: boolean; auth: string; models: ProviderModel[]; error?: string };

export async function probeAgyAgent(body: { cli?: unknown }, routerPort?: number): Promise<AgentProbe> {
  const explicit = typeof body.cli === "string" && body.cli ? body.cli : undefined;
  const cli = findAgy(explicit);
  if (!cli) return { ok: false, auth: "missing-cli", models: [], error: explicit ? `${explicit} is not an executable file` : "Antigravity CLI (agy) is not installed on the router host" };
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "clauderipple-agy-probe-"));
  let session: AgySession | undefined;
  // One bound for the whole check, and each setup request bounded on its own (`setupMs`).
  const signal = AbortSignal.timeout(agentProbeTiming.timeoutMs);
  try {
    session = await AgySession.start(cli, dir, agyEnvironment(process.env, routerPort), signal, agentProbeTiming.setupMs);
    // agy reports the selected model's window after opening a session and after a switch that
    // changes it (never for an unchanged one): a model it does not report for keeps the last size.
    let size: number | undefined;
    session.hooks = {
      update: (update) => {
        if (update.sessionUpdate === "usage_update" && Number.isFinite(update.size) && update.size > 0) size = Math.floor(update.size);
      },
      permission: () => "deny",
    };
    await session.create(signal);
    const model = selector(session.configOptions, "model");
    if (!model?.values.length) return { ok: false, auth: "unknown", models: [], error: "Antigravity did not offer a model selector. Check your agy version and sign-in." };
    const settle = () => new Promise<void>((resolve) => setTimeout(resolve, agentProbeTiming.settleMs));
    const levelsOf = (options: SessionConfigOption[]) => selector(options, "thought_level")?.values.map((value) => value.value) ?? [];
    const entry = (id: string, name: string, levels: string[]): ProviderModel => ({
      id: `${AGY_MODEL_PREFIX}${id}`, name,
      ...(size ? { contextWindow: size } : {}),
      ...(levels.length ? { effortLevels: levels } : {}),
    });
    await settle();
    // The Orchestrator models are not offered (model-policy.ts `isOrchestratorModel`): not read, not saved.
    const offered = model.values.filter((value) => !isOrchestratorModel(`${AGY_MODEL_PREFIX}${value.value}`));
    if (!offered.length) return { ok: false, auth: "unknown", models: [], error: "Antigravity offered no model the router uses (its Orchestrator models are left out)." };
    // The model the session opened on is read without a switch; when that one is left out, every
    // model offered is switched to.
    const current = offered.find((value) => value.value === model.current);
    const models = current ? [entry(current.value, current.name, levelsOf(session.configOptions))] : [];
    for (const value of offered) {
      if (value.value === current?.value) continue;
      let options: SessionConfigOption[];
      try {
        options = await session.setOption(model.id, value.value, signal);
      } catch (error) {
        // A switch agy did not take (or never answered) leaves the list incomplete: what was read is
        // returned, but the check is not a success.
        const reason = redactErrorText(redactTokenLike(error instanceof Error ? error.message : String(error)), [], 300);
        return { ok: false, auth: "ok", models, error: `Antigravity did not switch to ${value.name || value.value}, so only ${models.length} of its ${offered.length} models are listed: ${reason}` };
      }
      await settle();
      models.push(entry(value.value, value.name, levelsOf(options)));
    }
    return { ok: true, auth: "ok", models };
  } catch (error) {
    if (isAcpAuthError(error)) return { ok: false, auth: "missing", models: [], error: `Antigravity is not signed in: ${AGY_SIGN_IN_HINT}` };
    const text = redactErrorText(redactTokenLike(error instanceof Error ? error.message : String(error)), [], 300);
    return { ok: false, auth: /not signed in|sign in|authentication|login/i.test(text) ? "missing" : "unknown", models: [], error: text };
  } finally {
    await session?.close().catch(() => {});
    await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

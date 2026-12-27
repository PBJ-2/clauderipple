import { randomUUID } from "node:crypto";
import type { Config } from "../../config.ts";
import { cliVersion } from "./api.ts";
import { COMMAND_CODE_API } from "./catalog.ts";
import { commandCodeExecutable } from "./index.ts";
import { readCommandCodeLoginKey, validateCommandCodeKey, zeroDataRetention } from "./shared.ts";

// Command Code 1.100.0's headless decision model uses the normal CLI login on this fixed route.
const MODEL = "typesafe/jev";
const EFFORTS = ["low", "medium", "high", "xhigh", "max"];
const ASKED = ["none", ...EFFORTS, "auto"];
const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

export async function commandCodeJevConnection(cfg: Pick<Config, "providers">) {
  const provider = Object.values(cfg.providers).find(p => p.type === "command-code" && (p.transport === "api" || p.transport === "cli"));
  if (provider?.type !== "command-code") return undefined;
  const env = process.env.COMMAND_CODE_API_KEY?.trim();
  const loginKey = (key?: string): key is string => !!key && /^user_\S+$/.test(key) && !validateCommandCodeKey(key);
  // COMMAND_CODE_API_KEY is shared with Studio; never let a Studio key shadow a normal login here.
  const key = loginKey(env) ? env : await readCommandCodeLoginKey();
  return loginKey(key) ? { provider, key } : undefined;
}

function question(raw: unknown, choices: string[]) {
  const value = record(raw);
  const criteria = record(value?.criteria);
  if (value?.type !== "choice" || typeof value.instructions !== "string" || !criteria) return undefined;
  const descriptions = choices.map(choice => criteria[choice]);
  if (!descriptions.every(description => typeof description === "string")) return undefined;
  return { type: "choice", instructions: value.instructions, criteria: Object.fromEntries(choices.map((choice, i) => [choice, descriptions[i]])) };
}

export function commandCodeJevBody(raw: unknown) {
  const body = record(raw);
  const state = record(body?.state);
  if (!state) return undefined;
  const { task, current_model, current_effort, recent_conversation, next_message } = state;
  if (typeof task !== "string" || typeof recent_conversation !== "string" || typeof next_message !== "string" ||
    (current_model !== null && typeof current_model !== "string") ||
    (current_effort !== null && (typeof current_effort !== "string" || !EFFORTS.includes(current_effort)))) return undefined;
  const questions = record(body?.questions);
  const effort = question(questions?.effort, EFFORTS);
  const asked = question(questions?.asked, ASKED);
  if (!effort || !asked) return undefined;
  return { model: MODEL, state: { task, current_model, current_effort, recent_conversation, next_message }, questions: { effort, asked } };
}

function answer(raw: unknown, choices: string[]) {
  const value = record(raw);
  if (!value || (value.type !== undefined && value.type !== "choice") || typeof value.choice !== "string" || !choices.includes(value.choice)) return undefined;
  const odds = record(value.probabilities);
  const probability = (n: unknown): n is number => typeof n === "number" && n >= 0 && n <= 1;
  return {
    type: "choice", choice: value.choice,
    ...(probability(value.confidence) ? { confidence: value.confidence } : {}),
    ...(odds ? { probabilities: Object.fromEntries(choices.filter(choice => probability(odds[choice])).map(choice => [choice, odds[choice]])) } : {}),
  };
}

export async function askCommandCodeJev(
  body: NonNullable<ReturnType<typeof commandCodeJevBody>>,
  connection: NonNullable<Awaited<ReturnType<typeof commandCodeJevConnection>>>,
  clientSignal: AbortSignal,
): Promise<{ status: number; body: unknown }> {
  const timeout = AbortSignal.timeout(4_500);
  try {
    const upstream = await fetch(`${COMMAND_CODE_API}/provider/v1/systemone`, {
      method: "POST", redirect: "error", signal: AbortSignal.any([clientSignal, timeout]),
      headers: {
        authorization: `Bearer ${connection.key}`, "content-type": "application/json", "user-agent": "cli",
        "x-command-code-version": await cliVersion(await commandCodeExecutable(connection.provider.cli)),
        "x-cli-environment": "production", "x-project-slug": "local", "x-taste-learning": "false", "x-session-id": randomUUID(),
        ...(await zeroDataRetention() ? { "x-cmd-zdr": "1" } : {}),
      },
      body: JSON.stringify(body),
    });
    if (!upstream.ok) {
      void upstream.body?.cancel().catch(() => {});
      // Keep local 409 (not connected), 503 (transport), and 504 (deadline) distinct.
      const status = [401, 402, 403, 429].includes(upstream.status) ? upstream.status : 502;
      return { status, body: { error: "Command Code Jev refused the request" } };
    }
    const result = record(await upstream.json());
    const answers = record(result?.answers) ?? record(record(result?.result)?.answers);
    const effort = answer(answers?.effort, EFFORTS);
    const asked = answer(answers?.asked, ASKED);
    if (!effort) return { status: 502, body: { error: "Command Code Jev returned no verdict" } };
    const usage = record(result?.usage);
    const tokens = (n: unknown) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : 0;
    return { status: 200, body: { answers: { effort, asked }, usage: { input_tokens: tokens(usage?.input_tokens), output_tokens: tokens(usage?.output_tokens) } } };
  } catch (error) {
    if (timeout.aborted) return { status: 504, body: { error: "Command Code Jev timed out" } };
    if (error instanceof SyntaxError) return { status: 502, body: { error: "Command Code Jev returned invalid JSON" } };
    return { status: 503, body: { error: "Command Code Jev could not be reached" } };
  }
}

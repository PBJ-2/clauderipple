import test from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Sessions } from "../src/sessions.ts";
import { PermissionQueue } from "../src/permissions.ts";
import { BridgeClient } from "../src/bridge-client.ts";
import type { DesktopProcess } from "../src/desktop.ts";
import type { AlertBody } from "../src/protocol.ts";

const id = "cccccccc-cccc-cccc-cccc-cccccccccccc";
const line = (value: unknown): string => JSON.stringify(value) + "\n";
const user = { type: "user", uuid: "u1", cwd: "/synthetic/project", timestamp: "2026-10-12T01:00:00Z", message: { content: "First prompt" } };
const assistant = { type: "assistant", uuid: "a1", message: { id: "m1", model: "test-model", stop_reason: "end_turn", content: [{ type: "text", text: "Answer" }] } };
/** A turn the API failed, as a Claude app transcript ends it (2026-12-01): no result line, but the CLI's own
 * assistant line marked `isApiErrorMessage`, with the error as its text. */
const apiError = { parentUuid: "a1", isSidechain: false, type: "assistant", uuid: "a-err", timestamp: "2026-10-12T01:01:00Z",
  message: { id: "m-err", model: "<synthetic>", role: "assistant", stop_reason: "stop_sequence", stop_sequence: "", type: "message",
    content: [{ type: "text", text: "API Error: Server error mid-response. The response above may be incomplete." }] },
  error: "server_error", isApiErrorMessage: true, entrypoint: "claude-desktop" };

/** A Remote Control transport that answers the cursor reads and holds its stream open until aborted. */
const idleBridge = (status: () => DesktopProcess["status"] = () => "idle"): BridgeClient => new BridgeClient({
  auth: () => ({ accessToken: "test", organizationUuid: "org", expiresAt: Date.now() + 60_000 }),
  fetch: async (url, options) => {
    if (String(url).includes("sort_order=")) return Response.json({ data: [] });
    // Remote Control reports the same run state the app's registry keeps.
    if (!String(url).includes("/events/stream")) return Response.json({ worker_status: status() === "idle" ? "idle" : status() === "waiting" ? "requires_action" : "running" });
    return new Response(new ReadableStream<Uint8Array>({ start(controller) {
      options?.signal?.addEventListener("abort", () => { try { controller.close(); } catch { /* already closed */ } }, { once: true });
    } }));
  },
});

/** A Mac session the host only reads: a transcript in a synthetic projects dir, plus a registry entry.
 * Everything a transition needs (the clock, the away answer, the registry) is injected. */
function fixture(t: TestContext, opts: { status?: DesktopProcess["status"]; tail?: unknown[]; away?: boolean; bridgeId?: string } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mac-alerts-"));
  const project = path.join(root, "projects", "project");
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(project, `${id}.jsonl`), [line(user), line(assistant), ...(opts.tail ?? []).map(line)].join(""));
  const registry = new Map<string, DesktopProcess>([[id, { sessionId: id, pid: 42, status: opts.status ?? "busy", ...(opts.bridgeId ? { bridgeSessionId: opts.bridgeId } : {}) }]]);
  const alerts: { session: string; body: AlertBody }[] = [];
  let now = Date.now();
  let awayNow = opts.away ?? true;
  let probes = 0;
  const make = () => new Sessions({
    dir: path.join(root, "host"), now: () => now,
    desktopProjects: path.join(root, "projects"), desktopRegistry: () => registry, desktopProcesses: () => "",
    permissions: PermissionQueue.open(path.join(root, "permissions.json")), bridgeClient: idleBridge(() => registry.get(id)!.status),
    router: { status: async () => ({ ok: true, proxyEnv: {} }), figures: async () => { throw new Error("unused"); } },
    queryFn: () => { throw new Error("no SDK is spawned for a Mac session"); },
    log: () => {}, onEvent: () => {}, onSessions: () => {},
    onAlert: (session, body) => alerts.push({ session, body }),
    away: async () => { probes++; return awayNow; },
  });
  let sessions = make();
  t.after(async () => {
    sessions.shutdown();
    await new Promise(resolve => setImmediate(resolve));
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  return {
    registry, alerts,
    get sessions() { return sessions; },
    /** The host stops and starts again on the same files, as launchd restarts it. */
    restart: async () => {
      sessions.shutdown();
      await new Promise(resolve => setImmediate(resolve));
      sessions = make();
      sessions.recover();
    },
    write: (lines: unknown[]) => fs.appendFileSync(path.join(project, `${id}.jsonl`), lines.map(line).join("")),
    probes: () => probes,
    setStatus: (status: DesktopProcess["status"]) => { registry.get(id)!.status = status; },
    setAway: (value: boolean) => { awayNow = value; },
    advance: () => { now += 4000; },
    poll: async () => { await sessions.pollDesktop(); await new Promise(resolve => setImmediate(resolve)); },
  };
}

test("a Mac session alerts once when its turn finishes and once when it newly waits for approval", async t => {
  const f = fixture(t);
  await f.poll();
  assert.equal(f.alerts.length, 0, "the host's first sight of a session only seeds it");
  f.advance(); f.setStatus("idle");
  await f.poll();
  assert.deepEqual(f.alerts, [{ session: id, body: { kind: "result", ok: true } }]);
  f.advance();
  await f.poll();
  assert.equal(f.alerts.length, 1, "an idle session does not alert again");
  f.advance(); f.setStatus("waiting");
  await f.poll();
  assert.deepEqual(f.alerts.map(a => a.body), [{ kind: "result", ok: true }, { kind: "permission" }]);
  assert.equal(f.alerts[1]!.session, id);
  f.advance();
  await f.poll();
  assert.equal(f.alerts.length, 2, "still waiting is not a new approval");
  f.advance(); f.setStatus("busy");
  await f.poll();
  assert.equal(f.alerts.length, 2, "work starting is not a push");
  f.advance(); f.setStatus("idle");
  await f.poll();
  assert.equal(f.alerts.length, 3, "the next finished turn alerts");
});

test("a Claude app turn that ended on an API error alerts ok:false, and a later reply or prompt is a turn of its own", async t => {
  const f = fixture(t, { tail: [apiError] });
  await f.poll();
  f.advance(); f.setStatus("idle");
  await f.poll();
  assert.deepEqual(f.alerts, [{ session: id, body: { kind: "result", ok: false } }]);
  // The person asks again and the model answers: that turn finished.
  f.write([{ ...user, uuid: "u2", message: { content: "다시 시도해 주세요" } }, { ...assistant, uuid: "a2", message: { ...assistant.message, id: "m2" } }]);
  f.advance(); f.setStatus("busy");
  await f.poll();
  f.advance(); f.setStatus("idle");
  await f.poll();
  assert.deepEqual(f.alerts.map(a => a.body), [{ kind: "result", ok: false }, { kind: "result", ok: true }]);
});

test("a bridged Claude app turn that ended on an API error pushes failed", async t => {
  const f = fixture(t, { bridgeId: "bridge-session" });
  f.sessions.log(id);
  await f.poll();
  f.write([{ ...user, uuid: "u2", message: { content: "Next" } }, apiError]);
  f.advance(); f.setStatus("idle");
  await f.poll();
  assert.deepEqual(f.alerts.map(a => a.body), [{ kind: "result", ok: false }]);
});

test("a host restart leaves a bridged turn to the Claude app: no stop notice, and no push for a turn that ended while it was down", async t => {
  const f = fixture(t, { bridgeId: "bridge-session" });
  const recordId = () => f.sessions.list().find(s => s.desktopBridge)!.id;
  f.sessions.log(id);
  await f.poll();
  const rid = recordId();
  assert.equal(f.sessions.summaryOf(rid)?.state, "running");
  // The app's turn goes on through the restart: no notice, and the record still reads as running.
  await f.restart();
  const notices = () => f.sessions.log(rid).readAfter(0).events.filter(e => e.kind === "notice" && e.code === "host_restarted");
  assert.deepEqual(notices(), [], "the turn runs in the app, not in the host");
  assert.equal(f.sessions.summaryOf(rid)?.state, "running", "the saved state stands until the app's is read");
  f.advance();
  await f.poll();
  assert.equal(f.sessions.summaryOf(rid)?.state, "running");
  f.advance(); f.setStatus("idle");
  await f.poll();
  assert.deepEqual(f.alerts.map(a => a.body), [{ kind: "result", ok: true }], "the turn that ended after the restart pushes");

  // A turn that ended while the host was down is not announced when the first poll reads it idle.
  f.advance(); f.setStatus("busy");
  await f.poll();
  assert.equal(f.sessions.summaryOf(rid)?.state, "running");
  await f.restart();
  f.setStatus("idle");
  f.advance();
  await f.poll();
  assert.equal(f.sessions.summaryOf(rid)?.state, "idle");
  assert.equal(f.alerts.length, 1, "no push for a turn that ended before this host started");
  assert.deepEqual(notices(), []);
});

test("nothing is sent while the Mac is not away, and the transition is spent, not postponed", async t => {
  const f = fixture(t, { away: false });
  await f.poll();
  f.advance(); f.setStatus("idle");
  await f.poll();
  assert.equal(f.alerts.length, 0, "at the desk: no push");
  assert.ok(f.probes() >= 1, "the away probe was asked");
  f.setAway(true);
  f.advance(); f.setStatus("busy");
  await f.poll();
  f.advance(); f.setStatus("idle");
  await f.poll();
  assert.deepEqual(f.alerts, [{ session: id, body: { kind: "result", ok: true } }], "only the turn that ended while away");
});

test("a host that starts while sessions are idle pushes nothing for their old turns", async t => {
  const f = fixture(t, { status: "idle" });
  await f.poll();
  f.advance();
  await f.poll();
  assert.equal(f.alerts.length, 0, "seeded idle: old turns are not re-announced");
  f.advance(); f.setStatus("busy");
  await f.poll();
  f.advance(); f.setStatus("idle");
  await f.poll();
  assert.equal(f.alerts.length, 1, "only the turn that ran and ended after the start");
});

test("a bridged session pushes when its turn ends, as its transcript has no result line to push", async t => {
  const f = fixture(t, { bridgeId: "bridge-session" });
  f.sessions.log(id); // the phone opened it: the host now tails it as a bridged record
  const listed = () => f.sessions.list().find(s => s.desktopBridge);
  assert.ok(listed(), "the phone's session is a bridged record");
  f.advance();
  await f.poll();
  assert.equal(f.alerts.length, 0, "the first sight only seeds it");
  f.advance(); f.setStatus("idle");
  await f.poll();
  assert.deepEqual(f.alerts.map(a => a.body), [{ kind: "result", ok: true }], "2026-12-01: a finished Claude app turn reached no phone");
  assert.equal(f.alerts[0]!.session, listed()!.id);
  f.advance();
  await f.poll();
  assert.equal(f.alerts.length, 1, "an idle session does not alert again");
});

test("a bridged turn that closed on a wrap_up question pushes the question; a result line it wrote is not pushed twice", async t => {
  const wrap = { type: "assistant", uuid: "a-wrap", message: { id: "m-wrap", model: "test-model", stop_reason: "tool_use",
    content: [{ type: "tool_use", id: "toolu-wrap", name: "mcp__ccd_turn__wrap_up", input: { recap: "Installed.", ask: "Install it now?" } }] } };
  const f = fixture(t, { bridgeId: "bridge-session", tail: [wrap] });
  f.sessions.log(id);
  await f.poll();
  f.advance(); f.setStatus("idle");
  await f.poll();
  assert.deepEqual(f.alerts.map(a => a.body), [{ kind: "question", ask: "Install it now?", blocked: false }]);

  const g = fixture(t, { bridgeId: "bridge-session" });
  g.sessions.log(id);
  await g.poll();
  g.write([{ type: "result", subtype: "success", is_error: false }]);
  g.advance(); g.setStatus("idle");
  await g.poll();
  assert.equal(g.alerts.length, 0, "the appended result event pushed this turn already");
});

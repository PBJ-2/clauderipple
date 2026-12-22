// The permission mode the phone's list shows for a Claude app session: whichever was said last of the phone's confirmed
// change, a dated prompt line in the transcript and the mod's own reading (sessions.ts modeInForce).
import test from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { bridgeFixture, bridgeId, line, tick, type BridgeFixture } from "./bridge-fixture.ts";
import type { PermissionMode } from "../src/protocol.ts";
import type { QueryFn } from "../src/sessions.ts";

const settle = async () => { for (let i = 0; i < 6; i++) await tick(); };
const shown = (f: BridgeFixture) => f.sessions.list().find(s => s.id === bridgeId)?.permissionMode;
const prompt = (f: BridgeFixture, uuid: string, permissionMode: string, at?: number) =>
  fs.appendFileSync(f.file, line({ type: "user", uuid, permissionMode, ...(at === undefined ? {} : { timestamp: new Date(at).toISOString() }), message: { content: `prompt ${uuid}` } }));

/** A session whose mode the phone has just changed to `mode`, confirmed by the bridge. */
async function changed(t: TestContext, mode: PermissionMode, opts: Parameters<typeof bridgeFixture>[1] = {}): Promise<BridgeFixture> {
  const f = bridgeFixture(t, opts);
  const changing = f.sessions.setMode(bridgeId, mode, "phone-change");
  await settle();
  const request = (f.posts[0] as { events: { payload: { request_id: string } }[] }).events[0]!.payload;
  f.emit({ type: "control_response", response: { request_id: request.request_id, subtype: "success", response: {} } });
  assert.equal((await changing).status, "applied");
  assert.equal(shown(f), mode);
  await f.sessions.pollDesktop();
  return f;
}

test("a later mod report shows the mode changed on the computer, and the list goes out at once", async t => {
  const f = await changed(t, "acceptEdits");
  f.advance();
  f.sessions.modInbox.listen(bridgeId, f.now(), [], "acceptEdits");
  f.advance();
  const sent = f.onSessions();
  f.sessions.modInbox.listen(bridgeId, f.now(), [], "plan");
  assert.equal(shown(f), "plan");
  assert.equal(f.onSessions(), sent + 1);
  f.sessions.modInbox.listen(bridgeId, f.now(), [], "plan");
  assert.equal(f.onSessions(), sent + 1, "the same mode again sends nothing");
  // A mode this host does not know leaves what is known.
  f.advance();
  f.sessions.modInbox.listen(bridgeId, f.now(), [], "someFutureMode");
  assert.equal(shown(f), "acceptEdits");
});

test("a report from before the phone's change does not undo it", async t => {
  const f = bridgeFixture(t);
  f.sessions.log(bridgeId);
  f.sessions.modInbox.listen(bridgeId, f.now() - 60_000, [], "plan");
  assert.equal(shown(f), "plan");
  const changing = f.sessions.setMode(bridgeId, "auto", "later");
  await settle();
  const request = (f.posts[0] as { events: { payload: { request_id: string } }[] }).events[0]!.payload;
  f.emit({ type: "control_response", response: { request_id: request.request_id, subtype: "success", response: {} } });
  await changing;
  assert.equal(shown(f), "auto");
});

test("a dated prompt line after the change shows the computer's mode through the poll alone; an older or undated one does not", async t => {
  const f = await changed(t, "acceptEdits");
  prompt(f, "older", "default", f.now() - 60_000);
  f.advance(); await f.sessions.pollDesktop();
  assert.equal(shown(f), "acceptEdits");
  prompt(f, "undated", "plan");
  f.advance(); await f.sessions.pollDesktop();
  assert.equal(shown(f), "acceptEdits");
  await f.sessions.pollDesktop();
  const sent = f.onSessions();
  f.advance();
  prompt(f, "later", "bypassPermissions", f.now());
  f.advance(); await f.sessions.pollDesktop();
  assert.equal(shown(f), "bypassPermissions");
  assert.ok(f.onSessions() > sent, "no phone action was needed");
  // The mod's later reading stands over the line in turn.
  f.sessions.modInbox.listen(bridgeId, f.now(), [], "auto");
  assert.equal(shown(f), "auto");
});

test("a session that goes on here once the app has let it go runs in the mode the phone shows for it", async t => {
  const started: { permissionMode?: string; allowDangerouslySkipPermissions?: boolean }[] = [];
  const query: QueryFn = ({ options }) => { started.push(options as never); return { async *[Symbol.asyncIterator]() {}, interrupt: async () => {}, setModel: async () => {}, setPermissionMode: async () => {}, close() {} } as never; };
  for (const mode of ["plan", "bypassPermissions"] as const) {
    const f = await changed(t, "acceptEdits", { query });
    f.advance();
    f.sessions.modInbox.listen(bridgeId, f.now(), [], mode);
    f.registry.clear();
    await f.sessions.pollDesktop();
    assert.equal(shown(f), mode);
    await f.sessions.send(bridgeId, `go-on-${mode}`, "go on");
    await settle();
    assert.equal(shown(f), mode);
    assert.equal(started.at(-1)?.permissionMode, mode, "not in the last mode set from the phone");
    assert.equal(!!started.at(-1)?.allowDangerouslySkipPermissions, mode === "bypassPermissions");
  }
  assert.equal(started.length, 2);
});

test("a confirmation saved by an earlier host, with no time of its own, yields only to what is said from now on", async t => {
  const f = await changed(t, "acceptEdits");
  const file = `${f.root}/host/sessions.json`;
  f.sessions.shutdown();
  const records = JSON.parse(fs.readFileSync(file, "utf8")) as { modeConfirmedAt?: number }[];
  assert.equal(typeof records[0]!.modeConfirmedAt, "number");
  delete records[0]!.modeConfirmedAt;
  fs.writeFileSync(file, JSON.stringify(records));
  prompt(f, "before", "plan", f.now() - 1000);
  const { Sessions } = await import("../src/sessions.ts");
  const { PermissionQueue } = await import("../src/permissions.ts");
  const { BridgeClient } = await import("../src/bridge-client.ts");
  const next = new Sessions({ now: f.now, dir: `${f.root}/host`, desktopProjects: `${f.root}/projects`, desktopRegistry: () => f.registry, desktopProcesses: () => "", permissions: PermissionQueue.open(`${f.root}/permissions.json`),
    bridgeClient: new BridgeClient({ auth: () => null as never, fetch: async () => Response.json({ data: [] }) }), router: { status: async () => ({ ok: true, proxyEnv: {} }), figures: async () => { throw new Error("unused"); } },
    queryFn: () => { throw new Error("no SDK"); }, log() {}, onEvent() {}, onSessions() {} });
  t.after(() => next.shutdown());
  const mode = () => next.list().find(s => s.id === bridgeId)?.permissionMode;
  assert.equal(mode(), "acceptEdits");
  next.modInbox.listen(bridgeId, f.now() + 1, [], "default");
  assert.equal(mode(), "default");
});

test("among the prompts of one read the newest names the mode, not the last in line order", async t => {
  const f = bridgeFixture(t);
  f.sessions.log(bridgeId);
  prompt(f, "newest", "plan", f.now() - 1000);
  prompt(f, "older", "default", f.now() - 60_000);
  prompt(f, "undated", "auto");
  f.advance(); await f.sessions.pollDesktop();
  assert.equal(shown(f), "plan");
});

test("a known mode stays when its prompt slides out of both windows, unless the transcript shrank or was not the same one", async t => {
  const f = bridgeFixture(t);
  const filler = (name: string) => fs.appendFileSync(f.file, Array.from({ length: 200 }, (_, i) => line({ type: "attachment", uuid: `${name}-${i}`, timestamp: new Date(f.now()).toISOString(), attachment: { type: "file", text: "x".repeat(2000) } })).join(""));
  const first = fs.readFileSync(f.file, "utf8");
  prompt(f, "first", "default", f.now() - 60_000);
  filler("before");
  prompt(f, "named", "plan", f.now());
  f.sessions.log(bridgeId);
  assert.equal(shown(f), "plan");
  filler("after");
  f.advance(); await f.sessions.pollDesktop();
  assert.equal(shown(f), "plan");
  // Replaced by a shorter transcript: what it says now is all there is.
  fs.writeFileSync(f.file, first);
  prompt(f, "replaced", "acceptEdits", f.now() - 30_000);
  f.advance(); await f.sessions.pollDesktop();
  assert.equal(shown(f), "acceptEdits");
});

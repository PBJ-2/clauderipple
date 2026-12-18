// The dashboard's "use Claude's default connection" card (Clients page): its markup exists, it talks to
// /api/direct with {direct}, and every string it draws exists in every language the dashboard speaks.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { parseConnectionState, parseDirectResult } from "../src/cli-control.ts";

const uiDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../ui");
const read = (name: string): string => fs.readFileSync(path.join(uiDir, name), "utf8");

/** The dictionary with the later Object.assign blocks (the connection strings live in those). */
function loadI18n(): Record<string, Record<string, string>> {
  const source = read("i18n.js");
  const start = source.indexOf("const I18N = {");
  // The file ends with browser-only code; the dictionary ends with the last Object.assign block.
  const last = source.lastIndexOf("Object.assign(I18N.");
  const end = source.indexOf("\n});", last);
  assert.ok(start > 0 && end > last, "i18n.js no longer contains the dictionary");
  return new Function(`${source.slice(start, end + 5)}; return I18N;`)() as Record<string, Record<string, string>>;
}

test("the card's markup exists on the Clients page", () => {
  const html = read("index.html");
  const clients = html.slice(html.indexOf('id="view-clients"'));
  for (const id of ["client-direct-card", "client-direct-title", "client-direct-sub", "client-direct-actions", "client-direct-footer", "client-direct-msg"]) {
    assert.ok(clients.includes(`id="${id}"`), id);
  }
});

test("the card reads /api/direct on every visit and switches with {direct}", () => {
  const source = read("app.js");
  assert.ok(source.includes('if (name === "clients") void loadDirect();'), "read on every visit");
  assert.ok(source.includes('api("/api/direct")'), "reads the state");
  assert.ok(source.includes('api("/api/direct", { method: "POST"') && source.includes("JSON.stringify({ direct })"), "switches with {direct}");
  // el() sets an attribute, so a false would still disable the button: only "" or nothing may be passed.
  assert.ok(!source.includes("disabled: directBusy,"), "disabled must not be given a boolean");
});

test("a switch asks first, and only a yes reaches the POST", () => {
  const source = read("app.js");
  const body = source.slice(source.indexOf("async function switchDirect"));
  const ask = body.indexOf('confirm(t(direct ? "conn.confirmOn" : "conn.confirmOff"))');
  assert.ok(ask > 0 && ask < body.indexOf('api("/api/direct", { method: "POST"'), "the confirmation comes before the request");
});

test("its state is declared before the first showView() runs at load", () => {
  // showView() runs while the script loads and calls loadDirect(); a `let` further down the file is
  // still in its temporal dead zone then, so the first read threw and the card never appeared.
  const source = read("app.js");
  const firstShow = source.indexOf('showView((location.hash || "#health")');
  assert.ok(firstShow > 0, "the load-time showView() moved");
  for (const name of ["directState", "directBusy", "directSwitched"]) {
    const at = source.indexOf(`let ${name} =`);
    assert.ok(at > 0 && at < firstShow, `${name} must be declared before the load-time showView()`);
  }
});

test("every string the card draws exists in every language", () => {
  const source = read("app.js");
  const code = source.slice(source.indexOf("function agoText("), source.indexOf("async function toggleStatusMod"));
  const used = new Set([...code.matchAll(/"(conn\.[\w.]+)"/g)].map((m) => m[1]!));
  for (const key of ["conn.directTitle", "conn.directBody", "conn.directOn", "conn.directOnHint", "conn.directOff", "conn.mixedTitle", "conn.mixedBody", "conn.restartTitle", "conn.restartBody", "conn.restartYours", "conn.confirmOn", "conn.confirmOff", "conn.fx.cfgTitle", "conn.fx.cfgRipple", "conn.fx.cfgDirect", "conn.fx.cfgMixed", "conn.fx.fxTitle", "conn.fx.probeOk", "conn.fx.probeFail", "conn.fx.seen", "conn.fx.none", "conn.fx.noneDirect", "conn.fx.stillRouted", "conn.fx.probing", "conn.fx.unknown", "conn.fx.badgeOk", "conn.fx.badgeBad", "conn.fx.badgeDirect", "conn.res.directOnOk", "conn.res.directOffOk", "conn.res.fail"]) {
    assert.ok(used.has(key), `the card no longer uses ${key}`);
  }
  for (const [lang, dict] of Object.entries(loadI18n())) {
    for (const key of used) assert.ok(dict[key], `${lang}: ${key}`);
  }
});

test("parseConnectionState takes doctor's last line and refuses anything else", () => {
  assert.deepEqual(parseConnectionState('log\n{"mode":"mixed","desktop":{"proxy":"ripple"},"cli":{"proxy":"none"}}'), { mode: "mixed", desktop: "ripple", cli: "none" });
  assert.deepEqual(parseConnectionState('{"mode":"ripple"}'), { mode: "ripple", desktop: null, cli: null });
  assert.equal(parseConnectionState('{"mode":"other"}'), null);
  assert.equal(parseConnectionState("not json"), null);
  assert.equal(parseConnectionState(""), null);
});

test("parseDirectResult takes the last verdict line and nothing else", () => {
  const verdict = '{"ok":false,"mode":"ripple","restartClaude":true,"detail":"declined"}';
  assert.deepEqual(parseDirectResult(`note\n${verdict}`), { ok: false, detail: "declined", changed: true });
  assert.deepEqual(parseDirectResult(`${verdict}\n(node:1) Warning: something\n`), { ok: false, detail: "declined", changed: true }, "a warning after it");
  assert.deepEqual(parseDirectResult('{"ok":true,"detail":"x","changed":false}'), { ok: true, detail: "x", changed: false });
  assert.equal(parseDirectResult("switched"), null);
  assert.equal(parseDirectResult('{"mode":"direct"}\n[1,2]\nnull'), null);
  assert.equal(parseDirectResult(""), null);
});

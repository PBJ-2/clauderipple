// A request made on the Fast tier is marked FAST in the dashboard's recent-requests table, and its
// expanded detail shows the requested and the served tier side by side (#97). The mark follows the
// requested tier: the ChatGPT sign-in often serves `default` for a request made on `priority` (#54).
// The dashboard is a classic script, so its row and detail builders are evaluated straight from the
// source text, as the other UI tests do, on a minimal stand-in for the DOM they build with.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const uiDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../ui");

type FakeNode = { tag: string; className: string; textContent: string; attrs: Record<string, string>; children: FakeNode[] };
type Record_ = { id: string; at: string; ms: number; kind: string; source: string; target: string; provider: string; ok: boolean; status: number; requestedTier?: string; servedTier?: string; effort?: string; account?: string; accountLabel?: string; credential?: string };
type FakeElement = { hidden: boolean; textContent: string; attrs: Record<string, string>; setAttribute: (key: string, value: string) => void };
type FakeListDom = {
  rows: FakeNode[];
  scroll: { scrollLeft: number; hidden: boolean; classList: { toggle: () => void } };
  empty: FakeElement;
  note: FakeElement;
  toggle: FakeElement;
  error: FakeElement;
};
type ListId = "requests" | "failed-requests";
type Builders = {
  requestRow: (record: Record_) => FakeNode;
  requestDetail: (record: Record_) => FakeNode;
  render: (records: Record_[], expanded?: string, open?: boolean) => FakeNode[];
  renderList: (id: ListId, records: Record_[], opts?: { expanded?: string; open?: boolean }) => FakeListDom;
  paintState: (id: ListId, drawnKey: string | null, failedKey: string | null, records?: Record_[], open?: boolean) => FakeListDom;
};

function sourceBetween(source: string, from: string, to: string): string {
  const start = source.indexOf(from);
  const end = source.indexOf(to, start + from.length);
  assert.ok(start >= 0 && end > start, `app.js no longer contains ${from} through ${to}`);
  return source.slice(start, end);
}

function loadI18n(): Record<string, Record<string, string>> {
  const source = fs.readFileSync(path.join(uiDir, "i18n.js"), "utf8");
  const start = source.indexOf("const I18N = {");
  const end = source.indexOf("\n};", start);
  assert.ok(start > 0 && end > start, "i18n.js no longer contains the dictionary");
  return new Function(`${source.slice(start, end + 3)}; return I18N;`)() as Record<string, Record<string, string>>;
}

function load(configuredProviders: Record<string, unknown> = {}, lang = "en"): Builders {
  const app = fs.readFileSync(path.join(uiDir, "app.js"), "utf8").replaceAll("\r\n", "\n");
  const i18n = loadI18n();
  const code = [
    sourceBetween(app, "function el(", "// Inside the ClaudeRipple app"),
    sourceBetween(app, "function purposeTag(", "function modelCostCell("),
    sourceBetween(app, "function totalInputOf", "async function refreshRequests"),
  ].join("\n");
  class Node_ {
    tag: string; className = ""; textContent = ""; attrs: Record<string, string> = {}; children: Node_[] = []; style: Record<string, string> = {};
    constructor(tag: string) { this.tag = tag; }
    setAttribute(key: string, value: string): void { this.attrs[key] = String(value); }
    addEventListener(): void {}
    append(...nodes: Node_[]): void { this.children.push(...nodes); }
    appendChild(node: Node_): Node_ { this.children.push(node); return node; }
  }
  const document = { createElement: (tag: string) => new Node_(tag), createTextNode: (text: string) => Object.assign(new Node_("#text"), { textContent: text }) };
  const dict = i18n[lang] ?? i18n.en!;
  const t = (key: string, vars?: Record<string, string | number>) => (dict[key] ?? i18n.en![key] ?? key).replace(/\{(\w+)\}/g, (_, name: string) => String(vars?.[name]));
  const makeEl = (): FakeElement => ({ hidden: true, textContent: "", attrs: {}, setAttribute(key: string, value: string) { this.attrs[key] = String(value); } });
  const makeListDom = () => {
    const dom: FakeListDom = {
      rows: [],
      scroll: { scrollLeft: 0, hidden: false, classList: { toggle() {} } },
      empty: makeEl(),
      note: makeEl(),
      toggle: makeEl(),
      error: makeEl(),
    };
    const tbody = { children: [] as FakeNode[], replaceChildren(...nodes: FakeNode[]) { dom.rows = nodes; this.children = nodes; } };
    const table = { closest: () => dom.scroll };
    return { dom, tbody, table };
  };
  const lists = { requests: makeListDom(), "failed-requests": makeListDom() };
  const fallback = { ...makeEl(), closest: () => ({ scrollLeft: 0, hidden: false, classList: { toggle() {} } }) };
  const requestLists = [
    { id: "requests", records: [] as Record_[], open: false, expandedId: null as string | null },
    { id: "failed-requests", records: [] as Record_[], open: false, expandedId: null as string | null },
  ];
  const stubs = {
    t, document, Node: Node_, CURRENT_LANG: lang,
    $: (selector: string) => {
      for (const id of ["requests", "failed-requests"] as const) {
        if (selector === `#${id}-table tbody`) return lists[id].tbody;
        if (selector === `#${id}-table`) return lists[id].table;
        if (selector === `#${id}-empty`) return lists[id].dom.empty;
        if (selector === `#${id}-note`) return lists[id].dom.note;
        if (selector === `#${id}-toggle`) return lists[id].dom.toggle;
        if (selector === `#${id}-error`) return lists[id].dom.error;
      }
      return fallback;
    },
    currentConfig: null, configuredProviders,
    timeOf: () => "12:00", formatSeconds: () => "1s", formatNumber: (n: number) => String(n),
    // The row names a provider as Status does, with its vendor's dot.
    providerClass: () => "provider-chatgpt", providerLabel: (name: string) => name, providerTitle: (name: string) => name, providerDisplayName: (name: string) => name, providerEntry: () => undefined, providerHue: () => "#10a37f",
    requestProvider: "", requestsDrawnKey: null as string | null, requestsFailedKey: null as string | null,
    usagePeriod: "hour", usageFrom: "", usageTo: "", usageDrawnKey: null as string | null, usageFailedKey: null as string | null,
    requestLists,
  };
  const body = `${code}
    return {
      requestRow,
      requestDetail,
      render(records, expanded, open = false) {
        renderRequests({ id: "requests", records, expandedId: expanded, open });
        return lists.requests.dom.rows;
      },
      renderList(id, records, opts = {}) {
        renderRequests({ id, records, expandedId: opts.expanded ?? null, open: opts.open ?? false });
        return lists[id].dom;
      },
      paintState(id, drawnKey, failedKey, records = [], open = false) {
        requestsDrawnKey = drawnKey;
        requestsFailedKey = failedKey;
        const target = requestLists.find((entry) => entry.id === id);
        if (target) { target.records = records; target.open = open; }
        paintRequests();
        return lists[id].dom;
      },
    };`;
  return new Function(...Object.keys(stubs), "lists", body)(...Object.values(stubs), lists) as Builders;
}

function walk(node: FakeNode, visit: (n: FakeNode) => void): void {
  visit(node);
  for (const child of node.children) walk(child, visit);
}
function texts(node: FakeNode): string[] {
  const out: string[] = [];
  walk(node, (n) => { if (n.textContent) out.push(n.textContent); });
  return out;
}
function tags(node: FakeNode): FakeNode[] {
  const out: FakeNode[] = [];
  walk(node, (n) => { if (n.className === "fast-tag") out.push(n); });
  return out;
}

const BASE: Record_ = { id: "req-1", at: "2026-10-26T00:00:00Z", ms: 1200, kind: "messages", source: "gpt-6.1-sol", target: "gpt-6.1-sol", provider: "chatgpt", ok: true, status: 200, effort: "high" };

test("a collapsed request list shows five rows, and opening it keeps request details available", () => {
  const { render } = load();
  const records = Array.from({ length: 200 }, (_, i) => ({ ...BASE, id: `req-${i}` }));
  assert.equal(render(records).length, 5);
  // An open detail on a record past the fifth row keeps that record on screen, with its detail.
  const kept = render(records, "req-199");
  assert.equal(kept.length, 7);
  assert.equal(kept.filter((row) => row.className === "request-row").length, 6);
  assert.equal(kept.at(-1)?.className, "request-detail");
  const expanded = render(records, "req-199", true);
  assert.equal(expanded.filter((row) => row.className === "request-row").length, 200);
  assert.equal(expanded.at(-1)?.className, "request-detail");
  assert.equal(render(records, "req-199", true).length, 201);
});

test("an open detail stays visible in a collapsed list when a new request pushes its record past the fifth row", () => {
  const { renderList } = load();
  const makeRecords = (ids: number[]) => ids.map((i) => ({ ...BASE, id: `req-${i}` }));
  for (const id of ["requests", "failed-requests"] as const) {
    // The fifth record (req-4) is open; the next poll brings one newer record in front of it.
    const before = renderList(id, makeRecords([0, 1, 2, 3, 4, 5, 6]), { expanded: "req-4" });
    assert.equal(before.rows.at(-1)?.className, "request-detail");
    const after = renderList(id, makeRecords([-1, 0, 1, 2, 3, 4, 5, 6]), { expanded: "req-4" });
    assert.equal(after.rows.filter((row) => row.className === "request-detail").length, 1, "the open detail is still drawn");
    assert.equal(after.rows.filter((row) => row.className === "request-row").length, 6);
    // Other records past the fifth row stay hidden, and the caption counts what is shown.
    assert.equal(after.note.textContent, "Last 6");
    // Once the record leaves the fetched history, nothing is held open for it.
    const gone = renderList(id, makeRecords([-2, -1, 0, 1, 2, 3, 4 + 100, 5 + 100, 6 + 100]), { expanded: "req-4" });
    assert.equal(gone.rows.length, 5);
  }
});

test("request list captions match what is shown and hide when empty, short, loading, or failed", () => {
  const { renderList, paintState } = load();
  const makeRecords = (n: number, ok = true) => Array.from({ length: n }, (_, i) => ({ ...BASE, id: `req-${i}`, ok, status: ok ? 200 : 500 }));

  for (const id of ["requests", "failed-requests"] as const) {
    const empty = renderList(id, []);
    assert.equal(empty.note.hidden, true);
    assert.equal(empty.note.textContent, "");
    assert.equal(empty.toggle.hidden, true);
    assert.equal(empty.empty.hidden, false);

    // A short list (1..5) is never truncated, even if `open` was left true before filtering.
    for (const count of [1, 5]) {
      const short = renderList(id, makeRecords(count, id === "requests"), { open: true });
      assert.equal(short.rows.length, count);
      assert.equal(short.note.hidden, true);
      assert.equal(short.note.textContent, "");
      assert.equal(short.toggle.hidden, true);
      assert.equal(short.empty.hidden, true);
    }

    const collapsed = renderList(id, makeRecords(12, id === "requests"), { open: false });
    assert.equal(collapsed.rows.length, 5);
    assert.equal(collapsed.note.hidden, false);
    assert.equal(collapsed.note.textContent, "Last 5");
    assert.equal(collapsed.toggle.hidden, false);
    assert.equal(collapsed.toggle.textContent, "Expand");
    assert.equal(collapsed.toggle.attrs["aria-expanded"], "false");

    const opened12 = renderList(id, makeRecords(12, id === "requests"), { open: true });
    assert.equal(opened12.rows.length, 12);
    assert.equal(opened12.note.hidden, false);
    assert.equal(opened12.note.textContent, "Last 12");
    assert.equal(opened12.toggle.hidden, false);
    assert.equal(opened12.toggle.textContent, "Collapse");
    assert.equal(opened12.toggle.attrs["aria-expanded"], "true");

    const opened200 = renderList(id, makeRecords(200, id === "requests"), { open: true });
    assert.equal(opened200.rows.length, 200);
    assert.equal(opened200.note.textContent, "Last 200");

    // Loading (skeleton) and failed states hide the note and toggle.
    assert.equal(renderList(id, makeRecords(10, id === "requests")).note.hidden, false);
    const loading = paintState(id, null, null, makeRecords(10, id === "requests"), true);
    assert.equal(loading.note.hidden, true);
    assert.equal(loading.toggle.hidden, true);
    assert.equal(renderList(id, makeRecords(10, id === "requests")).note.hidden, false);
    const failed = paintState(id, null, "", makeRecords(10, id === "requests"), true);
    assert.equal(failed.note.hidden, true);
    assert.equal(failed.toggle.hidden, true);
    assert.equal(failed.error.hidden, false);
  }
});

test("recent and failed request lists keep independent row caches and captions", () => {
  const { renderList } = load();
  const shared = Array.from({ length: 6 }, (_, i) => ({ ...BASE, id: `fail-${i}`, ok: false, status: 502 }));
  const recent = renderList("requests", shared, { open: false });
  const recentFirstRow = recent.rows[0];
  const failed = renderList("failed-requests", shared, { open: true });
  assert.equal(recent.rows.length, 5);
  assert.equal(recent.note.textContent, "Last 5");
  assert.equal(failed.rows.length, 6);
  assert.equal(failed.note.textContent, "Last 6");
  assert.notEqual(recentFirstRow, failed.rows[0], "shared failed records do not share DOM nodes across tables");
  assert.equal(renderList("requests", shared, { open: false }).rows[0], recentFirstRow, "rendering failed-requests does not evict recent-requests row cache");
});

test("request list captions and controls format cleanly across all six locales", () => {
  const i18n = loadI18n();
  const expected: Record<string, { five: string; twoHundred: string }> = {
    ko: { five: "최근 5건", twoHundred: "최근 200건" },
    en: { five: "Last 5", twoHundred: "Last 200" },
    zh: { five: "最近 5 条", twoHundred: "最近 200 条" },
    ja: { five: "直近5件", twoHundred: "直近200件" },
    es: { five: "Últimas 5", twoHundred: "Últimas 200" },
    pt: { five: "Últimas 5", twoHundred: "Últimas 200" },
  };
  const records = Array.from({ length: 200 }, (_, i) => ({ ...BASE, id: `req-${i}` }));
  for (const [lang, exp] of Object.entries(expected)) {
    const dict = i18n[lang]!;
    for (const key of ["logs.recentNote", "logs.recentFailed", "logs.failedEmpty", "logs.expandRequests", "logs.collapseRequests"]) {
      assert.ok(dict[key], `${lang}: missing ${key}`);
    }
    const { renderList } = load({}, lang);
    const collapsed = renderList("requests", records, { open: false });
    assert.equal(collapsed.note.textContent, exp.five);
    assert.equal(collapsed.toggle.textContent, dict["logs.expandRequests"]);
    const opened = renderList("failed-requests", records, { open: true });
    assert.equal(opened.note.textContent, exp.twoHundred);
    assert.equal(opened.toggle.textContent, dict["logs.collapseRequests"]);
  }
});

test("a request made on the priority tier carries a FAST badge beside its provider", () => {
  const { requestRow } = load();
  const row = requestRow({ ...BASE, requestedTier: "priority" });
  const found = tags(row);
  assert.equal(found.length, 1);
  assert.equal(found[0]!.textContent, "FAST");
  assert.ok(found[0]!.attrs.title, "the badge explains itself in a tooltip");
  const models = row.children.find((cell) => cell.className === "c-model")!.children[0]!;
  assert.deepEqual(models.children.map((n) => n.className).slice(-2), ["provider-badge provider-chatgpt", "fast-tag"]);
});

test("the badge follows the requested tier, not the served one", () => {
  const { requestRow } = load();
  assert.equal(tags(requestRow({ ...BASE, requestedTier: "priority", servedTier: "default" })).length, 1);
  assert.equal(tags(requestRow({ ...BASE, servedTier: "priority" })).length, 0);
});

test("a request without the priority tier has no FAST badge", () => {
  const { requestRow } = load();
  assert.equal(tags(requestRow(BASE)).length, 0);
  assert.equal(tags(requestRow({ ...BASE, requestedTier: "flex", servedTier: "default" })).length, 0);
});

test("the expanded detail shows the requested and the served tier together", () => {
  const { requestDetail } = load();
  const shown = texts(requestDetail({ ...BASE, requestedTier: "priority", servedTier: "default" }));
  assert.ok(shown.includes("Requested tier / Served tier"));
  assert.ok(shown.includes("priority / default"));
  // Only one of the two known: the other reads as none, not as a blank or `undefined`.
  assert.ok(texts(requestDetail({ ...BASE, requestedTier: "priority" })).includes("priority / None"));
});

test("a request that reports no tier has no tier line in its detail", () => {
  const { requestDetail } = load();
  assert.ok(!texts(requestDetail(BASE)).includes("Requested tier / Served tier"));
});

test("each request row names the account that answered in the provider badge", () => {
  const { render } = load();
  const first = { ...BASE, account: "first-account", accountLabel: "first@example.test" };
  const second = { ...BASE, id: "req-2", account: "second-account", accountLabel: "second@example.test" };
  const rows = render([first, second], first.id);
  const models = rows[0]!.children.find((cell) => cell.className === "c-model")!.children[0]!;
  // The badge is the vendor's dot, then the name.
  assert.deepEqual(models.children.at(-1)!.children.map((n) => n.className), ["vendor-dot", "provider-badge-name"]);
  assert.equal(models.children.at(-1)!.children[1]!.textContent, "first@example.test");
  assert.equal(models.children.at(-1)!.attrs.title, "chatgpt", "the provider is named on hover");
  assert.ok(texts(rows[1]!).includes("Account"));
  assert.ok(texts(rows[1]!).includes("first@example.test"));
  assert.ok(texts(rows[1]!).includes("Provider"), "the detail names the provider the badge no longer shows");
  assert.ok(texts(rows[2]!).includes("second@example.test"));
  assert.equal(rows[0]!.children.length, 7, "the narrow-width column layout is unchanged");
  assert.equal(rows[1]!.children[0]!.attrs.colspan, "7");
});

test("a lone account is still named on its row and in its detail; old OAuth records stay unchanged", () => {
  const { render, requestDetail } = load();
  const known = { ...BASE, account: "current", accountLabel: "current@example.test" };
  assert.ok(texts(render([known])[0]!).includes("current@example.test"), "one account in the log is still named, so it is never mistaken for the provider's name");
  assert.ok(texts(requestDetail(known)).includes("current@example.test"));
  // A row keeps the credential label it was written with (the router writes one only for a provider that names its keys).
  assert.ok(texts(requestDetail({ ...BASE, credential: "#2" })).includes("#2"));
  assert.ok(!texts(requestDetail(BASE)).includes("Account"));
  assert.ok(texts(requestDetail({ ...BASE, account: "removed-account" })).includes("removed-"));
});

test("current and stored Claude accounts, even with the same label, are distinct owners", () => {
  const { render } = load();
  const first = { ...BASE, provider: "claude", account: "current", accountLabel: "same@example.test" };
  const second = { ...first, id: "req-2", account: "stored-account" };
  assert.ok(texts(render([first, second])[0]!).includes("same@example.test"));
});

test("a current-login row names the login only by the email it snapshotted", () => {
  const { render, requestDetail } = load();
  const old = { ...BASE, provider: "claude", account: "current" };
  const badge = render([old])[0]!;
  assert.ok(texts(badge).includes("Current login"), "a row with no snapshot says only that it was the login");
  assert.ok(!texts(badge).some((text) => text.includes("@")), "today's login is not named on an old row");
  assert.ok(texts(requestDetail(old)).includes("Current login"));
  const snapped = { ...old, id: "req-2", accountLabel: "was@example.test" };
  assert.ok(texts(render([snapped])[0]!).includes("was@example.test"));
});

test("API-key pools show their existing credential labels without adding an account id", () => {
  const { render, requestDetail } = load({ api: { credentials: [{ id: "a" }, { id: "b" }] } });
  const first = { ...BASE, provider: "api", credential: "Work key" };
  const second = { ...first, id: "req-2", credential: "Other key" };
  assert.ok(texts(render([first, second])[0]!).includes("Work key"));
  assert.ok(texts(requestDetail(first)).includes("Work key"));
  assert.ok(texts(render([first])[0]!).includes("Work key"));
});

test("an API key's label stays on its row after the provider's keys change in the config", () => {
  // The provider no longer lists any keys, so the label can only come from the row itself.
  const { render, requestDetail } = load({ api: { type: "anthropic", auth: "api-key" } });
  const row = { ...BASE, provider: "api", credential: "Work key" };
  assert.ok(texts(render([row])[0]!).includes("Work key"));
  assert.ok(texts(requestDetail(row)).includes("Work key"));
});

test("every dashboard language words the badge's tooltip and the tier line", () => {
  const i18n = loadI18n();
  for (const [lang, dict] of Object.entries(i18n)) {
    assert.ok(dict["logs.fastHelp"], `${lang}: logs.fastHelp`);
    assert.ok(dict["logs.detail.tier"], `${lang}: logs.detail.tier`);
    assert.ok(dict["logs.detail.account"], `${lang}: logs.detail.account`);
  }
  assert.equal(i18n.ko!["logs.detail.tier"], "요청 등급 / 실제 등급");
});

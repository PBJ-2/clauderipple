// Two dashboard behaviours that are plain functions in the classic script, evaluated straight from the
// source text as the other UI tests do (there is no browser test harness in the repo, so the polling
// gates themselves, which need a live page, are not covered here):
//  - the Usage tables are redrawn from rows kept between polls: an answer that changed nothing touches
//    nothing, and only a changed row is built again;
//  - an inline account edit that was saved stays open when text was typed while the save was in flight.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const app = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "../../ui/app.js"), "utf8").replaceAll("\r\n", "\n"); // a Windows checkout has CRLF line ends

function between(from: string, to: string): string {
  const start = app.indexOf(from);
  const end = app.indexOf(to, start + from.length);
  assert.ok(start >= 0 && end > start, `app.js no longer contains ${from} through ${to}`);
  return app.slice(start, end);
}

type Row = { id: string; v: number };
type Table = { children: object[]; replaceChildren: (...nodes: object[]) => void; writes: number };

function loadRows() {
  const code = between("function setChildrenIfChanged(", "const requestRowsFor");
  return new Function("CURRENT_LANG", `${code}; return { setChildrenIfChanged, reusingRows };`)("en") as {
    setChildrenIfChanged: (parent: Table, nodes: object[]) => void;
    reusingRows: () => (items: Row[], keyOf: (r: Row) => string, sourceOf: (r: Row) => string, build: (r: Row) => object[]) => object[];
  };
}

function table(): Table {
  const t: Table = { children: [], writes: 0, replaceChildren(...nodes) { this.children = nodes; this.writes++; } };
  return t;
}

test("a poll that changed nothing touches neither the rows nor the table", () => {
  const { setChildrenIfChanged, reusingRows } = loadRows();
  const rowsFor = reusingRows();
  const body = table();
  let built = 0;
  const draw = (items: Row[]) => setChildrenIfChanged(body, rowsFor(items, (r) => r.id, (r) => String(r.v), (r) => { built++; return [{ id: r.id }]; }));
  draw([{ id: "a", v: 1 }, { id: "b", v: 1 }]);
  assert.equal(built, 2);
  assert.equal(body.writes, 1);
  const first = [...body.children];
  draw([{ id: "a", v: 1 }, { id: "b", v: 1 }]);
  assert.equal(built, 2, "unchanged rows are reused");
  assert.equal(body.writes, 1, "and the table is not written again");
  // One row changes, one arrives: only those are built, the unchanged row keeps its element.
  draw([{ id: "c", v: 1 }, { id: "a", v: 1 }, { id: "b", v: 2 }]);
  assert.equal(built, 4);
  assert.equal(body.writes, 2);
  assert.equal(body.children[1], first[0]);
  assert.notEqual(body.children[2], first[1]);
});

function loadEdits() {
  const code = between("const accountEdits = new Map();", "/**\n * A row's rename box while it is open");
  return new Function("redrawAccountRows", `${code}; return { accountEdits, openAccountEdit, endAccountEdit, closeAccountEdit };`)(() => {}) as {
    accountEdits: Map<string, { text: string; saved?: string }>;
    openAccountEdit: (target: object, provider: string, kind: string, id: string, text: string) => void;
    endAccountEdit: (edit: object, force?: boolean) => void;
    closeAccountEdit: (target: object, edit: object) => void;
  };
}

test("text typed while a save is in flight keeps the edit open; otherwise a saved edit closes", () => {
  const { accountEdits, openAccountEdit, endAccountEdit, closeAccountEdit } = loadEdits();
  openAccountEdit({}, "chatgpt", "label", "id1", "Work");
  const edit = [...accountEdits.values()][0]!;
  edit.text = "Work PC";
  edit.saved = "Work PC";
  endAccountEdit(edit);
  assert.equal(accountEdits.size, 0, "what was saved is what is typed: the edit ends");
  openAccountEdit({}, "chatgpt", "label", "id1", "Work");
  const again = [...accountEdits.values()][0]!;
  again.text = "Work PC";
  again.saved = "Work PC";
  again.text = "Work PC 2"; // typed after Save was pressed
  endAccountEdit(again);
  assert.equal(accountEdits.size, 1, "the later text is not discarded");
  assert.equal([...accountEdits.values()][0]!.text, "Work PC 2");
  closeAccountEdit({}, again);
  assert.equal(accountEdits.size, 0, "Cancel always ends it");
});

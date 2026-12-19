import { test } from "node:test";
import assert from "node:assert/strict";
import { refusedForModel } from "../src/admin.ts";

test("refusedForModel treats magpie's knows-no-model answer as model refusal", () => {
  assert.equal(refusedForModel(404, 'magpie knows no model "test"'), true);
  assert.equal(refusedForModel(404, "Requested model was not found."), true);
  assert.equal(refusedForModel(404, "Not Found"), false);
});
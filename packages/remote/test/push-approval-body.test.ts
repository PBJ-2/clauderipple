import test from "node:test";
import assert from "node:assert/strict";
import { pushContent } from "../src/push-content.ts";

const body = (lang: "ko" | "en", tool: string, summary: string) => pushContent({ kind: "permission" }, lang, { tool, summary }, "fallback").body;

test("an approval push names the tool in words, never its id, and keeps underscores", () => {
  const prompt = "데이리플 한국 매출 점검: App Store Connect 의 인앱 상품 dayripplephoto 를 확인하고 결과를 정리해 주세요";
  const ko = body("ko", "mcp__ccd_session__start_session", prompt);
  assert.match(ko, /^승인 요청 · 새 세션 시작: 데이리플 한국 매출 점검: /);
  assert.ok(!ko.includes("mcpccd") && !ko.includes("mcp__") && !ko.includes("start_session"));
  assert.ok(Array.from(ko).length <= 180);
  assert.equal(body("en", "mcp__ccd_session__start_session", "Check sales"), "Approval needed · Start new session: Check sales");
});

test("a long prompt is cut near 60 characters at a word boundary with an ellipsis", () => {
  const long = "Review the Korean revenue report for November and list every in-app product that sold nothing this month";
  const out = body("en", "mcp__ccd_session__start_session", long);
  const object = out.slice("Approval needed · Start new session: ".length);
  assert.ok(Array.from(object).length <= 60, object);
  assert.ok(object.endsWith("…"));
  assert.ok(long.startsWith(object.slice(0, -1)));
  assert.equal(long[object.length - 1], " ");
});

test("a command, a file, a URL and an mcp tool read as a verb and a short object", () => {
  assert.equal(body("ko", "Bash", "npm test -- --grep push"), "승인 요청 · 명령 실행: npm test -- --grep push");
  assert.equal(body("ko", "Edit", "packages/remote/src/my_file.ts"), "승인 요청 · 파일 편집: my_file.ts");
  assert.equal(body("en", "WebFetch", "https://example.com/a/b?q=1"), "Approval needed · Read web page: example.com");
  assert.equal(body("ko", "mcp__github__create_issue", "Fix the crash"), "승인 요청 · GitHub · Create issue: Fix the crash");
  assert.equal(body("en", "Write", "src/a.ts"), "Approval needed · Write file: a.ts");
});

test("an approval with no summary still says what it is", () => {
  assert.equal(body("ko", "Bash", ""), "승인 요청 · 명령 실행");
});

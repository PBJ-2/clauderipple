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
  assert.equal(body("ko", "Edit", "packages/remote/src/my_file.ts"), "승인 요청 · 파일 편집: packages/remote/src/my_file.ts");
  assert.equal(body("en", "WebFetch", "https://example.com/a/b?q=1"), "Approval needed · Read web page: example.com");
  assert.equal(body("ko", "mcp__github__create_issue", "Fix the crash"), "승인 요청 · GitHub · Create issue: Fix the crash");
  // A capital inside a product's name is no seam between two words, and a connector named by an id alone is left out.
  assert.equal(body("ko", "mcp__Claude_Code_iOS_Simulator__control", "Tap"), "승인 요청 · Claude code iOS simulator · Control: Tap");
  assert.equal(body("en", "mcp__cab5c277-e28d-4acc-8ab9-0de5c61c6113__send_mail", "Weekly report"), "Approval needed · Send mail: Weekly report");
  assert.equal(body("en", "Write", "src/a.ts"), "Approval needed · Write file: src/a.ts");
});

test("two files with the same name in different folders read differently, and no home folder is shown", () => {
  assert.equal(body("en", "Edit", "auth/config.ts"), "Approval needed · Edit file: auth/config.ts");
  assert.equal(body("en", "Edit", "billing/config.ts"), "Approval needed · Edit file: billing/config.ts");
  const deep = body("en", "Edit", "packages/remote/src/very/long/folder/names/that/never/end/in/sight/config.ts");
  assert.equal(deep, "Approval needed · Edit file: …/in/sight/config.ts", "a long relative path keeps its last three segments");
  // Outside the session folder the host leaves the path absolute: its home folder and the folders above are not sent.
  const outside = body("en", "Read", "/Users/someone/Documents/notes/config.ts");
  assert.equal(outside, "Approval needed · Read file: …/notes/config.ts");
  assert.ok(!outside.includes("someone") && !outside.includes("/Users"));
  assert.equal(body("en", "Read", "C:\\Users\\someone\\proj\\a.ts"), "Approval needed · Read file: …/proj/a.ts");
});

test("a command's credentials never reach the notification body", () => {
  const cases: [string, string[]][] = [
    ['curl -H "Authorization: Bearer abc123SYNTHETICtoken" https://api.example.com/v1', ["abc123SYNTHETICtoken"]],
    ["curl -H 'Authorization: token ghp_syntheticSyntheticSynthetic1234' https://x.example", ["ghp_syntheticSyntheticSynthetic1234"]],
    ["API_KEY=synthetic-key-value-1 npm run deploy", ["synthetic-key-value-1"]],
    ['export GITHUB_TOKEN="synthetic token with spaces" && gh pr list', ["synthetic token", "with spaces"]],
    ["mysql --password hunter2synthetic -e 'select 1'", ["hunter2synthetic"]],
    ["deploy --token=synthetic-deploy-token --env prod", ["synthetic-deploy-token"]],
    ["curl -u admin:syntheticPass123 https://x.example", ["syntheticPass123"]],
    ["git clone https://user:synthPass@github.com/a/b.git", ["synthPass"]],
    ["aws s3 ls --profile x AKIAABCDEFGHIJKLMNOP", ["AKIAABCDEFGHIJKLMNOP"]],
    ["echo 0123456789abcdef0123456789abcdef0123 | sha256sum", ["0123456789abcdef0123456789abcdef"]],
    ["echo aB3dE6gH9jK2mN5pQ8sT1vW4yZ7bC0eF3hJ6 | base64 -d", ["aB3dE6gH9jK2mN5pQ8sT1vW4yZ7bC0eF3hJ6"]],
    ['curl -H "X-Api-Key: synthetic12345" "https://x.example', ["synthetic12345"]],
    ['TOKEN="cut inside the quote', ["cut inside"]],
    ["curl --user alice:synthPass9 https://x.example", ["synthPass9"]],
    ["curl --user=alice:synthPass9 https://x.example", ["synthPass9"]],
    ['curl --user "alice:synth pass9" https://x.example', ["synthPass9", "synth pass9"]],
    ['curl -u "alice":synthPass9 https://x.example', ["synthPass9"]],
    ["curl -u 'alice':'synthPass9' https://x.example", ["synthPass9"]],
    ['curl -u "alice":"synthPass9" https://x.example', ["synthPass9"]],
    ["curl -u 'alice:synthPass9' https://x.example", ["synthPass9"]],
    ['curl --user "alice:synthPass9" https://x.example', ["synthPass9"]],
    ['curl --proxy-user="alice":synthPass9 https://x.example', ["synthPass9"]],
    ["docker login -p synthPw1 registry.example", ["synthPw1"]],
    ["docker login -u bob -p synthPw1 registry.example", ["synthPw1"]],
    ["docker login --password synthPw1 registry.example", ["synthPw1"]],
    ["docker login -p=synthPw1 registry.example", ["synthPw1"]],
    ["mysql -u root -psynthPw1 shop", ["synthPw1"]],
    ["mysqldump -psynthPw1 shop > dump.sql", ["synthPw1"]],
    ["PGPASSWORD=synthPw1 psql -h db.example shop", ["synthPw1"]],
    ["sshpass -p synthPw1 ssh deploy@host.example", ["synthPw1"]],
    ["sshpass -p 'synth pw 1' ssh deploy@host.example", ["synth pw", "pw 1"]],
    ["deploy --token=synthTok1 --env prod", ["synthTok1"]],
    ["deploy --api-key synthKey1 --env prod", ["synthKey1"]],
    ["deploy --api-key=synthKey1 --env prod", ["synthKey1"]],
  ];
  for (const [command, secrets] of cases) {
    for (const lang of ["ko", "en"] as const) {
      const out = body(lang, "Bash", command);
      for (const secret of secrets) assert.ok(!out.includes(secret), `${command} -> ${out}`);
      assert.ok(out.includes("***"), `${command} -> ${out}`);
    }
  }
  // What is not a secret stays readable.
  assert.equal(body("en", "Bash", "git commit --author 'Ann' -m fix"), "Approval needed · Run command: git commit --author 'Ann' -m fix");
  assert.equal(body("en", "Bash", "npm run build-everything-for-the-production-site"), "Approval needed · Run command: npm run build-everything-for-the-production-site");
});

test("a port, a database name and a user name are not hidden after the flags that name a password", () => {
  for (const command of ['curl -u "alice" https://x.example', "curl -u 'alice' https://x.example", "ssh -p 2222 deploy@host.example","docker run -p 8080:80 nginx", "mysql -u root -p shop", "docker login -u bob registry.example", "curl --user alice https://x.example"]) {
    assert.equal(body("en", "Bash", command), `Approval needed · Run command: ${command}`);
  }
});

test("a git commit id is not a secret: it shows as its first 7 characters, and a long hex string elsewhere is still hidden", () => {
  const full = "1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b";
  assert.equal(body("en", "Bash", `git cherry-pick ${full}`), "Approval needed · Run command: git cherry-pick 1a2b3c4");
  assert.equal(body("en", "Bash", `git revert ${full}`), "Approval needed · Run command: git revert 1a2b3c4");
  assert.equal(body("en", "Bash", `git reset --hard ${full}`), "Approval needed · Run command: git reset --hard 1a2b3c4");
  assert.equal(body("en", "Bash", `git -C repo show ${full}`), "Approval needed · Run command: git -C repo show 1a2b3c4");
  assert.equal(body("en", "Bash", `git checkout abcdef1234 && git rebase -i ${full}~3`), "Approval needed · Run command: git checkout abcdef1 && git rebase -i 1a2b3c4~3");
  assert.equal(body("en", "Bash", `git log --oneline ${full}..HEAD`), "Approval needed · Run command: git log --oneline 1a2b3c4..HEAD");
  assert.equal(body("en", "Bash", "git show abcdef1"), "Approval needed · Run command: git show abcdef1");
  // Not after a git command that takes no commit id, and not for another command.
  assert.ok(!body("en", "Bash", `git config user.token ${full}`).includes("1a2b3c4"));
  assert.ok(body("en", "Bash", `git config user.token ${full}`).includes("***"));
  assert.ok(!body("en", "Bash", `echo ${full} | sha256sum`).includes("1a2b3c4"));
  assert.ok(!body("en", "Bash", `git show ${full} && curl --token=synthTok1 x`).includes("synthTok1"));
});

test("a hex string that is not a bare revision argument is masked, never shortened", () => {
  const full = "1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b";
  const shown = (command: string) => body("en", "Bash", command);
  // A secret written into a search term or a message: nothing of it shows, not even its first 7 characters.
  for (const command of [
    `git log --grep "token ${full}"`, `git log --grep ${full}`, `git log --grep=${full}`, `git log --author ${full}`, `git commit -m ${full}`, `git cherry-pick -m ${full}`,
    `git show "${full}"`, `git show '${full}'`, `git diff -- ${full}`, `git show src/${full}.ts`, `git show HEAD:${full}`,
  ]) {
    const out = shown(command);
    assert.ok(out.includes("***"), `${command} -> ${out}`);
    assert.ok(!out.includes("1a2b3c4"), `${command} -> ${out}`);
  }
  assert.equal(shown(`git log --grep "token ${full}"`), 'Approval needed · Run command: git log --grep "token ***"');
  // A file named like a commit id, after `--` or in a path, is left as it is.
  assert.equal(shown("git diff -- deadbeef1234"), "Approval needed · Run command: git diff -- deadbeef1234");
  assert.equal(shown("git log -- abcdef12345678 notes.md"), "Approval needed · Run command: git log -- abcdef12345678 notes.md");
  assert.equal(shown("git show src/deadbeef1234.ts"), "Approval needed · Run command: git show src/deadbeef1234.ts");
  assert.equal(shown("git log --grep deadbeef1234"), "Approval needed · Run command: git log --grep deadbeef1234");
  // A bare revision still shortens, also after options and with a suffix or a range, and a secret next to it is masked.
  assert.equal(shown(`git log --oneline -n 5 ${full}~2..HEAD`), "Approval needed · Run command: git log --oneline -n 5 1a2b3c4~2..HEAD");
  assert.equal(shown(`git cherry-pick -m 1 ${full}`), "Approval needed · Run command: git cherry-pick -m 1 1a2b3c4");
  const mixed = shown(`git show ${full} --grep "token ${full}"`);
  assert.equal(mixed, 'Approval needed · Run command: git show 1a2b3c4 --grep "token ***"');
});

test("a file in the home folder shows as ~ and never carries the account name", () => {
  assert.equal(body("en", "Read", "/Users/someone/.zshrc"), "Approval needed · Read file: ~/.zshrc");
  assert.equal(body("en", "Edit", "/home/someone/.bashrc"), "Approval needed · Edit file: ~/.bashrc");
  assert.equal(body("en", "Read", "C:\\Users\\someone\\notes.txt"), "Approval needed · Read file: ~/notes.txt");
  assert.equal(body("en", "Read", "~/.zshrc"), "Approval needed · Read file: ~/.zshrc");
  for (const path of ["/Users/someone/Documents/notes/config.ts", "/home/someone/work/app/src/main.ts", "/Users/someone/proj/a.ts", "C:\\Users\\someone\\proj\\a.ts"]) {
    const out = body("en", "Read", path);
    assert.ok(!out.includes("someone") && !out.includes("/Users") && !out.includes("/home"), out);
  }
  assert.equal(body("en", "Read", "/Users/someone/Documents/notes/config.ts"), "Approval needed · Read file: …/notes/config.ts");
  assert.equal(body("en", "Read", "/var/log/app/server/out.log"), "Approval needed · Read file: …/server/out.log");
});

test("an approval with no summary still says what it is", () => {
  assert.equal(body("ko", "Bash", ""), "승인 요청 · 명령 실행");
});

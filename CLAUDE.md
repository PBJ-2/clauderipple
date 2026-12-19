# ClaudeRipple — project rules

- Read `docs/ARCHITECTURE.md` before touching routing, TLS, or provider code.
  Every fact there has a source; do not re-derive or contradict it without new
  evidence. Section 5 lists failure modes that must not be reintroduced.
- Reference implementations (proxenos, chatgpt-codex-proxy) are behavioral
  specs only. **Never copy code from them.** Own implementation in TypeScript.
- The live router runs from this checkout (`install.kind: "checkout"` in
  `~/.clauderipple/paths.json`), registered with launchd
  (`com.clauderipple.router`; proxy 127.0.0.1:8790, dashboard 8791, OpenAI
  ingress 8792) by `npm run cli -- install`. Repo changes are picked up by a
  restart: `npm restart` (drains; see ARCHITECTURE §5). Other commands:
  `npm start`, `npm stop`, `npm run cli -- status` (more in the `//cli` hint
  of `package.json`). It is the user's daily driver: never kill or restart it
  casually. The Python prototype (`~/.local/share/claude-router/`) and proxenos
  (8787) were retired 2026-09-20 — do not consult or start them.
- Product boundary: Code tab + subagents. Do not spend effort on general chat.
- Acceptance metrics are non-negotiable: zero vanished requests, ≥90% cache
  hit on translated providers, remote-control workers survive upstream failure.
- Language: TypeScript. Node 24.5 or newer (`engines`; the router's outbound
  proxy needs it). No Python in the product.
- Trademarks: keep the "not affiliated" notice in README and app About screen.

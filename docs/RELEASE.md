# ClaudeRipple 릴리스

배포 경로는 **npm** 하나입니다. 플랫폼별 빌드도, 코드 서명도, 공증도, Windows VM도 필요 없습니다.
게시는 어느 컴퓨터에서든 `npm publish` 한 번입니다.

## 왜 npm인가

- 플랫폼별 산출물이 없습니다. 게시하는 것은 JavaScript 한 벌이고, macOS와 Windows가 같은 파일을 받습니다.
- 서명·공증이 사라집니다. Apple Developer 인증서도, Windows 코드 서명 인증서(연 219~685달러, 하드웨어 토큰)도
  필요 없습니다. SmartScreen 경고도 없습니다.
- 트레이에 필요한 Electron은 npm이 플랫폼에 맞는 바이너리를 받아 옵니다. 우리가 굽지 않습니다. 다만 270MB라
  의존성에 넣지 않았습니다. npm 패키지는 828KB이고(실측), Electron은 `clauderipple tray --install`이 따로 받습니다.
  macOS·Windows 설치 스크립트는 이 단계를 기본으로 돌리고, `CLAUDERIPPLE_NO_TRAY=1`이면 건너뜁니다.

사용자에게 Node 24가 필요하지만, 설치 스크립트가 없으면 대신 깔아 줍니다.

```sh
curl -fsSL https://raw.githubusercontent.com/PBJ-2/clauderipple/v0.12.92/scripts/install.sh | sh   # macOS
irm https://raw.githubusercontent.com/PBJ-2/clauderipple/v0.12.92/scripts/install.ps1 | iex        # Windows
```

`scripts/install.sh`와 `scripts/install.ps1`은 GitHub raw로 그대로 제공되므로 별도 호스팅이 없습니다.
두 스크립트 모두 PATH의 Node 24 이상을 먼저 찾고, 없을 때만 nodejs.org의 공식 빌드를
`~/.clauderipple/runtime`에 내려받아 **SHASUMS256.txt와 대조한 뒤** 풉니다. 패키지는 시스템 Node 설치본이
아니라 `~/.clauderipple` 아래에 넣기 때문에 권한 문제(EACCES)가 없고, 제거는 디렉터리 하나를 지우는 일입니다.
Node를 우리가 내려받은 경우에는 npm이 만든 `env node` 셔뱅 링크 대신 그 Node를 직접 가리키는 래퍼를
써 넣습니다. 그러지 않으면 설치는 되는데 명령이 시작되지 않습니다(실측).

**Node 버전은 스크립트에 박지 않습니다.** 설치 시점에 `https://nodejs.org/dist/index.json`에서 최신 24.x를
읽고, 그 조회가 실패할 때만 스크립트의 핀 값을 씁니다. 핀 값은 가끔 올려 두면 됩니다.

## 게시 절차

1. 버전을 올립니다. 네 곳이 같아야 하고, `packages/router/test/version.test.ts`가 그것을 검사합니다.

   ```sh
   npm version <major|minor|patch> --no-git-tag-version
   npm --workspace @clauderipple/router version <같은 버전> --no-git-tag-version
   npm --workspace @clauderipple/cli version <같은 버전> --no-git-tag-version
   npm --workspace @clauderipple/app version <같은 버전> --no-git-tag-version
   ```

   `packages/router/src/version.ts`의 `VERSION` 상수도 같이 고칩니다.

   README 6개 언어판의 설치 명령도 새 버전의 태그를 가리키게 합니다. 설치 명령은 내려받은 스크립트를 바로
   실행하므로 `main`이 아니라 태그를 적습니다. 그래야 읽는 사람이 실행될 스크립트를 그대로 볼 수 있습니다.
   `main`을 적었다가 목록 저장소에서 PR이 닫혔습니다(2026-12-20).

   ```sh
   node scripts/pin-install-links.mjs <같은 버전>
   ```

   이 커밋에 태그를 붙여 push해야 링크가 열립니다. 태그 없이 main만 push할 때는 이전 태그를 그대로 둡니다.

2. 검사를 돌립니다.

   ```sh
   npm run typecheck && npm test
   ```

3. 꾸러미를 만들어 안을 확인합니다. `prepack`이 `npm run build`를 돌려 `dist/`를 새로 만듭니다.

   ```sh
   npm pack
   tar tzf clauderipple-<버전>.tgz | head -20
   ```

4. 아무 폴더에나 설치해 실제로 도는지 봅니다. **주 설치본과 겹치지 않도록 홈과 포트를 따로 줍니다.**
   메뉴 막대 앱 실행기(`~/Applications/ClaudeRipple.app`)도 `CLAUDERIPPLE_LAUNCHER_DIR`로 따로 둡니다.
   빠뜨리면 확인용 설치가 실제 실행기를 덮어쓰고, `uninstall --purge`가 그것을 지웁니다(2026-10-21).
   그랬다면 `clauderipple app --install`로 되살립니다.
   Claude Desktop 프록시, Codex 설정, 키체인 CA, `~/.claude/agents`는 홈과 상관없이 계정에 하나뿐입니다.
   0.12.14까지는 확인용 설치의 `uninstall`이 실제 설치의 이것들까지 지웠습니다(2026-10-24, 그때는 실제 설치가
   쓰지 않아 피해가 없었음). 0.12.15부터는 기본 홈(`~/.clauderipple`)이 아닌 홈의 제거는 자기 포트를 가리키는
   프록시와 Codex 설정, 지문이 같은 CA, 기본 홈이 기록하지 않은 워커 파일만 지웁니다. 그 이전 판을 확인할 때는
   `HOME`도 임시 폴더로 둡니다.

   ```sh
   npm install --prefix /tmp/cr-check ./clauderipple-<버전>.tgz
   CLAUDERIPPLE_HOME=/tmp/cr-check/home \
   CLAUDE_SETTINGS_PATH=/tmp/cr-check/settings.json \
   CLAUDERIPPLE_LAUNCHD_LABEL=com.clauderipple.check \
   CLAUDERIPPLE_LAUNCHER_DIR=/tmp/cr-check/apps \
     /tmp/cr-check/node_modules/.bin/clauderipple install --port 8890
   curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8891/
   # 확인이 끝나면
   CLAUDERIPPLE_HOME=/tmp/cr-check/home \
   CLAUDE_SETTINGS_PATH=/tmp/cr-check/settings.json \
   CLAUDERIPPLE_LAUNCHD_LABEL=com.clauderipple.check \
   CLAUDERIPPLE_LAUNCHER_DIR=/tmp/cr-check/apps \
     /tmp/cr-check/node_modules/.bin/clauderipple uninstall --purge
   ```

5. 버전 올린 커밋을 main에 push하고 태그를 push합니다. **게시는 GitHub Actions가 합니다**
   (`.github/workflows/publish.yml`). 태그와 네 곳의 버전이 같은지 확인하고, 타입체크·테스트를 돌린 뒤
   npm trusted publishing(OIDC)으로 게시합니다. npm 토큰도, 브라우저 2단계 인증도 필요 없습니다.

   ```sh
   git push origin main
   git tag v<버전> && git push origin v<버전>
   ```

   npmjs.com의 clauderipple → Settings → Trusted Publisher에 `PBJ-2` / `clauderipple` / `publish.yml`이
   등록돼 있어야 합니다. npm은 저장할 때 검사하지 않고 게시할 때 거절하므로, 틀리면 Actions 로그에
   `ENEEDAUTH`가 뜹니다. 게시 없이 검사만 하려면 Actions → Publish → Run workflow(`--dry-run`)를 씁니다.
   급할 때는 예전처럼 로컬에서 `npm publish`도 됩니다(브라우저 인증 필요).

6. GitHub 릴리스를 만듭니다. 태그만으로는 저장소 첫 화면의 "Latest"가 바뀌지 않습니다. 0.10~0.12.5에서
   이 단계를 빠뜨려 첫 화면에 열흘 넘게 0.9.0이 걸려 있었습니다(2026-10-22). 본문은 CHANGELOG의 그 버전 절과
   설치 명령, Anthropic과 무관하다는 한 줄입니다.

   ```sh
   gh release create v<버전> --title "ClaudeRipple <버전> — <한 줄 요약>" --notes-file <본문> --latest
   ```

## 빌드가 하는 일

`npm run build`(= `scripts/build-npm.mjs`)가 만드는 것은 이것뿐입니다.

```text
dist/cli/src/index.js       CLI, 설치 관리자, 슈퍼바이저
dist/router/src/index.js    라우터
dist/ui/                    대시보드 (라우터가 서빙)
dist/app/dist/main.js       트레이 (옆에 dist/app/assets)
```

소스는 TypeScript이고 개발 중에는 Node가 직접 실행하지만, **`node_modules` 아래의 TypeScript는 Node가
실행하지 않습니다**(`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`). 그래서 게시본만 JavaScript입니다.
경로 해석은 두 배치를 모두 다룹니다. `packages/cli/src` ↔ `dist/cli/src`처럼 한 단계만 다르고 상대 위치가
같아서, `runtime.ts`가 자기 파일의 확장자로 어느 쪽인지 판별합니다.

## 독립 실행 앱 (선택)

Node를 깔 수 없는 사람을 위해 electron-builder 경로를 남겨 두었습니다. 릴리스마다 요구되지는 않습니다.

```sh
npm run dist      # 서명 없는 .app 디렉터리 (로컬 확인용)
npm run release   # 서명·공증된 macOS DMG/ZIP — Apple Developer 계정 필요
```

Windows 쪽에는 알려진 문제가 있습니다. **arm64 NSIS 설치 관리자가 실행 파일만 빼고 설치하면서 성공했다고
보고합니다.** 2026-09-14 Windows 11 arm64 VM에서 macOS 크로스 빌드와 Windows 네이티브 빌드 양쪽 모두 재현했고,
서명을 꺼도, Defender 예외를 줘도 같았으며, 같은 `win-arm64-unpacked`를 폴더째 복사하면 정상 동작했습니다.
범인은 NSIS 패키징 단계이고 원인은 아직 특정하지 못했습니다. 그래서 그 경로를 쓸 때는 x64는 설치 관리자,
arm64는 zip입니다.

이 문제가 npm 배포에는 해당하지 않습니다.

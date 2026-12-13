<h1 align="center">ClaudeRipple</h1>

<p align="center"><a href="README.md">English</a> · <a href="README.ko.md">한국어</a> · <a href="README.zh-CN.md">简体中文</a> · <b>日本語</b> · <a href="README.es.md">Español</a> · <a href="README.pt-BR.md">Português (BR)</a></p>

<p align="center">
  <b>チャットはClaudeのまま。CodeだけをGPTに。</b><br>
  Claude Desktop標準の他モデル設定は<b>アプリ全体</b>を切り替えるため、チャットも、スマホからのRemote Controlも、コネクタも使えなくなります。<br>
  ClaudeRippleは何もオフにしません。Claudeのサブスクリプションにログインしたまま、<b>Codeタブ</b>ではGPT、DeepSeek、Kimi、Grok<br>
  のほか、400以上のモデルが応答します。<b>Codexアプリ</b>と<b>Codex CLI</b>でClaudeを使うこともできます。
</p>

<p align="center">
  <a href="https://apps.apple.com/jp/app/id6823063731"><img height="40" alt="App Store" src="https://img.shields.io/badge/App%20Store-%E3%83%80%E3%82%A6%E3%83%B3%E3%83%AD%E3%83%BC%E3%83%89-0D96F6?style=for-the-badge&logo=apple&logoColor=white"></a>
  <a href="https://play.google.com/store/apps/details?id=com.clauderipple.remote&hl=ja"><img height="40" alt="Google Play" src="https://img.shields.io/badge/Google%20Play-%E3%83%80%E3%82%A6%E3%83%B3%E3%83%AD%E3%83%BC%E3%83%89-01875F?style=for-the-badge&logo=googleplay&logoColor=white"></a>
  <a href="https://discord.gg/R8ZgGSNHjw"><img height="40" alt="Discord" src="https://img.shields.io/badge/Discord-%E5%8F%82%E5%8A%A0%E3%81%99%E3%82%8B-5865F2?style=for-the-badge&logo=discord&logoColor=white"></a>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/clauderipple"><img alt="npm" src="https://img.shields.io/npm/v/clauderipple?label=npm"></a>
  <img alt="Alpha" src="https://img.shields.io/badge/status-alpha-orange">
  <a href="LICENSE"><img alt="GPL-3.0" src="https://img.shields.io/badge/license-GPL--3.0-blue"></a>
  <img alt="macOS" src="https://img.shields.io/badge/macOS-arm64%20%7C%20x64-black">
  <img alt="Windows" src="https://img.shields.io/badge/Windows-arm64%20%7C%20x64-0078D4">
  <img alt="Linux" src="https://img.shields.io/badge/Linux-x64%20(systemd)-FCC624">
  <img alt="Node" src="https://img.shields.io/badge/node-24%2B-success">
  <a href="README.md"><img alt="English" src="https://img.shields.io/badge/docs-English-blue"></a>
</p>

<p align="center">
  <a href="https://github.com/PBJ-2/clauderipple/releases/download/v0.9.0/clauderipple-demo.mp4"><img src="docs/media/demo.webp" width="880" alt="1分ツアー：Claude Desktop自身のモデルメニューに他のモデルが並び、プロンプトごとに推論強度を決め、サブエージェントは合うモデルに振り分けます。クリックで全編を再生。"></a><br>
  <sub>1分ツアー：Claude Desktop自身のモデルメニューに他のモデルが並び、プロンプトごとに推論強度を決め、サブエージェントは合うモデルに振り分けます。クリックで全編を再生。</sub>
</p>

<table align="center">
  <tr>
    <td align="center" width="34%"><img src="docs/media/picker.png" width="300" alt="Claude Desktop本来のモデルメニューにGPT・DeepSeek・GLM・Gemini"><br><sub>Claude Desktop本来のモデルメニューにGPT・DeepSeek・GLM・Gemini</sub></td>
    <td align="center" width="66%"><img src="docs/media/answer.png" alt="Codeタブで作業するGPT-6 Astra、右側にすべてのリクエストログ"><br><sub>Codeタブで作業するGPT-6 Astra、右側にすべてのリクエストログ</sub></td>
  </tr>
  <tr>
    <td colspan="2" align="center"><img src="docs/media/subagents.png" alt="DeepSeekとGLMで動くサブエージェント。タスクパネルに実際の名前で表示"><br><sub>DeepSeekとGLMで動くサブエージェント。タスクパネルに実際の名前で表示</sub></td>
  </tr>
  <tr>
    <td colspan="2" align="center"><img src="docs/media/mod-band.png" alt="rippleモッド：推論強度、コンテキスト、キャッシュタイマー、実際に応答したモデルとキャッシュヒット率"><br><sub>rippleモッド：推論強度、コンテキスト、キャッシュタイマー、実際に応答したモデルとキャッシュヒット率</sub></td>
  </tr>
  <tr>
    <td align="center" width="50%"><img src="docs/media/mod-alerts.png" alt="キャッシュが冷えたり上限が近づくと警告し、圧縮を提案"><br><sub>キャッシュが冷えたり上限が近づくと警告し、圧縮を提案</sub></td>
    <td align="center" width="50%"><img src="docs/media/mod-settings.png" alt="クイック設定：自動推論強度、判定モデル、ワーカーモード"><br><sub>クイック設定：自動推論強度、判定モデル、ワーカーモード</sub></td>
  </tr>
</table>

---

## 3Pではなく1P — このプロジェクトが存在する理由

Claude Desktopには、他のモデルを使うための公式の方法がすでに用意されています。**推論ゲートウェイ**（inference gateway）設定、つまりアプリ内でサードパーティ（**3P**）モードと呼ばれているものです。これをオンにするのは、セッション単位の選択ではありません。起動時に**アプリ全体**が別のデプロイメントモードに切り替わり、そのモードは別の製品です。

- ウィンドウは`claude.ai`を読み込まなくなり、代わりにローカルのバンドルを読み込みます。claude.aiの`/api/`と`/v1/`への呼び出しは`custom_3p_not_available`の503を返します。
- 「チャット」はもうclaude.aiのチャットではありません。Claude Codeのローカルエージェントセッションです。
- Remote Controlとサイドセッションは完全に無効化されます（`shouldEnableSessionsBridge()`がfalseを返します）。
- Anthropic自身のclaude.aiコネクタ、Claude Design、モバイルとの連携、チャット検索も一緒に失われます。

中間の設定はありません。「チャットはClaude、Codeはゲートウェイ」は誰にもできません。1Pモードでは何ひとつゲートウェイを経由しないからです。（以上はすべて、アプリ自身のバンドルを読んで確認したものです。[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) §2を参照してください。）

**ClaudeRippleはこの設定に一切触れません**。アプリは1PモードのままClaudeのサブスクリプションにログインし続け、Codeタブとそのサブエージェントでは別のモデルが応答します。モデルピッカーには実際の名前で表示され、選んだ推論強度がそのまま使われます。ClaudeアカウントをGPTアカウントと引き換えにするのではありません。1つのアプリで、両方を使い続けられます。

1Pにとどまることで、次の3つが可能になります。ゲートウェイ方式のツールでは、どれも実現できません。

- **スマホからGPTでコーディング**。3PではRemote Controlがオフになります。ここではオンのままなので、スマホからモデルを選んでタスクを送り、コミットが積み上がっていくのを見届けられます。
- **別のモデルが動いている間もコネクタが使える**。3Pはclaude.aiへの呼び出しをスタブに置き換えるため、Anthropic自身のコネクタも使えなくなります。Google Driveのドキュメントを読みつつ、GPTにコードを書かせられます。
- **クラウドセッションとサイドセッション**。3Pでは消えます。ここではそのままです。

Claudeに料金を払っているなら、3Pは選択肢になりません。料金を払っているサブスクリプションの半分を捨てることになるからです。サブスクリプションを維持しながらモデルを選べるのは、この方法だけです。

## よくある質問

### Claude DesktopアプリでGPTを使えますか？

はい。**Codeタブ**とそのサブエージェントで使えます。ClaudeRippleをインストールし、ChatGPT PlusまたはProのサブスクリプションでログインすると、GPT（GPT-6 Sol、Luna、Astra、GPT-5.6 Terraなど）がモデルピッカーに実際の名前で表示され、選んだ推論強度で応答します。アプリ自体は改変せず、別のモードにも切り替えません。通常の**チャット**タブはClaudeのままです。アプリ全体をゲートウェイモードにしない限り、どのツールでもチャットをルーティングすることはできません（[3Pではなく1P](#3pではなく1p--このプロジェクトが存在する理由)を参照）。

### Claude CodeでGPTを使うには？

同じインストールで、ターミナルの`claude` CLIにも対応します。ClaudeRippleはローカルプロキシで、`~/.claude/settings.json`に2行を追加してClaude Codeの接続先にします。そのため、別のモデルが応答している間も、スキル、フック、MCPサーバー、`CLAUDE.md`、サブエージェントはそのまま動きます。

### Claude Desktopの「サードパーティ推論」（ゲートウェイ）設定をオンにする必要はありますか？

いいえ。オンにすべきではありません。この設定はアプリ全体を3Pモードに切り替え、claude.aiの読み込みを止め、チャットをローカルエージェントセッションに置き換え、Remote Controlをオフにします。ClaudeRippleはこの設定に一切触れません。

### claude.aiのチャット、Remote Control、コネクタは使えなくなりますか？

いいえ。アプリはClaudeのサブスクリプションにログインしたままなので、チャット、スマホからのRemote Control、クラウドセッション、Anthropic自身のコネクタはそのまま使えます。それこそが1Pにとどまる意味です。

### Claude自体も引き続き使えますか？

はい。モデルマッピングはモデル名単位です。ある名前をClaudeのままにしておけば、その名前にはClaudeが応答します。ほとんどの人は1〜2個の名前をGPTにマッピングし、残りはそのままにしています。

### OpenAIのAPIキーは必要ですか？

いいえ。Codexを含むChatGPTプランならどれでも使えます。Plus、Pro、Businessのほか、ワークスペース管理者がCodexを有効にしているEnterpriseとEduも対象です。ログインはアプリから行い、APIキーは一切関係しません。プランの使用量上限が適用され、上限に達した後は購入済みのCodexクレジットで引き続き使えます。APIキーが必要なのは、ほかのプロバイダー（DeepSeek、Kimi、GLM、OpenRouter、そのほかAnthropic互換またはOpenAI互換のエンドポイントを持つもの）だけです。

### どのモデルが使えますか？

ChatGPTのサブスクリプション経由でGPTを、OpenRouterまたはプロバイダーのAPIキーを直接使ってDeepSeek、Kimi、GLM、Grok、Qwenのほか400以上のモデルを使えます。Claudeのモデルはこれまでどおり使えます。

### Windowsでも動きますか？

はい。WindowsとmacOSの、arm64とx64で動きます。インストール、ダッシュボード、再起動、アンインストールはWindows 11 arm64で実測しており、x64ランタイムはエミュレーション環境で実測しています。systemdのユーザーセッションがあればLinuxでも動きます。インストール、ルーターを経由したCodeタブのリクエスト、ストリーミング応答中の再起動、アンインストールをUbuntu 24.04 x64とClaude Desktop 2.2553.13で実測済みで、ピッカーモードも同様です。`cli.extraModels`のモデルが、CodeタブのピッカーにClaude自身のモデルと並んで表示されます。

### コードがほかの場所に送られることはありますか？

いいえ。プロキシは自分のマシン上で動きます。リクエストは設定したプロバイダーにだけ送られ、それ以外には送られません。認証情報はホームディレクトリに保存されます。[プライバシー](#プライバシー)を参照してください。

### アンインストールせずに Claude 自身の接続へ戻すには？

`clauderipple direct on`（ソースのチェックアウトでは `npm run cli -- direct on`）を実行するか、ダッシュボードの**クライアント**ページ上部の **Claude の標準接続に切り替え** を押します。すると Claude Desktop と Claude Code は ClaudeRipple を通らなくなり、ルーター・証明書・設定はそのまま残ります。Claude Desktop は完全に終了して開き直し、Claude Code は新しいセッションを始めてください。どちらも起動時にしか接続設定を読みません。ClaudeRipple が代わりに閉じたり開いたり再起動したりすることはなく、いつ行うかはご自身で決めます。`clauderipple direct off` か同じボタンで戻せます。オンの間はほかのモデルを使えません。ダッシュボードでは、設定の内容と実際の状態（ClaudeRipple 経由の経路をその場で確認した結果と、最後のリクエストが通った時刻）を分けて表示します。

### ClaudeRipple が動いておらず Claude Code が使えません。どう戻しますか？

`settings.json` が ClaudeRipple を指している間は、公式モデルも含めて Claude Code はルーターが動いていることが前提です。通常のターミナル（Claude Code の中ではなく）で、ルーターを起動し直す（`npm start`）か、`npm run cli -- direct on` で Claude 自身の接続に戻してください。このコマンドはローカルのファイルを書き換えるだけなので、ルーターが止まっていても動きます。そのあと Claude はご自身で開き直してください。

それも実行できない場合（ソースのフォルダーがないなど）は、`~/.claude/settings.json` の `env` から `HTTPS_PROXY` と `NODE_EXTRA_CA_CERTS` を削除します。同じ場所の `settings.json.bak-clauderipple-*` は以前のバックアップで、見比べに使えます。編集後は Claude を開き直してください。

### api.anthropic.com にプロキシ（Clash、社内ゲートウェイ）経由でしか届かない場合は？

`config.json` に書いて（`clauderipple config` がパスを表示します）、再起動します。

```json
{ "upstreamProxy": "http://127.0.0.1:7890" }
```

すると、ルーターは `api.anthropic.com` と、ルーターが自分で接続するプロバイダーに、この `http://` または `https://` のプロキシ経由で接続します。ループバックと `NO_PROXY` の項目はプロキシを通りません。設定がなければ、ルーター自身のプロセスの `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY` を使います。launchd や systemd が起動したルーターはシェルの値を引き継がないので、ファイルに書いてください。ルーター自身を指すプロキシは無視され、`socks5://` には対応していません。`fetch` を直接呼ぶプロバイダー（たとえば ChatGPT）と OpenAI イングレスはこの設定を使いません。直接接続に `403 Request not allowed` と返すネットワークが、よくある理由です。

### Claudeアカウントが利用停止になることはありますか？Anthropicの規約に違反しませんか？

ClaudeRippleがClaudeに対して行うことは限定的で、検証も可能です。Claudeに送られるリクエストは、Claude Codeが送ったとおりバイト単位でそのままマシンから出ていき、GPTなどほかのプロバイダーにルーティングされたリクエストはAnthropicには一切届きません。アプリにパッチを当てるのではなく、Claude Codeが企業ネットワーク向けにドキュメント化しているプロキシと証明書の設定（`HTTPS_PROXY`、`NODE_EXTRA_CA_CERTS` — [Enterprise network configuration](https://code.claude.com/docs/en/corporate-proxy)）を使って動作します。アカウントが停止されたという報告は、逆方向のケース、つまりClaudeのサブスクリプションのログインを**別のプログラム**から使った場合のものです。ClaudeRippleにも、その種の機能がオプションで1つあります。Codexの中で、サブスクリプションのログインを使ってClaudeを使う機能です。この使い方にはAnthropicの規約が適用されます。AnthropicのAPIキーを使えば、この規約上の懸念を避けられます。複数のClaudeサブスクリプションをローテーションして使うことも、同様にその規約のもとで、ご自身で判断していただくことになります。アカウントがどう扱われるかを決められるのはAnthropicだけなので、ここに書いたことは何かを保証するものではありません。

### Googleアカウント経由のGeminiはどうですか？

**Antigravityエージェント**を使ってください。Googleの公式Antigravity CLIを改変せずにそのまま使い、CodeタブのセッションやワーカーのエージェントとしてGemini（およびAntigravityの利用枠で使えるClaudeモデル）を動かします。ルーターを実行するコンピュータにAntigravity CLIをインストールし、そこで`agy`を一度実行してログインしてから、ダッシュボードの**プロバイダー**で**Antigravityエージェント**を追加します。モデルはピッカーに`agy-<model>`として表示されます。ログイン情報は`agy`の中にとどまり、ClaudeRippleはそのためのGoogleの認証情報を一切保持しません。

これは[Antigravityの利用規約](https://antigravity.google/terms)（第6条）が認める範囲内です。規約は、改変していないエージェントをAgent Client Protocol経由で別のインターフェースに組み込むことと、別のハーネスからツールやサブエージェントとして呼び出すことを認めています。各ターンはAntigravity自身のエージェントへの1通のメッセージで、そのエージェントがセッションのフォルダで、自身のシステムプロンプト、ツール、エージェントループを使って作業します。Claude Codeのシステムプロンプトとツール定義は渡されず、Claude CodeがAntigravityを素のモデルとして動かすこともありません。

Geminiセッションでできること：

- **最初から最後まで1つの会話**。Codeタブのセッションは、コンパクション、ルーターの再起動、Esc、モデルの切り替えを経ても、同じAntigravityの会話を続けます。
- **Claudeのカード**。Antigravityの質問、権限のリクエスト、プラン、タスクリストが、Claudeアプリ自身のカードとして表示されます。ターンの途中で送ったメッセージは、実行中のターンに届きます。
- **バックグラウンドのワーカー**。セッションはClaudeと同じルールでClaudeRippleのワーカーに作業を任せ、ターンを終えます。各報告は、Claudeのバックグラウンドエージェントと同じように、あとから新しいターンとして届きます。
- **Claudeアプリのツールの一部**。ほかのセッションの一覧表示とメッセージの送信、セッションの開始、アーティファクトページの公開と更新、ペインを開くこと、アプリのブラウザでページを開いたり読んだりすることができます。作成した画像やファイルは、アプリとスマートフォンで開けます。
- **あなたの指示**。`CLAUDE.md`とメモリファイルが渡されます。

制限：iOS Simulatorパネル、アプリのブラウザでのクリックや入力、アプリの設定とセッション管理は、Geminiセッションでは使えません。これらはClaudeのワーカーに任せてください。Antigravity自身のサブエージェントは、プロバイダーの設定で許可しない限りオフです。

Gemini APIプロバイダーにある別の選択肢、**Antigravityログイン**は、ルーターからOAuth認証情報を直接送ります。Googleの[Antigravity利用規約](https://antigravity.google/terms)（第6条）と[Gemini CLIのFAQ](https://geminicli.com/docs/resources/faq/)は、これらの認証情報を別のプログラムから使うことを違反と明記しています。2026年2月、Googleはこの方法で使われていたアカウントを停止し（停止によってGemini CLIとCode Assistも使えなくなりました）、2度目の違反は永久停止になると[表明しています](https://github.com/google-gemini/gemini-cli/discussions/20632)。ClaudeRippleは、ほかのツールも提供していて要望もあったためこのログインを用意していますが、開始前にこの警告を表示し、通信を隠すようなことは一切しません。使う場合は、サブアカウントを使ってください。安全な方法は、上のAntigravityエージェントです。

### ChatGPTアカウントを複数使えますか？

はい。`clauderipple login`を実行する（またはダッシュボードで **+ ChatGPTアカウントを追加** を押す）たびに、アカウントが1つ追加されます。アカウントが使用量の上限に達すると、同じリクエストが次のアカウントに移り、上限に達したアカウントは制限期間がリセットされるまで休止します。会話はプロンプトキャッシュを保つため、応答したアカウントで続きます。これはClaude DesktopのCodeタブ、Claude Code、そしてCodexアプリとCLIのGPTに適用されます。

### Codexの中でClaudeを使えますか？

はい。`clauderipple codex on`でClaudeRippleがプロバイダーとして追加され、CodexアプリとCLIのモデル一覧にClaudeのモデルがそれぞれの名前で表示されます。応答には、Claude CodeのログインかAnthropicのAPIキーが使われます。[CodexアプリとCodex CLI](#codexアプリとcodex-cli)を参照してください。

### 画像を生成できますか？

はい。ChatGPTのサブスクリプションがあれば、APIキーなしで生成できます。`clauderipple image "a red paper boat" -o boat.png --aspect square`のように実行します。`--ref FILE`で参照画像を、`--transparent`で透明な背景を指定できます。1枚あたり約30秒かかり、解像度と画質はサブスクリプション側が決めます。ClaudeRippleが生成するサブエージェントにも同じ呼び出し方が伝えられているので、サブエージェントも画像を作れます。[Claude Code](#claude-codeターミナルremote-controlサブエージェント)を参照してください。

### Claude Codeの中だとGPTの性能は落ちますか？

Claude Codeのシステムプロンプトとツールの説明はClaude向けに書かれているため、ほかのモデルは別のモデル向けに調整された指示を読むことになり、そのモデル自身のクライアントとは少し違う振る舞いをすることがあります。ClaudeRippleは各モデルに自身の名前と推論強度を伝え、ベンダーが拒否するようなツールスキーマを作り直し、プロバイダーごとに指示を追記できるようにしています。よくある構成は、Claudeをメインモデルにして、GPTやDeepSeekをサブエージェントにするものです。

### CC Switch、opencodex、claude-code-routerとは何が違いますか？

[比較表](#4つのツールを1つに)を参照してください。要するに、ClaudeRippleはアプリがClaudeにログインしたままの状態でClaude **Desktop**のCodeタブに届き、ほかのモデルをピッカーに実際の名前で表示します。CC Switchもデスクトップアプリに届きますが、ゲートウェイ（3P）モードをオンにする方法によるものです。

### 無料ですか？

はい。ClaudeRippleはGPL-3.0のオープンソースです。費用は、すでに使っているサブスクリプションやAPIキーの分だけです。

## 4つのツールを1つに

似たツールはClaude Code CLIやCodex CLIでほかのモデルを使えるようにしますが、Claudeの**デスクトップアプリ**には届かないか、ゲートウェイ（3P）モード経由でしか届きません。そしてモデルを切り替えた瞬間に、Claudeサブスクリプション側の機能（claude.aiのチャット、Remote Control、クラウドセッション）を失います。ClaudeRippleはデスクトップアプリ、ターミナル、Codexを1つのメニューバーアプリでカバーし、2つのサブスクリプションを並行して使え、Claude Codeのハーネスをそのまま保ちます。別のモデルが思考を担っている間も、スキル、フック、MCPサーバー、`CLAUDE.md`、サブエージェント、claude.aiのコネクタはそのまま動きます。

| | ClaudeRipple | CC Switch（2026-09-24確認） | opencodex / openclaude（2026-09-16確認） | claude-code-router | Claude Desktopのゲートウェイ（3P）モード |
|---|---|---|---|---|---|
| ゲートウェイ（3P）モード**なし**でClaude **Desktop**のCodeタブ | ✅ | ❌ ² | ❌ ¹ | ❌ | ❌ 定義上不可 |
| claude.aiのチャット、Remote Control、クラウドセッション、コネクタを維持 | ✅ | ❌ | ❌ | ❌ | ❌ |
| ClaudeとGPTのサブスクリプションを並行利用 | ✅ | ❌ 一度に1プロバイダー | ❌ 全面的な切り替えのみ | ❌ | ❌ |
| Desktopのピッカーに実際のモデル名 | ✅ | ❌ `claude-*`のロール名 ² | ❌ | ❌ | 一部 |
| 複数のChatGPTアカウント、上限で自動切り替え（DesktopとCodex） | ✅ | ❌ 手動で切り替え ³ | ✅ | ❌ | ❌ |
| ターミナルの`claude` CLI | ✅ | ✅ | ✅ | ✅ | ✅ |
| Codex **アプリ**とCodex CLI → Claude | ✅ | ✅ | ✅ | ❌ | ❌ |
| 変換を挟むプロバイダーでのプロンプトキャッシュ | 実測 **94–99 %** | 未測定 | 未測定 | まちまち | 該当なし |
| タスクパネルでサブエージェントを実際のモデル名で表示 | ✅ | ❌ | ❌ | ❌ | ❌ |
| ターミナル不要の設定GUI | ✅ | ✅ | ❌ | ❌ | ❌ |
| 独自ランタイム同梱のデスクトップアプリ | ✅ | ✅ | ❌ | ❌ | – |

¹ opencodexのREADMEではデモにClaude Desktopが登場していましたが、そのセットアップ手順はリポジトリにもドキュメントサイトにも公開されていませんでした（2026-09-16確認）。当時、デスクトップアプリに入る公開された方法は公式のゲートウェイ設定、つまり表の最後の列だけでした。

² CC Switchは、アプリのサードパーティプロファイル（`Claude-3p/claude_desktop_config.json`、`"inferenceProvider": "gateway"`）を書き込むことでClaude Desktopに届きます。これは表の最後の列と同じ方法です。CC Switchのローカルゲートウェイを通すと、ピッカーには`claude-sonnet-*`、`claude-opus-*`、`claude-haiku-*`のロール名しか表示されません（[CC Switchのマニュアル](https://github.com/farion1231/cc-switch/blob/main/docs/user-manual/en/2-providers/2.6-claude-desktop.md)）。CC Switchはこの表で扱う以上のツール（Gemini CLI、OpenCodeなど）を管理し、それらの間でMCPサーバーとスキルを同期します。

³ ChatGPTアカウントはそれぞれ専用のプロバイダーカードに紐付けられ、公式のChatGPTカードはフェイルオーバーの対象から外されています（v3.20.0のリリースノート）。

デスクトップアプリ自身の「サードパーティ推論」設定は、アプリ全体を別のモードに切り替えます。claude.aiのチャット、Remote Control、クラウドセッションは失われます。`ANTHROPIC_BASE_URL`を置き換えるツールはデスクトップアプリには届かず、届くツールはまさにその設定を書き込みます。ClaudeRippleはそうではなく、Claude Codeのプロセスだけが信頼する小さなHTTPSプロキシです。マッピングしたモデルへのリクエストはプロバイダーへ、それ以外はすべてバイト単位でそのままAnthropicへ送られます。

## できること

- **Claude DesktopとClaude Codeで、あらゆるモデルを**。ChatGPT Plus/Proのサブスクリプションで使えるGPT-6 Sol / Luna / AstraとGPT-5.6 Terra / Sol / Luna（OpenAIが新しいモデルを提供したその日に表示されます）、Google Gemini、あるいはDeepSeek、Kimi、GLM、MiniMax、Qwen、Grok、Mistral、Groq、Together、Fireworks、OpenRouter（400以上のモデル）、ローカルのOllama / LM Studio。ピッカーに実際の名前で表示することも、Claudeの名前にマッピングすることもできます。
- **CodexアプリとCodex CLIでClaudeを**。Codexがプロバイダーとして扱うローカルのOpenAI互換エンドポイントです。ClaudeのモデルがCodex自身のモデル一覧に表示されます。現在のClaude CodeのログインかAnthropicのAPIキーを使います。
- **CodeタブのエージェントとしてGeminiを**。Googleの公式Antigravity CLIを改変せずにそのまま使い、CodeタブのセッションやワーカーをGeminiで動かします。最初から最後まで1つの会話が続き、Claude自身のカードとバックグラウンドのワーカーも使えます。[よくある質問](#googleアカウント経由のgeminiはどうですか)を参照してください。
- **プロンプトキャッシュを壊さずに複数のClaudeアカウントを使う**。ネイティブのClaudeプロバイダーでアカウントローテーションを有効にし、ダッシュボードからサブスクリプションを追加すると、各会話は応答したアカウントで続きます。応答が始まる前にクォータや認証で拒否された場合、そのターンは次のアカウントに移ります。このネイティブなClaude Desktop/Codeの経路は、変換を挟むCodex向けの受信エンドポイントとは別物です。Codex側は利用可能なログインを1つ選んで使い、アカウントのローテーションはしません。
- **複数のChatGPTアカウント**。`clauderipple login`を実行する（またはダッシュボードで **+ ChatGPTアカウントを追加** を押す）たびに1つ追加されます。アカウントが上限に達すると、同じリクエストを次のアカウントが引き継ぎ、上限に達したアカウントは制限期間がリセットされるまで休止します。会話はキャッシュを保つため、応答したアカウントで続きます。対象はClaude DesktopのCodeタブとサブエージェント、**そしてCodexアプリとCLIのGPT**です。Codexは自身のログインを保ったまま、ログアウトせずに次のアカウントへ移ります。
- **Claude Codeのハーネスには手を加えません**。スキル、フック、MCP、`CLAUDE.md`、サブエージェント、プランモード、スマホからのRemote Control。何もオフになりません。
- **設計段階で正しさを確保**。プロンプトキャッシュを保持（Anthropicのキャッシュブレークポイントと、安定したOpenAIのプレフィックス）、Claude Codeのサーバー側スレッドを処理、ツール呼び出しと画像を往復で変換、推論強度を各モデルが受け付ける範囲に調整、互換ベンダー向けにはAnthropic専用のリクエストフィールドを除去。
- **本物のリクエストログ**。誰が依頼し、どのモデルとアカウントが応答したか、入力 / キャッシュ / 出力のトークン数、出力速度、レイテンシ、ステータスをリクエストごとに記録し、すべてのプロバイダーにわたる任意の期間の使用量も表示します。
- **上限の状況がひと目でわかる**。Claude、ChatGPT、Gemini、OpenCode Go、MiniMax、Grokのアカウントごとに、プロバイダーが報告する上限をもとにゲージを表示し、リセット時刻がわかる場合はそれも示します。制限期間の開始から、ペースを判断できるだけの時間が経過すると、リセット前に100%に達しそうなものはその旨を知らせます（まず琥珀色、1時間以内に達しそうなら赤）。価格がわかっているモデルへのリクエストはAPI料金で換算するので（推定値には`≈`が付きます）、サブスクリプションにどれだけの価値があるかがわかります。
- **席を外している間もキャッシュを温かく**。キャッシュ保持は、アイドル状態のチャットにpingを送ってプロンプトキャッシュを保ちます。チャットごとに帯の炎アイコンから使え（デフォルトでは30kトークンを超えるチャットで、最後の返信から最大2時間）、戻ってきたときに何を保持したかをカードで知らせます。
- **アカウントを自分で管理**。あるアカウントを最優先にする、別のアカウントを一時停止する、クールダウンを解除する、1つのプロバイダーに複数のAPIキーを登録する、ワーカーを特定のアカウントに固定する、といったことができます。
- **GPTを高速に**。メインセッション用とサブエージェント用の2つのスイッチで、それぞれのGPTリクエストをCodexの高速ティアで送れます。ログでは各FASTリクエストに印が付きます。
- **自動でアップデート**。スクリプトまたはnpmでインストールした場合、ルーターは12時間ごとに確認し、動きのない状態が10分続いたら新しいバージョンをインストールします。通知を開くと変更点が表示されます。ダッシュボードの「このアプリについて」画面でオフにできます。
- **サブエージェントの名前タグ**。バックグラウンドタスクパネルに、汎用の「Agent」ではなく`Terra·high · Review`のように表示されます。
- **プロンプトの上のrippleモッド**。帯1本に推論強度、コンテキスト、キャッシュタイマー、直前のリクエストに実際に応答したモデルとキャッシュヒット率を表示します。小さな判定モデル（Haiku 5.5またはJev）がプロンプトごとに直近の会話と合わせて読み、lowからmaxまで推論強度を決めます。チャットでレベルを指定すると（「これはxhighで」など）、そのメッセージにはそのレベルが使われます。サブスクリプション節約の上限をオンにしている場合は、その範囲内です。任せた作業は難しさの段階を付けて`ripple:auto`に渡り、ダッシュボードで決めた割り当て順（ラダー）が段階ごとにワーカーを選びます。軽い作業はDeepSeekやGLM、難しい作業はGPTやOpusへ。キャッシュが冷えたとき、コンテキストが重くなったとき、プランの上限が80%を超えたときにカードで知らせます。コンテキストのチップを押すと、何がコンテキストを占めているかがわかります。**圧縮**は先に整理してから、要約を書くモデルを選ばせてくれます。**引き継ぎ**は再開用のメモを付けて新しいセッションを開きます。**エージェント**ペインでは、すべてのワーカー、バックグラウンドコマンド、監視を追えます。`Log`（または`/ripple-log`）でリクエストログをサイドペインに開きます。帯が表示されない場所（SSHリモートセッションなど）では、`/ripple warm`でそのチャットのキャッシュ保持をオン・オフでき、このチャットと新しいチャットでどうなるかを返信で知らせます。「クライアント」画面のスイッチ1つ、または`clauderipple mod on`で有効にできます。
- **ChatGPTのサブスクリプションで画像を生成**。`clauderipple image "<prompt>"`で、参照画像や透明背景にも対応します。サブエージェントにもやり方が伝えられているので、GPTやDeepSeekのワーカーでも、画像ツールなしで画像を作って確認できます。
- **ノートPCのふたを閉じても、Claudeは作業を続けます**。macOSとWindowsでは、Claudeが作業している間（終わってから10分間も）ふたを閉じたままでもノートPCがスリープしないので、スマホから頼んだ作業が最後まで進みます。Wi-Fiがインターネットにつながらなくなると、スマホのインターネット共有（iPhoneまたはAndroid）に切り替え、あとで登録済みのWi-Fiに戻ります。ダッシュボードの「ノートPC の管理」画面でオンにするまでは無効です。[ふたを閉じたときとスマートフォンのインターネット共有](#ふたを閉じたときとスマートフォンのインターネット共有)を参照してください。
- **必要なら軽量なワーカーを**。スイッチ1つで、生成されるサブエージェントに、セッションのすべてのMCPサーバーとプラグインではなく、ワーカーが使うツールだけを渡します。あるワーカーの最初のリクエストは33kトークンから9kトークンに減りました。
- **ターミナルを使いたくない人のために**。ワンクリックの接続テストとモデル検出付きのプロバイダープリセット、ドロップダウンによるモデルマッピング、自動保存、英語・韓国語・中国語・日本語・スペイン語・ポルトガル語のUI。独自のランタイムを同梱し、初回起動時に管理者権限なしで自らセットアップするメニューバーアプリ。問題が起きると「ステータス」画面が原因と対処法を示し、修復画面はルーターが止まっていても使えます。

<p align="center">
  <img src="docs/media/mapping.png" width="880" alt="モデルマッピング：Claudeの名前ごとに応答するモデルと、モデルごとの推論強度">
</p>

## Ripple Remote：どのモデルでも、スマートフォンで、何時間でも

Claudeデスクトップアプリで作業を始めて、ノートPCを閉じ、ソファから続きを指示します。
**Ripple Remote**はClaudeRippleのスマートフォンアプリです。どのモデルが動かすセッションでも
そのままスマートフォンで扱え、30分で接続が切れることもありません。

<p align="center">
  <img src="docs/media/remote/store/en-1.png" width="260" alt="切れないリモート：1時間47分続くGPTセッション">
  <img src="docs/media/remote/store/en-2.png" width="260" alt="スマートフォンの1つのモデルピッカーにGPT・DeepSeek・Gemini">
  <img src="docs/media/remote/store/en-3.png" width="260" alt="DeepSeekセッションのリクエストをスマートフォンで承認">
</p>

- **数分ではなく数時間。** コンピュータの電源が入っている間、接続は保たれます。2時間の
  リファクタリングも最後まで見守り、承認を求められたらその場で答えられます。
- **ルーティングするモデルを問いません。** GPT、DeepSeek、Gemini、Claude——どのセッションも
  同じ見た目で同じように動きます。次のターンのモデルと推論強度もスマートフォンから切り替えられます。
- **Claudeアプリのセッションをそのまま。** MacのCodeタブで始めたセッションがスマートフォンで
  続きます。ライブのタイムライン、ツール呼び出し、diff、サブエージェントとそのモデル、
  プラン承認と質問カード、写真・ファイルの添付まで。
- **Macのステータスバーをポケットに。** 応答したモデル、キャッシュ、使用量の上限を、Macの
  ClaudeRippleバンドと同じように表示します。
- **ノートPCの機能と組み合わせる。** [ふたを閉じたときとスマートフォンのインターネット共有](#ふたを閉じたときとスマートフォンのインターネット共有)
  をオンにしておけば、ノートPCはかばんの中でも作業を続け、Wi-Fiがつながらなくてもオンラインを保ちます。
- **Remote Controlなしでアプリのセッションに応答。** Claudeアプリで開いているセッションに、
  メッセージの送信、承認、クリア、中断ができます。そのターンと、セッションが公開したアーティファクトも
  スマートフォンに表示されます。
- **コンピュータが落ちたら通知。** 作業の途中でスリープしたりオフラインのままになったりすると、
  スマートフォンにプッシュ通知が届き、復帰したときにもう一度届きます。
- **最初からプライベート。** メッセージ、添付ファイル、通知はエンドツーエンドで暗号化され、
  リレーサーバーもプッシュサービスも読めません。アカウント登録・広告・トラッキングなし、無料。

コンピュータにClaudeRippleをインストールし、ダッシュボードの**スマートフォン**画面でQRコードを
一度スキャンするだけです。iPhone：[App Store](https://apps.apple.com/jp/app/id6823063731)。
Android：[Google Play](https://play.google.com/store/apps/details?id=com.clauderipple.remote&hl=ja)。
Claudeアプリのセッション連携はmacOSとWindowsで利用でき、コンピュータなしでも
アプリ内のデモですぐ試せます。

## ロードマップ

これまでの計画のうち、アカウントごとの上限ゲージ、制限期間を使い切る前のペース警告、使用履歴付きのAPI価格換算コスト、アカウントのフェイルオーバー、ふたを閉じてもスリープしない機能はすでに提供しています。
各項目の根拠となったイシューまで含めた全体計画は [docs/ROADMAP.md](docs/ROADMAP.md)（英語）にあります。今後進める順番は次のとおりです。

1. **利用枠の消費状況を見える化。** リクエストごとにキャッシュが効かなかった理由と中身の内訳、上限到達の予測と通知、作業完了の通知、危険なコマンドを止める安全装置、画像を読めないモデル向けの画像説明。
2. **設定を一か所に。** プラグイン・MCPサーバー・スキル・フックを一つの画面で管理し、それぞれが実際に使うトークン数を表示。人気の設定セットをワンクリックで導入し、Claude と Codex で同じルールファイルを使えるように。
3. **記憶。** すべてのセッションを毎日「決定・記録・残りの作業」に整理し、セッション開始時、関連する質問をしたとき、ファイルを編集する直前に、必要なものだけを思い出させます。
4. **アカウント管理を自動化。** 週の上限が最も早くリセットされるアカウントから使い、全アカウントが上限に達したらリクエストを保留してリセット後に送信。他のツールのアカウントも取り込めます。
5. **正直に測りながらトークンを節約。** まず導入前後のコストを比較する測定ツールを作り、その後キャッシュを壊さない節約機能をルーターに入れます。

[Issues](https://github.com/PBJ-2/clauderipple/issues) でのアイデアの提案や投票を歓迎します。

## インストール

**macOS**

```sh
curl -fsSL https://raw.githubusercontent.com/PBJ-2/clauderipple/main/scripts/install.sh | sh
```

**Windows**（PowerShell）

```powershell
irm https://raw.githubusercontent.com/PBJ-2/clauderipple/main/scripts/install.ps1 | iex
```

**Linux**（systemdのあるデスクトップセッション）

```sh
curl -fsSL https://raw.githubusercontent.com/PBJ-2/clauderipple/main/scripts/install.sh | sh
```

ルーターはユーザー単位のsystemdサービスとして動きます。状態は`systemctl --user status clauderipple`で、出力内容は`journalctl --user -u clauderipple`で確認できます。ピッカーモードでは、Chromiumが読むNSSデータベース（`~/.pki/nssdb`。自分のユーザーのみ、sudo不要）でローカルCAを信頼させるため、`certutil`が必要です。`clauderipple picker on`の前に`sudo apt install libnss3-tools`（Fedoraでは`sudo dnf install nss-tools`）を実行してください。

前提条件はこれだけです。スクリプトはインストール済みのNode 24以上があればそれを使い、なければ公式ビルドを`~/.clauderipple/runtime`にダウンロードして、nodejs.orgが公開しているチェックサムで検証します。続いてClaudeRippleをセットアップします。ローカル証明書の作成、`~/.claude/settings.json`への2行の追加、そしてコンピューターの起動時に立ち上がるバックグラウンドのルーターの登録です。管理者権限もパスワードも不要です。

Nodeがすでにインストールされていれば、スクリプトを使わずに済みます。

```sh
npm install -g clauderipple
clauderipple install
```

Windows の PowerShell は既定の実行ポリシーにより、npm が作る `clauderipple.ps1` を実行しません。
PowerShell では `clauderipple.cmd install` と入力してください(コマンドプロンプトならそのまま動きます)。
`install` がこのファイルを削除するので、以後は PowerShell でも `clauderipple` だけで動きます。
インストールスクリプトではこのファイルは残りません。

続いてダッシュボードを開き、プロバイダーを追加します。

```sh
clauderipple ui
```

**プロバイダー** → ChatGPTを追加するかAPIキーを貼り付け → **モデルマッピング**。

**メニューバー / トレイアプリ**はルーターの状態を表示し、ワンクリックでダッシュボードを開き、ルーターが止まっていても開ける修復画面を備えています。

```sh
clauderipple tray
```

macOSとWindowsではインストールスクリプトが標準で追加します。Electronで動作し約270MBで、取得は一度だけです。不要ならインストールコマンドの前に`CLAUDERIPPLE_NO_TRAY=1`を付けてください。Linux、またはnpmだけでインストールした場合は`clauderipple tray --install`で追加します。それ以外の機能はすべてアプリなしで動きます。

**アップデート**。スクリプトまたはnpmでインストールした場合は自動でアップデートします。起動の10分後と、その後12時間ごとに確認し、処理中のものが何もない状態が10分続いたらインストールします（ダッシュボードの「このアプリについて」画面でオフにできます）。今すぐアップデートするには、トレイの**アップデートを確認…**を使うか、次のコマンドを実行します。

```sh
clauderipple update
```

インストールしたときと同じ方法（インストールスクリプトかnpm）でアップデートし、ルーターを新しいバージョンで再起動します。トレイのElectronはアップデート後も保持されます。

任意：Desktopのピッカーに実際の名前を表示するには、**クライアント → Claude Desktop → モデルピッカー → オン**にしてから、Claude Desktopを終了して開き直します。ローカル証明書を自分のユーザーに限って信頼させるため、macOSではログインパスワードを求められ、Windowsではフィンガープリント付きの確認ダイアログが表示されます。Linuxでは確認なしでNSSデータベースに追加されます。ClaudeRippleがパスワードを見ることはなく、どのプラットフォームでも管理者権限は不要です。

> **Claude Desktopのウィンドウを閉じるだけでは不十分です**。アプリは動き続けており、次に起動したときは新しい設定を読まずにそのプロセスを再利用します。きちんと終了してください（macOS：⌘Q、Windows：トレイアイコンまたはタスクマネージャー、Linux：Ctrl+Qまたはトレイアイコン。`pgrep -f claude-desktop`が何も出力しなくなるまで）。そうしないと、ピッカーは何のエラーも出さずに変わらないままです。

<details>
<summary>ソースから（Node 24）</summary>

```bash
git clone https://github.com/PBJ-2/clauderipple && cd clauderipple && npm install
node packages/cli/src/index.ts install   # certs, settings.json env, supervisor (launchd / Task Scheduler), end-to-end probe
node packages/cli/src/index.ts ui        # open the local GUI in your browser
```

`uninstall`はすべてを元に戻し、`~/.claude/settings.json`をバックアップから復元します。そのほかのコマンド：`status`、`start`、`stop`、`restart`、`logs -f`、`login`、`logout`、`claude-login`、`claude-logout`、`picker on|off`、`agent-title on|off`、`mod on|off`、`codex on|off`、`update`、`image "<prompt>"`。
</details>

## クライアント

### Claude Desktop

インストール後すぐに使えます。**モデルマッピング**でモデルをマッピングするか（自動保存）、**ピッカーモード**をオンにして、アプリ自身のピッカーにプロバイダーのモデルを名前で表示します。アプリで選んだ推論強度はそのまま渡され、対応していないレベルは受け付けられる範囲に調整されます。

### Claude Code（ターミナル、Remote Control、サブエージェント）

ルーターもマッピングも同じです。`/model gpt-5.6-terra`で、追加したモデルが一覧に表示されます。サブエージェントもルーティングに従います。サブエージェントのプロンプトに`[[gpt: sol@xhigh]]`マーカーを入れると、その呼び出しだけモデルを上書きでき、タスクパネルには実際のモデル名が表示されます。

**このためにエージェントハーネスを自作する必要はありません**。サブエージェントのスロットをルーティング先のモデルに向けるだけで、すべてのサブエージェントがそのモデルで動きます。エージェントファイルも、ほかの設定も不要です。

```jsonc
// Settings → CLI models, or "cli": { "models": { … } } in the config
{ "subagent": "gpt-5.6-terra" }   // → CLAUDE_CODE_SUBAGENT_MODEL
```

**チェックしたモデルは、そのまま名前付きのサブエージェントにもなります**。ルーターは、1つのプロバイダーだけが提供しているモデルごとに`~/.claude/agents/<name>.md`を書き出します（`gpt-5.6-terra` → `gpt-5-6-terra`、`deepseek-v4.1-flash` → `deepseek-v4-1-flash`）。そのため「DeepSeekにやらせて」に必要なのは、モデルにチェックを入れることだけです。Agentツールの一覧に表示され、`subagent_type: "deepseek-v4-1-flash"`で実行でき、タスクパネルにその名前が表示されます。チェックを外すと、そのファイルは消えます。ルーターが触れるのは自分で書き出したファイル（`generated-agents.json`に記録）だけです。同じ名前で自分で書いたエージェントファイルがあればそちらが優先され、手を加えられることはありません。つまりカスタムの指示を与えたい場合も、ルーターが認識できる`model:`を書いた、Claude Code標準のエージェントファイルを用意するだけです。

```markdown
---
name: reviewer
description: Independent review on GPT-5.6 Sol.
model: gpt-5.6-sol@medium
---
You are the reviewer for this session. Verify the change yourself and report
the conclusion only.
```

呼び出しごとの推論強度は、サブエージェントのプロンプトの**1行目**に書きます。`[[ripple: gpt-5-6-terra@high]]` — エージェント名でもモデルIDでも構いません。それ以外の場所にあるマーカーはただの文章とみなされ、無視されます（マーカーを引用したコンパクションの要約が、セッションのルーティングを変えてしまってはいけないためです）。ルーターが行き先を決められないモデルは、どこか分かりにくい場所で失敗するまで送られるのではなく、名前を挙げて拒否されます（`400 ClaudeRipple: no provider declares "…"`）。ネイティブのClaudeモデルは常にそのまま通過します。生成をオフにするには`"cli": { "agentFiles": false }`を設定します。

デフォルトでは、生成されたワーカーはセッションのすべてのツールを継承するため、MCPサーバーやプラグインがワーカーのリクエストごとに含まれます。`"cli": { "limitWorkerTools": true }`（またはダッシュボードの**ワーカーツール**）を使うと、読み取り・編集・実行・検索・スキルのツールだけが渡され、あるワーカーの最初のリクエストは約33kトークンから9kトークンに減りました。このワーカーはブラウザやシミュレーターのツールを持ちません。それらが必要なワーカーには、自分でエージェントファイルを用意してください。そのファイルには一切手が加えられません。

ChatGPTのプロバイダーを設定していれば、同じサブスクリプションで画像を生成できます。

```bash
clauderipple image "a red paper boat, flat illustration" -o boat.png --aspect square
```

`--transparent`、`--format png|jpeg|webp`、`--ref FILE`（参照画像。複数指定可）は任意です。1枚あたり約30秒かかります。サブスクリプションのバックエンドが解像度と画質を自ら決めるため、画像の形は言葉で指定します（`--aspect`）。このコマンドは管理ポートの`POST /api/image`を呼び出すクライアントで、このエンドポイントは画像のバイト列を返します。生成されたワーカーにはその`curl`での呼び出し方が伝えられているので、Bashしか持たないワーカーでも画像を作り、読み込んで確認できます。

Claude Codeは`WebSearch`を小型モデルへの別のリクエストとして実行します。ChatGPTにルーティングした構成でこのリクエストのためにAnthropicのクォータを消費しないようにするには、`config.json`で同じChatGPTプロバイダーを検索のバックエンドに指定します。

```jsonc
{ "webSearch": { "provider": "chatgpt", "model": "gpt-5.6-terra" } }
```

これはオプトインです。`webSearch`の設定がなければ、Claude Codeの既存の検索経路は変わりません。

サーバーツールを実行できないプロバイダー(たとえば`openai-compatible`)へスロットをルーティングし、検索バックエンドも指定していない場合、そのスロットの検索リクエストは、でっち上げの結果を返さないように拒否されます。同じスロットのほかのリクエストはルーティングしたまま、検索リクエストだけをAnthropicへ送るには、次のように指定します。

```jsonc
{ "webSearch": "native" }
```

検索リクエストは元のClaudeモデルIDのまま、アプリ自身のログインでAnthropicへ渡されます。モデルIDが`claude-`で始まらないリクエストは、従来どおり拒否されます。`webSearch`には、バックエンドのオブジェクトか`"native"`のどちらか一方だけを指定できます。

### CodexアプリとCodex CLI

```bash
clauderipple codex on     # adds a "clauderipple" provider to ~/.codex/config.toml (backup first)
codex --profile clauderipple -m claude-sonnet-5
```

`codex on`は、Codex組み込みのOpenAIプロバイダーの接続先もClaudeRippleに変更します（`openai_base_url`）。CodexはChatGPTのログインを保ち、GPTへのリクエストはそのままChatGPTへ送られます。ただし、使うアカウントはClaudeRippleに追加したものの中から選ばれます。そのため複数追加していれば、Codexも上限に達したアカウントから次のアカウントへ移ります。1つも追加していないか、すべてが上限に達している場合は、Codex自身のログインが使われます。自分で設定した`openai_base_url`には手を加えません。`clauderipple codex off`で元に戻せます。

ClaudeのモデルはCodexのモデル一覧にそれぞれの名前で表示されます（ClaudeRippleがCodex自身のカタログの横にモデルカタログを書き出します）。Claudeへの接続には、Claude Codeのログイン（実行中のDesktopセッションやターミナルでのログインから検出したもの、またはClaudeRipple独自のログイン。後者は**プロバイダー → Claude → + Claudeアカウントを追加** からブラウザで行えるので、ターミナルは不要です。`clauderipple claude-login`と同じです）か、AnthropicのAPIキーを使います。サブスクリプションのログインの再利用には、Anthropicの規約が適用されます。設定済みのAnthropic互換プロバイダーも、同じように使えます。

<p align="center">
  <img src="docs/media/add-provider.png" width="880" alt="プロバイダーの追加：ChatGPTサブスクリプション、プリセット、OpenAI互換プロバイダー">
</p>

## ふたを閉じたときとスマートフォンのインターネット共有

スマホから進めるセッション（Remote Control、Ripple Remote）のための機能です。ノートPCをかばんに入れたままでも作業が続きます。ダッシュボードの**ノートPC の管理**画面でオンにします。

**ふたを閉じてもスリープしない。** モードは3つです。*オフ*、*作業中のみ*（モデルの呼び出しが動いている間と、最後の呼び出しから10分間）、*常にオン*（オフにするか、決めた時刻になるまで）。バッテリーが20%を下回るか、（macOSでは）Macが熱の警告を出すと、自動でスリープ防止をやめ、ふたが閉じていればノートPCをスリープさせます。スリープしない間は、密閉したかばんに長く入れたままにしないでください。

- macOS：**設定する**を一度押します。macOS自身のパスワード画面が、使うコマンド（`pmset disablesleep`、`pmset sleepnow`、指定したインターネット共有への接続）だけを許可するsudoersルールをインストールし、ClaudeRippleがパスワードを見ることはありません。`clauderipple awake setup --remove`で削除できます。Insomniaが入っている場合は同じ役割なので、設定時に片付けます。
- Windows：管理者権限は不要です。ルーターの子プロセスが`SetThreadExecutionState`を保持し、保持している間だけふたの動作を「何もしない」にします。元の電源設定は、ルーターが落ちた場合も含めて後で戻ります。

**インターネットにつながらないWi-Fi → スマホのインターネット共有。** Wi-Fiインターフェース経由で実際にインターネットを確かめ（上流が切れたルーターや、ログインページが出るWi-Fiも、OSには「接続済み」に見えるためです）、5回中3回失敗すると指定したインターネット共有に接続します。共有に接続してから5、10、20、30、40、50、60分後に戻り先を試し、その後は10分ごとに試します。共有からいったん離れてOSに範囲内で一番良い登録済みWi-Fiへ接続させ、そのWi-Fiでインターネットが使えるときだけとどまります。切り替えの瞬間に始まったモデルの呼び出しは、失敗せずに少し待ちます。

- ノートPCから一度、手動でスマホのインターネット共有に接続しておいてください。OSがパスワードを覚えます。
- iPhone：設定 › インターネット共有 ›「ほかの人の接続を許可」をオンにしておいてください。Macの場合は、同じAppleアカウントとBluetoothがオンだと見つけやすくなります。
- Android：誰も接続していないと、共有はしばらくして自動で切れます。見つからないときは、もう一度オンにしてください。
- Linux：まだ対応していません。

## プロバイダー

| プロバイダー | 種類 | 認証 | モデル一覧 | 備考 |
|---|---|---|---|---|
| ChatGPTサブスクリプション | Codexバックエンド | 複数ログイン、上限で自動切り替え（Codexのログインも再利用） | サブスクリプションから取得（GPT-6 Sol、Luna、Astra、GPT-5.6 …） | 推論強度 low…max（Lunaはultra）、プロンプトキャッシュ 94–99 % |
| Google Gemini | Gemini API | AI StudioのAPIキー、またはGoogleアカウントでのログイン（Antigravity、FAQ参照） | 自動検出 | 変換（Messages ⇄ generateContent）、thought signatureをターン間で保持 |
| Antigravityエージェント | 公式のAntigravity CLI（`agy acp`）、改変なし | `agy`自身のログイン | `agy models`：GeminiとAntigravityのClaudeモデル、それぞれ`agy-<id>`として | メインセッションとワーカー、デフォルトはオフ。作業はAntigravity自身のエージェントが行う — FAQと[§4d-iii](docs/ARCHITECTURE.md#4d-iii-the-antigravity-agent-implemented-2026-12-09-the-agy--p-delegate-of-2026-12-07-before-it)を参照 |
| Grokサブスクリプション | Grok CLIのチャットプロキシ | Grok CLIのログイン（`grok login`）、更新はCLIが行う | サブスクリプションから取得（Grok 4.7、4.7 Fast、4.6、4.5） | 変換（Chat Completions）、推論強度 low…xhigh。公開APIではなくCLI専用の経路（[§4e](docs/ARCHITECTURE.md#4e-grok-providers-implemented-2026-10-08)） |
| OpenRouter | Anthropic互換 | APIキー | 400以上、自動検出 | モデルごとの推論強度への対応をAPIから取得 |
| DeepSeek、Kimi、Z.ai GLM、MiniMax、Qwen（国際版 / 中国版） | Anthropic互換 | APIキー | プリセット | ベンダーのドキュメントで確認済み |
| OpenCode Go、OpenCode Zen | OpenAI互換（一部のモデルはAnthropicプロトコル、GoではGoogleプロトコルも） | APIキー | プリセット | Goのサブスクリプション枠とモデルごとの価格を表示 |
| xAI Grok、Mistral、Groq、Together、Fireworks | OpenAI互換 | APIキー | 自動検出 | 変換（Chat Completions / Responses） |
| Ollama、LM Studio | OpenAI互換、ローカル | なし | 自動検出 | |
| Anthropic | ネイティブ | Claudeのログイン（複数可）またはAPIキー | Claudeモデル | Claude Desktop/Code向けに会話ごとにアカウントを固定するローテーション（任意）、Codexはログインを1つ選択 |
| その他 | カスタム | 任意 | 自動検出 | Anthropic互換またはOpenAI互換の任意のエンドポイント |

互換プロバイダーへのリクエストからはAnthropic専用のフィールド（サーバー側スレッド、遅延ロードされるツール、コンテキスト管理、thinkingのバインディング）を取り除き、推論強度をモデルごとに調整するため、Claude Codeのリクエスト形式に対してベンダーが400エラーを返すことはありません。

## 仕組み

```
Claude Desktop / claude CLI ──HTTPS_PROXY──▶ ClaudeRipple ──▶ api.anthropic.com   (unchanged)
                                               │
                        mapped model ──────────┼──▶ chatgpt.com/backend-api (Responses ⇄ Messages)
                                               ├──▶ Anthropic-compatible vendors (+ compat layer)
                                               ├──▶ OpenAI-compatible vendors (Messages ⇄ Chat/Responses)
                                               └──▶ Google Gemini (Messages ⇄ generateContent)
Codex app / CLI ──/v1/responses──▶ ClaudeRipple ingress ──▶ Claude (your login or API key) / vendors
```

- Claude Code CLIは`~/.claude/settings.json`から`HTTPS_PROXY`と`NODE_EXTRA_CA_CERTS`を読み込みます（Anthropicがドキュメント化している企業プロキシ向けの方法）。ClaudeRippleのローカルCAを信頼するのはこのプロセスだけで、ピッカーモードをオンにしない限り、OSのキーチェーンには触れません。
- ピッカーモードは、アプリ自身のclaude.aiへの通信をプロキシ経由にし、アプリが起動時に取得するピッカーの一覧に自分のモデルを追加します。オフに戻すのもワンクリックです。
- ルーターは再起動時に処理中の呼び出しを最後まで処理し、上流での失敗が繰り返されると自ら終了してlaunchdに再起動させ、ログをローテーションし、リクエストを黙って取りこぼすことはありません。

出典付きの詳細：[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)

## プライバシー

すべて127.0.0.1上で動きます。APIキーは`~/.clauderipple/config.json`に、追加したClaudeのOAuthグラントは`~/.clauderipple/claude-accounts.json`に保存されます（どちらもパーミッション0600）。管理APIとログには、トークンも上流のアカウントIDも出力されません。通信先は、自分で設定したプロバイダーだけです。テレメトリーはありません。

## 現状：アルファ版

作者が日常的に使っていますが、まだ開発初期のプロジェクトです。粗削りな部分もあります。

- **Windows対応は新しく追加されたばかりです（2026-09-14）**。インストール、セットアップ、ルーター、ログイン、ピッカー、実際のGPT呼び出しはx64の実機で検証済みで、クラッシュからの復旧はarm64で検証済みです。ウィンドウはまだWindows標準のタイトルバーのままです。
- **Linux対応も新しく追加されたばかりです（2026-09-24）**。Ubuntu 24.04 x64での実測結果（インストール、Codeタブのリクエスト、ストリーミング中の再起動、ピッカーモード、アンインストール）とともにコントリビュートされました。systemdのユーザーセッションが必要です。ほかのディストリビューションとarm64は未検証です。
- ChatGPT、OpenRouter、Codex内のClaudeは実際のアカウントで検証済みです。そのほかのプリセットは各ベンダーの公式ドキュメントに従っています。
- ピッカーに追加したモデルは、次のセッションから使えます。
- Claude CodeとCodexは通信プロトコルを頻繁に変更します。クライアントのアップデートにより、ClaudeRippleが追従するまで変換が動かなくなることがあります。バグ報告やログを歓迎します。

## コミュニティ

質問と不具合の報告は Discord で受け付けています：[https://discord.gg/R8ZgGSNHjw](https://discord.gg/R8ZgGSNHjw)。

## スポンサー

ClaudeRipple は GPL ライセンスの無料ソフトウェアで、有料プランもテレメトリーもありません。新しいモデルや、Claude Code と Codex のアップデートのたびに追従するため、2026年9月から 70 回以上リリースしてきました。また、Ripple Remote のリレーなど有料のインフラの上で動いています。サブスクリプション1つ分やセットアップに費やす一晩を節約できたなら、**[GitHub でスポンサーになってください](https://github.com/sponsors/PBJ-2)**。月額 $3 から、または1回だけの支援もできます。月額 $10 以上のスポンサーの方はここにお名前を掲載します。

<!-- Supporter and Backer tier sponsors: add each name here (Backers with a link). -->
_まだスポンサーはいません。最初の一人になってみませんか。_

## 提携関係について

ClaudeRippleは独立したオープンソースプロジェクトです。AnthropicおよびOpenAIとは提携関係になく、両社による承認や後援も受けていません。ClaudeおよびClaude Codeは、Anthropic, PBCの商標です。ChatGPTおよびCodexは、OpenAIの商標です。

## ライセンス

Copyright (c) 2026 pbj. GPL-3.0 — [LICENSE](LICENSE)を参照してください。自由に使えます。改変したものを配布する場合は、そのソースコードも同じライセンスで公開してください。

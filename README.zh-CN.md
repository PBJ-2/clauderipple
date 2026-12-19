<h1 align="center">ClaudeRipple</h1>

<p align="center"><a href="README.md">English</a> · <a href="README.ko.md">한국어</a> · <b>简体中文</b> · <a href="README.ja.md">日本語</a> · <a href="README.es.md">Español</a> · <a href="README.pt-BR.md">Português (BR)</a></p>

<p align="center">
  <b>聊天仍是 Claude，只有 Code 换成 GPT。</b><br>
  Claude Desktop 自带的“使用其他模型”设置会切换<b>整个应用</b>——聊天、手机端 Remote
  Control 和连接器都会随之不可用。<br>ClaudeRipple 不关闭任何功能：你依然登录着自己的
  Claude 订阅，同时由 GPT、DeepSeek、Kimi、Grok<br>或其他 400 多个模型在
  <b>Code 标签页</b>中作答。在 <b>Codex 应用</b>和 <b>Codex CLI</b> 中也能使用 Claude。
</p>

<p align="center">
  <a href="https://apps.apple.com/us/app/id6823063731"><img height="40" alt="App Store" src="https://img.shields.io/badge/App%20Store-%E4%B8%8B%E8%BD%BD-0D96F6?style=for-the-badge&logo=apple&logoColor=white"></a>
  <a href="https://play.google.com/store/apps/details?id=com.clauderipple.remote&hl=zh-CN"><img height="40" alt="Google Play" src="https://img.shields.io/badge/Google%20Play-%E4%B8%8B%E8%BD%BD-01875F?style=for-the-badge&logo=googleplay&logoColor=white"></a>
  <a href="https://discord.gg/R8ZgGSNHjw"><img height="40" alt="Discord" src="https://img.shields.io/badge/Discord-%E5%8A%A0%E5%85%A5-5865F2?style=for-the-badge&logo=discord&logoColor=white"></a>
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
  <a href="https://github.com/PBJ-2/clauderipple/releases/download/v0.9.0/clauderipple-demo.mp4"><img src="docs/media/demo.webp" width="880" alt="一分钟概览：其他模型出现在 Claude Desktop 自带的模型菜单里，每条提示设定推理强度，子代理分派给合适的模型。点击观看完整视频。"></a><br>
  <sub>一分钟概览：其他模型出现在 Claude Desktop 自带的模型菜单里，每条提示设定推理强度，子代理分派给合适的模型。点击观看完整视频。</sub>
</p>

<table align="center">
  <tr>
    <td align="center" width="34%"><img src="docs/media/picker.png" width="300" alt="Claude Desktop 自带的模型菜单里出现 GPT、DeepSeek、GLM、Gemini"><br><sub>Claude Desktop 自带的模型菜单里出现 GPT、DeepSeek、GLM、Gemini</sub></td>
    <td align="center" width="66%"><img src="docs/media/answer.png" alt="GPT-6 Astra 在 Code 标签页中工作，右侧记录每一个请求"><br><sub>GPT-6 Astra 在 Code 标签页中工作，右侧记录每一个请求</sub></td>
  </tr>
  <tr>
    <td colspan="2" align="center"><img src="docs/media/subagents.png" alt="运行在 DeepSeek 和 GLM 上的子代理，在任务面板中显示真实名称"><br><sub>运行在 DeepSeek 和 GLM 上的子代理，在任务面板中显示真实名称</sub></td>
  </tr>
  <tr>
    <td colspan="2" align="center"><img src="docs/media/mod-band.png" alt="ripple 模组：推理强度、上下文、缓存计时，以及实际作答的模型和缓存命中率"><br><sub>ripple 模组：推理强度、上下文、缓存计时，以及实际作答的模型和缓存命中率</sub></td>
  </tr>
  <tr>
    <td align="center" width="50%"><img src="docs/media/mod-alerts.png" alt="缓存变冷或额度将满时提醒，并可压缩会话"><br><sub>缓存变冷或额度将满时提醒，并可压缩会话</sub></td>
    <td align="center" width="50%"><img src="docs/media/mod-settings.png" alt="快速设置：自动推理强度、判定模型、工作者模式"><br><sub>快速设置：自动推理强度、判定模型、工作者模式</sub></td>
  </tr>
</table>

---

## 1P 而非 3P：本项目存在的意义

Claude Desktop 已经提供了使用其他模型的官方方式——**推理网关**（inference gateway）设置，也就是应用里所说的第三方模式，简称 **3P** 模式。它不是针对单个会话的开关：开启后，**整个应用**会在启动时切换到另一种部署模式，而这种模式就是另一个产品：

- 窗口不再加载 `claude.ai`，改为加载本地打包的页面。claude.ai 的 `/api/` 和 `/v1/` 调用一律返回 `custom_3p_not_available` 503。
- “聊天”不再是 claude.ai 聊天，而是一个 Claude Code 本地代理会话。
- Remote Control 和侧边会话被直接关闭（`shouldEnableSessionsBridge()` 返回 false）。
- Anthropic 自家的 claude.ai 连接器、Claude Design、移动端接续和聊天搜索也随之消失。

不存在折中的设置。“聊天走 Claude、Code 走网关”对任何人来说都不可能，因为 1P 模式根本不会把任何请求发往网关。（以上内容均读自应用自身的代码包；见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) §2。）

**ClaudeRipple 从不碰这个设置。** 应用保持 1P 模式，登录着你的 Claude 订阅，而由另一个模型在 Code 标签页及其子代理中作答——在模型选择器中显示它的真实名称，并使用你选择的推理强度。你不必拿 Claude 账号去换 GPT 账号，而是在一个应用里两者兼得。

留在 1P 带来三项好处，任何基于网关的工具都一项也给不了：

- **在手机上用 GPT 写代码。** 3P 下 Remote Control 是关闭的。这里它保持开启，你可以在手机上选好模型、派发任务，然后看着提交一个个落地。
- **另一个模型干活时，连接器依然可用。** 3P 会把 claude.ai 的调用替换成空壳，Anthropic 自家的连接器也随之失效。在这里你可以读取 Google Drive 文档，再让 GPT 来写代码。
- **云端会话与侧边会话。** 3P 下不复存在，这里原封不动。

如果你在为 Claude 付费，3P 就不是一个可行的选项——它会白白丢掉你所付订阅的一半价值。这是唯一既能保住订阅、又能自由选择模型的方式。

## 常见问题

### 能在 Claude Desktop 应用里用 GPT 吗？

可以——在 **Code 标签页**及其子代理中。安装 ClaudeRipple，用 ChatGPT Plus 或 Pro 订阅登录，GPT（GPT-6 Sol、Luna、Astra、GPT-5.6 Terra 等）就会以真实名称出现在模型选择器中，并使用你选择的推理强度。应用本身不会被修改，也不会被切换到任何其他模式。普通的 **聊天**标签页仍然是 Claude：不把整个应用切到网关模式，任何工具都无法转发它（见 [1P 而非 3P](#1p-而非-3p本项目存在的意义)）。

### 怎样在 Claude Code 中使用 GPT？

同一次安装也覆盖终端里的 `claude` CLI。ClaudeRipple 是一个本地代理，只需在 `~/.claude/settings.json` 中写入两行，Claude Code 就会指向它，因此在另一个模型作答时，你的技能、钩子、MCP 服务器、`CLAUDE.md` 和子代理都照常工作。

### 需要开启 Claude Desktop 的“第三方推理”（网关）设置吗？

不需要——而且不应该开启。该设置会把整个应用切换到 3P 模式：不再加载 claude.ai，聊天被替换为本地代理会话，Remote Control 也会被关闭。ClaudeRipple 从不碰它。

### 会失去 claude.ai 聊天、Remote Control 或连接器吗？

不会。应用始终登录着你的 Claude 订阅，所以聊天、手机端 Remote Control、云端会话和 Anthropic 自家的连接器都照常可用。这正是留在 1P 的意义所在。

### 还能继续使用 Claude 本身吗？

可以。模型映射按模型名称逐个设置：某个名称仍映射到 Claude，它就以 Claude 的身份作答。大多数人只把一两个名称映射到 GPT，其余保持不变。

### 需要 OpenAI API 密钥吗？

不需要。任何包含 Codex 的 ChatGPT 套餐都可以——Plus、Pro 和 Business，以及工作区管理员已开启 Codex 的 Enterprise 或 Edu。你在应用内登录即可，全程不涉及 API 密钥。套餐的用量限制照常适用；额度用完后，你另行购买的 Codex 点数（credits）会接着使用。API 密钥用于其他供应商（DeepSeek、Kimi、GLM、OpenRouter，以及任何提供 Anthropic 或 OpenAI 兼容端点的服务）。

### 能用哪些模型？

通过 ChatGPT 订阅使用 GPT；通过 OpenRouter 或直接使用 API 密钥接入 DeepSeek、Kimi、GLM、Grok、Qwen 等 400 多个模型。Claude 模型照常可用。

### 支持 Windows 吗？

支持，Windows 和 macOS 的 arm64 与 x64 均可。安装、控制面板、重启和卸载已在 Windows 11 arm64 上实测；x64 运行时在模拟环境下实测。只要有 systemd 用户会话，Linux 也能使用：安装、经路由服务转发的 Code 标签页请求、流式回答中途重启以及卸载，均已在 Ubuntu 24.04 x64 搭配 Claude Desktop 2.2553.13 上实测，选择器模式同样如此：`cli.extraModels` 中的模型会与 Claude 自己的模型一起出现在 Code 标签页的模型选择器中。

### 我的代码会被发送到别处吗？

不会。代理运行在你自己的电脑上。请求只发往你配置的供应商，不会发往其他任何地方，凭据也只保存在你的主目录中。见[隐私](#隐私)。

### 不卸载的情况下，怎样回到 Claude 自己的连接？

运行 `clauderipple direct on`（在源码检出里用 `npm run cli -- direct on`），或者点击管理页**客户端**页面顶部的**切换到 Claude 默认连接**。之后 Claude Desktop 和 Claude Code 都不再经过 ClaudeRipple；路由器、证书和你的设置原样保留。请完全退出 Claude Desktop 再重新打开，并新开 Claude Code 会话：两者都只在启动时读取连接设置。ClaudeRipple 不会替你关闭、启动或重启它们，何时操作由你决定。`clauderipple direct off` 或同一个按钮可以切回。开启期间无法使用其他模型。管理页把两件事分开显示：设置里写了什么，以及实际生效的情况（实时探测经 ClaudeRipple 的链路，并显示最近一次请求经过它的时间）。

### ClaudeRipple 没在运行，Claude Code 用不了，怎么恢复？

`settings.json` 指向 ClaudeRipple 期间，Claude Code（包括官方模型）都需要路由器在运行。请在普通终端（不要在 Claude Code 里）二选一：重新启动（`npm start`），或用 `npm run cli -- direct on` 切回 Claude 自己的连接——这条命令只改本地文件，路由器没运行也能用。然后自己重新打开 Claude。

如果连这个都跑不了（比如源码目录已经不在），就打开 `~/.claude/settings.json`，把 `env` 里的 `HTTPS_PROXY` 和 `NODE_EXTRA_CA_CERTS` 删掉；同目录下的 `settings.json.bak-clauderipple-*` 是之前的备份，可以对照。改完后重新打开 Claude。

### 如果 api.anthropic.com 只能通过代理访问（Clash、公司网关）怎么办？

在 `config.json` 里写明（`clauderipple config` 会打印它的路径），然后重启：

```json
{ "upstreamProxy": "http://127.0.0.1:7890" }
```

之后路由器访问 `api.anthropic.com`，以及它自己连接的供应商，都会经由这个 `http://` 或 `https://` 代理；回环地址和你的 `NO_PROXY` 条目永远不走代理。没有这项设置时，它使用自己进程的 `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY`；由 launchd 或 systemd 启动的路由器不会继承你 shell 里的这些变量，所以请写进文件。指向路由器自身的代理会被忽略，也不支持 `socks5://`。直接调用 `fetch` 的供应商（例如 ChatGPT）和 OpenAI 入口不使用它。直连时返回 `403 Request not allowed` 的网络，通常就是这个原因。

### Claude 账号会被封吗？这违反 Anthropic 的条款吗？

ClaudeRipple 对 Claude 所做的事很少，而且可以核查：留在 Claude 上的请求，离开你电脑时与 Claude Code 发出的内容逐字节一致；路由到 GPT 或其他供应商的请求则根本不会到达 Anthropic。它依靠的是 Claude Code 为企业网络提供文档说明的代理和证书设置（`HTTPS_PROXY`、`NODE_EXTRA_CA_CERTS`——[企业网络配置](https://code.claude.com/docs/en/corporate-proxy)），而不是给应用打补丁。关于账号被封的报告，说的都是相反的方向——在**另一个**程序中使用 Claude 订阅登录。ClaudeRipple 有一项这类可选功能：在 Codex 中借助你的订阅登录使用 Claude。这种用法受 Anthropic 条款约束；改用 Anthropic API 密钥则可以避开这个问题。轮换使用多个 Claude 订阅，同样需要你依据这些条款自行决定。账号会受到怎样的处理只有 Anthropic 能说了算，因此本文的任何内容都不构成承诺。

### 通过 Google 账号使用 Gemini 呢？

请使用 **Antigravity 代理**。它通过 Google 官方的 Antigravity CLI（不做任何修改）运行 Gemini（以及 Antigravity 额度提供的 Claude 模型），作为 Code 标签页会话或 worker 背后的代理。在运行路由器的电脑上安装 Antigravity CLI，在那里运行一次 `agy` 完成登录，然后在控制面板的 **供应商** 中添加 **Antigravity 代理**。它的模型以 `agy-<model>` 的形式出现在模型选择器中。登录只保留在 `agy` 内部：ClaudeRipple 不为此持有任何 Google 凭据。

这在 [Antigravity 条款](https://antigravity.google/terms)（第 6 节）允许的范围之内：通过 Agent Client Protocol 把未经修改的代理封装进另一个界面，以及在另一个运行框架中把它作为工具或子代理调用。每一轮都是发给 Antigravity 自有代理的一条消息，该代理在会话的文件夹中使用自己的系统提示词、工具和代理循环工作。Claude Code 的系统提示词和工具定义不会传给它，Claude Code 也从不把 Antigravity 当作单纯的模型来驱动。

在 Gemini 会话中可以使用：

- **从头到尾同一个对话。** Code 标签页会话在压缩、路由器重启、Esc 和模型切换之后，仍保持同一个 Antigravity 对话。
- **Claude 的卡片。** Antigravity 的提问、权限请求、计划和任务列表都显示为 Claude 应用自己的卡片。在一轮进行中发送的消息会送达正在运行的这一轮。
- **后台 worker。** 会话按照与 Claude 相同的规则把任务委派给你的 ClaudeRipple worker，然后结束这一轮；每份报告稍后作为新的一轮到达，与 Claude 的后台代理一样。
- **部分 Claude 应用工具。** 它可以列出其他会话并向其发送消息、启动会话、发布或更新 artifact 页面、打开面板，以及在应用的浏览器中打开或读取页面。它生成的图片和文件可以在应用和手机上打开。
- **你的指令。** 你的 `CLAUDE.md` 和记忆文件会传给它。

限制：iOS Simulator 面板、在应用浏览器中点击或输入，以及应用的设置和会话管理，Gemini 会话都无法使用；请把这些交给 Claude worker。Antigravity 自身的子代理默认关闭，除非你在该供应商的设置中允许。

Gemini API 供应商中另有一个 **Antigravity 登录** 选项，它会直接从路由器发送 OAuth 凭据：Google 的 [Antigravity 条款](https://antigravity.google/terms)（第 6 节）和 [Gemini CLI FAQ](https://geminicli.com/docs/resources/faq/) 都明确指出，在其他程序中使用这些凭据属于违规。2026 年 2 月，Google 停用了以这种方式使用的账号——停用还连带切断了 Gemini CLI 和 Code Assist——并[表示](https://github.com/google-gemini/gemini-cli/discussions/20632) 再次违规将永久停用。ClaudeRipple 之所以提供这种登录方式，是因为其他工具也提供、且有用户提出了需求；它会在开始前显示这条警告，也不会做任何隐藏流量的处理。如果一定要用，请使用备用账号；安全的方式是上面的 Antigravity 代理。

### 能使用多个 ChatGPT 账号吗？

可以。每执行一次 `clauderipple login`（或在控制面板中点击 **+ 添加 ChatGPT 账号**）就会添加一个账号。某个账号达到用量上限时，同一请求会转到下一个账号，用尽的账号则休息到其额度窗口重置为止；同一对话会留在作答的账号上，以保留其提示缓存。这适用于 Claude Desktop 的 Code 标签页、Claude Code，以及 Codex 应用和 CLI 中的 GPT。

### 能在 Codex 中使用 Claude 吗？

可以。`clauderipple codex on` 会把 ClaudeRipple 添加为供应商，Claude 模型就会以各自的名称出现在 Codex 应用和 CLI 的模型列表中。它们通过你的 Claude Code 登录或 Anthropic API 密钥作答。见 [Codex 应用与 Codex CLI](#codex-应用与-codex-cli)。

### 能生成图片吗？

可以，只需 ChatGPT 订阅，无需 API 密钥：`clauderipple image "a red paper boat" -o boat.png --aspect square`。`--ref FILE` 可添加参考图，`--transparent` 可生成透明背景。生成一张图片约需 30 秒，分辨率和画质由订阅决定。ClaudeRipple 生成的子代理也会被告知同样的调用方式，因此它们也能生成图片。见 [Claude Code](#claude-code终端remote-control子代理)。

### GPT 在 Claude Code 里表现会更差吗？

Claude Code 的系统提示词和工具描述是为 Claude 编写的，所以其他模型读到的是为别的模型调校的指令，表现可能与在其自家客户端中略有不同。ClaudeRipple 会告知每个模型自身的名称和推理强度，调整厂商会拒绝的工具 schema，并允许你按供应商追加指令。常见的配置是以 Claude 作为主模型，GPT 或 DeepSeek 作为子代理。

### 和 CC Switch、opencodex、claude-code-router 有什么区别？

见[对比表](#一个工具顶四个)。简而言之：ClaudeRipple 能在应用保持登录 Claude 的同时接入 Claude **Desktop** 的 Code 标签页，并在模型选择器中以真实名称显示其他模型。CC Switch 也能接入桌面应用，但方式是开启它的网关（3P）模式。

### 免费吗？

免费。ClaudeRipple 以 GPL-3.0 协议开源。你只需为已经在用的订阅或 API 密钥付费。

## 一个工具顶四个

同类工具能让 Claude Code CLI 或 Codex CLI 使用其他模型，但它们要么无法接入 Claude **桌面应用**，要么只能通过其网关（3P）模式接入，而一旦切换模型，你就会失去 Claude 订阅那一侧的功能（claude.ai 聊天、Remote Control、云端会话）。ClaudeRipple 用一个菜单栏应用同时覆盖桌面应用、终端和 Codex，让两份订阅并行使用，并保持 Claude Code 的整套运行框架（harness）完好无损：在另一个模型负责思考时，你的技能、钩子、MCP 服务器、`CLAUDE.md`、子代理和 claude.ai 连接器都照常工作。

| | ClaudeRipple | CC Switch（2026-09-24 核实） | opencodex / openclaude（2026-09-16 核实） | claude-code-router | Claude Desktop 网关（3P）模式 |
|---|---|---|---|---|---|
| **无需**网关（3P）模式即可使用 Claude **Desktop** 的 Code 标签页 | ✅ | ❌ ² | ❌ ¹ | ❌ | ❌ 本身即是 3P |
| 保留 claude.ai 聊天、Remote Control、云端会话、连接器 | ✅ | ❌ | ❌ | ❌ | ❌ |
| Claude 与 GPT 订阅并行使用 | ✅ | ❌ 一次只能用一个供应商 | ❌ 全有或全无 | ❌ | ❌ |
| Desktop 模型选择器中显示真实模型名称 | ✅ | ❌ `claude-*` 角色名 ² | ❌ | ❌ | 部分支持 |
| 多个 ChatGPT 账号，一个用尽自动切换（Desktop 和 Codex） | ✅ | ❌ 需手动切换 ³ | ✅ | ❌ | ❌ |
| 终端 `claude` CLI | ✅ | ✅ | ✅ | ✅ | ✅ |
| Codex **应用**和 Codex CLI → Claude | ✅ | ✅ | ✅ | ❌ | ❌ |
| 需格式转换的供应商的提示缓存 | 实测 **94–99 %** | 未测量 | 未测量 | 不定 | 不适用 |
| 任务面板中以真实模型名标注子代理 | ✅ | ❌ | ❌ | ❌ | ❌ |
| 图形化设置界面，无需终端 | ✅ | ✅ | ❌ | ❌ | ❌ |
| 自带运行时的桌面应用 | ✅ | ✅ | ❌ | ❌ | – |

¹ opencodex 的 README 在演示中展示过 Claude Desktop，但无论在代码仓库还是文档站点上，都没有公布相应的配置步骤（2026-09-16 核实）。当时接入桌面应用的唯一公开途径就是官方网关设置——即最后一列。

² CC Switch 接入 Claude Desktop 的方式是写入应用的第三方配置文件（`Claude-3p/claude_desktop_config.json`，`"inferenceProvider": "gateway"`），也就是最后一列。通过它的本地网关，模型选择器中只会显示 `claude-sonnet-*`、`claude-opus-*` 和 `claude-haiku-*` 这类角色名（[其使用手册](https://github.com/farion1231/cc-switch/blob/main/docs/user-manual/en/2-providers/2.6-claude-desktop.md)）。CC Switch 管理的工具比本表涵盖的更多（Gemini CLI、OpenCode 等），还能在这些工具之间同步 MCP 服务器和技能。

³ 每个 ChatGPT 账号都绑定在各自的供应商卡片上，而官方 ChatGPT 卡片不会进入故障转移队列（v3.20.0 发行说明）。

桌面应用自带的“第三方推理”设置会把整个应用切换到另一种模式：你会失去 claude.ai 聊天、Remote Control 和云端会话。替换 `ANTHROPIC_BASE_URL` 的工具始终无法接入桌面应用，而能接入的那些工具写入的也正是这个设置。ClaudeRipple 则是一个只有 Claude Code 进程才信任的小型 HTTPS 代理：你映射的模型的请求发往你的供应商，其余一切都逐字节原样发往 Anthropic。

## 功能一览

- **在 Claude Desktop 和 Claude Code 中使用任意模型。** 通过你的 ChatGPT Plus/Pro 订阅使用 GPT-6 Sol / Luna / Astra 和 GPT-5.6 Terra / Sol / Luna（OpenAI 一上线新模型，当天就会出现），也可以使用 Google Gemini，或 DeepSeek、Kimi、GLM、MiniMax、Qwen、Grok、Mistral、Groq、Together、Fireworks、OpenRouter（400 多个模型）以及本地的 Ollama / LM Studio。它们可以以真实名称出现在模型选择器中，也可以映射到某个 Claude 模型名上。
- **在 Codex 应用和 Codex CLI 中使用 Claude。** 一个本地 OpenAI 兼容端点，Codex 会把它当作供应商；Claude 模型出现在 Codex 自己的模型列表中。使用你当前的 Claude Code 登录或 Anthropic API 密钥。
- **在 Code 标签页中把 Gemini 用作代理。** Google 官方的 Antigravity CLI（不做任何修改）使用 Gemini 运行 Code 标签页会话或 worker：从头到尾同一个对话、Claude 自己的卡片，以及后台 worker。见[常见问题](#通过-google-账号使用-gemini-呢)。
- **多个 Claude 账号，且不破坏提示缓存。** 为原生 Claude 供应商开启账号轮换，在控制面板中添加订阅，每个对话都会留在作答的账号上。在响应开始之前，如果遇到额度或认证拒绝，该轮请求会转到下一个账号。这条原生 Claude Desktop/Code 路径与经格式转换的 Codex 入口相互独立，后者只选用一个可用的登录，不轮换账号。
- **多个 ChatGPT 账号。** 每执行一次 `clauderipple login`（或在控制面板中点击 **+ 添加 ChatGPT 账号**）就会添加一个。某个账号达到上限时，由下一个账号接手同一请求，用尽的账号休息到其额度窗口重置为止；同一对话留在作答的账号上，以保留缓存。这覆盖 Claude Desktop 的 Code 标签页和子代理，**以及 Codex 应用和 CLI 中的 GPT**——Codex 保留自己的登录，无需退出登录即可切换到下一个账号。
- **完整的 Claude Code 运行框架，原封不动。** 技能、钩子、MCP、`CLAUDE.md`、子代理、计划模式、手机上的 Remote Control：一样都不会被关闭。
- **从设计上保证正确。** 保留提示缓存（Anthropic 缓存断点和稳定的 OpenAI 前缀），处理 Claude Code 的服务端线程，完整保留双向传递的工具调用和图片，将推理强度限定在各模型接受的范围内，并为兼容厂商去除 Anthropic 专有的请求字段。
- **真正的请求日志。** 逐条记录谁发起了请求、哪个模型和账号作答、输入 / 缓存 / 输出 token、输出速度、延迟和状态，还可以查看所有供应商在任意时段的用量。
- **随时掌握额度情况。** Claude、ChatGPT、Gemini、OpenCode Go、MiniMax 和 Grok 账号各有一个用量表，数据来自供应商报告的额度，已知重置时间时也会一并显示。额度窗口运行到足以判断消耗速度之后，按当前速度会在重置前用到 100% 的窗口会发出提醒（先是琥珀色，一小时内将用尽时变红）。价格已知的模型，其请求按 API 价格计算费用（估算值标有 `≈`），让你看到自己的订阅值多少钱。
- **离开时缓存也不变冷。** 缓存保温会向空闲的对话发送 ping，保住它的提示缓存，可通过横栏上的火焰图标逐个对话使用（默认用于超过 30k token 的对话，最长持续到最后一次回复后两小时）；你回来时，卡片会告诉你它保住了哪些缓存。
- **账号由你掌控。** 可以把某个账号排在首位、暂停另一个账号、清除冷却、为一个供应商配置多个 API 密钥，或把某个 worker 固定到指定账号。
- **GPT 快速模式。** 两个开关分别让主会话或子代理的 GPT 请求走 Codex 的快速档位，日志会标出每个 FAST 请求。
- **自动更新。** 通过安装脚本或 npm 安装时，路由服务每 12 小时检查一次，并在 10 分钟无活动后安装新版本；点开通知即可查看更新内容。可在控制面板的“关于”页面关闭。
- **子代理名称标签。** 后台任务面板显示 `Terra·high · Review`，而不是笼统的“Agent”。
- **输入框上方的 ripple 模组。** 一条横栏显示推理强度、上下文、缓存计时，以及上一个请求实际由哪个模型作答和缓存命中率。一个小型判定模型（Haiku 5.5 或 Jev）会结合最近的对话阅读每条提示词，在 low 到 max 之间设定推理强度；在对话中指定级别（例如“这个用 xhigh”）则对那条消息生效，如果你开启了节省订阅额度的上限，则不会超过该上限。委派的工作会带着难度档位交给 `ripple:auto`，根据你在控制面板中为各难度档位配置的优先顺序选择 worker：轻活交给 DeepSeek 或 GLM，难活交给 GPT 或 Opus。缓存变冷、上下文变重或套餐额度超过 80% 时会弹出卡片提醒。点击上下文标签可以查看上下文被什么占满；**压缩**会先做整理，并让你选择撰写摘要的模型；**交接**会带着续接说明打开一个新会话。**代理**窗格会跟踪每个 worker、后台命令和监视任务。`Log`（或 `/ripple-log`）会在侧边窗格中打开请求日志。在不显示横栏的地方（例如 SSH 远程会话），可用 `/ripple warm` 为该会话开启或关闭缓存保温，并会回复本会话和新会话各自的状态。在“客户端”页面上打开一个开关即可启用，或运行 `clauderipple mod on`。
- **用 ChatGPT 订阅生成图片。** `clauderipple image "<prompt>"`，支持参考图和透明背景。子代理会被告知用法，因此 GPT 或 DeepSeek worker 无需图像工具也能生成图片并查看结果。
- **合上笔记本，Claude 照样干活。** 在 macOS 和 Windows 上，Claude 工作期间（以及结束后 10 分钟内）笔记本合盖也不睡眠，所以你从手机发起的任务能做完。Wi-Fi 断了网，它会转到手机热点（iPhone 或 Android），之后再回到已知的 Wi-Fi。该功能默认关闭，需要在控制面板的“笔记本管理”中打开；见[合盖与手机热点](#合盖与手机热点)。
- **按需精简 worker。** 打开一个开关，生成的子代理就只获得 worker 会用到的工具，而不是会话中的所有 MCP 服务器和插件：某个 worker 的首个请求因此从 33k token 降到了 9k token。
- **为不想碰终端的人而设计。** 供应商预设支持一键连接测试和模型发现，下拉式模型映射，自动保存，界面支持英语、韩语、中文、日语、西班牙语和葡萄牙语。菜单栏应用自带运行时，首次启动时自动完成设置，无需管理员权限。出现问题时，“状态”页面会指出问题和解决办法；路由服务停止时，修复界面也能使用。

<p align="center">
  <img src="docs/media/mapping.png" width="880" alt="模型映射：每个 Claude 模型名由哪个模型作答，以及各模型的推理强度">
</p>

## Ripple Remote：任何模型，手机在手，几小时不断

在 Claude 桌面应用里交办一件事，合上笔记本，然后在沙发上继续下指令。
**Ripple Remote** 是 ClaudeRipple 的手机应用：不管是哪个模型在跑的会话，都能在手机上原样接着用，
也不会在 30 分钟后把你断开。

<p align="center">
  <img src="docs/media/remote/store/en-1.png" width="260" alt="不断线的远程：持续 1 小时 47 分钟的 GPT 会话">
  <img src="docs/media/remote/store/en-2.png" width="260" alt="手机上的一个模型选择器里同时有 GPT、DeepSeek 和 Gemini">
  <img src="docs/media/remote/store/en-3.png" width="260" alt="在手机上批准 DeepSeek 会话的请求">
</p>

- **按小时算，不是按分钟。** 只要电脑开着，连接就一直保持。两小时的代码重构也能盯到最后，
  它请求批准时当场作答。
- **路由哪个模型都行。** GPT、DeepSeek、Gemini 还是 Claude：每个会话看起来、用起来都一样。
  下一轮用哪个模型、推理强度多高，也在手机上切换。
- **Claude 应用里的会话原样搬来。** 你在 Mac 上 Code 标签页开始的会话，在手机上接着跑：
  实时时间线、工具调用、diff、子代理及各自的模型、计划批准和提问卡片、照片和文件附件。
- **Mac 的状态栏装进口袋。** 哪个模型作答、缓存情况、用量上限，显示得和 Mac 上的
  ClaudeRipple 横栏一模一样。
- **和笔记本功能配合。** 打开[合盖与手机热点](#合盖与手机热点)，笔记本装进包里照样干活，
  Wi-Fi 断网也能保持在线。
- **不用 Remote Control 也能回应应用里的会话。** 对 Claude 应用中打开的会话发送消息、批准、
  清空或中断；它的这一轮回复以及它发布的任何 artifact 都会显示在手机上。
- **电脑掉线时通知你。** 如果电脑在任务中途进入睡眠或一直离线，手机会收到推送，
  恢复后还会再收到一条。
- **天生私密。** 消息、附件和通知端到端加密，中继服务器和推送服务都读不到。
  无需注册、无广告、无跟踪，免费。

在电脑上安装 ClaudeRipple，打开控制面板的**手机**页面，扫一次二维码即可。
iPhone：[App Store](https://apps.apple.com/us/app/id6823063731)。Android：[Google Play](https://play.google.com/store/apps/details?id=com.clauderipple.remote&hl=zh-CN)。
Claude 应用会话联动
支持 macOS 和 Windows；即使没有电脑，也能先用应用内的演示体验。

## 路线图

此前计划中已经上线的有：按账号显示的额度用量表、额度窗口用尽前的速度预警、按 API 价格计算的费用和用量历史、账号故障切换，以及合盖不睡眠。
完整计划（含每一项依据的 issue）见 [docs/ROADMAP.md](docs/ROADMAP.md)（英文）。接下来的推进顺序如下：

1. **看清额度花在哪里。** 每个请求为何没有命中缓存、请求由哪些部分组成、额度耗尽预测与提醒、任务完成提醒、拦截危险命令的安全防护，以及为不能读图的模型提供图片描述。
2. **设置集中在一处。** 在一个页面管理插件、MCP 服务器、技能和钩子，并显示各自实际消耗的 token；一键安装热门配置包；让 Claude 和 Codex 共用一份规则文件。
3. **记忆。** 每天把所有会话整理为“决定、记录、待办”，并在开始会话、提出相关问题、即将修改文件时，只带回真正相关的几条。
4. **账号自动处理。** 优先使用每周额度最先重置的账号；所有账号额度用尽时先保留请求，重置后继续发送；可从其他工具导入账号。
5. **节省 token，并如实衡量节省效果。** 先做对比启用前后费用的测量工具，再在路由器中加入不破坏缓存的节省功能。

欢迎在 [Issues](https://github.com/PBJ-2/clauderipple/issues) 中提出想法或投票。

## 安装

**macOS**

```sh
curl -fsSL https://raw.githubusercontent.com/PBJ-2/clauderipple/main/scripts/install.sh | sh
```

**Windows**（PowerShell）

```powershell
irm https://raw.githubusercontent.com/PBJ-2/clauderipple/main/scripts/install.ps1 | iex
```

**Linux**（带 systemd 的桌面会话）

```sh
curl -fsSL https://raw.githubusercontent.com/PBJ-2/clauderipple/main/scripts/install.sh | sh
```

路由服务以用户级 systemd 服务的形式运行：用 `systemctl --user status clauderipple` 查看状态，用 `journalctl --user -u clauderipple` 查看它的输出。选择器模式会在 Chromium 读取的 NSS 数据库（`~/.pki/nssdb`，仅限你的用户，无需 sudo）中信任本地 CA，这需要用到 `certutil`：在运行 `clauderipple picker on` 之前，先执行 `sudo apt install libnss3-tools`（Fedora：`sudo dnf install nss-tools`）。

前置条件就这些。脚本会使用你已安装的 Node 24+；如果没有，就把官方构建下载到 `~/.clauderipple/runtime`，并对照 nodejs.org 公布的校验和进行验证。然后它会完成 ClaudeRipple 的设置：一张本地证书、`~/.claude/settings.json` 中的两行配置，以及一个随开机启动的后台路由服务。无需管理员权限，也无需密码。

如果已经装有 Node，也可以跳过脚本：

```sh
npm install -g clauderipple
clauderipple install
```

Windows PowerShell 的默认执行策略会拒绝运行 npm 生成的 `clauderipple.ps1`,所以在 PowerShell 中请输入
`clauderipple.cmd install`(命令提示符中可直接运行)。`install` 会删除该文件,之后在 PowerShell 中
直接输入 `clauderipple` 即可。用安装脚本安装不会留下这个文件。

然后打开控制面板并添加供应商：

```sh
clauderipple ui
```

**供应商** → 添加 ChatGPT 或粘贴 API 密钥 → **模型映射**。

**菜单栏 / 托盘应用**显示路由服务的状态，点一下就能打开控制面板，并带有路由服务停止时也能打开的修复界面：

```sh
clauderipple tray
```

在 macOS 和 Windows 上，安装脚本默认会一并安装它。它基于 Electron，约 270MB，只下载一次；如不需要，在安装命令前加上 `CLAUDERIPPLE_NO_TRAY=1` 即可跳过。在 Linux 上或仅通过 npm 安装时，用 `clauderipple tray --install` 添加。除此之外的一切不需要它也能正常工作。

**更新。** 通过安装脚本或 npm 安装时会自动更新：启动 10 分钟后检查一次，之后每 12 小时检查一次，并在连续 10 分钟没有任何进行中的处理时安装（可在控制面板的“关于”页面关闭）。如需立即更新，请使用托盘应用的**检查更新…**，也可以运行：

```sh
clauderipple update
```

它会按你当初的安装方式更新——再次运行安装脚本，或通过 npm——然后以新版本重启路由服务。托盘应用的 Electron 会在更新后保留。

可选：若要在 Desktop 模型选择器中显示真实名称，请依次进入 **客户端 → Claude Desktop → 模型选择器 → 开启**，然后退出并重新打开 Claude Desktop。为了仅为你的用户信任本地证书，macOS 会要求输入登录密码，Windows 会显示带有证书指纹的确认对话框；Linux 则直接将其添加到你的 NSS 数据库，不做询问。ClaudeRipple 永远看不到任何密码，所有平台都不需要管理员权限。

> **只关闭 Claude Desktop 的窗口是不够的。** 它会继续运行，下次启动时直接复用该进程，不会读取新设置。请彻底退出（macOS：⌘Q；Windows：通过托盘图标或任务管理器；Linux：Ctrl+Q 或托盘图标，直到 `pgrep -f claude-desktop` 没有任何输出），否则模型选择器会悄无声息地保持原样。

<details>
<summary>从源码安装（Node 24）</summary>

```bash
git clone https://github.com/PBJ-2/clauderipple && cd clauderipple && npm install
node packages/cli/src/index.ts install   # certs, settings.json env, supervisor (launchd / Task Scheduler), end-to-end probe
node packages/cli/src/index.ts ui        # open the local GUI in your browser
```

`uninstall` 会撤销所有改动，并从备份恢复 `~/.claude/settings.json`。其他命令：`status`、`start`、`stop`、`restart`、`logs -f`、`login`、`logout`、`claude-login`、`claude-logout`、`picker on|off`、`agent-title on|off`、`mod on|off`、`codex on|off`、`update`、`image "<prompt>"`。
</details>

## 客户端

### Claude Desktop

安装后即可直接使用。在 **模型映射** 中映射模型（自动保存），或开启**选择器模式**，在应用自带的模型选择器中按名称看到供应商的模型。在应用中选择的推理强度会原样传递；不支持的档位会被调整到最接近的可用档位。

### Claude Code（终端、Remote Control、子代理）

同一个路由服务，同一套映射。`/model gpt-5.6-terra` 会列出你添加的模型。子代理遵循同样的路由；在子代理提示词中加入 `[[gpt: sol@xhigh]]` 标记，可覆盖该次调用所用的模型，任务面板会显示真实的模型名称。

**你无需为此专门搭建代理运行框架。** 将子代理槽位设为一个经路由服务转发的模型，所有子代理就都会使用它——不需要代理文件，也不需要其他配置：

```jsonc
// Settings → CLI models, or "cli": { "models": { … } } in the config
{ "subagent": "gpt-5.6-terra" }   // → CLAUDE_CODE_SUBAGENT_MODEL
```

**你勾选的每个模型同时也是一个具名子代理。** 对于恰好由一个供应商提供的每个模型，路由服务都会写入 `~/.claude/agents/<name>.md`（`gpt-5.6-terra` → `gpt-5-6-terra`，`deepseek-v4.1-flash` → `deepseek-v4-1-flash`），因此“让 DeepSeek 来做”只需勾选该模型即可：Agent 工具会列出它，`subagent_type: "deepseek-v4-1-flash"` 会运行它，任务面板也会显示它的名称。取消勾选，对应的文件就会删除。路由服务只会改动它自己写入的文件（记录在 `generated-agents.json` 中）；你自己编写的同名代理文件优先，且不会被改动。因此，自定义任务说明仍然只需使用 Claude Code 原有的代理文件，并填入路由服务能识别的 `model:`：

```markdown
---
name: reviewer
description: Independent review on GPT-5.6 Sol.
model: gpt-5.6-sol@medium
---
You are the reviewer for this session. Verify the change yourself and report
the conclusion only.
```

单次调用的推理强度写在子代理提示词的**第一行**：`[[ripple: gpt-5-6-terra@high]]`——这里可以使用任何代理名称或模型 ID。位于其他位置的标记会被当作普通文本忽略（压缩摘要引用标记时，不得改变会话的路由）。路由服务找不到对应供应商的模型会被直接拒绝，并在错误中指明模型名称（`400 ClaudeRipple: no provider declares "…"`），而不是继续转发，让它在难以诊断的环节失败；原生 Claude 模型则始终直接放行。设置 `"cli": { "agentFiles": false }` 即可关闭生成。

默认情况下，生成的 worker 会继承会话的全部工具，因此每个 MCP 服务器和插件都会随每个 worker 请求一起发送。`"cli": { "limitWorkerTools": true }`（或控制面板中的 **Worker 工具**）只为它提供读取、编辑、运行、搜索和技能工具，这让某个 worker 的首个请求从约 33k token 降到了 9k token。这样的 worker 没有浏览器或模拟器工具。需要这些工具的 worker 应使用你自己编写的代理文件，这类文件永远不会被改动。

配置了 ChatGPT 供应商后，图片也由同一订阅生成：

```bash
clauderipple image "a red paper boat, flat illustration" -o boat.png --aspect square
```

`--transparent`、`--format png|jpeg|webp` 和 `--ref FILE`（参考图，可重复指定）均为可选。生成一张图片约需 30 秒。订阅后端会自行决定分辨率和画质，所以画面比例要用文字描述来指定（`--aspect`）。该命令是管理端口上 `POST /api/image` 的客户端，该接口直接返回图片字节。生成的 worker 会被告知它的 `curl` 写法，因此只能用 Bash 的 worker 也能生成图片并读回查看。

Claude Code 会把 `WebSearch` 作为一个单独的小模型请求来执行。为了避免路由到 ChatGPT 的配置为这个请求消耗 Anthropic 额度，可在 `config.json` 中将同一个 ChatGPT 供应商选为搜索后端：

```jsonc
{ "webSearch": { "provider": "chatgpt", "model": "gpt-5.6-terra" } }
```

这需要手动开启。未设置 `webSearch` 时，Claude Code 现有的搜索路径保持不变。

如果某个槽位被路由到无法运行服务器工具的供应商（例如 `openai-compatible`），且没有设置搜索后端，该槽位的搜索请求会被拒绝，而不是用编造的结果作答。若想让该槽位的其他请求继续走路由，只把搜索请求交给 Anthropic，可设置：

```jsonc
{ "webSearch": "native" }
```

搜索请求会以原始的 Claude 模型 ID、使用应用自己的登录原样发送给 Anthropic。模型 ID 不以 `claude-` 开头的请求仍会被拒绝。`webSearch` 只能设为后端对象或 `"native"` 之一。

### Codex 应用与 Codex CLI

```bash
clauderipple codex on     # adds a "clauderipple" provider to ~/.codex/config.toml (backup first)
codex --profile clauderipple -m claude-sonnet-5
```

`codex on` 还会让 Codex 内置的 OpenAI 供应商指向 ClaudeRipple（`openai_base_url`）。Codex 保留其 ChatGPT 登录；它的 GPT 请求原样转发给 ChatGPT，唯一的区别是所用账号从添加到 ClaudeRipple 的账号中选择——因此添加了多个账号时，Codex 也会从用尽的账号切换到下一个。如果一个都没添加，或全部都已达到上限，则使用 Codex 自己的登录。你自己设置的 `openai_base_url` 不会被改动。`clauderipple codex off` 可撤销这些更改。

Claude 模型会以各自的名称出现在 Codex 的模型列表中（ClaudeRipple 会在 Codex 自己的模型目录旁写入一份模型目录）。访问 Claude 时使用你的 Claude Code 登录（从运行中的 Desktop 会话、终端登录或 ClaudeRipple 自己的登录中检测：**供应商 → Claude (Anthropic) → + 添加 Claude 账号** 会打开浏览器，无需终端；效果与 `clauderipple claude-login` 相同），或使用 Anthropic API 密钥。复用订阅登录受 Anthropic 条款约束。你配置的任何 Anthropic 兼容供应商也都能以同样的方式使用。

<p align="center">
  <img src="docs/media/add-provider.png" width="880" alt="添加供应商：ChatGPT 订阅、预设、OpenAI 兼容供应商">
</p>

## 合盖与手机热点

这是给用手机远程推进的会话（Remote Control、Ripple Remote）准备的功能：笔记本放进背包也照样工作。在控制面板的 **笔记本管理** 页面打开。

**合盖时保持唤醒。** 共三档：*关闭*、*仅在工作时*（模型请求进行中，以及最后一次请求结束后 10 分钟）、*始终开启*（直到你关闭或到达设定的时间）。电量降到 20% 以下，或（在 macOS 上）Mac 报告过热警告时，它会自动停止保持唤醒；如果此时已合盖，就让笔记本睡眠。保持唤醒期间，不要长时间把它放在封闭的背包里。

- macOS：点一次 **设置**。macOS 自己的密码窗口会安装一条 sudoers 规则，只允许用到的命令（`pmset disablesleep`、`pmset sleepnow`，以及连接你指定的热点）；ClaudeRipple 看不到密码。用 `clauderipple awake setup --remove` 可以删除。如果装了 Insomnia，设置时会把它清理掉（它与本功能作用相同）。
- Windows：不需要管理员权限。路由服务的子进程持有 `SetThreadExecutionState`，只在持有期间把合盖动作设为“不采取任何操作”；你自己的电源设置随后会恢复，即使路由服务崩溃也一样。

**Wi-Fi 无法上网 → 手机热点。** 它通过 Wi-Fi 网卡实际检查能否上网（上行链路坏掉的路由器，或弹出登录页的 Wi-Fi，在系统看来仍是“已连接”），5 次检查中失败 3 次就加入你指定的热点。加入热点后，在 5、10、20、30、40、50、60 分钟时尝试切回，之后每 10 分钟一次：先离开热点，让系统连上范围内最好的已知 Wi-Fi，只有那个 Wi-Fi 能上网才留下。切换瞬间开始的模型请求不会失败，而是稍等一下。

- 先在笔记本上手动连接一次手机热点，系统才会记住密码。
- iPhone：保持开启 设置 › 个人热点 ›“允许其他人加入”。在 Mac 上，登录同一个 Apple 账户并开启蓝牙会更容易找到手机。
- Android：热点闲置一段时间会自动关闭；找不到时请重新打开。
- Linux：暂不支持。

## 供应商

| 供应商 | 类型 | 认证 | 模型列表 | 备注 |
|---|---|---|---|---|
| ChatGPT 订阅 | Codex 后端 | 可登录多个账号，一个用尽自动切换（也会复用 Codex 登录） | 从你的订阅读取（GPT-6 Sol、Luna、Astra、GPT-5.6 …） | 推理强度 low…max（Luna：ultra），提示缓存 94–99 % |
| Google Gemini | Gemini API | AI Studio API 密钥，或 Google 账号登录（Antigravity，见[常见问题](#通过-google-账号使用-gemini-呢)） | 自动发现 | 格式转换（Messages ⇄ generateContent），跨轮次保留思维签名（thought signatures） |
| Antigravity 代理 | 官方 Antigravity CLI（`agy acp`），未经修改 | `agy` 自己的登录 | `agy models`：Gemini 和 Antigravity 的 Claude 模型，各自显示为 `agy-<id>` | 主会话和 worker，默认关闭；由 Antigravity 自有代理完成工作——见[常见问题](#通过-google-账号使用-gemini-呢)和 [§4d-iii](docs/ARCHITECTURE.md#4d-iii-the-antigravity-agent-implemented-2026-12-09-the-agy--p-delegate-of-2026-12-07-before-it) |
| Grok 订阅 | Grok CLI 聊天代理 | Grok CLI 的登录（`grok login`），由 CLI 刷新 | 从你的订阅读取（Grok 4.7、4.7 Fast、4.6、4.5） | 格式转换（Chat Completions），推理强度 low…xhigh；CLI 自己的通道，不是公开 API（[§4e](docs/ARCHITECTURE.md#4e-grok-providers-implemented-2026-10-08)） |
| OpenRouter | Anthropic 兼容 | API 密钥 | 400+，自动发现 | 从 API 读取各模型对推理强度的支持情况 |
| DeepSeek、Kimi、Z.ai GLM、MiniMax、Qwen（国际版 / 国内版） | Anthropic 兼容 | API 密钥 | 预设 | 已对照厂商文档验证 |
| OpenCode Go、OpenCode Zen | OpenAI 兼容（部分模型使用 Anthropic 协议；Go 上还使用 Google 协议） | API 密钥 | 预设 | 显示 Go 的订阅额度和各模型价格 |
| xAI Grok、Mistral、Groq、Together、Fireworks | OpenAI 兼容 | API 密钥 | 自动发现 | 格式转换（Chat Completions / Responses） |
| Ollama、LM Studio | OpenAI 兼容，本地 | 无 | 自动发现 | |
| Anthropic | 原生 | Claude 登录（可多个）或 API 密钥 | Claude 模型 | Claude Desktop/Code 可选粘性轮换；Codex 只选用一个登录 |
| 其他任何服务 | 自定义 | 自行选择 | 自动发现 | 任何 Anthropic 或 OpenAI 兼容端点 |

发往兼容供应商的请求会清除 Anthropic 专有字段（服务端线程、延迟加载的工具、上下文管理、thinking 绑定），推理强度也会按模型进行限定，因此厂商不会因为 Claude Code 的请求结构而返回 400。

## 工作原理

```
Claude Desktop / claude CLI ──HTTPS_PROXY──▶ ClaudeRipple ──▶ api.anthropic.com   (unchanged)
                                               │
                        mapped model ──────────┼──▶ chatgpt.com/backend-api (Responses ⇄ Messages)
                                               ├──▶ Anthropic-compatible vendors (+ compat layer)
                                               ├──▶ OpenAI-compatible vendors (Messages ⇄ Chat/Responses)
                                               └──▶ Google Gemini (Messages ⇄ generateContent)
Codex app / CLI ──/v1/responses──▶ ClaudeRipple ingress ──▶ Claude (your login or API key) / vendors
```

- Claude Code CLI 从 `~/.claude/settings.json` 读取 `HTTPS_PROXY` 和 `NODE_EXTRA_CA_CERTS`（即 Anthropic 文档中说明的企业代理方式）。只有这个进程信任 ClaudeRipple 的本地 CA；除非你开启选择器模式，否则操作系统的钥匙串不会被改动。
- 选择器模式会让应用自身的 claude.ai 流量经过代理，并把你的模型加入应用启动时获取的模型选择器列表。一键即可再次关闭。
- 路由服务重启时会等待进行中的调用处理完毕，上游连续失败时会自行退出以便由 launchd 重启，会轮转日志，并且绝不会悄无声息地丢弃请求。

附出处的详细说明：[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

## 隐私

一切都运行在 127.0.0.1 上。API 密钥保存在 `~/.clauderipple/config.json` 中，添加的 Claude OAuth 授权保存在 `~/.clauderipple/claude-accounts.json` 中（两者权限均为 0600）。管理 API 和日志既不暴露 token，也不暴露上游账号 ID。唯一的网络目的地是你配置的供应商。没有任何遥测。

## 状态：Alpha

作者每天都在使用，但项目还很年轻。难免会有粗糙之处：

- **Windows 支持是新加入的（2026-09-14）。** 安装、设置、路由服务、登录、模型选择器和一次真实的 GPT 调用已在 x64 硬件上验证；崩溃恢复已在 arm64 上验证。窗口仍使用 Windows 默认标题栏。
- **Linux 支持是新加入的（2026-09-24）**，由社区贡献，并附有在 Ubuntu 24.04 x64 上的实测结果（安装、Code 标签页请求、流式传输中途重启、选择器模式、卸载）。需要 systemd 用户会话；其他发行版和 arm64 尚未测试。
- ChatGPT、OpenRouter 和 Codex 中的 Claude 已用真实账号验证；其他预设依据厂商官方文档配置。
- 添加到模型选择器的模型从下一个会话起可用。
- Claude Code 和 Codex 经常更改其通信协议；客户端更新后，某个格式转换可能会失效，直到 ClaudeRipple 跟进为止。欢迎提交 bug 和日志。

## 社区

提问和报告问题都在 Discord：[https://discord.gg/R8ZgGSNHjw](https://discord.gg/R8ZgGSNHjw)。

## 赞助

ClaudeRipple 免费并采用 GPL 许可，没有付费版，也没有遥测。自 2026 年 9 月以来，它已发布 70 多个版本，以跟上新模型以及 Claude Code 和 Codex 的每一次更新；它还依靠付费基础设施运行，例如 Ripple Remote 的中继服务器。如果它为你省下了一份订阅或一个晚上的配置时间，欢迎**[在 GitHub 上赞助它](https://github.com/sponsors/PBJ-2)**，每月 $3 起，也可以一次性赞助。每月 $10 及以上的赞助者会列在这里。

<!-- Supporter and Backer tier sponsors: add each name here (Backers with a link). -->
_目前还没有赞助者，欢迎成为第一位。_

## 无关联声明

ClaudeRipple 是一个独立的开源项目。它与 Anthropic 或 OpenAI 均无关联，也未获得二者的认可或赞助。Claude 和 Claude Code 是 Anthropic, PBC 的商标。ChatGPT 和 Codex 是 OpenAI 的商标。

## 许可证

Copyright (c) 2026 pbj. GPL-3.0——见 [LICENSE](LICENSE)。可自由使用；如果你分发修改后的版本，须以相同许可证提供其源代码。

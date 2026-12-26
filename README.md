# ST Prompt Cache

SillyTavern 聊天补全扩展，为 Claude、GPT 和 DeepSeek 处理提示词缓存。安装在酒馆中，随页面加载。无需额外启动 Node 进程、网关或监听端口。

[下载 v1.0.1](https://github.com/Hiyashinw/ST-PromptCache/releases/tag/v1.0.1) · [实测记录](docs/benchmark.md) · [协议与隐私](docs/compatibility.md) · [MIT](LICENSE)

## 安装

1. 建议使用 SillyTavern **1.20.1 或更新版本**。打开「扩展 → 安装扩展」，粘贴下面的仓库地址。
2. 刷新页面，展开「扩展 → ST Prompt Cache」，确认「启用提示词缓存」和「固定随机」已勾选。
3. 在酒馆 API 连接中填写服务商地址。使用过旧版网关时，请将原先的本地地址换回服务商的 API 根地址。

```text
https://github.com/Hiyashinw/ST-PromptCache
```

离线安装可将 Release 中的 ZIP 解压到酒馆根目录的 `public/scripts/extensions/third-party/`，确认 `ST-PromptCache/manifest.json` 只嵌套一层。两种安装方式任选其一。

### GPT 首次安装或从 v1.0.0 升级

GPT 直接使用酒馆当前保存的连接。**不用在扩展里添加密钥**。酒馆内置聊天补全路由固定追加 `/chat/completions`，因此 GPT 的 `/responses` 由随包提供的服务端插件发送。它和酒馆运行在同一个进程。只用 Claude 或 DeepSeek 可以跳过本节。

1. 更新扩展后关闭酒馆。找到含 `manifest.json` 的 `ST-PromptCache` 文件夹。默认个人安装位置为 `data/default-user/extensions/ST-PromptCache/`，全局安装位置为 `public/scripts/extensions/third-party/ST-PromptCache/`。
2. 确认酒馆根目录的 `plugins` 中只有可信插件。Windows 双击扩展文件夹中的 **`Install-GPT.cmd`** 并确认，其他平台在该文件夹运行 `node install-server.mjs --enable`。脚本备份并修改默认 `config.yaml` 中的 `enableServerPlugins`，将随附文件复制到 `plugins/st-prompt-cache.mjs`。如果尚未开启且发现其他插件，脚本会停止，避免一起启用未知代码。
3. 重启酒馆，刷新页面。在酒馆原有的「API 连接」里选好连接、密钥和 GPT 模型即可。后续切换密钥无需重装。若刚切换连接，请等设置保存后再生成。

手动安装时，将扩展里的 `server/st-prompt-cache.mjs` 复制到酒馆根目录的 `plugins/`，在实际使用的配置文件中设置 `enableServerPlugins: true`，重启酒馆。使用自定义配置路径或托管酒馆时请由服务器管理员操作。无需启用 `allowKeysExposure`。卸载时删除该服务端文件并重启，如没有其他服务端插件可将开关复原。

## 连接方式

| 模型 | 酒馆连接 | 建议 |
| --- | --- | --- |
| Claude | 聊天补全 → Claude | 开启系统提示词。使用兼容服务商时在酒馆的反向代理设置填其带 `/v1` 的根地址和密钥。 |
| GPT | 聊天补全 → 自定义、OpenAI 或 OpenRouter | 按上节安装一次服务端组件。选用酒馆已保存的连接，每次生成设置为 1 个回复。 |
| DeepSeek | 聊天补全 → 自定义或 DeepSeek | 使用原有酒馆连接。服务商自动复用相同前缀。 |

**GPT 使用 Responses API。** 在上述连接中，名称以 `gpt` 开头的模型，包括 `openai/gpt-…`，会使用当前连接的 `/responses` 端点。请确认上游支持此端点。未安装服务端插件时会明确提示，不会改发聊天补全或尝试旧版域名密钥。

### GPT 长对话

- 默认按会话发送稳定的缓存键。GPT-5 及以上把开头第一条 system 消息按 developer 发送，可在「缓存设置」中关闭。正文和消息顺序保持一致。
- 对会给最新发言添加临时模板的预设，可以勾选 **保留 GPT 近期消息格式**。只在会话追加且原消息未编辑时复用已发送的近期格式。最多保留 8 轮，可能让旧的临时指令继续出现，因此默认关闭。动态世界书、会变化的指令或依靠历史重写的预设请先确认效果。
- 显式 GPT 断点默认关闭。仅在上游明确支持时开启。测试所用 `gpt-6.2-sol` 会拒绝这个字段，保持关闭即可。
- 从 Chat Completions 迁移时，检查连接的「附加参数」。遇到 YAML 错误请先移除错误行。使用酒馆的密钥选择器或托管连接的鉴权设置。附加请求头 YAML 不会透传给 GPT。

### Claude 缓存断点

默认「稳定前缀」在最终消息中保留系统开头、上一轮仍然匹配的边界及较近的稳定文本块，最多 4 个断点。默认跳过最近一条助手回复，避免刚生成的消息在下一轮被重新格式化。也可切换到原项目的单锚点或滚动锚点。

| 手动标记 | 选择「按手动标记指定时长」时 |
| --- | --- |
| `[[CACHE_BREAK]]` | 1 小时 |
| `[[CACHE_BREAK_SHORT]]` | 5 分钟 |

在稳定内容之后放置标记。长缓存应排在短缓存之前。1 小时写入可能更贵。遇到已有缓存控制时优先保留调用方的设置。Claude 原生文本路径和自定义兼容路径对断点的支持不同，部分中转服务会忽略自定义 Chat Completions 中的断点。

### 固定随机

默认开启。对当前聊天补全预设中的 `{{random::红::蓝}}` 和 `{{roll::1d6}}` 固定随机选择，支持嵌套参数、逗号列表和多个位置。动态参数每次照常求值。`{{pick}}` 保持酒馆自身的规则。切换会话使用独立的种子，「重新抽取本会话」仅影响当前会话。需要新版宏引擎。

### 读懂面板

**缓存命中率**来自服务商的 usage，计算方式为缓存读取 tokens 除以总输入 tokens。**相同前缀占比**比较连续两次请求中从头开始完全一致的消息，按字符计算。两者可能相差很大。界面中的 # 编号按本次请求的消息顺序计数，第一条是 #1。

| v1.0.0 原生酒馆 5 轮样本 | 前 5 轮合计 | 第 2 至 5 轮合计 |
| --- | ---: | ---: |
| Claude Haiku 5.5，原生分块 | 77.17% | 96.19% |
| DeepSeek Flash，自定义 | 96.69% | 95.90% |
| GPT-6.2 Sol，Responses 默认设置 | 28.31% | 35.31% |
| GPT-6.2 Sol，额外开启近期格式保留 | 74.58% | 92.96% |

同一份长对话从相同快照开始。DeepSeek 首轮命中了上游已有缓存。每组回复由模型实时生成，长度和服务商路由会波动，数字只代表本次样本。详见[逐轮数据与条件](docs/benchmark.md)。

## 开发

运行时只依赖酒馆自带的模块。开发测试使用 Node.js 20.6+，在仓库根目录运行 `npm test`，不会调用在线模型。验证环境使用 Node.js 24。

由 [ST-ClaudeCacheGateway-Continued](https://github.com/Hiyashinw/ST-ClaudeCacheGateway-Continued) 的缓存策略模块移植，保留 [ST-ClaudeCacheGateway](https://github.com/shanye5593/ST-ClaudeCacheGateway) 的原作者署名与 MIT 许可。原有网关程序、控制台和配置文件可以独立保留。

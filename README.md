# OpenCode Go 实时模型目录

这是给 DeepSeek Harness（DSH）用的宿主插件。它把 `opencode-go` 的模型选择器同步到 OpenCode Go 的公开实时目录，避免继续显示 DSH 自带的旧模型。

## 做什么

- DSH 启动并加载插件后立即抓取一次 `https://opencode.ai/inference/go/v1/models`，之后每 **30 分钟**检查一次。
- 用实时返回的名称、上下文窗口、最大输出、输入模态、推理能力和定价更新 `opencode-go`。
- 新模型会出现在原来的 **OpenCode Go** 分组里，不需要改默认模型，也不需要手动填模型 ID。
- 只收录 `type: "chat"` 的聊天模型；embedding 和 decision 模型不会混进聊天选择器。
- 同一族的新模型沿用相邻旧模型已经验证过的 wire compatibility 和 reasoning 映射，例如 DeepSeek Flash Fast、Kimi K3.2、Muse Ember 1.1 和 SubQ Savant 1.5。
- 有些模型在上游标注“支持思考”但没有可调档位（如 MiMo、LongCat 等 always-on 模型）。DSH 要求声明了 reasoning 的模型至少提供一个可选档位，因此插件对这类模型交给 pi-ai 使用提供方默认行为，不在界面伪造 low/high 等档位。
- 上游目录不再提供的模型会从选择器中移除；如果抓取或校验失败，则**整体保留上一次可用列表**，不会用半截数据覆盖。失败后 60 秒重试。

## 安装与使用

### 从 GitHub 安装

在 DSH 的 **插件管理 → 安装插件** 中填入：

```text
github:NineStars-98/dsh-opencode-go-live-catalog
```

也可以先克隆仓库，再在 **插件管理 → 添加本地插件** 选择克隆下来的目录。安装成功并启用后无需其他操作，模型选择器会刷新。

```powershell
git clone https://github.com/NineStars-98/dsh-opencode-go-live-catalog.git
```

这个插件自己的配置行就是标准 pi-ai 提供方配置，因此 **设置 → 模型 → OpenCode Go** 仍可正常管理显示名、API Key 引用等。凭据仍从 `OPENCODE_GO_API_KEY` 解析。公开模型目录不需要密钥，插件只向该公开端点发送 `GET`、`Accept` 和插件 User-Agent，**不会把 API Key、Cookie、会话或提示词发送过去**。

通常不需要改配置。若在本插件行的 `models` 中手工写入**非空**模型数组，则视为明确要求固定列表：插件只注册这份列表，不再自动扩充它。保持 `models` 为空或省略即可使用实时模式。

## 更新与恢复

- 实时刷新只作用于当前 DSH 进程的内存目录，不会改写 DSH 安装包，也不会改写你的 `cordis.patch.yml`。
- 禁用或卸载插件时会注销自己的提供方行并恢复进程启动时的原生 pi-ai 目录；重启后原生目录也会恢复，再由已启用的插件重新同步。
- 日志前缀为 `[opencode-go-live-catalog]`。刷新成功会列出新增、移除、改名和协议数量；失败会写明原因并注明保留旧列表。
- 诊断快照写在 `%DSH_HOME%\logs\opencode-go-live-catalog-status.json`（通常为 `C:\Users\<你>\.dsh\logs\...`）。里面的 `state` 为 `ok` 表示最近一次刷新成功；`verification.uiCatalog` 是从 DSH 实际模型目录读回的结果，可用来核对模型选择器使用的数据。该文件不含 API Key。

## 兼容性与边界

- 从 `1.0.1` 起兼容范围为 `engines.dsh: "^0.4.0-rc.1"`；已在 DSH `0.4.0-rc.1`（内置 pi-ai `1.11.0`）上编写和验证。
- DSH 的 pi-ai 适配器当前适合静态目录；本插件通过其 `ctx.piAiProviders` 注册行，并同步当前安装中 pi-ai 使用的内存模型表，以支持同一提供方下不同模型使用不同协议（OpenAI Chat Completions、OpenAI Responses、Anthropic Messages、Google Generative AI）。
- 该内存模型表属于 DSH/pi-ai 安装内部结构，而非长期稳定的第三方 API。DSH 大版本升级后若结构变化，刷新会失败并保留原列表，日志会说明错误；需要重新适配时再更新插件。
- OpenCode 的目录端点是公开但未承诺永久冻结的接口。插件对返回结构、数量、重复 ID、端点域名做了校验；接口变更导致无法安全解析时选择不更新，而不是猜模型能力。
- OpenCode Go 的实时目录仍包含 DSH 不支持的新协议或非聊天类型时，这些条目会被跳过并在日志中列出；当前所有返回的聊天模型都受支持。

## 开发与验证

仓库带有不依赖 DSH 进程的单元测试，覆盖实时目录到 pi-ai 模型的映射、协议兼容性、模型增删、异常响应拒绝、超时和回滚：

```powershell
node test/catalog.test.mjs
```

## 许可

[MIT](LICENSE) © 2026 NineStars-98

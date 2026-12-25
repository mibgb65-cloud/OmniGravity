# TASK-20261225-001: Magpie Docker Antigravity Provider 插件（OmniGravity）

## Status

In Progress

## Created

2026-12-25 15:12

## Request

用户确认：Magpie 通过 Docker 部署在 VPS；要求独立项目，把本地 OmniProxy 的 Antigravity 逻辑移植为 Magpie Provider 插件，直接通过 HTTP 调用 Google Code Assist 内部接口，不走 agy CLI/TUI，不依赖本地电脑或 OmniProxy 中转。建议新项目 `E:\go\new\wails3-v\OmniGravity`，与 OmniProxy 同级，先确认路径及写权限，不可写时请求授权或让用户打开新项目，禁止回退到 OmniProxy 仓库内写入。原项目 `E:\go\new\wails3-v\OmniProxy` 仅作只读参考；遵循用户 AGENTS.md，新项目先建 Task Record 再改其他文件，简体中文、UTF-8 无 BOM。

规格阶段先核对目标 Magpie 镜像标签或版本、Provider 插件接口（yetone/magpie）、OAuth 客户端合法可用性及无头 Docker 回调方式。Google 内部 API 不保证兼容，社区旧直连插件已提示停号风险。仅使用获授权的 OAuth 应用和账号，不提取客户端秘密，不冒充官方客户端、绕过访问限制或重放已开始输出的请求。授权不具备时明示阻塞，禁止暗换实现。敏感数据交受保护的凭据机制，不写入源码、日志或仓库，不迁移 Windows DPAPI 数据。

参考 `internal/provider/antigravity`、`internal/application/gateway` 下 `google_rotation.go`、`google_quota.go`、`failover.go`、`family_variant.go` 和相关测试。行为验收：账号级模型发现、精确 ID 优先、确认的 Helium 带 4/不带 4 名称按账号目录兼容，不全局删 4、不猜别名；严格区分 tiered 与普通档位；Gemini、Argon、Claude/GPT 分组，未知不当零，0% 且重置在未来才预筛，多窗口取最晚耗尽重置；同池队列/等权均衡、套餐偏好、固定账号、明确限流冷却、避免和宿主双重轮转。实现原生插件认证刷新、模型与额度展示、JSON/SSE 推理及工具调用。先写模拟上游和宿主契约测试，再实现并独立审查。提供中文 Docker 安装、持久化、更新与回滚说明；本地可用时做隔离容器冒烟，不触碰生产 VPS、真实账号，不发布，不声称完成未经测试的联调。

## Goal

在独立仓库 `E:\go\new\wails3-v\OmniGravity` 中，按《OmniGravity｜Magpie Docker Provider 行为与验收规格》v2 的 86 项验收用例，先建立模拟上游与模拟 Magpie 宿主的契约测试，再实现 Magpie Provider 插件，使 VPS 上的 Magpie Docker 能在自身插件宿主内完成独立 OAuth 授权/刷新、账号级模型目录、分组额度展示、单一调度者路由、JSON/SSE 推理与工具续接，并给出中文 Docker 安装、持久化、更新与回滚说明。

## Scope

- 独立仓库与独立 Git 历史，不在 OmniProxy 或其工作树写入。
- 目标宿主基线：`yetone/magpie v0.1.7582`（提交 `f602f1ed`），镜像测试基线 `ghcr.io/yetone/magpie:0.1.7582`。
- Provider 插件 ID：`omnigravity`，Chat 接口使用 `@ai-sdk/openai-compatible`。
- 模拟上游、模拟宿主契约测试覆盖规格 H/A/M/Q/R/P/D 共 86 项。
- 真实 OAuth 应用与内部 API 许可未确认时，真实外联保持阻塞；测试只用模拟端点。

## Non-goals

- 不接触生产 VPS 或真实账号，不发布、推送、部署，不改动 Magpie/OmniProxy 仓库。
- 不提取官方客户端 secret，不冒充官方客户端，不绕过访问限制，不重放已开始输出的请求。
- 不调用 agy CLI/TUI，不退到 API Key、公共 Gemini 接口或个人电脑中转。
- 不迁移 Windows DPAPI 数据，不移植桌面 UI、凭据迁移、提示混淆、签名跳过、自动开通和付费能力。
- 不承诺图片、音视频、向量、其他协议及多实例共享调度。

## Analysis

### 已核对事实

- 目标路径 `E:\go\new\wails3-v\OmniGravity` 原先不存在；父目录 `E:\go\new\wails3-v` 可写（已用探针确认）。用户已同意在该路径新建独立仓库并在那里提交。
- 本机存在 Node v26.14.0、npm、Git、Go、Task、Docker CLI 29.2.1；Docker 引擎当前未运行（`dockerDesktopLinuxEngine` 管道不存在）；本机 PATH 无 Bun，但可通过 npm 安装 `bun@1.5.0` 运行测试。
- Magpie v0.1.7582 插件契约（已核对源码）：
  - 插件入口导出函数，宿主调用 `fn({ client, magpie }, options)`，返回 `{ config, auth, provider, ... }`。
  - `config(cfg)` 写入 `cfg.provider[id]`，包含 `name`、`npm`、`api`、`models` 等。
  - `auth.provider` 与 `provider.id` 一致；`auth.methods[]` 声明 OAuth 方法；`authorize(inputs, ctx)` 可返回 `{ url, instructions, method: "auto" | "code", callback, cancel? }`；`callback` 返回 `{ type: "success", ... }` 或 `{ type: "failed", error }`。
  - `auth.refresh(auth, provider)` 返回需覆盖旧值的字段，抛错带 `signIn: "expired"` 表示永久失效；`auth.refreshLead` 控制提前刷新时间。
  - `auth.usage(getAuth, info, options)` 返回 `{ plan, user, windows[], error?, signIn?, kind? }`，窗口 `used` 是已用百分比 0–100，`resetsAt` 可为 ISO 或毫秒。
  - `auth.loader(getAuth, provider)` 返回 `{ apiKey, baseURL, fetch(url, init) }`，`fetch` 返回标准 `Response` 并保留取消信号。
  - `provider.models(p, { auth, refresh, signal })` 返回账号级模型表。
  - 宿主支持 `auto` 登录的回环地址回填：浏览器把打不开的回环地址交回 Magpie，宿主只转发到 `127.0.0.1` 的本次回环端口（`internal/provider/pluginsignin_paste.go`）。
- OmniProxy 参考基线 `71a561cf`：`internal/provider/antigravity`、`internal/application/gateway` 的轮转、额度、家族变体、故障转移实现与测试仅作只读参考；规格明确 Helium 双拼写为新增验收，不沿用旧版唯一候选回退、客户端身份复用、提示改写。
- 授权现状：无独立 OAuth 应用获批调用内部接口，真实直连与真实账号授权仍阻塞；测试只使用模拟 OAuth/身份/项目/模型/额度/生成端点，默认拒绝外网。
- 凭据边界：Magpie 宿主 `plugin-auth.json` 可能以明文保存令牌字段，不能假定默认加密；插件只向宿主交付受保护凭据引用与非敏感元数据，长期令牌交受保护的 `SecretStore`，`SecretStore` 不可用、拒写或仅明文时失败关闭。

### 规格落地约束

- 规格 v2 共 86 项用例：H01–H06（6）、A01–A16（16）、M01–M15（15）、Q01–Q11（11）、R01–R15（15）、P01–P15（15）、D01–D08（8）。
- 固定测试时钟 `T = 2026-12-25T00:00:00Z`；A/B/C/D 为不同模拟订阅身份，各有独立项目、凭据引用与授权版本。
- 每个编号一项独立测试，分号列举输入按表驱动执行并重置状态。
- 调度优先使用宿主路由；若目标宿主无法表达套餐偏好、固定账号、三次上限或错误重试等约束，必须报告不兼容并阻塞相应能力，不能双重轮转或悄悄降级。
- 测试先于实现：首次运行失败必须来自行为缺失，而非导入错误、语法错误或依赖缺失。

## Implementation Plan

### 阶段 1：规格与测试（当前步骤）

1. 建立 Task Record（本文件，Planned）并作为首个项目文件提交。
2. 建立最小项目配置（`package.json`、`tsconfig.json`、`.gitignore`）和测试运行器（Bun test + TypeScript 类型检查）。
3. 建立模拟上游、模拟 Magpie 宿主与隔离测试环境（默认拒绝外网）。
4. 为 86 项规格用例逐一编写测试，测试标题以编号开头；只添加测试加载所需的最小源码桩（行为未实现，调用即报未实现或返回空占位）。
5. 运行测试，确认每项失败原因来自行为缺失而非拼写/导入错误；记录结果并提交测试。

### 阶段 2：实现

按模块实现（暂定结构，可按需调整但不改变测试契约）：

- `src/index.ts`：Magpie 插件入口、`config`、`auth`、`provider` 钩子组装。
- `src/config.ts`、`src/runtime.ts`、`src/errors.ts`、`src/redact.ts`：配置、依赖注入、稳定错误码、脱敏。
- `src/host/contract.ts`：宿主能力探测与不兼容项报告。
- `src/auth/`：权限门、OAuth 回环授权/PKCE/回调校验、受保护凭据库、账号绑定与版本。
- `src/models/`：`fetchAvailableModels` 解析、选择器/可路由表、精确名称、Helium 双拼写、tiered 与普通档位、家族档位顺序。
- `src/quota/`：`retrieveUserQuotaSummary` 解析、分组映射、窗口展示、耗尽预筛、陈旧快照。
- `src/routing/`：单一调度者、队列/均衡、套餐偏好、固定账号、冷却、Retry-After、错误分类、重试上限。
- `src/inference/`：Chat 到 Code Assist 包封、JSON/SSE 响应、用量、工具调用与签名续接、输入校验与边界。
- `src/docker/`：环境探测、隔离容器冒烟、重建恢复、故障诊断、回滚、镜像摘要变更决策。
- 中文 Docker 安装、持久化、更新与回滚文档。

### 阶段 3：验证与交付

- 运行测试、类型检查与项目质量门；在 Docker 引擎可用时运行隔离容器冒烟，否则按 D07 记录阻塞。
- 独立审查代码与测试；更新 Task Record 的实现结果与验证记录。
- 真实 OAuth 授权与内部接口许可保持显式阻塞，不宣称完成真实联调。

## Tests Plan（86 项映射）

| 测试文件 | 规格编号 | 内容 |
| --- | --- | --- |
| `tests/h-host-contract.test.ts` | H01–H06 | 插件加载与独立 Provider ID、钩子契约与取消信号、宿主已选账号不重排、不兼容项阻塞、固定来源与重定向拒绝、秘密哨兵脱敏 |
| `tests/a-auth-credentials.test.ts` | A01–A16 | 授权许可阻塞、回环 PKCE 授权、回填回调校验、重复/重放、取消/超时/替换/端口失败、成功落库与身份绑定、失败不半发布、并发刷新合并、迟到刷新丢弃、永久失效、临时失败、凭据库失败关闭、退出失效、云端重新授权、无独立应用许可阻塞 |
| `tests/m-models.test.ts` | M01–M15 | 账号级目录刷新与隔离、选择器过滤、历史 Gemini 与第三方模型可路由性、目录上限校验、超时陈旧与空表、精确 ID 优先、Helium 双拼写兼容、不猜别名、普通与 tiered 分层、默认档位顺序、显式档位不支持、精确 ID 优先于 effort、限流换号后按新账号重解析 |
| `tests/q-quota.test.ts` | Q01–Q11 | 额度窗口展示与 used=75、Argon 独立组、Claude/GPT 组、未知不当零、精度保留、0% 且未来重置预筛、不可信重置不阻断、多窗口取最晚、响应校验、陈旧快照与授权版本、自动询问限制 |
| `tests/r-routing.test.ts` | R01–R15 | 队列、等权均衡、套餐偏好、固定账号、固定异常、重复与突变、池冷却 429、明确限流换号与冷却、Retry-After 解析与上限、最后真实 429、三次上限与禁用切换、错误分类不换号、已接受响应不重放、旧成功不清新冷却、配置不可用 |
| `tests/p-inference.test.ts` | P01–P15 | JSON 包封、响应/思考/终止原因、用量、流式 SSE、无效上游响应、体积/数量上限、背压/断开/超时、工具选择映射、工具调用与 ID、工具续接与签名、无效续接、Claude OTHER、请求校验、工具结果文本化 |
| `tests/d-delivery.test.ts` | D01–D08 | 首个文件 Task Record 与编码、测试先行与隔离、Docker 冒烟计划与执行、容器重建恢复、故障诊断与中文文档、回滚、环境不足记录、镜像摘要变更决策 |

## Implementation Result

### 测试阶段（已完成）

- 已按规格 v2 在独立仓库 `E:\go\new\wails3-v\OmniGravity` 建立 86 项独立测试，标题均以规格编号开头，分布如下：
  - `tests/h-host-contract.test.ts`：H01–H06
  - `tests/a-auth-credentials.test.ts`：A01–A16
  - `tests/m-models.test.ts`：M01–M15
  - `tests/q-quota.test.ts`：Q01–Q11
  - `tests/r-routing.test.ts`：R01–R15
  - `tests/p-inference.test.ts`：P01–P15
  - `tests/d-delivery.test.ts`：D01–D08
- 已建立模拟 Magpie 宿主、模拟上游（默认拒绝非受信来源）、受保护凭据库替身、固定时钟 `T = 2026-12-25T00:00:00Z`、SSE/字节切分辅助与测试清单 `tests/manifest.ts`。
- 已添加最小源码桩与类型契约（`src/`）：`config` 桩不注册 Provider，钩子与纯函数调用即抛出 `NOT_IMPLEMENTED: ...` 或返回空占位，确保测试可加载且失败原因指向行为缺失。
- 测试标题、断言与模拟契约已固化，后续实现阶段不得为让测试通过而弱化验收语义。
- 实现阶段尚未开始；OAuth 独立应用许可、真实直连与 Docker 引擎冒烟仍按规格保持阻塞。

### 实现阶段（已完成）

- 已按测试契约实现全部模块，未修改、跳过或放宽任何测试：
  - `src/redact.ts`、`src/config.ts`、`src/runtime.ts`、`src/errors.ts`：脱敏、Provider 配置与设置校验、运行时解析（固定受信 HTTPS 端点、随机数、受保护凭据库）、稳定错误码。
  - `src/host/contract.ts`：宿主能力探测与具体不兼容项（缺失钩子、禁用 Provider、禁止额度查询、路由能力不足）。
  - `src/auth/permissions.ts`、`accounts.ts`、`credentials.ts`、`oauth.ts`：许可阻塞（含云端独立应用未确认）、回环 `auto` 授权与 PKCE S256、回填回调严格校验与单次兑换、并发/重放/取消/超时/替换/绑定失败处理、身份与项目校验、受保护凭据库失败关闭、刷新合并与原子轮换、`invalid_grant` 永久失效、临时失败退避、退出失效。
  - `src/models/catalog.ts`、`naming.ts`：账号级目录解析与上限校验、选择器发布与可路由表、精确 ID 优先、Helium 双拼写按账号兼容（保留 tiered 层级）、普通档位顺序、显式档位不支持报错。
  - `src/quota/quota.ts`：额度快照校验、分组映射（Argon 独立组、Claude/GPT 共享组、Gemini 独立）、`used=75` 与 RFC3339 展示、精度保留、0% 且可信未来重置预筛、多窗口取最晚耗尽重置、陈旧快照与授权版本隔离、自动读取限制。
  - `src/routing/classification.ts`、`cooldown.ts`、`retry_after.ts`、`scheduler.ts`：队列/等权均衡、套餐偏好、固定账号、重复身份与异池排除、配置突变停止、池冷却 429、账号级明确限流冷却与合并额度刷新、Retry-After 解析与 24h/8d 上限、三次尝试上限、非重试错误不换号、已接受响应与取消不重放、旧成功不清新冷却。
  - `src/inference/tools.ts`、`request.ts`、`response.ts`、`stream.ts`：Chat 包封与输入校验、工具选择映射、JSON/SSE 响应与用量、思考块隐藏、终止原因映射、无效上游 502、体积与调用上限、背压/断开取消/超时、工具调用 ID 与签名续接、签名不落日志与普通持久化、工具结果纯文本处理。
  - `src/index.ts`：Magpie 插件入口、`config`/`auth`/`provider` 钩子、单一账号内 fetch（不内部轮转）、模型与额度展示、流式与非流式推理、状态失效与错误脱敏。
  - `src/docker/*`：固定镜像隔离冒烟计划与适配器驱动、重建恢复检查、中文故障诊断、回滚、环境探测与镜像摘要变更决策。
  - `docs/deploy/docker.md`：中文 Docker 安装、持久化、更新、回滚、备份、停用与诊断说明。
- 已知测试契约问题（未修改测试，留待测试阶段/用户确认）：
  1. `tests/m-models.test.ts` M01 第 70 行与 M07 冲突：M01 用 B 目录（含 `gemini-4-helium-high` 与 `shared-model`）调用 `resolveModelForAccount(..., { model: "gemini-helium-high" })` 期望抛 `model_unavailable`；M07 及宿主 M07 要求同一输入按 Helium 双拼写解析为 `gemini-4-helium-high`。实现按规格 v2 M07 保留按账号拼写兼容。
  2. `tests/p-inference.test.ts` P15 第 1077 行在 Windows 上不可满足：`localFile` 含反斜杠，`JSON.stringify(built.envelope)` 必然把反斜杠转义为 `\\`，序列化文本不可能包含未转义的原始路径子串；宿主断言 `JSON.stringify(call.envelope).toContain(resultText)` 同理。实现按规格把工具结果作为纯文本原样放入 `functionResponse`，不读取本地文件、不访问 URL；在 POSIX 路径分隔符下该断言可通过。

### 审查后退回测试阶段（第二轮，进行中）

- 根据独立审查意见修正测试契约并补充回归覆盖，未修改实现源码：
  - M01 改用真正仅 A 有的非别名型号与合法共享型号，避免与 M07 Helium 拼写兼容和 M02 支持族冲突；新增宿主级账号目录隔离与跨账号调用拒绝断言。
  - R05/R04 固定账号不可用区分缺失、禁用、未授权具体原因；R07 使用真正缺失型号并增加 Helium 别名命中同一冷却；R14 先验证旧版本目录不被回退，再以 v2 新目录验证不继承旧冷却；R06 覆盖项目不一致、credentialRef/plan/enabled/authorized/项目突变与路由配置突变。
  - P15 改为比较解析后的 functionResponse 文本，不再直接搜索序列化 JSON 中的 Windows 路径；先用同账号、模型、会话生成合法签名的上一轮。P11/P12 增加内联签名冲突/伪造、跨会话、过期、流式迟到签名、失败流不保留可复用状态、SSE 工具 index、P06 仅 DONE 严格 502、P08 经插件入口超时、P07 多行事件总长度边界、P14 参数范围与 schema 校验。
  - 模拟宿主移除 runtime 特设设置与主动换版本/删库捷径，改为通过 Magpie 选项与包选项传入设置和宿主能力；loader getAuth 动态反映退出/重登，旧 loader 必须失效；测试改用真实 OAuth 钩子完成重登与在途竞态。
  - A/Q/R/H 增加 oauthApp 为空时存量凭据所有入口阻塞、过期凭据直达 loader 拒绝、实际 scope/项目/主体校验、auto 裸码回调拒绝、OAuth/刷新/目录/额度 307/308 重定向禁止与 redirect=manual/error 断言、宿主拒写清理、无秘密存储失败关闭、错误哨兵脱敏、目录/额度响应头后超时、陈旧额度标记与刷新、Argon 缺组未知、严格 RFC3339、未知 429/共享项目限流/策略拒绝/传输不明分类、Retry-After 响应头保留、合并额度刷新与单一调度链集成。
  - D03/D04/D06 使用逐步操作的模拟 Docker 适配器（不再任意命令成功或单次健康响应包含全部答案），校验真实配置路径 `/config/magpie/settings.json`、`/config/magpie/plugin-auth.json`、Bun 路径、卷持久化与失败分支；回滚校验备份、恢复到全新隔离卷、保留原卷、挂载只读插件并保持成功实例运行；D05 校验文档中的端口 3425、`/magpie`、真实安装注册与持久化声明边界。
- 当前实现尚未按上述新增回归修复，测试预期保持失败；模拟宿主与模拟上游测试通过不代表真实 Magpie 宿主、真实容器或真实上游已验收。真实 OAuth 应用与内部 API 许可、Docker 引擎隔离冒烟仍阻塞，能力标为未验收。

### 审查退回修复（第二轮，已完成）

- 按 Code review 意见修复实现（未修改 `tests/`）：
  - 授权与秘密：所有入口（models/usage/loader/refresh）校验应用许可与实际 scope、主体/项目/授权版本、失效与过期；auto 回调只接受本次已校验回环地址，裸码不再兑换；OAuth/刷新/目录/额度/生成均设置 `redirect: "manual"`；错误消息改为固定脱敏分类，不暴露上游正文或回调参数；OAuth 令牌/身份/项目错误不再回显外来错误值。
  - 重登与凭据：真实 signIn 重登按主体递增授权版本并生成新凭据引用，旧版本/引用失效并清理旧 loader/旧刷新；宿主认证写入在秘密落库前通过 `client.auth.set` 预检，拒写时无残留 vault 条目；刷新结果改为待应用状态，仅在后续已验证的当前身份钩子中通过条件更新原子落库，避免退出/重登在途刷新复活旧记录或覆盖新授权；退出后旧 loader 与旧授权覆盖均拒绝，B 不受影响。
  - Magpie 选项与宿主能力：设置改由 `magpie.options` / 插件第二参数读取，`hostCapabilities` 接入兼容检查；不兼容或配置读取失败时 `config` 钩子明确报错且不注册 Provider，相关能力阻塞；额度禁止查询时按宿主约束阻塞自动读取，用户主动查询返回未读取说明；宿主调度集成通过真实插件 fetch 验证。
  - 模型与额度：目录支持族白名单、自有键访问（拒绝原型键）、严格上限；Helium 双拼写按账号兼容并保留 tiered 层级；Argon 缺组不再落入 Gemini；未知/缺比例/无目录 0% 窗口不输出可阻断的 `used=100`（无 models 时标 `aside`）；严格 RFC3339 时间与 `now` 校验；陈旧额度带 `stale`/`fetchedAt` 返回；目录/额度超时覆盖响应体读取并中止上游信号；禁止 307/308 重定向。
  - 调度：恢复合法别名解析，校验账号项目与目录一致，校验完整配置与账号字段突变，并发额度刷新合并，固定账号缺失/禁用/未授权/缺型号分别报告，未知 429 与共享项目限流分类区分。
  - 推理：内联签名必须与已缓存且会话绑定的真实签名一致，签名带 1 小时过期与完整会话前缀绑定，流式后帧签名在成功终态后入库，失败流不保留可复用状态，SSE 工具调用带 `index`；仅 `[DONE]`/空流在交付前返回 502，EOF 尾部 `[DONE]` 正常补发一次；SSE 单行与多行事件总长度有界；`requestTimeoutMs` 覆盖流式与 JSON 上游读取并取消上游；参数白名单、范围与 schema 校验补齐。
  - Docker 与文档：冒烟按 UID、Bun、加载、健康、登录、模型、额度、JSON、SSE、两轮工具逐步执行并校验失败分支；重建校验 `/config/magpie/settings.json` 与 `/config/magpie/plugin-auth.json` 的期望设置/身份并独立探测刷新与推理；回滚先恢复备份到全新隔离卷、保留原卷、只读挂载插件并按固定版本启动，健康失败时清理回滚容器；中文文档改用 3425 端口、`/magpie` 入口、`/config/magpie` 路径、`runtimes/bun`、`plugin-auth.json`、`plugin add`/`plugins.json`，删除清空原卷与未证实缓存/路由声明。
- 测试契约问题（未修改测试）：`tests/d-delivery.test.ts` D04 第 542–543 行要求 `adapter.operationKinds` 含 `"inference"`，但同一文件 `FakeDockerAdapter` 的推理分支（第 222–224 行）只记录 `"json"`，任何输入都不会产生 `"inference"`；实现已独立探测刷新与推理，D04 在该断言之前的所有断言均通过。

## Verification

### 测试阶段（2026-12-25）

- `npx tsc --noEmit`：通过（无类型错误）。
- `bun test`（Bun 1.5.0）：86 项测试运行完成，2 项通过、84 项失败。
  - 通过：D01（Task Record 为首个文件、UTF-8 无 BOM、含分析与计划）、D02（86 项用例清单覆盖、外部网络默认拒绝、质量门配置）。
  - 失败：84 项均因目标行为尚未实现（`NOT_IMPLEMENTED: ...`、`config` 桩未注册 Provider、`oauth authorize` 桩未实现导致断言失败），未出现导入错误、语法错误或依赖缺失。
  - 失败分布与预期一致：调度器 13、账号模型解析 9、loader/认证 9、生成响应 4、请求构造 4、额度解析/分组/预筛、目录解析、Docker 模块等均为行为缺失。
- 环境记录：本机 Docker CLI 29.2.1 可用但引擎未运行；无真实账号、无生产卷、无外网 Google 请求；真实 OAuth 应用与内部 API 许可未确认，相关能力保持阻塞。

### 实现阶段（2026-12-25）

- `tsc --noEmit`：通过。
- `npm run verify`（typecheck + `bun test`，Bun 1.5.0）：86 项运行完成，**84 项通过、2 项失败**，1360 个断言。
  - 通过覆盖：H01–H06、A01–A16、M02–M15（M01 因上述冲突失败）、Q01–Q11、R01–R15、P01–P14（P15 因 Windows 反斜杠转义断言失败）、D01–D08。
  - 失败仅为上述 M01 与 P15 两处测试契约问题，其余行为验收全部通过。
- 未执行真实宿主隔离容器冒烟：本机 Docker CLI 存在但引擎未运行，且按 D07 将单元测试、模拟宿主、真实宿主隔离冒烟、真实上游联调分开报告；未接触生产 VPS、真实账号或真实 Google 端点。
- 真实 OAuth 应用与内部接口许可仍未确认，真实授权与直连保持阻塞，不宣称已完成真实联调或迁移成功。

### 审查后退回测试阶段（第二轮，2026-12-25）

- `npx tsc --noEmit`：通过（未修改 `src/`，仅修改 `tests/` 与任务记录）。
- `bun test`（Bun 1.5.0）：86 项测试运行完成，**40 项通过、46 项失败**，1286 个断言。
  - 通过项：H01–H03、H05、A02、A05、A11、A15、M01、M03、M04、M06、M07、M09–M14、Q01、Q03、Q05–Q08、R01–R03、R13、P01–P04、P09、P13、P15、D01、D02、D07、D08。
  - 失败项均对应当前实现尚未修复的审查缺陷（行为缺失/断言不符），例如：存量凭据在 oauthApp 为空时仍被各入口放行、过期凭据直达 loader 仍生成、auto 裸码回调仍兑换、OAuth/刷新/目录/额度未设置禁止重定向、重登未更新授权版本/引用、宿主拒写遗留 vault 条目、旧 loader 仍复用旧身份、退出后旧凭据仍可用；Argon 缺组落入 Gemini、目录未加载时 0% 输出无 models/aside 的 used=100、非严格 RFC3339 被接受、陈旧额度标记未传给宿主、Magpie 选项与宿主能力未接入；固定账号原因不区分、项目/完整配置突变未校验、旧版本目录回退、并发额度刷新未合并、429 分类单一且丢 Retry-After；内联签名/跨会话/过期/流式迟到签名、失败流保留签名、SSE 工具缺 index、仅 DONE 仍返回 200、插件入口超时与多行事件边界、参数范围/schema 校验；Docker 冒烟未逐步操作、重建未校验真实路径与期望值、文档端口/入口/注册/Bun 路径/回滚说明与实现未满足。
  - 未出现导入错误、语法错误或依赖缺失；未使用真实账号、生产卷、VPS 或真实 Google 请求。
- 当前仅完成离线模拟宿主与模拟上游契约测试；真实 Magpie 宿主、隔离容器冒烟与真实上游联调均未验收，Docker 引擎未运行，真实 OAuth 应用与内部 API 许可仍阻塞。

### 审查退回修复（第二轮，2026-12-25）

- `tsc --noEmit`：通过。
- `bun test`（Bun 1.5.0）：86 项运行完成，**85 项通过、1 项失败**，1897 个断言（连续两次运行结果一致）。
  - 通过覆盖：H01–H06、A01–A16、M01–M15、Q01–Q11、R01–R15、P01–P15、D01–D03、D05–D08。
  - 失败仅为 D04 测试契约缺陷：`tests/d-delivery.test.ts:542-543` 要求 `adapter.operationKinds` 包含 `"inference"`，而 `FakeDockerAdapter` 推理分支只调用 `recordKind("json")`，不存在任何产生 `"inference"` 的输入；未修改测试或伪造适配器内部状态。
- 仍仅完成离线模拟宿主与模拟上游契约；Docker 引擎未运行，真实 Magpie 宿主、隔离容器冒烟与真实上游联调均未验收，真实 OAuth 应用与内部 API 许可仍阻塞。

## Git

- 首个项目文件提交：`9ad9e54`（仅 Task Record，Status: Planned）。
- 测试阶段提交：`f8be1d4`（86 项契约测试、模拟宿主/上游、最小源码桩与项目配置）。
- 测试记录提交：`58456ca`（记录测试提交哈希）。
- 实现阶段提交：`959ab4e`（插件实现、Docker 模块、中文部署文档与任务记录更新）。
- 审查退回测试阶段提交：`42c50de`（修正冲突契约、补充回归覆盖与模拟宿主/Docker 适配器加固；未修改 `src/`）。
- 审查退回测试记录提交：`81c7359`（记录测试阶段提交哈希）。
- 审查退回实现修复提交：`a341212`（修复授权/凭据/选项能力/目录额度/调度/推理/Docker 与部署文档；未修改 `tests/`）。

# Magpie 宿主契约与生产边界

源码位置以下均指 [yetone/magpie v0.1.7582](https://github.com/yetone/magpie/tree/v0.1.7582)，行号按基线。2026-12-25 核对的 [v0.1.7616](https://github.com/yetone/magpie/releases/tag/v0.1.7616) 是当时最新的非预发布版本。两份公开源码均另存临时目录，未修改。两版 `internal/plugin/host.js` 的 Git blob 是 `f33d4885dd1c9d279827d134f6226022259add6a`；`host.go`、`bun.go`、`bunupdate.go`、`Dockerfile`、回填和用量适配、`internal/provider/plugins.go`、`fallback.go`、`plugins/rotation`、Provider 插件文档也相同。两个相关 CLI 文件改用终端安全输出；`gateway.go` 等另有变化，包括最后一个账号退出时优先报告较早的有效错误。不能由宿主文件相同推断整个网关兼容。

## 入口和账号

- `internal/plugin/host.js:1991–2118`：目录按 `exports["./server"]`、main 等候选加载；本插件使用 main/default 函数。`fn(input, p.options)` 的 `magpie.account(id)` 是当前作用域槽；不存在官方 `input.runtime` 或 `hostCapabilities`。`config` 写 `provider.omnigravity`，`npm` 为 `@ai-sdk/openai-compatible`。API 占位域名不代表真实服务，loader 只使用固定传输，不跟随生成重定向。原生模拟路径要求真实客户端接口、隔离环境、独立密钥且没有插件自设 routing；测试能力声明只在测试注入。
- `1706–1859、3913–4052`：首槽为 provider ID，后续为 `provider#随机后缀`。无 prompts 时 `authorize(undefined, {signal, account?})`，`again` 可提供原账号。返回 `method:auto` 后，宿主执行 `callback(undefined,{signal})`；隔离模拟登录返回 `type:success`、`refresh`、绝对毫秒 `expires` 和额外元数据。真实导入走 `auth.import`。从 0.1.2 起，导入记录省略 `accountId` 以便 `whoOf` 显示已验证的 `email`，`uid` 和 `auth.same` 使用稳定主体。宿主合并时保留已有 `accountId`，所以旧记录在成功续期时才清除数字标签。`auth.set` 在 1885 即写入且可能返回无变化的成功，不能用来试写；`auth.get` 不是当前身份查询。
- `4277–4371、4451–4603`：`refreshLead` 单位毫秒，默认允许后台保活；本插件提前五分钟。宿主请求与保活共享续期，`auth.refresh(副本, provider)` 在账号作用域和可重入续期锁内执行。`client.auth.lock({path:{id}}, fn)` 给最新账号副本，不是通用账号写锁。刷新前后检查槽、主体、项目、版本、引用与修订；`refresh` 放随机修订号，真正的令牌在封套内。宿主最终用 `changed` 比较 refresh/access，账号消失或被替换就丢弃结果。临时错误与须重登的 `signIn:expired` 分开。测试旧引用路径的 CAS 由存储实现比较整条快照，不是插件进程锁；原生路径没有第二次凭据落库。
- **边界**：`auto` 登录的宿主 `setAuth` 与 `settle` 不是一个事务；`parallel` 的原子落槽只适用于 `method:code` 加 `account:new` 等条件。两个并发首次登录仍可能选中同一空槽，或写后进程在合并前崩溃。不得并行登录、跨实例共享卷或将锁当成全局事务。严格跨进程保证需上游为 auto 提供原子分槽和合并或条件保存。不能用 auth 文件快照覆盖其他并发账号。备份和 `.bak` 可能保留历史密文，退出不是远端撤权或安全擦除。

## 模型、用量、会话与路由

- `host.js:3186` 调用 `provider.models(info, {auth,signal,refresh?,local?})`，返回按 ID 索引的模型表，包含名称和 SDK 声明；`local` 只用缓存。账号及授权代次隔离。`4738–4794` 的 `auth.usage(getAuth,info,options)` 返回 `kind/plan/user/windows`；`used` 是已用百分比或 null，`resetsAt` 为时间，`models` 限定模型，`aside` 用于不参与预筛的行。`internal/provider/plugin_usage.go:212–251` 的 `asked` 只在特定供应商路径出现，普通 CLI 手动查询不保证有它。隔离模拟允许本地读取；设置 `allowQuotaAutoRead:false` 后不能区分的查询也不主动请求。真实服务必须先确认后台读取许可。
- `host.js:4625、5000–5156`：loader 可能缓存，`getAuth` 是当前槽副本，fetch 得到 URL 和 `{method,headers,body,signal}`。会话在 `chat.headers`，插件用本次 loader 的一次性票据传给 fetch，不采信客户端同名票据。`internal/provider/plugins.go:1050` 与 `internal/gateway/gateway.go:9835、15154、15297` 表明会话来自客户端会话字段或首轮哈希，不等于认证主体。拒绝空值和 `magpie-<24位十六进制>`，另用随机工具 ID、账户版本、模型、历史摘要、名称和参数关联；签名只在内存，重启后旧工具调用须重新开始。原生隔离模式不回送签名。多租户生产需要宿主提供认证主体与会话的不可伪造绑定。
- `plugins/rotation/rotation.go`、`internal/cli/providers_cli.go:64、146、188` 支持顺序、轮转、权重、手工排序；`gateway.go` 的 `X-Magpie-Account` 可固定账号。`internal/gateway/fallback.go:3046–3103` 会按状态和正文决定重试，包括 429、部分 4xx、5xx；插件不能命令网关仅在明确订阅耗尽时切换、按指定套餐自动分层、严格最多三次或保证已接受的生成绝不被网关重放。`SingleScheduler` 的模拟通过不证明网关相同。建议保留单一原生调度，生产前要求宿主提供不可重试标志、尝试预算和可信会话；固定账号只是缩小风险，不能代替重放保证。未经决策不改上游、不加中转。
- `internal/plugin/withdrawn.go` 中的旧 Antigravity 插件处置不是授权证明。当前没有可核实的独立客户端和服务许可。授权后仍要重新验证接口形状、授权范围、额度归属和错误语义，不能把模拟传输替换为网络请求直接上线。

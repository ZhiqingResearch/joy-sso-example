# Folio · Joy SSO

Folio 在旅行手账首页只提供一个 **Sign in** 按钮。Joy 官方 SDK 在本页显示登录组件。应用使用 SQLite 保存手账、印章、身份绑定和本站会话。

## 本机启动

本项目使用 Node.js 24.24.0 和 pnpm 10.24.0。首次准备时，在仓库根目录执行以下 PowerShell 命令。已有 `.env` 时保留原文件。

```powershell
fnm use 24.24.0
if (!(Test-Path -LiteralPath .env)) { Copy-Item -LiteralPath .env.example -Destination .env }
pnpm install --frozen-lockfile
```

在 `.env` 填写服务端的 `JOY_CLIENT_SECRET`，保留已登记的 UAT 配置。密钥为空时仍可预览页面，点击登录会重新检查配置并提示暂不可用，后端不会发起授权或接受旧游客登录。不要把密钥写到示例文件、客户端或 Git。

```powershell
pnpm sso:check
pnpm dev
```

自检会核对发现文档、应用启用状态、凭据、站点来源、精确回调、邮箱权限和 SDK 脚本。服务启动时预先核实登记信息，核实失败时下一次登录会重试。常规启动后修改配置需要重启服务。已在运行的实例不需要再启动第二个。

在 [https://demo.test/](https://demo.test/) 打开首页。本站监听 `127.0.0.1:3030`。本机 HTTPS 代理监听 `127.0.0.3:443`，在用户目录下用 `node "$HOME\.demo-studio\folio-proxy.mjs"` 单独启动。更换机器时需自行准备域名解析、受信任的单域名证书及反向代理，保持原始 Host、Origin、查询参数、CSRF 请求头和全部 Folio Cookie，透传多条 Set-Cookie。关闭回调查询参数的访问日志。将 `demo.test` 加入系统和浏览器代理的直连列表。

| 配置 | UAT 值 |
| --- | --- |
| 应用来源 | `https://demo.test` |
| 回调 | `https://demo.test/auth/joy/callback` |
| 发行方 | `https://joy-browser-api-uat.zhiqingresearch.com` |
| SDK 来源 | `https://joy-browser-uat.zhiqingresearch.com` |
| 授权范围 | `openid` |

## 登录与数据

- [前端](public/app.js) 只加载官方 `/sdk/joy-sso.js`，按 Folio 的配色、标志、标题和圆角设置 `theme`，由 SDK 决定可用渠道。SDK 会复制 CSRF 请求头，轮换后再用新令牌替换实例。
- 首页首次可见时调用 `autoLogin()`。访客在 Joy App 登录后切回已打开的首页，页面会合并同一次返回的前台事件，再静默检查一次。前提是 App 已同步 WebView 中 Joy 登录所需的 Cookie。本站不接收原生令牌，已有本站会话优先。静默检查失败不会弹窗或轮询，点击 Sign in 仍调用 `login()`。
- [本站接口](src/modules/auth/auth.controller.ts) 使用同源 Cookie，响应不缓存。刷新或登录后通过会话接口获取用户和印章。登录发起和回调均为 JSON，主页面不跳转。
- [认证客户端](src/modules/joy/joy-client.ts) 核对固定端点、PKCE、签名、令牌声明、UserInfo 身份和授权状态。授权状态异常时不放行。对外只返回通用错误和请求编号。
- [用户库](src/modules/auth/store.service.ts) 继续使用 `data/demo.sqlite`。首次启动会作废旧游客会话，保留历史用户和印章。容器运行时需沿用原数据卷。不要把同一份 SQLite 数据交给多个应用实例。
- 已绑定的身份始终复用原账号。首次绑定只接受 Joy 核实的邮箱，在主邮箱和历史邮箱中按用户去重，唯一命中且可迁移才保留原 ID 和印章。多账号、已被绑定或受保护的记录停止处理。没有返回邮箱的已验证身份可创建独立的无邮箱手账，不继承游客数据。邮箱权限未开通时停止接入。
- 关闭登录框会取消本站未完成的流程。退出只清理本站会话，保留绑定。独立的签名 Cookie 记录退出时间和登录轮次，有效期 365 天。旧轮次不会静默拉回，主动登录仍可用。清空浏览器站点数据将移除退出标记。

## 已接入应用的回调优化提示词

可将下面这段交给负责应用后端的 AI。仅更新在线 SDK 不会改变应用后端的请求顺序。

> 参照 [JoyClient](src/modules/joy/joy-client.ts) 优化本站 `/auth/joy/callback`。保留前端接口与登录行为。复用 HTTP 连接和按发行方隔离、支持轮换的 JWKS 验签器，凭据和用户数据只在本次请求内使用。核实发现文档与应用配置后，在后台预取公钥。预取失败由正常验签流程重试，验签失败立即停止。
>
> 每次回调校验并消费 state，校验 iss 后用 PKCE 换码一次。完整验证 ID Token 的签名、发行方、受众、有效期、nonce 和 sub 后，并行读取 UserInfo 与授权状态。仅当两项均成功、sub 一致、active 严格为 true 且会话版本和退出规则允许，才在事务内匹配账号并建立会话。保留 SDK 随后的本站会话复查。用模拟延迟对比首次和后续回调，测试错误签名、超时、撤权和并发退出。排查只记录步骤、耗时和请求编号。

## 本站请求

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| GET | `/example/config` | 公开配置、是否已配置密钥和当前 CSRF 值 |
| GET | `/auth/joy/session` | 复核授权，返回 authenticated 和可选的 user |
| GET | `/login/joy?sdk=1` | 获取授权地址，静默时附加 `&silent=1` |
| GET | `/auth/joy/callback` | 同一浏览器核销 state 并换码，失败返回 SIGN_IN_FAILED 和 requestId |
| POST | `/auth/joy/cancel` | 使未完成的授权失效，校验来源和 CSRF |
| POST | `/logout` | SDK 退出，校验来源和 CSRF，成功返回 204 |

## 验证

`pnpm test` 构建后用内存数据库和临时密钥测试账号匹配、并发、回调校验、撤权、取消及退出。测试不会访问真实用户。运行 `pnpm lint` 检查源码。

配置凭据后，使用授权的测试账号验证页内登录、刷新保持登录、退出后刷新、重新手动登录和撤权。登录已有可迁移账号时核对原用户编号和印章。浏览器限制第三方 Cookie 时，静默登录可能不可用，用户仍可手动登录。排查时只提供请求编号，不分享验证码、Cookie、回调网址、密钥或令牌。

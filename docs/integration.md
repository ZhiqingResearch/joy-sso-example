# Folio 接入说明

[返回项目首页](../README.md)

## 登录流程

1. 首页加载后，Folio 使用当前页面的登录按钮和主题初始化 Joy SDK，调用一次 `autoLogin()`。SDK 优先检查本站会话，访客回到前台时也由 SDK 负责复查。
2. 用户点击登录时，页面直接调用 `sso.login(loginButton)`。SDK 负责按钮的等待状态、登录框和第三方授权返回。浏览器限制跨站 Cookie 时，用户仍可手动登录。
3. 需要授权时，本站后端生成一次性的 `state`、`nonce` 和 PKCE 参数，将本次请求与浏览器会话、应用标识和回调地址绑定。
4. 回调到达后，后端核对请求并完成换码、验签、用户身份和授权状态检查。通过后，在同一数据库事务中确认账号归属并建立本站会话。
5. SDK 再次查询本站会话，通过 `onSuccess` 更新页面。取消或失败时，用户可重新发起登录。

登录框使用 [Folio 主题](../public/styles.css) 的主色 `#133b3b`、背景色 `#fffefa` 和文字色 `#162f31`，圆角 18px，基础字号 14px，最大宽度 445px。可在 [getLoginTheme](../public/app.js) 中调整文案、图标和样式。

## 账号与资料

- **已有绑定**　按应用标识、发行方和用户标识 `sub` 查找手账。邮箱变更不会改变绑定关系。
- **首次登录**　静默登录只恢复已绑定的账号。新用户需要主动登录。资料权限核对通过后，已验证的身份即使没有返回邮箱，也可创建独立手账。
- **历史记录**　游客填写的邮箱不能证明账号归属。未绑定的身份如与已有邮箱记录冲突，会停止关联并保留原数据。游客印章不会自动转入正式手账。
- **资料展示**　昵称、已验证邮箱和 Telegram 号码按本次授权结果展示。Telegram 号码来自 `social_account.phone_number`，仅在用户选择分享且提供方为 Telegram 时读取。缺少该号码不影响登录。

示例的[资料权限检查](../src/modules/joy/joy-client.ts)按以下字段集合核对登记信息。字段已开通时，具体用户仍可能没有相应资料。接入其他应用时，请根据实际获准的字段和业务需求调整检查及展示逻辑。

| 权限范围 | 示例配置 |
| --- | --- |
| `profile_fields` | `email`、`name`、`picture`、`locale` |
| `social_fields` | `provider_user_id`、`username`、`display_name`、`email`、`phone_number`、`picture` |

## 本站接口

浏览器通过同源 Cookie 访问下列接口。响应禁止缓存。除退出和取消成功时返回空正文外，接口直接返回 JSON。POST 请求须包含本站来源和当前 `X-CSRF-Token`。

| 方法 | 路径 | 行为 |
| --- | --- | --- |
| GET | `/example/config` | 读取公开配置和当前会话的 CSRF 令牌 |
| GET | `/auth/joy/session` | 返回 `authenticated` 和可选的 `user`。需要重新选账号时返回 `{"authenticated":false,"selectAccount":true}` |
| GET | `/login/joy?sdk=1` | 手动登录。需要发起授权时返回 `authorizationUrl`。静默登录附加 `&silent=1` |
| GET | `/auth/joy/callback` | 核对并消费本次授权请求，成功返回 `{"authenticated":true}`。失败返回 `SIGN_IN_FAILED` 和请求编号 |
| POST | `/auth/joy/cancel` | 作废未完成的登录请求，成功返回 204 |
| POST | `/logout` | 结束本站会话，成功返回 204。请求格式和确认方式见下文 |

## 退出与账号选择

Folio 从 `JOY_WEB_ORIGIN` 加载官方 `/sdk/joy-sso.js`。浏览器按 Joy 的 HTTP 缓存策略复用或更新脚本。同一页面只加载一次 SDK。

示例默认提供两种退出方式。接入前请确认 Joy 服务端、SDK 和本站后端支持 SSO3，并使用两个测试账号验证下方的退出与切换流程。用户重新选择账号后，后端须核对换码响应顶层的 `joy_account_selected` 为布尔值 `true`。

| 方式 | SDK 调用 | 本站请求和确认 |
| --- | --- | --- |
| 普通退出 | `sso.logout()` | 无请求体，成功返回 204 |
| 完整退出 | `sso.logout({ mode: 'complete' })` | 使用 `application/json` 发送 `{"mode":"complete"}`。后端持久化选账号要求后返回 204 和 `X-Joy-Logout-Mode: complete` |

退出前，页面获取最新 CSRF 令牌并更新 SDK。SDK 返回 `true` 后，完整退出还会复核本站会话，确认 `authenticated` 为 `false` 且 `selectAccount` 为 `true`。如果无法确认退出结果，页面显示当前会话状态并提示重试。

普通退出后，原登录轮次不能静默恢复本站会话。完整退出后，刷新、切回前台或在其他站点重新登录均不会恢复本站会话。每次主动选账号都会作废前一次选择。只有选账号证明、当前会话版本及退出标记均通过校验，后端才会建立会话并清除标记。清除浏览器站点数据或更换浏览器后，原浏览器的退出标记不再适用。

## 部署与验证

- HTTPS 反向代理应保留原始 Host、Origin、路径、查询参数、CSRF 请求头、本站 Cookie、多条 Set-Cookie 和完整退出确认头。请关闭回调查询参数的访问日志。
- SQLite 文件位于 `data/demo.sqlite`。升级前请备份数据，沿用原数据卷。升级保留手账、印章和已有账号绑定，旧版未完成的授权可能需要重新发起。
- 运行 `pnpm test` 和 `pnpm lint`。自动化测试使用隔离数据库和模拟身份服务。
- 排查问题时请提供请求编号。请勿分享验证码、回调查询参数、Cookie、令牌或应用密钥。

| 验证场景 | 预期结果 |
| --- | --- |
| 使用账号 A 登录，随后刷新 | 显示 A 的手账，用户编号和印章保持一致 |
| 普通退出后刷新 | 保持退出，主动登录时可以再次使用 A |
| 完整退出后刷新，打开登录框再取消 | 保持退出，再次登录仍需选择账号 |
| 选择账号 B | 仅 Folio 切换到 B，其他网站及 App 的账号保持不变 |
| 两个标签页先后发起选账号 | 只接受最新的选择，迟到的回调不能覆盖当前手账 |
| 撤销授权 | 原授权无法继续访问手账，后续登录按提示重新授权 |

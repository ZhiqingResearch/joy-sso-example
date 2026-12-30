# Joy 单点登录接入示例 · Folio

Folio 是一个旅行手账应用。这个示例展示如何在原有页面中接入 Joy 单点登录，复用已有账号，并允许用户在退出时决定下次是否重新选择账号。

浏览器端使用 Joy 官方 SDK。应用后端使用 NestJS 和 SQLite，负责验证身份、关联手账和管理本站会话。本项目用于开发和测试，请使用独立的测试应用和测试账号。

## 登录与退出

在首页点击 **Sign in**。如果已有可用的登录状态，页面会打开相应的手账。需要用户操作时，SDK 会在当前页面显示登录框。实际可选的登录方式取决于应用配置和用户环境。

| 登录 | 退出 |
| --- | --- |
| ![Folio 登录框](docs/images/sign-in-desktop.png) | ![Folio 退出选项](docs/images/sign-out-desktop.png) |
| [查看窄屏登录界面](docs/images/sign-in-narrow.png) | [查看窄屏退出界面](docs/images/sign-out-narrow.png) |

截图使用示例数据。窄屏视图由浏览器模拟。

点击手账页的 **Sign out**，可以选择退出方式。两种方式都保留手账和账号绑定，只结束当前浏览器中的 Folio 会话，不影响 Joy、其他网站或 App 的登录状态。

| 选项 | 下次访问 Folio 时 |
| --- | --- |
| **Sign out** · 普通退出 | 刷新不会自动恢复刚退出的登录。再次点击登录时，可能直接使用原账号。 |
| **Sign out and choose an account next time** · 完整退出 | 需要主动点击登录并重新选择账号。取消选择后仍保持退出状态。 |

示例默认提供两种退出方式。完整退出需要 Joy 服务端和 SDK 支持 SSO3。接入前请核对[退出与账号选择](docs/integration.md#退出与账号选择)。

## 快速开始

### 1. 准备环境

使用 Node.js 24.24.0 和 pnpm 10.24.0。在仓库根目录安装依赖。

```sh
pnpm install --frozen-lockfile
```

如只需查看实现和运行自动化测试，可以直接执行 `pnpm test`，无需提供 Joy 凭据。

### 2. 配置测试应用

将 [.env.example](.env.example) 复制为 `.env`。如已有配置文件，请保留原文件。模板中的域名和应用标识为占位值，请按应用登记信息替换。

| 配置项 | 填写说明 |
| --- | --- |
| `APP_ORIGIN` | 浏览器访问 Folio 的完整来源，包含协议、域名和必要的端口，不带路径和末尾斜杠 |
| `PORT` | 应用监听端口，默认 `3030` |
| `JOY_CLIENT_ID` | Joy 分配的应用标识 |
| `JOY_CLIENT_SECRET` | 应用密钥，仅通过服务端环境变量或本地 `.env` 提供 |
| `JOY_ISSUER` | 当前环境的 Joy 发行方地址 |
| `JOY_WEB_ORIGIN` | 同一环境的 Joy Web 来源，用于加载官方 SDK |
| `JOY_REDIRECT_URI` | 已登记的完整回调地址，须与 `APP_ORIGIN` 同源，路径为 `/auth/joy/callback` |
| `JOY_SCOPE` | 固定为 `openid` |

请为已登记的站点配置 HTTPS 和受信任的证书。默认将该来源的请求转发至 `127.0.0.1:3030`。如使用已登记的 `localhost` 地址，可以直接访问对应端口。

在受信任的局域网内联调时，如 Joy 测试环境允许 HTTP，可将 `APP_ORIGIN` 设为本机的私有 IPv4 地址和端口，例如 `http://192.168.1.20:3030`。请在 Joy 登记该来源和对应的 `/auth/joy/callback` 地址，并同步更新 `JOY_REDIRECT_URI`。应用只监听指定的网卡地址，端口须与 `PORT` 一致。HTTP 传输未加密，请仅使用测试账号。

### 3. 自检并启动

```sh
pnpm sso:check
pnpm dev
```

自检会核对发行方、应用登记信息、回调地址、资料权限和 SDK。启动后，在浏览器中打开 `APP_ORIGIN` 指定的地址。使用测试账号完成一次登录，确认页面显示对应的手账。修改环境变量后请重启服务。

## 接入参考

- [接口、账号规则和验证步骤](docs/integration.md)
- [页面与 SDK 初始化](public/app.js) · [界面主题](public/styles.css)
- [会话接口](src/modules/auth/auth.controller.ts) · [登录与退出逻辑](src/modules/auth/auth.service.ts)
- [Joy 身份验证](src/modules/joy/joy-client.ts) · [账号绑定与存储](src/modules/auth/store.service.ts)

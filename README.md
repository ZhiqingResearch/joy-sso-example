# Joy 单点登录接入示例 · Folio

Folio 是一款旅行手账应用。用户可以用 Joy 账号打开自己的手账，在 Folio 内切换账号，或只退出本站。每个账号的手账和印章独立保存。

## 页面预览

| 未登录 | 已登录 | 切换账号时选择登录方式 |
| :---: | :---: | :---: |
| ![Folio 首页仅显示登录入口](docs/images/home-desktop.png) | ![手账页展示账号资料、印章、切换和退出入口](docs/images/account-desktop.png) | ![点击 Switch account 后打开的 Folio 登录框](docs/images/sign-in-desktop.png) |

图中为桌面浏览器界面，手账使用示例资料。可用的登录方式取决于应用配置和用户环境。

### 登录、切换与退出

- **登录（Sign in）**　打开首页时，Folio 会检查本站会话。未确认登录状态或未登录时，页面只显示登录按钮。首次使用 Folio 时需要主动点击登录，页面不会在后台创建手账。点击后优先使用可用的 Joy 共享账号，需要用户选择时显示登录框。
- **切换账号（Switch account）**　登录后可直接打开登录方式选择框，跳过快捷登录，无需先退出。验证成功后，同一浏览器中的 Folio 标签页显示新账号的手账。取消、超时或验证失败时，仍然有效的原会话会保留。
- **退出（Sign out）**　仅退出当前浏览器中的 Folio，保留手账、账号绑定和 Joy 授权。退出后刷新页面会保持未登录，除非用户已在 Joy 重新登录。

假设 Joy 的共享账号是 A。在 Folio 中切换到 B，只会打开 B 的手账。Joy、App 和其他网站的账号保持不变。退出 Folio 后再次点击 **Sign in**，仍可优先使用有效的共享账号 A。

## 本地运行

示例使用 Joy 官方 Web SDK、NestJS 和 SQLite，适用于开发和测试环境。请准备独立的 Joy 测试应用和测试账号。

### 1. 安装依赖

使用 Node.js 24.24.0 和 pnpm 10.24.0，在项目根目录执行以下命令。

```sh
pnpm install --frozen-lockfile
```

如只需运行自动化测试，可直接执行 `pnpm test`。测试使用隔离数据库和模拟身份服务，无需 Joy 应用密钥。

### 2. 登记站点并配置环境变量

在 Joy 中登记站点来源和完整回调地址。例如，站点为 `https://folio.example.com` 时，回调地址为 `https://folio.example.com/auth/joy/callback`。应用需要开通[示例使用的资料权限](docs/integration.md#账号与资料)。

将 [.env.example](.env.example) 复制为 `.env`，按应用登记信息填写。已有 `.env` 时直接更新对应字段。密钥仅保存在服务端，请勿将其放入前端代码或提交到仓库。

| 配置项 | 说明 |
| --- | --- |
| `APP_ORIGIN` | 浏览器访问 Folio 的来源，包含协议、主机和必要的端口，不带路径或末尾斜杠 |
| `PORT` | Folio 服务监听端口，默认为 `3030` |
| `JOY_CLIENT_ID` | Joy 分配的应用标识 |
| `JOY_CLIENT_SECRET` | Joy 分配的应用密钥，通过服务端环境变量或本地 `.env` 提供 |
| `JOY_ISSUER` | Joy 提供的发行方地址 |
| `JOY_WEB_ORIGIN` | 同一环境的 Joy Web 来源，用于加载官方 SDK |
| `JOY_REDIRECT_URI` | 与登记值完全一致的回调地址，即 `APP_ORIGIN` 加 `/auth/joy/callback` |
| `JOY_SCOPE` | 固定为 `openid` |

使用 HTTPS 域名时，请配置受信任的证书，并将请求转发至 `127.0.0.1:3030`。已登记的单段 HTTPS 主机名（如 `https://internal`）也可使用。若已登记 `http://localhost:3030`，可直接访问该地址。使用其他端口时请同步调整配置。同一主机上的不同端口需要分别登记站点来源和回调地址。

在 Joy UAT 环境中，还可使用已登记的 HTTP 多段域名、带非默认端口的 HTTP IPv4 地址或 HTTPS IPv4 地址。HTTP 仅限测试账号。详见 [UAT 联调地址](docs/integration.md#uat-联调地址)。

普通浏览器和 Joy App 内的页面使用同一套 Web SDK 和本站接口。应用无需编写原生桥，也无需修改 SDK。

### 3. 检查配置并启动

```sh
pnpm sso:check
pnpm dev
```

自检会核对 Joy 发行方、应用登记信息、回调地址和资料权限，并检查 SDK 是否可访问。启动后打开 `APP_ORIGIN` 指定的首页，用测试账号登录。刷新页面后，手账中的用户编号和印章数量应保持一致。修改环境变量后请重启服务。

## 接入参考

- [登录流程、接口约定与验证场景](docs/integration.md)
- [页面和 SDK 初始化](public/app.js) · [Folio 主题](public/styles.css)
- [本站接口](src/modules/auth/auth.controller.ts) · [会话管理](src/modules/auth/auth.service.ts)
- [Joy 身份与授权校验](src/modules/joy/joy-client.ts) · [账号绑定与数据存储](src/modules/auth/store.service.ts)

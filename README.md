# Joy SSO 接入示例

这个示例展示了同一个旅行手账应用接入 Joy 单点登录（SSO）前后的变化。

- [main](https://github.com/ZhiqingResearch/joy-sso-example/tree/main) — 接入前的邮箱游客登录示例。
- [feat/joy-sso](https://github.com/ZhiqingResearch/joy-sso-example/tree/feat/joy-sso) — 完整的 SSO 接入示例。

[查看两个分支的代码差异](https://github.com/ZhiqingResearch/joy-sso-example/compare/main...feat/joy-sso)

## 接入前 · `main`

输入邮箱，点击 **Continue as guest** 即可进入手账，无需密码或验证码。

![接入前的首页，右侧是邮箱输入框和 Continue as guest 按钮](docs/images/before-guest.png)

## 接入后 · `feat/joy-sso`

首页移除了邮箱输入框和游客登录按钮，只保留 **Sign in** 入口。

![接入后的首页，右侧只保留 Sign in 按钮](docs/images/after-sign-in.png)

点击 **Sign in** 后，Joy SDK 在当前页面弹出登录框。用户可以选择邮箱或已启用的第三方账号登录。弹框沿用了应用的图标、配色和圆角。

![Joy SDK 登录弹框，显示邮箱、Apple、Google、Facebook、X、Discord 和 Telegram 登录方式](docs/images/after-sso-dialog.png)

## 本地体验

在 `main` 分支运行 `docker compose up -d --build`，打开 [游客登录页](http://localhost:3030)，使用 `traveler@example.test` 体验。游客模式仅供本机演示，请勿使用真实邮箱。

体验接入后的版本，请参阅 [SSO 示例运行说明](https://github.com/ZhiqingResearch/joy-sso-example/blob/feat/joy-sso/README.md)。

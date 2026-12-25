# Folio · Joy SSO 接入示例

这个旅行手账示例展示了如何把邮箱游客登录改为 Joy 单点登录，并保留已有用户的手账和印章。

- `main` — 接入前的邮箱游客登录示例。
- [feat/joy-sso](https://github.com/ZhiqingResearch/joy-sso-example/tree/feat/joy-sso) — 完整的 SSO 接入示例。

[查看接入前后的代码差异](https://github.com/ZhiqingResearch/joy-sso-example/compare/main...feat/joy-sso)。详细接入步骤请参阅 Joy SDK 开发文档。

## 本地体验

在 `main` 分支运行 `docker compose up -d --build`，打开 [Folio](http://localhost:3030)，使用 `traveler@example.test` 体验游客登录。游客模式仅供本机演示，请勿使用真实邮箱。

# Folio · 接入前

`main` 是原站邮箱游客登录。仅供本机使用。没有密码、验证码或第三方认证，请使用虚构邮箱。

1. 在本目录运行 `docker compose up -d --build`，打开 [Folio](http://localhost:3030)。
2. 输入 `traveler@example.test`，点击 **Continue as guest**。首次创建游客，之后输入相同邮箱回到原账号。记下 **Local user ID** 和 **Travel stamps**。
3. 在同一目录执行 `git switch feat/joy-sso` 和 `docker compose up -d --build`。保留命名卷，刷新页面。用同一邮箱模拟经过认证的登录，检查账号和印章是否保留。

给接入方 AI 看代码时，执行 `git diff main...feat/joy-sso -- public src`。接入后的使用说明和回调示例在 `feat/joy-sso` 分支的 README 中。

## 原站结构

- [页面](public/app.js)读取当前游客状态，提交邮箱或退出。
- [接口](src/modules/auth/auth.controller.ts)通过本站 Cookie 和 CSRF 令牌保护写操作。
- [用户存储](src/modules/auth/store.service.ts)保存邮箱、原用户 ID、印章和游客访问资格。关闭游客访问资格的账号无法通过旧入口进入。

使用 Node 24 和 pnpm 时，运行 `pnpm install --frozen-lockfile`、`pnpm test` 和 `pnpm dev`。直接启动使用本地 `data/demo.sqlite`，Docker 使用命名卷。前后对比要用同一种启动方式。

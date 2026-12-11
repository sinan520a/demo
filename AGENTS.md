# AGENTS.md — 小黑盒写作工具使用说明

本目录是 ACG 日报项目（E:\acg-daily）。**对只做"写作发布"的 session：你只需要本文件提到的发布工具，不要运行任何爬取（fetch）或生成（generate）命令。**

## 可用能力

| 工具 | 命令 | 说明 |
|---|---|---|
| **任意文章发布** | `node --no-deprecation scripts/xhh-publish-md.ts <文章.md> [--community 动漫] [--tag 话题名] [--title 标题] [--publish]` | 把任意 markdown 文章发到小黑盒草稿箱（默认）；加 `--publish` 直接发布 |
| 日报发布 | `node --no-deprecation scripts/xhh-editor-publish.ts [日期] [--community 动漫] [--publish]` | 把 `content/digests/日期.md` 发到草稿箱（用户手动生成的日报） |

## markdown 写作格式（xhh-publish-md.ts 支持）

- `# 一级标题` → 文章标题（首个；frontmatter `title:` 优先）
- `## / ###` → 板块加粗行
- `**粗体**` → 加粗
- `![描述](https://...)` → 外链图片**自动转存小黑盒图床**后插入正文
- 行内 `[文字](url)` 链接 → 只保留文字（正文不显示外链）
- 标题上限 30 字，超过自动截断

## 前置条件（一次性）

1. **会话**：`.xhh-session.json` 必须存在（已在 gitignore）。若提示需要登录或找不到文件：
   `node --no-deprecation scripts/xhh-login.ts` → 弹出浏览器 → 用户用小黑盒 App 扫码 → 自动保存
2. **依赖**：`node_modules` 已安装（含 playwright + 系统 Edge）

## 风控红线（重要）

- **两次发布间隔 ≥10 分钟**（平台对连续写请求会触发人机验证/软封禁）
- 图片上传有节流（3 秒/张），不要并发跑多个发布脚本
- 遇到 `触发验证码` / `需要网页登录态` → 停止重试，等 10 分钟或重新 `xhh-login.ts`
- 小于 400×250 的缩略图会被自动跳过（防止垃圾图）

## 不要做的事

- ❌ 不要运行 `scripts/fetch.ts`（爬虫）、`scripts/generate.ts`（AI 生成）——用户自己控制
- ❌ 不要把 `.xhh-session.json`、`.env.local` 提交到 git
- ❌ 不要用 HTTP 直连发帖接口（`src/xhh/publish.ts` 的 link/post 通道已被平台新签名拦截，仅图片 COS 上传可用；发文一律走 `editor-flow.ts` 网页编辑器自动化）

## 输出确认

发布成功后日志会给出 `link_id`；草稿在小黑盒 App「我的 → 创作中心 → 草稿箱」。

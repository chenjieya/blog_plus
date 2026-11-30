# Ghost + Source

> 遵循 [md-output 规范](C:/Users/admin/.codex/skills/md-output/SKILL.md)。

---

## 修订记录

| 编号 | 版本 | 修订人 | 修订内容 | 日期 |
|:----:|:-----|:------:|:--------|:-----|
| 001 | 1.0 | jie.chen | 创建 Ghost + Source 新项目 | 2026-11-30 |

---

## 1. 简介

Ghost 6 + 官方 Source 1.7.6，首页默认 **Magazine**，导航 Logo 居左，文章列表使用网格。生产使用 MySQL 8，开发使用 SQLite。文章直接通过 Ghost 后台管理。

---

## 2. 本地启动

需要 Node.js 22.17+ 的 22.x 或 24.x，以及 Docker Compose v2。

```powershell
npm ci
npm run setup
npm run dev
npm run init
```

访问 `http://localhost:2368/`，后台为 `/ghost/`。本地管理员保存在 `.local/admin-2368.json`。

完整运行、校验和生产配置见 [Ghost 启动与部署](docs/7-发版与回滚/2026-11-30-Ghost启动与部署.md)。

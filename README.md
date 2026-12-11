# Gemini Power Suite

将原有的 4 个 Gemini 油猴脚本重构为基于 **Vite + `vite-plugin-monkey` + TypeScript + GitHub Actions** 的编译型单文件油猴套件。

## 包含模块

1. **确认卡片自动允许 (`src/modules/auto-allow`)**：通过统一 `default_BardChatUi` Proxy 拦截 Angular Ivy 确认卡片组件，带安全黑名单与路由重挂载防竞态。
2. **防模型自动降级 (`src/modules/downgrade-blocker`)**：订阅命名空间事件（取代高频轮询）+ 拦截 `XHR` / `fetch` 协议层降级包，保留手动切换能力。
3. **上传文件快捷键 (`src/modules/upload-shortcut`)**：在 `document-start` 阶段通过共享 `WIZ_global_data` 补丁开启 Flag `45835362`（支持 `Ctrl+U` / `⌘+U`）。
4. **历史消息与附件编辑 (`src/modules/force-edit`)**：修复纯图片/文件消息缺少编辑图标的问题，并提供支持拖拽/粘贴/Scotty 上传与 NgRx 重发的内联编辑器。

## 本地开发与构建

```bash
npm install

# 启动本地热更新开发模式（在浏览器油猴安装代理脚本后自动生效）
npm run dev

# 类型检查 + 编译压缩产出 dist/gemini-power-suite.user.js 与 .meta.js
npm run build

# 如需产出未压缩可读版本（如调试或发布 GreasyFork）
npm run build:readable
```

## GitHub 自动化发布

推送 `v*` 标签即可触发 `.github/workflows/release.yml` 自动编译压缩并发布到 GitHub Releases：

```bash
npm version patch
git push --follow-tags
```

> **私密仓库提示**：由于本仓库为 Private，GitHub Releases 的下载链接需要已登录 GitHub 的浏览器会话权限；建议直接进入仓库的 **Releases** 页面点击 `.user.js` 安装或更新。

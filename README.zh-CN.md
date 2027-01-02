<p align="center"><img src="extension/icons/icon-128.png" width="96" alt="默记 MuteJot"></p>

<h1 align="center">默记 MuteJot</h1>

<p align="center"><a href="README.md">English</a> · <b><a href="README.zh-CN.md">简体中文</a></b> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a> · <a href="README.de.md">Deutsch</a> · <a href="README.fr.md">Français</a> · <a href="README.es.md">Español</a></p>

> **不拉机器人进会议室！悄悄在本地保存会议实时字幕，一键整理成清晰纪要与待办清单 —— 全程 100% 留在自己电脑上。**

**默记 MuteJot**（`mutejot@isot.si`）专为 **Google Meet**、**Microsoft Teams 网页版** 与 **Zoom 网页版** 打造，原生兼容 **Firefox 140+**（桌面端与 Android `142+`）和 **Chrome / Edge 120+**。开会时只需打开会议自带的 CC 字幕，默记就会在本地静默整理逐字稿、提炼待办与决策，并免费导出原生 Word、Markdown、字幕文件和 PDF。

<p align="center"><b><a href="https://microsoftedge.microsoft.com/addons/detail/eimgmdeokmoiabeelmekhhiggelpglom">Microsoft Edge 商店安装</a></b> · <a href="https://isot.si/zh/mutejot/">产品主页</a> · <a href="https://isot.si/mutejot/privacy/">隐私政策</a> · <a href="BUILD.md">构建说明</a> · <a href="CHROMEWEBSTORE.md">商店说明</a> · <a href="LICENSE">MIT 协议</a></p>

---

## 核心亮点

- **真·免机器人、零打扰**：不会有陌生录制机器人加入参会名单或刷屏聊天区；自动对滚动刷新的实时字幕去重归并，按发言人条理呈现。
- **内置 100% 离线纪要（免联网、免 API Key）**：点击「一键生成纪要」，不填任何 Key 即可自动提炼已定决策、中英文待办清单（带负责人与截止时间）、标星重点、待确认问题和发言占比统计表。
- **可选直连自己的大模型（BYOK）与本地 Ollama**：需要 LLM 深度改写时，可选配置自己的 **OpenAI**（兼容 DeepSeek / Groq / OpenRouter）、**Anthropic Claude**、**Google Gemini** 或本机 **Ollama**（`http://127.0.0.1:11434`），内置 6 套中英双语模板，浏览器直连零中转。
- **会中随手标重点、记待办**：会议页右下角自带可收起悬浮胶囊（样式完全隔离，不污染会议界面），配合快捷键 `Alt+Shift+H` 一键标重点，或打开侧边栏实时搜索与手动补记。
- **不用开会也能 5 秒体验**：打开「全部会议库」点击「加载演示」，或直接导入现有 `.srt` / `.vtt` / `.txt` 逐字稿即可体验离线纪要与全格式导出。

---

## 五种零依赖纯本地导出

全部在浏览器本地完成，无需云端上传，且不申请 `downloads` 权限：

| 序号 | 格式 | 说明 |
|---|---|---|
| 1 | **Markdown（`.md` + 一键复制）** | 含 YAML 元数据、`- [ ]` 待办清单、发言占比表与带时间戳逐字稿，直接粘贴飞书 / Notion / Obsidian |
| 2 | **原生 Word（`.docx`）** | 纯 TS 零依赖 OOXML 生成，含会议纪要、标准表格发言统计与完整逐字稿，适配 Word / WPS / LibreOffice |
| 3 | **标准字幕（`.srt` & `.vtt`）** | 精确 `HH:MM:SS,mmm` / `HH:MM:SS.mmm` 无重叠时间轴与发言人标记 |
| 4 | **单文件交互 HTML / A4 打印 PDF** | 内置发言人/标签/关键词筛选、浅深色切换与清爽 A4 打印排版 |
| 5 | **本地 JSON 备份（`.mutejot.json`）** | 支持导出与安全回导（含体积、结构校验与原型污染防护，永不导出 API Key） |

---

## 快捷键

| 功能 | 默认快捷键 |
|---|---|
| 暂停 / 继续本地字幕记录 | `Alt+Shift+M` |
| 为最新一条字幕快速标星 ⭐ 重点 | `Alt+Shift+H` |

---

## 隐私、安全与技术架构

- **最小权限原则**：仅申请 `storage`、`unlimitedStorage`、`tabs`（Chromium 额外含 `sidePanel`），无 `downloads` 权限、无 `<all_urls>` 常规主机权限，仅精确匹配三大在线会议域名。
- **BYOK 域名按需动态授权**：大模型接口域名严格放在 `optional_host_permissions`，仅当用户主动点击 BYOK 生成纪要时才申请对应单一域名；API Key 仅存本机 `storage.local` 并自动掩码。
- **零数据收集声明**：Firefox 清单明确声明 `data_collection_permissions: { required: ["none"] }`，零遥测、零统计、零账号。
- **Closed Shadow DOM 与安全 DOM 构建**：零 `eval()`、零 `new Function()`、零 `innerHTML`、零内联脚本与外链 CDN。

---

## 从源码构建与测试

需要 **Node.js >= 22.0.0**（零本地二进制依赖、零运行时依赖）：

```bash
npm install
npm run check
```

打包产物位于 `dist-extension/`：`mutejot-firefox-0.1.0.xpi`、`mutejot-firefox-0.1.0-source.zip` 与 `mutejot-chromium-0.1.0.zip`。

## 开源协议与维护者

- **协议**：[MIT License](LICENSE) © 2026 [showhoo](https://github.com/showhoo)

<p>
  <a href="https://isot.si/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://isot.si/assets/brand/badge-maintained-dark.svg">
      <source media="(prefers-color-scheme: light)" srcset="https://isot.si/assets/brand/badge-maintained-light.svg">
      <img alt="Powered by isot.si" src="https://isot.si/assets/brand/badge-maintained-dark.svg" height="28">
    </picture>
  </a>
</p>

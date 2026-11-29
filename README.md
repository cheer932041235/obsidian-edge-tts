# Obsidian Edge TTS 中文朗读（疏锦行定制版）

把 Obsidian 笔记变成"有声书"的语音朗读插件：右侧一个全中文控制面板，选中哪里读哪里，读到哪里高亮到哪里。基于 [travisvn/obsidian-edge-tts](https://github.com/travisvn/obsidian-edge-tts) 深度定制，语音来自微软 Edge「大声朗读」接口，免费、无需任何 API Key。

## 功能一览

**朗读控制（右侧面板）**

- **朗读当前笔记/选区**：有选区只读选区，无选区读整篇。
- **从选中处朗读**：在正文任意位置选中几个字，从那里一直读到文末。编辑视图、阅读视图都支持（阅读视图通过渲染层选区回原文定位）。
- 暂停/继续、前进/后退 10 秒、停止；进度条可点击跳转。
- 长笔记自动分段流式播放：首段加速生成（约 1–3 秒开播），后续段落边播边生成，面板显示"第 x/y 段"。

**朗读跟随高亮**

- 正在朗读的句子以黄色底纹标出，页面自动平滑滚动跟随；两种视图均可用。
- 面板与设置页均有开关；位置按语速比例估算，可能有少量偏差。

**语速与音色**

- 语速 0.5–2.0x 实时调节（滑块 + 0.8/1.0/1.2/1.5 快捷档），播放中调整立即生效、不需重新生成。
- 面板内直接切换音色并可**试听**；内置 8 个精选中文音色（推荐「云健」——影视解说同款质感）。播放中切音色会自动从当前句用新声音续播。

**其他**

- 朗读队列（多篇笔记排队连播）、睡眠定时（15/30/60 分钟）。
- 导出 MP3（桌面端）：长文自动分段生成合并；注意导出会把当前语速固化进文件。
- 支持 HTTP 代理（设置页 `proxyUrl`，默认留空直连；桌面端如使用 Clash 等代理可填写如 `http://127.0.0.1:7897`）。

## 安装

### 方式一：下载 Release（推荐）

1. 前往 [Releases](https://github.com/cheer932041235/obsidian-edge-tts/releases) 下载最新版本的 `main.js`、`manifest.json`、`styles.css`。
2. 在你的 Obsidian 知识库中新建目录 `<vault>/.obsidian/plugins/edge-tts/`，将上述 3 个文件放进去。
3. 在 Obsidian「设置 → 第三方插件」中刷新并启用 **Edge TTS 中文朗读**。

> 也支持使用 [BRAT](https://github.com/TfTHacker/obsidian42-brat) 插件添加仓库 `cheer932041235/obsidian-edge-tts` 安装。

### 方式二：从源码构建

```bash
npm install
npm run build
# 把 main.js、manifest.json、styles.css 复制到
# <vault>/.obsidian/plugins/edge-tts/ 目录，然后在 Obsidian 里重载插件
```

## 使用提示

- 想从中间某处开始听：**选中那里的几个字**再点"从选中处朗读"——选区比光标可靠得多（阅读视图下必须用选区定位）。
- 前进/后退 10 秒只在当前段内生效（长文是分段音频）。
- 朗读失败时可根据提示检查网络或代理设置。

## 开发

- 代码架构、核心设计决策（**改代码前必读**）、测试与发布流程见 [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md)。
- 3.8.1 修复桌面端朗读一直加载的问题。旧合成地址返回 HTTP 403，现已切换到新地址，握手被拒或超时时会结束等待。桌面依赖的改动集中在 `scripts/edge-read-aloud.mjs`。
- 在 Windows 的 Obsidian 1.15.0 中使用现有代理试听云扬音色。约 7 秒的音频完整播完，Windows 默认输出设备在播放期间检测到音频信号。
- 用 `npm test` 运行 37 项测试，覆盖文本切分、朗读高亮和连接错误等回归场景。
- 用 `npm run verify:playback` 验证直连和代理能否生成音频。生成的 MP3 位于 `work/`。

## 致谢与许可

上游项目：[travisvn/obsidian-edge-tts](https://github.com/travisvn/obsidian-edge-tts)（AGPL-3.0）。本定制版沿用 AGPL-3.0 许可。

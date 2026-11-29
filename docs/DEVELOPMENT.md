# 开发文档

改代码前先读完本文的「核心设计决策」——里面每一条都对应一个修过的真实 bug，
测试套件里有对应的回归绊线，改回老写法会直接爆红。

## 架构总览

```
src/
├── main.ts                     插件入口：命令注册、视图追踪、各管理器组装
├── utils.ts                    纯函数层：Markdown 过滤、TTS 切分、切句、选区定位、字节计算
├── modules/
│   ├── audio-playback.ts       播放核心：会话状态机、分段流式播放、队列、睡眠定时、竞态防护
│   ├── reading-highlighter.ts  朗读跟随高亮：句子定位、跨节点 DOM 匹配、滚动跟随
│   ├── tts-client-wrapper.ts   edge-tts-universal 适配层：流式接口 + 可取消
│   ├── file-operations.ts      文件层：临时音频（串行队列）、MP3 保存/嵌入
│   ├── chunked-generator.ts    MP3 导出的分段生成（与播放共用切分器）
│   ├── tts-engine.ts           MP3 导出的后台任务管理
│   ├── settings.ts             设置界面与默认值
│   └── ui-components.ts        菜单/状态栏/右键项
└── ui/
    ├── PlaybackPanelView.ts    右侧语音朗读面板（本定制版的主界面）
    └── ChunkedProgressUI.tsx   MP3 分段导出的进度条（React）
```

**遗留模块处理记录**（v3.8.0）：上游的 React 悬浮播放器（FloatingUIManager/FloatingPlayerUI）
和悬浮队列窗口（QueueUIManager/QueueManagerUI）已删除——播放 UI 统一为 `PlaybackPanelView`，
队列核心功能（加入/播放/清空/查状态命令）保留在 audio-playback 中不受影响。
遗留痕迹：`setFloatingPlayerCallbacks` 等回调命名沿用旧名但实际喂给面板；
`disablePlaybackControlPopover` 设置字段保留（audio-playback 内部 UI 开关），
loadSettings 强制其为 false；audio-playback 的队列 UI 回调钩子保留未接。
`ChunkedProgressUI`（MP3 分段导出进度条）仍是 React 实现，因此 react/react-dom 依赖保留。

## 核心设计决策（不可回退）

1. **语速只走 `audioElement.playbackRate`**（同时设置 `defaultPlaybackRate`）。
   绝不给 TTS 传 prosody 变速——两处叠乘会导致 0.9x 实际变 0.81x；
   `defaultPlaybackRate` 防止分段播放 `load()` 后语速被重置回 1.0。
   例外：MP3 导出（tts-engine / chunked-generator）故意把语速固化进文件。

2. **文本切分统一走 `utils.splitTextForTTS`**：CJK 感知（中文标点可断句）、
   UTF-8 字节硬上限（超限块会被微软接口拒绝）、可选小首块（首响优化）。
   字节计算统一 `getUtf8ByteSize`（TextEncoder），禁止 `new Blob().size`（O(n²)）。

3. **分段播放绝不 `await` 全部生成完成**。`startPlayback` 在首段开播后即返回；
   否则 Promise 挂几分钟，面板防抖标志卡死，播放期间所有朗读按钮静默失灵。

4. **共享 audio 元素上的一次性监听器必须走登记表**
   （`addTransientAudioListener` / `clearTransientAudioListeners`）。
   停止播放会清空 src 并触发一次 error 事件，没有登记表统一摘除 + 播放 ID 守卫，
   上一轮的 error 回调会误报并把旧音频塞回播放器。

5. **面板是一次构建 + 增量更新**（`els` 引用表 + `syncPlaybackUI`）。
   `updatePlaybackState` 里禁止整体重建 DOM——播放中每秒多次刷新会销毁
   正在拖动的语速滑块。所有按钮 `mousedown` 必须 `preventDefault`，
   否则点面板会抢走编辑器焦点、丢失光标/选区。

6. **"从选中处朗读"必须区分视图模式**。阅读视图（preview）下编辑器光标不可信，
   要用 `window.getSelection()` 拿渲染层选中文字，再 `locateTextInContent` 回原文定位
   （全文 → 首行 → 逐级缩短前缀的多级匹配）。

7. **跟随高亮的 DOM 匹配必须跨节点 + 单调锚点**。加粗/链接会把一句话拆进多个
   文本节点，逐节点匹配整句必然失败、短前缀又会命中前文重复短语（"跳回开头"）。
   两种视图都是虚拟化渲染，目标不在 DOM 时要先按源位置滚动、等渲染后重试补高亮。

8. **TTS 流可取消**（`streamAdapter.cancel()` + `cancelActiveStreams`）。
   被新播放顶掉的旧请求必须关闭底层连接，否则频繁操作会积累僵尸连接、被微软限流。

9. **临时音频文件读写/删除走串行队列**（`enqueueTempFileOp`）。
   固定文件名 + 异步删除，上一轮的删除可能晚于下一轮的写入落盘。

10. **队列接续走可取消的 `scheduleQueueAdvance`**；停止播放要退出队列模式，
    否则手动朗读结束后会意外跳进队列续播。

## 测试

```bash
npm test        # ~1 秒出结果
```

三层结构（`test/`）：

| 文件 | 层次 | 覆盖 |
|---|---|---|
| `utils.test.ts` | 纯逻辑单测 | 切分（超限/无损/首块/CJK/emoji/CRLF）、切句、选区定位、字节计算 |
| `highlighter.test.ts` | jsdom DOM 仿真 | 跨节点整句匹配、单调锚点、倒带兜底、Range 边界、句子索引 |
| `source-guards.test.ts` | 回归绊线 | 扫源码防止上述设计决策被改回老写法，失败信息说明原因 |

运行机制：esbuild 把 `obsidian` alias 到 `test/obsidian-mock.ts` 后打包，
Node 内置 test runner 执行，无需启动 Obsidian。

**修 bug 的固定流程**：修复 → 补一个复现该 bug 的测试用例 → 若属于"写法类"问题再加一条绊线。

已知测试盲区：音频播放的竞态（暂停时机、队列接续时序）依赖真实 audio 元素与网络流，
目前只靠绊线保护关键写法，需人工验证。

## 构建与发布

```bash
npm run build            # tsc 类型检查 + esbuild 产出 main.js
npm test                 # 部署前必跑
npm run verify:playback  # 可选：真实链路验证（需代理可用）
```

部署 = 把 `main.js` / `manifest.json` / `styles.css` 复制到
`<vault>/.obsidian/plugins/edge-tts/`，然后在 Obsidian 里关开插件一次。

每次发布同步递增三处版本号：`manifest.json`、`package.json`、`versions.json`（新增一行）。

## 已知限制

- 跟随高亮按播放时间比例估算句子位置（微软接口无逐字时间戳），段内可能偏差一两句，段切换时重新校准。
- 前进/后退 10 秒只在当前段音频内生效，不能跨段。
- 4KB 以内的短笔记走"整体生成后播放"（换取完整进度条与全文拖动），等待时间与笔记长度成正比。
- 微软免费接口偶发不可用（上游 issue #92），表现为生成失败，通常稍后自愈。

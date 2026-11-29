import { MarkdownView } from 'obsidian';
import { splitIntoSentencePieces, locateTextInContent } from '../utils';

interface SentenceEntry {
  text: string;
  start: number;
  end: number;
}

/**
 * 朗读跟随高亮：根据播放进度估算当前正在读的句子，
 * 用 CSS Custom Highlight API 在编辑视图 / 阅读视图中高亮并滚动跟随。
 * 不修改 DOM 结构、不动用户的选区，纯视觉层。
 */
export class ReadingHighlighter {
  private static readonly HIGHLIGHT_NAME = 'edge-tts-reading';

  private enabled = true;
  private view: MarkdownView | null = null;
  private sentences: SentenceEntry[] = [];
  private activeSentenceIndex = -1;
  private lastScrolledIndex = -1;
  private scrollPending = false;
  // 单调前进的搜索锚点：朗读位置只会往前走，优先匹配上次位置之后的出现，
  // 防止短句/常见短语撞上文档前部的重复文本导致"跳回开头"
  private lastDomMatchOffset = 0;
  private lastRawOffset = 0;

  private get highlightApiAvailable(): boolean {
    return typeof (window as any).Highlight !== 'undefined' && !!(CSS as any).highlights;
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (!enabled) this.clear();
  }

  /** 播放会话开始：记录朗读文本（已过滤的净文本）与来源视图 */
  start(spokenText: string, view: MarkdownView | null): void {
    this.view = view;
    this.sentences = [];
    this.activeSentenceIndex = -1;
    this.lastScrolledIndex = -1;
    this.lastDomMatchOffset = 0;
    this.lastRawOffset = 0;
    this.clearHighlightOnly();

    if (!spokenText || !view) return;

    let offset = 0;
    for (const piece of splitIntoSentencePieces(spokenText)) {
      const trimmed = piece.trim();
      if (trimmed.length > 0) {
        this.sentences.push({ text: trimmed, start: offset, end: offset + piece.length });
      }
      offset += piece.length;
    }
  }

  /** 播放进度更新：estimatedOffset 为净文本中的估算字符偏移 */
  update(estimatedOffset: number): void {
    if (!this.enabled || !this.view || this.sentences.length === 0) return;
    if (!this.highlightApiAvailable) return;

    const index = this.findSentenceIndex(estimatedOffset);
    if (index < 0 || index === this.activeSentenceIndex) return;
    this.activeSentenceIndex = index;
    this.highlightSentence(this.sentences[index], index);
  }

  /** 会话结束/停止：清掉高亮与状态 */
  clear(): void {
    this.clearHighlightOnly();
    this.view = null;
    this.sentences = [];
    this.activeSentenceIndex = -1;
    this.lastScrolledIndex = -1;
    this.lastDomMatchOffset = 0;
    this.lastRawOffset = 0;
  }

  private clearHighlightOnly(): void {
    try {
      (CSS as any).highlights?.delete(ReadingHighlighter.HIGHLIGHT_NAME);
    } catch (e) {
      // 高亮 API 不可用时忽略
    }
  }

  private findSentenceIndex(offset: number): number {
    let low = 0;
    let high = this.sentences.length - 1;
    while (low <= high) {
      const mid = (low + high) >> 1;
      const entry = this.sentences[mid];
      if (offset < entry.start) high = mid - 1;
      else if (offset >= entry.end) low = mid + 1;
      else return mid;
    }
    return Math.min(Math.max(low, 0), this.sentences.length - 1);
  }

  private getSearchRoot(): HTMLElement | null {
    const view = this.view;
    if (!view) return null;
    // 视图可能已从工作区移除
    if (!view.containerEl.isConnected) return null;
    if (view.getMode() === 'preview') {
      return (view as any).previewMode?.containerEl ?? view.containerEl;
    }
    return view.contentEl.querySelector('.cm-content');
  }

  private highlightSentence(sentence: SentenceEntry, index: number): void {
    const root = this.getSearchRoot();
    if (!root) return;

    const range = this.findTextRange(root, sentence.text);
    if (!range) {
      // 目标不在已渲染区域——编辑器和阅读视图都是虚拟化渲染，
      // 读过一屏后 DOM 里根本没有后面的文字。
      // 先按源文件位置把视图滚过去，等渲染出来再重试上高亮。
      this.clearHighlightOnly();
      this.scrollToSentence(sentence, index);
      return;
    }

    this.applyRangeHighlight(range);

    if (index !== this.lastScrolledIndex) {
      this.lastScrolledIndex = index;
      const el = range.startContainer.parentElement;
      el?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
  }

  private applyRangeHighlight(range: Range): void {
    try {
      const highlight = new (window as any).Highlight(range);
      (CSS as any).highlights.set(ReadingHighlighter.HIGHLIGHT_NAME, highlight);
    } catch (e) {
      // 高亮 API 异常时忽略
    }
  }

  /**
   * 在容器里找目标句子。把所有文本节点拼成一整段做跨节点匹配——
   * 加粗/链接会把一句话拆进多个节点，逐节点匹配整句必然失败，
   * 退化成短前缀后又容易命中文档前部的重复短语（"高亮跳回开头"的根因）。
   * 匹配优先从上次命中位置之后找（朗读单调前进），找不到再全局兜底。
   */
  private findTextRange(root: HTMLElement, target: string): Range | null {
    const nodes: Text[] = [];
    const starts: number[] = [];
    let combined = '';
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let node: Node | null;
    while ((node = walker.nextNode())) {
      const textNode = node as Text;
      starts.push(combined.length);
      combined += textNode.nodeValue ?? '';
      nodes.push(textNode);
    }
    if (!combined) return null;

    // 整句优先；渲染文本与净文本仍可能有细微差异（如脚注角标），逐级缩短兜底
    const candidates: string[] = [target];
    for (const n of [60, 30, 16, 8]) {
      if (target.length > n) candidates.push(target.slice(0, n));
    }

    for (const candidate of candidates) {
      let idx = combined.indexOf(candidate, Math.max(0, this.lastDomMatchOffset));
      if (idx < 0) idx = combined.indexOf(candidate);
      if (idx < 0) continue;

      const startLoc = this.locatePosition(nodes, starts, idx, false);
      const endLoc = this.locatePosition(nodes, starts, idx + candidate.length, true);
      if (!startLoc || !endLoc) continue;

      const range = document.createRange();
      try {
        range.setStart(startLoc.node, startLoc.offset);
        range.setEnd(endLoc.node, endLoc.offset);
      } catch (e) {
        continue;
      }
      this.lastDomMatchOffset = idx;
      return range;
    }
    return null;
  }

  /**
   * 把拼接文本中的位置映射回具体文本节点（二分查找）。
   * 起点取 [start, end) 区间、终点取 (start, end]，保证边界位置归属正确的节点。
   */
  private locatePosition(nodes: Text[], starts: number[], pos: number, isEnd: boolean): { node: Text; offset: number } | null {
    let low = 0;
    let high = nodes.length - 1;
    while (low <= high) {
      const mid = (low + high) >> 1;
      const start = starts[mid];
      const end = start + (nodes[mid].nodeValue?.length ?? 0);
      const beforeNode = isEnd ? pos <= start : pos < start;
      const afterNode = isEnd ? pos > end : pos >= end;
      if (beforeNode) {
        high = mid - 1;
      } else if (afterNode) {
        low = mid + 1;
      } else {
        return { node: nodes[mid], offset: pos - start };
      }
    }
    return null;
  }

  /** 把目标句子滚进视口（编辑/阅读视图各走各的滚动 API），随后重试上高亮 */
  private scrollToSentence(sentence: SentenceEntry, index: number): void {
    const view = this.view;
    if (!view || this.scrollPending) return;

    const editor = view.editor;
    const content = editor.getValue();
    // 优先找上次定位之后的匹配（朗读单调前进），失败再全局找（兼容后退 10 秒）
    let idx = locateTextInContent(content, sentence.text, this.lastRawOffset);
    if (idx < 0) idx = locateTextInContent(content, sentence.text);
    if (idx < 0) return;
    this.lastRawOffset = idx;

    this.scrollPending = true;
    try {
      if (view.getMode() === 'preview') {
        // 阅读视图：DOM 是虚拟化的，只能按源文件行号滚动，
        // 滚过去后 Obsidian 才会渲染那一段
        const line = content.slice(0, idx).split('\n').length - 1;
        (view.previewMode as any)?.applyScroll?.(line);
      } else {
        const from = editor.offsetToPos(idx);
        const to = editor.offsetToPos(Math.min(content.length, idx + sentence.text.length));
        editor.scrollIntoView({ from, to }, true);
      }
      this.lastScrolledIndex = index;
    } catch (e) {
      this.scrollPending = false;
      return;
    }

    // 等目标区域渲染出来再上高亮，最多重试 3 次
    window.setTimeout(() => {
      this.scrollPending = false;
      this.applyHighlightWithRetry(sentence, index, 3);
    }, 250);
  }

  private applyHighlightWithRetry(sentence: SentenceEntry, index: number, attemptsLeft: number): void {
    // 句子已经推进就放弃这次补高亮，由新句子接管
    if (this.activeSentenceIndex !== index || !this.enabled) return;
    const root = this.getSearchRoot();
    if (root) {
      const range = this.findTextRange(root, sentence.text);
      if (range) {
        this.applyRangeHighlight(range);
        return;
      }
    }
    if (attemptsLeft > 0) {
      window.setTimeout(() => this.applyHighlightWithRetry(sentence, index, attemptsLeft - 1), 300);
    }
  }
}

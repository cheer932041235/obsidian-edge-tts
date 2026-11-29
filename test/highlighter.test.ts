import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { ReadingHighlighter } from '../src/modules/reading-highlighter';

// 用 jsdom 仿真渲染后的阅读视图 DOM（TreeWalker/Range 都是真实实现）
const dom = new JSDOM('<!doctype html><html><body></body></html>');
(globalThis as any).document = dom.window.document;
(globalThis as any).window = dom.window;
(globalThis as any).NodeFilter = dom.window.NodeFilter;
(globalThis as any).Node = dom.window.Node;

function makeRoot(html: string): HTMLElement {
  const root = dom.window.document.createElement('div');
  root.innerHTML = html;
  return root as unknown as HTMLElement;
}

function findRange(hl: ReadingHighlighter, root: HTMLElement, target: string): Range | null {
  return (hl as any).findTextRange(root, target);
}

test('高亮匹配：整句被加粗拆进多个节点时仍能整句命中（3.7.3 回归）', () => {
  const hl = new ReadingHighlighter();
  const root = makeRoot('<p>可以理解为<strong>贴在电脑上的便利贴</strong>，任何程序都能看到上面写了什么。</p>');
  const target = '可以理解为贴在电脑上的便利贴，任何程序都能看到上面写了什么。';
  const range = findRange(hl, root, target);
  assert.ok(range, '应能跨节点命中整句');
  assert.equal(range!.toString(), target, '高亮范围应覆盖整句而非短前缀');
});

test('高亮匹配：跨三个节点的中段文字，Range 边界映射正确', () => {
  const hl = new ReadingHighlighter();
  const root = makeRoot('<p>AB<strong>CD</strong>EF</p>');
  const range = findRange(hl, root, 'BCDE');
  assert.ok(range);
  assert.equal(range!.toString(), 'BCDE');
});

test('高亮匹配：短语在前文重复时优先命中锚点之后的出现（"跳回开头"回归）', () => {
  const hl = new ReadingHighlighter();
  const root = makeRoot([
    '<p>可以理解为第一次出现的位置。</p>',
    '<p>中间隔着很多别的内容。</p>',
    '<p>可以理解为第二次出现的位置。</p>',
  ].join(''));

  // 先命中第二次出现的整句，建立"朗读已推进到这里"的锚点
  const full = findRange(hl, root, '可以理解为第二次出现的位置。');
  assert.ok(full);

  // 再来一个前文也有的短语：必须命中锚点之后的那次，而不是跳回开头
  const short = findRange(hl, root, '可以理解为');
  assert.ok(short);
  const paragraphs = Array.from(root.querySelectorAll('p'));
  assert.equal(
    short!.startContainer.parentElement,
    paragraphs[2],
    '短语应命中第三段（锚点之后），而不是第一段'
  );
});

test('高亮匹配：目标只存在于锚点之前时全局兜底仍能命中（后退 10 秒场景）', () => {
  const hl = new ReadingHighlighter();
  const root = makeRoot('<p>独一无二的开头句子。</p><p>后面的普通内容在继续。</p>');
  // 把锚点推到后面
  assert.ok(findRange(hl, root, '后面的普通内容在继续。'));
  // 倒带回只在前文出现的句子：应全局回退命中
  const back = findRange(hl, root, '独一无二的开头句子。');
  assert.ok(back, '锚点之后找不到时应全局回退');
  assert.equal(back!.toString(), '独一无二的开头句子。');
});

test('高亮匹配：DOM 里不存在的句子返回 null（虚拟渲染未加载区域）', () => {
  const hl = new ReadingHighlighter();
  const root = makeRoot('<p>页面上只有这一句。</p>');
  assert.equal(findRange(hl, root, '这句话在页面上根本不存在。'), null);
});

test('高亮匹配：渲染文本与净文本尾部略有差异时用前缀命中', () => {
  const hl = new ReadingHighlighter();
  // 模拟句尾带脚注角标等渲染差异：整句失败 → 60/30/16/8 前缀兜底
  const root = makeRoot('<p>这一句话的主体部分完全一致但是尾巴不一样[1]。</p>');
  const range = findRange(hl, root, '这一句话的主体部分完全一致但是尾巴不一样。');
  assert.ok(range, '应通过前缀兜底命中');
  assert.ok(range!.toString().startsWith('这一句话的主体'), '命中的应是句子开头部分');
});

test('句子索引：按估算偏移二分定位当前句', () => {
  const hl = new ReadingHighlighter() as any;
  hl.sentences = [
    { text: '第一句。', start: 0, end: 10 },
    { text: '第二句。', start: 10, end: 25 },
    { text: '第三句。', start: 25, end: 40 },
  ];
  assert.equal(hl.findSentenceIndex(0), 0);
  assert.equal(hl.findSentenceIndex(9), 0);
  assert.equal(hl.findSentenceIndex(10), 1);
  assert.equal(hl.findSentenceIndex(24), 1);
  assert.equal(hl.findSentenceIndex(39), 2);
  assert.equal(hl.findSentenceIndex(999), 2, '越界偏移应收敛到最后一句');
});

test('高亮匹配：锚点越界（DOM 重渲染变短）时全局兜底不受影响', () => {
  const hl = new ReadingHighlighter();
  (hl as any).lastDomMatchOffset = 999999;
  const root = makeRoot('<p>锚点失效后依然要能找到这句。</p>');
  const range = findRange(hl, root, '锚点失效后依然要能找到这句。');
  assert.ok(range);
  assert.equal(range!.toString(), '锚点失效后依然要能找到这句。');
});

test('会话开始：句子表偏移连续覆盖全文、文本已去空白', () => {
  const hl = new ReadingHighlighter() as any;
  const spoken = '第一句。  第二句！\n\n第三句？';
  hl.start(spoken, {});
  const sentences = hl.sentences as { text: string; start: number; end: number }[];
  assert.ok(sentences.length >= 3);
  assert.equal(sentences[0].start, 0);
  assert.equal(sentences[sentences.length - 1].end, spoken.length, '末句 end 应到达文本末尾');
  for (let i = 1; i < sentences.length; i++) {
    assert.ok(sentences[i].start >= sentences[i - 1].end, '句子区间不应重叠');
  }
  assert.ok(sentences.every(s => s.text === s.text.trim()), '句子文本应已去空白');
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  splitTextForTTS,
  splitIntoSentencePieces,
  locateTextInContent,
  getUtf8ByteSize,
} from '../src/utils';

const MAX = 4096 - 100;

// ==================== getUtf8ByteSize ====================

test('字节计算：与 Buffer.byteLength 一致（ASCII/中文/emoji 混合）', () => {
  const samples = ['hello', '传感器模拟实验', '结果📊提升15%', 'a中b🎉c', ''];
  for (const s of samples) {
    assert.equal(getUtf8ByteSize(s), Buffer.byteLength(s, 'utf-8'), `样本: ${s}`);
  }
});

// ==================== splitIntoSentencePieces ====================

test('切句：任意文本拼回后与原文完全一致（无损）', () => {
  const samples = [
    '第一句。第二句！第三句？最后一句',
    'First. Second! Third? tail',
    '带换行\n的文本\n\n多空行。结尾',
    '无任何标点的一整段中文内容',
    '',
  ];
  for (const s of samples) {
    assert.equal(splitIntoSentencePieces(s).join(''), s, `样本: ${s}`);
  }
});

test('切句：中文句末标点后正确断开（不要求空格）', () => {
  const pieces = splitIntoSentencePieces('第一句。第二句！第三句？');
  assert.deepEqual(pieces.filter(p => p.length > 0), ['第一句。', '第二句！', '第三句？']);
});

// ==================== splitTextForTTS ====================

test('切分：典型中文长文所有块不超限、内容无损、首块小', () => {
  const zh = ('传感器模拟是课程核心。我们讨论采样原理，然后分析噪声来源。\n- 要点一：采样频率决定奈奎斯特极限\n- 要点二：量化误差与位深有关\n').repeat(180);
  const chunks = splitTextForTTS(zh, MAX, 800);
  assert.ok(chunks.every(c => getUtf8ByteSize(c) <= MAX), '存在超限块');
  assert.ok(getUtf8ByteSize(chunks[0]) <= 800, '首块超过 800 字节');
  assert.equal(chunks.join(''), zh, '内容有损');
});

test('切分：完全无标点无空格的中文长段也不产超限块（旧实现的致命场景）', () => {
  const noPunct = '高原藏医分诊系统采用三维可视化技术呈现人体经络'.repeat(500);
  const chunks = splitTextForTTS(noPunct, MAX, 800);
  assert.ok(chunks.every(c => getUtf8ByteSize(c) <= MAX));
  assert.equal(chunks.join(''), noPunct);
});

test('切分：英文长文所有块不超限、内容无损', () => {
  const en = ('This is a sentence about sensors. It covers sampling and noise! Does it work? Yes.\n').repeat(300);
  const chunks = splitTextForTTS(en, MAX, 800);
  assert.ok(chunks.every(c => getUtf8ByteSize(c) <= MAX));
  assert.equal(chunks.join(''), en);
});

test('切分：短文本原样单块返回', () => {
  const chunks = splitTextForTTS('只有一句话。', MAX, 800);
  assert.deepEqual(chunks, ['只有一句话。']);
});

test('切分：纯空白输入返回空数组', () => {
  assert.deepEqual(splitTextForTTS('   \n\n  ', MAX, 800), []);
});

test('切分：emoji 等多字节字符不会被从中间切断', () => {
  const text = '实验结果如下📊：准确率提升了15%。'.repeat(400);
  const chunks = splitTextForTTS(text, MAX, 800);
  assert.ok(chunks.every(c => getUtf8ByteSize(c) <= MAX));
  assert.equal(chunks.join(''), text);
});

// ==================== locateTextInContent ====================

const RAW = [
  '# 科研绘图：AI 能自动做什么',
  '',
  '**本篇核心**：很多人默认"跟 AI 说清楚要什么"。',
  '',
  '先诚实面对这个误解本身：第一次用 AI 画图，很自然会类比。',
  '',
  '「环境变量」就是操作系统里的一组「全局设置」。可以理解为**贴在电脑上的便利贴**，任何程序都能看到。',
].join('\n');

test('定位：正文完整选段直接命中', () => {
  const idx = locateTextInContent(RAW, '先诚实面对这个误解本身');
  assert.equal(idx, RAW.indexOf('先诚实'));
});

test('定位：选段跨加粗边界时用前缀兜底命中（渲染文本无 ** 号）', () => {
  // 阅读视图里用户选中的是渲染后的文字，原文里夹着 ** 导致整段匹配失败
  const idx = locateTextInContent(RAW, '可以理解为贴在电脑上的便利贴，任何程序');
  assert.ok(idx >= 0, '应通过前缀兜底命中');
  assert.equal(RAW.slice(idx, idx + 5), '可以理解为');
});

test('定位：searchFrom 锚点之前的出现会被跳过', () => {
  const content = '可以理解为甲。中间内容。可以理解为乙。';
  const second = content.indexOf('可以理解为乙');
  const idx = locateTextInContent(content, '可以理解为', second - 2);
  assert.equal(idx, second);
});

test('定位：找不到返回 -1，空选区返回 -1', () => {
  assert.equal(locateTextInContent(RAW, '这段文字根本不存在于原文之中'), -1);
  assert.equal(locateTextInContent(RAW, '   '), -1);
});

test('定位：多行选区取首行定位', () => {
  const idx = locateTextInContent(RAW, '先诚实面对这个误解本身：第一次用 AI 画图\n（第二行是渲染视图里的别的内容）');
  assert.equal(idx, RAW.indexOf('先诚实'));
});

// ==================== 边界刁难用例 ====================

test('切分：首句本身超过首块上限时不崩、仍不超硬上限', () => {
  const longFirst = '这是一个没有任何标点一直延续下去的超长首句'.repeat(20) + '。后面是正常句子。';
  const chunks = splitTextForTTS(longFirst, MAX, 800);
  assert.ok(chunks.every(c => getUtf8ByteSize(c) <= MAX));
  assert.equal(chunks.join(''), longFirst);
});

test('切句：CRLF 换行符文本无损', () => {
  const s = '第一句。\r\n第二句！\r\n\r\n第三段';
  assert.equal(splitIntoSentencePieces(s).join(''), s);
});

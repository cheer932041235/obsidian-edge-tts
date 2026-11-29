import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { runInThisContext } from 'node:vm';
import { patchDesktopSpeechTransport } from '../scripts/edge-read-aloud.mjs';

// 回归绊线：这些是修过的真实 bug，一旦有人（包括 AI）把老写法改回去，测试立刻爆红
// 注意：runner 以项目根为 cwd 执行，这里不用 __dirname（打包后会指向 .build）
const SRC = path.join(process.cwd(), 'src');
const read = (rel: string) => fs.readFileSync(path.join(SRC, rel), 'utf-8');

test('Edge TTS 使用新合成地址并把握手 403 返回给调用者', { timeout: 2000 }, async () => {
  let endpoint: URL | undefined;
  let requestDestroyed = false;
  let handshakeTimeout = 0;
  class RefusingSocket extends EventEmitter {
    constructor(url: string, options: { handshakeTimeout: number }) {
      super();
      endpoint = new URL(url);
      handshakeTimeout = options.handshakeTimeout;
      queueMicrotask(() => this.emit('unexpected-response',
        { destroy: () => { requestDestroyed = true; } },
        { statusCode: 403 },
      ));
    }
  }

  const packagePath = createRequire(path.resolve('package.json')).resolve('edge-tts-universal');
  const packageRequire = createRequire(packagePath);
  const patched = patchDesktopSpeechTransport(fs.readFileSync(packagePath, 'utf-8'));
  const dependency = { exports: {} as typeof import('edge-tts-universal') };
  const load = runInThisContext(`(function (require, module, exports) { ${patched}\n })`);
  load((id: string) => id === 'isomorphic-ws' ? RefusingSocket : packageRequire(id), dependency, dependency.exports);

  const request = new dependency.exports.Communicate('测试');
  await assert.rejects(request.stream().next(), /HTTP 403/);
  assert.equal(endpoint?.host, 'api.msedgeservices.com');
  assert.equal(endpoint?.pathname, '/tts/cognitiveservices/websocket/v1');
  assert.ok(endpoint?.searchParams.has('Ocp-Apim-Subscription-Key'));
  assert.equal(handshakeTimeout, 12000);
  assert.ok(requestDestroyed);
});

test('绊线：播放路径禁止给 TTS 传变速（防止与 playbackRate 叠乘的双重加速）', () => {
  const audio = read('modules/audio-playback.ts');
  assert.ok(
    !/prosodyOptions\.rate\s*=\s*this\.settings\.playbackSpeed/.test(audio),
    'audio-playback.ts 里重新出现了 prosody 变速赋值——语速必须只走 audioElement.playbackRate'
  );
});

test('绊线：setPlaybackSpeed 必须同时设置 defaultPlaybackRate（防止分段切换后语速重置）', () => {
  const audio = read('modules/audio-playback.ts');
  assert.ok(
    audio.includes('this.audioElement.defaultPlaybackRate = nextSpeed'),
    'defaultPlaybackRate 丢失——分段播放 load() 后语速会被重置回 1.0'
  );
});

test('绊线：字节计算禁止用 new Blob().size（O(n²) 性能坑）', () => {
  for (const rel of ['modules/audio-playback.ts', 'modules/chunked-generator.ts', 'utils.ts']) {
    // 只检查代码行，忽略注释（注释里允许提及旧写法作说明）
    const codeLines = read(rel)
      .split('\n')
      .filter(line => !line.trim().startsWith('//') && !line.trim().startsWith('*'));
    assert.ok(
      !codeLines.some(line => /new Blob\(\[[^\]]*\]\)\.size/.test(line)),
      `${rel} 里重新出现了 Blob 字节计算——统一用 getUtf8ByteSize`
    );
  }
});

test('绊线：队列接续必须走可取消的 scheduleQueueAdvance（防止停止后队列自动续播）', () => {
  const audio = read('modules/audio-playback.ts');
  assert.ok(
    !/setTimeout\(\(\)\s*=>\s*this\.playNextInQueue\(\),\s*\d+\)/.test(audio),
    '出现了裸 setTimeout 队列接续——必须用 scheduleQueueAdvance 以便停止时取消'
  );
  assert.ok(audio.includes('scheduleQueueAdvance'), 'scheduleQueueAdvance 不见了');
});

test('绊线：audio 元素一次性监听器必须走登记表（防止陈旧 error 回调劫持播放器）', () => {
  const audio = read('modules/audio-playback.ts');
  assert.ok(audio.includes('addTransientAudioListener'), '监听器登记表被移除');
  assert.ok(audio.includes('clearTransientAudioListeners'), '停止时的监听器清理被移除');
});

test('绊线：面板按钮必须阻止 mousedown 抢焦点（防止编辑器光标/选区丢失）', () => {
  const panel = read('ui/PlaybackPanelView.ts');
  assert.ok(
    /mousedown[^\n]*preventDefault/.test(panel),
    '面板按钮的 mousedown preventDefault 被移除——点按钮会抢走编辑器焦点'
  );
});

test('绊线：面板状态更新必须走增量同步，不许整体重建 DOM', () => {
  const panel = read('ui/PlaybackPanelView.ts');
  const updateBody = panel.split('updatePlaybackState')[1]?.slice(0, 300) ?? '';
  assert.ok(
    !updateBody.includes('buildPanel') && !updateBody.includes('empty()'),
    'updatePlaybackState 里出现整体重建——播放中会销毁正在拖动的滑块'
  );
});

test('绊线：从选中处朗读必须区分阅读视图（preview 下编辑器光标不可信）', () => {
  const main = read('main.ts');
  assert.ok(
    main.includes("getMode() === 'preview'") && main.includes('window.getSelection'),
    '阅读视图的选区定位逻辑被移除——preview 模式下会永远从标题开始读'
  );
});

test('绊线：TTS 流必须支持取消（防止僵尸连接积累）', () => {
  const wrapper = read('modules/tts-client-wrapper.ts');
  assert.ok(wrapper.includes('cancel()') && wrapper.includes('cancelled'), 'TTS 流取消能力被移除');
  const audio = read('modules/audio-playback.ts');
  assert.ok(audio.includes('cancelActiveStreams'), '停止时的流取消被移除');
});

test('绊线：临时文件操作必须串行队列（防止旧删除误删新文件）', () => {
  const fileOps = read('modules/file-operations.ts');
  assert.ok(fileOps.includes('enqueueTempFileOp'), '临时文件串行队列被移除');
});

test('绊线：分段播放禁止 await 全部生成完成（防止面板防抖标志卡死数分钟）', () => {
  const audio = read('modules/audio-playback.ts');
  assert.ok(
    !/await\s+generationPromise/.test(audio) && !/await\s+this\.generateProgressiveChunks/.test(audio),
    'startPlayback 又在等待全部分段生成——首段开播就必须返回，否则播放期间朗读按钮全部失灵'
  );
});

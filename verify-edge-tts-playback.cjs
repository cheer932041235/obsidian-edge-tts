const fs = require('fs');
const path = require('path');
const Module = require('node:module');

async function verifyPackageAudio(Communicate, proxy) {
  const options = { voice: 'zh-CN-XiaoxiaoNeural' };
  if (proxy) options.proxy = proxy;
  const communicate = new Communicate('你好，这是 Obsidian Edge TTS 插件的真实播放链路验证。', options);
  const chunks = [];
  for await (const chunk of communicate.stream()) {
    if (chunk.type === 'audio' && chunk.data) {
      chunks.push(Buffer.from(chunk.data));
    }
  }
  const audio = Buffer.concat(chunks);
  if (audio.length < 10000) {
    throw new Error(`Generated audio is too small: ${audio.length} bytes`);
  }
  const outputDir = path.join(__dirname, 'work');
  fs.mkdirSync(outputDir, { recursive: true });
  const output = path.join(outputDir, proxy ? 'edge-tts-verify-proxy.mp3' : 'edge-tts-verify-direct.mp3');
  fs.writeFileSync(output, audio);
  return { bytes: audio.length, output };
}

function verifyBundle() {
  const bundlePath = path.join(process.cwd(), 'main.js');
  const bundle = fs.readFileSync(bundlePath, 'utf8');
  const playbackSource = fs.readFileSync(path.join(process.cwd(), 'src', 'modules', 'audio-playback.ts'), 'utf8');
  const checks = {
    hasEdgeHeaders: bundle.includes('chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold'),
    hasProxyAgent: bundle.includes('https-proxy-agent'),
    hasBrowserBuildMarker: bundle.includes('Universal build - proxy and environment detection removed'),
    usesReliableFallback: playbackSource.includes('const useMSE = false'),
    hasStreamErrorHandler: playbackSource.includes("readable.on('error'"),
  };
  if (!checks.hasEdgeHeaders || !checks.hasProxyAgent || checks.hasBrowserBuildMarker || !checks.usesReliableFallback || !checks.hasStreamErrorHandler) {
    throw new Error(`Bundle verification failed: ${JSON.stringify(checks)}`);
  }
  return checks;
}

(async () => {
  const bundle = verifyBundle();
  const { patchDesktopSpeechTransport } = await import('./scripts/edge-read-aloud.mjs');
  const entry = require.resolve('edge-tts-universal');
  const speechClient = new Module(entry, module);
  speechClient.require = Module.createRequire(entry);
  speechClient._compile(patchDesktopSpeechTransport(fs.readFileSync(entry, 'utf8')), entry);
  const { Communicate } = speechClient.exports;
  const direct = await verifyPackageAudio(Communicate);
  const proxyUrl = process.argv[2];
  const proxy = proxyUrl ? await verifyPackageAudio(Communicate, proxyUrl) : null;
  console.log(JSON.stringify({ ok: true, bundle, direct, proxy }, null, 2));
})().catch((error) => {
  console.error(error && error.stack ? error.stack : error);
  process.exit(1);
});

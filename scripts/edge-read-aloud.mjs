import { readFile } from 'node:fs/promises';

const originalEndpoint = 'var WSS_URL = `wss://${BASE_URL}/edge/v1?TrustedClientToken=${TRUSTED_CLIENT_TOKEN}`;';
const migratedEndpoint = 'var WSS_URL = `wss://api.msedgeservices.com/tts/cognitiveservices/websocket/v1?Ocp-Apim-Subscription-Key=${TRUSTED_CLIENT_TOKEN}`;';
const originalHandshake = 'await new Promise((resolve) => websocket.on("open", resolve));';
const originalTimeout = 'timeout: this.connectionTimeout,';

const handshake = `await new Promise((resolve, reject) => {
      websocket.once("open", resolve);
      websocket.once("unexpected-response", (request, response) => {
        reject(new WebSocketError("Edge TTS handshake rejected: HTTP " + response.statusCode));
        request.destroy();
      });
      websocket.once("error", reject);
      websocket.once("close", (code) => {
        reject(new WebSocketError("Edge TTS connection closed before opening: " + code));
      });
    });`;

// edge-tts-universal#28: keep the desktop streaming client and update its synthesis handshake.
export function patchDesktopSpeechTransport(source) {
  if (![originalEndpoint, originalHandshake, originalTimeout].every(line => source.includes(line))) {
    throw new Error('Review the Edge Read Aloud patch before changing edge-tts-universal 1.3.2.');
  }
  return source
    .replace(originalEndpoint, migratedEndpoint)
    .replace(originalTimeout, 'handshakeTimeout: this.connectionTimeout ?? 12000,')
    .replace(originalHandshake, handshake);
}

export const desktopSpeechTransport = {
  name: 'desktop-edge-read-aloud',
  setup(build) {
    build.onLoad({ filter: /[/\\]edge-tts-universal[/\\]dist[/\\]index\.cjs$/ }, async ({ path }) => ({
      contents: patchDesktopSpeechTransport(await readFile(path, 'utf8')),
      loader: 'js',
    }));
  },
};

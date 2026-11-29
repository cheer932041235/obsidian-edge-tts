// 测试运行器：esbuild 打包（obsidian 指向测试桩）→ node 执行
import esbuild from 'esbuild';
import { spawnSync } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const outfile = path.join(__dirname, '.build', 'tests.cjs');

await esbuild.build({
  entryPoints: [path.join(__dirname, 'all.test.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node18',
  outfile,
  alias: { obsidian: path.join(__dirname, 'obsidian-mock.ts') },
  external: ['jsdom'],
  sourcemap: 'inline',
  logLevel: 'warning',
});

const result = spawnSync(process.execPath, ['--enable-source-maps', outfile], {
  stdio: 'inherit',
  cwd: path.join(__dirname, '..'),
});
process.exit(result.status ?? 1);

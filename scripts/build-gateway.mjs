import { spawnSync } from 'node:child_process';
import { mkdirSync, copyFileSync, chmodSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve, join } from 'node:path';

const root = fileURLToPath(new URL('../', import.meta.url));
const gateway = join(root, 'gateway');
// 发布产物不能嵌入本机用户名和依赖源码绝对路径。
const home = process.env.HOME || '';
const remaps = [`--remap-path-prefix=${root}=/source/powertools`, ...(home ? [`--remap-path-prefix=${home}=/home/build`] : [])];
const result = spawnSync('cargo', ['build', '--release', '--locked', '--manifest-path', join(gateway, 'Cargo.toml')], {
  stdio: 'inherit', env: { ...process.env, RUSTFLAGS: [process.env.RUSTFLAGS || '', ...remaps].join(' ') }
});
if (result.error || result.status !== 0) throw new Error('网关内核构建失败');
const bin = join(gateway, 'bin');
mkdirSync(bin, { recursive: true });
const targetDir = process.env.CARGO_TARGET_DIR ? resolve(process.env.CARGO_TARGET_DIR) : join(gateway, 'target');
copyFileSync(join(targetDir, 'release', 'agyhub'), join(bin, 'agyhub'));
chmodSync(join(bin, 'agyhub'), 0o755);
console.log('网关内核已构建，尚未安装或启停服务');

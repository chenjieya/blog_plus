import { mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { zipDirectory } from './zip.mjs';

await mkdir(new URL('../dist/', import.meta.url), { recursive: true });
await zipDirectory(fileURLToPath(new URL('../content/themes/source/', import.meta.url)), new URL('../dist/source.zip', import.meta.url));
console.log('Ghost 官方 Source 主题已打包：dist/source.zip');

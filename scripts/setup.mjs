import { readFile, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';

const template = await readFile(new URL('../.env.example', import.meta.url), 'utf8');
try {
    await writeFile(new URL('../.env', import.meta.url), template
        .replace('replace-with-random-password', randomBytes(24).toString('hex'))
        .replace('replace-with-another-random-password', randomBytes(24).toString('hex')), { flag: 'wx', mode: 0o600 });
    console.log('已创建 .env 和随机数据库密码。生产部署前请设置 GHOST_URL 和 SMTP。');
} catch (error) {
    if (error.code !== 'EEXIST') throw error;
    console.log('.env 已存在，保留现有配置。');
}

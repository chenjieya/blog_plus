import {spawn} from 'node:child_process';
import {readFile, writeFile, mkdir, access} from 'node:fs/promises';
import {createWriteStream} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseEnv} from 'node:util';

const root = fileURLToPath(new URL('../', import.meta.url));
const args = process.argv.slice(2);
if (args.includes('--test')) {
    const workerSource = await readFile(path.join(root, 'scripts', 'migrate-content.cjs'), 'utf8');
    const tests = await readFile(path.join(root, 'scripts', 'migrate-content.test.cjs'), 'utf8');
    await run('docker', ['compose', '-f', 'compose.dev.yml', 'exec', '-T', 'ghost', 'node'], {
        input: `globalThis.migrationWorkerSource = ${JSON.stringify(workerSource)};\n${tests}`, progress: true
    });
    process.exit(0);
}
if (args.includes('--help')) {
    console.log('用法：npm run migrate -- --host 用户@服务器 --identity 私钥绝对路径 --remote-dir /绝对部署目录 --target-url https://正式域名 --owner-email 正式管理员邮箱 [--apply] [--remove-examples] [--snapshot 本地快照路径]');
    console.log('默认仅预检。--apply 才导入；按 UUID 跳过已有文章，不创建或修改管理员。--remove-examples 仅清理 Coming soon 和 About this site 示例。');
    process.exit(0);
}
const flags = new Set(['--apply', '--remove-examples']);
const values = new Map();
for (let i = 0; i < args.length; i++) {
    const key = args[i];
    if (flags.has(key)) values.set(key, true);
    else {
        if (!['--host', '--identity', '--remote-dir', '--target-url', '--owner-email', '--snapshot'].includes(key) || !args[i + 1] || args[i + 1].startsWith('--')) throw new Error(`参数无效：${key}`);
        values.set(key, args[++i]);
    }
}
for (const key of ['--host', '--identity', '--remote-dir', '--target-url', '--owner-email']) if (!values.has(key)) throw new Error(`缺少 ${key}`);
const host = values.get('--host'), identity = path.resolve(values.get('--identity'));
const remoteDir = values.get('--remote-dir'), targetUrl = values.get('--target-url').replace(/\/$/, '');
if (!/^[a-zA-Z0-9_.-]+@[a-zA-Z0-9.-]+$/.test(host)) throw new Error('SSH 目标格式必须为 用户@服务器');
if (!remoteDir.startsWith('/') || !/^\/[a-zA-Z0-9_./-]+$/.test(remoteDir) || path.posix.normalize(remoteDir) !== remoteDir) throw new Error('生产部署目录无效');
if (new URL(targetUrl).protocol !== 'https:' || new URL(targetUrl).origin !== targetUrl) throw new Error('正式 URL 必须为 HTTPS 域名，不包含路径');
await access(identity);
const sshArgs = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', '-i', identity];
const quote = value => "'" + String(value).replaceAll("'", "'\"'\"'") + "'";

function run(command, arguments_, {input, outputFile, progress = false} = {}) {
    return new Promise((resolve, reject) => {
        const child = spawn(command, arguments_, {cwd: root, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe']});
        const chunks = [], errors = [];
        const stream = outputFile ? createWriteStream(outputFile, {mode: 0o600}) : null;
        let streamError;
        stream?.on('error', error => { streamError = error; child.kill(); });
        child.stdout.on('data', chunk => { if (progress) process.stdout.write(chunk); else if (!stream) chunks.push(chunk); });
        if (stream) child.stdout.pipe(stream);
        child.stderr.on('data', chunk => { errors.push(chunk); if (progress) process.stderr.write(chunk); });
        child.on('error', reject);
        child.stdin.on('error', () => {});
        child.stdin.end(input);
        child.on('close', async code => {
            if (stream && !stream.closed) await new Promise(done => stream.on('close', done));
            if (streamError) return reject(streamError);
            if (code !== 0) return reject(new Error(`${command} 失败 (${code})：${Buffer.concat(errors).toString().slice(-2000)}`));
            resolve(Buffer.concat(chunks).toString('utf8'));
        });
    });
}
const ssh = (command, options) => run('ssh', [...sshArgs, host, command], options);
const runId = new Date().toISOString().replace(/[-:.]/g, '');
const localRun = path.join(root, '.local', 'migrations', runId);
await mkdir(localRun, {recursive: true, mode: 0o700});
const worker = await readFile(path.join(root, 'scripts', 'migrate-content.cjs'), 'utf8');
let bundlePath, archivePath;
if (values.has('--snapshot')) {
    bundlePath = path.resolve(values.get('--snapshot'));
    archivePath = path.join(path.dirname(bundlePath), 'media.tar.gz');
    await access(archivePath);
} else {
    const env = parseEnv(await readFile(path.join(root, '.env'), 'utf8'));
    const sourceUrl = `http://localhost:${env.GHOST_PORT || '2368'}`;
    console.log('导出本地文章、标签、修订记录和公开站点设置……');
    const snapshot = await run('docker', ['compose', '-f', 'compose.dev.yml', 'exec', '-T', 'ghost', 'node', '-', 'export', sourceUrl], {input: worker});
    JSON.parse(snapshot);
    bundlePath = path.join(localRun, 'snapshot.json');
    archivePath = path.join(localRun, 'media.tar.gz');
    await writeFile(bundlePath, snapshot, {mode: 0o600});
    await run('docker', ['compose', '-f', 'compose.dev.yml', 'exec', '-T', 'ghost', 'tar', '-czf', '-', '-C', '/var/lib/ghost/content', 'images', 'media', 'files'], {outputFile: archivePath});
}
const bundle = JSON.parse(await readFile(bundlePath, 'utf8'));
const remoteRun = `${remoteDir}/.local/migrations/${runId}`;
const removeExamples = values.has('--remove-examples') ? 'remove-examples' : 'keep-examples';
await ssh(`umask 077; mkdir -p ${quote(remoteRun)}; chmod 755 ${quote(remoteRun)}`);
for (const [file, name] of [[bundlePath, 'snapshot.json'], [archivePath, 'media.tar.gz'], [path.join(root, 'scripts', 'migrate-content.cjs'), 'migrate-content.cjs'], [path.join(root, 'scripts', 'migrate-production.sh'), 'migrate-production.sh']]) {
    console.log(`上传 ${name}……`);
    await run('scp', [...sshArgs, file, `${host}:${remoteRun}/${name}`]);
}
await ssh(`chmod 644 ${quote(remoteRun + '/snapshot.json')} ${quote(remoteRun + '/media.tar.gz')} ${quote(remoteRun + '/migrate-content.cjs')}`);
const invocation = [quote(remoteRun + ':/migration:ro'), 'ghost', '/migration/migrate-content.cjs', 'plan', '/migration/snapshot.json', quote(targetUrl), quote(values.get('--owner-email')), removeExamples].join(' ');
const result = await ssh(`cd ${quote(remoteDir)} && docker compose run --rm --no-deps -T --entrypoint node --volume ${invocation}`);
console.log('迁移预检：' + result.trim());
await writeFile(path.join(localRun, 'plan.json'), result, {mode: 0o600});
if (values.has('--apply')) {
    console.log('开始备份并迁移；正式站会短暂停止 Ghost，完成后自动恢复。');
    await ssh(`bash ${quote(remoteRun + '/migrate-production.sh')} ${quote(remoteDir)} ${quote(remoteRun)} ${quote(targetUrl)} ${quote(values.get('--owner-email'))} ${removeExamples}`, {progress: true});
    console.log(`迁移完成：${bundle.posts.length} 篇来源文章，${bundle.media.length} 个媒体文件；未创建或修改管理员。`);
} else console.log(`仅完成预检，未修改正式内容。复用快照：--snapshot ${bundlePath}`);
console.log(`本地记录：${localRun}\n服务器记录：${remoteRun}`);

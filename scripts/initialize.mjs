import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { loadEnvFile } from 'node:process';

loadEnvFile(new URL('../.env', import.meta.url));
// This helper configures a local installation only. Production owners use Ghost Admin.
const port = process.env.GHOST_PORT || '2368';
if (!/^\d{1,5}$/.test(port) || Number(port) > 65535 || Number(port) < 1) throw new Error('GHOST_PORT 必须是有效端口。');
const origin = `http://localhost:${port}`;
const navigationOnly = process.argv.includes('--navigation-only');
const categories = [
    { name: 'AI', slug: 'ai' },
    { name: '古法编程', slug: 'traditional-programming' },
    { name: '想法', slug: 'thoughts' },
    { name: '生活', slug: 'life' }
];
const credentialsFile = new URL(`../.local/admin-${port}.json`, import.meta.url);
let cookie = '';

async function request(route, { method = 'GET', body } = {}) {
    const response = await fetch(`${origin}/ghost/api/admin${route}`, {
        method,
        headers: { Origin: origin, 'Accept-Version': 'v6.0', ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) },
        body: body ? JSON.stringify(body) : undefined
    });
    const cookies = response.headers.getSetCookie();
    if (cookies.length) cookie = cookies.map((value) => value.split(';')[0]).join('; ');
    const text = await response.text();
    if (!response.ok) throw new Error(`Ghost ${route} (${response.status}): ${text.slice(0, 600)}`);
    return text && response.headers.get('content-type')?.includes('application/json') ? JSON.parse(text) : {};
}

const { setup } = await request('/authentication/setup/');
const freshInstall = !setup[0].status;
if (navigationOnly && freshInstall) throw new Error('请先运行 npm run init 初始化本地站点。');
let credentials;
try { credentials = JSON.parse(await readFile(credentialsFile, 'utf8')); }
catch (error) {
    if (error.code !== 'ENOENT') throw error;
    if (!freshInstall) throw new Error('站点已有管理员，请登录后台启用 Source；此脚本不会接管已有账户。');
    credentials = { email: 'owner@localhost.test', password: randomBytes(30).toString('base64url') };
    await mkdir(new URL('../.local/', import.meta.url), { recursive: true });
    await writeFile(credentialsFile, JSON.stringify(credentials, null, 2), { flag: 'wx', mode: 0o600 });
}
if (freshInstall) {
    await request('/authentication/setup/', { method: 'POST', body: { setup: [{ name: 'jie.chen', email: credentials.email, password: credentials.password, blogTitle: '笑容旅程' }] } });
}
await request('/session/', { method: 'POST', body: { username: credentials.email, password: credentials.password } });
if (!navigationOnly) await request('/themes/source/activate/', { method: 'PUT' });
if (freshInstall) {
    const settings = [
        { key: 'title', value: '笑容旅程' },
        { key: 'description', value: '写作、思考与记录。' },
        { key: 'locale', value: 'zh' },
        { key: 'timezone', value: 'Asia/Shanghai' },
        { key: 'accent_color', value: '#6513ac' },
        { key: 'facebook', value: null },
        { key: 'navigation', value: JSON.stringify([{ label: '首页', url: '/' }, { label: 'GitHub', url: 'https://github.com/chenjieya' }]) }
    ];
    await request('/settings/', { method: 'PUT', body: { settings } });
    // Remove only the automatic Ghost welcome post created during this fresh setup.
    const { posts } = await request('/posts/?filter=slug:coming-soon&include=authors');
    for (const post of posts) {
        if (post.authors.some((author) => author.email === credentials.email)) await request(`/posts/${post.id}/`, { method: 'DELETE' });
    }
    const { pages } = await request('/pages/?filter=slug:about&include=authors');
    for (const page of pages) {
        if (page.title === 'About this site' && page.authors.some((author) => author.email === credentials.email)) await request(`/pages/${page.id}/`, { method: 'DELETE' });
    }
}
if (freshInstall || navigationOnly) {
    const { tags } = await request('/tags/?limit=all');
    for (const category of categories) {
        const existing = tags.find(tag => tag.slug === category.slug);
        if (!existing) await request('/tags/', { method: 'POST', body: { tags: [category] } });
        else if (existing.name !== category.name) await request(`/tags/${existing.id}/`, { method: 'PUT', body: { tags: [{ name: category.name }] } });
    }
    const footerLinks = [
        { label: '注册', url: '/#/portal/signup' },
        ...categories.map(category => ({ label: category.name, url: `/tag/${category.slug}/` }))
    ];
    await request('/settings/', { method: 'PUT', body: { settings: [{ key: 'secondary_navigation', value: JSON.stringify(footerLinks) }] } });
}
console.log(navigationOnly ? '已配置页脚：注册、AI、古法编程、想法、生活。文章标签和正文未改动。' : `已启用官方 Source + Magazine。前台：${origin}/；后台：${origin}/ghost/`);
console.log(`本地管理员凭据：.local/admin-${port}.json（不会提交到 Git）。`);

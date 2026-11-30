import assert from 'node:assert/strict';
import { loadEnvFile } from 'node:process';

loadEnvFile(new URL('../.env', import.meta.url));
const origin = `http://localhost:${process.env.GHOST_PORT || '2368'}`;
const response = await fetch(`${origin}/`);
assert.equal(response.status, 200, '首页应正常响应');
const html = await response.text();
assert.match(html, /gh-header is-magazine/, '应使用 Source Magazine 首页');
assert.match(html, /gh-navigation is-left-logo/, '应使用居左 Logo 导航');
assert.match(html, /assets\/built\/source\.js/, '应加载 Source 官方脚本');
for (const [route, type] of [['/assets/built/screen.css', 'text/css'], ['/assets/built/source.js', 'javascript'], ['/rss/', 'xml']]) {
    const asset = await fetch(origin + route);
    assert.equal(asset.status, 200, route);
    assert.ok(asset.headers.get('content-type')?.includes(type), route);
}
assert.equal((await fetch(`${origin}/this-page-does-not-exist/`)).status, 404);
console.log('通过：Source 原生资源、Magazine 首页、居左导航、RSS 与 404。');

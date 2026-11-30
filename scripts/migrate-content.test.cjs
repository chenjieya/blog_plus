const {test, before, after} = require('node:test');
const assert = require('node:assert/strict');
const {randomUUID, randomBytes} = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const knex = require('/var/lib/ghost/current/node_modules/knex');
const {spawnSync} = require('node:child_process');
const loaded = {exports: {}};
new Function('require', 'module', 'exports', globalThis.migrationWorkerSource)(require, loaded, loaded.exports);
const migration = loaded.exports;
const source = migration.connect();
const options = {ownerEmail: 'existing-owner@example.test', targetUrl: 'https://migration.example.test', removeExamples: true};
const targetOwnerId = 'ffffffffffffffffffffff01';
const testTables = ['users', 'roles', 'roles_users', 'settings', 'tags', 'newsletters', 'posts', 'posts_tags', 'posts_authors', 'posts_meta', 'post_revisions', 'custom_theme_settings'];
let bundle, definitions, settings;
before(async () => {
    bundle = await migration.exportBundle(source, 'http://localhost:2368');
    definitions = await source('sqlite_master').select('name', 'sql').whereIn('name', testTables).where('type', 'table');
    settings = await source('settings').whereIn('key', bundle.settings.map(row => row.key));
});
after(() => source.destroy());

test('标准输入命令入口能够导出完整 JSON 快照', () => {
    const result = spawnSync(process.execPath, ['-', 'export', 'http://localhost:2368'], {
        input: globalThis.migrationWorkerSource, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 30000
    });
    assert.equal(result.status, 0, (result.stderr || '').slice(0, 300));
    assert.equal(JSON.parse(result.stdout).posts.length, bundle.posts.length);
});

async function fixture() {
    const db = knex({client: 'better-sqlite3', connection: {filename: ':memory:'}, useNullAsDefault: true});
    try {
    for (const definition of definitions) await db.raw(definition.sql);
    await db('users').insert({id: targetOwnerId, name: bundle.author.name, slug: 'existing-owner', email: options.ownerEmail,
        password: 'fixture-password-hash-must-not-change', status: 'active', created_at: '2026-01-01 00:00:00', updated_at: '2026-01-01 00:00:00'});
    const roleId = 'ffffffffffffffffffffff02';
    await db('roles').insert({id: roleId, name: 'Owner', description: 'Owner', created_at: '2026-01-01 00:00:00', updated_at: '2026-01-01 00:00:00'});
    await db('roles_users').insert({id: 'ffffffffffffffffffffff03', user_id: targetOwnerId, role_id: roleId});
    for (const row of settings) await db('settings').insert(row);
    const starter = {...bundle.posts[0], id: 'ffffffffffffffffffffff04', uuid: randomUUID(), title: 'Coming soon', slug: 'coming-soon', type: 'post', published_by: targetOwnerId};
    await db('posts').insert(starter);
    await db('posts_authors').insert({id: 'ffffffffffffffffffffff05', post_id: starter.id, author_id: targetOwnerId, sort_order: 0});
    return db;
    } catch (error) { await db.destroy(); throw new Error(`测试库准备失败：${error.code || 'unknown'}`); }
}

test('跨数据库映射保留现有管理员、文章状态、内容和修订作者', async () => {
    const db = await fixture();
    try {
        const beforeOwner = JSON.stringify(await db('users').first());
        const report = await migration.applyData(db, bundle, options);
        assert.equal(report.insert, bundle.posts.length);
        assert.equal(report.ownerPreserved, true);
        assert.equal(JSON.stringify(await db('users').first()), beforeOwner);
        assert.equal((await db('users').count('* as n').first()).n, 1);
        assert.equal((await db('posts').count('* as n').first()).n, bundle.posts.length);
        assert.equal((await db('post_revisions').count('* as n').first()).n, bundle.post_revisions.length);
        assert.equal((await db('posts_authors').whereNot('author_id', targetOwnerId).count('* as n').first()).n, 0);
        assert.equal((await db('post_revisions').whereNotNull('author_id').whereNot('author_id', targetOwnerId).count('* as n').first()).n, 0);
        for (const original of bundle.posts) {
            const actual = await db('posts').where('uuid', original.uuid).first();
            assert.equal(actual.status, original.status);
            assert.equal(actual.html, migration.rewrite(original.html, bundle.sourceUrl, options.targetUrl));
            assert.equal(actual.lexical, migration.rewrite(original.lexical, bundle.sourceUrl, options.targetUrl));
            assert.equal(actual.published_at, original.published_at);
        }
    } finally { await db.destroy(); }
});

test('重复执行按 UUID 跳过，保留已经在正式站修改的文章', async () => {
    const db = await fixture();
    try {
        await migration.applyData(db, bundle, options);
        await db('posts').where('uuid', bundle.posts[0].uuid).update({title: '正式站的新标题'});
        const report = await migration.applyData(db, bundle, options);
        assert.equal(report.insert, 0);
        assert.equal(report.skip, bundle.posts.length);
        assert.equal((await db('posts').count('* as n').first()).n, bundle.posts.length);
        assert.equal((await db('posts').where('uuid', bundle.posts[0].uuid).first()).title, '正式站的新标题');
        assert.equal((await db('post_revisions').count('* as n').first()).n, bundle.post_revisions.length);
    } finally { await db.destroy(); }
});

test('不同 UUID 的 slug 冲突时中止，不覆盖正式文章', async () => {
    const db = await fixture();
    try {
        await db('posts').update({slug: bundle.posts[0].slug, title: '正式站自己的文章'});
        await assert.rejects(migration.applyData(db, bundle, options), /slug 冲突/);
        assert.equal((await db('posts').count('* as n').first()).n, 1);
        assert.equal((await db('tags').count('* as n').first()).n, 0);
    } finally { await db.destroy(); }
});

test('事务中出现非法关联时回滚示例删除、标签插入及文章写入', async () => {
    const db = await fixture();
    try {
        const broken = structuredClone(bundle);
        broken.tags[0].parent_id = 'missing-parent';
        await assert.rejects(migration.applyData(db, broken, options), /标签父级缺失/);
        assert.equal((await db('posts').where('slug', 'coming-soon').count('* as n').first()).n, 1);
        assert.equal((await db('tags').count('* as n').first()).n, 0);
        assert.equal((await db('users').count('* as n').first()).n, 1);
    } finally { await db.destroy(); }
});

test('Owner 邮箱不匹配时拒绝执行，不创建新管理员', async () => {
    const db = await fixture();
    try {
        await assert.rejects(migration.applyData(db, bundle, {...options, ownerEmail: 'wrong@example.test'}), /Owner/);
        assert.equal((await db('users').count('* as n').first()).n, 1);
    } finally { await db.destroy(); }
});

test('媒体路径越界、同名文件内容冲突会被拒绝，URL 替换保留其他主机', () => {
    assert.throws(() => migration.safeMediaPath('../outside.png'), /媒体|越界/);
    assert.throws(() => migration.safeMediaPath('images/../../outside.png'), /越界/);
    assert.equal(migration.rewrite('http://localhost:2368/content/images/a.png http://localhost:23680/example', bundle.sourceUrl, options.targetUrl),
        'https://migration.example.test/content/images/a.png http://localhost:23680/example');
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'ghost-migration-test-'));
    try {
        fs.mkdirSync(path.join(temporary, 'images'));
        fs.writeFileSync(path.join(temporary, 'images', 'collision.png'), randomBytes(8));
        assert.throws(() => migration.checkMedia({media: [{path: 'images/collision.png', sha256: '0'.repeat(64)}]}, temporary), /同名媒体内容冲突/);
    } finally { fs.rmSync(temporary, {recursive: true, force: true}); }
});

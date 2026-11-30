const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {createHash, randomBytes} = require('node:crypto');
const {execFileSync} = require('node:child_process');

// Run inside the pinned Ghost container, reusing its database drivers.
const CONTENT = '/var/lib/ghost/content';
const TABLES = ['posts', 'tags', 'posts_tags', 'posts_authors', 'posts_meta', 'post_revisions'];
const SETTINGS = ['title', 'description', 'locale', 'timezone', 'accent_color', 'navigation', 'secondary_navigation',
    'facebook', 'twitter', 'logo', 'icon', 'cover_image', 'codeinjection_head', 'codeinjection_foot',
    'meta_title', 'meta_description', 'og_image', 'og_title', 'og_description', 'twitter_image', 'twitter_title',
    'twitter_description', 'active_theme'];
const id = () => randomBytes(12).toString('hex');
const check = (condition, message) => { if (!condition) throw new Error(message); };
const hash = data => createHash('sha256').update(data).digest('hex');

function connect() {
    const sqlite = process.env.database__client === 'sqlite3';
    return require('/var/lib/ghost/current/node_modules/knex')({
        client: sqlite ? 'better-sqlite3' : 'mysql2', useNullAsDefault: sqlite,
        connection: sqlite ? {filename: process.env.database__connection__filename} : {
            host: process.env.database__connection__host, user: process.env.database__connection__user,
            password: process.env.database__connection__password, database: process.env.database__connection__database,
            charset: 'utf8mb4', timezone: 'Z', dateStrings: true
        }
    });
}

async function owner(db, email) {
    const owners = await db('users').join('roles_users', 'users.id', 'roles_users.user_id')
        .join('roles', 'roles.id', 'roles_users.role_id').where('roles.name', 'Owner').select('users.*');
    check(owners.length === 1 && owners[0].email.toLowerCase() === email.toLowerCase(), '正式 Owner 不存在或邮箱不匹配；请先手动创建管理员');
    return owners[0];
}

function safeMediaPath(file) {
    check(typeof file === 'string' && !file.includes('\\') && !/[\r\n\0]/.test(file), '非法媒体路径');
    check(path.posix.normalize(file) === file && !file.startsWith('/') && !file.split('/').includes('..'), '媒体路径越界');
    check(/^(images|media|files)\//.test(file), '仅迁移 Ghost 图片、音视频和附件');
    return file;
}

function mediaManifest() {
    const result = [];
    function walk(folder) {
        for (const entry of fs.readdirSync(path.join(CONTENT, folder), {withFileTypes: true}).sort((a, b) => a.name.localeCompare(b.name))) {
            const file = folder + '/' + entry.name;
            check(!entry.isSymbolicLink(), '媒体目录不允许符号链接');
            if (entry.isDirectory()) walk(file);
            else if (entry.isFile()) {
                const bytes = fs.readFileSync(path.join(CONTENT, file));
                result.push({path: safeMediaPath(file), size: bytes.length, sha256: hash(bytes)});
            }
        }
    }
    for (const folder of ['images', 'media', 'files']) walk(folder);
    return result;
}

async function exportBundle(db, sourceUrl) {
    check(process.env.database__client === 'sqlite3', '导出仅支持项目的本地 SQLite 实例');
    const data = await db.transaction(async trx => {
        const users = await trx('users').select('id', 'name');
        const tables = {};
        for (const table of TABLES) tables[table] = await trx(table).select('*');
        for (const table of ['posts_products', 'collections_posts', 'comments', 'members', 'snippets', 'redirects']) {
            const count = await trx(table).count('* as n').first();
            check(Number(count.n) === 0, `${table} 存在额外数据，此内容迁移器尚未覆盖该类型，已停止以防遗漏`);
        }
        check(tables.posts.every(post => post.visibility === 'public' && !post.newsletter_id && ['draft', 'published'].includes(post.status)), '仅支持公开文章及草稿，且不能关联待发送邮件');
        const authorIds = new Set(tables.posts_authors.map(row => row.author_id));
        check(authorIds.size === 1, '当前迁移要求所有文章使用同一作者');
        const author = users.find(user => authorIds.has(user.id));
        check(author, '文章作者不存在');
        return {...tables, author, settings: await trx('settings').select('key', 'value').whereIn('key', SETTINGS),
            theme: await trx('custom_theme_settings').select('theme', 'key', 'type', 'value').where('theme', 'source')};
    });
    return {format: 1, ghostVersion: require('/var/lib/ghost/current/package.json').version,
        sourceUrl: new URL(sourceUrl).origin, exportedAt: new Date().toISOString(), ...data, media: mediaManifest()};
}

function validateBundle(bundle) {
    check(bundle.format === 1 && typeof bundle.ghostVersion === 'string', '迁移文件格式不支持');
    check(new URL(bundle.sourceUrl).origin === bundle.sourceUrl, '来源 URL 格式不正确');
    for (const table of TABLES) check(Array.isArray(bundle[table]), `缺少 ${table}`);
    check(Array.isArray(bundle.settings) && Array.isArray(bundle.theme) && Array.isArray(bundle.media), '缺少主题、站点或媒体数据');
    check(bundle.author && typeof bundle.author.name === 'string', '缺少文章作者');
    const postIds = new Set(), uuids = new Set(), slugs = new Set();
    for (const post of bundle.posts) {
        check(post.id && post.uuid && post.slug && !postIds.has(post.id) && !uuids.has(post.uuid) && !slugs.has(post.slug), '来源文章 ID、UUID 或 slug 重复');
        check(['post', 'page'].includes(post.type) && ['draft', 'published'].includes(post.status) && post.visibility === 'public' && !post.newsletter_id, '不支持的文章状态或权限');
        if (post.lexical) JSON.parse(post.lexical);
        postIds.add(post.id); uuids.add(post.uuid); slugs.add(post.slug);
    }
    const tagIds = new Set(bundle.tags.map(tag => tag.id));
    for (const row of bundle.posts_tags) check(postIds.has(row.post_id) && tagIds.has(row.tag_id), '文章标签关联不完整');
    for (const post of bundle.posts) {
        const authors = bundle.posts_authors.filter(row => row.post_id === post.id);
        check(authors.length === 1 && authors[0].author_id === bundle.author.id, '文章作者关联不完整');
        check(bundle.posts_tags.some(row => row.post_id === post.id), '文章缺少标签');
    }
    for (const row of [...bundle.posts_meta, ...bundle.post_revisions]) check(postIds.has(row.post_id), '文章元数据或修订关联不完整');
    check(bundle.settings.every(row => SETTINGS.includes(row.key)), '快照包含不允许迁移的设置');
    check(bundle.theme.every(row => row.theme === 'source'), '快照包含 Source 之外的主题设置');
    const paths = new Set();
    for (const file of bundle.media) {
        safeMediaPath(file.path);
        check(!paths.has(file.path) && /^[a-f0-9]{64}$/.test(file.sha256) && Number.isSafeInteger(file.size) && file.size >= 0, '媒体清单无效');
        paths.add(file.path);
    }
}

function rewrite(value, sourceUrl, targetUrl) {
    if (typeof value !== 'string') return value;
    const escapedSource = sourceUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return value.replace(new RegExp(escapedSource + '(?=[/\\s"\'<>?#]|$)', 'g'), targetUrl);
}

function transformRow(row, bundle, targetUrl) {
    return Object.fromEntries(Object.entries(row).map(([key, value]) => [key, rewrite(value, bundle.sourceUrl, targetUrl)]));
}

function starters(posts, enabled) {
    if (!enabled) return [];
    return posts.filter(post => (post.slug === 'coming-soon' && post.title === 'Coming soon' && post.type === 'post') ||
        (post.slug === 'about' && post.title === 'About this site' && post.type === 'page'));
}

async function plan(db, bundle, options) {
    validateBundle(bundle);
    const targetOwner = await owner(db, options.ownerEmail);
    check(targetOwner.name === bundle.author.name, '正式作者署名与来源不同；请先核对，脚本不会修改管理员资料');
    const existing = await db('posts').select('id', 'uuid', 'slug', 'title', 'type');
    const defaults = starters(existing, options.removeExamples);
    const remaining = existing.filter(post => !defaults.some(item => item.id === post.id));
    const toInsert = bundle.posts.filter(post => !remaining.some(item => item.uuid === post.uuid));
    for (const post of toInsert) check(!remaining.some(item => item.slug === post.slug), `正式 slug 冲突：${post.slug}；已有文章不会被覆盖`);
    for (const table of TABLES) {
        const columns = Object.keys(await db(table).columnInfo());
        check(bundle[table].every(row => Object.keys(row).every(key => columns.includes(key))), `${table} 的目标表结构不兼容`);
    }
    return {targetOwner, toInsert, defaults, report: {insert: toInsert.length, skip: bundle.posts.length - toInsert.length,
        removeExamples: defaults.map(post => post.slug), published: bundle.posts.filter(post => post.status === 'published').length,
        drafts: bundle.posts.filter(post => post.status === 'draft').length, tags: bundle.tags.length,
        revisions: bundle.post_revisions.length, mediaFiles: bundle.media.length, mediaBytes: bundle.media.reduce((sum, file) => sum + file.size, 0)}};
}

function checkMedia(bundle, root = CONTENT) {
    for (const file of bundle.media) {
        const absolute = path.join(root, safeMediaPath(file.path));
        if (fs.existsSync(absolute)) {
            check(fs.lstatSync(absolute).isFile(), `媒体文件类型冲突：${file.path}`);
            check(hash(fs.readFileSync(absolute)) === file.sha256, `同名媒体内容冲突：${file.path}`);
        }
    }
}

function extractMedia(bundle, archive) {
    const listed = execFileSync('tar', ['-tzf', archive], {encoding: 'utf8', maxBuffer: 16 * 1024 * 1024}).trim().split('\n');
    const files = new Set(bundle.media.map(file => file.path));
    const seen = new Set();
    for (const item of listed) {
        const entry = item.replace(/\/$/, '');
        check(/^(images|media|files)(\/|$)/.test(entry) && path.posix.normalize(entry) === entry && !entry.split('/').includes('..'), '归档包含越界路径');
        if (!item.endsWith('/')) { check(files.has(item), '归档文件不在媒体清单中'); seen.add(item); }
    }
    check(seen.size === files.size, '媒体归档与快照清单不一致');
    const details = execFileSync('tar', ['-tvzf', archive], {encoding: 'utf8', maxBuffer: 16 * 1024 * 1024});
    check(details.trim().split('\n').every(line => /^[-d]/.test(line)), '归档包含符号链接或特殊文件');
    checkMedia(bundle);
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'ghost-migration-'));
    try {
        execFileSync('tar', ['-xzf', archive, '-C', temporary]);
        for (const file of bundle.media) {
            const source = path.join(temporary, file.path), destination = path.join(CONTENT, file.path);
            check(fs.lstatSync(source).isFile() && hash(fs.readFileSync(source)) === file.sha256, `归档媒体校验失败：${file.path}`);
            if (!fs.existsSync(destination)) {
                fs.mkdirSync(path.dirname(destination), {recursive: true, mode: 0o755});
                fs.copyFileSync(source, destination, fs.constants.COPYFILE_EXCL);
                fs.chmodSync(destination, 0o644);
            }
        }
    } finally { fs.rmSync(temporary, {recursive: true, force: true}); }
    for (const file of bundle.media) check(fs.existsSync(path.join(CONTENT, file.path)), `媒体缺失：${file.path}`);
    checkMedia(bundle);
}

async function applyData(db, bundle, options) {
    return db.transaction(async trx => {
        const current = await plan(trx, bundle, options);
        const beforeOwner = JSON.stringify(current.targetOwner);
        const beforeUsers = await trx('users').count('* as n').first();
        const beforeRoles = JSON.stringify(await trx('roles_users').select('*').orderBy('id'));
        for (const post of current.defaults) {
            for (const table of ['posts_meta', 'posts_tags', 'posts_authors', 'post_revisions']) await trx(table).where('post_id', post.id).del();
            await trx('posts').where('id', post.id).del();
        }
        const tagMap = new Map();
        for (const tag of bundle.tags) {
            const existing = await trx('tags').where('slug', tag.slug).first();
            if (existing) tagMap.set(tag.id, existing.id);
            else {
                const targetId = id();
                tagMap.set(tag.id, targetId);
                await trx('tags').insert({...transformRow(tag, bundle, options.targetUrl), id: targetId, parent_id: null});
            }
        }
        for (const tag of bundle.tags.filter(tag => tag.parent_id)) {
            check(tagMap.has(tag.parent_id), '标签父级缺失');
            await trx('tags').where('id', tagMap.get(tag.id)).update({parent_id: tagMap.get(tag.parent_id)});
        }
        for (const post of current.toInsert) {
            const targetId = id();
            await trx('posts').insert({...transformRow(post, bundle, options.targetUrl), id: targetId,
                published_by: post.published_by ? current.targetOwner.id : null, newsletter_id: null});
            await trx('posts_authors').insert({id: id(), post_id: targetId, author_id: current.targetOwner.id, sort_order: 0});
            for (const relation of bundle.posts_tags.filter(row => row.post_id === post.id)) {
                await trx('posts_tags').insert({id: id(), post_id: targetId, tag_id: tagMap.get(relation.tag_id), sort_order: relation.sort_order});
            }
            for (const table of ['posts_meta', 'post_revisions']) {
                for (const row of bundle[table].filter(row => row.post_id === post.id)) {
                    const result = {...transformRow(row, bundle, options.targetUrl), id: id(), post_id: targetId};
                    if ('author_id' in result) result.author_id = result.author_id ? current.targetOwner.id : null;
                    await trx(table).insert(result);
                }
            }
        }
        for (const setting of bundle.settings) {
            check(await trx('settings').where('key', setting.key).first('id'), `正式站缺少设置：${setting.key}`);
            await trx('settings').where('key', setting.key).update({value: rewrite(setting.value, bundle.sourceUrl, options.targetUrl)});
        }
        for (const setting of bundle.theme) {
            const existing = await trx('custom_theme_settings').where({theme: setting.theme, key: setting.key}).first();
            const row = transformRow(setting, bundle, options.targetUrl);
            if (existing) await trx('custom_theme_settings').where('id', existing.id).update(row);
            else await trx('custom_theme_settings').insert({id: id(), ...row});
        }
        const afterUsers = await trx('users').count('* as n').first();
        check(Number(beforeUsers.n) === Number(afterUsers.n), '迁移异常：用户数量发生变化');
        check(beforeOwner === JSON.stringify(await owner(trx, options.ownerEmail)), '迁移异常：Owner 资料发生变化');
        check(beforeRoles === JSON.stringify(await trx('roles_users').select('*').orderBy('id')), '迁移异常：管理员权限发生变化');
        for (const post of current.toInsert) {
            const row = await trx('posts').where('uuid', post.uuid).first();
            for (const key of ['title', 'slug', 'status', 'type', 'lexical', 'html', 'feature_image', 'custom_excerpt', 'featured']) {
                check(String(row[key]) === String(rewrite(post[key], bundle.sourceUrl, options.targetUrl)), `文章字段校验失败：${post.slug}/${key}`);
            }
        }
        return {...current.report, ownerPreserved: true, ownerEmail: options.ownerEmail};
    });
}

async function main() {
    const [command, bundleFile, targetUrl, ownerEmail, removeExamples] = process.argv.slice(2);
    const db = connect();
    try {
        if (command === 'export') console.log(JSON.stringify(await exportBundle(db, bundleFile)));
        else {
            check(['plan', 'apply', 'verify'].includes(command), '命令须为 export、plan、apply 或 verify');
            const bundle = JSON.parse(fs.readFileSync(bundleFile, 'utf8'));
            validateBundle(bundle);
            check(bundle.ghostVersion === require('/var/lib/ghost/current/package.json').version, '两边 Ghost 版本不同，停止迁移');
            check(new URL(targetUrl).protocol === 'https:', '正式站必须使用 HTTPS URL');
            check(process.env.url?.replace(/\/$/, '') === targetUrl, '目标 URL 与正式 Ghost 配置不一致');
            const options = {targetUrl, ownerEmail, removeExamples: removeExamples === 'remove-examples'};
            const current = await plan(db, bundle, options);
            checkMedia(bundle);
            if (command === 'apply') {
                extractMedia(bundle, path.join(path.dirname(bundleFile), 'media.tar.gz'));
                console.log(JSON.stringify(await applyData(db, bundle, options)));
            } else {
                if (command === 'verify') {
                    check(current.report.insert === 0, '有文章未迁移');
                    for (const file of bundle.media) check(fs.existsSync(path.join(CONTENT, file.path)), `媒体缺失：${file.path}`);
                    check(current.report.removeExamples.length === 0, '默认示例未清理');
                }
                console.log(JSON.stringify({...current.report, ownerPreserved: true}));
            }
        }
    } finally { await db.destroy(); }
}

module.exports = {validateBundle, plan, applyData, rewrite, safeMediaPath, checkMedia, connect, exportBundle};
if (require.main === module || process.argv[1] === '-') main().catch(error => {
    console.error(`迁移失败 ${error.code || ''}: ${String(error.message).slice(0, 400)}`);
    process.exitCode = 1;
});

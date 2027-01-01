/* ==========================================================================
   Xyt Space · 网盘 + 留言板后端（Netlify Functions v2 + Netlify Blobs）
   路由：netlify.toml 把 /api/* 转发到这里
   文件：list / upload / init / part / finish / download / delete / mkdir / rmdir
   留言：msg_list（公开）/ msg_add（公开）/ msg_reply（公开或站长）/ msg_del（仅站长）
   ========================================================================== */
import { getStore } from '@netlify/blobs';

const STORE = 'vault';
const KEY = process.env.VAULT_KEY || '242520@Xyt';   // 环境变量优先，默认回落到站内密码
const OWNER_NAME = '徐远韬';

const MAX_PART = 4.5 * 1024 * 1024;         // 单个分片上限（同步函数请求体约 6 MB）
const MAX_FILE = 200 * 1024 * 1024;         // 单文件上限
const MAX_MSG = 500;                        // 留言条数上限
const COOLDOWN = 12 * 1000;                 // 同一 IP 发留言的最小间隔

const json = (status, obj) => new Response(JSON.stringify(obj), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
});

const store = () => getStore({ name: STORE, consistency: 'strong' });

/* 站长口令 */
const isOwner = req => (req.headers.get('x-vault-key') || '') === KEY;

const safeText = (v, max = 300) => String(v || '')
  .replace(/[\u0000-\u001f\u007f]/g, ' ')
  .replace(/\s+/g, ' ')
  .trim()
  .slice(0, max);

/* 多行文本：保留换行，压掉多余空行 */
const safeMulti = (v, max = 500) => String(v || '')
  .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
  .replace(/\r\n?/g, '\n')
  .replace(/\n{3,}/g, '\n\n')
  .trim()
  .slice(0, max);

const safeId = v => String(v || '').replace(/[^a-z0-9\-]/gi, '').slice(0, 40);

/* 相对路径规范化：去掉 ../ 与开头斜杠，只作为展示字符串，不参与存储键 */
const cleanPath = v => safeText(v)
  .split('/')
  .filter(seg => seg && seg !== '.' && seg !== '..')
  .join('/') || 'file';

const basename = p => String(p || 'file').split('/').pop() || 'file';
const randId = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);

async function readMeta(s, id) {
  const raw = await s.get('m/' + id);
  if (!raw) return null;
  try { return JSON.parse(raw); } catch (e) { return null; }
}

async function partKeys(s, id) {
  const { blobs } = await s.list({ prefix: 'p/' + id + '/' });
  return blobs.map(b => b.key);
}

/* 文件列表（隐藏未完成的分片会话） */
async function listFiles(s) {
  const { blobs } = await s.list({ prefix: 'm/' });
  const metas = await Promise.all(blobs.map(b => readMeta(s, b.key.slice(2))));
  return metas
    .filter(m => m && m.state !== 'pending')
    .map(m => ({ id: m.id, name: m.name, path: m.path || m.name, size: m.size, type: m.type, ts: m.ts, parts: m.parts || 0 }))
    .sort((a, b) => b.ts - a.ts);
}

/* 显式建的空文件夹 */
async function listFolders(s) {
  const { blobs } = await s.list({ prefix: 'd/' });
  const metas = await Promise.all(blobs.map(async b => {
    const raw = await s.get(b.key);
    if (!raw) return null;
    try { return JSON.parse(raw); } catch (e) { return null; }
  }));
  return metas.filter(Boolean).map(m => ({ id: m.id, path: m.path, ts: m.ts }));
}

/* 留言：每条一个 key，回复内嵌 */
async function listMsgs(s) {
  const { blobs } = await s.list({ prefix: 'g/m/' });
  const all = await Promise.all(blobs.map(async b => {
    const raw = await s.get(b.key);
    if (!raw) return null;
    try { return JSON.parse(raw); } catch (e) { return null; }
  }));
  return all.filter(Boolean).sort((a, b) => b.ts - a.ts);
}

const clientIp = req =>
  req.headers.get('x-nf-client-connection-ip') ||
  (req.headers.get('x-forwarded-for') || '').split(',')[0].trim() ||
  'anon';

async function tooFast(s, ip) {
  const key = 'g/rl/' + encodeURIComponent(ip).slice(0, 60);
  const raw = await s.get(key);
  const last = raw ? Number(raw) || 0 : 0;
  if (Date.now() - last < COOLDOWN) return true;
  await s.set(key, String(Date.now()));
  return false;
}

export default async (req) => {
  const url = new URL(req.url);
  const action = (url.searchParams.get('action') || 'list').toLowerCase();
  const s = store();
  const owner = isOwner(req);
  const isMsg = action.startsWith('msg_');

  /* ---------- 公开区：留言读取 / 留言写入 ---------- */
  if (isMsg) {
    if (action === 'msg_list') {
      const messages = await listMsgs(s);
      return json(200, {
        messages,
        owner,                       // 站长解锁后前端据此显示删除按钮
        count: messages.length
      });
    }

    if (req.method !== 'POST') return json(405, { error: 'method_not_allowed' });
    let body = {};
    try { body = await req.json(); } catch (e) { return json(400, { error: 'bad_json' }); }

    /* 隐藏蜜罐字段：真人看不见，机器人常填 */
    if (body.hp) return json(200, { ok: true, spam: true });

    if (action === 'msg_add') {
      const name = safeText(body.name, 20) || '匿名访客';
      const text = safeMulti(body.text, 500);
      if (text.length < 1) return json(400, { error: 'empty' });
      if (await tooFast(s, clientIp(req))) return json(429, { error: 'too_fast', hint: '隔十几秒再发' });
      const messages = await listMsgs(s);
      if (messages.length >= MAX_MSG) return json(409, { error: 'full' });
      const msg = {
        id: randId(),
        name: owner ? OWNER_NAME : name,
        text,
        ts: Date.now(),
        owner: !!owner,
        replies: []
      };
      await s.set('g/m/' + msg.id, JSON.stringify(msg));
      return json(200, { ok: true, msg });
    }

    if (action === 'msg_reply') {
      const pid = safeId(body.pid);
      const text = safeMulti(body.text, 500);
      if (!pid || !text) return json(400, { error: 'bad_params' });
      if (await tooFast(s, clientIp(req))) return json(429, { error: 'too_fast', hint: '隔十几秒再发' });
      const target = (await listMsgs(s)).find(m => m.id === pid);
      if (!target) return json(404, { error: 'no_message' });
      if ((target.replies || []).length >= 30) return json(409, { error: 'too_many_replies' });
      const reply = {
        id: randId(),
        name: owner ? OWNER_NAME : (safeText(body.name, 20) || '匿名访客'),
        text,
        ts: Date.now(),
        owner: !!owner
      };
      target.replies = (target.replies || []).concat(reply);
      await s.set('g/m/' + pid, JSON.stringify(target));
      return json(200, { ok: true, reply });
    }

    if (action === 'msg_del') {
      if (!owner) return json(401, { error: 'owner_only' });
      const id = safeId(body.id);
      const rid = safeId(body.rid);
      if (!id) return json(400, { error: 'bad_params' });
      if (rid) {
        const target = (await listMsgs(s)).find(m => m.id === id);
        if (!target) return json(404, { error: 'no_message' });
        target.replies = (target.replies || []).filter(r => r.id !== rid);
        await s.set('g/m/' + id, JSON.stringify(target));
        return json(200, { ok: true, deleted: 'reply' });
      }
      await s.delete('g/m/' + id);
      return json(200, { ok: true, deleted: 'message' });
    }

    return json(400, { error: 'unknown_action' });
  }

  /* ---------- 私密区：以下全部需要口令 ---------- */
  if (!owner) return json(401, { error: 'unauthorized' });

  if (action === 'list') {
    const [files, folders] = await Promise.all([listFiles(s), listFolders(s)]);
    return json(200, { files, folders });
  }

  /* 小文件一次传完（≤ 4.5 MB） */
  if (action === 'upload') {
    if (req.method !== 'POST') return json(405, { error: 'method_not_allowed' });
    const buf = await req.arrayBuffer();
    if (buf.byteLength > MAX_PART) return json(413, { error: 'use_chunked', max: MAX_PART });
    const path = cleanPath(url.searchParams.get('path') || url.searchParams.get('name') || 'file');
    const name = basename(path);
    const type = safeText(req.headers.get('content-type') || 'application/octet-stream', 120);
    const id = randId();
    const meta = { id, name, path, size: buf.byteLength, type, ts: Date.now(), parts: 0, state: 'ready' };
    await s.set('f/' + id, buf);
    await s.set('m/' + id, JSON.stringify(meta));
    return json(200, { ok: true, file: { ...meta } });
  }

  /* 大文件第 1 步：开分片会话 */
  if (action === 'init') {
    if (req.method !== 'POST') return json(405, { error: 'method_not_allowed' });
    const size = Number(url.searchParams.get('size') || 0);
    const parts = Number(url.searchParams.get('parts') || 0);
    if (!size || !parts) return json(400, { error: 'bad_params' });
    if (size > MAX_FILE) return json(413, { error: 'too_large', max: MAX_FILE });
    const path = cleanPath(url.searchParams.get('path') || url.searchParams.get('name') || 'file');
    const type = safeText(url.searchParams.get('type') || 'application/octet-stream', 120) || 'application/octet-stream';
    const id = randId();
    const meta = { id, name: basename(path), path, size, type, ts: Date.now(), parts, got: 0, bytes: 0, state: 'pending' };
    await s.set('m/' + id, JSON.stringify(meta));
    return json(200, { ok: true, id, parts });
  }

  /* 大文件第 2 步：逐片写入 */
  if (action === 'part') {
    if (req.method !== 'POST') return json(405, { error: 'method_not_allowed' });
    const id = safeId(url.searchParams.get('id'));
    const i = Number(url.searchParams.get('i') || 0);
    const meta = await readMeta(s, id);
    if (!meta) return json(404, { error: 'no_session' });
    if (i < 0 || i >= meta.parts) return json(400, { error: 'bad_index' });
    const buf = await req.arrayBuffer();
    if (!buf.byteLength) return json(400, { error: 'empty_part' });
    if (buf.byteLength > MAX_PART) return json(413, { error: 'part_too_large', max: MAX_PART });
    await s.set('p/' + id + '/' + String(i).padStart(5, '0'), buf);
    // 记录已收字节与片数，finish 时无需把所有分片读回来校验
    meta.bytes = (meta.bytes || 0) + buf.byteLength;
    meta.got = (meta.got || 0) + 1;
    await s.set('m/' + id, JSON.stringify(meta));
    return json(200, { ok: true, i });
  }

  /* 大文件第 3 步：校验齐片，标记可用 */
  if (action === 'finish') {
    if (req.method !== 'POST') return json(405, { error: 'method_not_allowed' });
    const id = safeId(url.searchParams.get('id'));
    const meta = await readMeta(s, id);
    if (!meta) return json(404, { error: 'no_session' });
    const keys = await partKeys(s, id);
    if (keys.length !== meta.parts) return json(409, { error: 'missing_parts', got: keys.length, need: meta.parts });
    let total = (typeof meta.bytes === 'number' && meta.got === meta.parts) ? meta.bytes : 0;
    if (!total) {
      for (const k of keys) {
        const b = await s.get(k, { type: 'arrayBuffer' });
        total += b ? b.byteLength : 0;
      }
    }
    if (total !== meta.size) return json(409, { error: 'size_mismatch', got: total, need: meta.size });
    meta.state = 'ready';
    meta.ts = Date.now();
    await s.set('m/' + id, JSON.stringify(meta));
    return json(200, { ok: true, file: { id: meta.id, name: meta.name, path: meta.path, size: meta.size, type: meta.type, ts: meta.ts, parts: meta.parts } });
  }

  if (action === 'download') {
    const id = safeId(url.searchParams.get('id'));
    const meta = await readMeta(s, id);
    if (!meta || meta.state === 'pending') return json(404, { error: 'not_found' });
    const headers = {
      'content-type': meta.type || 'application/octet-stream',
      'content-disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(meta.name),
      'x-file-name': encodeURIComponent(meta.name),
      'cache-control': 'no-store'
    };
    if (!meta.parts) {
      const data = await s.get('f/' + id, { type: 'arrayBuffer' });
      if (!data) return json(404, { error: 'missing_blob' });
      return new Response(data, { status: 200, headers });
    }
    // 分片文件：按顺序流出，单次只在内存里放一片
    let idx = 0;
    const stream = new ReadableStream({
      async pull(controller) {
        if (idx >= meta.parts) { controller.close(); return; }
        const buf = await s.get('p/' + id + '/' + String(idx).padStart(5, '0'), { type: 'arrayBuffer' });
        idx++;
        if (!buf) { controller.error(new Error('missing_part')); return; }
        controller.enqueue(new Uint8Array(buf));
      }
    });
    return new Response(stream, { status: 200, headers });
  }

  /* 新建文件夹（空目录也要能存在） */
  if (action === 'mkdir') {
    if (req.method !== 'POST') return json(405, { error: 'method_not_allowed' });
    const path = cleanPath(url.searchParams.get('path') || '');
    if (!path || path === 'file') return json(400, { error: 'bad_path' });
    const id = randId();
    const folder = { id, path, ts: Date.now() };
    await s.set('d/' + id, JSON.stringify(folder));
    return json(200, { ok: true, folder });
  }

  /* 删除文件夹记录（里面有东西时拒绝，避免误删） */
  if (action === 'rmdir') {
    if (req.method !== 'POST') return json(405, { error: 'method_not_allowed' });
    const id = safeId(url.searchParams.get('id'));
    const raw = id ? await s.get('d/' + id) : null;
    if (!raw) return json(404, { error: 'not_found' });
    const folder = JSON.parse(raw);
    const prefix = folder.path + '/';
    const [files, folders] = await Promise.all([listFiles(s), listFolders(s)]);
    if (files.some(f => (f.path || '').startsWith(prefix)) || folders.some(d => d.id !== id && d.path.startsWith(prefix))) {
      return json(409, { error: 'not_empty' });
    }
    await s.delete('d/' + id);
    return json(200, { ok: true });
  }

  if (action === 'delete') {
    if (req.method !== 'POST') return json(405, { error: 'method_not_allowed' });
    const id = safeId(url.searchParams.get('id'));
    const keys = await partKeys(s, id);
    for (const k of keys) await s.delete(k);
    await s.delete('f/' + id);
    await s.delete('m/' + id);
    return json(200, { ok: true });
  }

  return json(400, { error: 'unknown_action' });
};

export const config = { path: '/api/vault' };

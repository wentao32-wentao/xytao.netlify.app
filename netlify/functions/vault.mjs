/**
 * 私密网盘接口：Netlify Functions + Netlify Blobs
 * 路由：/api/vault?action=list|init|part|finish|upload|download|delete
 * 鉴权：请求头 x-vault-key 必须等于环境变量 VAULT_KEY（没配则回落到默认密码）
 *
 * 大文件走分片：init 建会话 → 多次 part（每片 ≤4.5 MB，绕开 6 MB 请求体限制）→ finish 校验 → download 顺序流出
 */
import { getStore } from '@netlify/blobs';

const MAX_PART = 4.5 * 1024 * 1024;        // 单片上限（同步函数请求体约 6 MB）
const MAX_FILE = 200 * 1024 * 1024;        // 单文件上限
const KEY = process.env.VAULT_KEY || '242520@Xyt';
const STORE = 'vault';

const json = (status, obj) => new Response(JSON.stringify(obj), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
});

const store = () => getStore({ name: STORE, consistency: 'strong' });

const auth = req => (req.headers.get('x-vault-key') || '') === KEY;

const safeText = (v, max = 300) => String(v || '')
  .replace(/[\u0000-\u001f]/g, '')
  .trim()
  .slice(0, max);

const safeId = v => String(v || '').replace(/[^a-z0-9\-]/gi, '').slice(0, 40);

/* 相对路径规范化：去掉 ../ 与开头斜杠，只作为展示用的字符串，不参与存储键 */
const cleanPath = v => safeText(v)
  .split('/')
  .filter(seg => seg && seg !== '.' && seg !== '..')
  .join('/') || 'file';

const basename = p => String(p || 'file').split('/').pop() || 'file';

async function readMeta(s, id){
  const raw = await s.get('m/' + id);
  if (!raw) return null;
  try { return JSON.parse(raw); } catch (e) { return null; }
}

async function partKeys(s, id){
  const { blobs } = await s.list({ prefix: 'p/' + id + '/' });
  return blobs.map(b => b.key);
}

export default async (req) => {
  if (!auth(req)) return json(401, { error: 'unauthorized' });

  const url = new URL(req.url);
  const action = (url.searchParams.get('action') || 'list').toLowerCase();
  const s = store();

  if (action === 'list'){
    const { blobs } = await s.list({ prefix: 'm/' });
    const metas = await Promise.all(blobs.map(b => readMeta(s, b.key.slice(2))));
    const files = metas
      .filter(m => m && m.state !== 'pending')
      .map(m => ({ id: m.id, name: m.name, path: m.path || m.name, size: m.size, type: m.type, ts: m.ts, parts: m.parts || 0 }))
      .sort((a, b) => b.ts - a.ts);
    return json(200, { files });
  }

  /* 小文件：一次请求传完 */
  if (action === 'upload'){
    if (req.method !== 'POST') return json(405, { error: 'method_not_allowed' });
    const buf = await req.arrayBuffer();
    if (!buf.byteLength) return json(400, { error: 'empty_body' });
    if (buf.byteLength > MAX_PART) return json(413, { error: 'use_chunked', max: MAX_PART });
    const path = cleanPath(url.searchParams.get('path') || url.searchParams.get('name') || 'file');
    const name = basename(path);
    const type = safeText(req.headers.get('content-type') || 'application/octet-stream', 120);
    const id = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
    const meta = { id, name, path, size: buf.byteLength, type, ts: Date.now(), parts: 0, state: 'ready' };
    await s.set('f/' + id, buf, { metadata: { name, type } });
    await s.set('m/' + id, JSON.stringify(meta));
    return json(200, { ok: true, file: meta });
  }

  /* 大文件第 1 步：建会话 */
  if (action === 'init'){
    if (req.method !== 'POST') return json(405, { error: 'method_not_allowed' });
    const size = Number(url.searchParams.get('size') || 0);
    const parts = Number(url.searchParams.get('parts') || 0);
    if (!size || !parts) return json(400, { error: 'bad_params' });
    if (size > MAX_FILE) return json(413, { error: 'too_large', max: MAX_FILE });
    const path = cleanPath(url.searchParams.get('path') || url.searchParams.get('name') || 'file');
    const type = safeText(url.searchParams.get('type') || 'application/octet-stream', 120);
    const id = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
    const meta = { id, name: basename(path), path, size, type, ts: Date.now(), parts, state: 'pending' };
    await s.set('m/' + id, JSON.stringify(meta));
    return json(200, { ok: true, id, parts });
  }

  /* 大文件第 2 步：逐片上传 */
  if (action === 'part'){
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

  /* 大文件第 3 步：校验所有分片齐全，标记可用 */
  if (action === 'finish'){
    if (req.method !== 'POST') return json(405, { error: 'method_not_allowed' });
    const id = safeId(url.searchParams.get('id'));
    const meta = await readMeta(s, id);
    if (!meta) return json(404, { error: 'no_session' });
    const keys = await partKeys(s, id);
    if (keys.length !== meta.parts) return json(409, { error: 'missing_parts', got: keys.length, need: meta.parts });
    // 优先用 part 阶段累计的字节数；老数据没有计数时再实测
    let total = (typeof meta.bytes === 'number' && meta.got === meta.parts) ? meta.bytes : 0;
    if (!total){
      for (const k of keys){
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

  if (action === 'download'){
    const id = safeId(url.searchParams.get('id'));
    const meta = await readMeta(s, id);
    if (!meta || meta.state === 'pending') return json(404, { error: 'not_found' });
    const headers = {
      'content-type': meta.type || 'application/octet-stream',
      'content-disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(meta.name),
      'x-file-name': encodeURIComponent(meta.name),
      'cache-control': 'no-store'
    };
    if (!meta.parts){
      const data = await s.get('f/' + id, { type: 'arrayBuffer' });
      if (!data) return json(404, { error: 'missing_blob' });
      return new Response(data, { status: 200, headers });
    }
    // 分片文件：按顺序流出，单次只在内存里放一片
    let idx = 0;
    const stream = new ReadableStream({
      async pull(controller){
        if (idx >= meta.parts){ controller.close(); return; }
        const buf = await s.get('p/' + id + '/' + String(idx).padStart(5, '0'), { type: 'arrayBuffer' });
        idx++;
        if (!buf){ controller.error(new Error('missing_part')); return; }
        controller.enqueue(new Uint8Array(buf));
      }
    });
    return new Response(stream, { status: 200, headers });
  }

  if (action === 'delete'){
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

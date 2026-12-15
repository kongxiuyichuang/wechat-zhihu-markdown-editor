#!/usr/bin/env node
/**
 * 微信公众号推文编辑器 —— 本地服务
 *
 * 职责：
 *   1. 托管 public/ 下的前端静态资源
 *   2. 提供本地图床 API（上传 / 列表 / 删除 / 读取）
 *   3. 可选：代理上传图片到微信公众号永久素材库（需 AppID + AppSecret）
 *
 * 依赖：仅 Node 内置模块，无需 npm install。
 * 用法：node server.js [--port 6688]
 */

'use strict';

const http = require('http');
const https = require('https');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { URL } = require('url');

const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const IMAGE_DIR = path.join(ROOT, 'images');
const DRAFT_DIR = path.join(ROOT, 'drafts'); // 编辑器草稿落盘目录（与 images/ 并列）
const CONFIG_PATH = path.join(ROOT, 'config.json');
const MAX_UPLOAD = 20 * 1024 * 1024; // 20MB

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8'
};

const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.svg']);
const CT_EXT = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/bmp': '.bmp',
  'image/svg+xml': '.svg'
};

/* ------------------------------------------------------------------ */
/* 工具函数                                                             */
/* ------------------------------------------------------------------ */

function ensureDirs() {
  for (const dir of [PUBLIC_DIR, IMAGE_DIR, DRAFT_DIR]) {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  }
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--port' || a === '-p') out.port = Number(argv[++i]);
    else if (a.startsWith('--port=')) out.port = Number(a.slice(7));
    else if (a === '--host') out.host = argv[++i];
    else if (a === '--open') out.open = true;
  }
  return out;
}

/** 用系统默认浏览器打开地址（端口顺延后也能打开正确的那个） */
function openBrowser(url) {
  const { spawn } = require('child_process');
  try {
    if (process.platform === 'win32') {
      spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' }).unref();
    } else if (process.platform === 'darwin') {
      spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
    } else {
      spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
    }
  } catch (e) {
    // 打不开就让用户自己点终端里打印的地址
  }
}

/**
 * 探测目标端口上是否已经有本工具在跑。
 * 双击 bat 时用它做「重复启动」判断：已经在跑就只开浏览器，不再起第二个实例。
 * 否则第二份会顺延到 6689、6690…，用户看到的却是原来那个端口，很容易误判成「没生效」。
 */
function probeRunning(port) {
  return new Promise((resolve) => {
    const req = http.get(
      { host: '127.0.0.1', port: port, path: '/api/health', timeout: 800 },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          try {
            const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            resolve(data && data.ok ? data : null);
          } catch (e) {
            resolve(null);
          }
        });
      }
    );
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
  });
}

function sendJSON(res, status, data) {
  const body = Buffer.from(JSON.stringify(data), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*'
  });
  res.end(body);
}

function sendError(res, status, message) {
  sendJSON(res, status, { ok: false, error: message });
}

function readBody(req, limit = MAX_UPLOAD) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error(`请求体超过限制（${Math.round(limit / 1024 / 1024)}MB）`));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/** 只允许安全的图片文件名，阻断路径穿越 */
function safeImageName(name) {
  const base = path.basename(String(name || '')).replace(/[^\w.\-\u4e00-\u9fa5]/g, '_');
  if (!base || base.startsWith('.')) return null;
  if (!IMAGE_EXT.has(path.extname(base).toLowerCase())) return null;
  return base;
}

function makeImageName(originalName, contentType) {
  const extFromName = path.extname(String(originalName || '')).toLowerCase();
  let ext = IMAGE_EXT.has(extFromName) ? extFromName : (CT_EXT[String(contentType || '').split(';')[0].trim()] || '.png');
  if (ext === '.jpeg') ext = '.jpg';
  const stamp = Date.now().toString(36);
  const rand = crypto.randomBytes(4).toString('hex');
  return `${stamp}-${rand}${ext}`;
}

function originOf(req) {
  const host = req.headers['host'] || `127.0.0.1:${PORT}`;
  return `http://${host}`;
}

/* ------------------------------------------------------------------ */
/* 静态资源                                                             */
/* ------------------------------------------------------------------ */

async function serveStatic(req, res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel === '/' || rel === '') rel = '/index.html';
  const abs = path.join(PUBLIC_DIR, path.normalize(rel).replace(/^([/\\])+/, ''));
  if (!abs.startsWith(PUBLIC_DIR)) return sendError(res, 403, 'Forbidden');

  let stat;
  try {
    stat = await fsp.stat(abs);
    if (stat.isDirectory()) {
      const idx = path.join(abs, 'index.html');
      stat = await fsp.stat(idx);
      return streamFile(res, idx, stat);
    }
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('404 Not Found: ' + rel);
  }
  return streamFile(res, abs, stat);
}

function streamFile(res, abs, stat) {
  const ext = path.extname(abs).toLowerCase();
  res.writeHead(200, {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Content-Length': stat.size,
    'Cache-Control': ext === '.html' ? 'no-store' : 'no-cache'
  });
  fs.createReadStream(abs).pipe(res);
}

/* ------------------------------------------------------------------ */
/* 图床 API                                                             */
/* ------------------------------------------------------------------ */

async function handleUpload(req, res, url) {
  const rawName = url.searchParams.get('name') || req.headers['x-file-name'] || '';
  let buf;
  try {
    buf = await readBody(req);
  } catch (e) {
    return sendError(res, 413, e.message);
  }
  if (!buf.length) return sendError(res, 400, '空文件');

  const ct = String(req.headers['content-type'] || '').split(';')[0].trim();
  const name = makeImageName(rawName, ct);
  const dest = path.join(IMAGE_DIR, name);
  await fsp.writeFile(dest, buf);

  sendJSON(res, 200, {
    ok: true,
    name,
    size: buf.length,
    url: `${originOf(req)}/images/${encodeURIComponent(name)}`
  });
}

/* ------------------------------------------------------------------ */
/* 草稿落盘：localStorage 之外再存一份 .md 到 drafts/                     */
/* ------------------------------------------------------------------ */

const DRAFT_NAME = 'current.md';
const DRAFT_META = 'current.meta.json';
const DRAFT_MAX_BYTES = 5 * 1024 * 1024;

function draftPaths() {
  return {
    md: path.join(DRAFT_DIR, DRAFT_NAME),
    meta: path.join(DRAFT_DIR, DRAFT_META)
  };
}

async function readDraftCandidate(file) {
  try {
    const markdown = await fsp.readFile(file, 'utf8');
    const st = await fsp.stat(file);
    return { file, markdown, mtime: st.mtimeMs, size: st.size };
  } catch {
    return null;
  }
}

/**
 * 读取草稿。没有找到时返回 exists:false。
 * 规则：主草稿 drafts/current.md 与当前浏览器的分层草稿 drafts/<sessionKey>.md 谁更新用谁，
 * 两者都返回给前端，用于判断要不要提示「已从另一处恢复」。
 */
async function handleDraftGet(req, res) {
  const key = String(new URL(req.url, 'http://x').searchParams.get('key') || '')
    .toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 40);
  const p = draftPaths();
  const base = await readDraftCandidate(p.md);
  const layer = key ? await readDraftCandidate(path.join(DRAFT_DIR, key + ".md")) : null;
  const list = [base, layer].filter(Boolean);
  if (!list.length) {
    return sendJSON(res, 200, { ok: true, exists: false, markdown: '', savedAt: 0, dir: DRAFT_DIR });
  }
  list.sort((a, b) => b.mtime - a.mtime);
  const picked = list[0];
  const other = list[1] || null;
  sendJSON(res, 200, {
    ok: true,
    exists: true,
    markdown: picked.markdown,
    savedAt: picked.mtime,
    from: picked === base ? 'base' : 'session',
    hasOther: Boolean(other) && String(other.markdown || '').trim() !== String(picked.markdown || '').trim(),
    dir: DRAFT_DIR,
    file: picked.file
  });
}

async function handleDraftSave(req, res) {
  const body = await readBody(req, DRAFT_MAX_BYTES + 1024);
  let data;
  try {
    data = JSON.parse(body.toString('utf8'));
  } catch {
    return sendError(res, 400, 'JSON 解析失败');
  }
  const markdown = String(data.markdown == null ? '' : data.markdown);
  if (Buffer.byteLength(markdown) > DRAFT_MAX_BYTES) {
    return sendError(res, 413, '草稿超过 5MB，请先导出 .md 再精简');
  }
  const p = draftPaths();
  await fsp.mkdir(DRAFT_DIR, { recursive: true });
  // 原子写：先写临时文件再改名，避免写一半崩溃留下半截草稿
  const writeAtomic = async (target) => {
    const tmp = target + '.tmp';
    await fsp.writeFile(tmp, markdown, 'utf8');
    await fsp.rename(tmp, target);
  };
  const key = String(data.sessionKey || '').toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 40);
  let file = p.md;
  if (key) {
    // 浏览器会话层：同一台机器开多个浏览器（各自带自己的 localStorage sessionKey）时，
    // 谁都不会覆盖别人的草稿；读取时取「更新时间更晚的那一份」。
    file = path.join(DRAFT_DIR, key + ".md");
    await writeAtomic(file);
  } else {
    // 没有 sessionKey（老客户端/第三方调用）：退回写主草稿
    await writeAtomic(p.md);
  }
  const meta = {
    savedAt: Date.now(),
    bytes: Buffer.byteLength(markdown),
    chars: markdown.length,
    title: String(data.title || '').slice(0, 200)
  };
  await fsp.writeFile(p.meta, JSON.stringify(meta, null, 2), 'utf8');
  sendJSON(res, 200, { ...meta, ok: true, file });
}

async function handleListImages(req, res) {
  const entries = await fsp.readdir(IMAGE_DIR, { withFileTypes: true });
  const files = [];
  for (const ent of entries) {
    if (!ent.isFile()) continue;
    const ext = path.extname(ent.name).toLowerCase();
    if (!IMAGE_EXT.has(ext)) continue;
    const st = await fsp.stat(path.join(IMAGE_DIR, ent.name));
    files.push({
      name: ent.name,
      size: st.size,
      mtime: st.mtimeMs,
      url: `${originOf(req)}/images/${encodeURIComponent(ent.name)}`
    });
  }
  files.sort((a, b) => b.mtime - a.mtime);
  sendJSON(res, 200, { ok: true, images: files, dir: IMAGE_DIR });
}

async function handleDeleteImage(req, res, name) {
  const safe = safeImageName(name);
  if (!safe) return sendError(res, 400, '非法文件名');
  const dest = path.join(IMAGE_DIR, safe);
  try {
    await fsp.unlink(dest);
  } catch {
    return sendError(res, 404, '文件不存在');
  }
  sendJSON(res, 200, { ok: true, name: safe });
}

/* ------------------------------------------------------------------ */
/* 微信公众号素材库（可选）                                              */
/* ------------------------------------------------------------------ */

let tokenCache = { token: null, expiresAt: 0, appId: null };

async function readConfig() {
  try {
    return JSON.parse(await fsp.readFile(CONFIG_PATH, 'utf8'));
  } catch {
    return {};
  }
}

async function writeConfig(cfg) {
  await fsp.writeFile(CONFIG_PATH, JSON.stringify(cfg, null, 2), 'utf8');
}

/* ------------------------------------------------------------------ */
/* 公众号图片上传缓存                                                    */
/*                                                                     */
/* 微信的 media/uploadimg 有「每日调用配额」，超了会返回 45009。         */
/* 而一篇长文里的公式动辄几十上百个，如果每次复制都重新上传，           */
/* 几次就把配额烧光。这里按「图片内容哈希」做持久缓存：同一张图只传一次。 */
/* ------------------------------------------------------------------ */

const WX_CACHE_PATH = path.join(ROOT, '.wx-cache.json');
let wxCache = null;          // { "<appId>:<sha1>": { url, ts, via } }
let wxCacheTimer = null;
let quotaBlockUntil = 0;     // 命中 45009 后的一段时间内直接快速失败

async function loadWxCache() {
  if (wxCache) return wxCache;
  try {
    const raw = JSON.parse(await fsp.readFile(WX_CACHE_PATH, 'utf8'));
    wxCache = (raw && typeof raw === 'object') ? raw : {};
  } catch {
    wxCache = {};
  }
  return wxCache;
}

function saveWxCacheSoon() {
  if (wxCacheTimer) return;
  wxCacheTimer = setTimeout(async () => {
    wxCacheTimer = null;
    try {
      const keys = Object.keys(wxCache);
      if (keys.length > 6000) {
        const keep = keys
          .map((k) => [k, (wxCache[k] && wxCache[k].ts) || 0])
          .sort((a, b) => b[1] - a[1])
          .slice(0, 4000);
        const next = {};
        for (const [k] of keep) next[k] = wxCache[k];
        wxCache = next;
      }
      await fsp.writeFile(WX_CACHE_PATH, JSON.stringify(wxCache), 'utf8');
    } catch { /* 缓存写失败不影响主流程 */ }
  }, 800);
  if (wxCacheTimer.unref) wxCacheTimer.unref();
}

function hashBuffer(buf) {
  return crypto.createHash('sha1').update(buf).digest('hex');
}

function httpsJSON(options, payload) {
  return new Promise((resolve, reject) => {
    const req = https.request(options, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        try {
          const data = JSON.parse(text);
          // 带上状态码，便于定位「接口返回了什么」
          if (data && typeof data === 'object') data.__status = res.statusCode;
          resolve(data);
        } catch {
          const err = new Error('接口返回非 JSON（HTTP ' + res.statusCode + '）：' + text.slice(0, 200));
          err.status = res.statusCode;
          err.body = text.slice(0, 400);
          reject(err);
        }
      });
    });
    req.on('error', reject);
    req.setTimeout(20000, () => req.destroy(new Error('微信接口请求超时')));
    if (payload) req.write(payload);
    req.end();
  });
}

async function getAccessToken(appId, appSecret) {
  if (tokenCache.token && tokenCache.appId === appId && Date.now() < tokenCache.expiresAt) {
    return tokenCache.token;
  }
  const q = new URLSearchParams({ grant_type: 'client_credential', appid: appId, secret: appSecret });
  const data = await httpsJSON({
    hostname: 'api.weixin.qq.com',
    path: `/cgi-bin/token?${q.toString()}`,
    method: 'GET'
  });
  if (!data.access_token) {
    throw new Error('获取 access_token 失败：' + wxError(data));
  }
  tokenCache = {
    token: data.access_token,
    appId,
    expiresAt: Date.now() + Math.max(60, (data.expires_in || 7200) - 300) * 1000
  };
  return data.access_token;
}

async function handleWechatStatus(req, res) {
  const cfg = await readConfig();
  const cache = await loadWxCache();
  sendJSON(res, 200, {
    ok: true,
    configured: Boolean(cfg.appId && cfg.appSecret),
    appId: cfg.appId || '',
    hasSecret: Boolean(cfg.appSecret),
    cachedImages: Object.keys(cache).length,
    quotaBlocked: quotaBlockUntil > Date.now(),
    quotaResumeAt: quotaBlockUntil > Date.now() ? quotaBlockUntil : 0
  });
}

async function handleWechatConfig(req, res) {
  const body = await readBody(req, 64 * 1024);
  let data;
  try {
    data = JSON.parse(body.toString('utf8'));
  } catch {
    return sendError(res, 400, 'JSON 解析失败');
  }
  const cfg = await readConfig();
  const appId = String(data.appId || '').trim();
  const appSecret = String(data.appSecret || '').trim();

  // AppID 允许清空；Secret 留空表示沿用已保存的值
  cfg.appId = appId;
  if (appSecret) cfg.appSecret = appSecret;
  if (!appId) cfg.appSecret = '';

  await writeConfig(cfg);
  tokenCache = { token: null, expiresAt: 0, appId: null };
  sendJSON(res, 200, {
    ok: true,
    configured: Boolean(cfg.appId && cfg.appSecret),
    appId: cfg.appId,
    hasSecret: Boolean(cfg.appSecret)
  });
}

/** 以 multipart 形式向微信接口上传一张图片 */
function wxUploadImage(apiPath, token, filename, buf, mime) {
  const boundary = '----WxEditor' + crypto.randomBytes(10).toString('hex');
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="media"; filename="${filename}"\r\nContent-Type: ${mime}\r\n\r\n`
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  const payload = Buffer.concat([head, buf, tail]);

  return httpsJSON(
    {
      hostname: 'api.weixin.qq.com',
      path: `/cgi-bin/${apiPath}${apiPath.indexOf('?') === -1 ? '?' : '&'}access_token=${encodeURIComponent(token)}`,
      method: 'POST',
      headers: {
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
        'Content-Length': payload.length
      }
    },
    payload
  );
}

function wxError(data) {
  if (!data) return '微信接口无响应';
  if (data.errcode) {
    const hint = {
      40013: 'AppID 不正确：请核对公众号后台的「开发者ID(AppID)」，注意不要复制打码后的值',
      40125: 'AppSecret 不正确：请在公众号后台重置 AppSecret 后重新填写',
      40164: '调用接口的 IP 不在白名单，请把 errmsg 中的 IP 加入公众号后台「IP 白名单」',
      40001: 'access_token 无效，请检查 AppSecret 是否正确',
      48001: '该接口未授权：账号可能未认证，或没有素材/群发权限',
      40009: '图片大小超出限制（图片需小于 10MB）',
      40005: '文件类型不支持',
      45009: '接口日调用配额已用尽。该配额按天重置（次日 00:00 后恢复），期间请改用「本机图床 + 导出 HTML」，或等配额重置后再复制'
    }[data.errcode];
    return `errcode ${data.errcode}: ${data.errmsg}${hint ? '（' + hint + '）' : ''}`;
  }
  return data.errmsg || JSON.stringify(data);
}

/**
 * 上传图片到公众号，返回 mmbiz.qpic.cn 直链。
 * 优先用 media/uploadimg（图文内图片，不占用永久素材配额），
 * 失败再退回 material/add_material（永久素材）。
 *
 * 支持两种入参：
 *   - 请求体为图片二进制（浏览器生成的公式图 / 表格图）
 *   - ?name=xxx 从本地图床读取
 */
async function handleWechatUpload(req, res, url) {
  const cfg = await readConfig();
  if (!cfg.appId || !cfg.appSecret) return sendError(res, 400, '未配置 AppID / AppSecret');

  const ct = String(req.headers['content-type'] || '').split(';')[0].trim();
  let buf;
  let name;

  if (ct.startsWith('image/')) {
    try {
      buf = await readBody(req);
    } catch (e) {
      return sendError(res, 413, e.message);
    }
    if (!buf || !buf.length) return sendError(res, 400, '空文件');
    name = makeImageName(url.searchParams.get('name'), ct);
  } else {
    name = safeImageName(url.searchParams.get('name'));
    if (!name) return sendError(res, 400, '非法文件名');
    try {
      buf = await fsp.readFile(path.join(IMAGE_DIR, name));
    } catch {
      return sendError(res, 404, '本地图片不存在');
    }
  }

  const mime = ct.startsWith('image/') ? ct : (MIME[path.extname(name).toLowerCase()] || 'image/png');

  // 0) 内容哈希命中缓存：同一张图只上传一次，避免反复消耗接口配额
  const cache = await loadWxCache();
  const cacheKey = cfg.appId + ':' + hashBuffer(buf);
  const hit = cache[cacheKey];
  if (hit && hit.url) {
    return sendJSON(res, 200, { ok: true, name, url: hit.url, via: 'cache' });
  }

  // 配额刚被打满时不要再往微信发请求，直接快速失败
  if (quotaBlockUntil && Date.now() < quotaBlockUntil) {
    const mins = Math.ceil((quotaBlockUntil - Date.now()) / 60000);
    return sendJSON(res, 429, {
      ok: false,
      quota: true,
      errcode: 45009,
      error: '接口日调用配额已用尽，' + mins + ' 分钟内不再重试。请改用「本机图床 + 导出 HTML」，或等次日 00:00 配额重置'
    });
  }

  let token;
  try {
    token = await getAccessToken(cfg.appId, cfg.appSecret);
  } catch (e) {
    return sendError(res, 502, e.message);
  }

  // 1) 图文内图片：不消耗素材配额
  const r1 = await wxUploadImage('media/uploadimg', token, name, buf, mime);
  if (r1 && r1.url) {
    cache[cacheKey] = { url: r1.url, ts: Date.now(), via: 'uploadimg' };
    saveWxCacheSoon();
    return sendJSON(res, 200, { ok: true, name, url: r1.url, via: 'uploadimg' });
  }

  // 配额耗尽 / 凭据错误 / 未授权时，换接口重试没有意义，只会更糟
  const hardStop = [45009, 48001, 40164, 40013, 40125, 40001];
  if (r1 && hardStop.indexOf(r1.errcode) !== -1) {
    if (r1.errcode === 45009) {
      quotaBlockUntil = Date.now() + 30 * 60 * 1000;   // 30 分钟内不再尝试
      return sendJSON(res, 429, { ok: false, quota: true, errcode: 45009, error: wxError(r1) });
    }
    return sendJSON(res, 502, { ok: false, error: wxError(r1), errcode: r1.errcode });
  }

  // 2) 退回永久素材
  const r2 = await wxUploadImage('material/add_material?type=image', token, name, buf, mime);
  if (r2 && r2.url) {
    cache[cacheKey] = { url: r2.url, ts: Date.now(), via: 'material' };
    saveWxCacheSoon();
    return sendJSON(res, 200, { ok: true, name, url: r2.url, media_id: r2.media_id, via: 'material' });
  }

  if (r2 && r2.errcode === 45009) {
    quotaBlockUntil = Date.now() + 30 * 60 * 1000;
    return sendJSON(res, 429, { ok: false, quota: true, errcode: 45009, error: wxError(r2) });
  }

  sendJSON(res, 502, {
    ok: false,
    error: wxError(r2) || wxError(r1),
    errcode: (r2 && r2.errcode) || (r1 && r1.errcode) || 0
  });
}

/** 连通性自检：能拿到 access_token 说明 AppID/Secret 正确；再验证素材接口权限 */
async function handleWechatTest(req, res) {
  const cfg = await readConfig();
  if (!cfg.appId || !cfg.appSecret) {
    return sendJSON(res, 200, { ok: false, step: 'config', error: '未配置 AppID / AppSecret' });
  }
  let token;
  try {
    token = await getAccessToken(cfg.appId, cfg.appSecret);
  } catch (e) {
    return sendJSON(res, 200, { ok: false, step: 'token', error: e.message });
  }
  try {
    const data = await httpsJSON({
      hostname: 'api.weixin.qq.com',
      path: `/cgi-bin/material/get_materialcount?access_token=${encodeURIComponent(token)}`,
      method: 'GET'
    });
    if (data && data.errcode) {
      return sendJSON(res, 200, { ok: false, step: 'permission', error: wxError(data) });
    }
    return sendJSON(res, 200, {
      ok: true,
      step: 'done',
      imageCount: data.image_count,
      newsCount: data.news_count
    });
  } catch (e) {
    return sendJSON(res, 200, { ok: false, step: 'permission', error: e.message });
  }
}

/* ------------------------------------------------------------------ */
/* 知乎图片上传、公式校验与草稿推送（参考 zimya/zhihu_obsidian 实现）      */
/*                                                                     */
/* 1. 图片上传（image_service.ts）：                                    */
/*    计算图片 MD5 → POST https://api.zhihu.com/images 换取 image_id    */
/*    与阿里云 OSS 临时凭证 → PUT https://zhihu-pics-upload.zhimg.com   */
/*    （GIF 走 OSS 分片上传 + uploading_status 通知）→ 轮询状态获取      */
/*    永久直链 https://picx.zhimg.com/v2-{md5}.{ext} 及宽高、水印元数据 */
/*    （若 OSS 通道异常则自动回退 zhuanlan.zhihu.com/api/uploaded_images）*/
/* 2. 公式校验（math_table_validation.ts）：                            */
/*    请求 https://www.zhihu.com/equation?tex=... 校验 SVG 是否渲染成功 */
/* 3. 草稿推送（publish_service.ts）：                                  */
/*    POST /api/articles/drafts 创建草稿 + PATCH /api/articles/:id/draft */
/* ------------------------------------------------------------------ */

const ZHIHU_CACHE_PATH = path.join(ROOT, '.zhihu-cache.json');
const ZHIHU_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const OSS_SDK_UA = 'aliyun-sdk-js/6.8.0 Firefox 137.0 on OS X 10.15';

let zhihuCache = null;
let zhihuCacheTimer = null;

async function loadZhihuCache() {
  if (zhihuCache) return zhihuCache;
  try {
    const raw = JSON.parse(await fsp.readFile(ZHIHU_CACHE_PATH, 'utf8'));
    zhihuCache = (raw && typeof raw === 'object') ? raw : {};
  } catch {
    zhihuCache = {};
  }
  return zhihuCache;
}

function saveZhihuCacheSoon() {
  if (zhihuCacheTimer) return;
  zhihuCacheTimer = setTimeout(async () => {
    zhihuCacheTimer = null;
    try {
      const keys = Object.keys(zhihuCache);
      const alive = keys.filter((k) => {
        const item = zhihuCache[k];
        if (!item || !item.url) return false;
        if (zhihuUrlExpired(item.url) || String(item.url).indexOf('auth_key') !== -1) return false;
        return true;
      });
      if (alive.length !== keys.length) {
        const next = {};
        alive.forEach((k) => { next[k] = zhihuCache[k]; });
        zhihuCache = next;
      }
      await fsp.writeFile(ZHIHU_CACHE_PATH, JSON.stringify(zhihuCache), 'utf8');
    } catch { /* 缓存写失败不影响主流程 */ }
  }, 800);
  if (zhihuCacheTimer.unref) zhihuCacheTimer.unref();
}

function md5Hex(buf) {
  return crypto.createHash('md5').update(buf).digest('hex');
}

function hmacSha1Base64(key, message) {
  return crypto.createHmac('sha1', key).update(message, 'utf8').digest('base64');
}

/** 解析 Cookie 字符串为键值对象，并可按 zhihu_obsidian 规范筛选字段 */
function parseCookieMap(cookieStr) {
  const map = {};
  String(cookieStr || '').split(';').forEach((part) => {
    const idx = part.indexOf('=');
    if (idx !== -1) {
      const k = part.slice(0, idx).trim();
      const v = part.slice(idx + 1).trim();
      if (k) map[k] = v;
    }
  });
  return map;
}

function buildZhihuCookieHeader(cookieStr, keys) {
  const map = parseCookieMap(cookieStr);
  if (Array.isArray(keys) && keys.length) {
    const picked = keys.filter((k) => map[k] !== undefined).map((k) => `${k}=${map[k]}`);
    if (picked.length >= 2) return picked.join('; ');
  }
  return Object.keys(map).map((k) => `${k}=${map[k]}`).join('; ');
}

/** 从 Cookie 里取 _xsrf，知乎要求同时放在 x-xsrftoken 头里 */
function xsrfFromCookie(cookie) {
  const m = String(cookie || '').match(/(?:^|;\s*)_xsrf=([^;]+)/);
  return m ? decodeURIComponent(m[1]) : '';
}

/** 判断这段 Cookie 是否像已登录状态（有 z_c0 才算） */
function cookieLooksLoggedIn(cookie) {
  return /(?:^|;\s*)z_c0=/.test(String(cookie || ''));
}

/**
 * 纯内置解析图片类型（ext / mime）与像素宽高（width / height），
 * 替代 zhihu_obsidian 中的 file-type + image-size 依赖。
 */
function detectImageMeta(buf, fallbackMime) {
  let ext = 'png';
  let mime = fallbackMime && fallbackMime.startsWith('image/') ? fallbackMime : 'image/png';
  let width = 0;
  let height = 0;

  if (!buf || buf.length < 12) return { ext, mime, width, height };

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47) {
    ext = 'png';
    mime = 'image/png';
    if (buf.length >= 24) {
      width = buf.readUInt32BE(16);
      height = buf.readUInt32BE(20);
    }
    return { ext, mime, width, height };
  }

  // GIF: GIF87a / GIF89a
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) {
    ext = 'gif';
    mime = 'image/gif';
    width = buf.readUInt16LE(6);
    height = buf.readUInt16LE(8);
    return { ext, mime, width, height };
  }

  // JPEG: FF D8
  if (buf[0] === 0xFF && buf[1] === 0xD8) {
    ext = 'jpg';
    mime = 'image/jpeg';
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xFF) { i++; continue; }
      const marker = buf[i + 1];
      if (marker === 0xFF) { i++; continue; }
      if (marker === 0xD8 || marker === 0xD9 || (marker >= 0xD0 && marker <= 0xD7) || marker === 0x01) {
        i += 2;
        continue;
      }
      const segLen = buf.readUInt16BE(i + 2);
      if (segLen < 2) break;
      if (marker >= 0xC0 && marker <= 0xCF && marker !== 0xC4 && marker !== 0xC8 && marker !== 0xCC) {
        height = buf.readUInt16BE(i + 5);
        width = buf.readUInt16BE(i + 7);
        break;
      }
      i += 2 + segLen;
    }
    return { ext, mime, width, height };
  }

  // WebP: RIFF....WEBP
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
    ext = 'webp';
    mime = 'image/webp';
    const chunk = buf.toString('ascii', 12, 16);
    if (chunk === 'VP8 ' && buf.length >= 30) {
      width = buf.readUInt16LE(26) & 0x3fff;
      height = buf.readUInt16LE(28) & 0x3fff;
    } else if (chunk === 'VP8L' && buf.length >= 25) {
      const b = buf.readUInt32LE(21);
      width = (b & 0x3fff) + 1;
      height = ((b >> 14) & 0x3fff) + 1;
    } else if (chunk === 'VP8X' && buf.length >= 30) {
      width = 1 + buf.readUIntLE(24, 3);
      height = 1 + buf.readUIntLE(27, 3);
    }
    return { ext, mime, width, height };
  }

  // BMP: BM
  if (buf[0] === 0x42 && buf[1] === 0x4D && buf.length >= 26) {
    ext = 'bmp';
    mime = 'image/bmp';
    width = buf.readInt32LE(18);
    height = Math.abs(buf.readInt32LE(22));
    return { ext, mime, width, height };
  }

  // SVG
  const headStr = buf.slice(0, 512).toString('utf8').trim();
  if (/^(<\?xml[\s\S]*?)?<svg\b/i.test(headStr)) {
    ext = 'svg';
    mime = 'image/svg+xml';
    const wm = headStr.match(/\bwidth=["']([\d.]+)/i);
    const hm = headStr.match(/\bheight=["']([\d.]+)/i);
    if (wm) width = Math.round( parseFloat(wm[1]) ) || 0;
    if (hm) height = Math.round( parseFloat(hm[1]) ) || 0;
    return { ext, mime, width, height };
  }

  const extFromMime = CT_EXT[mime] ? CT_EXT[mime].slice(1) : 'png';
  return { ext: extFromMime, mime, width, height };
}

/** 通用 HTTPS 请求（返回 status, headers, buffer, text） */
function httpsRaw(options, payload) {
  return new Promise((resolve, reject) => {
    const req = https.request(options, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buffer = Buffer.concat(chunks);
        resolve({
          status: res.statusCode || 0,
          headers: res.headers || {},
          buffer,
          text: buffer.toString('utf8')
        });
      });
    });
    req.on('error', reject);
    req.setTimeout(20000, () => req.destroy(new Error('请求超时')));
    if (payload) req.write(payload);
    req.end();
  });
}

/** 下载公网图片（对应 zhihu_obsidian 的 getOnlineImg，支持重定向） */
function fetchRemoteBuffer(targetUrl, redirects = 3) {
  return new Promise((resolve, reject) => {
    let parsed;
    try { parsed = new URL(targetUrl); } catch (e) { return reject(e); }
    const client = parsed.protocol === 'https:' ? https : http;
    const req = client.request({
      hostname: parsed.hostname,
      port: parsed.port || undefined,
      path: parsed.pathname + parsed.search,
      method: 'GET',
      headers: {
        'User-Agent': ZHIHU_UA,
        'Accept': 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8'
      }
    }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirects > 0) {
        const nextUrl = new URL(res.headers.location, targetUrl).href;
        res.resume();
        return resolve(fetchRemoteBuffer(nextUrl, redirects - 1));
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error('下载远程图片失败 HTTP ' + res.statusCode));
      }
      const chunks = [];
      let size = 0;
      res.on('data', (c) => {
        size += c.length;
        if (size > MAX_UPLOAD) { req.destroy(new Error('远程图片超过大小限制')); return; }
        chunks.push(c);
      });
      res.on('end', () => resolve(Buffer.concat(chunks)));
    });
    req.on('error', reject);
    req.setTimeout(15000, () => req.destroy(new Error('下载远程图片超时')));
    req.end();
  });
}

async function handleZhihuStatus(req, res) {
  const cfg = await readConfig();
  const cache = await loadZhihuCache();
  const cookie = String(cfg.zhihuCookie || '');
  sendJSON(res, 200, {
    ok: true,
    configured: cookieLooksLoggedIn(cookie),
    hasCookie: Boolean(cookie),
    cachedImages: Object.keys(cache).length
  });
}

/** GET /api/zhihu/config：把已保存的 Cookie 交还给前端，用于打开弹窗时回填 */
async function handleZhihuGetConfig(req, res) {
  const cfg = await readConfig();
  const cookie = String(cfg.zhihuCookie || '');
  sendJSON(res, 200, {
    ok: true,
    configured: cookieLooksLoggedIn(cookie),
    hasCookie: Boolean(cookie),
    cookie
  });
}

async function handleZhihuConfig(req, res) {
  const body = await readBody(req, 64 * 1024);
  let data;
  try {
    data = JSON.parse(body.toString('utf8'));
  } catch {
    return sendError(res, 400, 'JSON 解析失败');
  }
  const cfg = await readConfig();

  // 从「网络 → 请求标头」整行复制时，可能带 Cookie: 前缀、换行、多余空格，统一归一化
  const cookie = String(data.cookie || '')
    .replace(/^cookie:\s*/i, '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s*;\s*/g, '; ')
    .trim();

  if (!cookie) {
    delete cfg.zhihuCookie;
    await writeConfig(cfg);
    return sendJSON(res, 200, { ok: true, configured: false });
  }

  const has = (name) => new RegExp('(?:^|;\\s*)' + name + '=').test(cookie);
  const missing = [];
  if (!has('z_c0')) missing.push('z_c0（登录令牌，没有它等于未登录）');
  if (!has('_xsrf')) missing.push('_xsrf（要写进 x-xsrftoken 请求头，缺了必被拒）');
  if (missing.length) {
    return sendError(res, 400, 'Cookie 缺少关键字段：' + missing.join('；'));
  }

  cfg.zhihuCookie = cookie;
  await writeConfig(cfg);
  sendJSON(res, 200, {
    ok: true,
    configured: true,
    fields: cookie.split(';').map((s) => s.split('=')[0].trim()).filter(Boolean)
  });
}

/* ---------- zhihu_obsidian 同款 OSS 图片直传管线 ---------- */

function buildOssSignatureString(method, contentType, date, securityToken, userAgent, resourcePath, subResource = '') {
  const canonicalizedOssHeaders =
    `x-oss-date:${date}\n` +
    `x-oss-security-token:${securityToken}\n` +
    `x-oss-user-agent:${userAgent}\n`;
  return `${method}\n\n${contentType}\n${date}\n${canonicalizedOssHeaders}${resourcePath}${subResource}`;
}

async function zhihuGetImgIdFromHash(cookie, imgHash) {
  const cookiesHeader = buildZhihuCookieHeader(cookie, [
    '_zap', '_xsrf', 'BEC', 'd_c0', 'captcha_session_v2', 'z_c0'
  ]);
  const payload = Buffer.from(JSON.stringify({ image_hash: imgHash, source: 'article' }), 'utf8');
  return httpsJSON({
    hostname: 'api.zhihu.com',
    path: '/images',
    method: 'POST',
    headers: {
      'User-Agent': ZHIHU_UA,
      'Content-Type': 'application/json',
      'Accept-Language': 'zh-CN,zh;q=0.8,zh-TW;q=0.7,zh-HK;q=0.5,en-US;q=0.3,en;q=0.2',
      'Cookie': cookiesHeader,
      'Content-Length': payload.length
    }
  }, payload);
}

async function zhihuUploadGifMultipartOss(cookie, buf, uploadToken, imgHash, imageId) {
  const bucketName = 'zhihu-pics';
  const objectKey = `v2-${imgHash}`;
  const resourcePath = `/${bucketName}/${objectKey}`;
  const cookiesHeader = buildZhihuCookieHeader(cookie, [
    '_zap', '_xsrf', 'BEC', 'd_c0', 'captcha_session_v2', 'z_c0'
  ]);
  const ua = ZHIHU_UA;
  const date = new Date().toUTCString();

  // Step 1: Initiate multipart upload
  const initSub = '?uploads';
  const initCt = 'image/gif';
  const initSig = hmacSha1Base64(
    uploadToken.access_key,
    buildOssSignatureString('POST', initCt, date, uploadToken.access_token, ua, resourcePath, initSub)
  );
  const initRes = await httpsRaw({
    hostname: 'zhihu-pics-upload.zhimg.com',
    path: `/${objectKey}${initSub}`,
    method: 'POST',
    headers: {
      'User-Agent': ua,
      'Content-Type': initCt,
      'x-oss-date': date,
      'x-oss-user-agent': ua,
      'x-oss-security-token': uploadToken.access_token,
      'Authorization': `OSS ${uploadToken.access_id}:${initSig}`,
      'Content-Length': 0
    }
  });
  if (initRes.status !== 200) throw new Error('OSS GIF 分片初始化失败 HTTP ' + initRes.status);
  const mUploadId = initRes.text.match(/<UploadId>([^<]+)<\/UploadId>/);
  if (!mUploadId) throw new Error('OSS 未返回 UploadId');
  const uploadId = mUploadId[1];

  // Step 2: Upload parts
  const chunkSize = 1024 * 1024;
  const partCount = Math.ceil(buf.length / chunkSize);
  const partsETags = [];
  const partCt = 'application/octet-stream';

  for (let i = 0; i < partCount; i++) {
    const partNumber = i + 1;
    const chunk = buf.slice(i * chunkSize, Math.min((i + 1) * chunkSize, buf.length));
    const partSub = `?partNumber=${partNumber}&uploadId=${uploadId}`;
    const partSig = hmacSha1Base64(
      uploadToken.access_key,
      buildOssSignatureString('PUT', partCt, date, uploadToken.access_token, ua, resourcePath, partSub)
    );
    const partRes = await httpsRaw({
      hostname: 'zhihu-pics-upload.zhimg.com',
      path: `/${objectKey}${partSub}`,
      method: 'PUT',
      headers: {
        'User-Agent': ua,
        'Content-Type': partCt,
        'x-oss-date': date,
        'x-oss-user-agent': ua,
        'x-oss-security-token': uploadToken.access_token,
        'Authorization': `OSS ${uploadToken.access_id}:${partSig}`,
        'Content-Length': chunk.length
      }
    }, chunk);
    if (partRes.status !== 200) throw new Error(`OSS GIF 分片 ${partNumber} 上传失败 HTTP ${partRes.status}`);
    const eTag = partRes.headers['etag'] || partRes.headers['ETag'] || '';
    partsETags.push({ partNumber, eTag });
  }

  // Step 3: Complete multipart upload
  const compSub = `?uploadId=${uploadId}`;
  const compCt = 'application/xml';
  let xmlBody = '<?xml version="1.0" encoding="UTF-8"?>\n<CompleteMultipartUpload>\n';
  partsETags.forEach((p) => {
    xmlBody += `<Part><PartNumber>${p.partNumber}</PartNumber><ETag>${p.eTag}</ETag></Part>\n`;
  });
  xmlBody += '</CompleteMultipartUpload>';
  const xmlBuf = Buffer.from(xmlBody, 'utf8');
  const compSig = hmacSha1Base64(
    uploadToken.access_key,
    buildOssSignatureString('POST', compCt, date, uploadToken.access_token, ua, resourcePath, compSub)
  );
  const compRes = await httpsRaw({
    hostname: 'zhihu-pics-upload.zhimg.com',
    path: `/${objectKey}${compSub}`,
    method: 'POST',
    headers: {
      'User-Agent': ua,
      'Content-Type': compCt,
      'x-oss-date': date,
      'x-oss-user-agent': ua,
      'x-oss-security-token': uploadToken.access_token,
      'Authorization': `OSS ${uploadToken.access_id}:${compSig}`,
      'Content-Length': xmlBuf.length
    }
  }, xmlBuf);
  if (compRes.status !== 200) throw new Error('OSS GIF 完成分片失败 HTTP ' + compRes.status);

  // Step 4: Notify Zhihu server
  const notifyPayload = Buffer.from(JSON.stringify({ upload_result: 'success' }), 'utf8');
  const notifyRes = await httpsRaw({
    hostname: 'api.zhihu.com',
    path: `/images/${imageId}/uploading_status`,
    method: 'PUT',
    headers: {
      'User-Agent': ua,
      'Cookie': cookiesHeader,
      'Content-Type': 'application/json',
      'Referer': 'https://zhuanlan.zhihu.com/',
      'Origin': 'https://zhuanlan.zhihu.com',
      'Content-Length': notifyPayload.length
    }
  }, notifyPayload);
  if (notifyRes.status !== 200) throw new Error('通知知乎 GIF 上传状态失败 HTTP ' + notifyRes.status);
}

async function zhihuUploadToOss(cookie, imgId, buf, mimeType, imgHash, uploadToken) {
  if (mimeType === 'image/gif') {
    await zhihuUploadGifMultipartOss(cookie, buf, uploadToken, imgHash, imgId);
    return;
  }
  const utcDate = new Date().toUTCString();
  const stringToSign = buildOssSignatureString(
    'PUT',
    mimeType,
    utcDate,
    uploadToken.access_token,
    OSS_SDK_UA,
    `/zhihu-pics/v2-${imgHash}`
  );
  const signature = hmacSha1Base64(uploadToken.access_key, stringToSign);
  const res = await httpsRaw({
    hostname: 'zhihu-pics-upload.zhimg.com',
    path: `/v2-${imgHash}`,
    method: 'PUT',
    headers: {
      'User-Agent': ZHIHU_UA,
      'Content-Type': mimeType,
      'Accept-Language': 'zh-CN,zh;q=0.8,zh-TW;q=0.7,zh-HK;q=0.5,en-US;q=0.3,en;q=0.2',
      'x-oss-date': utcDate,
      'x-oss-user-agent': OSS_SDK_UA,
      'x-oss-security-token': uploadToken.access_token,
      'authorization': `OSS ${uploadToken.access_id}:${signature}`,
      'Content-Length': buf.length
    }
  }, buf);
  if (res.status < 200 || res.status >= 300) {
    throw new Error('OSS 上传失败 HTTP ' + res.status + '：' + res.text.slice(0, 200));
  }
}

async function zhihuFetchImgStatus(cookie, imgId) {
  const cookiesHeader = buildZhihuCookieHeader(cookie, [
    '_zap', '_xsrf', 'BEC', 'd_c0', 'captcha_session_v2', 'z_c0'
  ]);
  return httpsJSON({
    hostname: 'api.zhihu.com',
    path: `/images/${imgId}`,
    method: 'GET',
    headers: {
      'User-Agent': ZHIHU_UA,
      'Accept-Language': 'zh-CN,zh;q=0.8,zh-TW;q=0.7,zh-HK;q=0.5,en-US;q=0.3,en;q=0.2',
      'Cookie': cookiesHeader
    }
  });
}

function getDefaultZhihuImgStatus(hash) {
  const src = `https://picx.zhimg.com/v2-${hash}`;
  return {
    status: 'processing',
    src,
    watermark: 'original',
    watermark_hash: `v2-${hash}`,
    watermark_src: src,
    original_hash: `v2-${hash}`,
    original_src: src,
    fallback: true
  };
}

async function zhihuPollImgStatus(cookie, imgId, imgHash, maxRetry = 8, intervalMs = 1200) {
  for (let i = 0; i < maxRetry; i++) {
    try {
      const status = await zhihuFetchImgStatus(cookie, imgId);
      if (status && status.status === 'success') return status;
    } catch {
      break;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return getDefaultZhihuImgStatus(imgHash);
}

function appendImgExt(baseUrl, ext) {
  const u = String(baseUrl || '');
  if (!u) return '';
  if (/\.(png|jpe?g|gif|webp|bmp|svg)(?:[?#]|$)/i.test(u)) return u;
  return `${u}.${ext || 'png'}`;
}

/**
 * 按 zhihu_obsidian 的 getZhihuImg 流程上传图片，返回永久 zhimg 地址与完整属性。
 */
async function uploadViaZhihuOssPipeline(cookie, buf, meta) {
  const imgHash = md5Hex(buf);
  const idRes = await zhihuGetImgIdFromHash(cookie, imgHash);
  if (!idRes || !idRes.upload_file || !idRes.upload_file.image_id) {
    const status = (idRes && idRes.__status) || '';
    const msg = (idRes && idRes.error && (idRes.error.message || idRes.error.code)) ||
      (idRes && idRes.message) || JSON.stringify(idRes || {}).slice(0, 200);
    const err = new Error('获取知乎 image_id 失败（HTTP ' + status + '）：' + msg);
    err.status = status;
    throw err;
  }

  const imgId = idRes.upload_file.image_id;
  const imgState = idRes.upload_file.state;
  const uploadToken = idRes.upload_token;

  if (imgState === 2) {
    if (!uploadToken || !uploadToken.access_id || !uploadToken.access_key || !uploadToken.access_token) {
      throw new Error('知乎未返回 OSS 上传凭证');
    }
    await zhihuUploadToOss(cookie, imgId, buf, meta.mime, imgHash, uploadToken);
  }

  const imgStatus = await zhihuPollImgStatus(cookie, imgId, imgHash);
  const ext = meta.ext || 'png';
  const originalSrc = appendImgExt(imgStatus.original_src || imgStatus.src, ext);
  const watermarkSrc = appendImgExt(imgStatus.watermark_src || imgStatus.original_src || imgStatus.src, ext);

  return {
    url: originalSrc,
    original_src: originalSrc,
    watermark_src: watermarkSrc,
    watermark: imgStatus.watermark || 'original',
    width: meta.width || 0,
    height: meta.height || 0,
    ext,
    fallback: Boolean(imgStatus.fallback || String(imgStatus.src || '').indexOf('auth_key') !== -1)
  };
}

/** 旧版兜底：multipart 上传到 zhuanlan.zhihu.com/api/uploaded_images */
function zhihuUploadImageFallback(cookie, filename, buf, mime) {
  const boundary = '----ZhihuEditor' + crypto.randomBytes(10).toString('hex');
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="source"\r\n\r\narticle\r\n` +
    `--${boundary}\r\nContent-Disposition: form-data; name="picture"; filename="${filename}"\r\n` +
    `Content-Type: ${mime}\r\n\r\n`
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  const payload = Buffer.concat([head, buf, tail]);

  return httpsJSON(
    {
      hostname: 'zhuanlan.zhihu.com',
      path: '/api/uploaded_images',
      method: 'POST',
      headers: {
        'Cookie': cookie,
        'x-xsrftoken': xsrfFromCookie(cookie),
        'x-requested-with': 'fetch',
        'Origin': 'https://zhuanlan.zhihu.com',
        'Referer': 'https://zhuanlan.zhihu.com/write',
        'User-Agent': ZHIHU_UA,
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
        'Content-Length': payload.length
      }
    },
    payload
  );
}

/** 从知乎返回里取出图片地址 */
function zhihuImageUrl(data) {
  if (!data || typeof data !== 'object') return '';
  const raw = [data.src, data.original_src, data.watermark_src, data.url]
    .filter((u) => typeof u === 'string' && /^https:\/\//i.test(u));

  const stable = raw.find((u) => /^https:\/\/[^/]*zhimg\.com\//i.test(u));
  if (stable) return stable;
  if (raw.length) return raw[0];

  if (typeof data.hash === 'string' && data.hash) {
    return 'https://pic1.zhimg.com/' + data.hash + '_b.jpg';
  }
  return '';
}

function zhihuUrlExpired(url) {
  const m = String(url || '').match(/[?&]expiration=(\d+)/);
  if (!m) return false;
  return Date.now() > Number(m[1]) * 1000 - 60 * 1000;
}

/**
 * 上传图片到知乎图床（优先使用 zhihu_obsidian 的 api.zhihu.com/images + OSS 直传管线）。
 * 支持三种入参：
 *   1. 请求体为图片二进制
 *   2. ?name=xxx 从本地图床读取
 *   3. ?url=https://... 由服务端代抓远程图片再上传知乎（对应 zhihu_obsidian 的 getOnlineImg）
 */
async function handleZhihuUpload(req, res, url) {
  const cfg = await readConfig();
  const cookie = String(cfg.zhihuCookie || '');
  if (!cookie) return sendError(res, 400, '未配置知乎登录凭据');

  const ct = String(req.headers['content-type'] || '').split(';')[0].trim();
  const remoteUrl = url.searchParams.get('url') || '';
  let buf;
  let name;

  if (ct.startsWith('image/')) {
    try {
      buf = await readBody(req);
    } catch (e) {
      return sendError(res, 413, e.message);
    }
    if (!buf || !buf.length) return sendError(res, 400, '空文件');
    name = makeImageName(url.searchParams.get('name'), ct);
  } else if (remoteUrl && /^https?:\/\//i.test(remoteUrl)) {
    try {
      buf = await fetchRemoteBuffer(remoteUrl);
    } catch (e) {
      return sendError(res, 502, '抓取远程图片失败：' + e.message);
    }
    if (!buf || !buf.length) return sendError(res, 400, '远程图片为空');
    name = makeImageName(remoteUrl.split('/').pop() || 'remote.png', '');
  } else {
    name = safeImageName(url.searchParams.get('name'));
    if (!name) return sendError(res, 400, '非法文件名');
    try {
      buf = await fsp.readFile(path.join(IMAGE_DIR, name));
    } catch {
      return sendError(res, 404, '本地图片不存在');
    }
  }

  const fallbackMime = ct.startsWith('image/') ? ct : (MIME[path.extname(name).toLowerCase()] || 'image/png');
  const meta = detectImageMeta(buf, fallbackMime);

  const cache = await loadZhihuCache();
  const md5Key = md5Hex(buf);
  const sha1Key = hashBuffer(buf);
  const hit = cache[md5Key] || cache[sha1Key];
  if (hit && hit.url && !zhihuUrlExpired(hit.url) && String(hit.url).indexOf('auth_key') === -1) {
    return sendJSON(res, 200, {
      ok: true,
      name,
      url: hit.url,
      original_src: hit.original_src || hit.url,
      watermark_src: hit.watermark_src || hit.url,
      watermark: hit.watermark || 'original',
      width: hit.width || meta.width || 0,
      height: hit.height || meta.height || 0,
      ext: hit.ext || meta.ext || 'png',
      via: 'cache'
    });
  }

  // 1) 首选 zhihu_obsidian 的 OSS 管线（获取永久 picx.zhimg.com/v2-{md5}.{ext} 地址）
  try {
    const ossRes = await uploadViaZhihuOssPipeline(cookie, buf, meta);
    if (!ossRes.fallback) {
      cache[md5Key] = {
        url: ossRes.url,
        original_src: ossRes.original_src,
        watermark_src: ossRes.watermark_src,
        watermark: ossRes.watermark,
        width: ossRes.width,
        height: ossRes.height,
        ext: ossRes.ext,
        ts: Date.now()
      };
      saveZhihuCacheSoon();
    }
    return sendJSON(res, 200, {
      ok: true,
      name,
      url: ossRes.url,
      original_src: ossRes.original_src,
      watermark_src: ossRes.watermark_src,
      watermark: ossRes.watermark,
      width: ossRes.width,
      height: ossRes.height,
      ext: ossRes.ext,
      via: 'oss'
    });
  } catch (ossErr) {
    // 若 OSS 链路报非鉴权异常，尝试回退到 uploaded_images
    if (ossErr && (ossErr.status === 401 || ossErr.status === 403)) {
      return sendJSON(res, 502, {
        ok: false,
        error: ossErr.message + '（Cookie 可能已过期，请重新复制）'
      });
    }
  }

  // 2) 兜底回退：zhuanlan.zhihu.com/api/uploaded_images
  let data;
  try {
    data = await zhihuUploadImageFallback(cookie, name, buf, meta.mime);
  } catch (e) {
    const extra = e.body ? '；响应：' + e.body : '';
    return sendError(res, 502, '知乎接口请求失败：' + e.message + extra);
  }

  const src = zhihuImageUrl(data);
  if (!src) {
    const status = (data && data.__status) || '';
    const msg = (data && data.error && (data.error.message || data.error.code)) ||
      (data && data.message) || JSON.stringify(data).slice(0, 300);
    return sendJSON(res, 502, {
      ok: false,
      error: '知乎返回异常（HTTP ' + status + '）：' + msg +
        '（Cookie 可能已过期，请重新复制）'
    });
  }

  const entry = {
    url: src,
    original_src: src,
    watermark_src: src,
    watermark: (data && data.watermark) || 'original',
    width: meta.width || (data && data.rawwidth) || 0,
    height: meta.height || (data && data.rawheight) || 0,
    ext: meta.ext || 'png',
    ts: Date.now()
  };
  if (!zhihuUrlExpired(src)) {
    cache[md5Key] = entry;
    saveZhihuCacheSoon();
  }
  sendJSON(res, 200, Object.assign({ ok: true, name, via: 'upload' }, entry));
}

/**
 * 校验知乎公式服务渲染结果（对应 zhihu_obsidian 的 math_table_validation.ts）。
 * 知乎对非法 TeX 也返回 HTTP 200，但 SVG 内含 merror / mjx-error 或红色背景框。
 */
function isRenderedZhihuEquation(res) {
  if (!res || res.status !== 200) return false;
  const ct = String(res.headers['content-type'] || '').trim();
  if (!/^image\/svg\+xml(?:;|$)/i.test(ct)) return false;
  const svg = String(res.text || '').trim();
  if (!/^<svg\b/i.test(svg) || !/<\/svg>$/i.test(svg)) return false;
  if (/<(?:merror|parsererror)\b|class=["'][^"']*\bmjx-error\b/i.test(svg)) return false;
  if (/<rect\b[^>]*\bfill=["']rgba\(247,\s*86,\s*89,\s*0\.08\)["']/i.test(svg)) return false;
  return true;
}

async function checkSingleZhihuEquation(tex, cookie) {
  const encoded = encodeURIComponent(String(tex || ''));
  const pathUrl = `/equation?tex=${encoded}`;
  if (('https://www.zhihu.com' + pathUrl).length > 7500) return false;
  try {
    const headers = {
      'User-Agent': ZHIHU_UA,
      'Referer': 'https://zhuanlan.zhihu.com/'
    };
    if (cookie) headers['Cookie'] = cookie;
    const res = await httpsRaw({
      hostname: 'www.zhihu.com',
      path: pathUrl,
      method: 'GET',
      headers
    });
    // 无 Cookie 时知乎偶尔返回 40362 频率限制，此时不误判为公式语法错误
    if (res && (res.status === 403 || res.status === 429)) return true;
    return isRenderedZhihuEquation(res);
  } catch {
    return true;
  }
}

async function handleZhihuValidateEquation(req, res, url) {
  const cfg = await readConfig();
  const cookie = String(cfg.zhihuCookie || '');
  if (req.method === 'GET') {
    const tex = url.searchParams.get('tex') || '';
    if (!tex) return sendJSON(res, 200, { ok: true, valid: false });
    const valid = await checkSingleZhihuEquation(tex, cookie);
    return sendJSON(res, 200, { ok: true, valid });
  }
  const body = await readBody(req, 512 * 1024);
  let data;
  try {
    data = JSON.parse(body.toString('utf8'));
  } catch {
    return sendError(res, 400, 'JSON 解析失败');
  }
  const list = Array.isArray(data.equations)
    ? data.equations
    : (typeof data.tex === 'string' && data.tex ? [data.tex] : []);
  const results = [];
  for (const tex of list) {
    results.push(await checkSingleZhihuEquation(tex, cookie));
  }
  const allValid = results.length > 0 && results.every(Boolean);
  sendJSON(res, 200, { ok: true, valid: allValid, results, allValid });
}

/**
 * 直接创建/更新知乎文章草稿（对应 zhihu_obsidian 的 publish_service.ts：newDraft + patchDraft）。
 */
async function handleZhihuDraft(req, res) {
  const cfg = await readConfig();
  const cookie = String(cfg.zhihuCookie || '');
  if (!cookie) return sendError(res, 400, '未配置知乎登录凭据');

  const body = await readBody(req, 10 * 1024 * 1024);
  let data;
  try {
    data = JSON.parse(body.toString('utf8'));
  } catch {
    return sendError(res, 400, 'JSON 解析失败');
  }

  const title = String(data.title || '未命名文章').trim() || '未命名文章';
  const content = String(data.content || '');
  const toc = Boolean(data.toc);
  let articleId = String(data.articleId || '').trim();

  const cookiesHeader = buildZhihuCookieHeader(cookie, [
    '_zap', '_xsrf', 'BEC', 'd_c0', 'captcha_session_v2', 'z_c0'
  ]);
  const xsrftoken = xsrfFromCookie(cookie);

  try {
    if (!articleId) {
      const createPayload = Buffer.from(JSON.stringify({
        title,
        delta_time: 0,
        can_reward: false
      }), 'utf8');
      const createRes = await httpsJSON({
        hostname: 'zhuanlan.zhihu.com',
        path: '/api/articles/drafts',
        method: 'POST',
        headers: {
          'User-Agent': ZHIHU_UA,
          'Content-Type': 'application/json',
          'Accept-Language': 'zh-CN,zh;q=0.8,zh-TW;q=0.7,zh-HK;q=0.5,en-US;q=0.3,en;q=0.2',
          'Referer': 'https://zhuanlan.zhihu.com/write',
          'Origin': 'https://zhuanlan.zhihu.com',
          'x-requested-with': 'fetch',
          'x-xsrftoken': xsrftoken,
          'Cookie': cookiesHeader,
          'Content-Length': createPayload.length
        }
      }, createPayload);

      if (!createRes || !createRes.id) {
        const status = (createRes && createRes.__status) || '';
        const msg = (createRes && createRes.error && createRes.error.message) ||
          JSON.stringify(createRes || {}).slice(0, 200);
        return sendError(res, 502, `创建知乎草稿失败（HTTP ${status}）：${msg}`);
      }
      articleId = String(createRes.id);
    }

    const patchPayload = Buffer.from(JSON.stringify({
      title,
      content,
      table_of_contents: toc,
      delta_time: 30,
      can_reward: false
    }), 'utf8');
    const patchRes = await httpsRaw({
      hostname: 'zhuanlan.zhihu.com',
      path: `/api/articles/${encodeURIComponent(articleId)}/draft`,
      method: 'PATCH',
      headers: {
        'User-Agent': ZHIHU_UA,
        'Content-Type': 'application/json',
        'Accept-Language': 'zh-CN,zh;q=0.8,zh-TW;q=0.7,zh-HK;q=0.5,en-US;q=0.3,en;q=0.2',
        'Referer': `https://zhuanlan.zhihu.com/p/${articleId}/edit`,
        'Origin': 'https://zhuanlan.zhihu.com',
        'x-requested-with': 'fetch',
        'x-xsrftoken': xsrftoken,
        'Cookie': cookiesHeader,
        'Content-Length': patchPayload.length
      }
    }, patchPayload);

    if (patchRes.status < 200 || patchRes.status >= 300) {
      return sendError(res, 502, `写入知乎草稿失败（HTTP ${patchRes.status}）：${patchRes.text.slice(0, 200)}`);
    }

    sendJSON(res, 200, {
      ok: true,
      id: articleId,
      editUrl: `https://zhuanlan.zhihu.com/p/${articleId}/edit`
    });
  } catch (e) {
    sendError(res, 502, '推送知乎草稿失败：' + e.message);
  }
}

/**
 * 查询本机公网出口 IP（方便用户复制到微信公众号后台「IP 白名单」）。
 */
async function handlePublicIp(req, res) {
  const providers = [
    { hostname: 'api.ipify.org', path: '/' },
    { hostname: '4.ipw.cn', path: '/' },
    { hostname: 'ifconfig.me', path: '/ip' },
    { hostname: 'ipinfo.io', path: '/ip' }
  ];
  for (const p of providers) {
    try {
      const r = await httpsRaw({
        hostname: p.hostname,
        path: p.path,
        method: 'GET',
        headers: { 'User-Agent': 'curl/8.0' }
      });
      if (r.status === 200 && r.text) {
        const ip = r.text.trim().split(/\s+/)[0];
        if (/^(?:\d{1,3}\.){3}\d{1,3}$|^[0-9a-f:]+$/i.test(ip)) {
          return sendJSON(res, 200, { ok: true, ip });
        }
      }
    } catch { /* try next provider */ }
  }
  sendError(res, 502, '无法查询本机公网 IP，请检查网络连接');
}

function findChromiumBrowser() {
  const candidates = process.platform === 'win32'
    ? [
        'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
        'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
        'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'
      ]
    : process.platform === 'darwin'
      ? [
          '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
          '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
        ]
      : ['microsoft-edge', 'google-chrome', 'chromium', 'chromium-browser'];

  for (const p of candidates) {
    if (!p.includes('/') && !p.includes('\\')) return p;
    if (fs.existsSync(p)) return p;
  }
  return '';
}

function getFreeLocalPort() {
  const net = require('net');
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function fetchLocalJson(port, reqPath) {
  return new Promise((resolve, reject) => {
    const req = http.get({ hostname: '127.0.0.1', port, path: reqPath, timeout: 1500 }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch (e) {
          reject(e);
        }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('timeout')));
  });
}

/**
 * 找到能执行 Network.getAllCookies 的页面级 target。
 * 注意：该方法只在页面 target 上可用，浏览器级（/json/version 给的）WebSocket 会报
 * "Network.getAllCookies wasn't found" —— 之前扫码登录后一直拿不到 Cookie 就是踩了这个。
 */
async function findZhihuPageTarget(port) {
  const list = await fetchLocalJson(port, '/json/list').catch(() => []);
  const pages = (Array.isArray(list) ? list : []).filter((p) => p && p.type === 'page' && p.webSocketDebuggerUrl);
  if (!pages.length) return '';
  const zhihu = pages.find((p) => /zhihu\.com/i.test(p.url || ''));
  return (zhihu || pages[0]).webSocketDebuggerUrl;
}

function cdpCall(wsUrl, method, params) {
  return new Promise((resolve, reject) => {
    if (typeof WebSocket === 'undefined') {
      return reject(new Error('当前 Node 版本不支持内置 WebSocket，请升级至 Node 22+ 或手动粘贴 Cookie'));
    }
    const ws = new WebSocket(wsUrl);
    const id = Math.floor(Math.random() * 1e6) + 1;
    const timer = setTimeout(() => {
      try { ws.close(); } catch {}
      reject(new Error('CDP 请求超时'));
    }, 4000);
    ws.addEventListener('open', () => {
      ws.send(JSON.stringify({ id, method, params: params || {} }));
    });
    ws.addEventListener('message', (ev) => {
      try {
        const msg = JSON.parse(String(ev.data));
        if (msg.id === id) {
          clearTimeout(timer);
          try { ws.close(); } catch {}
          if (msg.error) reject(new Error(msg.error.message || 'CDP error'));
          else resolve(msg.result || {});
        }
      } catch {}
    });
    ws.addEventListener('error', () => {
      clearTimeout(timer);
      reject(new Error('CDP 连接失败'));
    });
  });
}

let zhihuLoginBusy = false;

/**
 * 弹出独立浏览器窗口打开知乎登录页，用户扫码/登录后自动提取 z_c0 等完整 Cookie 并保存到 config.json。
 */
async function handleZhihuBrowserLogin(req, res) {
  if (zhihuLoginBusy) {
    return sendError(res, 409, '已有知乎登录窗口正在运行，请在弹出的窗口中完成登录');
  }
  const browserBin = findChromiumBrowser();
  if (!browserBin) {
    return sendError(res, 500, '未找到 Edge 或 Chrome 浏览器，请手动复制 Cookie');
  }

  zhihuLoginBusy = true;
  const os = require('os');
  const { spawn } = require('child_process');
  const tmpDir = path.join(os.tmpdir(), 'zhihu-login-' + Date.now());
  let child = null;

  const cleanup = () => {
    zhihuLoginBusy = false;
    if (child && !child.killed) {
      try { child.kill(); } catch {}
    }
    setTimeout(() => {
      fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }, 800);
  };

  try {
    await fsp.mkdir(tmpDir, { recursive: true });
    const cdpPort = await getFreeLocalPort();
    child = spawn(browserBin, [
      `--remote-debugging-port=${cdpPort}`,
      `--user-data-dir=${tmpDir}`,
      '--app=https://www.zhihu.com/signin',
      '--window-size=500,700',
      '--no-first-run',
      '--no-default-browser-check'
    ], { stdio: 'ignore' });

    let exited = false;
    child.on('exit', () => { exited = true; });
    child.on('error', () => { exited = true; });

    // 等待 CDP 端口就绪
    let cdpReady = false;
    const deadline = Date.now() + 180000; // 最多等待 3 分钟
    while (!exited && Date.now() < deadline) {
      try {
        const ver = await fetchLocalJson(cdpPort, '/json/version');
        if (ver && ver.webSocketDebuggerUrl) {
          cdpReady = true;
          break;
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 300));
    }
    if (!cdpReady) {
      cleanup();
      return sendError(res, 500, '未能启动浏览器登录窗口');
    }

    // 轮询知乎 Cookie，等待用户完成登录（出现 z_c0）。
    // 必须连**页面级** target，浏览器级 WebSocket 上调 Network.getAllCookies 会
    // 报 "wasn't found"，被 catch 吞掉后就永远等不到 z_c0。
    let capturedCookie = '';
    while (!exited && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 1200));
      if (exited) break;
      try {
        const pageWs = await findZhihuPageTarget(cdpPort);
        if (!pageWs) continue;
        const r = await cdpCall(pageWs, 'Network.getAllCookies', {});
        const cookies = Array.isArray(r.cookies) ? r.cookies : [];
        const zhCookies = cookies.filter((c) => c && c.domain && c.domain.includes('zhihu.com') && c.name);
        const hasZc0 = zhCookies.some((c) => c.name === 'z_c0' && c.value);
        if (hasZc0) {
          // 稍微等 1.5s 让登录跳转完成以拿到最新的 _xsrf / d_c0
          await new Promise((r2) => setTimeout(r2, 1500));
          const ws2 = (await findZhihuPageTarget(cdpPort)) || pageWs;
          const r2 = await cdpCall(ws2, 'Network.getAllCookies', {}).catch(() => r);
          const list2 = (Array.isArray(r2.cookies) ? r2.cookies : zhCookies)
            .filter((c) => c && c.domain && c.domain.includes('zhihu.com') && c.name);
          const map = new Map();
          for (const c of list2) map.set(c.name, c.value);
          capturedCookie = Array.from(map.entries()).map(([k, v]) => `${k}=${v}`).join('; ');
          break;
        }
      } catch { /* ignore transient CDP error during navigation */ }
    }

    cleanup();

    if (!capturedCookie) {
      return sendError(res, 400, exited ? '登录窗口已关闭，未获取到知乎登录凭据（z_c0）' : '等待登录超时，请重试');
    }

    const cfg = await readConfig();
    cfg.zhihuCookie = capturedCookie;
    await writeConfig(cfg);
    sendJSON(res, 200, {
      ok: true,
      configured: true,
      cookieLength: capturedCookie.length,
      // 回传给前端回填输入框，否则用户再点「保存」会误报「请粘贴完整 Cookie」
      cookie: capturedCookie
    });
  } catch (e) {
    cleanup();
    sendError(res, 500, '自动获取知乎凭据失败：' + e.message);
  }
}

/* ------------------------------------------------------------------ */
/* 路由                                                                 */
/* ------------------------------------------------------------------ */

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname;
  const method = req.method || 'GET';

  // 本地开发：宽松 CORS，允许 file:// 或其它端口访问图床
  if (method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET,POST,DELETE,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type,X-File-Name'
    });
    return res.end();
  }

  try {
    if (pathname === '/api/health') {
      return sendJSON(res, 200, { ok: true, port: PORT, imageDir: IMAGE_DIR, draftDir: DRAFT_DIR, version: '1.3.2' });
    }
    if (pathname === '/api/public-ip' && method === 'GET') return await handlePublicIp(req, res);
    if (pathname === '/api/upload' && method === 'POST') return await handleUpload(req, res, url);
    if (pathname === '/api/draft' && method === 'GET') return await handleDraftGet(req, res);
    if (pathname === '/api/draft' && method === 'POST') return await handleDraftSave(req, res);
    if (pathname === '/api/images' && method === 'GET') return await handleListImages(req, res);
    if (pathname.startsWith('/api/images/') && method === 'DELETE') {
      return await handleDeleteImage(req, res, decodeURIComponent(pathname.slice('/api/images/'.length)));
    }
    if (pathname === '/api/wechat/status' && method === 'GET') return await handleWechatStatus(req, res);
    if (pathname === '/api/wechat/test' && method === 'GET') return await handleWechatTest(req, res);
    if (pathname === '/api/wechat/config' && method === 'POST') return await handleWechatConfig(req, res);
    if (pathname === '/api/wechat/upload' && method === 'POST') return await handleWechatUpload(req, res, url);
    if (pathname === '/api/zhihu/status' && method === 'GET') return await handleZhihuStatus(req, res);
    if (pathname === '/api/zhihu/config' && method === 'GET') return await handleZhihuGetConfig(req, res);
    if (pathname === '/api/zhihu/config' && method === 'POST') return await handleZhihuConfig(req, res);
    if (pathname === '/api/zhihu/login-browser' && method === 'POST') return await handleZhihuBrowserLogin(req, res);
    if (pathname === '/api/zhihu/upload' && method === 'POST') return await handleZhihuUpload(req, res, url);
    if (pathname === '/api/zhihu/validate-equation' && (method === 'GET' || method === 'POST')) {
      return await handleZhihuValidateEquation(req, res, url);
    }
    if (pathname === '/api/zhihu/draft' && method === 'POST') return await handleZhihuDraft(req, res);

    // 图床静态读取
    if (pathname.startsWith('/images/')) {
      const name = safeImageName(decodeURIComponent(pathname.slice('/images/'.length)));
      if (!name) return sendError(res, 400, '非法文件名');
      const abs = path.join(IMAGE_DIR, name);
      try {
        const st = await fsp.stat(abs);
        return streamFile(res, abs, st);
      } catch {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('404 图片不存在');
      }
    }

    return await serveStatic(req, res, pathname);
  } catch (err) {
    console.error('[error]', err);
    if (!res.headersSent) sendError(res, 500, err.message || '服务器内部错误');
    else res.end();
  }
});

/* ------------------------------------------------------------------ */
/* 启动                                                                 */
/* ------------------------------------------------------------------ */

const args = parseArgs(process.argv.slice(2));
const HOST = args.host || '127.0.0.1';
let PORT = args.port || Number(process.env.PORT) || 6688;

function lanAddresses() {
  const os = require('os');
  const out = [];
  const ifaces = os.networkInterfaces();
  Object.keys(ifaces).forEach((name) => {
    (ifaces[name] || []).forEach((item) => {
      if (item.family !== 'IPv4' || item.internal) return;
      if (item.address.startsWith('169.254.')) return; // 链路本地地址，无法用于访问
      out.push({ name, address: item.address });
    });
  });
  // 常见家用 / 办公网段排前面，虚拟网卡排后面
  const rank = (a) => (a.startsWith('192.168.') ? 0 : a.startsWith('10.') ? 1 : a.startsWith('172.') ? 2 : 3);
  out.sort((a, b) => rank(a.address) - rank(b.address));
  return out;
}

function start(port, retries = 10) {
  PORT = port;
  server.once('error', (err) => {
    if (err.code === 'EADDRINUSE' && retries > 0) {
      console.log(`端口 ${port} 被占用，尝试 ${port + 1} ...`);
      setTimeout(() => start(port + 1, retries - 1), 120);
    } else {
      console.error('启动失败：', err.message);
      process.exit(1);
    }
  });
  server.listen(port, HOST, () => {
    ensureDirs();
    const wildcard = HOST === '0.0.0.0' || HOST === '::';
    console.log('');
    console.log('  ┌───────────────────────────────────────────────┐');
    console.log('  │  微信公众号 & 知乎推文编辑器 已启动             │');
    console.log('  └───────────────────────────────────────────────┘');
    console.log(`  本机访问 : http://127.0.0.1:${port}/`);
    if (wildcard) {
      const lan = lanAddresses();
      if (lan.length) {
        console.log('  局域网访问（同一 WiFi 的手机 / 其它电脑）：');
        lan.forEach((item) => console.log(`            http://${item.address}:${port}/   [${item.name}]`));
      } else {
        console.log('  局域网访问 : 未检测到可用的局域网网卡');
      }
      console.log('  提示     : 已监听所有网卡，同网段设备均可访问，请勿在公共网络使用');
    } else if (HOST !== '127.0.0.1' && HOST !== 'localhost') {
      console.log(`  访问地址 : http://${HOST}:${port}/`);
    } else {
      console.log('  访问范围 : 仅本机（加 --host 0.0.0.0 可让手机等设备访问）');
    }
    console.log(`  监听地址 : ${HOST}:${port}`);
    console.log(`  图床目录 : ${IMAGE_DIR}`);
  console.log(`  草稿目录 : ${DRAFT_DIR}`);
    console.log('  停止服务 : Ctrl + C');
    console.log('');
    // 端口被占用时会顺延，浏览器必须打开「实际」端口，不能写死 6688
    if (args.open) openBrowser(`http://127.0.0.1:${port}/`);
  });
}

ensureDirs();

(async () => {
  // 双击启动时先看看默认端口上是不是已经有本工具在跑：
  // 是的话只打开浏览器，不再起第二个实例（否则会顺延端口，用户看到的却是旧的那个）
  if (args.open) {
    const running = await probeRunning(PORT);
    if (running) {
      const url = `http://127.0.0.1:${PORT}/`;
      console.log('');
      console.log('  编辑器已在运行，直接打开浏览器');
      console.log(`  地址     : ${url}`);
      console.log(`  运行目录 : ${running.imageDir || '未知'}`);
      console.log(`  版本     : ${running.version || '未知'}`);
      console.log('');
      openBrowser(url);
      return;
    }
  }
  start(PORT);
})();

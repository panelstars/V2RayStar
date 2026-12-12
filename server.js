#!/usr/bin/env node
/* ============================================================
   V2RayStar — پنل panelstars (اجرای رایگان روی هاگینگ‌فیس)
   VLESS over WebSocket + REST API پنل + ذخیره‌سازی پایدار
   بکاپ خودکار روی مخزن دیتاست هاگینگ‌فیس
   ============================================================ */
'use strict';

const http = require('http');
const net = require('net');
const dgram = require('dgram');
const dns = require('dns');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const { WebSocketServer } = require('ws');

/* ---------------- تنظیمات محیط ---------------- */
const PORT = parseInt(process.env.PORT || '7860', 10);
const DATA_DIR = process.env.DATA_DIR || pickDataDir();
const DATA_FILE = path.join(DATA_DIR, 'data.json');
const HF_TOKEN = process.env.HF_TOKEN || '';
const DATA_REPO = process.env.DATA_REPO || '';
const UUID_RE = /^\/(?:vless\/)?([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$/;
const GB = 1e9;

function pickDataDir() {
  // اگر هاگینگ‌فیس حافظه دائمی /data داده بود از همان استفاده کن
  try { fs.mkdirSync('/data', { recursive: true }); fs.accessSync('/data', fs.constants.W_OK); return '/data'; }
  catch (_) { return path.join(__dirname, 'data'); }
}

function defaultDomain() {
  if (process.env.PUBLIC_DOMAIN) return process.env.PUBLIC_DOMAIN;
  const author = (process.env.SPACE_AUTHOR_NAME || 'panelstars').toLowerCase();
  const repo = (process.env.SPACE_REPO_NAME || 'v2raystar').toLowerCase().replace(/_/g, '-');
  return `${author}-${repo}.hf.space`;
}
/* دامنه عمومی از خود درخواست — روی هر پلتفرمی (Render / HF / ...) درست کار می‌کند */
function reqHost(req) {
  const raw = (req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
  if (!raw) return defaultDomain();
  try { return new URL('http://' + raw).hostname || defaultDomain(); } catch (_) { return defaultDomain(); }
}

/* ---------------- ابزارها ---------------- */
const FA_DIGITS = '۰۱۲۳۴۵۶۷۸۹';
const faNum = (v) => String(v).replace(/\d/g, (d) => FA_DIGITS[+d]);
function fmtVolume(vGB) {
  if (vGB >= 1024) return `${faNum(Math.round((vGB / 1024) * 100) / 100)} ترابایت`;
  return `${faNum(vGB)} گیگ`;
}
const now = () => Date.now();
const newId = () => crypto.randomBytes(8).toString('hex');
const newUuid = () => crypto.randomUUID();

/* ---------------- مخزن داده ---------------- */
let data = null;
let dirty = false;
let saveTimer = null;

function defaults() {
  return {
    v: 1,
    createdAt: now(),
    settings: {
      panelName: 'panelstars',
      adminPassword: process.env.ADMIN_PASSWORD || 'panelstars2026',
      announce: 'خوش آمدید ✨ این پنل رایگان روی هاگینگ‌فیس اجرا می‌شود.'
    },
    servers: [
      {
        id: newId(), name: 'آمریکا', flag: '🇺🇸', addr: '', port: 443,
        sni: '', host: '', pathPrefix: '/vless', preferredIPs: [], enabled: true
      }
    ],
    users: [],
    resellers: []
  };
}

function markDirty() { dirty = true; if (!saveTimer) saveTimer = setTimeout(saveLocal, 2000); }

function saveLocal() {
  saveTimer = null;
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = DATA_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(data));
    fs.renameSync(tmp, DATA_FILE);
  } catch (e) { console.error('[store] save failed:', e.message); }
}

function loadLocal() {
  data = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
}

async function restoreFromHF() {
  if (!HF_TOKEN || !DATA_REPO) return false;
  const url = `https://huggingface.co/datasets/${DATA_REPO}/resolve/main/data.json`;
  const res = await fetch(url, { headers: { Authorization: `Bearer ${HF_TOKEN}` }, redirect: 'follow' });
  if (!res.ok) return false;
  const b64 = (await res.text()).trim();
  const json = Buffer.from(b64, 'base64').toString('utf8');
  data = JSON.parse(json);
  console.log('[store] restored backup from HF dataset');
  return true;
}

let backingUp = false;
async function backupToHF() {
  if (!dirty || !HF_TOKEN || !DATA_REPO || backingUp || !data) return;
  backingUp = true;
  try {
    const b64 = Buffer.from(JSON.stringify(data)).toString('base64');
    const res = await fetch(`https://huggingface.co/api/datasets/${DATA_REPO}/commit/main`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${HF_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ files: [{ path: 'data.json', content: b64 }], summary: 'auto backup' })
    });
    if (res.ok) { dirty = false; console.log('[store] backup committed to HF'); }
    else console.error('[store] backup failed:', res.status, (await res.text()).slice(0, 200));
  } catch (e) { console.error('[store] backup error:', e.message); }
  backingUp = false;
}

/* ---------------- آمار سیستم (رم / دیسک / CPU) ---------------- */
let lastCpu = null;
function cpuPercent() {
  try {
    const st = fs.readFileSync('/sys/fs/cgroup/cpu.stat', 'utf8');
    const usage = parseInt(st.match(/usage_usec (\d+)/)[1], 10);
    const t = now();
    if (lastCpu) {
      const dU = usage - lastCpu.usage, dT = t - lastCpu.t;
      lastCpu = { usage, t };
      if (dT > 0) return Math.min(100, Math.max(0, (dU / 1000 / dT) * 100));
      return 0;
    }
    lastCpu = { usage, t };
    return 0;
  } catch (_) {
    const l = os.loadavg()[0];
    return Math.min(100, (l / os.cpus().length) * 100);
  }
}
function ramStats() {
  try {
    const used = parseInt(fs.readFileSync('/sys/fs/cgroup/memory.current', 'utf8').trim(), 10);
    const maxRaw = fs.readFileSync('/sys/fs/cgroup/memory.max', 'utf8').trim();
    const total = maxRaw === 'max' ? os.totalmem() : parseInt(maxRaw, 10);
    return { usedBytes: used, totalBytes: total, pct: Math.round((used / total) * 1000) / 10 };
  } catch (_) {
    const total = os.totalmem(), used = total - os.freemem();
    return { usedBytes: used, totalBytes: total, pct: Math.round((used / total) * 1000) / 10 };
  }
}
function diskStats() {
  try {
    const s = fs.statfsSync(DATA_DIR);
    const total = s.blocks * s.bsize;
    const avail = s.bavail * s.bsize;
    const used = total - avail;
    return { usedBytes: used, totalBytes: total, pct: Math.round((used / total) * 1000) / 10 };
  } catch (_) { return { usedBytes: 0, totalBytes: 0, pct: 0 }; }
}

/* ---------------- نشست‌های پنل ---------------- */
const tokens = new Map(); // token -> {role, id, exp}
const loginFails = new Map(); // ip -> {count, ts}
function issueToken(role, id) {
  const t = crypto.randomBytes(24).toString('hex');
  tokens.set(t, { role, id, exp: now() + 12 * 3600e3 });
  return t;
}
function auth(req) {
  const h = req.headers.authorization || '';
  const t = h.startsWith('Bearer ') ? h.slice(7) : '';
  const s = tokens.get(t);
  if (!s || s.exp < now()) return null;
  return s;
}
setInterval(() => { const t = now(); for (const [k, v] of tokens) if (v.exp < t) tokens.delete(k); }, 600e3);

/* ---------------- کمکی‌های HTTP ---------------- */
function sendJSON(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}
function readBody(req, limit = 2e6) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
async function readJSON(req) {
  const buf = await readBody(req);
  if (!buf.length) return {};
  return JSON.parse(buf.toString('utf8'));
}

/* ---------------- منطق کاربران / سهمیه ---------------- */
function findUserByUuid(uuid) { return data.users.find((u) => u.uuid === uuid.toLowerCase()); }
function daysLeft(u) {
  if (!u.expireAt) return Infinity;
  return Math.max(0, Math.ceil((u.expireAt - now()) / 86400e3));
}
function overQuota(x) { return x.volumeGB > 0 && x.usedBytes >= x.volumeGB * GB; }
function resellerOf(u) { return u.owner ? data.resellers.find((r) => r.id === u.owner) || null : null; }

/* ردگیری مصرف زنده */
const liveConns = new Set();
setInterval(() => {
  for (const c of liveConns) {
    if (c.recv || c.sent) {
      c.user.usedBytes += c.recv + c.sent;
      const r = c.reseller;
      if (r) r.usedBytes += c.recv + c.sent;
      c.recv = 0; c.sent = 0;
      markDirty();
      if (overQuota(c.user)) { try { c.ws.close(1008, 'quota'); } catch (_) {} }
      else if (r && overQuota(r)) { try { c.ws.close(1008, 'quota'); } catch (_) {} }
    }
  }
}, 3000);

/* ---------------- مسیرهای API ---------------- */
async function handleAPI(req, res, pathname) {
  const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();

  /* ورود */
  if (req.method === 'POST' && pathname === '/api/login') {
    const f = loginFails.get(ip);
    if (f && f.count >= 10 && now() - f.ts < 60e3) return sendJSON(res, 429, { error: 'تلاش زیاد؛ یک دقیقه بعد تلاش کنید' });
    const body = await readJSON(req);
    const password = String(body.password || '');
    if (password && password === data.settings.adminPassword) {
      loginFails.delete(ip);
      return sendJSON(res, 200, { token: issueToken('admin', null), role: 'admin', panelName: data.settings.panelName });
    }
    const r = data.resellers.find((x) => x.password && x.password === password);
    if (r && r.enabled !== false) {
      loginFails.delete(ip);
      return sendJSON(res, 200, { token: issueToken('reseller', r.id), role: 'reseller', resellerId: r.id, resellerName: r.name, panelName: data.settings.panelName });
    }
    const nf = loginFails.get(ip) || { count: 0, ts: now() };
    nf.count++; nf.ts = now(); loginFails.set(ip, nf);
    return sendJSON(res, 401, { error: 'رمز اشتباه است' });
  }

  const s = auth(req);
  if (!s) return sendJSON(res, 401, { error: 'ابتدا وارد شوید' });
  const isAdmin = s.role === 'admin';
  const myReseller = isAdmin ? null : data.resellers.find((r) => r.id === s.id) || null;
  if (!isAdmin && !myReseller) return sendJSON(res, 401, { error: 'نشست نامعتبر' });

  /* اطلاعات من */
  if (req.method === 'GET' && pathname === '/api/me') {
    return sendJSON(res, 200, {
      panelName: data.settings.panelName, role: s.role,
      reseller: myReseller ? { id: myReseller.id, name: myReseller.name, volumeGB: myReseller.volumeGB, usedBytes: myReseller.usedBytes } : null,
      announce: data.settings.announce || ''
    });
  }

  /* آمار داشبورد */
  if (req.method === 'GET' && pathname === '/api/stats') {
    const users = isAdmin ? data.users : data.users.filter((u) => u.owner === s.id);
    const usedBytes = users.reduce((a, u) => a + (u.usedBytes || 0), 0);
    let online = 0;
    for (const c of liveConns) if (c.user && (isAdmin || c.user.owner === s.id)) online++;
    const out = {
      system: { ram: ramStats(), disk: diskStats(), cpuPct: Math.round(cpuPercent() * 10) / 10, uptime: Math.round(process.uptime()), node: process.version },
      counts: { users: users.length, active: users.filter((u) => u.enabled !== false && daysLeft(u) > 0 && !overQuota(u)).length, online, servers: data.servers.filter((x) => x.enabled).length, resellers: isAdmin ? data.resellers.length : undefined },
      traffic: { usedBytes, volumeGB: myReseller ? myReseller.volumeGB : undefined, quotaBytes: myReseller ? myReseller.volumeGB * GB : undefined }
    };
    return sendJSON(res, 200, out);
  }

  /* سرورها */
  if (pathname.startsWith('/api/servers')) {
    if (req.method === 'GET') {
      const list = data.servers.map((sv) => ({
        id: sv.id, name: sv.name, flag: sv.flag, addr: sv.addr, port: sv.port, sni: sv.sni, host: sv.host,
        pathPrefix: sv.pathPrefix, preferredIPs: sv.preferredIPs || [], enabled: sv.enabled !== false
      }));
      return sendJSON(res, 200, { servers: list, defaultDomain: reqHost(req) });
    }
    if (!isAdmin) return sendJSON(res, 403, { error: 'فقط مدیر' });
    if (req.method === 'POST') {
      const b = await readJSON(req);
      const sv = {
        id: newId(), name: String(b.name || 'سرور جدید').slice(0, 40), flag: String(b.flag || '🏳️').slice(0, 8),
        addr: String(b.addr || '').trim(), port: clampInt(b.port, 1, 65535, 443), sni: String(b.sni || '').trim(),
        host: String(b.host || '').trim(), pathPrefix: String(b.pathPrefix || '/vless').trim() || '/vless',
        preferredIPs: parseIPs(b.preferredIPs), enabled: b.enabled !== false
      };
      data.servers.push(sv); markDirty();
      return sendJSON(res, 200, { ok: true, id: sv.id });
    }
    const m = pathname.match(/^\/api\/servers\/([a-z0-9]+)$/i);
    if (req.method === 'PUT' && m) {
      const sv = data.servers.find((x) => x.id === m[1]);
      if (!sv) return sendJSON(res, 404, { error: 'سرور یافت نشد' });
      const b = await readJSON(req);
      if (b.name !== undefined) sv.name = String(b.name).slice(0, 40);
      if (b.flag !== undefined) sv.flag = String(b.flag).slice(0, 8);
      if (b.addr !== undefined) sv.addr = String(b.addr).trim();
      if (b.port !== undefined) sv.port = clampInt(b.port, 1, 65535, 443);
      if (b.sni !== undefined) sv.sni = String(b.sni).trim();
      if (b.host !== undefined) sv.host = String(b.host).trim();
      if (b.pathPrefix !== undefined) sv.pathPrefix = String(b.pathPrefix).trim() || '/vless';
      if (b.preferredIPs !== undefined) sv.preferredIPs = parseIPs(b.preferredIPs);
      if (b.enabled !== undefined) sv.enabled = !!b.enabled;
      markDirty();
      return sendJSON(res, 200, { ok: true });
    }
    if (req.method === 'DELETE' && m) {
      const i = data.servers.findIndex((x) => x.id === m[1]);
      if (i < 0) return sendJSON(res, 404, { error: 'سرور یافت نشد' });
      data.servers.splice(i, 1); markDirty();
      return sendJSON(res, 200, { ok: true });
    }
  }

  /* کاربران */
  if (pathname.startsWith('/api/users')) {
    if (req.method === 'GET') {
      const list = data.users
        .filter((u) => isAdmin || u.owner === s.id)
        .map((u) => ({
          id: u.id, uuid: u.uuid, name: u.name, volumeGB: u.volumeGB, usedGB: Math.round((u.usedBytes / GB) * 100) / 100,
          usedBytes: u.usedBytes, days: daysLeft(u), enabled: u.enabled !== false, owner: u.owner || null,
          status: u.enabled === false ? 'disabled' : daysLeft(u) <= 0 ? 'expired' : overQuota(u) ? 'quota' : 'active',
          createdAt: u.createdAt
        }));
      return sendJSON(res, 200, { users: list });
    }
    if (req.method === 'POST') {
      const b = await readJSON(req);
      const volumeGB = clampNum(b.volumeGB, 0.001, 1024, 100);
      const days = clampInt(b.days, 1, 3650, 30);
      const u = {
        id: newId(), uuid: newUuid(), name: String(b.name || 'کاربر').slice(0, 60),
        volumeGB, days, createdAt: now(), expireAt: now() + days * 86400e3,
        usedBytes: 0, enabled: true, owner: isAdmin ? (b.owner || null) : s.id
      };
      data.users.push(u); markDirty();
      return sendJSON(res, 200, { ok: true, id: u.id, uuid: u.uuid });
    }
    const m = pathname.match(/^\/api\/users\/([a-z0-9]+)(\/reset)?$/i);
    if (!m) return sendJSON(res, 404, { error: 'یافت نشد' });
    const u = data.users.find((x) => x.id === m[1]);
    if (!u || (!isAdmin && u.owner !== s.id)) return sendJSON(res, 404, { error: 'یافت نشد' });
    if (m[2] === '/reset') {
      u.usedBytes = 0;
      const r = resellerOf(u);
      if (r) { r.usedBytes = Math.max(0, r.usedBytes - 0); } // مصرف نماینده با کاربران بازمحاسبه نمی‌شود
      markDirty();
      return sendJSON(res, 200, { ok: true });
    }
    if (req.method === 'PUT') {
      const b = await readJSON(req);
      if (b.name !== undefined) u.name = String(b.name).slice(0, 60);
      if (b.volumeGB !== undefined) u.volumeGB = clampNum(b.volumeGB, 0.001, 1024, u.volumeGB);
      if (b.days !== undefined) { u.days = clampInt(b.days, 1, 3650, u.days); u.expireAt = now() + u.days * 86400e3; }
      if (b.enabled !== undefined) u.enabled = !!b.enabled;
      markDirty();
      return sendJSON(res, 200, { ok: true });
    }
    if (req.method === 'DELETE') {
      const i = data.users.indexOf(u);
      data.users.splice(i, 1); markDirty();
      return sendJSON(res, 200, { ok: true });
    }
  }

  /* نمایندگی‌ها */
  if (pathname.startsWith('/api/resellers')) {
    if (!isAdmin) return sendJSON(res, 403, { error: 'فقط مدیر' });
    if (req.method === 'GET') {
      const list = data.resellers.map((r) => ({
        id: r.id, name: r.name, volumeGB: r.volumeGB, usedGB: Math.round((r.usedBytes / GB) * 100) / 100,
        users: data.users.filter((u) => u.owner === r.id).length, enabled: r.enabled !== false, createdAt: r.createdAt
      }));
      return sendJSON(res, 200, { resellers: list });
    }
    if (req.method === 'POST') {
      const b = await readJSON(req);
      const vol = parseFloat(b.volumeGB);
      if (!Number.isFinite(vol) || vol < 100 || vol > 1024) return sendJSON(res, 400, { error: 'حجم پنل نمایندگی باید بین ۱۰۰ گیگ تا ۱ ترابایت باشد' });
      const r = {
        id: newId(), name: String(b.name || 'نماینده').slice(0, 40),
        password: String(b.password || '').slice(0, 64), volumeGB: vol,
        usedBytes: 0, enabled: true, createdAt: now()
      };
      if (!r.password) return sendJSON(res, 400, { error: 'رمز لازم است' });
      if (data.resellers.some((x) => x.password === r.password)) return sendJSON(res, 400, { error: 'این رمز تکراری است' });
      if (r.password === data.settings.adminPassword) return sendJSON(res, 400, { error: 'رمز نباید با رمز مدیر یکی باشد' });
      data.resellers.push(r); markDirty();
      return sendJSON(res, 200, { ok: true, id: r.id });
    }
    const m = pathname.match(/^\/api\/resellers\/([a-z0-9]+)$/i);
    if (req.method === 'PUT' && m) {
      const r = data.resellers.find((x) => x.id === m[1]);
      if (!r) return sendJSON(res, 404, { error: 'یافت نشد' });
      const b = await readJSON(req);
      if (b.name !== undefined) r.name = String(b.name).slice(0, 40);
      if (b.password !== undefined) {
        const p = String(b.password).slice(0, 64);
        if (!p) return sendJSON(res, 400, { error: 'رمز لازم است' });
        if (data.resellers.some((x) => x !== r && x.password === p) || p === data.settings.adminPassword) return sendJSON(res, 400, { error: 'این رمز تکراری است' });
        r.password = p;
      }
      if (b.volumeGB !== undefined) r.volumeGB = clampNum(b.volumeGB, 100, 1024, r.volumeGB);
      if (b.enabled !== undefined) r.enabled = !!b.enabled;
      markDirty();
      return sendJSON(res, 200, { ok: true });
    }
    if (req.method === 'DELETE' && m) {
      const i = data.resellers.findIndex((x) => x.id === m[1]);
      if (i < 0) return sendJSON(res, 404, { error: 'یافت نشد' });
      const rid = data.resellers[i].id;
      data.resellers.splice(i, 1);
      data.users = data.users.filter((u) => u.owner !== rid);
      markDirty();
      return sendJSON(res, 200, { ok: true });
    }
  }

  /* تنظیمات */
  if (req.method === 'PUT' && pathname === '/api/settings') {
    if (!isAdmin) return sendJSON(res, 403, { error: 'فقط مدیر' });
    const b = await readJSON(req);
    if (b.panelName !== undefined) data.settings.panelName = String(b.panelName).slice(0, 40) || 'panelstars';
    if (b.announce !== undefined) data.settings.announce = String(b.announce).slice(0, 300);
    if (b.adminPassword !== undefined) {
      const p = String(b.adminPassword);
      if (p.length < 4) return sendJSON(res, 400, { error: 'رمز حداقل ۴ کاراکتر' });
      if (data.resellers.some((r) => r.password === p)) return sendJSON(res, 400, { error: 'این رمز برای یک نماینده استفاده شده' });
      data.settings.adminPassword = p;
    }
    markDirty();
    return sendJSON(res, 200, { ok: true });
  }

  /* حل DNS سمت سرور — برای گرفتن IPهای دامنه (IP ترجیحی) */
  if (req.method === 'GET' && pathname === '/api/ipresolve') {
    const name = String(new URL(req.url, 'http://x').searchParams.get('name') || '').trim();
    if (!name) return sendJSON(res, 400, { error: 'دامنه لازم است' });
    const safe = name.replace(/[^a-zA-Z0-9.\-]/g, '');
    const out = { domain: safe, ips: [] };
    try { out.ips = await new Promise((ok, err) => dns.resolve4(safe, (e, a) => e ? err(e) : ok(a))); }
    catch (e) { return sendJSON(res, 200, { ...out, error: 'حل نشد: ' + e.code }); }
    return sendJSON(res, 200, out);
  }

  return sendJSON(res, 404, { error: 'route not found' });
}
function clampInt(v, min, max, def) { const n = parseInt(v, 10); return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def; }
function clampNum(v, min, max, def) { const n = parseFloat(v); return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def; }
function parseIPs(v) {
  const arr = Array.isArray(v) ? v : String(v || '').split(/[\n,]+/);
  return [...new Set(arr.map((x) => String(x).trim()).filter((x) => /^[0-9a-zA-Z.:_\-\[\]]+$/.test(x)))].slice(0, 16);
}

/* ---------------- ساخت کانفیگ‌ها (ساب) ---------------- */
function buildConfigs(user, baseUrl) {
  const out = [];
  const total = fmtVolume(user.volumeGB);
  const usedGB = Math.round((user.usedBytes / GB) * 10) / 10;
  const dl = daysLeft(user);
  const days = dl === Infinity ? '∞' : faNum(dl);
  const servers = data.servers.filter((sv) => sv.enabled !== false);
  for (const sv of servers) {
    const domain = (sv.addr || baseUrl).trim();
    const sni = (sv.sni || domain).trim();
    const wsHost = (sv.host || sni).trim();
    const prefix = sv.pathPrefix || '/vless';
    const endpoints = [domain, ...((sv.preferredIPs || []).slice(0, 8))];
    endpoints.forEach((ep, i) => {
      const suffix = i === 0 ? '' : ' ' + faNum(i + 1);
      const remark = `${sv.flag} ${sv.name}${suffix} | حجم: ${faNum(usedGB)} از ${total} | ${days} روز`;
      const q = new URLSearchParams({
        encryption: 'none', security: 'tls', sni, fp: 'chrome', type: 'ws',
        host: wsHost, path: `${prefix}/${user.uuid}?ed=2048`
      });
      out.push(`vless://${user.uuid}@${ep}:${sv.port || 443}?${q.toString()}#${encodeURIComponent(remark)}`);
    });
  }
  return out;
}

/* ---------------- هندلر VLESS over WebSocket ---------------- */
function parseVlessHeader(buf) {
  if (buf.length < 24) return { need: true };
  const cmd = buf[17];
  const port = buf.readUInt16BE(18);
  const t = buf[20];
  let host, offset;
  if (t === 1) { host = `${buf[21]}.${buf[22]}.${buf[23]}.${buf[24]}`; offset = 25; }
  else if (t === 2) { const l = buf[21]; if (buf.length < 22 + l) return { need: true }; host = buf.slice(22, 22 + l).toString('latin1'); offset = 22 + l; }
  else if (t === 3) { const g = []; for (let i = 0; i < 8; i++) g.push(buf.slice(21 + i * 2, 23 + i * 2).toString('hex')); host = g.join(':'); offset = 37; }
  else return { error: 'bad addr' };
  return { cmd, port, host, rest: buf.slice(offset) };
}

function handleVless(ws, req) {
  const u = new URL(req.url, 'http://x');
  const m = u.pathname.match(UUID_RE);
  if (!m) { try { ws.close(1008, 'bad path'); } catch (_) {} return; }
  const user = findUserByUuid(m[1]);
  if (!user || user.enabled === false) { try { ws.close(1008, 'not found'); } catch (_) {} return; }
  const reseller = resellerOf(user);
  if (reseller && reseller.enabled === false) { try { ws.close(1008, 'blocked'); } catch (_) {} return; }
  if (user.expireAt && now() > user.expireAt) { try { ws.close(1008, 'expired'); } catch (_) {} return; }
  if (overQuota(user) || (reseller && overQuota(reseller))) { try { ws.close(1008, 'quota'); } catch (_) {} return; }

  /* داده اولیه (early data) از هدر پروتکل */
  let early = null;
  const proto = req.headers['sec-websocket-protocol'];
  if (proto) {
    try { early = Buffer.from(proto.split(',')[0].trim(), 'base64url'); if (!early.length) early = null; } catch (_) { early = null; }
  }

  const conn = { ws, user, reseller, recv: 0, sent: 0 };
  liveConns.add(conn);

  let gotHeader = false;
  let bufs = early ? [early] : [];
  let blen = early ? early.length : 0;
  let upstream = null;
  let udpSock = null;

  const cleanup = () => { liveConns.delete(conn); if (upstream) { upstream.destroy(); upstream = null; } if (udpSock) { try { udpSock.close(); } catch (_) {} udpSock = null; } };
  ws.on('close', cleanup);
  ws.on('error', cleanup);

  const sendRaw = (buf) => { if (ws.readyState === 1) { ws.send(buf); conn.sent += buf.length; } };

  const pump = () => {
    if (gotHeader) {
      if (bufs && bufs.length) {
        const b = bufs.length === 1 ? bufs[0] : Buffer.concat(bufs);
        if (upstream) upstream.write(b);
        else if (udpSock) udpIn(b);
      }
      if (bufs) bufs = [];
      return;
    }
    if (!bufs || blen < 24) return;
    const buf = Buffer.concat(bufs);
    const h = parseVlessHeader(buf);
    if (h.need) return;
    gotHeader = true; bufs = null;
    if (h.error) { try { ws.close(1008, h.error); } catch (_) {} return; }
    sendRaw(Buffer.from([0, 0])); // پاسخ VLESS: نسخه ۰، بدون addon

    if (h.cmd === 1) {
      upstream = net.connect({ host: h.host, port: h.port }, () => {
        if (h.rest.length) upstream.write(h.rest);
      });
      upstream.setNoDelay(true);
      upstream.setTimeout(120e3, () => { try { ws.close(); } catch (_) {} upstream.destroy(); });
      upstream.on('data', (d) => sendRaw(d));
      upstream.on('error', () => { try { ws.close(); } catch (_) {} });
      upstream.on('close', () => { try { ws.close(); } catch (_) {} });
    } else if (h.cmd === 2) {
      if (h.port !== 53) { try { ws.close(1008, 'udp only dns'); } catch (_) {} return; }
      udpSetup(h.host, h.port);
      if (h.rest && h.rest.length) udpIn(Buffer.from(h.rest));
    } else {
      try { ws.close(1008, 'cmd unsupported'); } catch (_) {}
    }
  };

  ws.on('message', (chunk) => {
    conn.recv += chunk.length;
    if (gotHeader) { if (upstream) upstream.write(chunk); else if (udpSock) udpIn(chunk); return; }
    bufs.push(chunk); blen += chunk.length;
    pump();
  });
  pump(); // پردازش فوری داده اولیه (ed=2048)

  function udpSetup(host, port) {
    udpSock = dgram.createSocket('udp4');
    udpSock.on('message', (msg) => {
      const len = Buffer.alloc(2); len.writeUInt16BE(msg.length, 0);
      sendRaw(Buffer.concat([len, msg]));
    });
    udpSock.on('error', () => { try { ws.close(); } catch (_) {} });
    udpSock.unref();
    udpSock._host = host; udpSock._port = port;
  }
  function udpIn(chunk) {
    if (!udpSock) return;
    /* فرمت UDP over TCP: [طول ۲ بایتی][پاکت] تکرارشونده */
    let i = 0;
    while (i + 2 <= chunk.length) {
      const len = chunk.readUInt16BE(i);
      if (len < 1 || i + 2 + len > chunk.length) {
        /* بدون فرمِ طول — پاکت خام (سازگاری با برخی کلاینت‌ها) */
        const rest = chunk.slice(i);
        udpSock.send(rest, udpSock._port, udpSock._host);
        return;
      }
      udpSock.send(chunk.slice(i + 2, i + 2 + len), udpSock._port, udpSock._host);
      i += 2 + len;
      if (len === 0) return;
    }
  }
}

/* ---------------- سرور HTTP ---------------- */
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const p = u.pathname;
  try {
    if (p === '/' || p === '/panel' || p === '/panel.html') {
      const html = fs.readFileSync(path.join(__dirname, 'panel.html'));
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(html);
    }
    if (p.startsWith('/api/')) return await handleAPI(req, res, p);
    if (p.startsWith('/sub/')) {
      const uuid = p.slice(5).toLowerCase();
      const user = findUserByUuid(uuid);
      if (!user) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('not found'); }
      const cfgs = buildConfigs(user, reqHost(req));
      const body = Buffer.from(cfgs.join('\n'), 'utf8').toString('base64');
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(body);
    }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('404');
  } catch (e) {
    console.error('[http]', e.message);
    try { sendJSON(res, 500, { error: 'خطای داخلی' }); } catch (_) {}
  }
});

/* فقط مسیرهای کانفیگ به WebSocket می‌روند */
const wss = new WebSocketServer({ noServer: true, maxPayload: 0, perMessageDeflate: false });
server.on('upgrade', (req, socket, head) => {
  const p = new URL(req.url, 'http://x').pathname;
  if (p === '/' || p.startsWith('/api') || p.startsWith('/sub') || p === '/panel.html') { socket.destroy(); return; }
  wss.handleUpgrade(req, socket, head, (ws) => handleVless(ws, req));
});

/* ---------------- بوت ---------------- */
(async () => {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  let loaded = false;
  if (fs.existsSync(DATA_FILE)) { try { loadLocal(); loaded = true; console.log('[store] loaded local data'); } catch (e) { console.error('[store] local load failed:', e.message); } }
  if (!loaded) { try { loaded = await restoreFromHF(); } catch (e) { console.error('[store] HF restore failed:', e.message); } }
  if (!loaded) { data = defaults(); console.log('[store] fresh defaults'); }
  /* سازگاری داده‌های قدیمی */
  if (!data.settings) data.settings = defaults().settings;
  if (!Array.isArray(data.servers)) data.servers = [];
  if (!Array.isArray(data.users)) data.users = [];
  if (!Array.isArray(data.resellers)) data.resellers = [];
  saveLocal();

  server.listen(PORT, '0.0.0.0', () => console.log(`V2RayStar panel on :${PORT}  domain=${defaultDomain()}`));
  setInterval(() => { if (dirty) saveLocal(); }, 30e3);
  setInterval(() => { if (dirty) backupToHF(); }, 60e3);
})().catch((e) => { console.error('boot failed', e); process.exit(1); });

process.on('SIGTERM', () => { try { saveLocal(); backupToHF(); } catch (_) {} setTimeout(() => process.exit(0), 1500); });
process.on('uncaughtException', (e) => console.error('[uncaught]', e.message));
process.on('unhandledRejection', (e) => console.error('[unhandled]', e && e.message));

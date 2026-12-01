// Мессенджер в стиле Telegram + Discord. Без внешних зависимостей, Node 18+.
// Запуск: node server.js  (порт: PORT, по умолчанию 3000)
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const DB_FILE = process.env.DB_FILE || path.join(__dirname, 'data.json');
const PUBLIC = path.join(__dirname, 'public');

// ---------- хранилище (JSON-файл, сохраняется с задержкой) ----------
let db = { users: {}, sessions: {}, guilds: {}, messages: [] };
try { db = Object.assign(db, JSON.parse(fs.readFileSync(DB_FILE, 'utf8'))); } catch (e) { /* первый запуск */ }
let saveTimer = null;
function save() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    fs.writeFile(DB_FILE + '.tmp', JSON.stringify(db), err => {
      if (!err) fs.rename(DB_FILE + '.tmp', DB_FILE, () => {});
    });
  }, 300);
}
process.on('SIGINT', () => { try { fs.writeFileSync(DB_FILE, JSON.stringify(db)); } catch (e) {} process.exit(0); });
process.on('SIGTERM', () => { try { fs.writeFileSync(DB_FILE, JSON.stringify(db)); } catch (e) {} process.exit(0); });

const uid = () => crypto.randomBytes(8).toString('hex');
const COLORS = ['#5865f2', '#eb459e', '#3ba55d', '#faa61a', '#ed4245', '#00b0f4', '#9b59b6', '#e67e22'];

// ---------- утилиты ----------
function hashPw(pw, salt) { return crypto.scryptSync(pw, salt, 32).toString('hex'); }
const pubUser = u => ({ id: u.id, name: u.name, color: u.color, online: online.has(u.id) });
const online = new Map(); // userId -> Set(res)
const rate = new Map();   // ip|key -> [timestamps]

function limited(key, max, windowMs) {
  const now = Date.now();
  const arr = (rate.get(key) || []).filter(t => now - t < windowMs);
  arr.push(now); rate.set(key, arr);
  return arr.length > max;
}
setInterval(() => { const now = Date.now(); for (const [k, v] of rate) if (!v.some(t => now - t < 60000)) rate.delete(k); }, 60000).unref();

function dmId(a, b) { return 'dm:' + [a, b].sort().join(':'); }
function findChannel(chatId) {
  for (const g of Object.values(db.guilds)) {
    const c = g.channels.find(c => c.id === chatId);
    if (c) return { guild: g, channel: c };
  }
  return null;
}
function canAccess(userId, chatId) {
  if (chatId.startsWith('dm:')) {
    const p = chatId.split(':');
    return p.length === 3 && (p[1] === userId || p[2] === userId) && db.users[p[1]] && db.users[p[2]];
  }
  const f = findChannel(chatId);
  return !!(f && f.guild.members.includes(userId));
}
function chatAudience(chatId) {
  if (chatId.startsWith('dm:')) return chatId.split(':').slice(1);
  const f = findChannel(chatId);
  return f ? f.guild.members : [];
}
function guildView(g) {
  return { id: g.id, name: g.name, ownerId: g.ownerId, invite: g.invite, channels: g.channels,
    members: g.members.map(id => db.users[id]).filter(Boolean).map(pubUser) };
}
function userGuilds(userId) { return Object.values(db.guilds).filter(g => g.members.includes(userId)); }
function dmPartners(userId) {
  const seen = new Map();
  for (let i = db.messages.length - 1; i >= 0; i--) {
    const m = db.messages[i];
    if (!m.chat.startsWith('dm:')) continue;
    const p = m.chat.split(':');
    if (p[1] !== userId && p[2] !== userId) continue;
    const other = p[1] === userId ? p[2] : p[1];
    if (!seen.has(other)) seen.set(other, m);
  }
  return [...seen].map(([id, m]) => ({ user: db.users[id] && pubUser(db.users[id]), last: m })).filter(x => x.user);
}

// ---------- SSE ----------
function emit(userIds, event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const id of new Set(userIds)) for (const res of online.get(id) || []) res.write(payload);
}
function broadcastPresence(userId) {
  const u = db.users[userId]; if (!u) return;
  const audience = new Set([userId]);
  userGuilds(userId).forEach(g => g.members.forEach(m => audience.add(m)));
  dmPartners(userId).forEach(p => audience.add(p.user.id));
  emit(audience, 'presence', { id: userId, online: online.has(userId) });
}

// ---------- HTTP ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };
function send(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > 64 * 1024) { reject(new Error('too big')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {}); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}
function authUser(req, url) {
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : url.searchParams.get('token');
  const s = token && db.sessions[token];
  return s ? db.users[s] : null;
}
const clean = (s, max) => String(s == null ? '' : s).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').trim().slice(0, max);

async function api(req, res, url) {
  const route = req.method + ' ' + url.pathname;
  const ip = req.socket.remoteAddress;

  if (route === 'POST /api/register' || route === 'POST /api/login') {
    if (limited('auth:' + ip, 20, 60000)) return send(res, 429, { error: 'Слишком много попыток, подождите минуту' });
    const b = await readBody(req);
    const name = clean(b.name, 24), pw = String(b.password || '');
    if (route.endsWith('register')) {
      if (!/^[\p{L}\p{N}_.-]{3,24}$/u.test(name)) return send(res, 400, { error: 'Имя: 3–24 символа, буквы, цифры, _ . -' });
      if (pw.length < 6) return send(res, 400, { error: 'Пароль минимум 6 символов' });
      if (Object.values(db.users).some(u => u.name.toLowerCase() === name.toLowerCase())) return send(res, 409, { error: 'Имя уже занято' });
      const salt = crypto.randomBytes(16).toString('hex');
      const u = { id: uid(), name, salt, hash: hashPw(pw, salt), color: COLORS[Math.floor(Math.random() * COLORS.length)], created: Date.now() };
      db.users[u.id] = u;
      const token = crypto.randomBytes(24).toString('hex'); db.sessions[token] = u.id; save();
      return send(res, 200, { token, user: pubUser(u) });
    }
    const u = Object.values(db.users).find(u => u.name.toLowerCase() === name.toLowerCase());
    if (!u || !crypto.timingSafeEqual(Buffer.from(hashPw(pw, u.salt)), Buffer.from(u.hash))) return send(res, 401, { error: 'Неверное имя или пароль' });
    const token = crypto.randomBytes(24).toString('hex'); db.sessions[token] = u.id; save();
    return send(res, 200, { token, user: pubUser(u) });
  }

  const me = authUser(req, url);
  if (!me) return send(res, 401, { error: 'Нужен вход' });

  if (route === 'POST /api/logout') {
    const t = (req.headers.authorization || '').slice(7); delete db.sessions[t]; save(); return send(res, 200, {});
  }

  if (route === 'GET /api/me') {
    return send(res, 200, { user: pubUser(me), guilds: userGuilds(me.id).map(guildView), dms: dmPartners(me.id) });
  }

  if (route === 'GET /api/users') {
    const q = clean(url.searchParams.get('q'), 24).toLowerCase();
    if (!q) return send(res, 200, []);
    return send(res, 200, Object.values(db.users).filter(u => u.id !== me.id && u.name.toLowerCase().includes(q)).slice(0, 10).map(pubUser));
  }

  if (route === 'POST /api/guilds') {
    if (limited('g:' + me.id, 10, 3600000)) return send(res, 429, { error: 'Слишком много серверов' });
    const b = await readBody(req); const name = clean(b.name, 32);
    if (!name) return send(res, 400, { error: 'Введите название' });
    const g = { id: uid(), name, ownerId: me.id, invite: crypto.randomBytes(4).toString('hex'), members: [me.id],
      channels: [{ id: uid(), name: 'общий' }, { id: uid(), name: 'флуд' }] };
    db.guilds[g.id] = g; save();
    return send(res, 200, guildView(g));
  }

  if (route === 'POST /api/guilds/join') {
    const b = await readBody(req); const code = clean(b.code, 32).toLowerCase();
    const g = Object.values(db.guilds).find(g => g.invite === code);
    if (!g) return send(res, 404, { error: 'Приглашение не найдено' });
    if (!g.members.includes(me.id)) {
      g.members.push(me.id); save();
      emit(g.members, 'guild', guildView(g));
    }
    return send(res, 200, guildView(g));
  }

  let m;
  if ((m = url.pathname.match(/^\/api\/guilds\/(\w+)\/(channels|leave)$/)) && req.method === 'POST') {
    const g = db.guilds[m[1]];
    if (!g || !g.members.includes(me.id)) return send(res, 404, { error: 'Сервер не найден' });
    if (m[2] === 'channels') {
      if (g.ownerId !== me.id) return send(res, 403, { error: 'Только владелец может создавать каналы' });
      const b = await readBody(req);
      const name = clean(b.name, 24).toLowerCase().replace(/\s+/g, '-');
      if (!name) return send(res, 400, { error: 'Введите название' });
      if (g.channels.length >= 30) return send(res, 400, { error: 'Максимум 30 каналов' });
      g.channels.push({ id: uid(), name }); save();
      emit(g.members, 'guild', guildView(g));
      return send(res, 200, guildView(g));
    }
    // leave
    const was = g.members.slice();
    g.members = g.members.filter(id => id !== me.id);
    if (!g.members.length) {
      const chIds = new Set(g.channels.map(c => c.id));
      db.messages = db.messages.filter(x => !chIds.has(x.chat));
      delete db.guilds[g.id];
    } else if (g.ownerId === me.id) g.ownerId = g.members[0];
    save();
    emit(was, db.guilds[g.id] ? 'guild' : 'guild_gone', db.guilds[g.id] ? guildView(g) : { id: g.id });
    emit([me.id], 'guild_gone', { id: g.id });
    return send(res, 200, {});
  }

  if (route === 'GET /api/messages') {
    const chat = url.searchParams.get('chat') || '';
    if (!canAccess(me.id, chat)) return send(res, 403, { error: 'Нет доступа' });
    const before = Number(url.searchParams.get('before')) || Infinity;
    const list = [];
    for (let i = db.messages.length - 1; i >= 0 && list.length < 50; i--) {
      const x = db.messages[i]; if (x.chat === chat && x.ts < before) list.push(x);
    }
    return send(res, 200, list.reverse());
  }

  if (route === 'POST /api/messages') {
    if (limited('m:' + me.id, 30, 10000)) return send(res, 429, { error: 'Слишком быстро' });
    const b = await readBody(req);
    const chat = String(b.chat || ''), text = clean(b.text, 4000);
    if (!text) return send(res, 400, { error: 'Пустое сообщение' });
    if (!canAccess(me.id, chat)) return send(res, 403, { error: 'Нет доступа' });
    const msg = { id: uid(), chat, authorId: me.id, text, ts: Date.now(), edited: false };
    if (b.replyTo) {
      const r = db.messages.find(x => x.id === b.replyTo && x.chat === chat);
      if (r) msg.reply = { id: r.id, authorId: r.authorId, text: r.text.slice(0, 120) };
    }
    db.messages.push(msg); save();
    emit(chatAudience(chat), 'message', msg);
    return send(res, 200, msg);
  }

  if ((m = url.pathname.match(/^\/api\/messages\/(\w+)$/)) && (req.method === 'PATCH' || req.method === 'DELETE')) {
    const msg = db.messages.find(x => x.id === m[1]);
    if (!msg || !canAccess(me.id, msg.chat)) return send(res, 404, { error: 'Не найдено' });
    if (msg.authorId !== me.id) return send(res, 403, { error: 'Можно менять только свои сообщения' });
    if (req.method === 'PATCH') {
      const b = await readBody(req); const text = clean(b.text, 4000);
      if (!text) return send(res, 400, { error: 'Пустое сообщение' });
      msg.text = text; msg.edited = true; save();
      emit(chatAudience(msg.chat), 'message_edit', msg);
    } else {
      db.messages = db.messages.filter(x => x !== msg); save();
      emit(chatAudience(msg.chat), 'message_delete', { id: msg.id, chat: msg.chat });
    }
    return send(res, 200, {});
  }

  if (route === 'POST /api/typing') {
    const b = await readBody(req); const chat = String(b.chat || '');
    if (canAccess(me.id, chat)) emit(chatAudience(chat).filter(id => id !== me.id), 'typing', { chat, userId: me.id, name: me.name });
    return send(res, 200, {});
  }

  if (route === 'GET /api/events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.write('retry: 2000\n\n');
    const wasOnline = online.has(me.id);
    if (!wasOnline) online.set(me.id, new Set());
    online.get(me.id).add(res);
    if (!wasOnline) broadcastPresence(me.id);
    const ping = setInterval(() => res.write(': ping\n\n'), 25000);
    req.on('close', () => {
      clearInterval(ping);
      const s = online.get(me.id);
      if (s) { s.delete(res); if (!s.size) { online.delete(me.id); broadcastPresence(me.id); } }
    });
    return;
  }

  send(res, 404, { error: 'Не найдено' });
}

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  try {
    if (url.pathname.startsWith('/api/')) return await api(req, res, url);
    let file = url.pathname === '/' ? '/index.html' : url.pathname;
    const full = path.normalize(path.join(PUBLIC, file));
    if (!full.startsWith(PUBLIC + path.sep)) { res.writeHead(403); return res.end(); }
    fs.readFile(full, (err, data) => {
      if (err) { res.writeHead(404); return res.end('Not found'); }
      res.writeHead(200, { 'Content-Type': MIME[path.extname(full)] || 'application/octet-stream' });
      res.end(data);
    });
  } catch (e) {
    if (!res.headersSent) send(res, 400, { error: 'Некорректный запрос' });
  }
}).listen(PORT, () => console.log('Мессенджер запущен: http://localhost:' + PORT));

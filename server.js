'use strict';
const express = require('express');
const crypto = require('crypto');
const path = require('path');
const { Pool } = require('pg');

const PORT = process.env.PORT || 3000;
const SECRET = process.env.SECRET || crypto.randomBytes(32).toString('hex');
const DB_URL = process.env.DATABASE_URL;
const BOT = String(process.env.BOT_TOKEN || '').trim().replace(/^["']|["']$/g, '');
// WEBAPP_URL: bo'sh joy, qo'shtirnoq, oxiridagi / olib tashlanadi; https:// bo'lmasa qo'shiladi
let WEBAPP = String(process.env.WEBAPP_URL || '').trim().replace(/^["']|["']$/g, '').replace(/\/+$/, '');
if (WEBAPP && !/^https?:\/\//i.test(WEBAPP)) WEBAPP = 'https://' + WEBAPP;
if (/^http:\/\//i.test(WEBAPP)) WEBAPP = 'https://' + WEBAPP.slice(7);
const ADMIN_CODE = String(process.env.ADMIN_CODE || '');
const TG_API = process.env.TG_API || 'https://api.telegram.org';
if (!process.env.SECRET) console.warn("DIQQAT: SECRET o'zgaruvchisi yo'q. Har qayta ishga tushganda hamma qaytadan kirishi kerak bo'ladi.");

const pool = new Pool({
  connectionString: DB_URL,
  ssl: DB_URL && !DB_URL.includes('railway.internal') && !DB_URL.includes('localhost') ? { rejectUnauthorized: false } : false
});

/* ---------- Vaqt (O'zbekiston, UTC+5, yozgi vaqt yo'q) ---------- */
const TZ_MIN = 300;
const nowMin = () => { const d = new Date(Date.now() + TZ_MIN * 60000); return d.getUTCHours() * 60 + d.getUTCMinutes(); };
const dayStart = () => new Date(Math.floor((Date.now() + TZ_MIN * 60000) / 86400000) * 86400000 - TZ_MIN * 60000);
const hm = m => String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0');
const parseHM = s => { const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(String(s || '').trim()); return m ? Number(m[1]) * 60 + Number(m[2]) : null; };
const inHours = (min, open, close) => open < close ? (min >= open && min <= close) : (min >= open || min <= close);

/* ---------- Yordamchilar ---------- */
const str = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim().slice(0, max);
const intIn = (v, lo, hi) => { const n = Number(v); return Number.isInteger(n) && n >= lo && n <= hi ? n : null; };
const money = n => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const bad = (res, msg, code) => res.status(code || 400).json({ error: msg });
function fmtPhone(raw) {
  let d = String(raw || '').replace(/\D/g, '');
  if (d.length === 9) d = '998' + d;
  if (!/^998\d{9}$/.test(d)) return '';
  return '+998 ' + d.slice(3, 5) + ' ' + d.slice(5, 8) + ' ' + d.slice(8, 10) + ' ' + d.slice(10, 12);
}
const PHOTO_RE = /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/;
const photoOk = p => typeof p === 'string' && p.length <= 450000 && PHOTO_RE.test(p);

/* ---------- Baza ---------- */
const DEF = { name: 'Diydor kafe', phone: '', address: 'Kosonsoy', open: '09:00', close: '23:00', fee: '0', min_order: '0', accepting: '1', delivery: '1' };
async function init() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL DEFAULT '');
    CREATE TABLE IF NOT EXISTS admins(tg_id BIGINT PRIMARY KEY, name TEXT NOT NULL DEFAULT '', created_at TIMESTAMPTZ DEFAULT now());
    CREATE TABLE IF NOT EXISTS customers(
      tg_id BIGINT PRIMARY KEY, name TEXT NOT NULL DEFAULT '', phone TEXT NOT NULL DEFAULT '', address TEXT NOT NULL DEFAULT '',
      lat DOUBLE PRECISION, lng DOUBLE PRECISION, created_at TIMESTAMPTZ DEFAULT now());
    CREATE TABLE IF NOT EXISTS categories(id SERIAL PRIMARY KEY, name TEXT NOT NULL, sort INT NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS items(
      id SERIAL PRIMARY KEY, category_id INT NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
      name TEXT NOT NULL, descr TEXT NOT NULL DEFAULT '', price INT NOT NULL, photo TEXT, ver BIGINT NOT NULL DEFAULT 0,
      available BOOLEAN NOT NULL DEFAULT TRUE, sort INT NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS orders(
      id SERIAL PRIMARY KEY, tg_id BIGINT NOT NULL, name TEXT NOT NULL, phone TEXT NOT NULL, type TEXT NOT NULL,
      address TEXT NOT NULL DEFAULT '', lat DOUBLE PRECISION, lng DOUBLE PRECISION, when_txt TEXT NOT NULL DEFAULT 'asap',
      guests INT NOT NULL DEFAULT 0, comment TEXT NOT NULL DEFAULT '', lines TEXT NOT NULL DEFAULT '[]',
      subtotal INT NOT NULL, fee INT NOT NULL DEFAULT 0, total INT NOT NULL, status TEXT NOT NULL DEFAULT 'new',
      eta INT NOT NULL DEFAULT 0, reason TEXT NOT NULL DEFAULT '', created_at TIMESTAMPTZ DEFAULT now(), updated_at TIMESTAMPTZ DEFAULT now());
  `);
  for (const k of Object.keys(DEF)) {
    const r = await pool.query('SELECT 1 FROM settings WHERE key=$1', [k]);
    if (!r.rows.length) await pool.query('INSERT INTO settings(key,value) VALUES($1,$2)', [k, DEF[k]]);
  }
  for (const id of String(process.env.ADMIN_IDS || '').split(',').map(s => s.trim()).filter(s => /^\d{3,15}$/.test(s))) {
    const r = await pool.query('SELECT 1 FROM admins WHERE tg_id=$1', [id]);
    if (!r.rows.length) await pool.query('INSERT INTO admins(tg_id,name) VALUES($1,$2)', [id, 'admin']);
  }
}
async function getSettings() {
  const r = await pool.query('SELECT key,value FROM settings');
  const m = Object.assign({}, DEF); r.rows.forEach(x => { m[x.key] = x.value; });
  return {
    name: m.name, phone: m.phone, address: m.address, open: m.open, close: m.close,
    fee: Number(m.fee) || 0, min_order: Number(m.min_order) || 0, accepting: m.accepting === '1', delivery: m.delivery === '1'
  };
}
function cafeOut(S) {
  const o = parseHM(S.open), c = parseHM(S.close);
  const open_now = S.accepting && o !== null && c !== null && inHours(nowMin(), o, c);
  return Object.assign({}, S, { open_now });
}
const isAdmin = async id => (await pool.query('SELECT 1 FROM admins WHERE tg_id=$1', [id])).rows.length > 0;

/* ---------- Telegram orqali kirish (initData imzosi) ---------- */
function tgUser(initData) {
  if (!BOT || typeof initData !== 'string' || initData.length > 4000) return null;
  const p = new URLSearchParams(initData), hash = p.get('hash'); if (!hash) return null; p.delete('hash');
  const dcs = [...p.entries()].sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0).map(([k, v]) => k + '=' + v).join('\n');
  const key = crypto.createHmac('sha256', 'WebAppData').update(BOT).digest();
  const calc = Buffer.from(crypto.createHmac('sha256', key).update(dcs).digest('hex')), got = Buffer.from(hash);
  if (calc.length !== got.length || !crypto.timingSafeEqual(calc, got)) return null;
  const ad = Number(p.get('auth_date')); if (!ad || Date.now() / 1000 - ad > 86400) return null;
  try {
    const u = JSON.parse(p.get('user'));
    if (!Number.isSafeInteger(u.id) || u.id <= 0) return null;
    return { id: u.id, name: str([u.first_name, u.last_name].filter(Boolean).join(' '), 60) };
  } catch (e) { return null; }
}
const sign = p => { const b = Buffer.from(JSON.stringify(p)).toString('base64url'); return b + '.' + crypto.createHmac('sha256', SECRET).update(b).digest('base64url'); };
function verify(t) {
  const [b, s] = String(t || '').split('.'); if (!b || !s) return null;
  const e = crypto.createHmac('sha256', SECRET).update(b).digest('base64url');
  if (e.length !== s.length || !crypto.timingSafeEqual(Buffer.from(e), Buffer.from(s))) return null;
  try { const p = JSON.parse(Buffer.from(b, 'base64url').toString()); return p.exp > Date.now() ? p : null; } catch (e2) { return null; }
}
const auth = wrap(async (req, res, next) => {
  const m = /^Bearer (.+)$/.exec(req.headers.authorization || ''); const p = m && verify(m[1]);
  if (!p) return bad(res, "Telegram orqali qayta kiring", 401);
  req.u = { id: p.id, name: p.n }; req.admin = await isAdmin(p.id); next();
});
const adminOnly = (req, res, next) => req.admin ? next() : bad(res, "Ruxsat yo'q", 403);

/* ---------- Telegram ---------- */
async function tg(method, body) {
  try {
    const r = await fetch(`${TG_API}/bot${BOT}/${method}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}), signal: AbortSignal.timeout(35000) });
    const j = await r.json();
    if (!j.ok && method !== 'getUpdates') console.error('Telegram ' + method + ' xatosi:', j.description);
    return j;
  } catch (e) { if (method !== 'getUpdates') console.error('Telegram ' + method + ' xatosi:', e.message); return { ok: false, description: e.message }; }
}
const TYPE_LBL = { delivery: '\u{1F6F5} Yetkazib berish', pickup: '\u{1F3C3} Olib ketadi', dinein: '\u{1F37D} Kafeda yeydi' };
const STATUS_LBL = { new: 'Yangi', accepted: 'Qabul qilindi', ontheway: "Yo'lda", ready: 'Tayyor', done: 'Yakunlandi', cancelled: 'Bekor qilindi' };
const whenLbl = o => o.when_txt === 'asap' ? (o.type === 'dinein' ? 'Hoziroq keladi' : 'Imkon qadar tez') : 'Soat ' + o.when_txt;
const mapUrl = o => 'https://www.google.com/maps?q=' + o.lat + ',' + o.lng;
function orderText(o) {
  let lines = []; try { lines = JSON.parse(o.lines); } catch (e) {}
  let t = '\u{1F4E6} Buyurtma #' + o.id + ' \u00b7 ' + (STATUS_LBL[o.status] || o.status) + '\n' +
    '\u{1F464} ' + o.name + ' \u00b7 ' + o.phone + '\n' + (TYPE_LBL[o.type] || o.type) + ' \u00b7 ' + whenLbl(o) + '\n';
  if (o.type === 'dinein' && o.guests) t += '\u{1F465} ' + o.guests + ' kishi\n';
  if (o.type === 'delivery') { t += '\u{1F4CD} ' + o.address + '\n'; if (o.lat != null && o.lng != null) t += mapUrl(o) + '\n'; }
  t += '\n' + lines.map(l => '\u2022 ' + l.name + ' \u00d7 ' + l.qty + ' = ' + money(l.price * l.qty)).join('\n') + '\n';
  if (o.fee) t += 'Yetkazish: ' + money(o.fee) + " so'm\n";
  t += "Jami: " + money(o.total) + " so'm (naqd)";
  if (o.comment) t += '\n\u{1F4AC} ' + o.comment;
  if (o.status === 'cancelled' && o.reason) t += '\nSabab: ' + o.reason;
  return t;
}
function adminKb(o) {
  const cb = to => ({ callback_data: 'o:' + o.id + ':' + to });
  const rows = [];
  if (o.status === 'new') rows.push([Object.assign({ text: '\u2705 Qabul qilish' }, cb('accepted')), Object.assign({ text: '\u274c Bekor qilish' }, cb('cancelled'))]);
  else if (o.status === 'accepted') {
    const nxt = o.type === 'delivery' ? 'ontheway' : 'ready';
    rows.push([Object.assign({ text: o.type === 'delivery' ? "\u{1F6F5} Yo'lga chiqdi" : '\u{1F37D} Tayyor' }, cb(nxt)), Object.assign({ text: '\u{1F3C1} Yakunlash' }, cb('done'))]);
    rows.push([Object.assign({ text: '\u274c Bekor qilish' }, cb('cancelled'))]);
  } else if (o.status === 'ontheway' || o.status === 'ready') {
    rows.push([Object.assign({ text: '\u{1F3C1} Yakunlash' }, cb('done')), Object.assign({ text: '\u274c Bekor qilish' }, cb('cancelled'))]);
  }
  if (WEBAPP) rows.push([{ text: '\u{1F4CB} Ilovada ochish', web_app: { url: WEBAPP.replace(/\/+$/, '') + '/#admin' } }]);
  return { inline_keyboard: rows };
}
const appBtn = (text, hash) => WEBAPP ? { inline_keyboard: [[{ text, web_app: { url: WEBAPP.replace(/\/+$/, '') + '/' + (hash ? '#' + hash : '') } }]] } : undefined;

async function notifyAdmins(o, head) {
  if (!BOT) return;
  const ids = (await pool.query('SELECT tg_id FROM admins')).rows.map(r => Number(r.tg_id));
  for (const id of ids) {
    const j = await tg('sendMessage', { chat_id: id, text: (head || '\u{1F195} Yangi buyurtma!') + '\n\n' + orderText(o), reply_markup: adminKb(o), disable_web_page_preview: true });
    if (!j.ok) console.error("Adminga yuborib bo'lmadi (" + id + '):', j.description);
  }
}
async function notifyCustomer(o) {
  if (!BOT) return;
  const S = await getSettings(); const ph = S.phone ? '\nSavol bo\'lsa: ' + S.phone : '';
  const n = '#' + o.id; let text = '';
  if (o.status === 'accepted') text = '\u2705 Buyurtmangiz ' + n + ' qabul qilindi.' + (o.eta ? '\n\u23f1 Taxminan ' + o.eta + " daqiqada " + (o.type === 'delivery' ? 'yetkazamiz.' : 'tayyor bo\'ladi.') : '');
  else if (o.status === 'ontheway') text = "\u{1F6F5} Buyurtmangiz " + n + " yo'lda! Tez orada yetib boradi.";
  else if (o.status === 'ready') text = o.type === 'dinein' ? '\u{1F37D} Buyurtmangiz ' + n + ' tayyor. Xush kelibsiz!' : '\u{1F37D} Buyurtmangiz ' + n + ' tayyor. Kelib olib ketishingiz mumkin.';
  else if (o.status === 'done') text = '\u{1F3C1} Buyurtma ' + n + ' yakunlandi. Yoqimli ishtaha! Yana kutamiz.';
  else if (o.status === 'cancelled') text = '\u274c Buyurtma ' + n + ' bekor qilindi.' + (o.reason ? '\nSabab: ' + o.reason : '') + ph;
  else return;
  const j = await tg('sendMessage', { chat_id: Number(o.tg_id), text, reply_markup: appBtn('\u{1F4CB} Buyurtmalarim', 'orders') });
  if (!j.ok) console.error("Mijozga yuborib bo'lmadi (" + o.tg_id + '):', j.description);
}

/* ---------- Buyurtma holatlari ---------- */
const FLOW = { new: ['accepted', 'cancelled'], accepted: ['ontheway', 'ready', 'done', 'cancelled'], ontheway: ['done', 'cancelled'], ready: ['done', 'cancelled'] };
const STALE = 'Buyurtma holati allaqachon o\'zgargan';
async function changeStatus(id, to, o) {
  o = o || {};
  const cur = (await pool.query('SELECT * FROM orders WHERE id=$1', [id])).rows[0];
  if (!cur) return { err: 'Topilmadi', code: 404 };
  if (!(FLOW[cur.status] || []).includes(to)) return { err: STALE, order: cur };
  if (to === 'ontheway' && cur.type !== 'delivery') return { err: "Bu buyurtma yetkazib berish emas", code: 400 };
  if (to === 'ready' && cur.type === 'delivery') return { err: "Yetkazib berishda \"Yo'lda\" holatini tanlang", code: 400 };
  const eta = to === 'accepted' ? (intIn(o.eta, 0, 240) || 0) : cur.eta;
  const reason = to === 'cancelled' ? str(o.reason, 200) : cur.reason;
  const r = await pool.query('UPDATE orders SET status=$2, eta=$3, reason=$4, updated_at=now() WHERE id=$1 AND status=$5 RETURNING *', [id, to, eta, reason, cur.status]);
  if (!r.rows[0]) return { err: STALE, order: (await pool.query('SELECT * FROM orders WHERE id=$1', [id])).rows[0] };
  const order = r.rows[0];
  setImmediate(() => {
    const p = o.by === 'customer' ? notifyAdmins(order, '\u274c Mijoz buyurtmani bekor qildi') : notifyCustomer(order);
    p.catch(e => console.error('Xabar yuborishda xato:', e.message));
  });
  return { order };
}
function orderOut(o, admin) {
  let lines = []; try { lines = JSON.parse(o.lines); } catch (e) {}
  const x = {
    id: o.id, name: o.name, phone: o.phone, type: o.type, address: o.address, lat: o.lat, lng: o.lng, when: o.when_txt, guests: o.guests,
    comment: o.comment, lines, subtotal: o.subtotal, fee: o.fee, total: o.total, status: o.status, eta: o.eta, reason: o.reason,
    ts: new Date(o.created_at).getTime()
  };
  if (admin) x.tg_id = Number(o.tg_id);
  return x;
}

/* ---------- Server ---------- */
const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '3mb' }));
app.use((req, res, next) => { res.setHeader('X-Content-Type-Options', 'nosniff'); next(); });
app.get('/health', (req, res) => res.json({ ok: true }));

// Rasmlar ochiq (menyu rasmi), brauzer keshlaydi; ?v= o'zgarsa yangilanadi
app.get('/api/img/:id', wrap(async (req, res) => {
  const r = await pool.query('SELECT photo FROM items WHERE id=$1', [Number(req.params.id) || 0]);
  const p = r.rows[0] && r.rows[0].photo; const m = p && /^data:(image\/[a-z]+);base64,(.+)$/.exec(p);
  if (!m) return res.status(404).end();
  res.setHeader('Content-Type', m[1]); res.setHeader('Cache-Control', 'public, max-age=2592000, immutable');
  res.end(Buffer.from(m[2], 'base64'));
}));

app.post('/api/auth', wrap(async (req, res) => {
  const u = tgUser((req.body || {}).initData);
  if (!u) return bad(res, "Ilovani Telegramdagi bot orqali oching", 401);
  const token = sign({ id: u.id, n: u.name, exp: Date.now() + 12 * 3600 * 1000 });
  const c = (await pool.query('SELECT name,phone,address,lat,lng FROM customers WHERE tg_id=$1', [u.id])).rows[0] || null;
  res.json({ token, me: { id: u.id, name: u.name, admin: await isAdmin(u.id) }, profile: c });
}));

app.get('/api/menu', auth, wrap(async (req, res) => {
  const [cats, items, S] = await Promise.all([
    pool.query('SELECT id,name FROM categories ORDER BY sort, id'),
    pool.query('SELECT id,category_id,name,descr,price,available,ver,(photo IS NOT NULL) AS has_photo FROM items ORDER BY sort, id'),
    getSettings()
  ]);
  res.json({
    cafe: cafeOut(S), now: hm(nowMin()),
    cats: cats.rows,
    items: items.rows.map(i => ({ id: i.id, cat: i.category_id, name: i.name, descr: i.descr, price: i.price, ok: i.available, img: i.has_photo ? Number(i.ver) || 1 : 0 }))
  });
}));

/* ---------- Mijoz: buyurtma ---------- */
app.post('/api/orders', auth, wrap(async (req, res) => {
  const b = req.body || {}, S = await getSettings(), cafe = cafeOut(S);
  if (!S.accepting) return bad(res, 'Hozir buyurtma qabul qilinmayapti');
  const type = ['delivery', 'pickup', 'dinein'].includes(b.type) ? b.type : '';
  if (!type) return bad(res, 'Buyurtma turini tanlang');
  if (type === 'delivery' && !S.delivery) return bad(res, 'Hozir yetkazib berish yo\'q. Olib ketish yoki kafeda yeyishni tanlang');
  const name = str(b.name, 60); if (name.length < 2) return bad(res, 'Ismingizni yozing');
  const phone = fmtPhone(b.phone); if (!phone) return bad(res, "Telefon raqam noto'g'ri. Masalan: +998 90 123 45 67");
  // savat
  if (!Array.isArray(b.items) || !b.items.length || b.items.length > 40) return bad(res, "Savat bo'sh");
  const want = new Map();
  for (const x of b.items) {
    const id = intIn(x && x.id, 1, 2147483647), q = intIn(x && x.qty, 1, 50);
    if (!id || !q) return bad(res, "Savatda xato bor");
    want.set(id, (want.get(id) || 0) + q);
  }
  const ids = [...want.keys()];
  const rows = (await pool.query('SELECT id,name,price,available FROM items WHERE id IN (' + ids.map((_, i) => '$' + (i + 1)).join(',') + ')', ids)).rows;
  if (rows.length !== ids.length) return bad(res, 'Menyu yangilangan. Savatni qayta tekshiring', 409);
  const lines = []; let subtotal = 0;
  for (const r of rows) {
    if (!r.available) return bad(res, '"' + r.name + '" hozir yo\'q. Savatdan olib tashlang', 409);
    const q = Math.min(50, want.get(r.id)); lines.push({ id: r.id, name: r.name, price: r.price, qty: q }); subtotal += r.price * q;
  }
  const fee = type === 'delivery' ? S.fee : 0, total = subtotal + fee;
  if (b.total !== undefined && Number(b.total) !== total) return bad(res, 'Narxlar yangilangan. Savatni qayta tekshiring', 409);
  if (type === 'delivery' && S.min_order && subtotal < S.min_order) return bad(res, 'Yetkazib berish uchun eng kamida ' + money(S.min_order) + " so'mlik buyurtma kerak");
  // vaqt
  const op = parseHM(S.open), cl = parseHM(S.close); let when = 'asap';
  if (b.when && b.when !== 'asap') {
    const m = parseHM(b.when); if (m === null) return bad(res, "Soat noto'g'ri");
    if (op !== null && cl !== null && !inHours(m, op, cl)) return bad(res, 'Kafe ' + S.open + '\u2013' + S.close + ' oralig\'ida ishlaydi');
    if (m < nowMin() + 10) return bad(res, "Soatni hozirdan kamida 10 daqiqa keyinga qo'ying");
    when = hm(m);
  } else if (!cafe.open_now) return bad(res, 'Hozir kafe yopiq (' + S.open + '\u2013' + S.close + "). Soatni tanlab buyurtma bering");
  // manzil / mehmonlar
  let address = '', lat = null, lng = null, guests = 0;
  if (type === 'delivery') {
    address = str(b.address, 200);
    if (b.lat !== undefined && b.lat !== null && b.lat !== '') {
      lat = Number(b.lat); lng = Number(b.lng);
      if (!(lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180)) return bad(res, "Joylashuv noto'g'ri");
    }
    if (address.length < 5 && lat === null) return bad(res, 'Manzilni yozing yoki joylashuvni yuboring');
    if (address.length < 5) address = 'Joylashuv yuborilgan';
  }
  if (type === 'dinein') { guests = intIn(b.guests, 1, 50); if (!guests) return bad(res, 'Necha kishi kelishini yozing'); }
  // suiiste'molga qarshi
  const rc = (await pool.query("SELECT count(*)::int AS n FROM orders WHERE tg_id=$1 AND created_at > now() - interval '1 hour'", [req.u.id])).rows[0].n;
  if (rc >= 8) return bad(res, "Juda ko'p buyurtma. Birozdan keyin urinib ko'ring", 429);
  const ac = (await pool.query("SELECT count(*)::int AS n FROM orders WHERE tg_id=$1 AND status IN ('new','accepted','ontheway','ready')", [req.u.id])).rows[0].n;
  if (ac >= 4) return bad(res, "Sizda 4 ta tugallanmagan buyurtma bor", 429);

  const r = await pool.query(
    'INSERT INTO orders(tg_id,name,phone,type,address,lat,lng,when_txt,guests,comment,lines,subtotal,fee,total) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING *',
    [req.u.id, name, phone, type, address, lat, lng, when, guests, str(b.comment, 300), JSON.stringify(lines), subtotal, fee, total]);
  const order = r.rows[0];
  try {
    await pool.query('DELETE FROM customers WHERE tg_id=$1', [req.u.id]);
    await pool.query('INSERT INTO customers(tg_id,name,phone,address,lat,lng) VALUES($1,$2,$3,$4,$5,$6)', [req.u.id, name, phone, type === 'delivery' ? address : '', lat, lng]);
  } catch (e) { /* profil saqlanmasa ham buyurtma o'tadi */ }
  setImmediate(() => notifyAdmins(order).catch(e => console.error('Adminlarga xabar:', e.message)));
  res.json({ id: order.id, total });
}));
app.get('/api/orders/mine', auth, wrap(async (req, res) => {
  const r = await pool.query('SELECT * FROM orders WHERE tg_id=$1 ORDER BY id DESC LIMIT 20', [req.u.id]);
  res.json({ orders: r.rows.map(o => orderOut(o, false)) });
}));
app.post('/api/orders/:id/cancel', auth, wrap(async (req, res) => {
  const o = (await pool.query('SELECT tg_id,status FROM orders WHERE id=$1', [Number(req.params.id) || 0])).rows[0];
  if (!o || Number(o.tg_id) !== req.u.id) return bad(res, 'Topilmadi', 404);
  if (o.status !== 'new') return bad(res, "Buyurtma qabul qilingan, bekor qilib bo'lmaydi. Kafega qo'ng'iroq qiling", 409);
  const r = await changeStatus(Number(req.params.id), 'cancelled', { by: 'customer', reason: 'Mijoz bekor qildi' });
  if (r.err) return bad(res, r.err, r.code || 409);
  res.json({ ok: true });
}));

/* ---------- Admin: buyurtmalar ---------- */
app.get('/api/admin/orders', auth, adminOnly, wrap(async (req, res) => {
  const done = req.query.view === 'done';
  const r = done
    ? await pool.query("SELECT * FROM orders WHERE status IN ('done','cancelled') AND created_at >= $1 ORDER BY id DESC LIMIT 100", [dayStart()])
    : await pool.query("SELECT * FROM orders WHERE status IN ('new','accepted','ontheway','ready') ORDER BY id DESC LIMIT 200");
  const t = await pool.query('SELECT status,total FROM orders WHERE created_at >= $1', [dayStart()]);
  const stats = { orders: 0, sum: 0, cancelled: 0 };
  t.rows.forEach(x => { if (x.status === 'cancelled') stats.cancelled++; else { stats.orders++; if (x.status === 'done') stats.sum += x.total; } });
  const n = (await pool.query("SELECT count(*)::int AS n FROM orders WHERE status='new'")).rows[0].n;
  res.json({ orders: r.rows.map(o => orderOut(o, true)), stats, new_count: n });
}));
app.put('/api/admin/orders/:id/status', auth, adminOnly, wrap(async (req, res) => {
  const b = req.body || {}; const to = String(b.status || '');
  if (!['accepted', 'ontheway', 'ready', 'done', 'cancelled'].includes(to)) return bad(res, "Noto'g'ri amal");
  const r = await changeStatus(Number(req.params.id) || 0, to, { eta: b.eta, reason: b.reason, by: 'admin' });
  if (r.err) return bad(res, r.err, r.code || 409);
  res.json({ ok: true, order: orderOut(r.order, true) });
}));

/* ---------- Admin: menyu ---------- */
const nextSort = async tbl => (await pool.query('SELECT COALESCE(MAX(sort),0)+1 AS n FROM ' + tbl)).rows[0].n;
app.post('/api/admin/categories', auth, adminOnly, wrap(async (req, res) => {
  const name = str((req.body || {}).name, 40); if (!name) return bad(res, "Bo'lim nomini yozing");
  const r = await pool.query('INSERT INTO categories(name,sort) VALUES($1,$2) RETURNING id', [name, await nextSort('categories')]);
  res.json({ id: r.rows[0].id });
}));
app.put('/api/admin/categories/:id', auth, adminOnly, wrap(async (req, res) => {
  const name = str((req.body || {}).name, 40); if (!name) return bad(res, "Bo'lim nomini yozing");
  await pool.query('UPDATE categories SET name=$1 WHERE id=$2', [name, Number(req.params.id) || 0]); res.json({ ok: true });
}));
app.delete('/api/admin/categories/:id', auth, adminOnly, wrap(async (req, res) => {
  await pool.query('DELETE FROM categories WHERE id=$1', [Number(req.params.id) || 0]); res.json({ ok: true });
}));
function itemFields(b, partial) {
  const f = {};
  if (!partial || b.name !== undefined) { f.name = str(b.name, 60); if (!f.name) return { err: 'Taom nomini yozing' }; }
  if (!partial || b.descr !== undefined) f.descr = str(b.descr, 200);
  if (!partial || b.price !== undefined) { f.price = intIn(Number(String(b.price).replace(/\s/g, '')), 0, 100000000); if (f.price === null) return { err: "Narx noto'g'ri" }; }
  if (b.available !== undefined) f.available = !!b.available;
  if (b.photo !== undefined) { if (b.photo !== null && !photoOk(b.photo)) return { err: "Rasm noto'g'ri yoki juda katta" }; f.photo = b.photo; }
  return { f };
}
app.post('/api/admin/items', auth, adminOnly, wrap(async (req, res) => {
  const b = req.body || {}, cat = intIn(b.category_id, 1, 2147483647);
  if (!cat || !(await pool.query('SELECT 1 FROM categories WHERE id=$1', [cat])).rows.length) return bad(res, "Bo'limni tanlang");
  const x = itemFields(b, false); if (x.err) return bad(res, x.err);
  const f = x.f;
  const r = await pool.query('INSERT INTO items(category_id,name,descr,price,photo,ver,available,sort) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id',
    [cat, f.name, f.descr, f.price, f.photo || null, Date.now(), f.available === undefined ? true : f.available, await nextSort('items')]);
  res.json({ id: r.rows[0].id });
}));
app.put('/api/admin/items/:id', auth, adminOnly, wrap(async (req, res) => {
  const id = Number(req.params.id) || 0, b = req.body || {};
  if (!(await pool.query('SELECT 1 FROM items WHERE id=$1', [id])).rows.length) return bad(res, 'Topilmadi', 404);
  const x = itemFields(b, true); if (x.err) return bad(res, x.err); const f = x.f;
  const sets = [], vals = [];
  const put = (col, v) => { vals.push(v); sets.push(col + '=$' + vals.length); };
  if (f.name !== undefined) put('name', f.name);
  if (f.descr !== undefined) put('descr', f.descr);
  if (f.price !== undefined) put('price', f.price);
  if (f.available !== undefined) put('available', f.available);
  if (f.photo !== undefined) { put('photo', f.photo); put('ver', Date.now()); }
  if (b.category_id !== undefined) {
    const cat = intIn(b.category_id, 1, 2147483647);
    if (!cat || !(await pool.query('SELECT 1 FROM categories WHERE id=$1', [cat])).rows.length) return bad(res, "Bo'limni tanlang");
    put('category_id', cat);
  }
  if (!sets.length) return res.json({ ok: true });
  vals.push(id); await pool.query('UPDATE items SET ' + sets.join(',') + ' WHERE id=$' + vals.length, vals);
  res.json({ ok: true });
}));
app.delete('/api/admin/items/:id', auth, adminOnly, wrap(async (req, res) => {
  await pool.query('DELETE FROM items WHERE id=$1', [Number(req.params.id) || 0]); res.json({ ok: true });
}));

/* ---------- Admin: sozlamalar va adminlar ---------- */
app.put('/api/admin/settings', auth, adminOnly, wrap(async (req, res) => {
  const b = req.body || {}, set = {};
  if (b.name !== undefined) { set.name = str(b.name, 40); if (!set.name) return bad(res, 'Kafe nomini yozing'); }
  if (b.phone !== undefined) set.phone = str(b.phone, 30);
  if (b.address !== undefined) set.address = str(b.address, 120);
  for (const k of ['open', 'close']) if (b[k] !== undefined) { const m = parseHM(b[k]); if (m === null) return bad(res, "Ish vaqti noto'g'ri (masalan 09:00)"); set[k] = hm(m); }
  if (b.fee !== undefined) { const n = intIn(Number(b.fee), 0, 500000); if (n === null) return bad(res, "Yetkazish narxi noto'g'ri"); set.fee = String(n); }
  if (b.min_order !== undefined) { const n = intIn(Number(b.min_order), 0, 10000000); if (n === null) return bad(res, "Eng kam buyurtma summasi noto'g'ri"); set.min_order = String(n); }
  for (const k of ['accepting', 'delivery']) if (b[k] !== undefined) set[k] = b[k] ? '1' : '0';
  for (const k of Object.keys(set)) {
    await pool.query('DELETE FROM settings WHERE key=$1', [k]); await pool.query('INSERT INTO settings(key,value) VALUES($1,$2)', [k, set[k]]);
  }
  res.json({ ok: true, cafe: cafeOut(await getSettings()) });
}));
app.get('/api/admin/admins', auth, adminOnly, wrap(async (req, res) => {
  res.json({ admins: (await pool.query('SELECT tg_id,name FROM admins ORDER BY created_at, tg_id')).rows.map(a => ({ id: Number(a.tg_id), name: a.name, me: Number(a.tg_id) === req.u.id })), can_add: !!ADMIN_CODE });
}));
app.delete('/api/admin/admins/:id', auth, adminOnly, wrap(async (req, res) => {
  const id = Number(req.params.id) || 0;
  if (id === req.u.id) return bad(res, "O'zingizni o'chirib bo'lmaydi");
  await pool.query('DELETE FROM admins WHERE tg_id=$1', [id]); res.json({ ok: true });
}));

app.use(express.static(path.join(__dirname, 'public'), { setHeaders: (res, p) => { if (p.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache'); } }));
app.use((err, req, res, next) => { console.error(err); res.status(500).json({ error: 'Server xatosi' }); });

/* ---------- Telegram bot ---------- */
const adminFails = new Map();
function adminLimited(id) { const now = Date.now(), a = (adminFails.get(id) || []).filter(t => now - t < 900000); adminFails.set(id, a); return a.length >= 5; }
async function botMessage(m) {
  const chat = m.chat.id, text = String(m.text || '').trim();
  const S = await getSettings();
  const open = (t, hash) => tg('sendMessage', { chat_id: chat, text: t, reply_markup: appBtn('\u{1F37D} Menyu va buyurtma', hash) });
  const am = /^\/admin(?:@\w+)?(?:\s+(.+))?$/.exec(text);
  if (am) {
    const code = (am[1] || '').trim(), uid = m.from.id;
    if (await isAdmin(uid)) return tg('sendMessage', { chat_id: chat, text: 'Siz allaqachon adminsiz. Yangi buyurtmalar shu yerga keladi.', reply_markup: appBtn('\u{1F4CB} Buyurtmalarni ochish', 'admin') });
    if (!ADMIN_CODE) return tg('sendMessage', { chat_id: chat, text: "Admin kodi sozlanmagan (Railway'da ADMIN_CODE yo'q)." });
    if (!code) return tg('sendMessage', { chat_id: chat, text: 'Kod bilan yozing: /admin KOD' });
    if (adminLimited(uid)) return tg('sendMessage', { chat_id: chat, text: "Juda ko'p urinish. 15 daqiqadan keyin qayta urinib ko'ring." });
    const a = Buffer.from(code), b = Buffer.from(ADMIN_CODE);
    const okc = a.length === b.length && crypto.timingSafeEqual(a, b);
    tg('deleteMessage', { chat_id: chat, message_id: m.message_id }); // kod chatda qolmasin
    if (!okc) { adminFails.get(uid).push(Date.now()); return tg('sendMessage', { chat_id: chat, text: "Kod noto'g'ri." }); }
    await pool.query('INSERT INTO admins(tg_id,name) VALUES($1,$2)', [uid, str([m.from.first_name, m.from.last_name].filter(Boolean).join(' '), 60) || 'admin']);
    return tg('sendMessage', { chat_id: chat, text: "\u2705 Siz admin bo'ldingiz. Yangi buyurtmalar shu yerga ovozli xabar bo'lib keladi, tugmalar bilan qabul qilasiz.", reply_markup: appBtn('\u{1F4CB} Buyurtmalarni ochish', 'admin') });
  }
  if (/^\/start/.test(text) || /^\/menu/.test(text)) return open('Assalomu alaykum! \u{1F37D} ' + S.name + " botiga xush kelibsiz.\n\nMenyuni ko'rish va buyurtma berish uchun pastdagi tugmani bosing.");
  return open('Buyurtma berish uchun pastdagi tugmani bosing.');
}
async function botCallback(q) {
  const m = /^o:(\d+):(accepted|ontheway|ready|done|cancelled)$/.exec(q.data || '');
  if (!m || !(await isAdmin(q.from.id))) return tg('answerCallbackQuery', { callback_query_id: q.id, text: "Ruxsat yo'q" });
  const r = await changeStatus(Number(m[1]), m[2], { by: 'admin' });
  const o = r.order;
  await tg('answerCallbackQuery', { callback_query_id: q.id, text: r.err ? r.err : '\u2705 ' + STATUS_LBL[m[2]] });
  if (o && q.message) {
    await tg('editMessageText', { chat_id: q.message.chat.id, message_id: q.message.message_id, text: orderText(o), reply_markup: adminKb(o), disable_web_page_preview: true });
  }
}
async function startBot() {
  const me = await tg('getMe');
  if (!me.ok) { console.error("BOT XATOSI: BOT_TOKEN noto'g'ri yoki eskirgan.", me.description || ''); return; }
  console.log('Bot topildi: @' + me.result.username + ' | Ilova manzili: ' + WEBAPP);
  await tg('deleteWebhook');
  const S = await getSettings();
  await tg('setChatMenuButton', { menu_button: { type: 'web_app', text: 'Menyu', web_app: { url: WEBAPP + '/' } } });
  await tg('setMyCommands', { commands: [{ command: 'start', description: 'Menyu va buyurtma' }] });
  await tg('setMyDescription', { description: S.name + ": menyu va buyurtma. Boshlash uchun START ni bosing." });
  console.log('Telegram bot ishga tushdi');
  let offset = 0;
  for (;;) {
    try {
      const r = await tg('getUpdates', { offset, timeout: 30, allowed_updates: ['message', 'callback_query'] });
      if (!r.ok) { console.error('Telegram xatosi:', r.description); await new Promise(x => setTimeout(x, 5000)); continue; }
      for (const u of r.result || []) {
        offset = u.update_id + 1;
        try {
          if (u.callback_query) await botCallback(u.callback_query);
          else if (u.message && u.message.text && u.message.chat.type === 'private') await botMessage(u.message);
        } catch (e) { console.error('Bot xatosi:', e.message); }
      }
    } catch (e) { await new Promise(x => setTimeout(x, 5000)); }
  }
}

init().then(() => {
  app.listen(PORT, () => console.log('Server ishlayapti, port', PORT));
  if (!ADMIN_CODE && !process.env.ADMIN_IDS) console.warn("DIQQAT: ADMIN_CODE yo'q. Botda /admin KOD bilan admin bo'lish uchun Railway'da ADMIN_CODE o'zgaruvchisini qo'shing.");
  if (BOT && WEBAPP) startBot(); else console.log("Bot o'chiq: BOT_TOKEN va WEBAPP_URL kiritilmagan");
}).catch(e => { console.error("Bazaga ulanib bo'lmadi:", e.message); process.exit(1); });

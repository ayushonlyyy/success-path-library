// The Success Path Library - single Cloudflare Worker (site + API + admin)
// Static files (logo, icons, manifest) assets/ folder se serve hote hain.
// Bindings: DB (D1). Secrets: ADMIN_TOKEN, TG_TOKEN, TG_CHAT_ID (+ optional TG_CHAT_ID2 / ya comma se 2 id). Cron: roz subah 8 baje fees reminder (Telegram).
const SL = ['6 AM – 12 PM', '12 PM – 6 PM'];
const OWNER = 'Vicky Vibhav';
const TOTAL = 34, PUBLIC = 34, PHONE = '919031723800'; // total 34 seats (1-34), sab website se book hoti hain
const MAP = 'https://maps.app.goo.gl/vttMbw7NjjYGMciZ8?g_st=ac';
// slots mask: 1 = subah (6h), 2 = dopahar (6h), 3 = 12 ghante (dono), 7 = 24 ghante (din-raat)
const PRICE = { 1: 400, 2: 400, 3: 600, 7: 800 };   // monthly fees (1 mahina)
const OFFER = { 1: 400, 2: 400, 3: 600, 7: 700 };   // naye student ka pehla mahina (offer sirf 24 ghante plan par)
const ACTIVE = "(status='confirmed' OR (status='pending' AND created_at>unixepoch()-86400))";
const J = (d, s = 200) => new Response(JSON.stringify(d), { status: s, headers: { 'content-type': 'application/json' } });
const H = (s) => new Response(s, { headers: { 'content-type': 'text/html;charset=utf-8' } });
const ph = (v) => String(v || '').replace(/\D/g, '').slice(-10);
const label = (m) => (m === 7 ? '24 ghante (din-raat)' : m === 3 ? '12 ghante (6 AM – 6 PM)' : SL.filter((_, i) => (m >> i) & 1).join(', '));
const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9ऀ-ॿ ]/g, ' ').replace(/\s+/g, ' ').trim();
const same = (a, b) => { a = norm(a); b = norm(b); if (!a || !b) return false; if (a === b) return true; const s = a.length < b.length ? a : b, l = s === a ? b : a; return s.length >= 3 && l.includes(s); };
const istDate = (off) => new Date(Date.now() + 19800000 + off * 864e5).toISOString().slice(0, 10);
// 1 mahina: 13 Dec -> 13 Jan (mahine ke aakhri din se zyada ho to us mahine ka aakhri din)
const addMonth = (iso) => { const [y, m, d] = iso.split('-').map(Number), last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate(); return new Date(Date.UTC(y, m, Math.min(d, last))).toISOString().slice(0, 10); };
const addDays = (iso, n) => new Date(Date.parse(iso) + n * 864e5).toISOString().slice(0, 10);
const days = (a, b) => Math.round((Date.parse(a) - Date.parse(b)) / 864e5);
const dmy = (iso) => iso.slice(8, 10) + '/' + iso.slice(5, 7);
const dlabel = (iso, off) => (off ? 'Kal' : 'Aaj') + ' (' + dmy(iso) + ')';
const MN = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const mname = (iso) => MN[+iso.slice(5, 7) - 1] + ' ' + iso.slice(0, 4);
const isoOk = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')) && !isNaN(Date.parse(s));

// Purane database ko khud update kar deta hai (naye columns + tables). Manual migration ki zarurat nahi.
let ready = null;
function ensure(env) {
  if (!ready) ready = (async () => {
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS absences(id INTEGER PRIMARY KEY AUTOINCREMENT,seat INTEGER NOT NULL,name TEXT,slots INTEGER,date TEXT NOT NULL,created_at INTEGER DEFAULT (unixepoch()))').run();
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS payments(id INTEGER PRIMARY KEY AUTOINCREMENT,booking_id INTEGER,seat INTEGER,name TEXT,phone TEXT,slots INTEGER,amount INTEGER NOT NULL,mode TEXT,paid_on TEXT NOT NULL,valid_from TEXT,valid_till TEXT,created_at INTEGER DEFAULT (unixepoch()))').run();
    for (const q of [
      'ALTER TABLE bookings ADD COLUMN address TEXT',
      'ALTER TABLE bookings ADD COLUMN paid_till TEXT',
      'ALTER TABLE bookings ADD COLUMN offer INTEGER DEFAULT 0',
      'ALTER TABLE payments ADD COLUMN rk TEXT',
      'ALTER TABLE bookings ADD COLUMN wa_for TEXT',
      'ALTER TABLE bookings ADD COLUMN wa_at TEXT',
      'ALTER TABLE bookings ADD COLUMN inf_for TEXT',
      'ALTER TABLE bookings ADD COLUMN ex_for TEXT',
      'ALTER TABLE bookings ADD COLUMN credit INTEGER DEFAULT 0',
      'ALTER TABLE bookings ADD COLUMN ref_on TEXT',
      'ALTER TABLE payments ADD COLUMN credit_used INTEGER DEFAULT 0',
    ]) {
      try { await env.DB.prepare(q).run(); }
      catch (e) { if (!/duplicate column/i.test(String((e && e.message) || e))) throw e; }
    }
    // fees ke mahine (cycle) aur har payment ka hissa: partial payment, 2 mahine ek saath, refund isi par chalte hain
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS cycles(id INTEGER PRIMARY KEY AUTOINCREMENT,booking_id INTEGER NOT NULL,start TEXT NOT NULL,till TEXT NOT NULL,label TEXT,base INTEGER NOT NULL,due INTEGER NOT NULL,pay_id INTEGER,missed INTEGER DEFAULT 0,refunded INTEGER DEFAULT 0,abs_n INTEGER DEFAULT 0)').run();
    try { await env.DB.prepare('ALTER TABLE cycles ADD COLUMN abs_n INTEGER DEFAULT 0').run(); } catch (e) { if (!/duplicate column/i.test(String((e && e.message) || e))) throw e; }
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS pay_alloc(id INTEGER PRIMARY KEY AUTOINCREMENT,payment_id INTEGER NOT NULL,cycle_id INTEGER NOT NULL,amount INTEGER NOT NULL)').run();
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS hits(ip TEXT PRIMARY KEY,n INTEGER,start INTEGER,until INTEGER DEFAULT 0)').run();
  })().catch((e) => { ready = null; throw e; });
  return ready;
}

// Spam rok: ek device (phone) se 24 ghante me 4 request (book / absent / complaint). 5vi par 24 ghante block.
// NET_LIMIT sirf backup hai: cookie delete karke baar baar bhejne walon ke liye (poore WiFi / network par).
const LIMIT = 4, NET_LIMIT = 30, DAY = 86400;
// Device ki pehchaan: signed cookie, jo website kholte hi lagti hai.
async function devId(req, env) {
  const m = /(?:^|;\s*)dev=([0-9a-f-]{36})\.([0-9a-f]{64})/.exec(req.headers.get('cookie') || '');
  return env.ADMIN_TOKEN && m && m[2] === (await sign(env, 'dev.' + m[1])) ? m[1] : null;
}
const ipKey = (req) => {
  const ip = req.headers.get('cf-connecting-ip') || 'unknown';
  if (!ip.includes(':')) return ip;
  // IPv6: pehle 4 hisse (/64) ko ek hi user maana jaata hai, warna har baar naya address ban sakta hai
  const [h, t] = ip.split('::'), a = h ? h.split(':') : [], b = t ? t.split(':') : [];
  return a.concat(Array(t === undefined ? 0 : Math.max(0, 8 - a.length - b.length)).fill('0'), b).slice(0, 4).join(':') + '::/64';
};
async function hit(env, key, limit = LIMIT) {
  const r = await env.DB.prepare(`INSERT INTO hits(ip,n,start,until) VALUES(?1,1,unixepoch(),0) ON CONFLICT(ip) DO UPDATE SET
    n = CASE WHEN until>unixepoch() THEN n WHEN start<=unixepoch()-${DAY} THEN 1 ELSE n+1 END,
    start = CASE WHEN until<=unixepoch() AND start<=unixepoch()-${DAY} THEN unixepoch() ELSE start END,
    until = CASE WHEN until>unixepoch() THEN until WHEN start>unixepoch()-${DAY} AND n+1>${limit} THEN unixepoch()+${DAY} ELSE 0 END
    RETURNING until`).bind(key).first();
  return r.until > 0;
}
const blocked = (code) => J({ error: 'Bahut zyada requests. 24 ghante baad koshish kijiye, ya library ko call kijiye: +91 90317 23800' + (code ? ' (Code: ' + code + ')' : '') }, 429);

// Admin login yaad rakhna: signed HttpOnly cookie (1 saal). ADMIN_TOKEN badalte hi sab device logout.
const YEAR = 31536000;
async function sign(env, exp) {
  const enc = new TextEncoder();
  const k = await crypto.subtle.importKey('raw', enc.encode(env.ADMIN_TOKEN), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return [...new Uint8Array(await crypto.subtle.sign('HMAC', k, enc.encode('admin.' + exp)))].map((x) => x.toString(16).padStart(2, '0')).join('');
}
async function hasCookie(req, env) {
  const m = /(?:^|;\s*)adm=(\d+)\.([0-9a-f]{64})/.exec(req.headers.get('cookie') || '');
  return !!(env.ADMIN_TOKEN && m && +m[1] > Date.now() / 1000 && m[2] === (await sign(env, m[1])));
}
const cookie = (v, age) => 'adm=' + v + '; Path=/api; Max-Age=' + age + '; HttpOnly; Secure; SameSite=Strict';

// Telegram: har message sabhi chat id par jaata hai. TG_CHAT_ID me comma laga ke 2 id likh sakte hain (123,456), ya TG_CHAT_ID2 alag secret me daal sakte hain.
async function tg(env, text) {
  const ids = [...new Set(String(env.TG_CHAT_ID || '').split(',').concat(String(env.TG_CHAT_ID2 || '').split(',')).map((x) => x.trim()).filter(Boolean))];
  if (!env.TG_TOKEN || !ids.length) return;
  await Promise.all(ids.map((id) => fetch('https://api.telegram.org/bot' + env.TG_TOKEN + '/sendMessage', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ chat_id: id, text }),
  }).catch(() => {})));
}

// Fees record. Har payment ek ya zyada "cycle" (fees ka mahina) me jaati hai:
//  - pehle purana baaki (oldest first), phir naya mahina. Jitna diya utna hi record hota hai (partial chalta hai).
//  - kind: 'm1' = naya 1 mahina (payment date se 1 mahina), 'm2' = late hone par pichhla + naya mahina, 'bal' = sirf pichhla baaki.
//  - refund credit naye mahine ki fees me se kat jata hai.
async function openBal(env, bookingId) {
  return (await env.DB.prepare('SELECT c.id,c.start,c.till,c.label,c.due,c.due-COALESCE((SELECT SUM(a.amount) FROM pay_alloc a WHERE a.cycle_id=c.id),0) AS bal FROM cycles c WHERE c.booking_id=? ORDER BY c.start,c.id').bind(bookingId).all()).results.filter((c) => c.bal > 0);
}
async function addPayment(env, bk, amount, mode, paidOn, kind) {
  kind = kind === 'bal' ? 'bal' : kind === 'm2' ? 'm2' : 'm1';
  const on = isoOk(paidOn) && paidOn <= istDate(0) ? paidOn : istDate(0);
  const f = await env.DB.prepare('SELECT * FROM bookings WHERE id=?').bind(bk.id).first();
  if (!f) return { error: 'Booking nahi mili', code: 404 };
  const paidTill = f.paid_till || null, credit = Math.max(0, +f.credit || 0), slots = f.slots;
  const old = await openBal(env, f.id), oldSum = old.reduce((t, c) => t + c.bal, 0);
  const news = [];
  if (kind === 'bal') {
    if (!oldSum) return { error: 'Is student ka koi baaki nahi hai', code: 400 };
    if (amount > oldSum) return { error: 'Baaki sirf ₹' + oldSum + ' hai', code: 400 };
  } else {
    const base = !paidTill && f.offer && OFFER[slots] ? OFFER[slots] : PRICE[slots] || 400;
    if (kind === 'm2') {
      if (!(paidTill && paidTill < on)) return { error: '2 mahine tabhi chun sakte hain jab fees late ho', code: 400 };
      news.push({ start: paidTill, till: on, label: mname(paidTill), base: PRICE[slots] || 400, missed: 1 });
    }
    news.push({ start: on, till: addMonth(on), label: mname(on), base, missed: 0 });
  }
  let cu = 0;
  if (news.length && credit > 0) { const t = news[news.length - 1]; cu = Math.min(credit, t.base); t.due = t.base - cu; }
  news.forEach((n) => { if (n.due == null) n.due = n.base; });
  const vf = news.length ? news[news.length - 1].start : old[0].start, vt = news.length ? news[news.length - 1].till : old[old.length - 1].till;
  const r = await env.DB.prepare('INSERT INTO payments(booking_id,seat,name,phone,slots,amount,mode,paid_on,valid_from,valid_till,rk,credit_used) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
    .bind(f.id, f.seat, f.name, f.phone, slots, amount, mode === 'upi' ? 'upi' : 'cash', on, vf, vt, rkey(), cu).run();
  const pid = r.meta.last_row_id;
  let left = amount; const al = [];
  for (const c of old) { const x = Math.min(left, c.bal); if (x > 0) { al.push([c.id, x]); left -= x; } }
  let lastId = null;
  for (const n of news) {
    const cr = await env.DB.prepare('INSERT INTO cycles(booking_id,start,till,label,base,due,pay_id,missed) VALUES(?,?,?,?,?,?,?,?)').bind(f.id, n.start, n.till, n.label, n.base, n.due, pid, n.missed).run();
    n.id = cr.meta.last_row_id; lastId = n.id;
    const x = Math.min(left, n.due); if (x > 0) { al.push([n.id, x]); left -= x; }
  }
  if (left > 0 && lastId) { // jitna due tha usse zyada mila: us mahine ki fees utni maan lete hain
    await env.DB.prepare('UPDATE cycles SET due=due+? WHERE id=?').bind(left, lastId).run();
    const e = al.find((q) => q[0] === lastId); if (e) e[1] += left; else al.push([lastId, left]);
  }
  for (const [cid, x] of al) await env.DB.prepare('INSERT INTO pay_alloc(payment_id,cycle_id,amount) VALUES(?,?,?)').bind(pid, cid, x).run();
  const till = news.length ? news[news.length - 1].till : paidTill;
  if (news.length) await env.DB.prepare('UPDATE bookings SET paid_till=?,credit=? WHERE id=?').bind(till, credit - cu, f.id).run();
  return { till, pay_id: pid };
}
const rkey = () => crypto.randomUUID().replace(/-/g, '').slice(0, 20);
// Receipt ka data hamesha database se aata hai, isliye nakli / undo ki hui receipt verify nahi hoti.
async function rdata(env, x, key) {
  const d = { no: 'SPL-' + x.paid_on.slice(0, 4) + '-' + String(x.id).padStart(4, '0'), key, name: x.name, seat: x.seat, plan: label(x.slots), amount: x.amount,
    mode: x.mode === 'upi' ? 'UPI' : 'Cash', on: x.paid_on, from: x.valid_from, till: x.valid_till, phone: x.phone };
  const cy = (await env.DB.prepare('SELECT DISTINCT c.id,c.label,c.due,c.start FROM pay_alloc a JOIN cycles c ON c.id=a.cycle_id WHERE a.payment_id=? ORDER BY c.start,c.id').bind(x.id).all()).results;
  if (!cy.length) return { ...d, months: mname(x.valid_from || x.paid_on), due: x.amount, paid: x.amount, bal: 0, hist: [[x.paid_on, x.amount]] };
  const ids = cy.map((c) => +c.id).join(',');
  const hs = (await env.DB.prepare('SELECT p.paid_on d, SUM(a.amount) s FROM pay_alloc a JOIN payments p ON p.id=a.payment_id WHERE a.cycle_id IN (' + ids + ') AND p.id<=? GROUP BY p.id ORDER BY p.id').bind(x.id).all()).results;
  const due = cy.reduce((t, c) => t + c.due, 0), paid = hs.reduce((t, h) => t + h.s, 0);
  return { ...d, months: cy.map((c) => c.label).join(', '), due, paid, bal: Math.max(0, due - paid), hist: hs.map((h) => [h.d, h.s]) };
}
// Absent refund: sirf 12 ghante (max 5 din) aur 24 ghante (max 7 din). Paisa wapas nahi, agle mahine ki fees me se katta hai.
// Refund lene ke baad agle 2 mahine nahi. Isse zyada din absent to koi refund nahi.
async function refundList(env, today) {
  const rows = (await env.DB.prepare("SELECT c.id cid,c.start,c.till,c.base,c.due,b.seat,b.name,b.slots,b.ref_on,(SELECT COALESCE(SUM(a.amount),0) FROM pay_alloc a WHERE a.cycle_id=c.id) paid,MAX(COALESCE(c.abs_n,0),(SELECT COUNT(*) FROM absences x WHERE x.seat=b.seat AND x.date>=c.start AND x.date<c.till)) n FROM cycles c JOIN bookings b ON b.id=c.booking_id WHERE b.status='confirmed' AND (b.slots&3)=3 AND c.refunded=0 AND c.missed=0 AND c.till<=? AND c.till>=? ORDER BY c.till DESC").bind(today, addDays(today, -60)).all()).results;
  return rows.filter((r) => r.n > 0).map((r) => {
    const max = r.slots === 7 ? 7 : 5, cool = r.ref_on ? addMonth(addMonth(r.ref_on)) : null;
    const st = r.n > max ? 'over' : today > addDays(r.till, 5) ? 'exp' : cool && today < cool ? 'cool' : r.paid < r.due ? 'unpaid' : 'ok';
    return { ...r, max, cool, st, amount: Math.round((r.base * r.n) / 30) };
  });
}
const amt = (v) => { const n = Math.round(+v); return n > 0 && n <= 50000 ? n : 0; };

async function book(b, env, ctx, admin) {
  const plan = b.plan === '24h' ? '24h' : b.plan === '12h' ? '12h' : '6h';
  const seat = +b.seat, slot = +b.slot;
  const name = String(b.name || '').trim().slice(0, 60), phone = ph(b.phone), address = String(b.address || '').trim().slice(0, 150);
  if (!(seat >= 1 && seat <= TOTAL)) return J({ error: 'Seat number galat hai' }, 400);
  if (plan === '6h' && !(slot >= 0 && slot <= 1)) return J({ error: 'Time slot chuniye' }, 400);
  if (name.length < 2) return J({ error: 'Naam likhiye' }, 400);
  if (!/^[6-9]\d{9}$/.test(phone)) return J({ error: 'Sahi 10 digit number likhiye' }, 400);
  if (!admin && address.length < 5) return J({ error: 'Poora address likhiye (gaon / mohalla)' }, 400);
  const m = plan === '24h' ? 7 : plan === '12h' ? 3 : 1 << slot;
  const hit = await env.DB.prepare('SELECT 1 FROM bookings WHERE seat=? AND (slots&?)!=0 AND ' + ACTIVE).bind(seat, m).first();
  if (hit) return J({ error: 'Ye seat is time pe pehle se booked hai' }, 409);
  // naya student? (is number se pehle kabhi confirmed booking ya payment nahi hui) -> pehle mahine ka offer
  const old = await env.DB.prepare("SELECT 1 FROM bookings WHERE phone=? AND status='confirmed' UNION ALL SELECT 1 FROM payments WHERE phone=? LIMIT 1").bind(phone, phone).first();
  const offer = !old && OFFER[m] !== PRICE[m] ? 1 : 0; // offer sirf 24h plan par
  const r = await env.DB.prepare('INSERT INTO bookings(seat,slots,name,phone,status,address,offer) VALUES(?,?,?,?,?,?,?)')
    .bind(seat, m, name, phone, admin ? 'confirmed' : 'pending', address, offer).run();
  let paid = null;
  if (admin) {
    const a = amt(b.amount);
    if (a) {
      let id = r && r.meta && r.meta.last_row_id;
      if (!id) id = (await env.DB.prepare('SELECT id FROM bookings WHERE seat=? AND slots=? AND phone=? ORDER BY id DESC LIMIT 1').bind(seat, m, phone).first()).id;
      paid = await addPayment(env, { id }, a, b.mode, b.paid_on, 'm1');
    }
  } else ctx.waitUntil(tg(env, '🪑 Naya seat request\nSeat ' + seat + ' · ' + label(m) + ' · ₹' + (offer ? OFFER[m] : PRICE[m]) +
    (offer ? ' (New join offer, pehla mahina)' : '') +
    '\nNaam: ' + name + '\nPhone: ' + phone + '\nAddress: ' + address + '\n\nAdmin portal me confirm kijiye.'));
  return J({ ok: true, ...paid });
}

// Absent: sirf confirmed 12 ghante / 24 ghante wale students. Naam + seat number match hona chahiye.
// Roz safai: absent record 1 mahine baad, payment history (receipt) 6 mahine baad apne aap delete.
// Jis mahine ki fees ka kuch paisa abhi baaki hai (due), uska record delete nahi hota.
const subMonths = (iso, n) => { const [y, m, d] = iso.split('-').map(Number), t = new Date(Date.UTC(y, m - 1 - n, 1)), last = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate(); return new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), Math.min(d, last))).toISOString().slice(0, 10); };
async function cleanup(env) {
  await ensure(env);
  const today = istDate(0), absCut = addDays(today, -31), payCut = subMonths(today, 6);
  await env.DB.prepare('DELETE FROM absences WHERE date<?').bind(absCut).run();
  // pehle poori tarah chukaye hue purane mahine hatao, phir unke bachhe hue allocs, phir purani payments
  await env.DB.prepare('DELETE FROM cycles WHERE till<? AND COALESCE((SELECT SUM(a.amount) FROM pay_alloc a WHERE a.cycle_id=cycles.id),0)>=due').bind(payCut).run();
  await env.DB.prepare('DELETE FROM pay_alloc WHERE cycle_id NOT IN (SELECT id FROM cycles)').run();
  await env.DB.prepare('DELETE FROM payments WHERE paid_on<? AND id NOT IN (SELECT payment_id FROM pay_alloc)').bind(payCut).run();
}
async function absent(b, env, ctx) {
  const seat = +b.seat, off = +b.day === 1 ? 1 : 0, name = String(b.name || '').trim().slice(0, 60);
  if (!(seat >= 1 && seat <= TOTAL)) return J({ error: 'Seat number galat hai' }, 400);
  if (name.length < 2) return J({ error: 'Apna naam likhiye' }, 400);
  const rows = (await env.DB.prepare("SELECT id,name,slots FROM bookings WHERE seat=? AND status='confirmed'").bind(seat).all()).results;
  if (!rows.length) {
    const pn = await env.DB.prepare("SELECT 1 FROM bookings WHERE seat=? AND status='pending' AND created_at>unixepoch()-86400").bind(seat).first();
    return J({ error: pn ? 'Is seat ki booking abhi confirm nahi hui. Owner se baat kijiye.' : 'Is seat par koi booking nahi mili. Seat number check kijiye.' }, 404);
  }
  const el = rows.filter((r) => (r.slots & 3) === 3);
  if (!el.length) return J({ error: 'Absent option sirf 12 ghante aur 24 ghante wale students ke liye hai.' }, 403);
  const hit = el.find((r) => same(r.name, name));
  if (!hit) return J({ error: 'Seat number aur naam match nahi hua. Booking me jo naam diya tha wahi likhiye.' }, 404);
  const date = istDate(off);
  const dup = await env.DB.prepare('SELECT 1 FROM absences WHERE seat=? AND date=?').bind(seat, date).first();
  if (dup) return J({ error: 'Is seat ka absent ' + dlabel(date, off) + ' ke liye pehle se mark hai' }, 409);
  await env.DB.prepare('INSERT INTO absences(seat,name,slots,date) VALUES(?,?,?,?)').bind(seat, hit.name, hit.slots, date).run();
  await env.DB.prepare("UPDATE cycles SET abs_n=COALESCE(abs_n,0)+1 WHERE id=(SELECT c.id FROM cycles c WHERE c.booking_id=? AND c.missed=0 AND c.start<=? AND c.till>? ORDER BY c.id DESC LIMIT 1)").bind(hit.id, date, date).run();
  ctx.waitUntil(tg(env, '🚫 Seat ' + seat + ' absent hai\nNaam: ' + hit.name + '\nTiming: ' + label(hit.slots) + '\nDin: ' + dlabel(date, off)));
  return J({ ok: true, seat, date: dlabel(date, off) });
}

// Complaint sirf admission wale student ki: registered mobile + naam dono match hone chahiye.
async function complaint(b, env, ctx) {
  const msg = String(b.message || '').trim().slice(0, 500), name = String(b.name || '').trim().slice(0, 60), phone = ph(b.phone);
  const cat = String(b.category || 'Other').slice(0, 20);
  if (msg.length < 5 || name.length < 2) return J({ error: 'Naam aur complaint likhiye' }, 400);
  const rows = (await env.DB.prepare("SELECT seat,name FROM bookings WHERE phone=? AND status='confirmed'").bind(phone).all()).results;
  const st = rows.find((r) => same(r.name, name));
  if (!st) return J({ error: 'Naam ya mobile number admission record se match nahi hua. Admission wala naam aur number likhiye.' }, 403);
  await env.DB.prepare('INSERT INTO complaints(name,phone,seat,category,message) VALUES(?,?,?,?,?)').bind(st.name, phone, st.seat, cat, msg).run();
  ctx.waitUntil(tg(env, '⚠️ Nayi complaint (' + cat + ')\nNaam: ' + st.name + '\nPhone: ' + phone + '\nSeat: ' + st.seat + '\n' + msg));
  return J({ ok: true });
}

// Mahina poora hone ka WhatsApp message (student ke register number par).
// {n} ki jagah student ka naam lagta hai. Meta template me bhi yahi text daalna hai ({{1}} = naam).
const FEE_T = '🌸 नमस्ते {n} जी!\nआपका Success Path Library में एक महीना पूरा हो गया है। कृपया 7 दिनों के अंदर अपनी लाइब्रेरी फीस जमा कर दें, ताकि आपकी सीट owner की निगरानी में भी और वेबसाइट पर भी कन्फर्म रहे।\nअगर इस महीने किसी कारणवश फीस जमा करना संभव नहीं है, तो कृपया owner को सूचित करें। ऐसी स्थिति में अगले महीने आपको पिछले महीने और इस महीने, दोनों की फीस एक साथ जमा करनी होगी। आपकी सीट सुरक्षित रखी जाएगी।\n⚠️ ध्यान दें: अगर आप 7 दिनों के अंदर न फीस जमा करते हैं और न ही owner को सूचित करते हैं, तो आपकी सीट owner द्वारा वेबसाइट पर खाली की जा सकती है। इसके बाद सीट किसी अन्य सदस्य को दी जा सकती है।\nकृपया समय पर फीस जमा करें।\nधन्यवाद! 🙏\nTeam Success Path Library';
const feeMsg = (n) => FEE_T.replace('{n}', n);

// WhatsApp Business Cloud API se seedha bhejna (secrets: WA_TOKEN, WA_PHONE_ID; optional WA_TEMPLATE, WA_LANG). Secrets na hon to null.
async function waSend(env, bk) {
  if (!env.WA_TOKEN || !env.WA_PHONE_ID) return null;
  try {
    const r = await fetch('https://graph.facebook.com/v21.0/' + env.WA_PHONE_ID + '/messages', {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + env.WA_TOKEN },
      body: JSON.stringify({ messaging_product: 'whatsapp', to: '91' + bk.phone, type: 'template',
        template: { name: env.WA_TEMPLATE || 'fees_reminder', language: { code: env.WA_LANG || 'hi' },
          components: [{ type: 'body', parameters: [{ type: 'text', text: String(bk.name || 'Student').replace(/\s+/g, ' ').slice(0, 60) }] }] } }),
    });
    return r.ok;
  } catch (e) { return false; }
}

// Roz subah: mahina poora hone ke agle din message. 7 din baad bina fees / bina soochna ke seat apne aap khali nahi hoti: owner ko Telegram par yaad aata hai, seat admin khud hatata hai.
async function monthly(env) {
  await ensure(env);
  const today = istDate(0);
  const rows = (await env.DB.prepare("SELECT id,seat,name,phone,paid_till,wa_for,wa_at,inf_for,ex_for FROM bookings WHERE status='confirmed' AND paid_till IS NOT NULL AND paid_till<?").bind(today).all()).results;
  const sent = [], manual = [], failed = [], freed = [];
  for (const r of rows) {
    if (r.wa_for !== r.paid_till) {
      const ok = await waSend(env, r);
      if (ok === true) { sent.push(r); await env.DB.prepare('UPDATE bookings SET wa_for=?,wa_at=? WHERE id=?').bind(r.paid_till, today, r.id).run(); }
      else if (ok === false) failed.push(r);
      else { manual.push(r); await env.DB.prepare('UPDATE bookings SET wa_for=?,wa_at=? WHERE id=?').bind(r.paid_till, today, r.id).run(); }
    } else if (r.inf_for !== r.paid_till && r.ex_for !== r.paid_till && r.wa_at && today >= addDays(r.wa_at, 7)) {
      await env.DB.prepare('UPDATE bookings SET ex_for=? WHERE id=?').bind(r.paid_till, r.id).run();
      freed.push(r);
    }
  }
  const L = (a) => a.map((r) => '• Seat ' + r.seat + ' ' + r.name).join('\n');
  let t = '';
  if (sent.length) t += '\n\n📩 WhatsApp message gaya:\n' + L(sent);
  if (manual.length) {
    t += '\n\n📩 In students ko message bhejna hai (link dabaiye, WhatsApp khulega, bas Send dabaiye):';
    for (const r of manual) t += '\n• Seat ' + r.seat + ' ' + r.name + (env.SITE_URL ? '\n  ' + env.SITE_URL.replace(/\/$/, '') + '/w/' + r.id + '.' + (await sign(env, 'w' + r.id)) : ' (' + r.phone + ')');
    if (!env.SITE_URL) t += '\n\n(Tip: SITE_URL secret daal denge to yahan seedha WhatsApp link aayega)';
  }
  if (failed.length) t += '\n\n⚠️ Message nahi ja paya (kal dobara koshish hogi):\n' + L(failed);
  if (freed.length) t += '\n\n⏰ 7 din ho gaye, na fees aayi na owner ko soochna mili. Seat hatani hai ya nahi, admin me dekh kar aap tay kijiye:\n' + L(freed);
  if (t) await tg(env, '📅 Monthly fees check (' + dmy(today) + ')' + t);
}

// Roz subah Telegram pe: kiski fees due hai / 3 din me due hogi
async function dailyDue(env) {
  await ensure(env);
  const today = istDate(0);
  const rows = (await env.DB.prepare("SELECT seat,name,paid_till FROM bookings WHERE status='confirmed' AND seat<=? AND paid_till IS NOT NULL AND paid_till<=? ORDER BY paid_till").bind(PUBLIC, addDays(today, 3)).all()).results;
  if (!rows.length) return;
  const late = rows.filter((r) => r.paid_till < today), soon = rows.filter((r) => r.paid_till >= today);
  let t = '💰 Fees reminder (' + dmy(today) + ')';
  if (late.length) t += '\n\nDue ho chuki:\n' + late.map((r) => '• Seat ' + r.seat + ' ' + r.name + ' – ' + days(today, r.paid_till) + ' din late').join('\n');
  if (soon.length) t += '\n\nJaldi due:\n' + soon.map((r) => '• Seat ' + r.seat + ' ' + r.name + ' – ' + (r.paid_till === today ? 'aaj last din' : days(r.paid_till, today) + ' din me (' + dmy(r.paid_till) + ')')).join('\n');
  await tg(env, t);
}

export default {
  async scheduled(ev, env, ctx) { ctx.waitUntil(dailyDue(env).catch(() => {}).then(() => monthly(env)).catch(() => {}).then(() => cleanup(env)).catch(() => {})); },
  async fetch(req, env, ctx) {
    const p = new URL(req.url).pathname, post = req.method === 'POST';
    if (p === '/') {
      const res = H(HOME.replace(/__O__/g, new URL(req.url).origin));
      if (env.ADMIN_TOKEN && !(await devId(req, env))) {
        const id = crypto.randomUUID();
        res.headers.append('set-cookie', 'dev=' + id + '.' + (await sign(env, 'dev.' + id)) + '; Path=/; Max-Age=' + YEAR + '; HttpOnly; Secure; SameSite=Lax');
      }
      return res;
    }
    if (p.startsWith('/w/') && env.ADMIN_TOKEN) {
      const m = /^\/w\/(\d+)\.([0-9a-f]{64})$/.exec(p);
      if (m && m[2] === (await sign(env, 'w' + m[1]))) {
        const bk = await env.DB.prepare("SELECT name,phone FROM bookings WHERE id=? AND status='confirmed'").bind(+m[1]).first();
        if (bk) return Response.redirect('https://wa.me/91' + bk.phone + '?text=' + encodeURIComponent(feeMsg(bk.name)), 302);
      }
      return new Response('Link galat hai', { status: 404 });
    }
    if (p === '/admin') return H(ADMIN);
    try {
      if (p.startsWith('/r/')) {
        await ensure(env);
        const key = p.slice(3);
        const x = /^[0-9a-f]{20}$/.test(key) ? await env.DB.prepare('SELECT * FROM payments WHERE rk=?').bind(key).first() : null;
        const d = x ? await rdata(env, x, key) : null;
        if (d) d.phone = '******' + String(d.phone).slice(-4);
        const res = H(RPAGE.replace('__D__', () => JSON.stringify(d).replace(/</g, '\\u003c')));
        res.headers.set('cache-control', 'no-store');
        res.headers.set('x-robots-tag', 'noindex');
        return res;
      }
      if (p.startsWith('/api/')) await ensure(env);
      if (p === '/api/seats') return J((await env.DB.prepare('SELECT seat,slots,status FROM bookings WHERE ' + ACTIVE).all()).results);
      if (post && (p === '/api/book' || p === '/api/absent' || p === '/api/complaint')) {
        if (!(await hasCookie(req, env))) {
          const id = await devId(req, env), key = id ? 'd:' + id : ipKey(req);
          if (await hit(env, key)) return blocked(id && id.slice(0, 4));
          if (await hit(env, 'n:' + ipKey(req), NET_LIMIT)) return blocked();
        }
        if (p === '/api/book') return book(await req.json(), env, ctx, false);
        if (p === '/api/absent') return absent(await req.json(), env, ctx);
        return complaint(await req.json(), env, ctx);
      }
      if (post && p === '/api/admin/logout') {
        const r = J({ ok: true });
        r.headers.set('set-cookie', cookie('', 0));
        return r;
      }
      if (p.startsWith('/api/admin/')) {
        const t = req.headers.get('x-admin-token'), saved = await hasCookie(req, env);
        if (!saved) {
          const key = 'a:' + ipKey(req);
          const lock = await env.DB.prepare('SELECT 1 FROM hits WHERE ip=? AND until>unixepoch()').bind(key).first();
          if (lock) return blocked();
          if (!env.ADMIN_TOKEN || t !== env.ADMIN_TOKEN) {
            if (t && (await hit(env, key))) return blocked();
            return J({ error: t ? 'Token galat hai' : 'Login kijiye' }, 401);
          }
          await env.DB.prepare('DELETE FROM hits WHERE ip=?').bind(key).run();
        }
        if (p === '/api/admin/data') {
          const today = istDate(0);
          const res = J({
            today,
            blocked: (await env.DB.prepare('SELECT ip,until FROM hits WHERE until>unixepoch() ORDER BY until DESC LIMIT 100').all()).results,
            bookings: (await env.DB.prepare('SELECT b.*,COALESCE((SELECT SUM(c.due) FROM cycles c WHERE c.booking_id=b.id),0)-COALESCE((SELECT SUM(a.amount) FROM pay_alloc a JOIN cycles c ON c.id=a.cycle_id WHERE c.booking_id=b.id),0) AS bal FROM bookings b WHERE ' + ACTIVE.replace(/status/g, 'b.status').replace(/created_at/g, 'b.created_at') + ' ORDER BY b.seat').all()).results,
            refunds: await refundList(env, today),
            complaints: (await env.DB.prepare("SELECT * FROM complaints ORDER BY (status='open') DESC, id DESC LIMIT 50").all()).results,
            absences: (await env.DB.prepare('SELECT * FROM absences WHERE date>=? ORDER BY date DESC, id DESC LIMIT 400').bind(addDays(today, -31)).all()).results,
            payments: (await env.DB.prepare('SELECT p.*,(SELECT group_concat(c.label,\', \') FROM pay_alloc a JOIN cycles c ON c.id=a.cycle_id WHERE a.payment_id=p.id) AS months FROM payments p ORDER BY p.id DESC LIMIT 500').all()).results,
            stats: (await env.DB.prepare('SELECT mode, SUM(amount) s, COUNT(*) c FROM payments WHERE paid_on>=? GROUP BY mode').bind(today.slice(0, 7) + '-01').all()).results,
          });
          const exp = Math.floor(Date.now() / 1000) + YEAR;
          res.headers.set('set-cookie', cookie(exp + '.' + (await sign(env, exp)), YEAR));
          return res;
        }
        const b = post ? await req.json() : {};
        if (post && p === '/api/admin/unblock') await env.DB.prepare('DELETE FROM hits WHERE ip=?').bind(String(b.ip || '')).run();
        if (post && p === '/api/admin/book') return book(b, env, ctx, true);
        if (post && p === '/api/admin/confirm') {
          const bk = await env.DB.prepare('SELECT * FROM bookings WHERE id=?').bind(+b.id).first();
          if (!bk) return J({ error: 'Booking nahi mili' }, 404);
          await env.DB.prepare("UPDATE bookings SET status='confirmed' WHERE id=?").bind(bk.id).run();
          const a = amt(b.amount);
          if (!a) return J({ ok: true });
          const pr = await addPayment(env, bk, a, b.mode, b.paid_on, 'm1');
          return pr.error ? J({ error: pr.error }, pr.code || 400) : J({ ok: true, ...pr });
        }
        if (post && p === '/api/admin/pay') {
          const bk = await env.DB.prepare("SELECT * FROM bookings WHERE id=? AND status='confirmed'").bind(+b.id).first();
          if (!bk) return J({ error: 'Booking nahi mili' }, 404);
          const a = amt(b.amount);
          if (!a) return J({ error: 'Sahi rupaye likhiye' }, 400);
          const pr = await addPayment(env, bk, a, b.mode, b.paid_on, b.kind);
          return pr.error ? J({ error: pr.error }, pr.code || 400) : J({ ok: true, ...pr });
        }
        if (post && p === '/api/admin/receipt') {
          const x = await env.DB.prepare('SELECT * FROM payments WHERE id=?').bind(+b.id).first();
          if (!x) return J({ error: 'Payment nahi mili' }, 404);
          let key = x.rk;
          if (!key) { key = rkey(); await env.DB.prepare('UPDATE payments SET rk=? WHERE id=?').bind(key, x.id).run(); }
          return J(await rdata(env, x, key));
        }
        if (post && p === '/api/admin/duereceipt') { // is mahine ki fees jama nahi hui: proof ke liye due receipt (database me kuch nahi badalta)
          const f = await env.DB.prepare("SELECT * FROM bookings WHERE id=? AND status='confirmed'").bind(+b.id).first();
          if (!f) return J({ error: 'Booking nahi mili' }, 404);
          const today = isoOk(b.on) ? b.on : istDate(0);
          if (f.paid_till && f.paid_till >= today) return J({ error: 'Is student ki fees abhi due nahi hai' }, 400);
          const bal = (await openBal(env, f.id)).reduce((t, c) => t + Math.max(0, c.bal), 0), cr = Math.max(0, +f.credit || 0);
          const base = !f.paid_till && f.offer && OFFER[f.slots] ? OFFER[f.slots] : PRICE[f.slots] || 400, from = f.paid_till || today;
          const amount = bal + base - Math.min(cr, base);
          return J({ isdue: 1, no: 'DUE-' + today.replace(/-/g, '') + '-' + String(f.id).padStart(4, '0'), name: f.name, seat: f.seat, plan: label(f.slots), phone: f.phone, amount,
            on: today, from, till: addMonth(from), months: mname(from) + (bal ? ' + pichhla baaki' : ''), mode: '', bal });
        }
        if (post && p === '/api/admin/undopay') {
          const pay = await env.DB.prepare('SELECT * FROM payments WHERE id=?').bind(+b.id).first();
          if (!pay) return J({ error: 'Payment nahi mili' }, 404);
          const last = await env.DB.prepare('SELECT MAX(id) m FROM payments WHERE booking_id=?').bind(pay.booking_id).first();
          if (last.m !== pay.id) return J({ error: 'Sirf aakhri payment undo ho sakti hai' }, 400);
          await env.DB.prepare('DELETE FROM pay_alloc WHERE payment_id=?').bind(pay.id).run();
          await env.DB.prepare('DELETE FROM cycles WHERE pay_id=?').bind(pay.id).run();
          await env.DB.prepare('DELETE FROM payments WHERE id=?').bind(pay.id).run();
          const t2 = await env.DB.prepare('SELECT MAX(valid_till) t FROM payments WHERE booking_id=?').bind(pay.booking_id).first();
          await env.DB.prepare('UPDATE bookings SET paid_till=?,credit=COALESCE(credit,0)+? WHERE id=?').bind((t2 && t2.t) || null, +pay.credit_used || 0, pay.booking_id).run();
          return J({ ok: true });
        }
        if (post && p === '/api/admin/refund') {
          const r = (await refundList(env, istDate(0))).find((q) => q.cid === +b.id);
          if (!r || r.st !== 'ok') return J({ error: 'Is student ko abhi refund nahi mil sakta' }, 400);
          await env.DB.prepare('UPDATE bookings SET credit=COALESCE(credit,0)+?,ref_on=? WHERE id=(SELECT booking_id FROM cycles WHERE id=?)').bind(r.amount, istDate(0), r.cid).run();
          await env.DB.prepare('UPDATE cycles SET refunded=1 WHERE id=?').bind(r.cid).run();
          ctx.waitUntil(tg(env, '💸 Refund credit laga\nSeat ' + r.seat + ' ' + r.name + '\n' + r.n + ' din absent · ₹' + r.amount + ' agli fees me se katega'));
          return J({ ok: true });
        }
        if (post && p === '/api/admin/remindtest') { // sirf test: ek seat ka reminder link Telegram par bhejta hai, database nahi badalta
          const bk = await env.DB.prepare("SELECT id,seat,name,phone FROM bookings WHERE id=? AND status='confirmed'").bind(+b.id).first();
          if (!bk) return J({ error: 'Booking nahi mili' }, 404);
          if (!env.SITE_URL) return J({ error: 'SITE_URL secret daaliye' }, 400);
          await tg(env, '🧪 TEST reminder\nSeat ' + bk.seat + ' ' + bk.name + '\n' + env.SITE_URL.replace(/\/$/, '') + '/w/' + bk.id + '.' + (await sign(env, 'w' + bk.id)));
          return J({ ok: true });
        }
        if (post && p === '/api/admin/inform') await env.DB.prepare('UPDATE bookings SET inf_for=CASE WHEN inf_for=paid_till THEN NULL ELSE paid_till END WHERE id=?').bind(+b.id).run();
        if (post && p === '/api/admin/free') await env.DB.prepare('DELETE FROM bookings WHERE id=?').bind(+b.id).run();
        if (post && p === '/api/admin/resolve') await env.DB.prepare("UPDATE complaints SET status='resolved' WHERE id=?").bind(+b.id).run();
        return J({ ok: true });
      }
    } catch (e) { return J({ error: 'Server error' }, 500); }
    return new Response('Not found', { status: 404 });
  },
};

// ---------- UI (shared styles, icons, pages) ----------
const IC = (p) => '<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + p + '</svg>';
const I = {
  phone: IC('<path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z"/>'),
  pin: IC('<path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"/><circle cx="12" cy="10" r="3"/>'),
  moon: IC('<path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/>'),
  sun: IC('<circle cx="12" cy="12" r="5"/><path d="M12 1v2M12 21v2M4.22 4.22l1.42 1.42M18.36 18.36l1.42 1.42M1 12h2M21 12h2M4.22 19.78l1.42-1.42M18.36 5.64l1.42-1.42"/>'),
  chat: IC('<path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/>'),
  wind: IC('<path d="M9.59 4.59A2 2 0 1 1 11 8H2m10.59 11.41A2 2 0 1 0 14 16H2m15.73-8.27A2.5 2.5 0 1 1 19.5 12H2"/>'),
  zap: IC('<polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/>'),
  mute: IC('<polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="23" y1="9" x2="17" y2="15"/><line x1="17" y1="9" x2="23" y2="15"/>'),
  clock: IC('<circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>'),
  sparkle: IC('<path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z"/>'),
  arrow: IC('<path d="M5 12h14M12 5l7 7-7 7"/>'),
  seat: IC('<path d="M5 11V7a3 3 0 0 1 3-3h8a3 3 0 0 1 3 3v4"/><path d="M3 11a2 2 0 0 1 2 2v3h14v-3a2 2 0 1 1 4 0v5H1v-5a2 2 0 0 1 2-2z" transform="translate(0 -1)"/><path d="M5 20v2M19 20v2"/>'),
  logout: IC('<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9"/>'),
  alert: IC('<path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/>'),
  wifi: IC('<path d="M5 12.55a11 11 0 0 1 14.08 0"/><path d="M1.42 9a16 16 0 0 1 21.16 0"/><path d="M8.53 16.11a6 6 0 0 1 6.95 0"/><line x1="12" y1="20" x2="12.01" y2="20"/>'),
  park: IC('<rect x="3" y="3" width="18" height="18" rx="4"/><path d="M9 17V7h4a3 3 0 0 1 0 6H9"/>'),
  cctv: IC('<path d="M3 8l13-4 2 5-13 4z"/><path d="M16 4l2 5"/><path d="M10.5 12.2L12 16h4"/><path d="M16 16h4"/><path d="M20 16v4"/>'),
  heart: IC('<path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/>'),
};

const FONT = '<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin><link href="https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;500;600;700;800&display=swap" rel="stylesheet">';
const HEAD = '<meta name="theme-color" content="#0b2860"><link rel="icon" type="image/png" href="/favicon.png"><link rel="icon" href="/favicon.ico" sizes="any"><link rel="apple-touch-icon" href="/apple-touch-icon.png"><link rel="manifest" href="/manifest.webmanifest">' + FONT;

const CSS = `
:root{--bg:#f3f6fc;--cd:#fff;--tx:#0e1938;--mu:#5a6590;--ac:#0b2860;--ac2:#fff;--gold:#fbb117;--bd:#e1e7f5;--ok:#16a34a;--pt:#f59e0b;--no:#e11d48;--pu:#7c6ff0;--sh:0 18px 40px -22px rgba(11,40,96,.35);--ease:cubic-bezier(.2,.9,.3,1)}
[data-t=dark]{--bg:#070d1f;--cd:#0e1730;--tx:#eaf0ff;--mu:#93a0c8;--ac:#fbb117;--ac2:#0b1a40;--bd:#1d2a4e;--sh:0 18px 40px -22px #000}
*{box-sizing:border-box;margin:0;-webkit-tap-highlight-color:transparent}html{scroll-behavior:smooth;scroll-padding-top:76px}
body{font:16px/1.55 'Plus Jakarta Sans',system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:var(--bg);color:var(--tx);transition:background .4s,color .4s;overflow-x:hidden}
body.lock{overflow:hidden}
.w{max-width:1080px;margin:auto;padding:0 18px}
button,input,select,textarea{font:inherit;color:inherit}
a{color:inherit}.ic{width:1.15em;height:1.15em;flex:none}
.btn{position:relative;overflow:hidden;display:inline-flex;align-items:center;justify-content:center;gap:8px;background:var(--ac);color:var(--ac2);border:0;border-radius:14px;padding:13px 20px;font-weight:700;cursor:pointer;text-decoration:none;transition:transform .2s var(--ease),box-shadow .25s,opacity .2s;box-shadow:0 10px 22px -12px var(--ac)}
.btn:hover{transform:translateY(-2px);box-shadow:0 16px 28px -14px var(--ac)}.btn:active{transform:scale(.97)}
.btn.g{background:transparent;color:var(--tx);border:1.5px solid var(--bd);box-shadow:none}.btn.g:hover{border-color:var(--ac);color:var(--ac)}
.btn.gold{background:linear-gradient(135deg,#ffc94d,#fbb117);color:#0b2860;box-shadow:0 12px 26px -10px #fbb117aa}
.btn.wa{background:#16a34a;color:#fff;box-shadow:0 10px 22px -12px #16a34a}
.btn.sm{padding:8px 13px;font-size:.85rem;border-radius:11px}.btn.blk{width:100%}
.btn:disabled{opacity:.6;pointer-events:none}
.btn.ld:after{content:"";width:16px;height:16px;border-radius:50%;border:2.5px solid currentColor;border-right-color:transparent;animation:spin .7s linear infinite}
.rp{position:absolute;border-radius:50%;background:#fff6;transform:scale(0);animation:rip .6s ease-out forwards;pointer-events:none}
@keyframes rip{to{transform:scale(1);opacity:0}}@keyframes spin{to{transform:rotate(360deg)}}
.cd{background:var(--cd);border:1px solid var(--bd);border-radius:24px;padding:20px;box-shadow:var(--sh);transition:background .4s,border-color .4s,transform .3s var(--ease)}
label{display:block;font-size:.8rem;font-weight:600;color:var(--mu);margin-top:14px}
input,select,textarea{width:100%;padding:13px 14px;border-radius:13px;border:1.5px solid var(--bd);background:var(--bg);margin-top:6px;outline:0;transition:border-color .2s,box-shadow .2s,background .4s}
input:focus,select:focus,textarea:focus{border-color:var(--ac);box-shadow:0 0 0 4px color-mix(in srgb,var(--ac) 18%,transparent)}
input.bad{border-color:var(--no);animation:shake .35s}
@keyframes shake{25%{transform:translateX(-5px)}75%{transform:translateX(5px)}}
button:focus-visible,a:focus-visible{outline:2px solid var(--gold);outline-offset:3px}
h1,h2,h3{line-height:1.15;letter-spacing:-.02em}.mu{color:var(--mu)}
.rv{opacity:1}.js .rv{opacity:0;transform:translateY(26px);transition:opacity .8s var(--ease),transform .8s var(--ease);transition-delay:var(--rd,0s)}.js .rv.in{opacity:1;transform:none}
.err{color:var(--no);font-size:.88rem;min-height:1.3em;margin-top:10px;font-weight:500}
#toasts{position:fixed;left:0;right:0;bottom:22px;display:flex;flex-direction:column;align-items:center;gap:8px;z-index:200;pointer-events:none;padding:0 14px}
.toast{background:#0b2860;color:#fff;padding:12px 18px;border-radius:14px;font-weight:600;font-size:.92rem;box-shadow:0 16px 36px -12px #0008;animation:tin .45s var(--ease) both;display:flex;gap:8px;align-items:center}
.toast.bad{background:#be123c}.toast.out{animation:tout .35s forwards}
@keyframes tin{from{opacity:0;transform:translateY(20px) scale(.92)}}@keyframes tout{to{opacity:0;transform:translateY(10px)}}
@media(prefers-reduced-motion:reduce){*,*:before,*:after{animation-duration:.01ms!important;animation-iteration-count:1!important;transition-duration:.01ms!important;scroll-behavior:auto!important}}`;

// Receipt ki photo (canvas) – admin aur verify page dono isi ko use karte hain.
const DRAW = String.raw`function drawReceipt(d, logo, owner, url) {
  const c = document.createElement('canvas'), W = 1080, g = c.getContext('2d');
  const hist = (d.hist && d.hist.length ? d.hist : [[d.on, d.amount]]), part = (d.bal || 0) > 0 && !d.isdue, rows = d.isdue ? 0 : (hist.length > 1 || part) ? hist.length + 1 : 0, EX = rows * 50, Ht = 1500 + EX;
  c.width = W; c.height = Ht;
  const BG = '#050608', WHITE = '#ffffff', SOFT = '#d6dbe8', LABEL = '#aab3c7', LINE = '#2c313d';
  const SANS = 'system-ui, Roboto, Arial, sans-serif';
  const dt = (i) => i.split('-').reverse().join('/');
  const T = (t, x, y, size, color, weight, align, max, style) => { g.font = (style || 'normal') + ' ' + (weight || 400) + ' ' + size + 'px ' + SANS; g.fillStyle = color; g.textAlign = align || 'left'; if (max) g.fillText(t, x, y, max); else g.fillText(t, x, y); };
  const R = (x, y, w, h, r, fill, stroke, lw) => { g.beginPath(); g.moveTo(x + r, y); g.arcTo(x + w, y, x + w, y + h, r); g.arcTo(x + w, y + h, x, y + h, r); g.arcTo(x, y + h, x, y, r); g.arcTo(x, y, x + w, y, r); g.closePath(); if (fill) { g.fillStyle = fill; g.fill(); } if (stroke) { g.strokeStyle = stroke; g.lineWidth = lw || 2; g.stroke(); } };
  const words = (n) => {
    const a = ['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen'];
    const t = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];
    const two = (v) => (v < 20 ? a[v] : t[Math.floor(v / 10)] + (v % 10 ? ' ' + a[v % 10] : ''));
    return [n >= 1000 ? two(Math.floor(n / 1000)) + ' Thousand' : '', n % 1000 >= 100 ? a[Math.floor((n % 1000) / 100)] + ' Hundred' : '', two(n % 100)].filter(Boolean).join(' ');
  };
  g.fillStyle = BG; g.fillRect(0, 0, W, Ht);
  // upar ki rangeen lehar
  g.save(); g.beginPath(); g.rect(0, 0, W, 360); g.clip();
  const gr = g.createLinearGradient(0, 0, W, 0); gr.addColorStop(0, '#1d4ed8'); gr.addColorStop(0.35, '#3b82f6'); gr.addColorStop(0.62, '#f97316'); gr.addColorStop(1, '#fbbf24');
  g.fillStyle = gr; g.beginPath(); g.moveTo(0, 360); g.bezierCurveTo(0, 200, 160, 120, 330, 160); g.bezierCurveTo(520, 205, 560, 40, 740, 50); g.bezierCurveTo(900, 58, 1000, 150, W, 175); g.lineTo(W, 0); g.lineTo(0, 0); g.closePath(); g.fill();
  const fd = g.createLinearGradient(0, 0, 0, 360); fd.addColorStop(0, 'rgba(5,6,8,0.3)'); fd.addColorStop(0.5, 'rgba(5,6,8,0)'); fd.addColorStop(1, 'rgba(5,6,8,0)');
  g.fillStyle = fd; g.fillRect(0, 0, W, 360);
  g.strokeStyle = 'rgba(255,255,255,0.55)'; g.lineWidth = 3; g.beginPath(); g.moveTo(0, 360); g.bezierCurveTo(0, 200, 160, 120, 330, 160); g.bezierCurveTo(520, 205, 560, 40, 740, 50); g.bezierCurveTo(900, 58, 1000, 150, W, 175); g.stroke();
  g.restore();
  const fb = g.createLinearGradient(0, 300, 0, 420); fb.addColorStop(0, 'rgba(5,6,8,0)'); fb.addColorStop(1, BG); g.fillStyle = fb; g.fillRect(0, 300, W, 120);
  // logo + no
  g.beginPath(); g.arc(130, 440, 52, 0, 7); g.fillStyle = WHITE; g.fill();
  if (logo && logo.naturalWidth) { const k = Math.min(78 / logo.naturalWidth, 78 / logo.naturalHeight), w = logo.naturalWidth * k, h = logo.naturalHeight * k; g.drawImage(logo, 130 - w / 2, 440 - h / 2, w, h); }
  T('RECEIPT NO.', W - 80, 418, 20, LABEL, 700, 'right'); T(d.no, W - 80, 458, 32, WHITE, 800, 'right');
  T(d.isdue ? 'DUE RECEIPT' : 'FEE RECEIPT', 74, 620, 118, WHITE, 800, 'left', W - 140);
  // teen column
  const L = (k, x, y, al) => T(k, x, y, 20, LABEL, 700, al);
  L('FROM', 80, 720); T('The Success Path Library', 80, 766, 30, WHITE, 800, 'left', 330);
  T('Kothi Chowk, Belsand', 80, 806, 25, SOFT); T('Sitamarhi, Bihar', 80, 842, 25, SOFT); T('+91 90317 23800', 80, 878, 25, SOFT);
  L(d.isdue ? 'BILLED TO' : 'RECEIVED FROM', 440, 720); T(d.name, 440, 766, 30, WHITE, 800, 'left', 300);
  T('Mobile: ' + (d.phone || '-'), 440, 806, 25, SOFT); T('Seat no: ' + d.seat, 440, 842, 25, SOFT, 400, 'left', 300); T(d.plan, 440, 878, 25, SOFT, 400, 'left', 300);
  L(d.isdue ? 'ISSUED ON' : 'ISSUED', W - 80, 720, 'right'); T(dt(d.on), W - 80, 766, 30, WHITE, 800, 'right');
  L(d.isdue ? 'DUE SINCE' : 'VALID TILL', W - 80, 826, 'right'); T(dt(d.isdue ? d.from : d.till), W - 80, 872, 30, d.isdue ? '#f87171' : WHITE, 800, 'right');
  // table
  L('DESCRIPTION', 80, 968); L('VALID PERIOD', 540, 968); L('AMOUNT', W - 80, 968, 'right');
  g.fillStyle = LINE; g.fillRect(80, 988, W - 160, 2);
  T('Library fee', 80, 1034, 30, WHITE, 700, 'left', 450); T(d.months || '1 month', 80, 1066, 23, SOFT, 400, 'left', 440); T(dt(d.from) + ' - ' + dt(d.till), 540, 1046, 26, WHITE, 600, 'left', 320); T('₹' + (d.due || d.amount).toLocaleString('en-IN'), W - 80, 1046, 30, WHITE, 800, 'right');
  g.fillStyle = LINE; g.fillRect(80, 1078, W - 160, 2);
  if (rows) {
    let yy = 1126;
    hist.forEach((h) => { T('Payment received on ' + dt(h[0]), 80, yy, 25, SOFT); T('₹' + h[1].toLocaleString('en-IN'), W - 80, yy, 27, WHITE, 700, 'right'); yy += 50; });
    if (part) { T('Balance still due', 80, yy, 25, '#fbbf24', 700); T('₹' + d.bal.toLocaleString('en-IN'), W - 80, yy, 27, '#fbbf24', 800, 'right'); }
    else { T('Fully paid', 80, yy, 25, '#34d399', 700); T('₹' + (d.paid || d.amount).toLocaleString('en-IN'), W - 80, yy, 27, '#34d399', 800, 'right'); }
    g.fillStyle = LINE; g.fillRect(80, yy + 24, W - 160, 2);
  }
  g.save(); g.translate(0, EX);
  // total
  L('AMOUNT IN WORDS', 80, 1140); T('Rupees ' + words(d.amount) + ' only', 80, 1184, 27, WHITE, 600, 'left', 470);
  L(d.isdue ? 'AMOUNT DUE' : rows ? 'PAID NOW' : 'TOTAL PAID', W - 80, 1140, 'right'); T('₹' + d.amount.toLocaleString('en-IN'), W - 80, 1214, 72, WHITE, 800, 'right');
  g.fillStyle = LINE; g.fillRect(80, 1256, W - 160, 2);
  // payment
  L('PAYMENT DETAILS', 80, 1306); if (d.isdue) { T('Fees not received till ' + dt(d.on), 80, 1348, 27, WHITE, 600, 'left', 330); R(80, 1374, 150, 52, 26, null, '#f87171', 3); T('UNPAID', 155, 1411, 28, '#f87171', 800, 'center'); }
  else { T('Mode: ' + String(d.mode || '').toUpperCase(), 80, 1348, 27, WHITE, 600);
  R(80, 1374, part ? 190 : 130, 52, 26, null, part ? '#fbbf24' : '#34d399', 3); T(part ? 'PART PAID' : 'PAID', part ? 175 : 145, 1411, 28, part ? '#fbbf24' : '#34d399', 800, 'center'); }
  // QR
  if (window.qrcode && !d.isdue && url) {
    const q = window.qrcode(0, 'M'); q.addData(url); q.make();
    const n = q.getModuleCount(), z = Math.floor(128 / n), s = n * z, x0 = 440, y0 = 1288;
    R(x0 - 10, y0 - 10, s + 20, s + 20, 10, WHITE); g.fillStyle = '#000';
    for (let r = 0; r < n; r++) for (let k = 0; k < n; k++) if (q.isDark(r, k)) g.fillRect(x0 + k * z, y0 + r * z, z, z);
    T('Scan to verify', x0 + s / 2, y0 + s + 36, 20, LABEL, 600, 'center');
  }
  // sign
  T(owner, W - 80, 1360, 36, WHITE, 800, 'right', 330, 'italic');
  g.fillStyle = SOFT; g.fillRect(W - 380, 1376, 300, 2);
  T('Owner', W - 80, 1412, 22, LABEL, 600, 'right');
  T(d.isdue ? 'Computer generated due receipt  •  Payment pending' : 'Computer generated receipt  •  Verify: ' + url, W / 2, 1482, 18, LABEL, 500, 'center', W - 140);
  g.restore();
  return c;
}`;
const QRJS = '<script src="https://cdnjs.cloudflare.com/ajax/libs/qrcode-generator/1.4.4/qrcode.min.js" defer></script>';
const loadLogo = "const LOGO=new Image();LOGO.src='/logo-mark.png';const logoReady=new Promise(r=>{LOGO.onload=LOGO.onerror=r;setTimeout(r,1500)});";

const RPAGE = `<!doctype html><html lang="hi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>Receipt verify – The Success Path Library</title>${HEAD}${QRJS}
<style>body{margin:0;font:16px/1.5 system-ui,sans-serif;background:#f3f6fc;color:#0e1938;text-align:center;padding:16px}.s{max-width:520px;margin:0 auto 14px;padding:14px;border-radius:14px;font-weight:700;color:#fff;background:#16a34a}.s.no{background:#be123c}img{width:100%;max-width:520px;border-radius:14px;box-shadow:0 18px 40px -22px #0b286099}</style></head><body>
<div class="s" id="s">Check ho raha hai…</div><img id="im" alt="Fee receipt" hidden>
<script>const d=__D__;${loadLogo}
const s=document.getElementById('s');
if(!d){s.className='s no';s.textContent='Ye receipt valid nahi hai.'}
else addEventListener('load',async()=>{await logoReady;const im=document.getElementById('im');im.src=drawReceipt(d,LOGO,'${OWNER}',location.href).toDataURL('image/png');im.hidden=false;s.textContent='✓ Asli receipt · '+d.no+' · ₹'+d.amount+' · '+d.name});
${DRAW}
</script></body></html>`;

const HOME = `<!doctype html><html lang="hi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>The Success Path Library – Belsand, Sitamarhi</title>
<meta name="description" content="Seat dekhiye aur reserve kijiye – The Success Path Library, Kothi Chowk, Belsand, Sitamarhi. Shaant mahaul, padhai ke liye.">
<meta property="og:title" content="The Success Path Library"><meta property="og:description" content="Live seat availability aur online seat request – Kothi Chowk, Belsand."><meta property="og:image" content="__O__/og-image.png"><meta property="og:type" content="website">
${HEAD}

<script>document.documentElement.classList.add('js');try{document.documentElement.dataset.t=localStorage.t||(matchMedia('(prefers-color-scheme:dark)').matches?'dark':'light')}catch(e){}</script>
<script>try{if(sessionStorage.seen)document.documentElement.classList.add('ns');sessionStorage.seen=1}catch(e){}</script>
<noscript><style>#sp{display:none!important}</style></noscript>
<style>${CSS}
/* splash */
#sp{position:fixed;inset:0;z-index:100;display:grid;place-items:center;background:radial-gradient(circle at 50% 38%,#16398a 0,#0b2860 45%,#050f2b 100%);transition:opacity .7s ease,visibility .7s,transform .9s cubic-bezier(.7,0,.2,1)}
#sp.out{opacity:0;visibility:hidden;transform:scale(1.12)}
.sp-in{text-align:center;color:#fff;padding:20px}
.sp-w{position:relative;width:min(78vw,360px);margin:auto}
.sp-w:before,.sp-w:after{content:"";position:absolute;inset:-10px;border-radius:40px;border:2px solid #fbb11777;animation:ring 2.4s ease-out infinite}.sp-w:after{animation-delay:1.2s}
.sp-c{position:relative;overflow:hidden;background:#fff;border-radius:30px;padding:22px 20px 14px;box-shadow:0 40px 90px -25px #000c;animation:spin2 1s cubic-bezier(.2,1.3,.4,1) both}
.sp-c img{display:block;width:100%;height:auto}
.sp-c:after{content:"";position:absolute;top:0;bottom:0;width:40%;left:-60%;background:linear-gradient(100deg,transparent,#fbb11755,transparent);transform:skewX(-18deg);animation:shine 1.8s .7s ease-in-out infinite}
.sp-t{margin-top:30px;font-weight:700;letter-spacing:.04em;opacity:0;animation:fu .8s .6s forwards;font-size:.95rem;color:#ffe2a0}
.sp-b{width:190px;height:4px;border-radius:9px;background:#ffffff22;margin:18px auto 0;overflow:hidden;opacity:0;animation:fu .6s .5s forwards}
.sp-b i{display:block;height:100%;background:linear-gradient(90deg,#fbb117,#ffe08a);transform:translateX(-100%);animation:ldb 1.7s .5s cubic-bezier(.4,0,.2,1) forwards}
@keyframes spin2{from{opacity:0;transform:scale(.6) rotate(-6deg)}}@keyframes ring{from{transform:scale(.95);opacity:.9}to{transform:scale(1.28);opacity:0}}
@keyframes shine{to{left:130%}}@keyframes fu{from{opacity:0;transform:translateY(12px)}to{opacity:1;transform:none}}@keyframes ldb{to{transform:none}}
/* nav */
nav{position:sticky;top:0;z-index:20;transition:background .3s,box-shadow .3s,backdrop-filter .3s}
nav.sc{background:color-mix(in srgb,var(--bg) 80%,transparent);backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px);box-shadow:0 1px 0 var(--bd)}
nav .w{display:flex;align-items:center;gap:12px;height:68px}
.br{display:flex;align-items:center;gap:11px;text-decoration:none;font-weight:800;letter-spacing:-.02em;color:#fff;transition:color .3s}
nav.sc .br{color:var(--tx)}
.br img{width:42px;height:42px;border-radius:12px;background:#fff;padding:2px;object-fit:contain;box-shadow:0 6px 16px -8px #0008}
.br span{line-height:1.1;font-size:1rem}.br small{display:block;font-weight:500;font-size:.68rem;opacity:.75;letter-spacing:.02em}
nav .sp{flex:1}
#tg{width:42px;height:42px;border-radius:50%;border:1.5px solid #ffffff44;background:#ffffff14;color:#fff;display:grid;place-items:center;cursor:pointer;transition:transform .4s var(--ease),background .3s,color .3s}
nav.sc #tg{border-color:var(--bd);background:var(--cd);color:var(--tx)}#tg:hover{transform:rotate(25deg) scale(1.08)}
#tg .s{display:none}[data-t=dark] #tg .s{display:block}[data-t=dark] #tg .m{display:none}
nav .btn{padding:10px 14px;font-size:.85rem;white-space:nowrap}@media(max-width:420px){.br span{font-size:.88rem}.br small{display:none}.br img{width:38px;height:38px}}
/* hero */
.hero{position:relative;margin-top:-68px;padding:112px 0 90px;color:#fff;background:linear-gradient(160deg,#0f3279 0%,#0b2860 45%,#061640 100%);overflow:hidden;border-radius:0 0 44px 44px}
.hero:before,.hero:after{content:"";position:absolute;border-radius:50%;filter:blur(60px);opacity:.5;animation:flt 12s ease-in-out infinite alternate}
.hero:before{width:380px;height:380px;background:#fbb117;top:-120px;right:-80px;opacity:.28}
.hero:after{width:420px;height:420px;background:#3a5fd8;bottom:-200px;left:-120px;animation-delay:-5s}
@keyframes flt{to{transform:translate(40px,30px) scale(1.15)}}
.stars i{position:absolute;width:var(--z);height:var(--z);background:#ffd36a;clip-path:polygon(50% 0,61% 35%,98% 35%,68% 57%,79% 91%,50% 70%,21% 91%,32% 57%,2% 35%,39% 35%);opacity:0;animation:tw 3.5s ease-in-out infinite;animation-delay:var(--d)}
@keyframes tw{50%{opacity:.9;transform:scale(1.3) rotate(20deg)}}
.hg{position:relative;display:grid;gap:36px;align-items:center}
.pill{display:inline-flex;align-items:center;gap:8px;background:#ffffff1a;border:1px solid #ffffff30;padding:7px 14px;border-radius:99px;font-size:.82rem;font-weight:600;backdrop-filter:blur(8px)}
.dot{width:9px;height:9px;border-radius:50%;background:#4ade80;box-shadow:0 0 0 0 #4ade80aa;animation:pl 1.8s infinite}
@keyframes pl{to{box-shadow:0 0 0 12px #4ade8000}}
.hero h1{font-size:clamp(2.7rem,11.5vw,5rem);font-weight:800;line-height:1;letter-spacing:-.035em;margin:18px 0 12px;text-transform:uppercase;text-shadow:0 6px 30px #0006}
.hero h1 em{display:block;font-style:normal;background:linear-gradient(90deg,#ffe29a,#fbb117 60%,#ff9d2e);-webkit-background-clip:text;background-clip:text;color:transparent}
.own{display:inline-flex;align-items:center;gap:10px;margin:0 0 16px;padding:8px 16px 8px 8px;border-radius:99px;background:#ffffff14;border:1px solid #ffd36a66;font-size:.95rem;color:#cfd9f5}
.own i{font-style:normal;display:grid;place-items:center;width:30px;height:30px;border-radius:50%;background:linear-gradient(135deg,#ffd36a,#fbb117);color:#0b2860;font-weight:800;font-size:.85rem}
.own b{color:#fff;font-size:1.05rem;letter-spacing:.01em}
.hero h1:after{content:"";display:block;width:86px;height:5px;border-radius:9px;margin-top:16px;background:linear-gradient(90deg,#fbb117,#ffd36a)}
.hero p.lead{font-size:1.05rem;color:#cfd9f5;max-width:520px}
.ctas{display:flex;flex-wrap:wrap;gap:12px;margin-top:26px}
.hero .btn.g{color:#fff;border-color:#ffffff4d}.hero .btn.g:hover{background:#ffffff14;color:#fff;border-color:#fff}
.hc{position:relative;background:linear-gradient(160deg,#ffffff24,#ffffff0a);border:1px solid #ffffff2e;border-radius:30px;padding:26px;backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px);animation:bob 6s ease-in-out infinite;box-shadow:0 40px 80px -40px #000b}
@keyframes bob{50%{transform:translateY(-10px)}}
.hc .mk{width:min(60%,210px);margin:0 auto 10px;display:block;background:#fff;border-radius:26px;padding:10px;box-shadow:0 20px 40px -18px #0009}
.hc .big{display:flex;align-items:baseline;justify-content:center;gap:8px;margin-top:14px}.hc .big b{font-size:3.6rem;line-height:1;font-weight:800;color:#ffd36a;font-variant-numeric:tabular-nums}
.hc .lb{text-align:center;color:#cfd9f5;font-size:.9rem}
@media(min-width:860px){.hg{grid-template-columns:1.2fr .8fr}.hero{padding:130px 0 110px}}
.ps{margin-top:18px;border-top:1px solid var(--bd);padding-top:14px}.ps h3{font-size:1rem;margin-bottom:8px}
.ps table{width:100%;border-collapse:collapse;font-size:.9rem}.ps th{text-align:right;font-size:.75rem;color:var(--mu);font-weight:700;padding:4px 6px}.ps th:first-child{text-align:left}
.ps td{padding:8px 6px;border-top:1px solid var(--bd);text-align:right;font-weight:800;font-variant-numeric:tabular-nums}.ps td:first-child{text-align:left;font-weight:600}.ps td small{display:block;font-weight:500;font-size:.72rem;color:var(--mu)}
.ps .pf{color:var(--ok)}.ps .pb{color:var(--no)}.ps p{font-size:.75rem;margin-top:8px}
/* photo frame + absent notice */
.pc li.rfx{background:#0b2860;color:#ffd36a;font-weight:700;border:1px solid #ffd36a88;border-radius:10px;padding:7px 10px}.pc li.rfx:before{color:#ffd36a}
.abl{list-style:none;padding:0;margin:14px 0 0;display:grid;gap:10px}.abl li{background:var(--cd);border:1px solid var(--bd);border-radius:14px;padding:12px 14px;font-size:.95rem;line-height:1.55}.abl li.wn{background:#e11d4814;border-color:#e11d48;color:var(--tx)}.abl li.wn b:first-child{color:#e11d48}
.rl{display:grid;gap:12px;margin-top:18px}@media(min-width:700px){.rl{grid-template-columns:1fr 1fr}}
.rl div{display:flex;gap:14px;align-items:flex-start;background:#e11d4812;border:1.5px solid #e11d4866;border-left:6px solid #e11d48;border-radius:16px;padding:14px 16px;font-size:1rem;line-height:1.5}
.rl i{flex:none;width:34px;height:34px;border-radius:50%;background:#e11d48;color:#fff;font-style:normal;font-weight:800;display:grid;place-items:center}
.rl b{color:#e11d48}.rln{margin-top:14px;font-weight:700;color:#e11d48;font-size:.9rem}
.rfp{margin-top:16px}.rfp h3{font-size:1.05rem;font-weight:800}.rfp .rft{font-weight:700;color:var(--ac);margin:6px 0 4px}.rfp p{font-size:.92rem}
.anote{display:grid;gap:4px;margin:20px 0 0;padding:16px 18px;text-decoration:none;border-radius:14px;background:#fff7e0;border:1.5px solid #f4c64d;color:#5b4300;box-sizing:border-box}
.anote,.anote:hover{text-decoration:none}.anote b{font-size:1.02rem;color:#3d2c00}.anote span{font-size:.93rem;line-height:1.45}.anote i{font-style:normal;font-weight:800;color:var(--navy,#0b2860);font-size:.93rem}
@media(min-width:720px){.anote{grid-template-columns:auto 1fr auto;align-items:center;gap:6px 16px}}
#photo{margin-top:20px;padding:0}
.pfr{max-width:860px;margin:0 auto;padding:12px 12px 10px;background:var(--cd);border:1px solid var(--bd);border-radius:18px;box-shadow:0 22px 50px -28px #0b286088}
.pin{position:relative;aspect-ratio:16/9;border-radius:10px;overflow:hidden;background:#e8edf8;outline:3px solid #fbb11755;outline-offset:-3px}
#lpic{position:absolute;inset:0}.pin img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;display:block;pointer-events:none;user-select:none;-webkit-user-select:none;-webkit-touch-callout:none;-webkit-user-drag:none;opacity:0;transition:opacity .8s}.pin img.on{opacity:1}
.pa{display:none;position:absolute;top:50%;transform:translateY(-50%);z-index:3;width:38px;height:38px;border-radius:50%;border:0;background:#0b2860aa;color:#fff;font-size:1.5rem;line-height:1;cursor:pointer}.pp{left:8px}.pn{right:8px}.pin.m .pa{display:block}
.pdots{display:flex;justify-content:center;gap:6px;margin-top:10px}.pdots i{width:7px;height:7px;border-radius:50%;background:var(--bd);transition:.3s}.pdots i.on{background:#fbb117;width:20px;border-radius:9px}
.shd{position:absolute;inset:0;z-index:2}
.pcap{text-align:center;font-weight:700;font-size:.9rem;color:var(--mu);padding:10px 0 2px;letter-spacing:.04em;text-transform:uppercase}
/* stats */
.st{display:grid;grid-template-columns:repeat(3,1fr);gap:12px;margin-top:-46px;position:relative;z-index:2}
.st div{background:var(--cd);border:1px solid var(--bd);border-radius:20px;padding:16px 8px;text-align:center;box-shadow:var(--sh)}
.st b{display:block;font-size:clamp(1.3rem,5vw,1.9rem);font-weight:800;color:var(--ac);font-variant-numeric:tabular-nums}.st span{font-size:.78rem;color:var(--mu);font-weight:600}
/* sections */
section{padding:56px 0 0}
.ey{display:inline-block;font-size:.76rem;font-weight:800;letter-spacing:.12em;text-transform:uppercase;color:var(--gold);margin-bottom:8px}
[data-t=light] .ey,:root:not([data-t=dark]) .ey{color:#c98400}
.sh2{font-size:clamp(1.6rem,5vw,2.3rem);font-weight:800;margin-bottom:8px}.sd{color:var(--mu);max-width:560px}
.sg{display:grid;gap:22px;margin-top:26px}
@media(min-width:860px){.sg{grid-template-columns:340px 1fr;align-items:start}}
/* segmented */
.seg{position:relative;display:grid;grid-template-columns:repeat(4,1fr);background:var(--bg);border:1.5px solid var(--bd);border-radius:16px;padding:4px;margin-top:12px}
.seg i{position:absolute;top:4px;bottom:4px;left:4px;width:calc((100% - 8px)/4);border-radius:12px;background:var(--ac);transition:transform .45s var(--ease),background .4s;box-shadow:0 8px 18px -8px var(--ac)}
.seg button{position:relative;z-index:1;background:none;border:0;padding:10px 2px;cursor:pointer;font-weight:700;font-size:.8rem;line-height:1.2;border-radius:12px;color:var(--mu);transition:color .3s}
.seg button small{display:block;font-weight:500;font-size:.62rem;opacity:.85;white-space:nowrap}.seg button.on{color:var(--ac2)}
#seg[data-k='3'] i{background:linear-gradient(135deg,#ffd36a,#fbb117 60%,#f59e0b);box-shadow:0 8px 18px -8px #fbb117}#seg[data-k='3'] button.on{color:#0b2860}
.fc{display:flex;align-items:baseline;gap:8px;margin-top:20px}.fc b{font-size:3.4rem;line-height:1;font-weight:800;color:var(--ac);font-variant-numeric:tabular-nums}
.lg{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-top:18px;font-size:.84rem;color:var(--mu);font-weight:600}
.lg span{display:flex;align-items:center;gap:8px}.lg s{width:12px;height:12px;border-radius:4px;flex:none}.lg b{margin-left:auto;color:var(--tx)}
.hall{background:linear-gradient(180deg,color-mix(in srgb,var(--ac) 5%,transparent),transparent);border:1.5px dashed var(--bd);border-radius:26px;padding:18px 12px 14px}
.hall .tp{text-align:center;font-size:.72rem;font-weight:800;letter-spacing:.14em;color:var(--mu);margin-bottom:6px}
.row{display:flex;gap:clamp(6px,2vw,12px);justify-content:center;margin:clamp(7px,2vw,12px) 0}.ai{flex:0 0 clamp(8px,4vw,30px)}
.seat{position:relative;flex:1;max-width:58px;aspect-ratio:1/1.08;border:0;border-radius:15px 15px 9px 9px;font-weight:800;font-size:.95rem;color:#fff;cursor:pointer;transition:transform .25s var(--ease),filter .3s,box-shadow .3s;box-shadow:0 8px 14px -8px var(--c),inset 0 -6px 0 #00000030}
.seat:after{content:"";position:absolute;left:18%;right:18%;top:7px;height:4px;border-radius:9px;background:#fff5}
.seat span{position:relative;top:3px}
.seat:hover{transform:translateY(-5px) scale(1.07);filter:brightness(1.1)}.seat:active{transform:scale(.92)}
.seat.free{--c:#16a34a;background:linear-gradient(160deg,#34d57a,#16a34a)}.seat.pend{--c:#d97706;background:linear-gradient(160deg,#fcc34a,#e08a06)}
.seat.part{--c:#6d5fe8;background:linear-gradient(160deg,#9a8ff8,#6d5fe8)}.seat.busy{--c:#be123c;background:linear-gradient(160deg,#f0577a,#be123c);opacity:.88}
.wv .seat{animation:pop .55s cubic-bezier(.3,1.6,.5,1) both;animation-delay:var(--d)}
@keyframes pop{from{opacity:0;transform:scale(.3) translateY(14px)}}
.door{width:90px;margin:12px auto 0;text-align:center;font-size:.7rem;font-weight:800;letter-spacing:.12em;color:var(--mu);border-top:3px solid var(--bd);padding-top:6px}
.sk{height:300px;border-radius:20px;background:linear-gradient(90deg,var(--bd),var(--bg),var(--bd));background-size:200% 100%;animation:sk 1.2s infinite}@keyframes sk{to{background-position:-200% 0}}
/* pricing */
.pg{display:grid;gap:16px;margin-top:26px;grid-template-columns:repeat(auto-fit,minmax(250px,1fr))}
.pc{position:relative;overflow:hidden}.pc:hover{transform:translateY(-6px)}
.pc.hi{background:linear-gradient(160deg,#143786,#0b2860);color:#fff;border-color:#2c4fa8}
.pc .pr{font-size:3rem;font-weight:800;line-height:1;margin:14px 0 4px;letter-spacing:-.03em}.pc .pr small{font-size:1rem;font-weight:600;opacity:.7}
.pc ul{list-style:none;padding:0;margin-top:16px;display:grid;gap:9px;font-size:.93rem}.pc li{display:flex;gap:9px;align-items:center}.pc li:before{content:"✓";color:#16a34a;font-weight:800}.pc.hi li:before{color:#ffd36a}
.pc.gl{background:linear-gradient(150deg,#ffe08a 0%,#fbb117 55%,#f59e0b 100%);color:#0b2860;border-color:#f5b52e;box-shadow:0 24px 50px -24px #fbb117}.pc.gl li:before{color:#0b2860}.pc.gl .tag2{background:#0b2860;color:#ffd36a}
.pc.gl:after{content:"";position:absolute;top:0;bottom:0;width:35%;left:-60%;background:linear-gradient(100deg,transparent,#ffffff77,transparent);transform:skewX(-18deg);animation:shine 3.8s 1s ease-in-out infinite}
.pc .tag2{position:absolute;top:18px;right:18px;background:#fbb117;color:#0b2860;font-size:.72rem;font-weight:800;padding:4px 10px;border-radius:99px}
.pc .mu{color:inherit;opacity:.72}
/* steps + features */
.stp{display:grid;gap:14px;margin-top:26px}@media(min-width:760px){.stp{grid-template-columns:repeat(3,1fr)}}
.sp1{position:relative}.sp1 .n{width:44px;height:44px;border-radius:14px;background:linear-gradient(135deg,#ffc94d,#fbb117);color:#0b2860;font-weight:800;display:grid;place-items:center;font-size:1.15rem;margin-bottom:14px;box-shadow:0 10px 20px -10px #fbb117}
.sp1 h3{font-size:1.1rem;margin-bottom:4px}.sp1:hover{transform:translateY(-5px)}
.fg{display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-top:26px}.fg>.ft:last-child{grid-column:1/-1}@media(min-width:760px){.fg{grid-template-columns:repeat(4,1fr)}}
.ft{padding:18px 14px;text-align:center;border-radius:22px}.ft .ic{width:30px;height:30px;color:var(--ac);margin-bottom:8px}.ft b{display:block;font-size:.95rem}.ft span{font-size:.8rem;color:var(--mu)}.ft:hover{transform:translateY(-5px)}
/* quick actions + absent */
.qa{display:grid;grid-template-columns:repeat(3,1fr);gap:10px;margin-top:14px}.qa .cd{padding:14px 6px;text-align:center;text-decoration:none;cursor:pointer;font:inherit;color:var(--tx);display:flex;flex-direction:column;align-items:center;gap:6px;border-radius:20px}
.qa .cd b{font-size:.82rem}.qa .ic{width:24px;height:24px;color:var(--ac)}.qa .cd:hover{transform:translateY(-4px)}
.of{margin-top:14px;padding:9px 12px;border-radius:12px;background:#fbb11722;border:1px dashed #fbb117;font-weight:700;font-size:.84rem}
.pc.gl .of{background:#0b286014;border-color:#0b2860;font-size:.9rem}.pc.hi .of{background:#ffffff14;border-color:#ffd36a99;color:#ffe2a0}
.ofb{display:flex;gap:10px;align-items:center;margin-top:16px;padding:12px 16px;border-radius:16px;background:linear-gradient(135deg,#ffe08a,#fbb117);color:#0b2860;font-weight:700;font-size:.92rem;box-shadow:0 14px 30px -16px #fbb117;max-width:560px}


.sheetof{margin-top:12px;padding:10px 12px;border-radius:12px;background:#fbb11722;border:1px dashed #fbb117;font-size:.85rem;font-weight:600}
.ab{max-width:640px;margin-top:22px}.gr2{display:grid;gap:0 12px}@media(min-width:520px){.gr2{grid-template-columns:2fr 1fr}}
/* contact */
.ct{display:grid;gap:16px;margin-top:26px}@media(min-width:760px){.ct{grid-template-columns:1.1fr .9fr}}
.ln{display:flex;gap:12px;align-items:flex-start;margin-top:14px}.ln .ic{margin-top:4px;color:var(--ac)}
.acts{display:flex;flex-wrap:wrap;gap:10px;margin-top:20px}.acts .btn{flex:1;min-width:130px}
footer{margin-top:64px;background:#061640;color:#cfd9f5;padding:44px 0 90px;text-align:center;border-radius:36px 36px 0 0}
footer img{width:min(260px,70%);background:#fff;border-radius:22px;padding:12px 14px 6px}
footer p{font-size:.88rem;margin-top:10px}.adm{display:inline-flex;align-items:center;gap:8px;margin-top:18px;padding:10px 20px;border-radius:14px;border:1.5px solid #ffffff40;color:#fff!important;font-weight:700;font-size:.9rem;transition:background .25s,transform .25s var(--ease),border-color .25s}.adm:hover{background:#ffffff1a;border-color:#ffd36a;transform:translateY(-2px)}footer a{color:#ffd36a;text-decoration:none}
.fw{position:fixed;right:16px;bottom:16px;z-index:15;width:56px;height:56px;border-radius:50%;background:#16a34a;color:#fff;display:grid;place-items:center;box-shadow:0 14px 30px -10px #16a34a;text-decoration:none;transition:transform .3s var(--ease);animation:fin .6s 2.4s both}
.fw .ic{width:26px;height:26px}.fw:hover{transform:scale(1.1) rotate(-6deg)}.fw:before{content:"";position:absolute;inset:0;border-radius:50%;border:2px solid #16a34a;animation:ring 2.2s infinite}
@keyframes fin{from{opacity:0;transform:scale(.3)}}
/* sheet */
#ov{position:fixed;inset:0;background:#030a1e99;backdrop-filter:blur(3px);opacity:0;pointer-events:none;transition:opacity .35s;z-index:50}#ov.on{opacity:1;pointer-events:auto}
#sh{position:fixed;left:0;right:0;bottom:0;max-width:520px;margin:auto;background:var(--cd);border-radius:28px 28px 0 0;padding:12px 22px 28px;transform:translateY(108%);visibility:hidden;transition:transform .5s var(--ease),visibility .5s;z-index:60;max-height:92vh;overflow:auto;box-shadow:0 -30px 80px -30px #000a}
#sh.on{transform:none;visibility:visible}#sh:before{content:"";display:block;width:44px;height:5px;border-radius:9px;background:var(--bd);margin:0 auto 14px}
@media(min-width:620px){#sh{bottom:auto;top:50%;border-radius:28px;transform:translateY(-40%) scale(.94);opacity:0;visibility:hidden;transition:transform .45s var(--ease),opacity .3s,visibility .3s}#sh.on{transform:translateY(-50%);opacity:1;visibility:visible}}
#sh h2{font-size:1.4rem;font-weight:800}
.chips{display:flex;flex-wrap:wrap;gap:8px;margin:12px 0 4px}.chips span.g{background:linear-gradient(135deg,#ffd36a,#fbb117);color:#0b2860;border-color:transparent}.chips span{display:inline-flex;gap:6px;align-items:center;background:var(--bg);border:1px solid var(--bd);padding:6px 12px;border-radius:99px;font-size:.82rem;font-weight:700}
.it2{display:flex;justify-content:space-between;padding:11px 0;border-top:1px solid var(--bd);font-size:.92rem}.freec{color:var(--ok)}.pendc{color:var(--pt)}.busyc{color:var(--no)}.partc{color:var(--pu)}
.ok{text-align:center;padding:8px 0}.ok svg{width:86px;height:86px}
.ok circle{stroke:#16a34a;stroke-width:4;fill:none;stroke-dasharray:176;stroke-dashoffset:176;animation:dr .7s .1s forwards}
.ok path{stroke:#16a34a;stroke-width:5;fill:none;stroke-linecap:round;stroke-linejoin:round;stroke-dasharray:50;stroke-dashoffset:50;animation:dr .45s .65s forwards}
@keyframes dr{to{stroke-dashoffset:0}}
.cf{position:fixed;top:-12px;width:9px;height:14px;z-index:70;opacity:.95;animation:cf 1.9s ease-in forwards;pointer-events:none}
@keyframes cf{to{transform:translateY(105vh) rotate(720deg);opacity:.2}}
.ns #sp{display:none}
.btn.navy{background:#0b2860;color:#fff}.pc .btn{margin-top:18px}.pc.hi .btn.g{color:#fff}.pc:not(.hi):not(.gl) .btn.g{color:var(--tx)}
.x{position:absolute;top:14px;right:14px;width:36px;height:36px;border-radius:50%;border:1px solid var(--bd);background:var(--bg);font-size:1.4rem;line-height:1;cursor:pointer}#sh h2{padding-right:44px}
input,select,textarea{font-size:16px}
.bn{display:none}
@media(max-width:759px){
.bn{display:grid;grid-template-columns:repeat(5,1fr);position:fixed;left:10px;right:10px;bottom:calc(8px + env(safe-area-inset-bottom));z-index:30;background:color-mix(in srgb,var(--cd) 92%,transparent);backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px);border:1px solid var(--bd);border-radius:22px;padding:6px;box-shadow:0 18px 40px -16px #0007}
.bn a,.bn button{display:flex;flex-direction:column;align-items:center;gap:3px;min-height:48px;justify-content:center;background:none;border:0;border-radius:16px;text-decoration:none;font-size:.66rem;font-weight:700;color:var(--mu);cursor:pointer}.bn .ic{width:21px;height:21px}.bn .on{background:var(--ac);color:var(--ac2)}
.fw{bottom:calc(84px + env(safe-area-inset-bottom));width:50px;height:50px}#toasts{bottom:90px}footer{padding-bottom:130px}.qa{display:none}
.row{gap:8px}.ai{flex-basis:12px}.hall{padding-left:8px;padding-right:8px}
}
</style></head><body>
<div id="sp" aria-label="Loading"><div class="sp-in"><div class="sp-w"><div class="sp-c"><img src="/logo.png" alt="The Success Path Library" width="900" height="521"></div></div>
<div class="sp-t">Success ki raah, yahin se ✦</div><div class="sp-b"><i></i></div></div></div>

<nav id="nv"><div class="w"><a class="br" href="#top"><img src="/logo-mark.png" alt="" width="42" height="42"><span>Belsand Best Library<small>Owner: ${OWNER}</small></span></a><div class="sp"></div>
<button id="tg" aria-label="Theme badlein"><span class="m">${I.moon}</span><span class="s">${I.sun}</span></button><a class="btn gold" href="#seats">Seat dekhein</a></div></nav>

<header class="hero" id="top"><div class="stars" id="stars"></div><div class="w hg">
<div><span class="pill"><span class="dot"></span>Live seat availability</span>
<h1>Belsand <em>Best Library</em></h1>
<div class="own"><i>V</i><span>Owner &nbsp;<b>${OWNER}</b></span></div>
<p class="lead">Padhai ka shaant ghar, success ka seedha raasta. Belsand ki apni self-study library. Seat dekhiye, time chuniye aur 1 minute me request bhej dijiye – bina line me lage.</p>
<div class="ctas"><a class="btn gold" href="#seats">Seat reserve karein ${I.arrow}</a><a class="btn g" href="tel:+919031723800">${I.phone} Call karein</a></div></div>
<div class="hc"><img class="mk" src="/logo-mark.png" alt="The Success Path Library logo" width="210" height="136"><div class="big"><b id="cnt">–</b><span style="opacity:.7">/ 34</span></div><div class="lb" id="hl">free seats abhi</div></div>
</div></header>

<main class="w" id="main">
<div class="st rv"><div><b>34</b><span>Total seats</span></div><div><b>₹400</b><span>6 ghante se</span></div><div><b>24×7</b><span>24 ghante option</span></div></div>
<a class="anote" href="#absent"><b>📢 Absent lagana hai?</b><span>12 aur 24 ghante wale students yahan dabakar absent bataiye. Absent par refund bhi milta hai (fees 5 tarikh tak jama karein, 2 mahine me 1 baar).</span><i>Absent lagayein →</i></a>
<section id="photo" hidden><div class="pfr" oncontextmenu="return false"><div class="pin"><div id="lpic"></div><div class="shd"></div><button class="pa pp" id="pp" aria-label="Pichhli photo">‹</button><button class="pa pn" id="pn" aria-label="Agli photo">›</button></div><div class="pdots" id="pdots"></div><div class="pcap">Belsand Best Library</div></div></section>
<div class="qa"><a class="cd rv" href="#absent">${I.clock}<b>Absent batayein</b></a><a class="cd rv" style="--rd:.08s" href="${MAP}" target="_blank" rel="noopener">${I.pin}<b>Location</b></a><button class="cd rv cmb" style="--rd:.16s">${I.alert}<b>Complaint</b></button></div>

<section id="seats"><span class="ey rv">Live seat map</span><h2 class="sh2 rv">Apni seat chuniye</h2><p class="sd rv">Pehle time chuniye, phir hari (free) seat par tap kijiye. Library hall me total 34 seats hain (seat 1 se 34).</p>
<div class="sg"><div class="cd rv"><div class="mu" style="font-weight:600;font-size:.9rem">Time slot</div>
<div class="seg" id="seg"><i></i><button class="on" data-i="0">Subah<small>6 AM–12 PM</small></button><button data-i="1">Dopahar<small>12 PM–6 PM</small></button><button data-i="2">12 ghante<small>6 AM–6 PM</small></button><button data-i="3">24 ghante<small>din-raat</small></button></div>
<div class="fc"><b id="cnt2">–</b><span class="mu">seats free hain</span></div><button class="btn blk" id="qp" style="margin-top:12px">Koi bhi khali seat lein</button>
<div class="lg"><span><s style="background:var(--ok)"></s>Free<b id="nf">0</b></span><span><s style="background:var(--pt)"></s>Pending<b id="np">0</b></span><span><s style="background:var(--no)"></s>Occupied<b id="nb">0</b></span><span><s style="background:var(--pu)"></s>Aadha booked<b id="nh">0</b></span></div>
<div class="ps"><h3>Plan ke hisaab se seats</h3><table><thead><tr><th>Plan</th><th>Khali</th><th>Booked</th></tr></thead><tbody id="pst"></tbody></table><p class="mu">Booked me pending request bhi judi hain.</p></div></div>
<div class="cd hall rv" style="--rd:.1s"><div class="tp">LIBRARY HALL</div><div id="map" class="wv"><div class="sk"></div></div><div class="door">ENTRY</div></div></div></section>

<section id="fees"><span class="ey rv">Fees</span><h2 class="sh2 rv">Simple aur seedhi fees</h2><p class="sd rv">Fees advance me aur 1 mahine ke liye hoti hai. Koi hidden charge nahi.</p>
<div class="ofb">${I.sparkle}<span>New Join Offer: naye students ko pehle mahine 24 ghante sirf ₹${OFFER[7]}</span></div>
<div class="pg"><div class="cd pc rv"><h3>6 ghante</h3><p class="mu">Subah ya dopahar – jo suit kare</p><div class="pr">₹${PRICE[1]} <small>/ mahina</small></div><ul><li>6 AM–12 PM ya 12 PM–6 PM</li><li>WiFi aur shaant mahaul</li><li>Mobile charging point</li></ul><button class="btn g blk" data-plan="0">6 ghante chunein</button></div>
<div class="cd pc hi rv" style="--rd:.1s"><h3>12 ghante</h3><p class="mu">Subah 6 se shaam 6 tak</p><div class="pr">₹${PRICE[3]} <small>/ mahina</small></div><ul><li>Dono slot ek saath</li><li>Poore din ki padhai</li><li>Absent batane ki suvidha</li><li class="rfx">Absent par refund: 1 se 5 din ka paisa agli fees me se kat jata hai. Shart: fees mahine ke pehle 5 din me jama karein</li><li>Peene ka saaf paani</li><li>Lunch space</li></ul><button class="btn gold blk" data-plan="2">12 ghante chunein</button></div>
<div class="cd pc gl rv" style="--rd:.2s"><span class="tag2">Best value</span><h3>24 ghante</h3><p class="mu">Din-raat, poora samay aapka</p><div class="pr">₹${PRICE[7]} <small>/ mahina</small></div><ul><li>Poore din-raat seat ka use</li><li>Sabse kam rate (≈ ₹33 / ghanta)</li><li>Absent batane ki suvidha</li><li class="rfx">Absent par refund: 1 se 7 din ka paisa agli fees me se kat jata hai. Shart: fees mahine ke pehle 5 din me jama karein</li><li>Padhai ya seat ki dikkat me owner ka support</li><li>Zarurat par kabhi bhi seat swap ho sakta hai</li><li>Din-raat kabhi bhi aana-jana</li><li>Peene ka saaf paani</li><li>Lunch space</li></ul><div class="of">NEW JOIN OFFER: pehla mahina sirf ₹${OFFER[7]}</div><button class="btn blk navy" data-plan="3">24 ghante chunein</button></div></div></section>

<section id="absent"><span class="ey rv">Absent</span><h2 class="sh2 rv">Aaj nahi aa rahe? Bata dijiye</h2><p class="sd rv">Library nahi aa sakte? Yahin se bata dijiye. Ye suvidha sirf <b>12 ghante</b> aur <b>24 ghante</b> wale students ke liye hai.</p>
<ul class="abl rv"><li><b>Kaise bataye?</b> Neeche apna naam aur seat number likhiye, phir "Absent mark karein" dabaiye. Owner ko turant message mil jayega.</li>
<li><b>Kitne din ka paisa?</b> 12 ghante wale ko <b>1 se 5 din</b> aur 24 ghante wale ko <b>1 se 7 din</b> ke absent ka paisa milta hai. Isse zyada din absent hone par refund nahi milta.</li>
<li><b>Paisa kaise milega?</b> Paisa haath me nahi milta. Agli mahine ki fees me se utna kam ho jata hai. Jaise: 12 ghante wale ne 3 din absent kiya, to agli fees me 3 din ka paisa kam lagega.</li>
<li><b>Kitni baar?</b> Ye refund <b>2 mahine me sirf 1 baar</b> milta hai.</li>
<li class="wn"><b>Zaroori baat:</b> agli fees mahina poora hone ke <b>5 din ke andar</b> jama karni hai. Jaise mahina 1 tarikh ko lagta hai to <b>5 tarikh tak</b> fees de dijiye. Der karne par refund khatam ho jata hai.</li>
<li><b>Record:</b> aapka absent 1 mahine tak likha rehta hai.</li></ul>
<div class="cd ab rv"><div class="gr2"><div><label for="an">Aapka naam</label><input id="an" placeholder="Booking wala naam" autocomplete="name" maxlength="60"></div><div><label for="as">Seat number</label><input id="as" placeholder="Jaise: 12" inputmode="numeric" maxlength="2"></div></div>
<label for="ad">Kis din absent hain?</label><select id="ad"><option value="0">Aaj</option><option value="1">Kal</option></select><div class="err" id="aer"></div><button class="btn blk" id="abtn" style="margin-top:6px">${I.clock} Absent mark karein</button></div>
<div class="cd rfp rv"><h3>• Absent money refund kaise milega</h3><p class="rft">Absent money refund process</p><p>Refund tabhi milega jab aap <b>apni fees samay par</b> jama karenge. Jaise: aapka mahina <b>1 tarikh</b> ko lagta hai, to fees <b>5 tarikh tak ya usse pehle</b> de dijiye. Tabhi refund milega.</p><p>Agar mahina lagne ke <b>5 din baad</b> fees denge, to aapka refund <b>expire ho jayega</b> aur nahi milega.</p></div></section>
<section id="rules"><span class="ey rv" style="color:#e11d48">Niyam</span><h2 class="sh2 rv">Rules aur Regulations</h2><p class="sd rv">Library me sabki padhai achhi ho, isliye ye niyam <b style="color:#e11d48">sabke liye zaroori</b> hain. Kripya inka palan karein.</p>
<div class="rl rv"><div><i>1</i><span>Andar jane se pehle apna <b>phone silent</b> kar lein.</span></div>
<div><i>2</i><span>Phone call <b>andar na uthayein</b>. Bahar aakar baat karein.</span></div>
<div><i>3</i><span><b>Bina permission</b> kisi dusre ki seat ka saman na lein.</span></div>
<div><i>4</i><span>Kisi se bahas ho to <b>khud jhagda na karein</b>. Owner se office me milein ya website se <b>complaint</b> darj karein.</span></div>
<div><i>5</i><span><b>Saaf-safai</b> ka dhyaan khud rakhne ki koshish karein.</span></div>
<div><i>6</i><span>Apne <b>saman ka dhyaan</b> khud rakhein.</span></div></div></section>

<section id="how"><span class="ey rv">Kaise kaam karta hai</span><h2 class="sh2 rv">3 step me seat pakki</h2>
<div class="stp"><div class="cd sp1 rv"><div class="n">1</div><h3>Seat chuniye</h3><p class="mu">Time slot select karke map se koi bhi hari seat dabaiye.</p></div>
<div class="cd sp1 rv" style="--rd:.1s"><div class="n">2</div><h3>Request bhejiye</h3><p class="mu">Apna naam aur mobile number likhiye. Bas itna hi.</p></div>
<div class="cd sp1 rv" style="--rd:.2s"><div class="n">3</div><h3>Owner confirm karenge</h3><p class="mu">Owner aapse contact karke seat confirm kar denge.</p></div></div></section>

<section><span class="ey rv">Kyun Success Path</span><h2 class="sh2 rv">Padhai par poora dhyan</h2>
<div class="fg"><div class="cd ft rv">${I.mute}<b>Shaant mahaul</b><span>Bina disturbance padhai</span></div><div class="cd ft rv" style="--rd:.06s">${I.wind}<b>AC / Pankha</b><span>Aaramdayak seating</span></div><div class="cd ft rv" style="--rd:.12s">${I.zap}<b>Light</b><span>Achhi roshni</span></div><div class="cd ft rv" style="--rd:.18s">${I.sparkle}<b>Saaf-safai</b><span>Saaf suthra hall</span></div>
<div class="cd ft rv" style="--rd:.06s">${I.wifi}<b>WiFi</b><span>Online padhai ke liye</span></div><div class="cd ft rv" style="--rd:.12s">${I.park}<b>Parking area</b><span>Gaadi ke liye jagah</span></div><div class="cd ft rv" style="--rd:.18s">${I.heart}<b>Accha environment</b><span>Padhne wala mahaul</span></div><div class="cd ft rv" style="--rd:.24s">${I.clock}<b>24 ghante option</b><span>Din-raat padhai</span></div><div class="cd ft rv" style="--rd:.3s">${I.cctv}<b>CCTV</b><span>Sab par nigrani, surakshit jagah</span></div></div></section>

<section id="contact"><span class="ey rv">Sampark</span><h2 class="sh2 rv">Library se baat kijiye</h2>
<div class="ct"><div class="cd rv"><div class="ln">${I.pin}<div><b>The Success Path Library</b><div class="mu">Kothi Chowk, Belsand, Sitamarhi</div></div></div>
<div class="ln">${I.heart}<div><b>${OWNER}</b><div class="mu">Owner</div></div></div>
<div class="ln">${I.phone}<div><b>+91 90317 23800</b><div class="mu">Call ya WhatsApp kijiye</div></div></div>
<div class="acts"><a class="btn" href="tel:+919031723800">${I.phone} Call karein</a><a class="btn wa" href="https://wa.me/${PHONE}" target="_blank" rel="noopener">${I.chat} WhatsApp</a><a class="btn g" href="${MAP}" target="_blank" rel="noopener">${I.pin} Location dekhein</a></div></div>
<div class="cd rv" style="--rd:.1s"><h3>Koi problem hai?</h3><p class="mu" style="margin-top:6px">AC, light, shor ya safai – batayiye, hum jaldi dekhenge.</p><div class="acts"><button class="btn g cmb">${I.alert} Complaint likhein</button></div></div></div></section>
</main>

<footer><div class="w"><img src="/logo.png" alt="The Success Path Library" width="260" height="150" loading="lazy"><p>Owner: <b>${OWNER}</b><br>Kothi Chowk, Belsand, Sitamarhi<br><a href="tel:+919031723800">+91 90317 23800</a><br><a href="${MAP}" target="_blank" rel="noopener">📍 Location dekhein</a></p><a class="adm" href="/admin">${I.logout} Admin</a><p style="opacity:.6">© 2026 The Success Path Library. All rights reserved.</p></div></footer>

<a class="fw" href="https://wa.me/${PHONE}" target="_blank" rel="noopener" aria-label="WhatsApp">${I.chat}</a>
<div class="bn"><a href="#top" class="on">${I.park.replace(/<rect.*$/, '<path d="M3 11l9-8 9 8v10h-6v-6H9v6H3z"/></svg>')}<span>Home</span></a><a href="#seats">${I.seat}<span>Seats</span></a><a href="#fees">${I.sparkle}<span>Fees</span></a><a href="#absent">${I.clock}<span>Absent</span></a><button class="cmb">${I.alert}<span>Complaint</span></button></div>
<div id="ov"></div><div id="sh" role="dialog" aria-modal="true"></div><div id="toasts"></div>
<script>
const SL=${JSON.stringify(SL)},TN=['Subah','Dopahar','12 ghante','24 ghante'],PR=[${PRICE[1]},${PRICE[2]},${PRICE[3]},${PRICE[7]}],OF=[${OFFER[1]},${OFFER[2]},${OFFER[3]},${OFFER[7]}],ROWS=7,COLS=5,AISLE=3,PHONE='${PHONE}';
const $=s=>document.querySelector(s),$$=s=>[...document.querySelectorAll(s)],RM=matchMedia('(prefers-reduced-motion:reduce)').matches;
let sel=0,bk=[];
const tlabel=()=>sel==3?'24 ghante (din-raat)':sel==2?'12 ghante (6 AM – 6 PM)':SL[sel];
/* theme */
$('#tg').onclick=()=>{const d=document.documentElement,n=d.dataset.t=='dark'?'light':'dark';d.dataset.t=n;try{localStorage.t=n}catch(e){}};
/* nav scroll */
const nv=$('#nv');const onS=()=>nv.classList.toggle('sc',scrollY>40);addEventListener('scroll',onS,{passive:true});onS();
/* stars */
$('#stars').innerHTML=Array.from({length:16},(_,i)=>'<i style="left:'+(Math.random()*96)+'%;top:'+(Math.random()*92)+'%;--z:'+(8+Math.random()*12)+'px;--d:'+(Math.random()*3.5)+'s"></i>').join('');
/* library photo: assets/library.jpg (ya .png/.webp/.jpeg) rakhne par frame dikhta hai, na ho to frame chhupa rehta hai */
(function(){const sec=document.getElementById('photo'),box=document.getElementById('lpic');if(!sec||!box)return;const ex=['jpg','png','webp','jpeg'],nm=['library'];for(let k=1;k<=10;k++)nm.push('library'+k);
['contextmenu','dragstart','selectstart'].forEach(ev=>sec.addEventListener(ev,e=>e.preventDefault()));
const probe=n=>new Promise(res=>{let i=0;const im=new Image();im.onload=()=>res(im.src);im.onerror=()=>{i++;if(i<ex.length)im.src='/'+n+'.'+ex[i];else res(null)};im.src='/'+n+'.'+ex[0]});
Promise.all(nm.map(probe)).then(l=>{l=l.filter(Boolean);if(!l.length)return;
box.innerHTML=l.map((u,k)=>'<img alt="Belsand Best Library" draggable="false" src="'+u+'"'+(k?'':' class="on"')+'>').join('');
const ims=[...box.querySelectorAll('img')];sec.hidden=false;if(l.length<2)return;box.parentNode.classList.add('m');
const dots=document.getElementById('pdots');dots.innerHTML=l.map((_,k)=>'<i'+(k?'':' class="on"')+'></i>').join('');let c=0,t;
const go=n=>{c=(n+ims.length)%ims.length;ims.forEach((x,k)=>x.classList.toggle('on',k==c));[...dots.children].forEach((x,k)=>x.classList.toggle('on',k==c))},run=()=>{clearInterval(t);t=setInterval(()=>go(c+1),4000)};run();
let x0=null;box.parentNode.addEventListener('touchstart',e=>{x0=e.touches[0].clientX},{passive:true});box.parentNode.addEventListener('touchend',e=>{if(x0===null)return;const d=e.changedTouches[0].clientX-x0;x0=null;if(Math.abs(d)>40){go(c+(d<0?1:-1));run()}});
document.getElementById('pp').onclick=()=>{go(c-1);run()};document.getElementById('pn').onclick=()=>{go(c+1);run()}})})();
/* reveal */
const io=new IntersectionObserver(es=>es.forEach(e=>{if(e.isIntersecting){e.target.classList.add('in');io.unobserve(e.target)}}),{threshold:.12});
$$('.rv').forEach(e=>io.observe(e));
/* ripple */
document.addEventListener('pointerdown',e=>{const b=e.target.closest('.btn');if(!b)return;const r=b.getBoundingClientRect(),s=Math.max(r.width,r.height)*2,x=document.createElement('span');x.className='rp';x.style.cssText='width:'+s+'px;height:'+s+'px;left:'+(e.clientX-r.left-s/2)+'px;top:'+(e.clientY-r.top-s/2)+'px';b.append(x);setTimeout(()=>x.remove(),600)});
/* toast */
function toast(m,bad){const t=document.createElement('div');t.className='toast'+(bad?' bad':'');t.textContent=m;$('#toasts').append(t);setTimeout(()=>{t.classList.add('out');setTimeout(()=>t.remove(),400)},3200)}
/* count up */
function cu(el,to){const from=+el.dataset.v||0;el.dataset.v=to;if(RM||from==to){el.textContent=to;return}const t0=performance.now(),d=700;(function f(t){const k=Math.min(1,(t-t0)/d),e=1-Math.pow(1-k,3);el.textContent=Math.round(from+(to-from)*e);if(k<1)requestAnimationFrame(f)})(t0)}
/* seats */
function ss(n,i){let r='free';bk.forEach(b=>{if(b.seat==n&&(b.slots>>i&1)){if(b.status=='confirmed')r='busy';else if(r=='free')r='pend'}});return r}
function st(n){if(sel<2)return ss(n,sel);const a=ss(n,0),b=ss(n,1);if(a=='free'&&b=='free')return'free';if(a==b)return a;return'part'}
function cnt(i){let f=0,t=0;for(let n=1;n<=34;n++){let s;if(i<2)s=ss(n,i);else if(i==2){const a=ss(n,0),b=ss(n,1);s=a=='free'&&b=='free'?'free':'x'}else{const a=ss(n,0),b=ss(n,1);s=a=='free'&&b=='free'?'free':'x'}if(s=='free')f++;t++}return{f,b:t-f}}
function pst(){const rows=[['6 ghante','Subah 6 AM–12 PM',0],['6 ghante','Dopahar 12 PM–6 PM',1],['12 ghante','6 AM–6 PM',2],['24 ghante','Din-raat',3]];$('#pst').innerHTML=rows.map(r=>{const c=cnt(r[2]);return'<tr><td><b>'+r[0]+'</b><small>'+r[1]+'</small></td><td class=pf>'+c.f+'</td><td class=pb>'+c.b+'</td></tr>'}).join('')}
function build(){let h='',n=0;for(let r=0;r<ROWS;r++){h+='<div class="row">';for(let c=0;c<COLS;c++){n++;if(n>34)break;if(c==AISLE)h+='<i class="ai"></i>';h+='<button class="seat free" style="--d:'+((r+c)*55)+'ms" data-n="'+n+'" aria-label="Seat '+n+'"><span>'+n+'</span></button>'}h+='</div>'}$('#map').innerHTML=h}
function draw(){const c={free:0,pend:0,busy:0,part:0};$$('#map .seat').forEach(el=>{const s=st(+el.dataset.n);el.className='seat '+s;c[s]++});
cu($('#cnt'),c.free);cu($('#cnt2'),c.free);$('#nf').textContent=c.free;$('#np').textContent=c.pend;$('#nb').textContent=c.busy;$('#nh').textContent=c.part;$('#hl').textContent='free seats · '+TN[sel]+' slot';pst()}
function wave(){const m=$('#map');m.classList.remove('wv');void m.offsetWidth;m.classList.add('wv')}
function ps(i){sel=i;$$('#seg button').forEach((b,j)=>b.classList.toggle('on',j==i));$('#seg i').style.transform='translateX('+(i*100)+'%)';$('#seg').dataset.k=i;draw();wave()}
$('#qp').onclick=()=>{const el=$('#map .seat.free');el?pk(+el.dataset.n):toast('Is time par koi seat khali nahi',1)};
$('#seg').onclick=e=>{const b=e.target.closest('button');if(b)ps(+b.dataset.i)};
async function load(){try{const r=await fetch('/api/seats');if(r.ok)bk=await r.json()}catch(e){}draw()}
/* is phone par naam / number yaad rakhna */
const me=()=>{try{return JSON.parse(localStorage.me||'{}')}catch(e){return{}}},keep=o=>{try{localStorage.me=JSON.stringify(Object.assign(me(),o))}catch(e){}};
function fill(){const m=me();['nm','pn','adr','an','as'].forEach(k=>{const el=$('#'+k),v=m[k=='an'?'nm':k];if(el&&v&&!el.value)el.value=v})}
/* sheet */
let lastF=null;
function op(h){lastF=document.activeElement;$('#sh').innerHTML=h;$('#ov').classList.add('on');$('#sh').classList.add('on');document.body.classList.add('lock');$('#sh').scrollTop=0;$('#sh').insertAdjacentHTML('afterbegin','<button class=x data-cl aria-label="Band karein">×</button>');fill();setTimeout(()=>{const i=$('#sh input');if(i&&innerWidth>620)i.focus()},350)}
function cl(){$('#ov').classList.remove('on');$('#sh').classList.remove('on');document.body.classList.remove('lock');if(lastF&&lastF.focus)lastF.focus()}
$('#ov').onclick=cl;addEventListener('keydown',e=>{if(e.key=='Escape')cl()});
document.addEventListener('click',e=>{const pl=e.target.closest('[data-plan]');if(pl){ps(+pl.dataset.plan);$('#seats').scrollIntoView()}if(e.target.closest('[data-cl]'))cl();if(e.target.closest('.cmb'))cm();const s=e.target.closest('.seat');if(s)pk(+s.dataset.n)});
function bad(id){const el=$(id);el.classList.add('bad');el.focus();setTimeout(()=>el.classList.remove('bad'),500)}
function conf(){if(RM)return;const c=['#fbb117','#0b2860','#16a34a','#7c6ff0','#fff'];for(let i=0;i<46;i++){const e=document.createElement('i');e.className='cf';e.style.cssText='left:'+(Math.random()*100)+'vw;background:'+c[i%5]+';animation-delay:'+(Math.random()*.5)+'s;animation-duration:'+(1.5+Math.random()*1.4)+'s;border-radius:'+(i%3?'2px':'50%');document.body.append(e);setTimeout(()=>e.remove(),3600)}}
const OKSVG='<div class="ok"><svg viewBox="0 0 64 64"><circle cx="32" cy="32" r="28"/><path d="M19 33l9 9 17-19"/></svg></div>';
function pk(n){const s=st(n);
if(s!='free'){const nm={free:'Free',pend:'Pending – owner approval baaki',busy:'Occupied',part:'Aadha booked'};const ls=SL.map((x,i)=>'<div class=it2><span>'+x+'</span><b class="'+ss(n,i)+'c">'+nm[ss(n,i)]+'</b></div>').join('');
return op('<h2>Seat '+n+'</h2><p class=mu style="margin:6px 0 12px">'+(s=='pend'?'Is time ke liye request pending hai. Owner approve karenge tab hi ye occupied hogi.':s=='busy'?'Ye seat is time ke liye occupied hai. Koi aur seat dekhiye.':'Is seat ke kuch time booked ya pending hain. Ek time chuniye ya koi aur seat dekhiye.')+'</p>'+ls+'<button class="btn blk" style="margin-top:16px" data-cl>Theek hai</button>')}
op('<h2>Seat '+n+' reserve karein</h2><div class=chips><span'+(sel==3?' class=g':'')+'>🕒 '+tlabel()+'</span><span'+(sel==3?' class=g':'')+'>₹'+PR[sel]+'</span></div><label for=nm>Aapka naam</label><input id=nm placeholder="Jaise: Rahul Kumar" autocomplete=name maxlength=60><label for=pn>Mobile number</label><input id=pn placeholder="10 digit number" inputmode=tel autocomplete=tel maxlength=14><label for=adr>Address</label><input id=adr placeholder="Gaon / mohalla, post, district" autocomplete=street-address maxlength=150>'+(OF[sel]!=PR[sel]?'<div class=sheetof>New join offer: naye students ko pehla mahina sirf ₹'+OF[sel]+' (uske baad ₹'+PR[sel]+'/mahina). Fees advance me, 1 mahine ke liye.</div>':'<p class=mu style="font-size:.82rem;margin-top:12px">Fees advance me, 1 mahine ke liye.</p>')+'<div class=err id=er></div><button class="btn blk" id=sb data-n="'+n+'" style="margin-top:6px">Request bhejein '+${JSON.stringify(I.arrow)}+'</button><p class=mu style="font-size:.8rem;margin-top:12px;text-align:center">Pehle request jaati hai, owner confirm karte hi seat pakki.</p>')}
async function post(u,d){const r=await fetch(u,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(d)});let j={};try{j=await r.json()}catch(e){}return[r.ok,j]}
function busy(b,on){b.disabled=on;b.classList.toggle('ld',on)}
document.addEventListener('click',async e=>{const b=e.target.closest('#sb');if(!b)return;const f=b.dataset.f;f=='c'?await cs(b):await bs(b)});
async function bs(b){const n=+b.dataset.n,nm=$('#nm').value.trim(),p=$('#pn').value.replace(/\\D/g,'').slice(-10);
if(nm.length<2){$('#er').textContent='Apna naam likhiye';return bad('#nm')}
if(!/^[6-9]\\d{9}$/.test(p)){$('#er').textContent='Sahi 10 digit mobile number likhiye';return bad('#pn')}
const ad=$('#adr').value.trim();if(ad.length<5){$('#er').textContent='Poora address likhiye (gaon / mohalla)';return bad('#adr')}
$('#er').textContent='';busy(b,1);
try{const[ok,j]=await post('/api/book',{seat:n,plan:sel==3?'24h':sel==2?'12h':'6h',slot:sel,name:nm,phone:p,address:ad});
if(!ok){$('#er').textContent=j.error||'Kuch gadbad hui, dobara koshish kijiye';busy(b,0);if(/booked/.test(j.error||''))load();return}
const msg=encodeURIComponent('Namaste, maine Seat '+n+' ('+tlabel()+') ke liye request bheji hai. Naam: '+nm);
keep({nm,pn:p,adr:ad});op(OKSVG+'<h2 style="text-align:center">Request mil gayi!</h2><p class=mu style="margin:8px 0 18px;text-align:center">Seat '+n+' ab <b>Pending</b> hai. Owner confirm karenge tab ye booked hogi, aur wo aapse contact karenge.</p><a class="btn wa blk" target=_blank rel=noopener href="https://wa.me/'+PHONE+'?text='+msg+'">WhatsApp par bataiye</a><button class="btn g blk" style="margin-top:10px" data-cl>Theek hai</button>');
conf();load()}catch(x){$('#er').textContent='Internet check kijiye aur dobara koshish kijiye';busy(b,0)}}
function cm(){op('<h2>Complaint likhein</h2><p class=mu style="font-size:.86rem;margin-top:6px">Sirf admission wale students. Wahi naam aur number likhiye jo admission me diya tha.</p><label for=nm>Admission wala naam</label><input id=nm placeholder="Poora naam" autocomplete=name maxlength=60><label for=pn>Registered mobile number</label><input id=pn placeholder="10 digit number" inputmode=tel autocomplete=tel maxlength=14><label for=ct>Kis baare me</label><select id=ct><option>AC / Pankha</option><option>Light</option><option>Shor</option><option>Safai</option><option>Other</option></select><label for=ms>Kya problem hai?</label><textarea id=ms rows=3 placeholder="Thoda detail me bataiye" maxlength=500></textarea><div class=err id=er></div><button class="btn blk" id=sb data-f=c style="margin-top:6px">Complaint bhejein</button>')}
async function cs(b){const nm=$('#nm').value.trim();if(nm.length<2){$('#er').textContent='Apna naam likhiye';return bad('#nm')}
if($('#ms').value.trim().length<5){$('#er').textContent='Problem thodi detail me likhiye';return bad('#ms')}
const p=$('#pn').value.replace(/\\D/g,'').slice(-10);if(!/^[6-9]\\d{9}$/.test(p)){$('#er').textContent='Registered 10 digit number likhiye';return bad('#pn')}
$('#er').textContent='';busy(b,1);
try{const[ok,j]=await post('/api/complaint',{name:nm,phone:p,category:$('#ct').value,message:$('#ms').value});
if(!ok){$('#er').textContent=j.error||'Kuch gadbad hui';busy(b,0);return}
keep({nm,pn:p});op(OKSVG+'<h2 style="text-align:center">Complaint bhej di gayi</h2><p class=mu style="margin:8px 0 18px;text-align:center">Owner jald dekhenge. Shukriya!</p><button class="btn blk" data-cl>Theek hai</button>')}catch(x){$('#er').textContent='Internet check kijiye aur dobara koshish kijiye';busy(b,0)}}
/* absent */
$('#abtn').onclick=async function(){const b=this,nm=$('#an').value.trim(),sn=$('#as').value.trim();
if(nm.length<2){$('#aer').textContent='Apna naam likhiye';return bad('#an')}
if(!(+sn>=1&&+sn<=34)){$('#aer').textContent='Seat number 1 se 34 ke beech likhiye';return bad('#as')}
$('#aer').textContent='';busy(b,1);
try{const[ok,j]=await post('/api/absent',{name:nm,seat:+sn,day:+$('#ad').value});busy(b,0);
if(!ok){$('#aer').textContent=j.error||'Kuch gadbad hui, dobara koshish kijiye';return}
keep({nm,as:sn});
op(OKSVG+'<h2 style="text-align:center">Absent mark ho gaya</h2><p class=mu style="margin:8px 0 18px;text-align:center">Seat '+j.seat+' · '+j.date+'. Owner ko message chala gaya.</p><button class="btn blk" data-cl>Theek hai</button>')}
catch(x){busy(b,0);$('#aer').textContent='Internet check kijiye aur dobara koshish kijiye'}};
/* splash + init */
const t0=Date.now();let gone=0;
function hideSp(){if(gone)return;gone=1;const s=$('#sp');s.classList.add('out');setTimeout(()=>s.remove(),1000)}
build();ps(0);
load().then(()=>setTimeout(hideSp,Math.max(0,900-(Date.now()-t0))));setTimeout(hideSp,2500);
fill();
const lk=$$('.bn a'),so=new IntersectionObserver(es=>es.forEach(e=>{if(e.isIntersecting)lk.forEach(a=>a.classList.toggle('on',a.hash=='#'+e.target.id))}),{rootMargin:'-40% 0px -55% 0px'});['top','seats','fees','absent'].forEach(i=>so.observe($('#'+i)));
setInterval(()=>{if(!document.hidden)load()},30000);
</script></body></html>`;

const ADMIN = `<!doctype html><html lang="hi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta name="robots" content="noindex,nofollow">
<title>Admin – The Success Path Library</title>${HEAD}${QRJS}
<script>try{document.documentElement.dataset.t=localStorage.t||(matchMedia('(prefers-color-scheme:dark)').matches?'dark':'light')}catch(e){}</script>
<style>${CSS}
body{background:var(--bg)}.w{max-width:880px}
.top{position:sticky;top:0;z-index:20;background:color-mix(in srgb,var(--bg) 85%,transparent);backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px);border-bottom:1px solid var(--bd)}
.top .w{display:flex;align-items:center;gap:12px;height:66px}.top img{width:40px;height:40px;border-radius:11px;background:#fff;padding:2px;object-fit:contain;box-shadow:0 6px 14px -8px #0006}
.top b{display:block;line-height:1.1;font-weight:800}.top small{color:var(--mu);font-weight:600;font-size:.7rem;letter-spacing:.08em;text-transform:uppercase}.top .sp{flex:1}
.ib{width:40px;height:40px;border-radius:50%;border:1.5px solid var(--bd);background:var(--cd);display:grid;place-items:center;cursor:pointer;transition:transform .3s var(--ease)}.ib:hover{transform:scale(1.08)}
.lgc{max-width:420px;margin:9vh auto 0;text-align:center;animation:up .8s var(--ease) both}.lgc img{width:min(260px,80%);margin-bottom:14px}
@keyframes up{from{opacity:0;transform:translateY(30px)}}
@media(min-width:900px){.tabs{flex-wrap:wrap;overflow:visible}}
.gt{margin-top:18px}.gt b{display:block;font-size:1.15rem;font-weight:800}.gt span{color:var(--mu);font-size:.84rem;font-weight:600}
.stx{display:grid;grid-template-columns:repeat(4,1fr);gap:10px;margin-top:12px}.stx div{cursor:pointer}.stx div:active{transform:scale(.97)}
.stx div{background:var(--cd);border:1px solid var(--bd);border-radius:18px;padding:14px 8px;text-align:center;box-shadow:var(--sh);animation:up .6s var(--ease) both}
.stx b{display:block;font-size:1.6rem;font-weight:800;color:var(--ac);font-variant-numeric:tabular-nums;line-height:1.1}.stx span{font-size:.72rem;color:var(--mu);font-weight:700}
.tabs{display:flex;gap:6px;margin:18px 0 4px;overflow-x:auto;scrollbar-width:none;padding-bottom:4px}
.tabs button{flex:none;background:var(--cd);border:1.5px solid var(--bd);border-radius:99px;padding:9px 15px;font-weight:700;font-size:.88rem;cursor:pointer;display:flex;gap:7px;align-items:center;transition:.25s var(--ease)}
.tabs button.on{background:var(--ac);color:var(--ac2);border-color:var(--ac);transform:translateY(-1px)}
.tabs em{font-style:normal;background:var(--bg);color:var(--tx);border-radius:99px;font-size:.74rem;padding:1px 8px;min-width:22px;text-align:center}.tabs button.on em{background:#ffffff30;color:inherit}.tabs em.hot{background:var(--no);color:#fff}
.pane{display:none}.pane.on{display:block;animation:up .45s var(--ease) both}
.it{display:flex;gap:12px;align-items:center;padding:14px 0;border-top:1px solid var(--bd);animation:up .5s var(--ease) both;animation-delay:var(--d,0s)}.it:first-child,.sh+.fr>.it{border-top:0}.it>div{flex:1;min-width:0}.it>.sb{flex:none}
.sb{width:46px;height:46px;border-radius:14px;flex:none;background:linear-gradient(135deg,#ffc94d,#fbb117);color:#0b2860;display:grid;place-items:center;font-weight:800;font-size:1.05rem}
.sb.c,.sb.ok{background:linear-gradient(135deg,#34d57a,#16a34a);color:#fff}.sb.w2,.sb.due{background:linear-gradient(135deg,#f0577a,#be123c);color:#fff}.sb.nr{background:linear-gradient(135deg,#a3aed0,#6b779d);color:#fff}
.it .m{font-size:.84rem;color:var(--mu)}.it .m a{color:var(--ac);font-weight:600;text-decoration:none}
.fs{font-weight:700}.fs.due{color:var(--no)}.fs.soon{color:#d97706}.fs.ok{color:var(--ok)}.fs.nr{color:var(--mu)}
.tag{font-size:.7rem;font-weight:800;padding:2px 9px;border-radius:99px;background:var(--pt);color:#000;margin-left:6px;vertical-align:middle}
.tag.gd{background:linear-gradient(135deg,#ffd36a,#fbb117);color:#0b2860}.tag.nv{background:#2c4fa8;color:#fff}.tag.nw{background:#16a34a;color:#fff}
.ac .btn{white-space:nowrap}.ac{display:flex;gap:6px;flex-direction:column}@media(min-width:520px){.ac{flex-direction:row;flex-wrap:wrap;justify-content:flex-end;max-width:260px}}
.em{text-align:center;padding:34px 10px;color:var(--mu)}.em b{display:block;font-size:2rem}
.gr{display:grid;gap:0}@media(min-width:520px){.gr{grid-template-columns:1fr 1fr;gap:0 12px}}
.rf{font-size:.76rem;color:var(--mu);text-align:center;margin:16px 0 40px}
.sh{font-size:.8rem;font-weight:800;letter-spacing:.06em;text-transform:uppercase;margin:18px 0 0;display:flex;gap:8px;align-items:center}.sh:first-child{margin-top:0}
.sh i{width:10px;height:10px;border-radius:50%}.sh em{font-style:normal;background:var(--bg);border-radius:99px;padding:1px 9px;font-size:.74rem}
.sm{display:grid;grid-template-columns:repeat(3,1fr);gap:8px;margin-bottom:6px}.sm div{background:var(--bg);border:1px solid var(--bd);border-radius:16px;padding:12px 6px;text-align:center}
.sm b{display:block;font-size:1.15rem;font-weight:800;color:var(--ac);font-variant-numeric:tabular-nums}.sm span{font-size:.7rem;color:var(--mu);font-weight:700}
.hist{margin:-4px 0 10px 58px;padding:10px 12px;background:var(--bg);border-radius:14px;font-size:.84rem}
.hr{display:flex;gap:10px;align-items:center;padding:6px 0;border-top:1px solid var(--bd)}.hr:first-child{border:0}.hr span{color:var(--mu)}.hr{flex-wrap:wrap}.hr b{flex:none}.rim{width:100%;border-radius:12px;border:1px solid var(--bd);margin:12px 0}.btn.wa{display:flex}
.hint{font-size:.8rem;color:var(--mu);margin-top:6px}.pv{margin-top:12px;padding:10px 12px;border-radius:12px;background:color-mix(in srgb,var(--ok) 14%,transparent);color:var(--ok);font-weight:700;font-size:.9rem}
/* modal */
#ov{position:fixed;inset:0;background:#030a1e99;backdrop-filter:blur(3px);opacity:0;pointer-events:none;transition:opacity .3s;z-index:50}#ov.on{opacity:1;pointer-events:auto}
#md{position:fixed;left:0;right:0;bottom:0;max-width:480px;margin:auto;background:var(--cd);border-radius:26px 26px 0 0;padding:12px 20px 24px;transform:translateY(108%);visibility:hidden;transition:transform .45s var(--ease),visibility .45s;z-index:60;max-height:92vh;overflow:auto}
#md.on{transform:none;visibility:visible}#md:before{content:"";display:block;width:44px;height:5px;border-radius:9px;background:var(--bd);margin:0 auto 14px}
@media(min-width:620px){#md{bottom:auto;top:50%;border-radius:26px;transform:translateY(-40%) scale(.95);opacity:0;visibility:hidden;transition:transform .4s var(--ease),opacity .3s,visibility .3s}#md.on{transform:translateY(-50%);opacity:1;visibility:visible}}
#md h2{font-size:1.25rem;font-weight:800}.mseg{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-top:6px}
#kseg [hidden]{display:none}#kseg{display:flex;gap:8px}#kseg button{flex:1;padding:12px 6px}.bal{color:var(--no);font-weight:800}.crd{color:var(--ok);font-weight:700}
.mseg button{padding:12px;border-radius:13px;border:1.5px solid var(--bd);background:var(--bg);font-weight:700;cursor:pointer;transition:.2s}.mseg button.on{background:var(--ac);color:var(--ac2);border-color:var(--ac)}
.chips{display:flex;flex-wrap:wrap;gap:8px;margin:10px 0 2px}.chips span{background:var(--bg);border:1px solid var(--bd);padding:5px 12px;border-radius:99px;font-size:.8rem;font-weight:700}
[hidden]{display:none!important}
.smap{display:grid;grid-template-columns:repeat(auto-fill,minmax(60px,1fr));gap:8px;margin-top:10px}
.smap button{border:1.5px solid var(--bd);background:var(--bg);color:var(--tx);border-radius:14px;padding:9px 2px 7px;font-weight:800;font-size:1rem;cursor:pointer;display:flex;flex-direction:column;align-items:center;gap:2px;font-family:inherit}
.smap small{font-size:.62rem;font-weight:700;opacity:.85;line-height:1.1}
.smap .p{background:#fbb11726;border-color:#fbb117}.smap .b{background:#16a34a26;border-color:#16a34a}.smap .d{background:#e11d4826;border-color:#e11d48}.smap .q{border-style:dashed;border-color:#f59e0b}
.lgd{display:flex;flex-wrap:wrap;gap:8px 14px;font-size:.76rem;font-weight:700;color:var(--mu);margin-top:12px}.lgd i{display:inline-block;width:11px;height:11px;border-radius:4px;margin-right:5px;vertical-align:-1px;border:1.5px solid}
.tabs{position:sticky;top:66px;z-index:15;background:var(--bg);padding:8px 0;margin-top:12px}.tabs button{min-height:42px}
#q{margin:0 0 10px;background:var(--cd);font-size:16px}
.btn.sm{min-height:40px}.it .m a{display:inline-block;padding:4px 0}
@media(max-width:519px){.it{flex-wrap:wrap}.it>.ac{flex-basis:100%;flex-direction:row;flex-wrap:wrap;padding-left:58px}.ac .btn{flex:1 1 auto;min-width:0;padding-left:12px;padding-right:12px}}
</style></head><body>
<div id="boot" class="em" style="padding-top:30vh">Khul raha hai…</div>
<div id="lg" class="w" hidden><div class="lgc"><img src="/logo.png" alt="The Success Path Library" width="260" height="150"><div class="cd" style="text-align:left"><h2 style="font-size:1.3rem">Admin login</h2><p class="mu" style="font-size:.9rem">Ek baar login kijiye, ye phone yaad rakhega.</p><label for="tk">Token</label><input id="tk" type="password" placeholder="Admin token" autocomplete="current-password"><div class="err" id="er"></div><button class="btn blk" id="go" style="margin-top:6px">Login</button></div></div></div>
<div id="app" hidden>
<div class="top"><div class="w"><img src="/logo-mark.png" alt=""><div><b>Admin</b><small>Success Path Library</small></div><div class="sp"></div><button class="ib" id="th" aria-label="Theme">${I.moon}</button><button class="ib" id="lo" aria-label="Logout">${I.logout}</button></div></div>
<div class="w">
<div class="gt"><b id="gt1"></b><span id="gt2"></span></div>
<div class="stx"><div data-go="pd"><b id="c1">0</b><span>Pending</span></div><div data-go="fe" style="animation-delay:.06s"><b id="c2">0</b><span>Fees due</span></div><div data-go="cp" style="animation-delay:.12s"><b id="c3">0</b><span>Complaint</span></div><div data-go="rfd" style="animation-delay:.18s"><b id="c4">0</b><span>Refund</span></div></div>
<div class="tabs" id="tabs"><button class="on" data-p="pd">Pending <em id="b1">0</em></button><button data-p="fe">Fees <em id="b2">0</em></button><button data-p="cf">Confirmed <em id="b5">0</em></button><button data-p="cp">Complaints <em id="b3">0</em></button><button data-p="ab">Absent <em id="b4">0</em></button><button data-p="rfd">Refund <em id="b7">0</em></button><button data-p="bl">Blocked <em id="b6">0</em></button><button data-p="sx">Seats <em id="b8">0</em></button><button data-p="nb">+ Naya booking</button></div>
<input id="q" type="search" placeholder="Naam, seat ya number se dhoondein" aria-label="Search">
<div class="cd pane on" id="pd"></div><div class="cd pane" id="fe"></div><div class="cd pane" id="cf"></div><div class="cd pane" id="cp"></div><div class="cd pane" id="ab"></div><div class="cd pane" id="rfd"></div><div class="cd pane" id="bl"></div><div class="cd pane" id="sx"></div>
<div class="cd pane" id="nb"><h2>Seat reserve karein</h2><p class="mu" style="font-size:.9rem">Walk-in ke liye – seat seedha confirmed hogi. Total 34 seats (1 se 34).</p>
<div class="gr"><div><label for="s">Seat number (1-34)</label><input id="s" placeholder="Jaise: 7" inputmode="numeric"></div><div><label for="t">Time</label><select id="t"></select></div><div><label for="n">Naam</label><input id="n" placeholder="Customer ka naam"></div><div><label for="p">Mobile number</label><input id="p" placeholder="10 digit number" inputmode="tel"></div></div>
<label for="ad">Address (optional)</label><input id="ad" placeholder="Gaon / mohalla, post, district">
<div class="gr"><div><label for="am">Fees mili (₹)</label><input id="am" type="number" inputmode="numeric" placeholder="Rupaye"></div><div><label for="md2">Kaise mili</label><select id="md2"><option value="cash">Cash</option><option value="upi">UPI</option><option value="">Abhi nahi mili</option></select></div></div><div class="hint" id="ah"></div>
<div class="err" id="e2"></div><button class="btn blk" id="rs" style="margin-top:6px">Reserve karein</button></div>
<div class="rf" id="rf"></div></div></div>
<div id="ov"></div><div id="md" role="dialog" aria-modal="true"></div><div id="toasts"></div>
<script>
const FM=${JSON.stringify(FEE_T)};const SL=${JSON.stringify(SL)},PR=${JSON.stringify(PRICE)},OF=${JSON.stringify(OFFER)},MASK=[1,2,3,7],PUBN=${PUBLIC},$=s=>document.querySelector(s),$$=s=>[...document.querySelectorAll(s)];let tok='',timer=0,RC=null;
${loadLogo}
${DRAW}
async function receipt(id,due,on){mo('<h2>Receipt ban rahi hai…</h2>');const[ok,d]=await api(due?'duereceipt':'receipt',{id,on});if(!ok){mc();return toast(d.error||'Error',1)}
try{await logoReady;const url=due?'':location.origin+'/r/'+d.key,cv=drawReceipt(d,LOGO,'${OWNER}',url);
const blob=await new Promise(r=>cv.toBlob(r,'image/png'));RC={file:new File([blob],d.no+'.png',{type:'image/png'})};
const msg=due?'Namaste '+d.name+', aapki Success Path Library ki fees ₹'+d.amount+' abhi tak jama nahi hui ('+d.months+'). Due receipt '+d.no+' bhej raha hu. Kripya fees jama kar dein.\\n– '+'${OWNER}'+', The Success Path Library':'Namaste '+d.name+', aapki fees ₹'+d.amount+' mil gayi. Receipt '+d.no+':\\n'+url+'\\n– '+'${OWNER}'+', The Success Path Library';
mo('<h2>'+(due?'Due receipt taiyaar':'Receipt taiyaar')+'</h2><img class=rim alt=Receipt src="'+cv.toDataURL('image/png')+'"><a class="btn wa blk" target=_blank rel=noopener href="https://wa.me/91'+E(d.phone)+'?text='+encodeURIComponent(msg)+'">'+E(d.name)+' ke WhatsApp par bhejein</a><button class="btn g blk" id=shr style="margin-top:10px">Photo share karein</button><button class="btn g blk" data-x style="margin-top:10px">Band karein</button>')}catch(e){mc();toast('Receipt nahi bani: '+e.message,1)}}
async function sharePic(){const f=RC.file;if(navigator.canShare&&navigator.canShare({files:[f]})){try{await navigator.share({files:[f]})}catch(e){}}else{const a=document.createElement('a');a.href=URL.createObjectURL(f);a.download=f.name;a.click();toast('Photo download ho gayi')}}
const E=s=>String(s==null?'':s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const lb=m=>m==7?'24 ghante (din-raat)':m==3?'12 ghante (6 AM – 6 PM)':SL.filter((_,i)=>m>>i&1).join(', ');
const ago=t=>{const m=Math.max(0,Math.round((Date.now()/1000-t)/60));return m<1?'abhi':m<60?m+' min pehle':m<1440?Math.round(m/60)+' ghante pehle':Math.round(m/1440)+' din pehle'};
const addD=(i,n)=>new Date(Date.parse(i)+n*864e5).toISOString().slice(0,10),dmy=i=>i.slice(8,10)+'/'+i.slice(5,7),diff=(a,b)=>Math.round((Date.parse(a)-Date.parse(b))/864e5),rs=n=>'₹'+Number(n||0).toLocaleString('en-IN');
const ptag=x=>(x.slots==7?'<span class="tag gd">24h</span>':x.slots==3?'<span class="tag nv">12h</span>':'')+(x.offer&&OF[x.slots]!=PR[x.slots]?'<span class="tag nw">New join</span>':'');
let D={bookings:[],payments:[],complaints:[],absences:[],stats:[],today:new Date().toISOString().slice(0,10)},PM='cash',PX=null,OPEN={};
$('#t').innerHTML=SL.concat(['12 ghante (6 AM – 6 PM)','24 ghante (din-raat)']).map((s,i)=>'<option value='+i+'>'+s+'</option>').join('');
function hintA(){const m=MASK[+$('#t').value];$('#am').value=PR[m];$('#ah').textContent='Standard '+rs(PR[m])+(OF[m]!=PR[m]?' · New join offer (pehla mahina) '+rs(OF[m]):'')+'. Jo mile wahi likhiye.'}
$('#t').onchange=hintA;hintA();
function toast(m,bad){const t=document.createElement('div');t.className='toast'+(bad?' bad':'');t.textContent=m;$('#toasts').append(t);setTimeout(()=>{t.classList.add('out');setTimeout(()=>t.remove(),400)},2800)}
document.addEventListener('pointerdown',e=>{const b=e.target.closest('.btn');if(!b)return;const r=b.getBoundingClientRect(),s=Math.max(r.width,r.height)*2,x=document.createElement('span');x.className='rp';x.style.cssText='width:'+s+'px;height:'+s+'px;left:'+(e.clientX-r.left-s/2)+'px;top:'+(e.clientY-r.top-s/2)+'px';b.append(x);setTimeout(()=>x.remove(),600)});
$('#th').onclick=()=>{const d=document.documentElement,n=d.dataset.t=='dark'?'light':'dark';d.dataset.t=n;try{localStorage.t=n}catch(e){}};
async function api(u,d){try{const h={'content-type':'application/json'};if(tok)h['x-admin-token']=tok;const r=await fetch('/api/admin/'+u,{method:d?'POST':'GET',headers:h,body:d?JSON.stringify(d):undefined});let j={};try{j=await r.json()}catch(e){}if(r.status==401&&!$('#app').hidden)show(false);return[r.ok,j,r.status]}catch(e){return[false,{error:'Internet check kijiye'},0]}}
function show(in_){$('#boot').hidden=1;$('#lg').hidden=in_;$('#app').hidden=!in_}
function enter(j){tok='';$('#tk').value='';$('#er').textContent='';show(true);ren(j);if(!timer)timer=setInterval(()=>{if(!document.hidden&&!$('#app').hidden&&!$('#md').classList.contains('on'))rf(true)},20000)}
async function login(){const b=$('#go');tok=$('#tk').value.trim();if(!tok)return;b.disabled=1;b.classList.add('ld');const[ok,j]=await api('data');b.disabled=0;b.classList.remove('ld');
if(!ok){$('#er').textContent=j.error||'Login nahi hua';tok='';return}enter(j)}
async function boot(){const[ok,j,st]=await api('data');if(ok)return enter(j);if(st==0){$('#boot').textContent='Internet nahi hai. Dobara koshish ho rahi hai…';return setTimeout(boot,4000)}show(false);if(st!=401)$('#er').textContent=j.error||''}
async function rf(q){const[ok,j]=await api('data');if(ok){ren(j);if(!q)toast('Refresh ho gaya')}}
$('#go').onclick=login;$('#tk').onkeydown=e=>{if(e.key=='Enter')login()};
$('#lo').onclick=async()=>{if(!confirm('Is phone se logout karein?'))return;const[ok,j]=await api('logout',{});if(ok)location.reload();else toast(j.error||'Error',1)};
$('#tabs').onclick=e=>{const b=e.target.closest('button');if(!b)return;$$('#tabs button').forEach(x=>x.classList.toggle('on',x==b));$$('.pane').forEach(p=>p.classList.toggle('on',p.id==b.dataset.p))};
/* fees status */
function fs(x){const T=D.today;if(!x.paid_till)return{c:'nr',t:'Fees record nahi daala',s:2};const d=diff(x.paid_till,T);
if(d<0)return{c:'due',t:(-d)+' din late · '+dmy(x.paid_till)+' ko khatam hui',s:0};if(d==0)return{c:'soon',t:'Aaj last din',s:1};if(d<=3)return{c:'soon',t:d+' din me khatam · '+dmy(x.paid_till),s:1};return{c:'ok',t:d+' din baaki · '+dmy(x.paid_till)+' tak',s:3}}
const wst=x=>x.paid_till&&x.wa_for==x.paid_till?(x.inf_for==x.paid_till?'<div class=m>✅ Owner ko bataya – seat safe hai</div>':'<div class=m>📩 Message gaya '+dmy(x.wa_at)+' · '+dmy(addD(x.wa_at,7))+' tak intezaar, uske baad seat aap khud hatayenge</div>'):'';
function wa(x,f){const n=x.name,m=f.c=='due'?FM.replace('{n}',n):f.c=='nr'?'Namaste '+n+', Success Path Library ki fees jama karni baaki hai. Kripya fees jama kar dein. Dhanyawad.':'Namaste '+n+', aapki Success Path Library ki fees '+dmy(x.paid_till)+' ko khatam ho rahi hai. Kripya renew kar lein. Dhanyawad.';return'https://wa.me/91'+x.phone+'?text='+encodeURIComponent(m)}
const hist=id=>{const l=D.payments.filter(p=>p.booking_id==id);return l.map((p,i)=>'<div class=hr><span>'+dmy(p.paid_on)+'</span><b>'+rs(p.amount)+'</b><span>'+(p.mode=='upi'?'UPI':'Cash')+'</span><span>'+E(p.months||'')+' · '+dmy(p.valid_from)+' se '+dmy(p.valid_till)+'</span>'+'<button class="btn g sm" data-rc='+p.id+'>Receipt</button>'+(i==0?'<button class="btn g sm" data-a=undopay data-q="Ye payment undo karein?" data-id='+p.id+'>Undo</button>':'')+'</div>').join('')||'<span class=mu>Abhi tak koi payment nahi</span>'};
function ren(j){D=j;const b=j.bookings,T=j.today,ab=j.absences||[],pn=b.filter(x=>x.status=='pending'),cf=b.filter(x=>x.status=='confirmed'),op=j.complaints.filter(c=>c.status=='open');
const empty=(i,t)=>'<div class=em><b>'+i+'</b>'+t+'</div>';
const row=(x,a,i,c,extra)=>'<div class=it style="--d:'+Math.min(i,8)*.05+'s"><div class="sb '+c+'">'+x.seat+'</div><div><b>'+E(x.name)+'</b>'+ptag(x)+'<div class=m>'+lb(x.slots)+' · '+ago(x.created_at)+'</div>'+(extra||'')+(x.address?'<div class=m>📍 '+E(x.address)+'</div>':'')+'<div class=m><a href="tel:'+E(x.phone)+'">'+E(x.phone)+'</a> · <a target=_blank rel=noopener href="https://wa.me/91'+E(x.phone)+'">WhatsApp</a></div></div><div class=ac>'+a+'</div></div>';
/* pending */
$('#pd').innerHTML=pn.map((x,i)=>row(x,'<button class="btn sm" data-pay='+x.id+' data-k=confirm>Confirm</button><button class="btn g sm" data-a=free data-q="Request reject karein?" data-id='+x.id+'>Reject</button>',i,'','<div class="m fs ok">Fees: '+rs((x.offer?OF:PR)[x.slots])+(x.offer&&OF[x.slots]!=PR[x.slots]?' (New join offer)':'')+'</div>')).join('')||empty('🎉','Koi pending request nahi');
/* confirmed */
$('#cf').innerHTML=cf.map((x,i)=>{const f=fs(x);return row(x,'<button class="btn g sm" data-a=free data-q="Seat free karein?" data-id='+x.id+'>Seat free karein</button>',i,'c','<div class="m fs '+f.c+'">'+f.t+'</div>')}).join('')||empty('🪑','Abhi koi confirmed booking nahi');
/* fees */
const fr=cf.filter(x=>x.seat<=PUBN).map(x=>({x,f:fs(x)})).sort((a,c)=>a.f.s-c.f.s||(a.x.paid_till||'').localeCompare(c.x.paid_till||'')||a.x.seat-c.x.seat);
const G=[['due','Due ho gayi','var(--no)'],['soon','Jaldi due','#f59e0b'],['nr','Fees record nahi','#6b779d'],['ok','Sab theek','var(--ok)']];
const sv=m=>(j.stats.find(s=>s.mode==m)||{}).s||0,tot=sv('cash')+sv('upi'),cnt=j.stats.reduce((a,s)=>a+s.c,0);
let h='<div class=sm><div><b>'+rs(tot)+'</b><span>Is mahine ('+cnt+')</span></div><div><b>'+rs(sv('cash'))+'</b><span>Cash</span></div><div><b>'+rs(sv('upi'))+'</b><span>UPI</span></div></div>';
G.forEach(g=>{const l=fr.filter(r=>r.f.c==g[0]);if(!l.length)return;h+='<div class=sh><i style="background:'+g[2]+'"></i>'+g[1]+' <em>'+l.length+'</em></div>'+l.map(({x,f},i)=>'<div class=fr><div class=it style="--d:'+Math.min(i,8)*.04+'s"><div class="sb '+f.c+'">'+x.seat+'</div><div><b>'+E(x.name)+'</b>'+ptag(x)+'<div class="m fs '+f.c+'">'+f.t+'</div>'+wst(x)+(x.bal>0?'<div class="m bal">Baaki: '+rs(x.bal)+'</div>':'')+(x.credit>0?'<div class="m crd">Refund credit: '+rs(x.credit)+' (agli fees me se katega)</div>':'')+'<div class=m>'+lb(x.slots)+' · <a href="tel:'+E(x.phone)+'">'+E(x.phone)+'</a></div></div><div class=ac><button class="btn sm" data-pay='+x.id+' data-k=pay>Fees mili</button>'+(f.c=='due'?'<button class="btn g sm" data-a=inform data-id='+x.id+'>'+(x.inf_for==x.paid_till?'Safe hatao':'Owner ko bataya')+'</button>':'')+(f.c=='due'||f.c=='nr'?'<button class="btn g sm" data-due='+x.id+'>Due receipt</button>':'')+(f.c!='ok'?'<a class="btn g sm" target=_blank rel=noopener href="'+wa(x,f)+'">Reminder</a>':'')+(/demo/i.test(x.name)?'<button class="btn g sm" data-a=remindtest data-id='+x.id+'>🧪 Test</button>':'')+'<button class="btn g sm" data-h='+x.id+'>History</button></div></div><div class=hist id=h'+x.id+(OPEN[x.id]?'':' hidden')+'>'+hist(x.id)+'</div></div>').join('')});
$('#fe').innerHTML=h+(fr.length?'':empty('💰','Abhi koi confirmed student nahi'));
/* complaints + absent */
$('#cp').innerHTML=j.complaints.map((c,i)=>'<div class=it style="--d:'+Math.min(i,8)*.05+'s"><div class="sb w2">'+(c.seat||'!')+'</div><div><b>'+E(c.category)+'</b>'+(c.status=='open'?'<span class=tag>open</span>':'')+'<div>'+E(c.message)+'</div><div class=m>'+E(c.name)+' · <a href="tel:'+E(c.phone)+'">'+E(c.phone)+'</a> · '+ago(c.created_at)+'</div></div>'+(c.status=='open'?'<button class="btn sm" data-a=resolve data-id='+c.id+'>Resolved</button>':'')+'</div>').join('')||empty('✨','Koi complaint nahi');
const abRow=(x,i)=>'<div class=it style="--d:'+Math.min(i,8)*.05+'s"><div class="sb w2">'+x.seat+'</div><div><b>'+E(x.name)+'</b><span class="tag">'+(x.date==T?'Aaj':dmy(x.date))+'</span><div class=m>'+lb(x.slots)+' · '+ago(x.created_at)+' bataya</div></div></div>',abN=ab.filter(x=>x.date>=T).reverse(),abP=ab.filter(x=>x.date<T);
$('#ab').innerHTML=(ab.length?'<p class=mu style="font-size:.84rem;margin:0 0 10px">Absent ka record 1 mahine tak rehta hai, uske baad apne aap hat jata hai.</p>':'')+(abN.length?'<div class=sh><i style="background:#f59e0b"></i>AAJ / AANE WALE <em>'+abN.length+'</em></div>'+abN.map(abRow).join(''):'')+(abP.length?'<div class=sh><i style="background:#94a3b8"></i>PICHHLE 1 MAHINE <em>'+abP.length+'</em></div>'+abP.map((x,i)=>abRow(x,i+abN.length)).join(''):'')||empty('✅','Koi absent nahi');
const rl=j.refunds||[],rm={ok:'',over:'Zyada din absent – refund nahi',cool:'Pichhla refund abhi liya hua hai – agle 2 mahine nahi',unpaid:'Pehle is mahine ki fees poori jama honi chahiye',exp:'Mahina khatam hone ke 5 din ke andar fees jama nahi hui – refund expire'};
$('#rfd').innerHTML='<p class=mu style="font-size:.84rem;margin:0 0 12px">12 ghante: 1 se 5 din absent. 24 ghante: 1 se 7 din absent. Paisa wapas nahi hota, agli fees me se katta hai. Ek baar lene ke baad agle 2 mahine nahi. Mahina khatam hone ke 5 din ke andar fees jama ho tabhi refund milta hai.</p>'+(rl.map((r,i)=>'<div class=it style="--d:'+Math.min(i,8)*.05+'s"><div class="sb '+(r.st=='ok'?'c':'w2')+'">'+r.seat+'</div><div><b>'+E(r.name)+'</b><span class=tag>'+(r.slots==7?'24 ghante':'12 ghante')+'</span><div class=m>'+dmy(r.start)+' se '+dmy(r.till)+' · '+r.n+' din absent (max '+r.max+')</div>'+(r.st=='ok'?'<div class="m crd">Refund: '+rs(r.amount)+' (fees '+rs(r.base)+' ÷ 30 × '+r.n+')</div>':'<div class=m>'+rm[r.st]+'</div>')+'</div>'+(r.st=='ok'?'<button class="btn sm" data-a=refund data-q="'+rs(r.amount)+' ka refund credit lagayein?" data-id='+r.cid+'>Refund lagao</button>':'')+'</div>').join('')||empty('✅','Abhi koi refund nahi banta'));
$('#b7').textContent=rl.filter(r=>r.st=='ok').length;
const due=fr.filter(r=>r.f.c=='due').length,warn=fr.filter(r=>r.f.c!='ok').length;
$('#c1').textContent=$('#b1').textContent=pn.length;$('#c2').textContent=due;$('#b2').textContent=warn;$('#b5').textContent=cf.length;$('#c3').textContent=$('#b3').textContent=op.length;$('#b4').textContent=ab.filter(x=>x.date>=T).length;
const bl=j.blocked||[];$('#b6').textContent=bl.length;
$('#bl').innerHTML=bl.map(x=>'<div class=it><div class="sb nr">⛔</div><div><b style="word-break:break-all">'+E(x.ip.startsWith('d:')?'Phone · Code '+x.ip.slice(2,6):x.ip.replace(/^[an]:/,''))+'</b><div class=m>'+(x.ip.startsWith('a:')?'Galat admin token':'Zyada requests')+' · '+Math.ceil((x.until-Date.now()/1000)/3600)+' ghante baaki</div></div><button class="btn sm" data-a=unblock data-ip="'+E(x.ip)+'">Unblock</button></div>').join('')||empty('🛡️','Koi blocked nahi');
$('#c4').textContent=rl.filter(r=>r.st=='ok').length;
const sm={};b.filter(x=>x.seat<=PUBN).forEach(x=>{(sm[x.seat]=sm[x.seat]||[]).push(x)});let nb=0,sh='';
for(let n=1;n<=PUBN;n++){const l=sm[n]||[],c=l.filter(x=>x.status=='confirmed'),p=l.filter(x=>x.status=='pending');let cl='',tx='Khali';
if(c.length){nb++;const mk=c.reduce((a,x)=>a|x.slots,0);cl=mk>=3?'b':'p';tx=mk==7?'24h':mk==3?'12h':'6h';if(c.some(x=>fs(x).c=='due'))cl='d'}else if(p.length){cl='q';tx='Pending'}
sh+='<button class="'+cl+'" data-seat='+n+'>'+n+'<small>'+tx+'</small></button>'}
$('#b8').textContent=nb+'/'+PUBN;
$('#sx').innerHTML='<h2 style="font-size:1.1rem">Seat map</h2><p class=mu style="font-size:.84rem;margin:0">Seat par dabaiye: booked ho to uski fees, khali ho to naya booking khulega.</p><div class=smap>'+sh+'</div><div class=lgd><span><i style="background:transparent;border-color:var(--bd)"></i>Khali</span><span><i style="background:#16a34a26;border-color:#16a34a"></i>Booked</span><span><i style="background:#fbb11726;border-color:#fbb117"></i>6h (aadhi)</span><span><i style="background:#e11d4826;border-color:#e11d48"></i>Fees due</span><span><i style="border-style:dashed;border-color:#f59e0b"></i>Pending</span></div>';
{const d=new Date(),h=d.getHours();$('#gt1').textContent='Namaste, ${OWNER}';$('#gt2').textContent=d.toLocaleDateString('en-IN',{weekday:'long',day:'numeric',month:'long'})+' · '+nb+' seat booked, '+(PUBN-nb)+' khali'}
find();
$('#b1').classList.toggle('hot',pn.length>0);$('#b2').classList.toggle('hot',due>0);$('#b3').classList.toggle('hot',op.length>0);
$('#rf').textContent='Last update: '+new Date().toLocaleTimeString('en-IN',{hour:'2-digit',minute:'2-digit'})+' · har 20 sec me auto refresh'}
/* pay modal */
function mo(h){$('#md').innerHTML=h;$('#ov').classList.add('on');$('#md').classList.add('on');document.body.classList.add('lock')}
function mc(){$('#ov').classList.remove('on');$('#md').classList.remove('on');document.body.classList.remove('lock')}
$('#ov').onclick=mc;addEventListener('keydown',e=>{if(e.key=='Escape')mc()});
const endM=on=>{const[y,m,d]=on.split('-').map(Number),l=new Date(Date.UTC(y,m+1,0)).getUTCDate();return new Date(Date.UTC(y,m,Math.min(d,l))).toISOString().slice(0,10)},MNm=['January','February','March','April','May','June','July','August','September','October','November','December'],mn=i=>MNm[+i.slice(5,7)-1]+' '+i.slice(0,4);
function pcalc(set){const x=D.bookings.find(b=>b.id==PX.id),on=$('#pd2').value||D.today,late=!!(x.paid_till&&x.paid_till<on),first=!x.paid_till,off=first&&x.offer&&OF[x.slots]!=PR[x.slots],b1=(off?OF:PR)[x.slots]||400,cr=+x.credit||0,bal=+x.bal||0;
if(PX.kind=='m2'&&!late)PX.kind='m1';if(PX.kind=='bal'&&!bal)PX.kind='m1';
const m2=$('#k2');if(m2)m2.hidden=!late;$$('#kseg button').forEach(b=>b.classList.toggle('on',b.dataset.k2==PX.kind));
let need,t;if(PX.kind=='bal'){need=bal;t='Sirf pichhla baaki jama hoga. Seat ki date nahi badlegi.'}
else{need=bal+(b1-Math.min(cr,b1))+(PX.kind=='m2'?(PR[x.slots]||400):0);t=PX.kind=='m2'?'2 mahine: '+mn(x.paid_till)+' + '+mn(on)+'. Seat '+dmy(endM(on))+' tak.':'Fees '+dmy(on)+' se '+dmy(endM(on))+' tak chalegi (1 mahina)'}
PX.need=need;if(set)$('#pa').value=need;$('#pv').textContent=t;pshort()}
function pshort(){const a=Math.round(+$('#pa').value)||0,n=PX.need||0,e=$('#pv2');if(!e)return;e.textContent=a>0&&a<n?'Baaki rahega '+rs(n-a)+' (baad me jama kar sakte hain)':(a>n&&n>0?'Dhyan do: fees '+rs(n)+' hai, aap '+rs(a)+' daal rahe hain. Receipt me poora '+rs(a)+' aayega.':'');e.hidden=!e.textContent}
function pvw(){pcalc(0)}
function openPay(id,k){const x=D.bookings.find(b=>b.id==id);if(!x)return;PX={id,k,kind:'m1'};PM='cash';const bal=+x.bal||0,cr=+x.credit||0,exp=x.paid_till&&x.paid_till<D.today;if(bal>0&&!exp)PX.kind='bal';
mo('<h2>'+(k=='confirm'?'Confirm + fees':'Fees mili')+'</h2><div class=chips><span>Seat '+x.seat+'</span><span>'+E(x.name)+'</span><span>'+lb(x.slots)+'</span></div>'+
(bal>0?'<div class="hint bal">Pichhla baaki: '+rs(bal)+'</div>':'')+(cr>0?'<div class="hint crd">Refund credit '+rs(cr)+' is fees me se kat jayega</div>':'')+
(x.paid_till?'<label>Kya jama ho raha hai</label><div class=mseg id=kseg><button data-k2=bal'+(bal>0?'':' hidden')+'>Sirf baaki</button><button data-k2=m1>1 mahina</button><button data-k2=m2 id=k2>2 mahine</button></div>':'')+
'<label for=pa>Kitne rupaye mile (₹)</label><input id=pa type=number inputmode=numeric min=1><div class=hint id=pv2 hidden style="color:var(--no);font-weight:700"></div>'+
'<label>Kaise mile</label><div class=mseg><button class=on data-m=cash>Cash</button><button data-m=upi>UPI</button></div>'+
'<label for=pd2>Kis din mile</label><input id=pd2 type=date value='+D.today+' max='+D.today+'><div class=pv id=pv></div><div class=err id=pe></div>'+
'<button class="btn blk" id=psv style="margin-top:6px">Fees mili – Save</button>'+(k=='confirm'?'<button class="btn g blk" id=pskip style="margin-top:10px">Bina fees ke confirm karein</button>':'')+'<button class="btn g blk" data-x style="margin-top:10px">Cancel</button>');pcalc(1)}
document.addEventListener('input',e=>{if(e.target.id=='pd2')pcalc(1);if(e.target.id=='pa')pshort()});
document.addEventListener('click',async e=>{const t=e.target;
if(t.closest('[data-x]'))return mc();
if(t.closest('#shr'))return sharePic();
const db=t.closest('[data-due]');if(db){const x=D.bookings.find(q=>q.id==db.dataset.due);mo('<h2>Due receipt</h2><div class=chips><span>Seat '+x.seat+'</span><span>'+E(x.name)+'</span></div><label for=dd>Receipt ki date (khud badal sakte hain)</label><input id=dd type=date value='+D.today+'><div class=hint>Is date ko receipt par "Issued on" aur "Fees not received till" me likha jayega.</div><button class="btn blk" id=ddg data-id='+x.id+' style="margin-top:12px">Receipt banao</button><button class="btn g blk" data-x style="margin-top:10px">Cancel</button>');return}
const dg=t.closest('#ddg');if(dg){const v=$('#dd').value;if(!v)return toast('Date chuniye',1);return receipt(+dg.dataset.id,1,v)}const rb=t.closest('[data-rc]');if(rb)return receipt(+rb.dataset.rc);
const kb=t.closest('[data-k2]');if(kb){PX.kind=kb.dataset.k2;return pcalc(1)}
const m=t.closest('[data-m]');if(m){PM=m.dataset.m;$$('.mseg button').forEach(b=>b.classList.toggle('on',b==m));return}
const pb=t.closest('[data-pay]');if(pb)return openPay(+pb.dataset.pay,pb.dataset.k||'pay');
const hb=t.closest('[data-h]');if(hb){const id=hb.dataset.h,el=$('#h'+id);el.hidden=!el.hidden;OPEN[id]=!el.hidden;return}
const sv=t.closest('#psv'),sk=t.closest('#pskip');
if(sv||sk){const btn=sv||sk,a=Math.round(+$('#pa').value);if(sv&&!(a>0)){$('#pe').textContent='Rupaye likhiye';return}
btn.disabled=1;btn.classList.add('ld');const body={id:PX.id};if(sv){body.amount=a;body.mode=PM;body.paid_on=$('#pd2').value||D.today;body.kind=PX.kind}
const[ok,j]=await api(PX.k=='confirm'?'confirm':'pay',body);if(!ok){$('#pe').textContent=j.error||'Error';btn.disabled=0;btn.classList.remove('ld');return}
mc();toast(sv?rs(a)+' mile'+(j.till?' · '+dmy(j.till)+' tak':''):'Seat confirm ho gayi ✓');rf(true);if(j.pay_id)receipt(j.pay_id);return}
const b=t.closest('[data-a]');if(!b)return;if(b.dataset.q&&!confirm(b.dataset.q))return;b.disabled=1;b.classList.add('ld');
const[ok,j]=await api(b.dataset.a,{id:+b.dataset.id,ip:b.dataset.ip});if(!ok){toast(j.error||'Error',1);b.disabled=0;b.classList.remove('ld');return}
toast({free:'Seat free ho gayi',resolve:'Complaint resolved ✓',undopay:'Payment undo ho gayi',unblock:'Unblock ho gaya',inform:'Update ho gaya ✓',remindtest:'Telegram check kijiye ✓',refund:'Refund credit lag gaya ✓'}[b.dataset.a]||'Done');rf(true)});
$('#rs').onclick=async()=>{const b=$('#rs'),v=+$('#t').value,md=$('#md2').value;b.disabled=1;b.classList.add('ld');
const[ok,j]=await api('book',{seat:$('#s').value,plan:v==3?'24h':v==2?'12h':'6h',slot:v,name:$('#n').value,phone:$('#p').value,address:$('#ad').value,amount:md?$('#am').value:0,mode:md});b.disabled=0;b.classList.remove('ld');
if(!ok){$('#e2').textContent=j.error||'Error';return}$('#e2').textContent='';['s','n','p','ad'].forEach(i=>$('#'+i).value='');hintA();toast('Seat reserve ho gayi ✓');rf(true);if(j.pay_id)receipt(j.pay_id)};
function find(){const v=$('#q').value.trim().toLowerCase();$$('#pd .it,#cf .it,#cp .it,#ab .it,#fe .fr').forEach(el=>{const t=el.querySelector('.it')||el,sb=t.querySelector('.sb'),m=!v||(/^\\d{1,2}$/.test(v)?sb&&sb.textContent==v:el.textContent.toLowerCase().includes(v));el.style.display=m?'':'none'})}
$('#q').oninput=find;
function go(p){const b=$('#tabs button[data-p='+p+']');if(b)b.click()}
document.addEventListener('click',e=>{const g=e.target.closest('[data-go]');if(g){$('#q').value='';find();go(g.dataset.go);return}
const st=e.target.closest('[data-seat]');if(!st)return;const n=st.dataset.seat,l=(D.bookings||[]).filter(x=>x.seat==n);
if(l.some(x=>x.status=='confirmed')){go('fe');$('#q').value=n}else if(l.length){go('pd');$('#q').value=n}else{$('#q').value='';go('nb');$('#s').value=n}
find();window.scrollTo({top:0,behavior:'smooth'})});
boot();
</script></body></html>`;

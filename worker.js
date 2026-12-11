// The Success Path Library - single Cloudflare Worker (site + API + admin)
// Bindings: DB (D1). Secrets: ADMIN_TOKEN, TG_TOKEN, TG_CHAT_ID
const SL = ['6 AM – 12 PM', '12 PM – 6 PM'];
const TOTAL = 30, PHONE = '919031723800';
const ACTIVE = "(status='confirmed' OR (status='pending' AND created_at>unixepoch()-86400))";
const J = (d, s = 200) => new Response(JSON.stringify(d), { status: s, headers: { 'content-type': 'application/json' } });
const H = (s) => new Response(s, { headers: { 'content-type': 'text/html;charset=utf-8' } });
const ph = (v) => String(v || '').replace(/\D/g, '').slice(-10);
const label = (m) => (m === 3 ? 'Full day (24 hrs)' : SL.filter((_, i) => (m >> i) & 1).join(', '));

async function tg(env, text) {
  if (!env.TG_TOKEN || !env.TG_CHAT_ID) return;
  await fetch('https://api.telegram.org/bot' + env.TG_TOKEN + '/sendMessage', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ chat_id: env.TG_CHAT_ID, text }),
  }).catch(() => {});
}

async function book(b, env, ctx, admin) {
  const seat = +b.seat, slot = +b.slot, full = b.plan === '24h';
  const name = String(b.name || '').trim().slice(0, 60), phone = ph(b.phone);
  if (!(seat >= 1 && seat <= TOTAL)) return J({ error: 'Seat number galat hai' }, 400);
  if (!full && !(slot >= 0 && slot <= 1)) return J({ error: 'Time slot chuniye' }, 400);
  if (name.length < 2) return J({ error: 'Naam likhiye' }, 400);
  if (!/^[6-9]\d{9}$/.test(phone)) return J({ error: 'Sahi 10 digit number likhiye' }, 400);
  const m = full ? 3 : 1 << slot;
  const hit = await env.DB.prepare('SELECT 1 FROM bookings WHERE seat=? AND (slots&?)!=0 AND ' + ACTIVE).bind(seat, m).first();
  if (hit) return J({ error: 'Ye seat is time pe pehle se booked hai' }, 409);
  await env.DB.prepare('INSERT INTO bookings(seat,slots,name,phone,status) VALUES(?,?,?,?,?)')
    .bind(seat, m, name, phone, admin ? 'confirmed' : 'pending').run();
  if (!admin) ctx.waitUntil(tg(env, '🪑 Naya seat request\nSeat ' + seat + ' · ' + label(m) + ' · ₹' + (full ? 600 : 300) +
    '\nNaam: ' + name + '\nPhone: ' + phone + '\n\nAdmin portal me confirm kijiye.'));
  return J({ ok: true });
}

export default {
  async fetch(req, env, ctx) {
    const p = new URL(req.url).pathname, post = req.method === 'POST';
    if (p === '/') return H(HOME);
    if (p === '/admin') return H(ADMIN);
    try {
      if (p === '/api/seats') return J((await env.DB.prepare('SELECT seat,slots,status FROM bookings WHERE ' + ACTIVE).all()).results);
      if (post && p === '/api/book') return book(await req.json(), env, ctx, false);
      if (post && p === '/api/complaint') {
        const b = await req.json(), msg = String(b.message || '').trim().slice(0, 500), name = String(b.name || '').trim().slice(0, 60);
        if (msg.length < 5 || name.length < 2) return J({ error: 'Naam aur complaint likhiye' }, 400);
        await env.DB.prepare('INSERT INTO complaints(name,phone,seat,category,message) VALUES(?,?,?,?,?)')
          .bind(name, ph(b.phone), +b.seat || null, String(b.category || 'Other').slice(0, 20), msg).run();
        ctx.waitUntil(tg(env, '⚠️ Nayi complaint (' + b.category + ')\nNaam: ' + name + '\nPhone: ' + ph(b.phone) +
          (b.seat ? '\nSeat: ' + (+b.seat) : '') + '\n' + msg));
        return J({ ok: true });
      }
      if (p.startsWith('/api/admin/')) {
        const t = req.headers.get('x-admin-token');
        if (!env.ADMIN_TOKEN || t !== env.ADMIN_TOKEN) return J({ error: 'Token galat hai' }, 401);
        if (p === '/api/admin/data') return J({
          bookings: (await env.DB.prepare('SELECT * FROM bookings WHERE ' + ACTIVE + ' ORDER BY seat').all()).results,
          complaints: (await env.DB.prepare("SELECT * FROM complaints ORDER BY (status='open') DESC, id DESC LIMIT 50").all()).results,
        });
        const b = post ? await req.json() : {};
        if (post && p === '/api/admin/book') return book(b, env, ctx, true);
        if (post && p === '/api/admin/confirm') await env.DB.prepare("UPDATE bookings SET status='confirmed' WHERE id=?").bind(+b.id).run();
        if (post && p === '/api/admin/free') await env.DB.prepare('DELETE FROM bookings WHERE id=?').bind(+b.id).run();
        if (post && p === '/api/admin/resolve') await env.DB.prepare("UPDATE complaints SET status='resolved' WHERE id=?").bind(+b.id).run();
        return J({ ok: true });
      }
    } catch (e) { return J({ error: 'Server error' }, 500); }
    return new Response('Not found', { status: 404 });
  },
};

const CSS = `
:root{--bg:#f4f6fb;--cd:#fff;--tx:#161b33;--mu:#667;--ac:#3a46c9;--ac2:#fff;--bd:#dfe3f0;--ok:#16a34a;--pt:#f59e0b;--no:#dc2626}
[data-t=dark]{--bg:#0d1020;--cd:#171b33;--tx:#e8ebff;--mu:#9aa3c7;--ac:#8c97ff;--ac2:#0d1020;--bd:#2a3054}
*{box-sizing:border-box;margin:0}html{scroll-behavior:smooth}
body{font:16px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:var(--bg);color:var(--tx);transition:background .3s,color .3s}
.w{max-width:560px;margin:auto;padding:16px}
button,input,select,textarea{font:inherit;color:inherit}
.btn{background:var(--ac);color:var(--ac2);border:0;border-radius:12px;padding:12px 18px;font-weight:600;cursor:pointer;transition:transform .15s,opacity .2s}
.btn:active{transform:scale(.97)}.btn.g{background:transparent;color:var(--ac);border:1.5px solid var(--ac)}
.cd{background:var(--cd);border:1px solid var(--bd);border-radius:16px;padding:16px;margin-top:14px}
input,select,textarea{width:100%;padding:12px;border-radius:10px;border:1.5px solid var(--bd);background:var(--bg);margin-top:8px;outline:0;transition:border .2s}
input:focus,select:focus,textarea:focus,button:focus-visible{border-color:var(--ac);outline:2px solid var(--ac);outline-offset:2px}
h2{font-size:1.05rem;margin-bottom:4px}.mu{color:var(--mu);font-size:.9rem}
@media(prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important}}`;

const HOME = `<!doctype html><html lang="hi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>The Success Path Library – Belsand, Sitamarhi</title><meta name="description" content="Seat dekhiye aur reserve kijiye – The Success Path Library, Kothi Chowk, Belsand.">
<style>${CSS}
header{display:flex;align-items:center;gap:14px;padding:8px 0}
#logo{width:56px;height:56px;border-radius:16px;background:var(--ac);color:var(--ac2);display:grid;place-items:center;font-weight:800;font-size:1.2rem;overflow:hidden;flex:none}
#logo img{width:100%;height:100%;object-fit:cover}
h1{font-size:1.35rem;line-height:1.2}#tg{margin-left:auto;background:none;border:1.5px solid var(--bd);border-radius:50%;width:40px;height:40px;cursor:pointer}
.big{display:flex;align-items:baseline;gap:8px;margin-top:6px}.big b{font-size:3rem;line-height:1;color:var(--ac);font-variant-numeric:tabular-nums}
#ch{display:flex;gap:8px;overflow-x:auto;padding:12px 0 4px;scrollbar-width:none}
#ch button{flex:none;border:1.5px solid var(--bd);background:var(--cd);border-radius:99px;padding:8px 14px;cursor:pointer;transition:.2s}
#ch button.on{background:var(--ac);color:var(--ac2);border-color:var(--ac)}
.row{display:flex;gap:8px;justify-content:center;margin:8px 0}.row i{width:18px}
.seat{width:44px;height:44px;border-radius:12px 12px 6px 6px;border:0;font-weight:700;color:#fff;cursor:pointer;animation:pop .45s cubic-bezier(.3,1.6,.5,1) both;transition:transform .15s,background .3s}
.seat:hover{transform:translateY(-3px)}.free{background:var(--ok)}.pend{background:var(--pt)}.part{background:#7c6ff0}.busy{background:var(--no);opacity:.85}
.it2{display:flex;justify-content:space-between;padding:9px 0;border-top:1px solid var(--bd)}.freec{color:var(--ok)}.pendc{color:var(--pt)}.busyc{color:var(--no)}
@keyframes pop{from{opacity:0;transform:scale(.4) translateY(10px)}}
.lg{display:flex;gap:14px;justify-content:center;font-size:.8rem;color:var(--mu);margin-top:10px}.lg s{display:inline-block;width:10px;height:10px;border-radius:3px;margin-right:5px;text-decoration:none}
.pr{display:flex;gap:10px}.pr div{flex:1;text-align:center;padding:12px;border-radius:12px;background:var(--bg)}.pr b{display:block;font-size:1.5rem;color:var(--ac)}
#ov{position:fixed;inset:0;background:#0007;opacity:0;pointer-events:none;transition:.3s;z-index:5}#ov.on{opacity:1;pointer-events:auto}
#sh{position:fixed;left:0;right:0;bottom:0;max-width:560px;margin:auto;background:var(--cd);border-radius:22px 22px 0 0;padding:20px;transform:translateY(105%);transition:transform .4s cubic-bezier(.2,.9,.3,1);z-index:6;max-height:90vh;overflow:auto}
#sh.on{transform:none}#er{color:var(--no);font-size:.9rem;margin-top:8px;min-height:1.2em}
footer{text-align:center;padding:28px 0 40px;color:var(--mu);font-size:.85rem}footer a{color:var(--ac)}</style></head><body><div class="w">
<header><div id="logo">SP</div><h1>The Success Path Library</h1><button id="tg" onclick="th()" aria-label="Theme">◐</button></header>
<div class="cd"><div class="mu">Abhi free seats</div><div class="big"><b id="cnt">–</b><span class="mu">/ 30</span></div>
<div class="mu" style="margin-top:12px">Pehle time chuniye</div><div id="ch"></div><div id="map"></div>
<div class="lg"><span><s style="background:var(--ok)"></s>Free</span><span><s style="background:var(--pt)"></s>Pending</span><span><s style="background:var(--no)"></s>Occupied</span><span><s style="background:#7c6ff0"></s>Aadha booked</span></div></div>
<div class="cd"><h2>Fees</h2><div class="pr"><div><b>₹300</b><span class="mu">6 ghante</span></div><div><b>₹600</b><span class="mu">24 ghante</span></div></div></div>
<div class="cd"><h2>Library se baat kijiye</h2><p class="mu">Kothi Chowk, Belsand, Sitamarhi</p>
<div class="pr" style="margin-top:10px"><a class="btn" style="text-align:center;text-decoration:none" href="tel:+919031723800">Call karein</a><a class="btn g" style="text-align:center;text-decoration:none" href="https://wa.me/${PHONE}">WhatsApp</a></div>
<button class="btn g" style="width:100%;margin-top:10px" onclick="cm()">Complaint likhein</button></div>
<footer><b>The Success Path Library</b><br>Kothi Chowk, Belsand, Sitamarhi<br><a href="tel:+919031723800">+91 90317 23800</a><br><br>© 2026 All rights reserved</footer></div>
<div id="ov" onclick="cl()"></div><div id="sh"></div>
<script>
const LOGO='';/* logo ka image URL yahan daaliye, jaise 'https://.../logo.png' */
const SL=${JSON.stringify(SL)},ROWS=5,COLS=6,AISLE=3,$=s=>document.querySelector(s);
let sel=0,bk=[];
if(LOGO)$('#logo').innerHTML='<img src="'+LOGO+'" alt="Logo">';
function th(){const d=document.documentElement,n=d.dataset.t=='dark'?'light':'dark';d.dataset.t=n;try{localStorage.t=n}catch(e){}}
try{document.documentElement.dataset.t=localStorage.t||(matchMedia('(prefers-color-scheme:dark)').matches?'dark':'light')}catch(e){}
$('#ch').innerHTML=SL.concat(['Poora din']).map((s,i)=>'<button onclick="ps('+i+')">'+s+'</button>').join('');
function ps(i){sel=i;[...$('#ch').children].forEach((b,j)=>b.classList.toggle('on',j==i));draw()}
function ss(n,i){let r='free';bk.forEach(b=>{if(b.seat==n&&(b.slots>>i&1)){if(b.status=='confirmed')r='busy';else if(r=='free')r='pend'}});return r}
function st(n){if(sel<2)return ss(n,sel);const a=ss(n,0),b=ss(n,1);if(a=='free'&&b=='free')return'free';if(a==b)return a;return'part'}
function draw(){let h='',n=0,f=0;for(let r=0;r<ROWS;r++){h+='<div class=row>';for(let c=0;c<COLS;c++){n++;if(c==AISLE)h+='<i></i>';const s=st(n);if(s=='free')f++;h+='<button class="seat '+s+'" style="animation-delay:'+n*22+'ms" onclick="pk('+n+')">'+n+'</button>'}h+='</div>'}$('#map').innerHTML=h;$('#cnt').textContent=f}
async function load(){try{bk=await(await fetch('/api/seats')).json()}catch(e){}draw()}
function op(h){$('#sh').innerHTML=h;$('#ov').classList.add('on');$('#sh').classList.add('on')}
function cl(){$('#ov').classList.remove('on');$('#sh').classList.remove('on')}
function pk(n){const s=st(n),t=sel==2?'Poora din (24 ghante) · ₹600':SL[sel]+' · ₹300';
if(s!='free'){const nm={free:'Free',pend:'Pending – owner approval baaki',busy:'Occupied'};const ls=SL.map((x,i)=>'<div class=it2><span>'+x+'</span><b class="'+ss(n,i)+'c">'+nm[ss(n,i)]+'</b></div>').join('');return op('<h2>Seat '+n+'</h2><p class=mu style="margin:6px 0 10px">'+(s=='pend'?'Is time ke liye request pending hai. Owner approve karenge tab hi ye occupied hogi.':s=='busy'?'Ye seat is time ke liye occupied hai.':'Is seat ke kuch time booked ya pending hain. Ek time chuniye ya koi aur seat dekhiye.')+'</p>'+ls+'<button class=btn style="width:100%;margin-top:12px" onclick=cl()>Theek hai</button>')}
op('<h2>Seat '+n+' reserve karein</h2><p class=mu>'+t+'</p><input id=nm placeholder="Aapka naam" autocomplete=name><input id=pn placeholder="Mobile number" inputmode=tel autocomplete=tel><div id=er></div><button class=btn style="width:100%;margin-top:6px" id=sb onclick="bs('+n+')">Request bhejein</button>')}
async function post(u,d){const r=await fetch(u,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(d)});return[r.ok,await r.json()]}
async function bs(n){$('#sb').disabled=1;const[ok,j]=await post('/api/book',{seat:n,plan:sel==2?'24h':'6h',slot:sel,name:$('#nm').value,phone:$('#pn').value});
if(!ok){$('#er').textContent=j.error;$('#sb').disabled=0;return}
op('<h2>Request mil gayi ✓</h2><p class=mu style="margin:8px 0 14px">Seat '+n+' ab Pending hai. Owner confirm karenge tab ye booked hogi, aur wo aapse contact karenge.</p><button class=btn style="width:100%" onclick=cl()>Theek hai</button>');load()}
function cm(){op('<h2>Complaint</h2><input id=nm placeholder="Aapka naam"><input id=pn placeholder="Mobile number" inputmode=tel><input id=sn placeholder="Seat number (optional)" inputmode=numeric><select id=ct><option>AC / Pankha</option><option>Light</option><option>Shor</option><option>Safai</option><option>Other</option></select><textarea id=ms rows=3 placeholder="Kya problem hai?"></textarea><div id=er></div><button class=btn style="width:100%;margin-top:6px" id=sb onclick=cs()>Complaint bhejein</button>')}
async function cs(){$('#sb').disabled=1;const[ok,j]=await post('/api/complaint',{name:$('#nm').value,phone:$('#pn').value,seat:$('#sn').value,category:$('#ct').value,message:$('#ms').value});
if(!ok){$('#er').textContent=j.error;$('#sb').disabled=0;return}
op('<h2>Complaint bhej di gayi ✓</h2><p class=mu style="margin:8px 0 14px">Owner jald dekhenge.</p><button class=btn style="width:100%" onclick=cl()>Theek hai</button>')}
ps(0);load();setInterval(load,30000);
</script></body></html>`;

const ADMIN = `<!doctype html><html lang="hi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>Admin – The Success Path Library</title><style>${CSS}
.it{display:flex;gap:10px;align-items:center;padding:10px 0;border-top:1px solid var(--bd)}.it:first-of-type{border:0}.it>div{flex:1;min-width:0}
.sm{padding:8px 12px;font-size:.85rem}.tag{font-size:.75rem;padding:2px 8px;border-radius:99px;background:var(--pt);color:#000}</style></head><body><div class="w">
<h1 style="font-size:1.3rem;padding:8px 0">Admin · The Success Path Library</h1>
<div class="cd" id="lg"><h2>Login</h2><input id="tk" type="password" placeholder="Admin token"><div id="er" style="color:var(--no);margin-top:6px"></div><button class="btn" style="width:100%;margin-top:8px" onclick="go()">Login</button></div>
<div id="app" hidden>
<div class="cd"><h2>Seat reserve karein</h2><input id="s" placeholder="Seat number (1-30)" inputmode="numeric"><select id="t"></select><input id="n" placeholder="Naam"><input id="p" placeholder="Mobile number" inputmode="tel"><div id="e2" style="color:var(--no);margin-top:6px"></div><button class="btn" style="width:100%;margin-top:8px" onclick="rs()">Reserve</button></div>
<div class="cd"><h2>Pending requests</h2><div id="pd"></div></div>
<div class="cd"><h2>Confirmed seats</h2><div id="cf"></div></div>
<div class="cd"><h2>Complaints</h2><div id="cp"></div></div></div></div>
<script>
const SL=${JSON.stringify(SL)},$=s=>document.querySelector(s);let tok=sessionStorage.getItem('tk')||'';
const E=s=>String(s==null?'':s).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const lb=m=>m==3?'Poora din':SL.filter((_,i)=>m>>i&1).join(', ');
$('#t').innerHTML=SL.concat(['Poora din (24 hrs)']).map((s,i)=>'<option value='+i+'>'+s+'</option>').join('');
async function api(u,d){const r=await fetch('/api/admin/'+u,{method:d?'POST':'GET',headers:{'x-admin-token':tok,'content-type':'application/json'},body:d?JSON.stringify(d):undefined});return[r.ok,await r.json()]}
async function go(){tok=$('#tk').value||tok;const[ok,j]=await api('data');if(!ok){$('#er').textContent=j.error;return}sessionStorage.setItem('tk',tok);$('#lg').hidden=1;$('#app').hidden=0;ren(j)}
async function rf(){const[ok,j]=await api('data');if(ok)ren(j)}
function ren(j){const b=j.bookings,row=(x,a)=>'<div class=it><div><b>Seat '+x.seat+'</b> · '+E(x.name)+'<br><span class=mu>'+lb(x.slots)+' · <a href="tel:'+E(x.phone)+'">'+E(x.phone)+'</a></span></div>'+a+'</div>';
$('#pd').innerHTML=b.filter(x=>x.status=='pending').map(x=>row(x,'<button class="btn sm" onclick="ac(\\'confirm\\','+x.id+')">Confirm</button><button class="btn g sm" onclick="ac(\\'free\\','+x.id+')">Reject</button>')).join('')||'<p class=mu>Koi pending request nahi</p>';
$('#cf').innerHTML=b.filter(x=>x.status=='confirmed').map(x=>row(x,'<button class="btn g sm" onclick="ac(\\'free\\','+x.id+')">Seat free karein</button>')).join('')||'<p class=mu>Abhi koi booking nahi</p>';
$('#cp').innerHTML=j.complaints.map(c=>'<div class=it><div><b>'+E(c.category)+'</b>'+(c.seat?' · Seat '+c.seat:'')+(c.status=='open'?' <span class=tag>open</span>':'')+'<br>'+E(c.message)+'<br><span class=mu>'+E(c.name)+' · '+E(c.phone)+'</span></div>'+(c.status=='open'?'<button class="btn sm" onclick="ac(\\'resolve\\','+c.id+')">Resolved</button>':'')+'</div>').join('')||'<p class=mu>Koi complaint nahi</p>'}
async function ac(a,id){await api(a,{id});rf()}
async function rs(){const v=+$('#t').value,[ok,j]=await api('book',{seat:$('#s').value,plan:v==2?'24h':'6h',slot:v,name:$('#n').value,phone:$('#p').value});
if(!ok){$('#e2').textContent=j.error;return}$('#e2').textContent='';['s','n','p'].forEach(i=>$('#'+i).value='');rf()}
try{document.documentElement.dataset.t=matchMedia('(prefers-color-scheme:dark)').matches?'dark':'light'}catch(e){}
if(tok)go();
</script></body></html>`;

// מאגר ידע הנדסי – אקוסיטי | שלבים א'+ב': התחברות, משתמשים, אתרים ושיוך
import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm';
import { SUPABASE_URL, SUPABASE_ANON_KEY, USERNAME_DOMAIN, APP_VERSION } from './config.js';
import { registerContent } from './content.js';

const sb = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
  auth: { persistSession: true, autoRefreshToken: true, storageKey: 'ecocity-kb-auth' },
});

// ---------- קבועים ----------
const ROLES = { admin: 'מנהל מערכת', pm: 'מנהל פרויקט / עבודה', viewer: 'צופה (קבלן / ראש צוות)' };
const ROLE_SHORT = { admin: 'מנהל מערכת', pm: 'מנהל פרויקט', viewer: 'צופה' };
const LANGS = { he: 'עברית', ar: 'العربية', ru: 'Русский', zh: '中文（简体）', en: 'English', sw: 'Kiswahili', hi: 'हिन्दी' };
const KINDS = { building: 'בניין', floor: 'קומה', apartment: 'דירה', area: 'אזור' };
const CHILD_KINDS = { site: ['building', 'area'], building: ['floor', 'area'], floor: ['apartment', 'area'], apartment: ['area'], area: ['area'] };

const state = { session: null, me: null, prevSeen: null };
const $app = document.getElementById('app');

// ---------- עזרים ----------
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtDate = (d) => (d ? new Date(d).toLocaleString('he-IL', { dateStyle: 'short', timeStyle: 'short' }) : '');
function toast(msg) {
  const t = document.getElementById('toast');
  t.textContent = msg; t.hidden = false;
  clearTimeout(toast._t); toast._t = setTimeout(() => (t.hidden = true), 3200);
}
function errMsg(e) {
  const m = e?.message || String(e);
  if (/Invalid login credentials/i.test(m)) return 'שם משתמש או סיסמה שגויים';
  if (/banned/i.test(m)) return 'המשתמש חסום. פנה למנהל המערכת';
  if (/Failed to fetch|NetworkError/i.test(m)) return 'אין חיבור לרשת';
  if (/should be different/i.test(m)) return 'הסיסמה החדשה חייבת להיות שונה מהקודמת';
  return m;
}
const isAdmin = () => state.me?.role === 'admin';
const isPM = () => state.me?.role === 'pm';
const go = (hash) => { if (location.hash === hash) render(); else location.hash = hash; };
const loginEmail = (u) => (u.includes('@') ? u.trim() : `${u.trim().toLowerCase()}@${USERNAME_DOMAIN}`);

async function must(p) { const { data, error } = await p; if (error) throw error; return data; }

async function adminCall(action, payload = {}) {
  const { data, error } = await sb.functions.invoke('admin-users', { body: { action, ...payload } });
  if (error) {
    let msg = error.message;
    try { const j = await error.context.json(); if (j?.error) msg = j.error; } catch {}
    throw new Error(msg);
  }
  if (data?.error) throw new Error(data.error);
  return data;
}

function modal(html, onMount) {
  const bg = document.createElement('div');
  bg.className = 'modal-bg';
  bg.innerHTML = `<div class="modal">${html}</div>`;
  document.body.appendChild(bg);
  const close = () => bg.remove();
  bg.addEventListener('click', (e) => { if (e.target === bg || e.target.closest('[data-close]')) close(); });
  onMount?.(bg.querySelector('.modal'), close);
  return close;
}
function showPassword(title, username, pw) {
  modal(`<h2>${esc(title)}</h2>
    <p class="muted">מסור למשתמש את הפרטים. הסיסמה מוצגת פעם אחת בלבד, והמשתמש יתבקש להחליף אותה בכניסה הראשונה.</p>
    <p>שם משתמש: <b class="ltr">${esc(username)}</b></p>
    <div class="pw">${esc(pw)}</div>
    <div class="row" style="margin-top:14px">
      <button class="btn" data-copy>העתקת הפרטים</button>
      <button class="btn secondary" data-close>סגירה</button>
    </div>`, (m) => {
    m.querySelector('[data-copy]').onclick = async () => {
      const text = `כניסה למאגר הידע של אקוסיטי\nכתובת: ${location.origin + location.pathname}\nשם משתמש: ${username}\nסיסמה זמנית: ${pw}`;
      try { await navigator.clipboard.writeText(text); toast('הפרטים הועתקו'); } catch { toast('לא ניתן להעתיק – רשום ידנית'); }
    };
  });
}
function confirmBox(text) {
  return new Promise((resolve) => {
    modal(`<p>${esc(text)}</p><div class="row"><button class="btn" data-yes>אישור</button><button class="btn secondary" data-close>ביטול</button></div>`,
      (m, close) => { m.querySelector('[data-yes]').onclick = () => { close(); resolve(true); }; m.querySelector('[data-close]').addEventListener('click', () => resolve(false)); });
  });
}

// ---------- מסגרת ----------
function shell(title, body, { back } = {}) {
  const base = ((location.hash || '#/home').split('?')[0].split('/')[1] || 'home').replace(/s$/, '').replace('password', 'setting').replace(/^(doc|upload)$/, 'library').replace('import', 'setting');
  const tab = (href, ic, label) => `<a href="${href}" class="${href.split('/')[1].replace(/s$/, '') === base ? 'on' : ''}"><span class="ic">${ic}</span>${label}</a>`;
  $app.innerHTML = `
    <header class="top">${back ? `<button class="back" data-back aria-label="חזרה">→</button>` : ''}<h1>${esc(title)}</h1></header>
    <main>${body}</main>
    <nav class="tabs">
      ${tab('#/home', '⌂', 'בית')}
      ${tab('#/library', '❏', 'מאגר')}
      ${isAdmin() || isPM() ? tab('#/sites', '▦', 'אתרים') : ''}
      ${isAdmin() ? tab('#/users', '☺', 'משתמשים') : ''}
      ${tab('#/settings', '⚙', 'הגדרות')}
    </nav>`;
  $app.querySelector('[data-back]')?.addEventListener('click', () => (back === true ? history.back() : go(back)));
}
const loading = () => shell('', `<div class="center-screen" style="min-height:40vh"><div class="spinner"></div></div>`);

// ---------- התחברות ----------
function viewLogin(error = '') {
  $app.innerHTML = `<div class="center-screen"><form class="login card stack" id="f">
    <div class="logo"><div class="mark">א</div><h2 style="margin:10px 0 0">מאגר ידע הנדסי</h2><div class="muted">אקוסיטי</div></div>
    ${error ? `<div class="err">${esc(error)}</div>` : ''}
    <label class="f">שם משתמש<input name="u" class="ltr" autocomplete="username" autocapitalize="none" required></label>
    <label class="f">סיסמה<input name="p" type="password" class="ltr" autocomplete="current-password" required></label>
    <button class="btn block">כניסה</button>
    <p class="muted" style="text-align:center">שכחת סיסמה? פנה למנהל המערכת לאיפוס.</p>
  </form></div>`;
  const f = document.getElementById('f');
  f.onsubmit = async (e) => {
    e.preventDefault();
    const b = f.querySelector('button'); b.disabled = true;
    const { error: err } = await sb.auth.signInWithPassword({ email: loginEmail(f.u.value), password: f.p.value });
    if (err) { viewLogin(errMsg(err)); return; }
    await boot();
  };
}

function viewChangePassword(forced) {
  const body = `<form class="card stack" id="f">
    ${forced ? `<div class="note">זו כניסה ראשונה או שהסיסמה אופסה. יש לבחור סיסמה חדשה.</div>` : ''}
    <label class="f">סיסמה חדשה (לפחות 8 תווים)<input name="p1" type="password" class="ltr" autocomplete="new-password" minlength="8" required></label>
    <label class="f">הקלדה חוזרת<input name="p2" type="password" class="ltr" autocomplete="new-password" minlength="8" required></label>
    <div id="e"></div>
    <button class="btn block">שמירת סיסמה</button>
  </form>`;
  if (forced) $app.innerHTML = `<header class="top"><h1>בחירת סיסמה</h1></header><main>${body}<p style="text-align:center"><a href="#" id="lo">יציאה</a></p></main>`;
  else shell('החלפת סיסמה', body, { back: '#/settings' });
  document.getElementById('lo')?.addEventListener('click', async (e) => { e.preventDefault(); await sb.auth.signOut(); });
  const f = document.getElementById('f');
  f.onsubmit = async (e) => {
    e.preventDefault();
    const box = document.getElementById('e');
    if (f.p1.value !== f.p2.value) { box.innerHTML = `<div class="err">הסיסמאות אינן זהות</div>`; return; }
    f.querySelector('button').disabled = true;
    const { error } = await sb.auth.updateUser({ password: f.p1.value });
    if (error) { box.innerHTML = `<div class="err">${esc(errMsg(error))}</div>`; f.querySelector('button').disabled = false; return; }
    await sb.rpc('mark_password_changed');
    state.me.must_change_password = false;
    toast('הסיסמה עודכנה');
    go('#/home');
  };
}

// ---------- בית ----------
async function viewHome() {
  loading();
  const sites = await must(sb.from('sites').select('id,name,address,status').order('name'));
  const active = sites.filter((s) => s.status === 'active');
  shell('מאגר ידע הנדסי', `
    <div class="card">
      <h2>שלום ${esc(state.me.full_name || state.me.username)}</h2>
      <div class="muted">${esc(ROLES[state.me.role])}${state.prevSeen ? ` · כניסה קודמת: ${fmtDate(state.prevSeen)}` : ''}</div>
    </div>
    <div class="card">
      <h2>${isAdmin() ? 'כל האתרים הפעילים' : 'האתרים שלי'}</h2>
      ${active.length ? `<ul class="list">${active.map((s) => `
        <li class="link" data-site="${s.id}"><div class="grow"><b>${esc(s.name)}</b><div class="muted">${esc(s.address || '')}</div></div><span>←</span></li>`).join('')}</ul>`
        : `<p class="muted">${isAdmin() ? 'עדיין אין אתרים. אפשר להוסיף בלשונית "אתרים".' : 'עדיין לא שויכת לאתר. פנה למנהל המערכת.'}</p>`}
    </div>
    <form class="card stack" id="hs"><h2>חיפוש במאגר</h2>
      <input class="search" name="q" placeholder="למשל: שיפוע ריצוף מקלחון" style="margin:0">
      <button class="btn">חיפוש</button></form>
    <div class="card muted">עדכוני אתר, פתיחות מלאכה ושאלות ל-AI יתווספו כאן בשלבים הבאים.</div>`);
  document.getElementById('hs').onsubmit = (e) => { e.preventDefault(); const q = e.target.q.value.trim(); go('#/library' + (q ? '?q=' + encodeURIComponent(q) : '')); };
  $app.querySelectorAll('[data-site]').forEach((el) => (el.onclick = () => go(`#/site/${el.dataset.site}`)));
}

// ---------- אתרים ----------
async function viewSites() {
  loading();
  const sites = await must(sb.from('sites').select('id,name,address,status').order('status').order('name'));
  shell('אתרים', `
    ${isAdmin() ? `<form class="card stack" id="new"><h2>אתר חדש</h2>
      <label class="f">שם האתר<input name="sname" required></label>
      <label class="f">כתובת (רשות)<input name="address"></label>
      <button class="btn">הוספה</button></form>` : ''}
    <div class="card"><ul class="list">${sites.map((s) => `
      <li class="link" data-site="${s.id}"><div class="grow"><b>${esc(s.name)}</b><div class="muted">${esc(s.address || '')}</div></div>
      ${s.status === 'closed' ? '<span class="badge gray">סגור</span>' : '<span class="badge">פעיל</span>'}</li>`).join('') || '<li class="muted">אין אתרים</li>'}</ul></div>`);
  $app.querySelectorAll('[data-site]').forEach((el) => (el.onclick = () => go(`#/site/${el.dataset.site}`)));
  const f = document.getElementById('new');
  if (f) f.onsubmit = async (e) => {
    e.preventDefault();
    try {
      const s = await must(sb.from('sites').insert({ name: f.sname.value.trim(), address: f.address.value.trim() || null, created_by: state.me.id }).select('id').single());
      toast('האתר נוסף'); go(`#/site/${s.id}`);
    } catch (er) { toast(errMsg(er)); }
  };
}

async function viewSite(id) {
  loading();
  const [site, locs, members] = await Promise.all([
    must(sb.from('sites').select('*').eq('id', id).single()),
    must(sb.from('site_locations').select('*').eq('site_id', id).order('sort_order').order('name')),
    isAdmin() || isPM() ? must(sb.from('site_members').select('user_id, profiles!site_members_user_id_fkey(id,username,full_name,role,active)').eq('site_id', id)) : Promise.resolve([]),
  ]);
  const canManage = isAdmin() || isPM();
  const kids = (pid) => locs.filter((l) => (l.parent_id || null) === pid);
  const addBtns = (pkind, pid) => canManage ? `<span class="row">${CHILD_KINDS[pkind].map((k) =>
    `<button class="btn secondary small" data-add="${k}" data-parent="${pid || ''}">+ ${KINDS[k]}</button>`).join('')}</span>` : '';
  const tree = (pid) => {
    const items = kids(pid);
    if (!items.length) return '';
    return `<ul class="tree">${items.map((l) => `<li>
      <div class="node"><span class="badge gray">${KINDS[l.kind]}</span><b>${esc(l.name)}</b>
        ${canManage ? `<button class="x" data-del="${l.id}" title="מחיקה">✕</button>` : ''}</div>
      ${canManage ? `<div style="margin:4px 0">${addBtns(l.kind, l.id)}</div>` : ''}
      ${tree(l.id)}</li>`).join('')}</ul>`;
  };

  shell(site.name, `
    ${isAdmin() ? `<form class="card stack" id="edit"><h2>פרטי האתר</h2>
      <label class="f">שם<input name="sname" value="${esc(site.name)}" required></label>
      <label class="f">כתובת<input name="address" value="${esc(site.address || '')}"></label>
      <label class="f">הערות<textarea name="notes" rows="2">${esc(site.notes || '')}</textarea></label>
      <div class="row spread"><button class="btn">שמירה</button>
        <button type="button" class="btn ${site.status === 'active' ? 'danger' : 'secondary'}" id="toggle">${site.status === 'active' ? 'סגירת האתר' : 'פתיחה מחדש'}</button></div>
    </form>` : `<div class="card"><h2>${esc(site.name)}</h2><div class="muted">${esc(site.address || '')}</div></div>`}

    <div class="card"><div class="row spread"><h2>מבנה האתר</h2>${addBtns('site', null)}</div>
      ${tree(null) || '<p class="muted">עדיין לא הוגדרו בניינים, קומות או אזורים.</p>'}</div>

    ${canManage ? `<div class="card"><div class="row spread"><h2>משתמשים משויכים (${members.length})</h2>
        ${isAdmin() ? '<button class="btn secondary small" id="addm">+ שיוך משתמש</button>' : ''}</div>
      <ul class="list">${members.map((m) => `<li><div class="grow"><b>${esc(m.profiles?.full_name || m.profiles?.username)}</b>
        <div class="muted">${esc(ROLES[m.profiles?.role] || '')}${m.profiles?.active ? '' : ' · חסום'}</div></div>
        ${isAdmin() ? `<button class="btn danger small" data-unassign="${m.user_id}">הסרה</button>` : ''}</li>`).join('') || '<li class="muted">אין משתמשים משויכים</li>'}</ul></div>` : ''}`,
  { back: '#/sites' });

  // אירועים
  const f = document.getElementById('edit');
  if (f) {
    f.onsubmit = async (e) => {
      e.preventDefault();
      try { await must(sb.from('sites').update({ name: f.sname.value.trim(), address: f.address.value.trim() || null, notes: f.notes.value.trim() || null }).eq('id', id)); toast('נשמר'); viewSite(id); }
      catch (er) { toast(errMsg(er)); }
    };
    document.getElementById('toggle').onclick = async () => {
      const closing = site.status === 'active';
      if (!(await confirmBox(closing ? 'לסגור את האתר? המשויכים לא יראו אותו ברשימת האתרים הפעילים.' : 'לפתוח את האתר מחדש?'))) return;
      try { await must(sb.from('sites').update({ status: closing ? 'closed' : 'active', closed_at: closing ? new Date().toISOString() : null }).eq('id', id)); viewSite(id); }
      catch (er) { toast(errMsg(er)); }
    };
  }
  $app.querySelectorAll('[data-add]').forEach((b) => (b.onclick = () => {
    const kind = b.dataset.add;
    modal(`<form class="stack" id="lf"><h2>הוספת ${KINDS[kind]}</h2>
      <label class="f">שם (למשל "בניין A", "קומה 3", "דירה 12", "לובי")<input name="n" required></label>
      <div class="row"><button class="btn">הוספה</button><button type="button" class="btn secondary" data-close>ביטול</button></div></form>`,
    (m, close) => {
      const lf = m.querySelector('#lf'); lf.n.focus();
      lf.onsubmit = async (e) => {
        e.preventDefault();
        try { await must(sb.from('site_locations').insert({ site_id: id, parent_id: b.dataset.parent || null, kind, name: lf.n.value.trim() })); close(); viewSite(id); }
        catch (er) { toast(errMsg(er)); }
      };
    });
  }));
  $app.querySelectorAll('[data-del]').forEach((b) => (b.onclick = async () => {
    if (!(await confirmBox('למחוק את הפריט ואת כל מה שמתחתיו?'))) return;
    try { await must(sb.from('site_locations').delete().eq('id', b.dataset.del)); viewSite(id); } catch (er) { toast(errMsg(er)); }
  }));
  $app.querySelectorAll('[data-unassign]').forEach((b) => (b.onclick = async () => {
    try { await must(sb.from('site_members').delete().eq('site_id', id).eq('user_id', b.dataset.unassign)); viewSite(id); } catch (er) { toast(errMsg(er)); }
  }));
  const addm = document.getElementById('addm');
  if (addm) addm.onclick = async () => {
    const all = await must(sb.from('profiles').select('id,username,full_name,role').eq('active', true).order('full_name'));
    const have = new Set(members.map((m) => m.user_id));
    const opts = all.filter((p) => !have.has(p.id));
    modal(`<h2>שיוך משתמשים לאתר</h2><div class="checks">${opts.map((p) => `<label><input type="checkbox" value="${p.id}"> ${esc(p.full_name || p.username)} <span class="muted">· ${esc(ROLES[p.role])}</span></label>`).join('') || '<p class="muted">כל המשתמשים כבר משויכים</p>'}</div>
      <div class="row" style="margin-top:12px"><button class="btn" data-save>שיוך</button><button class="btn secondary" data-close>ביטול</button></div>`,
    (m, close) => {
      m.querySelector('[data-save]').onclick = async () => {
        const ids = [...m.querySelectorAll('input:checked')].map((i) => i.value);
        if (!ids.length) return close();
        try { await must(sb.from('site_members').insert(ids.map((u) => ({ site_id: id, user_id: u, added_by: state.me.id })))); close(); viewSite(id); }
        catch (er) { toast(errMsg(er)); }
      };
    });
  };
}

// ---------- משתמשים (מנהל מערכת) ----------
async function viewUsers() {
  loading();
  const users = await must(sb.from('profiles').select('id,username,full_name,role,active,company,last_seen_at').order('full_name'));
  shell('משתמשים', `
    <form class="card stack" id="new"><h2>משתמש חדש</h2>
      <label class="f">שם מלא<input name="full_name" required></label>
      <label class="f">שם משתמש לכניסה (אנגלית, למשל moshe.k)<input name="username" class="ltr" autocapitalize="none" pattern="[a-zA-Z0-9._\\-]{3,30}" required></label>
      <label class="f">תפקיד<select name="role">${Object.entries(ROLES).map(([k, v]) => `<option value="${k}" ${k === 'viewer' ? 'selected' : ''}>${v}</option>`).join('')}</select></label>
      <label class="f">שפה מועדפת<select name="language">${Object.entries(LANGS).map(([k, v]) => `<option value="${k}">${v}</option>`).join('')}</select></label>
      <label class="f">חברה (לקבלנים, רשות)<input name="company"></label>
      <label class="f">טלפון (רשות)<input name="phone" class="ltr" inputmode="tel"></label>
      <label class="f">מייל (רשות)<input name="contact_email" class="ltr" type="email"></label>
      <button class="btn">יצירת משתמש</button>
    </form>
    <div class="card"><input class="search" id="q" placeholder="חיפוש לפי שם, משתמש או חברה">
      <ul class="list" id="ul">${users.map((u) => `
        <li class="link" data-user="${u.id}" data-s="${esc(`${u.full_name} ${u.username} ${u.company || ''}`.toLowerCase())}">
          <div class="grow"><b>${esc(u.full_name || u.username)}</b><div class="muted ltr" style="text-align:right">${esc(u.username)}${u.company ? ' · ' + esc(u.company) : ''}</div></div>
          ${u.active ? `<span class="badge ${u.role === 'admin' ? 'amber' : ''}">${esc(ROLE_SHORT[u.role])}</span>` : '<span class="badge red">חסום</span>'}
        </li>`).join('')}</ul></div>`);
  $app.querySelectorAll('[data-user]').forEach((el) => (el.onclick = () => go(`#/user/${el.dataset.user}`)));
  document.getElementById('q').oninput = (e) => {
    const v = e.target.value.trim().toLowerCase();
    $app.querySelectorAll('#ul li').forEach((li) => (li.hidden = v && !li.dataset.s.includes(v)));
  };
  const f = document.getElementById('new');
  f.onsubmit = async (e) => {
    e.preventDefault();
    const b = f.querySelector('button'); b.disabled = true;
    try {
      const r = await adminCall('create', Object.fromEntries(new FormData(f)));
      await viewUsers();
      showPassword('המשתמש נוצר', r.username, r.temp_password);
    } catch (er) { toast(errMsg(er)); }
    b.disabled = false;
  };
}

async function viewUser(id) {
  loading();
  const [u, sites, mem] = await Promise.all([
    must(sb.from('profiles').select('*').eq('id', id).single()),
    must(sb.from('sites').select('id,name,status').order('name')),
    must(sb.from('site_members').select('site_id').eq('user_id', id)),
  ]);
  const mine = new Set(mem.map((m) => m.site_id));
  const self = id === state.me.id;
  shell(u.full_name || u.username, `
    <form class="card stack" id="f"><h2>פרטים</h2>
      <div class="muted">שם משתמש: <b class="ltr">${esc(u.username)}</b> · ${u.active ? 'פעיל' : '<span class="badge red">חסום</span>'}${u.last_seen_at ? ' · נראה לאחרונה ' + fmtDate(u.last_seen_at) : ''}</div>
      <label class="f">שם מלא<input name="full_name" value="${esc(u.full_name)}"></label>
      <label class="f">תפקיד<select name="role" ${self ? 'disabled' : ''}>${Object.entries(ROLES).map(([k, v]) => `<option value="${k}" ${k === u.role ? 'selected' : ''}>${v}</option>`).join('')}</select></label>
      <label class="f">שפה מועדפת<select name="language">${Object.entries(LANGS).map(([k, v]) => `<option value="${k}" ${k === u.language ? 'selected' : ''}>${v}</option>`).join('')}</select></label>
      <label class="f">חברה<input name="company" value="${esc(u.company || '')}"></label>
      <label class="f">טלפון<input name="phone" class="ltr" value="${esc(u.phone || '')}"></label>
      <label class="f">מייל<input name="contact_email" class="ltr" type="email" value="${esc(u.contact_email || '')}"></label>
      <button class="btn">שמירה</button>
    </form>
    <div class="card"><h2>שיוך לאתרים</h2>
      ${u.role === 'admin' ? '<p class="muted">מנהל מערכת רואה את כל האתרים.</p>' : ''}
      <div class="checks">${sites.map((s) => `<label><input type="checkbox" data-site="${s.id}" ${mine.has(s.id) ? 'checked' : ''}> ${esc(s.name)} ${s.status === 'closed' ? '<span class="badge gray">סגור</span>' : ''}</label>`).join('') || '<p class="muted">אין אתרים</p>'}</div>
    </div>
    <div class="card stack"><h2>אבטחה</h2>
      <button class="btn secondary block" id="reset">איפוס סיסמה (סיסמה זמנית חדשה)</button>
      <button class="btn secondary block" id="signout">יציאה מכל המכשירים</button>
      ${self ? '' : u.active ? '<button class="btn danger block" id="block">חסימת המשתמש</button>' : '<button class="btn block" id="unblock">שחרור חסימה</button>'}
      <p class="muted">יציאה מכל המכשירים נכנסת לתוקף מלא תוך שעה לכל היותר. חסימה חוסמת גישה לנתונים מיד.</p>
    </div>`, { back: '#/users' });

  const f = document.getElementById('f');
  f.onsubmit = async (e) => {
    e.preventDefault();
    const data = Object.fromEntries(new FormData(f));
    if (self) delete data.role;
    try { await adminCall('update', { user_id: id, ...data }); toast('נשמר'); } catch (er) { toast(errMsg(er)); }
  };
  $app.querySelectorAll('[data-site]').forEach((cb) => (cb.onchange = async () => {
    try {
      if (cb.checked) await must(sb.from('site_members').insert({ site_id: cb.dataset.site, user_id: id, added_by: state.me.id }));
      else await must(sb.from('site_members').delete().eq('site_id', cb.dataset.site).eq('user_id', id));
      toast(cb.checked ? 'שויך לאתר' : 'הוסר מהאתר');
    } catch (er) { cb.checked = !cb.checked; toast(errMsg(er)); }
  }));
  document.getElementById('reset').onclick = async () => {
    if (!(await confirmBox(`לאפס את הסיסמה של ${u.full_name || u.username}? המשתמש ינותק מכל המכשירים.`))) return;
    try { const r = await adminCall('reset_password', { user_id: id }); showPassword('סיסמה זמנית חדשה', u.username, r.temp_password); } catch (er) { toast(errMsg(er)); }
  };
  document.getElementById('signout').onclick = async () => {
    if (!(await confirmBox('לנתק את המשתמש מכל המכשירים?'))) return;
    try { await adminCall('signout_all', { user_id: id }); toast('המשתמש נותק'); } catch (er) { toast(errMsg(er)); }
  };
  document.getElementById('block')?.addEventListener('click', async () => {
    if (!(await confirmBox(`לחסום את ${u.full_name || u.username}?`))) return;
    try { await adminCall('block', { user_id: id }); toast('המשתמש נחסם'); viewUser(id); } catch (er) { toast(errMsg(er)); }
  });
  document.getElementById('unblock')?.addEventListener('click', async () => {
    try { await adminCall('unblock', { user_id: id }); toast('החסימה הוסרה'); viewUser(id); } catch (er) { toast(errMsg(er)); }
  });
}

// ---------- הגדרות ----------
function viewSettings() {
  shell('הגדרות', `
    <div class="card stack"><h2>${esc(state.me.full_name || state.me.username)}</h2>
      <div class="muted">${esc(ROLES[state.me.role])} · <span class="ltr">${esc(state.me.username)}</span></div>
      <label class="f">שפה מועדפת<select id="lang">${Object.entries(LANGS).map(([k, v]) => `<option value="${k}" ${k === state.me.language ? 'selected' : ''}>${v}</option>`).join('')}</select></label>
      <p class="muted">תרגום הממשק והתוכן לשפה הנבחרת יתווסף בשלב ו'.</p>
    </div>
    ${isAdmin() ? `<div class="card stack"><h2>ניהול מאגר</h2>
      <a class="btn secondary block" href="#/import" style="text-align:center;text-decoration:none">ייבוא הפורטל הקודם</a>
      <a class="btn secondary block" href="#/library?status=draft" style="text-align:center;text-decoration:none">טיוטות לאישור</a>
      <a class="btn secondary block" href="#/library?pending=1" style="text-align:center;text-decoration:none">מסמכים שסיווג המקור שלהם ממתין לאישור</a></div>` : ''}
    <div class="card stack">
      <button class="btn secondary block" id="pw">החלפת סיסמה</button>
      <button class="btn danger block" id="out">יציאה</button>
    </div>
    <div class="card muted">גרסה ${APP_VERSION}. להתקנה: בדפדפן בטלפון, תפריט ← "הוספה למסך הבית".</div>`);
  document.getElementById('lang').onchange = async (e) => {
    try { await must(sb.rpc('set_my_language', { p_lang: e.target.value })); state.me.language = e.target.value; toast('השפה נשמרה'); } catch (er) { toast(errMsg(er)); }
  };
  document.getElementById('pw').onclick = () => go('#/password');
  document.getElementById('out').onclick = async () => { await sb.auth.signOut(); state.me = null; viewLogin(); };
}

// ---------- ניתוב ----------
async function render() {
  if (!state.me) return viewLogin();
  if (state.me.must_change_password) return viewChangePassword(true);
  const [route, query = ''] = (location.hash || '#/home').split('?');
  const [, path, id] = route.match(/^#\/([^/]*)\/?(.*)$/) || [];
  try {
    if (path === 'library') return await content.library(query);
    if (path === 'doc' && id) return await content.doc(id);
    if (path === 'upload' && (isAdmin() || isPM())) return await content.upload();
    if (path === 'import' && isAdmin()) return await content.import();
    if (path === 'sites' && (isAdmin() || isPM())) return await viewSites();
    if (path === 'site' && id) return await viewSite(id);
    if (path === 'users' && isAdmin()) return await viewUsers();
    if (path === 'user' && id && isAdmin()) return await viewUser(id);
    if (path === 'settings') return viewSettings();
    if (path === 'password') return viewChangePassword(false);
    return await viewHome();
  } catch (e) {
    shell('שגיאה', `<div class="card"><div class="err">${esc(errMsg(e))}</div><p><a href="#/home">חזרה לבית</a></p></div>`);
  }
}

async function boot() {
  if (SUPABASE_URL.includes('YOUR-PROJECT')) {
    $app.innerHTML = `<div class="center-screen"><div class="card"><h2>נדרשת הגדרה</h2><p>יש למלא את הקובץ <b>config.js</b> לפי מדריך ההקמה.</p></div></div>`;
    return;
  }
  const { data: { session } } = await sb.auth.getSession();
  state.session = session;
  if (!session) { state.me = null; return viewLogin(); }
  const { data: me, error } = await sb.from('profiles').select('*').eq('id', session.user.id).single();
  if (error || !me || !me.active) {
    await sb.auth.signOut(); state.me = null;
    return viewLogin(me && !me.active ? 'המשתמש חסום. פנה למנהל המערכת' : 'לא נמצא פרופיל משתמש');
  }
  state.me = me;
  const { data: prev } = await sb.rpc('touch_last_seen');
  state.prevSeen = prev;
  render();
}

const content = registerContent({ sb, state, esc, toast, modal, confirmBox, must, shell, loading, go, errMsg, isAdmin, isPM, fmtDate });
window.addEventListener('hashchange', render);
sb.auth.onAuthStateChange((event) => { if (event === 'SIGNED_OUT') { state.me = null; viewLogin(); } });
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
boot();

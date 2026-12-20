// שלב ג': מאגר התוכן – עיון, חיפוש, מסמך, העלאה, ייבוא מהפורטל הקודם
const PDFJS = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build/pdf.min.mjs';
const PDFJS_WORKER = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build/pdf.worker.min.mjs';
const XLSX_URL = 'https://cdn.jsdelivr.net/npm/xlsx@0.18.5/+esm';
const SOURCE_TYPES = { ecocity: 'אקוסיטי', supplier: 'ספק / יצרן', other_company: 'חברה אחרת' };
const STATUS = { draft: 'טיוטה', approved: 'מאושר', archived: 'בארכיון' };

export function registerContent(ctx) {
  const { sb, state, esc, toast, modal, confirmBox, must, shell, loading, go, errMsg, isAdmin, isPM, fmtDate } = ctx;
  let tradesCache = null;
  const trades = async () => (tradesCache ||= await must(sb.from('trades').select('id,name,sort_order').order('sort_order')));
  const tradeName = (list, id) => list.find((t) => t.id === id)?.name || 'ללא מקצוע';
  const mySites = async () => must(sb.from('sites').select('id,name,status').eq('status', 'active').order('name'));
  const signed = async (path) => { const { data } = await sb.storage.from('docs').createSignedUrl(path, 3600); return data?.signedUrl; };

  // ---------- חילוץ טקסט ----------
  let pdfjs;
  async function pdfText(file) {
    if (!pdfjs) { pdfjs = await import(PDFJS); pdfjs.GlobalWorkerOptions.workerSrc = PDFJS_WORKER; }
    const doc = await pdfjs.getDocument({ data: new Uint8Array(await file.arrayBuffer()) }).promise;
    const pages = [];
    for (let i = 1; i <= doc.numPages; i++) {
      const tc = await (await doc.getPage(i)).getTextContent();
      pages.push(tc.items.map((it) => it.str + (it.hasEOL ? '\n' : ' ')).join('').replace(/[ \t]+/g, ' ').trim());
    }
    return { pageCount: doc.numPages, pages };
  }
  async function xlsxRows(file) {
    const XLSX = await import(XLSX_URL);
    const wb = XLSX.read(new Uint8Array(await file.arrayBuffer()), { type: 'array' });
    return wb.SheetNames.map((name) => ({
      name,
      rows: XLSX.utils.sheet_to_json(wb.Sheets[name], { header: 1, blankrows: false })
        .map((r) => r.filter((c) => c !== null && c !== undefined && String(c).trim() !== '').join(' | ')).filter(Boolean),
    }));
  }
  const splitText = (t, size = 1200) => {
    const out = []; let cur = '';
    for (const para of t.split(/\n\s*\n|\n/)) {
      if ((cur + '\n' + para).length > size && cur) { out.push(cur.trim()); cur = ''; }
      cur += (cur ? '\n' : '') + para;
    }
    if (cur.trim()) out.push(cur.trim());
    return out;
  };
  async function buildChunks(file, pastedText) {
    if (pastedText != null) return { chunks: splitText(pastedText).map((b, i) => ({ body: b, sort_order: i })) };
    const ext = file.name.split('.').pop().toLowerCase();
    if (ext === 'pdf') {
      const { pageCount, pages } = await pdfText(file);
      const chunks = [];
      pages.forEach((p, i) => splitText(p, 1500).forEach((b) => chunks.push({ body: b, page: i + 1, kind: 'pdf_text', sort_order: chunks.length })));
      return { chunks, pageCount };
    }
    if (['xlsx', 'xls', 'xlsm', 'csv'].includes(ext)) {
      const sheets = await xlsxRows(file); const chunks = [];
      for (const s of sheets) for (let i = 0; i < s.rows.length; i += 12)
        chunks.push({ section: s.name, body: s.rows.slice(i, i + 12).join('\n'), kind: 'sheet_rows', sort_order: chunks.length });
      return { chunks };
    }
    return { chunks: [] }; // תמונה – ללא טקסט (OCR בשלב ז')
  }
  async function detectCompany(text) {
    const names = (await must(sb.from('known_companies').select('name'))).map((r) => r.name);
    const hit = names.find((n) => text.includes(n));
    return hit ? { source_type: 'other_company', source_name: hit, source_confirmed: false, source_note: `מופיע "${hit}" בתוכן המסמך – יש לאשר סיווג` } : null;
  }
  const rid = () => (crypto.randomUUID ? crypto.randomUUID() : 'xxxxxxxx-xxxx-4xxx-8xxx-xxxxxxxxxxxx'.replace(/x/g, () => ((Math.random() * 16) | 0).toString(16)));
  const safeExt = (n) => (n.split('.').pop() || 'bin').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 6) || 'bin';
  async function uploadFile(docId, versionId, file) {
    const path = `${docId}/${versionId}/${rid()}.${safeExt(file.name)}`;
    const { error } = await sb.storage.from('docs').upload(path, file, { contentType: file.type || undefined, upsert: false });
    if (error) throw error;
    return path;
  }
  async function insertChunks(rows) { for (let i = 0; i < rows.length; i += 300) await must(sb.from('chunks').insert(rows.slice(i, i + 300))); }

  // ---------- מאגר: רשימה וחיפוש ----------
  async function viewLibrary(params) {
    loading();
    const [tl, sites] = await Promise.all([trades(), mySites()]);
    const p = new URLSearchParams(params || '');
    const q = p.get('q') || '', tr = p.get('trade') || '', sc = p.get('site') || '', st = p.get('status') || '', pend = p.get('pending') === '1';
    let rows, searched = false;
    if (q.trim()) {
      searched = true;
      const res = await must(sb.rpc('search_content', { q, p_trade: tr || null, p_site: sc || null, max_rows: 80 }));
      const seen = new Map();
      res.forEach((r) => { const e = seen.get(r.document_id) || { ...r, snippets: [] }; if (r.snippet && e.snippets.length < 2) e.snippets.push(r); seen.set(r.document_id, e); });
      rows = [...seen.values()].filter((r) => !st || r.status === st);
    } else {
      let query = sb.from('documents').select('id,title,trade_id,site_id,status,source_type,source_name,source_confirmed,is_product_basket,doc_type,updated_at').neq('status', 'archived').order('title').limit(500);
      if (tr) query = query.eq('trade_id', tr);
      if (sc === 'general') query = query.is('site_id', null); else if (sc) query = query.eq('site_id', sc);
      if (st) query = query.eq('status', st);
      if (pend) query = query.eq('source_confirmed', false);
      rows = await must(query);
    }
    const siteName = (id) => sites.find((s) => s.id === id)?.name || 'אתר';
    const canUpload = isAdmin() || (isPM() && sites.length);
    shell('מאגר הידע', `
      <form class="card stack" id="sf">
        <input class="search" name="q" value="${esc(q)}" placeholder="חיפוש במאגר, למשל: עובי טיח ממ&quot;ד" style="margin:0">
        <div class="row">
          <select name="trade" class="search" style="flex:1;margin:0"><option value="">כל המקצועות</option>${tl.map((t) => `<option value="${t.id}" ${t.id === tr ? 'selected' : ''}>${esc(t.name)}</option>`).join('')}</select>
          <select name="site" class="search" style="flex:1;margin:0"><option value="">כללי + אתרים</option><option value="general" ${sc === 'general' ? 'selected' : ''}>תוכן כללי בלבד</option>${sites.map((s) => `<option value="${s.id}" ${s.id === sc ? 'selected' : ''}>${esc(s.name)}</option>`).join('')}</select>
          ${isAdmin() ? `<select name="status" class="search" style="flex:1;margin:0"><option value="">כל הסטטוסים</option><option value="draft" ${st === 'draft' ? 'selected' : ''}>טיוטות</option><option value="approved" ${st === 'approved' ? 'selected' : ''}>מאושרים</option></select>` : ''}
        </div>
        ${isAdmin() ? `<label class="row muted"><input type="checkbox" name="pending" value="1" ${pend ? 'checked' : ''}> רק מסמכים שסיווג המקור שלהם ממתין לאישור</label>` : ''}
        <div class="row"><button class="btn">חיפוש</button>${canUpload ? '<a class="btn secondary" href="#/upload">+ העלאת תוכן</a>' : ''}
          ${isAdmin() && !searched && st === 'draft' && rows.length ? `<button type="button" class="btn secondary" id="bulk">אישור ${rows.length} הטיוטות המסוננות</button>` : ''}</div>
      </form>
      <div class="card"><div class="muted" style="margin-bottom:6px">${rows.length} ${searched ? 'מסמכים תואמים' : 'מסמכים'}</div>
      <ul class="list">${rows.map((d) => `
        <li class="link" data-doc="${d.document_id || d.id}"><div class="grow">
          <b>${esc(d.title)}</b>
          <div class="muted">${esc(tradeName(tl, d.trade_id))} · ${d.site_id ? esc(siteName(d.site_id)) : 'כללי'}${d.source_type && d.source_type !== 'ecocity' ? ' · ' + esc(SOURCE_TYPES[d.source_type]) + (d.source_name ? ' ' + esc(d.source_name) : '') : ''}</div>
          ${(d.snippets || []).map((s) => `<div class="muted" style="font-size:13px;margin-top:4px">…${esc(s.snippet)}…${s.page ? ` (עמ' ${s.page})` : ''}</div>`).join('')}
        </div>
        ${d.status === 'draft' ? '<span class="badge amber">טיוטה</span>' : ''}${d.source_confirmed === false ? '<span class="badge red">מקור לאישור</span>' : ''}${d.is_product_basket ? '<span class="badge">סל מוצרים</span>' : ''}
        </li>`).join('') || `<li class="muted">${searched ? 'לא נמצא במאגר.' : isAdmin() ? 'המאגר ריק. אפשר לייבא את הפורטל הקודם בהגדרות ← ייבוא.' : 'אין עדיין תוכן מאושר.'}</li>`}</ul></div>`);
    const f = document.getElementById('sf');
    f.onsubmit = (e) => { e.preventDefault(); const u = new URLSearchParams(); for (const [k, v] of new FormData(f)) if (v) u.set(k, v); go('#/library?' + u.toString()); };
    f.querySelectorAll('select, input[type=checkbox]').forEach((el) => (el.onchange = () => f.requestSubmit()));
    $all('[data-doc]').forEach((el) => (el.onclick = () => go(`#/doc/${el.dataset.doc}`)));
    document.getElementById('bulk')?.addEventListener('click', async () => {
      if (!(await confirmBox(`לאשר ${rows.length} מסמכים? הם יהיו גלויים לכל המשתמשים המורשים.`))) return;
      try { const ids = rows.map((r) => r.id); for (let i = 0; i < ids.length; i += 80) await must(sb.from('documents').update({ status: 'approved' }).in('id', ids.slice(i, i + 80))); toast('אושרו'); viewLibrary(params); } catch (er) { toast(errMsg(er)); }
    });
  }
  const $all = (s) => document.querySelectorAll(s);

  // ---------- מסמך ----------
  async function viewDoc(id) {
    loading();
    const [d, tl, versions, chunks, assets, sites] = await Promise.all([
      must(sb.from('documents').select('*').eq('id', id).single()),
      trades(),
      must(sb.from('document_versions').select('*').eq('document_id', id).order('version_no', { ascending: false })),
      must(sb.from('chunks').select('id,section,topic,page,kind,body,sort_order').eq('document_id', id).eq('is_active', true).order('sort_order').limit(2000)),
      must(sb.from('document_assets').select('*').eq('document_id', id).order('sort_order')),
      mySites(),
    ]);
    const cur = versions.find((v) => v.is_current);
    const canEdit = isAdmin() || (isPM() && d.site_id && sites.some((s) => s.id === d.site_id));
    const groups = [];
    chunks.forEach((c) => { const key = c.section || (c.page ? `עמוד ${c.page}` : ''); const g = groups.at(-1); if (g && g.key === key) g.items.push(c); else groups.push({ key, items: [c] }); });
    shell(d.title, `
      <div class="card stack">
        <div class="row">
          <span class="badge">${esc(tradeName(tl, d.trade_id))}</span>
          <span class="badge ${d.status === 'approved' ? '' : 'amber'}">${STATUS[d.status]}</span>
          <span class="badge gray">${d.site_id ? esc(sites.find((s) => s.id === d.site_id)?.name || 'אתר') : 'תוכן כללי'}</span>
          <span class="badge ${d.source_confirmed ? 'gray' : 'red'}">מקור: ${esc(SOURCE_TYPES[d.source_type])}${d.source_name ? ' – ' + esc(d.source_name) : ''}${d.source_confirmed ? '' : ' (לאישור)'}</span>
          ${d.is_product_basket ? '<span class="badge">סל מוצרים</span>' : ''}
          ${cur ? `<span class="badge gray">גרסה ${cur.version_no}</span>` : ''}
        </div>
        ${d.source_note ? `<div class="note">${esc(d.source_note)}</div>` : ''}
        ${d.tags?.length ? `<div class="muted">תגיות: ${d.tags.map(esc).join(', ')}</div>` : ''}
        ${d.original_file ? `<div class="muted">קובץ מקור: ${esc(d.original_file)}</div>` : ''}
        ${cur?.file_path ? `<button class="btn" id="open">פתיחת הקובץ${cur.page_count ? ` (${cur.page_count} עמ')` : ''}</button>` : ''}
      </div>
      ${isAdmin() ? `<div class="card stack"><h2>ניהול (מנהל מערכת)</h2>
        <div class="row">
          ${d.status !== 'approved' ? '<button class="btn" id="approve">אישור המסמך</button>' : '<button class="btn secondary" id="unapprove">החזרה לטיוטה</button>'}
          ${!d.source_confirmed ? '<button class="btn secondary" id="confirmsrc">אישור סיווג המקור</button>' : ''}
          <button class="btn secondary" id="edit">עריכת פרטים</button>
          <button class="btn danger" id="archive">העברה לארכיון</button>
        </div></div>` : ''}
      ${canEdit ? `<div class="card stack"><h2>גרסה חדשה</h2>
        <p class="muted">הגרסה החדשה תחליף את הנוכחית בחיפוש. הגרסאות הקודמות נשמרות בהיסטוריה.</p>
        <input type="file" id="nv" accept=".pdf,.xlsx,.xls,.csv,.jpg,.jpeg,.png">
        <input class="search" id="nvnote" placeholder="מה השתנה (רשות)">
        <button class="btn secondary" id="nvbtn">העלאת גרסה</button><div id="nvst" class="muted"></div></div>` : ''}
      ${assets.length ? `<div class="card"><h2>תמונות (${assets.length})</h2><div class="row" id="imgs">${assets.map((a) => `<a data-asset="${esc(a.path)}" title="${esc(a.caption || '')}" style="width:96px;height:96px;background:#eceeed;border-radius:8px;display:block;overflow:hidden"></a>`).join('')}</div></div>` : ''}
      <div class="card"><h2>תוכן (${chunks.length} קטעים)</h2>
        ${groups.map((g) => `${g.key ? `<h3 style="font-size:15px;margin:16px 0 6px;color:var(--green)">${esc(g.key)}</h3>` : ''}
          ${g.items.map((c) => `<p style="margin:6px 0;white-space:pre-wrap">${esc(c.body)}</p>`).join('')}`).join('') || '<p class="muted">אין טקסט שחולץ מהמסמך (ייתכן שזה מסמך סרוק – יעובד בשלב ה-OCR).</p>'}
      </div>
      ${versions.length > 1 ? `<div class="card"><h2>היסטוריית גרסאות</h2><ul class="list">${versions.map((v) => `<li><div class="grow">גרסה ${v.version_no}${v.is_current ? ' (נוכחית)' : ''} · ${fmtDate(v.uploaded_at)}${v.note ? ' · ' + esc(v.note) : ''}</div>${v.file_path ? `<button class="btn secondary small" data-vfile="${esc(v.file_path)}">פתיחה</button>` : ''}</li>`).join('')}</ul></div>` : ''}`,
    { back: '#/library' });

    const openPath = async (p) => { const w = window.open('', '_blank'); const u = await signed(p); if (u) { if (w) w.location = u; else location.href = u; } else { w?.close(); toast('לא ניתן לפתוח את הקובץ'); } };
    document.getElementById('open')?.addEventListener('click', () => openPath(cur.file_path));
    $all('[data-vfile]').forEach((b) => (b.onclick = () => openPath(b.dataset.vfile)));
    $all('[data-asset]').forEach(async (a) => {
      const u = await signed(a.dataset.asset);
      if (u) { a.innerHTML = `<img src="${u}" alt="" style="width:100%;height:100%;object-fit:cover">`; a.href = u; a.target = '_blank'; }
    });
    const upd = async (patch, msg) => { try { await must(sb.from('documents').update(patch).eq('id', id)); toast(msg); viewDoc(id); } catch (er) { toast(errMsg(er)); } };
    document.getElementById('approve')?.addEventListener('click', () => upd({ status: 'approved' }, 'המסמך אושר'));
    document.getElementById('unapprove')?.addEventListener('click', () => upd({ status: 'draft' }, 'הוחזר לטיוטה'));
    document.getElementById('confirmsrc')?.addEventListener('click', () => upd({ source_confirmed: true }, 'סיווג המקור אושר'));
    document.getElementById('archive')?.addEventListener('click', async () => { if (await confirmBox('להעביר את המסמך לארכיון? הוא יוסתר מהמאגר ומהחיפוש.')) upd({ status: 'archived' }, 'הועבר לארכיון'); });
    document.getElementById('edit')?.addEventListener('click', () => editDocModal(d, tl, sites, () => viewDoc(id)));
    document.getElementById('nvbtn')?.addEventListener('click', async () => {
      const file = document.getElementById('nv').files[0]; const st = document.getElementById('nvst');
      if (!file) return toast('בחר קובץ');
      try {
        st.textContent = 'מעבד את הקובץ…';
        const { chunks: cs, pageCount } = await buildChunks(file);
        const vno = (versions[0]?.version_no || 0) + 1;
        const v = await must(sb.from('document_versions').insert({ document_id: id, version_no: vno, file_name: file.name, mime_type: file.type, size_bytes: file.size, page_count: pageCount || null, note: document.getElementById('nvnote').value || null, is_current: false, uploaded_by: state.me.id }).select('id').single());
        st.textContent = 'מעלה…';
        const path = await uploadFile(id, v.id, file);
        await must(sb.from('document_versions').update({ file_path: path }).eq('id', v.id));
        await insertChunks(cs.map((c) => ({ ...c, document_id: id, version_id: v.id, is_active: false })));
        await must(sb.rpc('activate_version', { p_version: v.id }));
        toast(`גרסה ${vno} הועלתה`); viewDoc(id);
      } catch (er) { st.textContent = ''; toast(errMsg(er)); }
    });
  }

  function editDocModal(d, tl, sites, done) {
    modal(`<form class="stack" id="ef"><h2>עריכת פרטי מסמך</h2>
      <label class="f">כותרת<input name="title" value="${esc(d.title)}" required></label>
      <label class="f">מקצוע<select name="trade_id">${tl.map((t) => `<option value="${t.id}" ${t.id === d.trade_id ? 'selected' : ''}>${esc(t.name)}</option>`).join('')}</select></label>
      <label class="f">תגיות (מופרדות בפסיק)<input name="tags" value="${esc((d.tags || []).join(', '))}"></label>
      <label class="f">שיוך<select name="site_id"><option value="">תוכן כללי של החברה</option>${sites.map((s) => `<option value="${s.id}" ${s.id === d.site_id ? 'selected' : ''}>${esc(s.name)}</option>`).join('')}</select></label>
      <label class="f">סיווג מקור<select name="source_type">${Object.entries(SOURCE_TYPES).map(([k, v]) => `<option value="${k}" ${k === d.source_type ? 'selected' : ''}>${v}</option>`).join('')}</select></label>
      <label class="f">שם החברה / הספק<input name="source_name" value="${esc(d.source_name || '')}"></label>
      <label class="row"><input type="checkbox" name="is_product_basket" ${d.is_product_basket ? 'checked' : ''}> חלק מסל המוצרים של אקוסיטי</label>
      <div class="row"><button class="btn">שמירה</button><button type="button" class="btn secondary" data-close>ביטול</button></div></form>`,
    (m, close) => {
      const f = m.querySelector('#ef');
      f.onsubmit = async (e) => {
        e.preventDefault();
        const patch = {
          title: f.title.value.trim(), trade_id: f.trade_id.value, site_id: f.site_id.value || null,
          tags: f.tags.value.split(',').map((t) => t.trim()).filter(Boolean),
          source_type: f.source_type.value, source_name: f.source_name.value.trim() || null,
          is_product_basket: f.is_product_basket.checked, source_confirmed: true,
        };
        try { await must(sb.from('documents').update(patch).eq('id', d.id)); close(); toast('נשמר'); done(); } catch (er) { toast(errMsg(er)); }
      };
    });
  }

  // ---------- העלאת תוכן ----------
  async function viewUpload() {
    loading();
    const [tl, sites] = await Promise.all([trades(), mySites()]);
    const scopeOpts = (isAdmin() ? '<option value="">תוכן כללי של החברה</option>' : '') + sites.map((s) => `<option value="${s.id}">${esc(s.name)}</option>`).join('');
    shell('העלאת תוכן', `
      <form class="card stack" id="uf">
        <div class="row"><label class="row"><input type="radio" name="mode" value="file" checked> קובץ (PDF, אקסל, תמונה)</label>
          <label class="row"><input type="radio" name="mode" value="text"> הדבקת טקסט</label></div>
        <div id="filebox"><input type="file" name="file" accept=".pdf,.xlsx,.xls,.xlsm,.csv,.jpg,.jpeg,.png"></div>
        <div id="textbox" hidden><label class="f">טקסט<textarea name="text" rows="10"></textarea></label></div>
        <label class="f">כותרת<input name="title" placeholder="ברירת מחדל: שם הקובץ"></label>
        <label class="f">מקצוע<select name="trade_id">${tl.map((t) => `<option value="${t.id}">${esc(t.name)}</option>`).join('')}</select></label>
        <label class="f">תגיות (מופרדות בפסיק, רשות)<input name="tags"></label>
        <label class="f">שיוך<select name="site_id">${scopeOpts}</select></label>
        ${isAdmin() ? `<label class="f">סיווג מקור<select name="source_type">${Object.entries(SOURCE_TYPES).map(([k, v]) => `<option value="${k}">${v}</option>`).join('')}</select></label>
          <label class="f">שם החברה / הספק (אם לא אקוסיטי)<input name="source_name"></label>
          <label class="row"><input type="checkbox" name="is_product_basket"> חלק מסל המוצרים של אקוסיטי</label>
          <label class="row"><input type="checkbox" name="approve"> לאשר מיד (בלי טיוטה)</label>` : ''}
        <p class="muted">המערכת מחלצת את הטקסט לחיפוש, ובודקת אם מופיע בו שם של חברה אחרת. במקרה כזה המסמך יסומן "מקור לאישור".</p>
        <button class="btn">העלאה</button><div id="st" class="muted"></div>
      </form>`, { back: '#/library' });
    const f = document.getElementById('uf');
    f.querySelectorAll('[name=mode]').forEach((r) => (r.onchange = () => { const t = f.mode.value === 'text'; document.getElementById('filebox').hidden = t; document.getElementById('textbox').hidden = !t; }));
    f.onsubmit = async (e) => {
      e.preventDefault();
      const st = document.getElementById('st'); const btn = f.querySelector('button'); btn.disabled = true;
      try {
        const isText = f.mode.value === 'text'; const file = f.file.files[0];
        if (!isText && !file) throw new Error('בחר קובץ');
        if (isText && !f.text.value.trim()) throw new Error('הדבק טקסט');
        st.textContent = 'מחלץ טקסט…';
        const { chunks, pageCount } = await buildChunks(file, isText ? f.text.value : null);
        const title = f.title.value.trim() || (isText ? f.text.value.trim().slice(0, 60) : file.name.replace(/\.[^.]+$/, ''));
        const detected = await detectCompany(title + '\n' + (file?.name || '') + '\n' + chunks.slice(0, 5).map((c) => c.body).join('\n'));
        const doc = {
          title, trade_id: f.trade_id.value, site_id: f.site_id.value || null, doc_type: isText ? 'text' : 'file',
          tags: f.tags.value.split(',').map((t) => t.trim()).filter(Boolean), created_by: state.me.id,
          original_file: file?.name || null,
        };
        if (isAdmin()) {
          Object.assign(doc, { source_type: f.source_type.value, source_name: f.source_name.value.trim() || null, is_product_basket: f.is_product_basket.checked, status: f.approve.checked ? 'approved' : 'draft' });
        }
        if (detected && doc.source_type !== 'other_company') Object.assign(doc, detected);
        const d = await must(sb.from('documents').insert(doc).select('id').single());
        const v = await must(sb.from('document_versions').insert({ document_id: d.id, version_no: 1, file_name: file?.name || null, mime_type: file?.type || 'text/plain', size_bytes: file?.size || null, page_count: pageCount || null, uploaded_by: state.me.id }).select('id').single());
        if (file) { st.textContent = 'מעלה את הקובץ…'; const path = await uploadFile(d.id, v.id, file); await must(sb.from('document_versions').update({ file_path: path }).eq('id', v.id)); }
        st.textContent = 'שומר לחיפוש…';
        await insertChunks(chunks.map((c) => ({ ...c, document_id: d.id, version_id: v.id })));
        toast(detected ? `הועלה. זוהה "${detected.source_name}" – סומן לאישור מקור` : 'התוכן הועלה');
        go(`#/doc/${d.id}`);
      } catch (er) { st.textContent = ''; toast(errMsg(er)); btn.disabled = false; }
    };
  }

  // ---------- ייבוא הפורטל הקודם ----------
  const TRADE_BY_CATEGORY = { 'שלד ושיקום': 'שלד', 'בקרות ומערכות': 'בקרת איכות כללית' };
  const TRADE_RULES = [
    [/צ'ק ליסט|צ'קליסט|צק ליסט/, 'בקרת איכות כללית'], [/ספרינקלר/, 'כיבוי אש וספרינקלרים'], [/מיזוג|VRF|צ'ילר|צילר/, 'מיזוג אוויר'], [/חשמל|תאורה/, 'חשמל'],
    [/אינסטלציה|אגנית|סניטר/, 'אינסטלציה'], [/איטום|הצפה|אטימות|חגורות|רולקות/, 'איטום'],
    [/ריצוף|רצפה צפה|חיפוי|אריח|מקלחון|דקטון|אבן|טרקוטה|מדרגות/, 'ריצוף וחיפוי'], [/גבס|שפכטל/, 'גבס ומחיצות'],
    [/אשבונד|בלוק|איטונג|בניה|בנייה/, 'בנייה (בלוקים)'], [/טיח|צבע|שליכט|גליות/, 'טיח וצבע'],
    [/כלונס|יסודות|יציקת|יציקה|שלד|בטון|מי תהום|ברזל/, 'שלד'], [/דלת/, 'דלתות'], [/סל מוצרים/, 'סל מוצרים'],
  ];
  const finals = (t) => t.replace(/[ךםןףץ]/g, (c) => ({ 'ך': 'כ', 'ם': 'מ', 'ן': 'נ', 'ף': 'פ', 'ץ': 'צ' }[c]));
  const RULES_N = TRADE_RULES.map(([re, n]) => [new RegExp(finals(re.source)), n]);
  const guessTrade = (text) => (RULES_N.find(([re]) => re.test(finals(text))) || [, 'בקרת איכות כללית'])[1];

  async function viewImport() {
    if (!isAdmin()) return go('#/home');
    shell('ייבוא הפורטל הקודם', `
      <div class="card stack">
        <p>הייבוא מעביר למערכת את כל התוכן מתיקיית <b>"פורטל בקרת איכות אקו סיטי"</b>: קטעי הידע, הכרעות אקוסיטי, מסמכי ה-PDF והתמונות.</p>
        <ul class="muted"><li>כל מה שמיובא נכנס כ<b>טיוטה</b> ומחכה לאישור שלך.</li>
          <li>מסמכים שמוזכרת בהם חברה אחרת (למשל תדהר) מסומנים "מקור לאישור".</li>
          <li>תיקיית הארכיון (archive) לא מיובאת. אפשר להריץ שוב בלי ליצור כפילויות.</li></ul>
        <label class="f">בחר את התיקייה <b>"פורטל בקרת איכות אקו סיטי"</b> בשולחן העבודה<input type="file" id="dir" webkitdirectory directory multiple></label>
        <div id="plan"></div>
      </div>`, { back: '#/settings' });
    document.getElementById('dir').onchange = (e) => prepareImport([...e.target.files]);
  }

  async function prepareImport(files) {
    const plan = document.getElementById('plan');
    const byPath = new Map(files.map((f) => [f.webkitRelativePath.split('/').slice(1).join('/'), f]));
    const readJson = async (p) => JSON.parse(await byPath.get(p).text());
    const readJsonl = async (p) => (await byPath.get(p).text()).split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
    try {
      for (const p of ['knowledge_internal/sources.json', 'knowledge_internal/document_index_v5.json', 'knowledge_internal/portal_working_v6.jsonl', 'knowledge_internal/company_working_standard.jsonl', 'knowledge_internal/image_index_v4.json'])
        if (!byPath.has(p)) throw new Error(`לא נמצא הקובץ ${p}. ודא שבחרת את התיקייה "פורטל בקרת איכות אקו סיטי".`);
      const sources = await readJson('knowledge_internal/sources.json');
      const docIndex = await readJson('knowledge_internal/document_index_v5.json');
      const portal = await readJsonl('knowledge_internal/portal_working_v6.jsonl');
      const standards = await readJsonl('knowledge_internal/company_working_standard.jsonl');
      const images = await readJson('knowledge_internal/image_index_v4.json');
      const srcName = new Map(sources.map((s) => [s.id, s.filename]));

      // מסמכי ידע לפי מקור
      const groups = new Map();
      portal.forEach((r, i) => {
        const key = r.source_id ? r.source_id.replace(/^QC-/, '') : (String(r.id).startsWith('mat-') ? 'MAT' : 'MISC');
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push({ ...r, _i: i, _qc: String(r.source_id || '').startsWith('QC-') });
      });
      const knowledge = [...groups.entries()].map(([key, rows]) => {
        const topics = {}; rows.filter((r) => !r._qc).forEach((r) => (topics[r.topic] = (topics[r.topic] || 0) + 1));
        const topTopic = Object.entries(topics).sort((a, b) => b[1] - a[1])[0]?.[0] || rows[0].topic;
        const file = srcName.get(key) || null;
        const title = key === 'MAT' ? 'מערכות חומרים אקוסיטי (טיח, צבע, ריצוף וחיפוי)' : topTopic;
        const all = rows.map((r) => r.text).join('\n');
        const company = all.includes('תדהר') ? 'תדהר' : null;
        const tags = ['פורטל קודם']; if (/פתיח(ת|ות) מלאכה/.test(file || '')) tags.push('פתיחת מלאכה');
        return {
          legacy_id: `K:${key}`, title, original_file: file, tags, doc_type: 'knowledge',
          trade: guessTrade(`${title} ${file || ''}`),
          source: company ? { source_type: 'other_company', source_name: company, source_confirmed: false, source_note: `מופיע "${company}" בתוכן – אפשר להשתמש בשיטת הביצוע ובדרישות, לא בסל המוצרים` } : null,
          chunks: rows.map((r, j) => ({ legacy_id: r.id, topic: r.topic, kind: r.kind, sort_order: j,
            section: r._qc ? `בקרת איכות${r.section ? ' – ' + r.section : ''}` : (r.section || r.topic), body: r.text })),
        };
      });
      const decisions = standards.filter((s) => s.kind === 'company_decision');
      knowledge.push({
        legacy_id: 'K:EC-DECISIONS', title: 'הכרעות אקוסיטי – לאישור מחדש', original_file: null, tags: ['הכרעות מנהל', 'פורטל קודם'], doc_type: 'knowledge',
        trade: 'בקרת איכות כללית', source: null,
        chunks: decisions.map((s, j) => ({ legacy_id: s.id, topic: s.topic, kind: s.kind, section: s.topic, body: `${s.text}${s.source ? `\n(מקור: ${s.source})` : ''}`, sort_order: j })),
      });

      // מסמכי PDF
      const pdfs = docIndex.filter((x) => byPath.has('site/' + x.path)).map((x) => ({
        legacy_id: `P:${x.id}`, title: x.title, original_file: x.path, tags: ['פורטל קודם'], doc_type: 'file',
        trade: /סל מוצרים/.test(x.title) ? 'סל מוצרים' : (TRADE_BY_CATEGORY[x.category] || x.category),
        is_product_basket: /סל מוצרים/.test(x.title),
        source: /ספק|פרויקטלית/.test(x.status) ? { source_type: 'ecocity', source_confirmed: false, source_note: `סווג בפורטל הקודם: "${x.status}" – יש לבדוק תחולה ומקור` } : null,
        file: byPath.get('site/' + x.path),
      }));
      const imgs = images.filter((im) => im.source_id && byPath.has('site/' + im.path)).map((im) => ({
        legacy_id: `I:${im.id}`, doc_legacy: `K:${im.source_id}`, file: byPath.get('site/' + im.path),
        caption: `${im.sheet || ''}${im.anchor_row ? ` · שורות ${im.anchor_row}–${im.end_row}` : ''}`,
      }));
      const nChunks = knowledge.reduce((a, k) => a + k.chunks.length, 0);
      const mb = (pdfs.reduce((a, p) => a + p.file.size, 0) + imgs.reduce((a, i) => a + i.file.size, 0)) / 1048576;
      plan.innerHTML = `<div class="ok card" style="background:var(--green-soft)">
        <b>נמצאו:</b> ${knowledge.length} מסמכי ידע (${nChunks} קטעים), ${pdfs.length} מסמכי PDF, ${imgs.length} תמונות (כ-${Math.round(mb)}MB להעלאה).
        <br>מסמכים שזוהה בהם תדהר: ${knowledge.filter((k) => k.source).length}.</div>
        <button class="btn block" id="go">התחלת ייבוא</button>
        <div id="prog" class="muted" style="margin-top:8px"></div><progress id="bar" max="100" value="0" style="width:100%" hidden></progress>`;
      document.getElementById('go').onclick = () => runImport(knowledge, pdfs, imgs);
    } catch (er) { plan.innerHTML = `<div class="err">${esc(errMsg(er))}</div>`; }
  }

  async function runImport(knowledge, pdfs, imgs) {
    const btn = document.getElementById('go'); btn.disabled = true;
    const prog = document.getElementById('prog'); const bar = document.getElementById('bar'); bar.hidden = false;
    const total = knowledge.length + pdfs.length + imgs.length; let done = 0, skipped = 0, failed = [];
    const tick = (msg) => { done++; bar.value = Math.round((done / total) * 100); prog.textContent = `${done}/${total} · ${msg}`; };
    const tl = await trades(); const tid = (n) => (tl.find((t) => t.name === n) || tl.find((t) => t.name === 'בקרת איכות כללית')).id;
    const existing = new Map((await must(sb.from('documents').select('id,legacy_id').not('legacy_id', 'is', null).limit(5000))).map((r) => [r.legacy_id, r.id]));
    const existingAssets = new Set((await must(sb.from('document_assets').select('legacy_id').not('legacy_id', 'is', null).limit(5000))).map((r) => r.legacy_id));
    const createDoc = async (k, extra = {}) => {
      const d = await must(sb.from('documents').insert({
        title: k.title, trade_id: tid(k.trade), tags: k.tags, doc_type: k.doc_type, legacy_id: k.legacy_id, original_file: k.original_file,
        is_product_basket: !!k.is_product_basket, status: 'draft', created_by: state.me.id, ...(k.source || {}), ...extra,
      }).select('id').single());
      const v = await must(sb.from('document_versions').insert({ document_id: d.id, version_no: 1, uploaded_by: state.me.id, note: 'ייבוא מהפורטל הקודם' }).select('id').single());
      return { docId: d.id, verId: v.id };
    };
    const cleanup = async (legacy) => { const id = existing.get(legacy); if (id) { existing.delete(legacy); try { await sb.from('documents').delete().eq('id', id); } catch {} } };
    for (const k of knowledge) {
      try {
        if (existing.has(k.legacy_id)) { skipped++; tick(`קיים: ${k.title}`); continue; }
        const { docId, verId } = await createDoc(k);
        existing.set(k.legacy_id, docId);
        await insertChunks(k.chunks.map((c) => ({ ...c, document_id: docId, version_id: verId })));
        tick(k.title);
      } catch (er) { failed.push(`${k.title}: ${errMsg(er)}`); await cleanup(k.legacy_id); tick('שגיאה'); }
    }
    for (const p of pdfs) {
      try {
        if (existing.has(p.legacy_id)) { skipped++; tick(`קיים: ${p.title}`); continue; }
        let chunks = [], pageCount = null, src = p.source;
        try { const r = await buildChunks(p.file); chunks = r.chunks; pageCount = r.pageCount; } catch { /* PDF ללא טקסט */ }
        const txt = chunks.slice(0, 8).map((c) => c.body).join(' ');
        if (txt.includes('תדהר')) src = { source_type: 'other_company', source_name: 'תדהר', source_confirmed: false, source_note: 'מופיע "תדהר" בתוכן – אפשר להשתמש בשיטת הביצוע ובדרישות, לא בסל המוצרים' };
        const { docId, verId } = await createDoc({ ...p, source: src });
        existing.set(p.legacy_id, docId);
        const path = await uploadFile(docId, verId, p.file);
        await must(sb.from('document_versions').update({ file_path: path, file_name: p.file.name, mime_type: 'application/pdf', size_bytes: p.file.size, page_count: pageCount }).eq('id', verId));
        await insertChunks(chunks.map((c) => ({ ...c, document_id: docId, version_id: verId })));
        tick(p.title);
      } catch (er) { failed.push(`${p.title}: ${errMsg(er)}`); await cleanup(p.legacy_id); tick('שגיאה'); }
    }
    let order = 0;
    for (const im of imgs) {
      try {
        const docId = existing.get(im.doc_legacy);
        if (!docId || existingAssets.has(im.legacy_id)) { skipped++; tick('תמונה קיימת / ללא מסמך'); continue; }
        const path = `${docId}/img/${im.legacy_id.slice(2)}.jpg`;
        const { error } = await sb.storage.from('docs').upload(path, im.file, { contentType: 'image/jpeg', upsert: true });
        if (error) throw error;
        await must(sb.from('document_assets').insert({ document_id: docId, path, caption: im.caption, legacy_id: im.legacy_id, sort_order: order++ }));
        tick('תמונה');
      } catch (er) { failed.push(`תמונה ${im.legacy_id}: ${errMsg(er)}`); tick('שגיאה'); }
    }
    tradesCache = null;
    prog.innerHTML = `<div class="${failed.length ? 'note' : 'ok card'}"><b>הייבוא הסתיים.</b> ${done - skipped - failed.length} פריטים יובאו, ${skipped} דולגו (כבר קיימים), ${failed.length} נכשלו.
      ${failed.length ? `<details><summary>פירוט שגיאות</summary><pre style="white-space:pre-wrap;direction:rtl">${esc(failed.join('\n'))}</pre></details><p>אפשר להריץ שוב – רק מה שנכשל ייובא.</p>` : ''}
      <p><a href="#/library?status=draft">מעבר לטיוטות לאישור ←</a></p></div>`;
  }

  return {
    library: viewLibrary, doc: viewDoc, upload: viewUpload, import: viewImport,
  };
}

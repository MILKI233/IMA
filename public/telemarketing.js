// דף הטלפנות — טלפנית רואה רק את הלידים שלה; ניהול רואה הכל, מייבא ומשייך.
let USER = JSON.parse(localStorage.getItem('gemach_user') || 'null');
let META = null;
let LEADS = [];
const SELECTED = new Set();
let STATUS_FILTER = '';
let CURRENT = null;      // הליד הפתוח בכרטיס
let IMPORT_DATA = null;  // הקובץ בבסיס 64 בין התצוגה המקדימה לייבוא
let NEXT_MODE = false;   // הכרטיס נפתח דרך "הליד הבא"
let NEXT_SKIP = [];      // לידים שכבר עברו בסבב הזה (דילגה או תיעדה)

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const WHO = ['היא עצמה', 'הבעל', 'בן / בת', 'קרובת משפחה'];

async function api(path, opts = {}) {
    const res = await fetch(path, {
        ...opts,
        headers: { 'Content-Type': 'application/json', 'x-user-id': USER ? USER.id : '', ...(opts.headers || {}) },
        body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) { localStorage.removeItem('gemach_user'); location.reload(); }
    if (!res.ok) throw new Error(data.error || 'שגיאה');
    return data;
}

// "2026-12-29 14:30" → "29/12 14:30"
function fmt(dt, withTime = true) {
    if (!dt) return '';
    const m = String(dt).match(/^(\d{4})-(\d{2})-(\d{2})[ T]?(\d{2}:\d{2})?/);
    if (!m) return dt;
    return `${m[3]}/${m[2]}` + (withTime && m[4] && m[4] !== '00:00' ? ` ${m[4]}` : '');
}
const nowLocal = () => {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};
const toInput = (dt) => (dt ? String(dt).replace(' ', 'T').slice(0, 16) : '');
const statusById = (id) => META.statuses.find((s) => s.id === id);
const money = (n) => (Number(n) ? '₪' + Math.round(Number(n)).toLocaleString('he-IL') : '');

/* ---------- כניסה ---------- */
function initLogin() {
    const go = async () => {
        const code = $('#login-code').value.trim();
        $('#login-error').textContent = '';
        try {
            const res = await fetch('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }) });
            const u = await res.json();
            if (!res.ok) throw new Error(u.error || 'קוד שגוי');
            if (!(u.features || []).includes('telemarketing')) throw new Error('לקוד הזה אין הרשאה לטלפנות. אפשר לבקש מהמנהלת.');
            USER = u;
            localStorage.setItem('gemach_user', JSON.stringify(u));
            start();
        } catch (e) { $('#login-error').textContent = e.message; }
    };
    $('#login-btn').onclick = go;
    $('#login-code').addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
}

async function start() {
    try { META = await api('/api/tm/meta'); }
    catch (e) { $('#login-screen').classList.remove('hidden'); $('#login-error').textContent = e.message; return; }
    $('#login-screen').classList.add('hidden');
    $('#app').classList.remove('hidden');
    document.body.classList.toggle('not-mgr', !META.canManage);
    $('#helloLine').textContent = META.canManage ? `שלום ${META.me.name} · ניהול הטלפנות` : `שלום ${META.me.name} · הלידים שלך`;
    // טלפנית בלבד אינה צריכה את מערכת המשימות
    if ((USER.features || []).length === 1) $('#backLink').style.display = 'none';
    const b = META.brand || {};
    const root = document.documentElement.style;
    if (b.campaign_brand_primary) root.setProperty('--c-rose', b.campaign_brand_primary);
    if (b.campaign_brand_accent) root.setProperty('--c-raspberry', b.campaign_brand_accent);
    if (b.campaign_brand_dark) root.setProperty('--c-dark', b.campaign_brand_dark);
    if (b.campaign_brand_logo) { $('#brandLogo').src = b.campaign_brand_logo; $('#brandLogo').style.display = 'block'; }
    applyPerms();
    fillSelects();
    loadLeads();
    pulse();
    setInterval(pulse, 30000);
}

function fillSelects() {
    const groups = META.groups.filter((g) => g.active);
    const statuses = META.statuses.filter((s) => s.active);
    const opt = (v, t) => `<option value="${v}">${esc(t)}</option>`;
    $('#fGroup').innerHTML = opt('', 'כל הקבוצות') + groups.map((g) => opt(g.id, g.name)).join('') + opt('none', '— בלי קבוצה —');
    $('#fAssigned').innerHTML = opt('', 'כל הטלפניות') + opt('none', '— לא משויכים —') + META.telephonists.map((u) => opt(u.id, u.name)).join('');
    $('#bulkUser').innerHTML = opt('', 'שיוך לטלפנית…') + META.telephonists.map((u) => opt(u.id, u.name)).join('') + opt('__split', 'חלוקה שווה בין כולן') + opt('__none', 'ביטול שיוך');
    $('#bulkGroup').innerHTML = opt('', 'שיוך לקבוצה…') + groups.map((g) => opt(g.id, g.name)).join('') + opt('__none', 'בלי קבוצה');
    $('#bulkStatus').innerHTML = opt('', 'שינוי סטטוס…') + statuses.map((s) => opt(s.id, s.name)).join('');
    $('#cfStatus').innerHTML = statuses.map((s) => opt(s.id, s.name)).join('');
    $('#impGroup').innerHTML = opt('', '— בלי קבוצה —') + groups.map((g) => opt(g.id, g.name)).join('');
}

/* ---------- רשימת לידים ---------- */
function query() {
    const p = new URLSearchParams();
    if ($('#fQ').value.trim()) p.set('q', $('#fQ').value.trim());
    if ($('#fGroup').value) p.set('group', $('#fGroup').value);
    if (META.canManage && $('#fAssigned').value) p.set('assigned', $('#fAssigned').value);
    if ($('#fDue').checked) p.set('due', '1');
    if (STATUS_FILTER) p.set('status', STATUS_FILTER);
    else if ($('#fOpen').checked) p.set('open', '1');
    return p.toString();
}

async function loadLeads() {
    const data = await api('/api/tm/leads?' + query());
    LEADS = data.rows;
    for (const id of [...SELECTED]) if (!LEADS.some((l) => l.id === id)) SELECTED.delete(id);
    renderChips(data.counts, data.total);
    renderLeads();
}

function renderChips(counts, total) {
    const c = Object.fromEntries(counts.map((x) => [x.status_id, x.c]));
    const chips = [`<button class="tm-chip ${STATUS_FILTER ? '' : 'on'}" data-st="">הכל <b>${total}</b></button>`];
    for (const s of META.statuses) {
        if (!s.active && !c[s.id]) continue;
        chips.push(`<button class="tm-chip ${String(STATUS_FILTER) === String(s.id) ? 'on' : ''}" data-st="${s.id}">
            <span class="dot" style="background:${esc(s.color)}"></span>${esc(s.name)} <b>${c[s.id] || 0}</b></button>`);
    }
    $('#statusChips').innerHTML = chips.join('');
    $('#statusChips').querySelectorAll('.tm-chip').forEach((b) => b.onclick = () => { STATUS_FILTER = b.dataset.st; loadLeads(); });
}

function renderLeads() {
    const now = nowLocal();
    $('#leadRows').innerHTML = LEADS.map((l) => {
        const due = l.next_call_at && l.next_call_at <= now && !l.is_closed;
        return `<tr data-id="${l.id}" class="${due ? 'due' : ''} ${l.is_closed ? 'closed' : ''}">
            <td class="mgr-only"><input type="checkbox" class="sel" ${SELECTED.has(l.id) ? 'checked' : ''}></td>
            <td class="nm">${esc(l.name || '—')}${l.city ? `<div class="hint">${esc(l.city)}</div>` : ''}</td>
            <td>${l.phone ? `<a class="tel" href="tel:${esc(l.phone_norm || l.phone)}">${esc(l.phone)}</a>` : ''}</td>
            <td class="mgr-only">${esc(l.group_name || '')}</td>
            <td>${l.status_name ? `<span class="st-pill" style="background:${esc(l.status_color)}">${esc(l.status_name)}</span>` : ''}</td>
            <td class="mgr-only">${esc(l.assigned_name || '—')}</td>
            <td class="mgr-only">${l.call_count || ''}</td>
            <td class="mgr-only">${fmt(l.last_call_at)}</td>
            <td>${due ? '⏰ ' : ''}${fmt(l.next_call_at)}</td>
            <td class="upd-by mgr-only">${l.updated_by_name ? `${esc(l.updated_by_name)}<span class="hint">${fmt(l.updated_at)}</span>` : ''}</td>
        </tr>`;
    }).join('');
    const empty = $('#leadsEmpty');
    empty.classList.toggle('hidden', LEADS.length > 0);
    empty.textContent = META.canManage ? 'אין לידים שמתאימים לסינון. אפשר לייבא קובץ בלשונית "ייבוא אקסל".' : 'אין כרגע לידים שמשויכים אלייך בסינון הזה.';
    $('#leadRows').querySelectorAll('tr').forEach((tr) => {
        tr.onclick = (e) => {
            if (e.target.closest('a.tel')) return;
            if (e.target.classList.contains('sel')) {
                const id = Number(tr.dataset.id);
                e.target.checked ? SELECTED.add(id) : SELECTED.delete(id);
                updateBulk();
                return;
            }
            openLead(Number(tr.dataset.id));
        };
    });
    $('#selAll').checked = LEADS.length > 0 && LEADS.every((l) => SELECTED.has(l.id));
    updateBulk();
}

function updateBulk() {
    $('#bulkBar').classList.toggle('hidden', !SELECTED.size);
    $('#bulkCount').textContent = `${SELECTED.size} נבחרו`;
}

/* ---------- כרטיס ליד ---------- */
const FIELD_DEFS = [
    ['name', 'שם'], ['phone', 'טלפון'], ['phone2', 'טלפון נוסף'], ['email', 'מייל'], ['city', 'עיר'], ['address', 'כתובת'],
];

let MAIL_READY = false;
// שורה אחת קומפקטית במקום טופס פרטים מלא — העריכה נפתחת רק בלחיצה
function renderFacts(lead, extraCount) {
    const bits = [
        lead.phone2 ? `☎ <span dir="ltr">${esc(lead.phone2)}</span>` : '',
        lead.city || lead.address ? `📍 ${esc([lead.address, lead.city].filter(Boolean).join(', '))}` : '',
        lead.email ? `✉ <span dir="ltr">${esc(lead.email)}</span>` : '',
        lead.group_name ? `👥 ${esc(lead.group_name)}` : '',
        META.canManage ? `👤 ${esc(lead.assigned_name || 'לא משויך')}` : '',
        extraCount ? `➕ ${extraCount} פרטים מהאקסל` : '',
    ].filter(Boolean);
    $('#lmFacts').innerHTML = bits.map((b) => `<span class="f">${b}</span>`).join('');
}
function renderLinks(links) {
    $('#lmLinks').innerHTML = links.slice(0, 3).map((k) => `<div class="lk">
        ✉ נשלח ל-<span dir="ltr">${esc(k.email)}</span> ${fmt(k.sent_at)}${k.user_name ? ' ע"י ' + esc(k.user_name) : ''}
        ${k.opened_at ? `<span class="ok">👀 פתח את המייל ${fmt(k.opened_at)}</span>` : '<span class="no">עוד לא נפתח</span>'}
        ${k.clicked_at ? `<span class="ok">✔ לחץ על קישור התרומה ${fmt(k.clicked_at)}${k.click_count > 1 ? ` (${k.click_count} פעמים)` : ''}</span>` : ''}
    </div>`).join('');
}
const purchaseStatus = () => META.statuses.find((s) => s.active && s.is_purchase);
function fillDonateUrl(url, lead) {
    const e = (v) => encodeURIComponent(v ?? '');
    return url.replaceAll('{שם}', e(lead.name)).replaceAll('{טלפון}', e(lead.phone_norm || lead.phone))
        .replaceAll('{מייל}', e(lead.email)).replaceAll('{מזהה}', e(lead.id)).replaceAll('{טלפנית}', e(META.me.name));
}
// חלונית התשלום נפתחת מיד בלחיצה (אחרת הדפדפן חוסם אותה), והרישום ביומן יוצא ברקע
function openDonate() {
    if (!META.donateUrl) return alert(META.canManage ? 'עוד לא הוגדר קישור תרומה. מגדירים בלשונית "תרומה ויעדים".' : 'עוד לא הוגדר קישור תרומה. צריך לבקש מהמנהלת.');
    const w = 520, hgt = Math.min(820, screen.availHeight - 60);
    const win = window.open(fillDonateUrl(META.donateUrl, CURRENT), 'tmDonate',
        `width=${w},height=${hgt},left=${Math.max(0, screen.availWidth - w - 40)},top=30,resizable=yes,scrollbars=yes`);
    if (!win) return alert('הדפדפן חסם את החלונית. צריך לאשר חלונות קופצים לאתר הזה ולנסות שוב.');
    api(`/api/tm/leads/${CURRENT.id}/donate-opened`, { method: 'POST', body: {} }).catch(() => {});
    const ps = purchaseStatus();
    if (ps) pickOutcome(ps.id);
    $('#cfPurchase').classList.add('flash');
    setTimeout(() => $('#cfPurchase').classList.remove('flash'), 2500);
}
// "מה קרה בשיחה" — כפתור גדול לכל מצב. מצבים שלא צריכים שום פרט נוסף נשמרים בלחיצה אחת
const isNoAnswer = (st) => /לא ענ|אין מענה|תפוס/.test(st.name);
const inMinutes = (m) => { const d = new Date(Date.now() + m * 60000); const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`; };
const isQuick = (st) => !st.is_purchase && (st.is_closed || /לא ענ|אין מענה|תפוס/.test(st.name));
const isFirstStatus = (st) => st.id === META.statuses.filter((x) => x.active).sort((a, b) => a.sort - b.sort || a.id - b.id)[0]?.id;
function renderOutcomes() {
    const list = META.statuses.filter((st) => st.active && !isFirstStatus(st));
    $('#cfOutcomes').innerHTML = list.map((st) => `<button type="button" data-id="${st.id}" style="--st:${esc(st.color)}">
        ${esc(st.name)}</button>`).join('');
    $('#cfOutcomes').querySelectorAll('button').forEach((b) => b.onclick = () => pickOutcome(Number(b.dataset.id)));
}
function pickOutcome(id) {
    const st = statusById(id);
    $('#cfStatus').value = id;
    $('#cfErr').textContent = '';
    $('#cfOutcomes').querySelectorAll('button').forEach((b) => b.classList.toggle('on', Number(b.dataset.id) === id));
    if (isQuick(st)) { $('#cfMore').classList.add('hidden'); return saveCall({ quick: true }); }
    $('#cfMore').classList.remove('hidden');
    togglePurchase();
    $('#cfWhen').classList.toggle('hidden', !!(st.is_closed || st.is_purchase));
    if (!st.is_closed && !st.is_purchase && !$('#cfNext').value) $('#cfQuick button[data-d="1"]')?.click();
    setTimeout(() => (st.is_purchase ? $('#cfAmount') : $('#cfSummary')).focus(), 30);
}
function renderActions(lead) {
    const tel = String(lead.phone_norm || lead.phone || '').replace(/\D/g, '');
    const wa = $('#actWa');
    wa.style.display = tel ? '' : 'none';
    wa.href = tel ? 'https://wa.me/972' + tel.replace(/^0/, '') : '#';
    $('#actEdit').classList.toggle('on', !$('#lmEdit').classList.contains('hidden'));
}
function openMail() {
    const box = $('#lmMail');
    if (!box.classList.contains('hidden')) return box.classList.add('hidden');
    if (!MAIL_READY) return alert('המייל של המערכת לא מחובר, אז אי אפשר לשלוח.');
    const fill = (t) => String(t || '').replaceAll('{שם}', CURRENT.name || '').replaceAll('{טלפנית}', META.me.name || '');
    $('#mlTo').value = CURRENT.email || '';
    $('#mlSubject').value = fill(META.mailTpl?.subject);
    $('#mlBody').value = fill(META.mailTpl?.body);
    $('#mlLink').checked = !!META.donateUrl;
    $('#mlLink').disabled = !META.donateUrl;
    $('#mlErr').textContent = '';
    box.classList.remove('hidden');
    ($('#mlTo').value ? $('#mlBody') : $('#mlTo')).focus();
}
async function sendMail() {
    const btn = $('#mlSend');
    btn.disabled = true; btn.textContent = 'שולחת…';
    try {
        const r = await api(`/api/tm/leads/${CURRENT.id}/send-link`, { method: 'POST',
            body: { email: $('#mlTo').value.trim(), subject: $('#mlSubject').value, body: $('#mlBody').value, with_link: $('#mlLink').checked } });
        CURRENT.email = $('#mlTo').value.trim();
        renderLinks(r.links);
        $('#lmMail').classList.add('hidden');
        toast('✉ המייל נשלח');
    } catch (e) { $('#mlErr').textContent = e.message; }
    finally { btn.disabled = false; btn.textContent = 'שליחה'; }
}
function toast(html, actions = []) {
    const t = document.createElement('div');
    t.className = 'tm-toast';
    t.innerHTML = `<span>${html}</span>${actions.map((a, i) => `<button class="btn secondary" data-i="${i}">${esc(a.label)}</button>`).join('')}<button class="x">✕</button>`;
    actions.forEach((a, i) => (t.querySelector(`[data-i="${i}"]`).onclick = () => { t.remove(); a.run(); }));
    t.querySelector('.x').onclick = () => t.remove();
    $('#tmToasts').appendChild(t);
    setTimeout(() => t.remove(), 8000);
}

async function openLead(id, opts = {}) {
    if (!opts.next) NEXT_MODE = false;
    let { lead, calls, history = [], links = [], mailReady = false } = await api('/api/tm/leads/' + id);
    MAIL_READY = mailReady;
    CURRENT = lead;
    $('#lmTitle').textContent = lead.name || lead.phone || 'ליד';
    const dial = $('#lmDial');
    dial.style.display = lead.phone ? '' : 'none';
    dial.href = 'tel:' + (lead.phone_norm || lead.phone || '');
    dial.querySelector('span').textContent = lead.phone || '';
    const st = statusById(lead.status_id);
    $('#lmStatusBadge').textContent = st ? st.name : '';
    $('#lmStatusBadge').style.cssText = st ? `background:${st.color};color:#fff` : '';
    $('#lmMeta').textContent = [lead.call_count ? `${lead.call_count} שיחות` : 'עוד לא היו שיחות', lead.last_call_at ? `אחרונה ${fmt(lead.last_call_at)}` : '',
        lead.purchase_amount || lead.purchase_tickets ? `רכשה: ${[money(lead.purchase_amount), lead.purchase_tickets ? lead.purchase_tickets + ' כרטיסים' : ''].filter(Boolean).join(', ')}` : '']
        .filter(Boolean).join(' · ');
    $('#lmNextBar').classList.toggle('hidden', !NEXT_MODE);
    if (NEXT_MODE) $('#lmNextLeft').textContent = opts.left > 1 ? `מצב "הליד הבא" · עוד ${opts.left - 1} מחכים אחרי הליד הזה` : 'מצב "הליד הבא" · זה הליד האחרון שמחכה כרגע';
    $('#cfSave').textContent = NEXT_MODE ? 'שמירה ומעבר לליד הבא ▶' : 'שמירה';

    const groups = META.groups.filter((g) => g.active || g.id === lead.group_id);
    const selGroup = `<select data-f="group_id"><option value="">— בלי קבוצה —</option>${groups.map((g) =>
        `<option value="${g.id}" ${g.id === lead.group_id ? 'selected' : ''}>${esc(g.name)}</option>`).join('')}</select>`;
    const selUser = META.canManage
        ? `<label class="biz-field"><span>טלפנית אחראית</span><select data-f="assigned_user_id"><option value="">— לא משויך —</option>${META.telephonists.map((u) =>
            `<option value="${u.id}" ${u.id === lead.assigned_user_id ? 'selected' : ''}>${esc(u.name)}</option>`).join('')}</select></label>`
        : `<label class="biz-field"><span>טלפנית אחראית</span><input value="${esc(lead.assigned_name || '')}" disabled></label>`;
    $('#lmFields').innerHTML = FIELD_DEFS.map(([k, label]) =>
        `<label class="biz-field"><span>${label}</span><input data-f="${k}" value="${esc(lead[k] || '')}"></label>`).join('') +
        `<label class="biz-field"><span>קבוצה</span>${selGroup}</label>` + selUser;
    $('#lmFields').querySelectorAll('[data-f]').forEach((inp) => {
        inp.addEventListener('change', async () => {
            try {
                const r = await api('/api/tm/leads/' + lead.id, { method: 'PATCH', body: { [inp.dataset.f]: inp.value } });
                CURRENT = r.lead;
                inp.style.outline = '2px solid #2e8b57';
                setTimeout(() => (inp.style.outline = ''), 900);
                loadLeads();
            } catch (e) { alert(e.message); }
        });
    });
    const extra = JSON.parse(lead.extra || '{}');
    const keys = Object.keys(extra);
    $('#lmExtra').innerHTML = keys.length
        ? `<div class="tm-extra"><b>פרטים נוספים מהאקסל</b>${keys.map((k) => `<div><span>${esc(k)}:</span> ${esc(extra[k])}</div>`).join('')}</div>` : '';
    renderFacts(lead, keys.length);
    if (!opts.keepEdit) $('#lmEdit').classList.add('hidden');
    renderLinks(links);

    // טופס שיחה — מתאפס בכל פתיחה
    $('#cfWho').innerHTML = WHO.map((w) => `<button type="button">${esc(w)}</button>`).join('');
    $('#cfWho').querySelectorAll('button').forEach((b) => b.onclick = () => {
        const on = !b.classList.contains('on');
        $('#cfWho').querySelectorAll('button').forEach((x) => x.classList.remove('on'));
        if (on) { b.classList.add('on'); $('#cfWhoOther').value = ''; }
    });
    $('#cfWhoOther').value = '';
    $('#cfSummary').value = '';
    $('#cfStatus').value = '';
    $('#cfNext').value = toInput(lead.next_call_at);
    $('#cfMore').classList.add('hidden');
    $('#lmMail').classList.add('hidden');
    renderOutcomes();
    renderActions(lead);
    $('#cfErr').textContent = '';
    $('#cfAmount').value = '';
    $('#cfTickets').value = '';
    togglePurchase();
    $('#cfQuick').innerHTML = [['מחר', 1], ['בעוד 3 ימים', 3], ['בשבוע הבא', 7], ['בלי', 0]]
        .map(([t, d]) => `<button type="button" data-d="${d}">${t}</button>`).join('');
    $('#cfQuick').querySelectorAll('button').forEach((b) => b.onclick = () => {
        const d = Number(b.dataset.d);
        if (!d) { $('#cfNext').value = ''; return; }
        const t = new Date(); t.setDate(t.getDate() + d); t.setHours(10, 0, 0, 0);
        const p = (n) => String(n).padStart(2, '0');
        $('#cfNext').value = `${t.getFullYear()}-${p(t.getMonth() + 1)}-${p(t.getDate())}T10:00`;
    });

    const allCalls = calls;
    const showAll = !!opts.allCalls || calls.length <= 3;
    calls = showAll ? calls : calls.slice(0, 2);
    $('#lmMoreCalls').classList.toggle('hidden', showAll);
    $('#lmMoreCalls').textContent = `הצגת כל ${allCalls.length} השיחות ▾`;
    $('#lmMoreCalls').onclick = () => openLead(lead.id, { ...opts, next: NEXT_MODE, allCalls: true, keepEdit: !$('#lmEdit').classList.contains('hidden') });
    $('#lmCalls').innerHTML = calls.length ? calls.map((c) => `
        <div class="tm-callitem">
            <div class="meta">
                <b>${esc(c.user_name || '')}</b><span>${fmt(c.created_at)}</span>
                ${c.spoke_with ? `<span>דיברה עם: ${esc(c.spoke_with)}</span>` : ''}
                ${c.after_name ? `<span class="st-pill" style="background:${esc(c.after_color)}">${esc(c.after_name)}</span>` : ''}
                ${c.next_call_at ? `<span>לחזור: ${fmt(c.next_call_at)}</span>` : ''}
                ${c.amount || c.tickets ? `<span class="tm-money">🎟 ${[money(c.amount), c.tickets ? c.tickets + ' כרטיסים' : ''].filter(Boolean).join(', ')}</span>` : ''}
            </div>
            ${c.summary ? `<div class="txt">${esc(c.summary)}</div>` : ''}
            ${(META.canManage || c.user_id === META.me.id) ? `<button class="del" data-id="${c.id}">מחיקה</button>` : ''}
        </div>`).join('') : '<div class="empty">עוד לא תועדו שיחות עם הליד הזה.</div>';
    $('#lmHistCount').textContent = history.length;
    $('#lmHist').innerHTML = history.length ? history.map((h) => `<div class="h">
        <div class="w"><b>${esc(h.user_name || '')}</b> · ${fmt(h.at)} · ${esc(h.action)}</div>${h.details ? esc(h.details) : ''}</div>`).join('')
        : '<div class="empty">עוד אין שינויים רשומים בליד הזה.</div>';
    $('#lmCalls').querySelectorAll('.del').forEach((b) => b.onclick = async () => {
        if (!confirm('למחוק את תיעוד השיחה?')) return;
        await api('/api/tm/calls/' + b.dataset.id, { method: 'DELETE' });
        openLead(lead.id); loadLeads();
    });
    $('#leadModal').classList.remove('hidden');
}

function fillScript(text, lead) {
    return String(text || '').replaceAll('{שם}', lead.name || '').replaceAll('{טלפנית}', META.me.name || '');
}
function renderScriptBox(lead) {
    const sc = META.script || {};
    const has = (sc.opening || '').trim() || (sc.objections || []).length;
    $('#lmScript').style.display = has ? '' : 'none';
    $('#lmScriptOpen').textContent = fillScript(sc.opening, lead);
    $('#lmScriptObj').innerHTML = (sc.objections || []).map((o) =>
        `<details><summary>"${esc(o.q)}"</summary><div class="a">${esc(fillScript(o.a, lead))}</div></details>`).join('');
    // טלפנית שמשתמשת בתסריט — פתוח כברירת מחדל בשיחה הראשונה, סגור בחזרות כדי לא להעמיס
    $('#lmScript').open = !lead.call_count;
}

function togglePurchase() {
    const st = statusById(Number($('#cfStatus').value));
    $('#cfPurchase').classList.toggle('hidden', !(st && st.is_purchase));
}

/* ---------- הליד הבא ---------- */
async function goNext() {
    const btn = $('#nextBtn');
    btn.disabled = true;
    try {
        const r = await api('/api/tm/next?skip=' + NEXT_SKIP.join(','));
        if (!r.id) {
            NEXT_MODE = false;
            $('#leadModal').classList.add('hidden');
            const msg = NEXT_SKIP.length ? 'סיימת את כל הלידים שמחכים כרגע 👏' : 'אין כרגע לידים שמחכים לך. לידים עם מועד חזרה עתידי יופיעו כשיגיע הזמן.';
            NEXT_SKIP = [];
            alert(msg);
            loadLeads();
            return;
        }
        NEXT_MODE = true;
        await openLead(r.id, { next: true, left: r.left });
    } catch (e) { alert(e.message); }
    finally { btn.disabled = false; }
}

async function saveCall(opts = {}) {
    const who = $('#cfWhoOther').value.trim() || $('#cfWho .on')?.textContent || '';
    const st = statusById(Number($('#cfStatus').value));
    if (!st) { $('#cfErr').textContent = 'בוחרים קודם מה קרה בשיחה'; return; }
    const lead = CURRENT;
    try {
        const r = await api(`/api/tm/leads/${lead.id}/calls`, {
            method: 'POST',
            body: { spoke_with: who, summary: $('#cfSummary').value, status_id: st.id, outcome: true,
                // לא ענתה — חוזרות אליה בעוד שעה, ואז קופצת תזכורת
                next_call_at: st.is_closed || st.is_purchase ? '' : (opts.quick && isNoAnswer(st) ? inMinutes(60) : $('#cfNext').value),
                amount: $('#cfAmount').value, tickets: $('#cfTickets').value },
        });
        pulse();
        // נשמר — הכרטיס נסגר, והודעה קטנה מאפשרת לבטל אם לחצו בטעות
        toast(`✔ <b>${esc(lead.name || lead.phone || '')}</b>: ${esc(st.name)}${opts.quick && isNoAnswer(st) ? ' · תזכורת בעוד שעה ⏰' : ''}`, [{ label: 'ביטול', run: async () => {
            try { await api('/api/tm/calls/' + r.call_id, { method: 'DELETE' }); loadLeads(); toast('בוטל'); } catch (e) { alert(e.message); }
        } }]);
        if (NEXT_MODE) { NEXT_SKIP.push(lead.id); loadLeads(); return goNext(); }
        $('#leadModal').classList.add('hidden');
        loadLeads();
    } catch (e) { $('#cfErr').textContent = e.message; $('#cfMore').classList.remove('hidden'); }
}

/* ---------- ייבוא ---------- */
function readFileB64(file) {
    return new Promise((ok, bad) => {
        const r = new FileReader();
        r.onload = () => ok(String(r.result).split(',')[1]);
        r.onerror = bad;
        r.readAsDataURL(file);
    });
}

async function previewImport() {
    const f = $('#impFile').files[0];
    $('#impResult').classList.add('hidden');
    if (!f) return;
    try {
        IMPORT_DATA = await readFileB64(f);
        const p = await api('/api/tm/import/preview', { method: 'POST', body: { data: IMPORT_DATA } });
        $('#impInfo').textContent = `נמצאו ${p.total} שורות ו-${p.headers.length} עמודות. בדקי שהעמודות שויכו נכון:`;
        $('#impMap').innerHTML = META.fields.map((fd) => `<label>${fd.label}
            <select data-k="${fd.key}"><option value="">— אין —</option>${p.headers.map((h) =>
                `<option ${p.mapping[fd.key] === h ? 'selected' : ''}>${esc(h)}</option>`).join('')}</select></label>`).join('');
        $('#impUsers').innerHTML = META.telephonists.map((u) =>
            `<label class="tm-check"><input type="checkbox" value="${u.id}"> ${esc(u.name)}</label>`).join('') || '<span class="hint">אין עדיין טלפניות במערכת</span>';
        $('#impSample').innerHTML = `<thead><tr>${p.headers.map((h) => `<th>${esc(h)}</th>`).join('')}</tr></thead>` +
            `<tbody>${p.sample.map((r) => `<tr>${p.headers.map((h) => `<td>${esc(r[h])}</td>`).join('')}</tr>`).join('')}</tbody>`;
        $('#impStep2').classList.remove('hidden');
    } catch (e) { alert(e.message); }
}

async function commitImport() {
    const mapping = {};
    $('#impMap').querySelectorAll('select').forEach((s) => { if (s.value) mapping[s.dataset.k] = s.value; });
    const user_ids = [...$('#impUsers').querySelectorAll('input:checked')].map((i) => Number(i.value));
    $('#impCommit').disabled = true;
    try {
        const r = await api('/api/tm/import/commit', {
            method: 'POST',
            body: { data: IMPORT_DATA, mapping, group_id: $('#impGroup').value, user_ids, filename: $('#impFile').files[0]?.name },
        });
        $('#impResult').innerHTML = `✔ הייבוא הסתיים: <b>${r.added}</b> לידים חדשים, <b>${r.updated}</b> לידים קיימים הושלמו, ${r.skipped} שורות דולגו (ריקות או כפולות) מתוך ${r.total}.` +
            (user_ids.length ? `<br>הלידים החדשים חולקו בין ${user_ids.length} טלפניות.` : '') +
            (r.unknownGroup ? `<br>⚠ ב-${r.unknownGroup} שורות הקבוצה בקובץ לא מוכרת (${r.unknownGroupNames.map(esc).join(', ')}) — הן קיבלו את קבוצת ברירת המחדל. אפשר להוסיף את הקבוצה בלשונית "קבוצות וסטטוסים" ולייבא שוב.` : '');
        $('#impResult').classList.remove('hidden');
        $('#impStep2').classList.add('hidden');
        $('#impFile').value = '';
        IMPORT_DATA = null;
        loadImports();
        loadLeads();
    } catch (e) { alert(e.message); }
    $('#impCommit').disabled = false;
}

async function loadImports() {
    const rows = await api('/api/tm/imports');
    $('#impHistory').innerHTML = rows.length ? `<thead><tr><th>מתי</th><th>קובץ</th><th>מי</th><th>חדשים</th><th>הושלמו</th><th>דולגו</th></tr></thead><tbody>` +
        rows.map((r) => `<tr><td>${fmt(r.created_at)}</td><td>${esc(r.filename || '')}</td><td>${esc(r.by_user || '')}</td><td>${r.added}</td><td>${r.updated}</td><td>${r.skipped}</td></tr>`).join('') + '</tbody>'
        : '<tr><td class="empty">עוד לא היו ייבואים</td></tr>';
}

/* ---------- סיכום ---------- */
async function loadSummary() {
    const s = await api('/api/tm/summary');
    const total = s.byStatus.reduce((a, x) => a + x.c, 0);
    $('#sumStats').innerHTML = `<div class="stat-card"><div class="stat-num">${total}</div><div class="stat-label">לידים</div></div>` +
        `<div class="stat-card ${s.unassigned ? 'alert' : ''}"><div class="stat-num">${s.unassigned}</div><div class="stat-label">לא משויכים</div></div>` +
        s.byStatus.map((x) => `<div class="stat-card"><div class="stat-num" style="color:${esc(x.color)}">${x.c}</div><div class="stat-label">${esc(x.name)}</div></div>`).join('');
    $('#sumStats').innerHTML += `<div class="stat-card"><div class="stat-num tm-money">${money(s.totals.amount) || '₪0'}</div><div class="stat-label">נמכר בטלפנות</div></div>` +
        `<div class="stat-card"><div class="stat-num">${s.totals.tickets}</div><div class="stat-label">כרטיסים</div></div>` +
        `<div class="stat-card"><div class="stat-num">${s.totals.buyers}</div><div class="stat-label">רוכשות</div></div>`;
    $('#sumTable').innerHTML = `<thead><tr><th>טלפנית</th><th>לידים</th><th>עוד לא נגעה</th><th>שיחות</th><th>שיחות היום</th><th>טופלו עד הסוף</th>
        <th>רוכשות</th><th>סכום</th><th>כרטיסים</th><th>מייל לתזכורת</th><th>תזכורת</th></tr></thead><tbody>` +
        (s.rows.map((r) => `<tr data-uid="${r.id}"><td>${esc(r.name)}</td><td>${r.leads}</td><td>${r.untouched}</td><td>${r.calls}</td><td>${r.calls_today}</td><td>${r.closed}</td>
            <td>${r.buyers || ''}</td><td class="tm-money">${money(r.amount)}</td><td>${r.tickets || ''}</td>
            <td><input class="em" type="email" value="${esc(r.email || '')}" placeholder="name@gmail.com"></td>
            <td><input type="checkbox" class="rm" ${r.remind ? 'checked' : ''}></td></tr>`).join('')
            || '<tr><td colspan="11" class="empty">אין עדיין טלפניות. מוסיפים במסך "ניהול והרשאות" עם התפקיד "טלפנית".</td></tr>') + '</tbody>';
    $('#sumTable').querySelectorAll('tr[data-uid]').forEach((tr) => {
        const save = async (body, el) => {
            try { await api('/api/tm/prefs/' + tr.dataset.uid, { method: 'PUT', body }); el.style.outline = '2px solid #2e8b57'; setTimeout(() => (el.style.outline = ''), 900); }
            catch (e) { alert(e.message); }
        };
        const em = tr.querySelector('.em'), rm = tr.querySelector('.rm');
        em.onchange = () => save({ email: em.value }, em);
        rm.onchange = () => save({ remind: rm.checked }, rm);
    });
    const rem = s.reminder;
    $('#remOn').checked = rem.on;
    $('#remHour').innerHTML = Array.from({ length: 18 }, (_, i) => i + 5).map((h) => `<option ${h === rem.hour ? 'selected' : ''} value="${h}">${String(h).padStart(2, '0')}:00</option>`).join('');
    $('#remMail').textContent = rem.mailReady ? '' : '⚠ המייל של המערכת עוד לא מחובר, ולכן לא יישלחו תזכורות. מחברים בלשונית "חיבורים" במערכת המשימות.';
    $('#remMail').insertAdjacentHTML('beforeend', rem.last ? `<span class="hint"> נשלח לאחרונה: ${fmt(rem.last, false)}</span>` : '');
    $('#sumGroups').innerHTML = s.byGroup.map((g) => `<div class="stat-card"><div class="stat-num">${g.c}</div><div class="stat-label">${esc(g.name)}</div></div>`).join('');
}

/* ---------- הגדרות ---------- */
async function refreshMeta() { META = await api('/api/tm/meta'); fillSelects(); }

function renderSettings() {
    $('#groupList').innerHTML = META.groups.map((g) => `<div class="it ${g.active ? '' : 'off'}" data-id="${g.id}">
        <input type="text" value="${esc(g.name)}" data-f="name">
        <label class="tm-check"><input type="checkbox" data-f="active" ${g.active ? 'checked' : ''}> פעילה</label></div>`).join('');
    $('#statusList').innerHTML = META.statuses.map((s) => `<div class="it ${s.active ? '' : 'off'}" data-id="${s.id}">
        <input type="color" value="${esc(s.color)}" data-f="color">
        <input type="text" value="${esc(s.name)}" data-f="name">
        <label class="tm-check"><input type="checkbox" data-f="is_closed" ${s.is_closed ? 'checked' : ''}> סגור</label>
        <label class="tm-check"><input type="checkbox" data-f="is_purchase" ${s.is_purchase ? 'checked' : ''}> רכישה</label>
        <label class="tm-check"><input type="checkbox" data-f="active" ${s.active ? 'checked' : ''}> פעיל</label>
        <input type="number" data-f="sort" value="${s.sort}" style="width:64px" title="סדר"></div>`).join('');
    for (const [box, path] of [['#groupList', 'groups'], ['#statusList', 'statuses']]) {
        $(box).querySelectorAll('[data-f]').forEach((inp) => inp.addEventListener('change', async () => {
            const id = inp.closest('.it').dataset.id;
            const val = inp.type === 'checkbox' ? inp.checked : inp.value;
            try { await api(`/api/tm/${path}/${id}`, { method: 'PATCH', body: { [inp.dataset.f]: val } }); await refreshMeta(); renderSettings(); loadLeads(); }
            catch (e) { alert(e.message); }
        }));
    }
}

/* ---------- עריכת תסריט ---------- */
function renderScriptEditor() {
    const sc = META.script || { opening: '', objections: [] };
    $('#scOpening').value = sc.opening || '';
    $('#scObjections').innerHTML = '';
    (sc.objections || []).forEach(addObjectionRow);
    if (!(sc.objections || []).length) addObjectionRow();
    $('#scSaved').textContent = '';
}
function addObjectionRow(o = { q: '', a: '' }) {
    const div = document.createElement('div');
    div.className = 'it obj';
    div.innerHTML = `<input type="text" class="q" placeholder='מה היא אומרת? למשל "אין לי זמן"' value="${esc(o.q)}">
        <textarea class="a" rows="2" placeholder="מה עונים">${esc(o.a)}</textarea>
        <button type="button" title="מחיקה">✕</button>`;
    div.querySelector('button').onclick = () => div.remove();
    $('#scObjections').appendChild(div);
}
async function saveScript() {
    const objections = [...$('#scObjections').querySelectorAll('.it')].map((d) => ({ q: d.querySelector('.q').value, a: d.querySelector('.a').value }));
    try {
        const r = await api('/api/tm/script', { method: 'PUT', body: { opening: $('#scOpening').value, objections } });
        META.script = r.script;
        $('#scSaved').textContent = '✔ נשמר. הטלפניות יראו את התסריט החדש בכרטיס הבא שהן פותחות.';
    } catch (e) { alert(e.message); }
}

async function addListItem(path, body) {
    try { await api('/api/tm/' + path, { method: 'POST', body }); await refreshMeta(); renderSettings(); loadLeads(); return true; }
    catch (e) { alert(e.message); return false; }
}

/* ---------- חיבור הכפתורים ---------- */
/* ---------- חלוקת לידים ---------- */
let DIST = null;
const groupOptions = (sel = '') => `<option value="">כל קבוצה</option>` + META.groups.filter((g) => g.active)
    .map((g) => `<option value="${g.id}" ${String(g.id) === String(sel) ? 'selected' : ''}>${esc(g.name)}</option>`).join('') +
    `<option value="none" ${sel === 'none' ? 'selected' : ''}>בלי קבוצה</option>`;
async function loadDist() {
    DIST = await api('/api/tm/distribution?fresh=' + ($('#dFresh').checked ? 1 : 0));
    $('#dPool').innerHTML = `<div class="pc all">פנויים במאגר<b>${DIST.poolTotal}</b></div>` +
        DIST.pool.map((p) => `<div class="pc">${esc(p.name || 'בלי קבוצה')}<b>${p.c}</b></div>`).join('');
    $('#dEmpty').classList.toggle('hidden', DIST.people.length > 0);
    $('#dRows').innerHTML = DIST.people.map((u) => `<tr data-id="${u.id}">
        <td class="nm">${esc(u.name)}</td>
        <td class="grp"><b class="big">${u.open || 0}</b> פתוחים · ${u.untouched || 0} עוד לא דיברה · ${u.due ? '⏰ ' : ''}${u.due || 0} לחזור היום · ${u.closed || 0} סגורים
            ${u.groups.length ? `<div>${u.groups.map((g) => `${esc(g.name || 'בלי קבוצה')}: ${g.c}`).join(' · ')}</div>` : ''}</td>
        <td><input type="number" class="cnt" min="0" step="1" inputmode="numeric" placeholder="0"></td>
        <td><select class="grp-sel">${groupOptions()}</select></td>
        <td><button class="tm-link" data-act="see">הלידים שלה</button><button class="tm-link" data-act="move">העברה…</button></td>
    </tr>`).join('');
    $('#dRows').querySelectorAll('input.cnt').forEach((i) => i.addEventListener('input', distSum));
    $('#dRows').querySelectorAll('button[data-act=see]').forEach((b) => b.onclick = () => {
        $('#fAssigned').value = b.closest('tr').dataset.id;
        $('#fOpen').checked = false; STATUS_FILTER = '';
        document.querySelector('#tmNav [data-tab=leads]').click();
    });
    $('#dRows').querySelectorAll('button[data-act=move]').forEach((b) => b.onclick = () => openMove(b.closest('tr')));
    distSum();
}
function distSum() {
    const t = [...document.querySelectorAll('#dRows input.cnt')].reduce((a, i) => a + (Number(i.value) || 0), 0);
    $('#dSum').textContent = t ? `סה"כ לחלוקה: ${t} מתוך ${DIST.poolTotal} פנויים` : '';
    $('#dSum').style.color = t > DIST.poolTotal ? '#c1362f' : '';
}
function openMove(tr) {
    document.querySelectorAll('#dRows tr.move-row').forEach((r) => r.remove());
    document.querySelectorAll('#dRows tr.moving').forEach((r) => r.classList.remove('moving'));
    const u = DIST.people.find((p) => p.id === Number(tr.dataset.id));
    tr.classList.add('moving');
    const row = document.createElement('tr');
    row.className = 'move-row moving';
    row.innerHTML = `<td colspan="5"><div class="tm-move">להעביר מ<b>${esc(u.name)}</b>
        <input type="number" class="mv-cnt" min="1" placeholder="הכל">
        <select class="mv-scope"><option value="untouched">לידים שעוד לא דיברה איתם (${u.untouched || 0})</option><option value="open">כל הלידים הפתוחים שלה (${u.open || 0})</option></select>
        <select class="mv-grp">${groupOptions()}</select>
        אל <select class="mv-to"><option value="">חזרה למאגר</option>${DIST.people.filter((p) => p.id !== u.id).map((p) => `<option value="${p.id}">${esc(p.name)}</option>`).join('')}</select>
        <button class="btn">העברה</button><button class="tm-link mv-cancel">ביטול</button></div></td>`;
    tr.after(row);
    row.querySelector('.mv-cancel').onclick = () => { row.remove(); tr.classList.remove('moving'); };
    row.querySelector('.btn').onclick = async () => {
        const body = { from_user_id: u.id, to_user_id: row.querySelector('.mv-to').value || null, scope: row.querySelector('.mv-scope').value,
            count: row.querySelector('.mv-cnt').value || null, group: row.querySelector('.mv-grp').value };
        const toTxt = row.querySelector('.mv-to').selectedOptions[0].textContent;
        if (!confirm(`להעביר ${body.count || 'את כל ה'}לידים מ${u.name} אל ${toTxt}?`)) return;
        try {
            const r = await api('/api/tm/transfer', { method: 'POST', body });
            showDistResult(`הועברו ${r.moved} לידים מ${r.from} אל ${r.to}.`);
            loadDist();
        } catch (e) { alert(e.message); }
    };
}
function showDistResult(html) { $('#dResult').innerHTML = html; $('#dResult').classList.remove('hidden'); }
async function doDistribute() {
    const allocations = [...document.querySelectorAll('#dRows tr[data-id]')].map((tr) => ({
        user_id: Number(tr.dataset.id), count: Number(tr.querySelector('input.cnt').value) || 0, group: tr.querySelector('.grp-sel').value,
    })).filter((a) => a.count > 0);
    if (!allocations.length) return alert('יש לכתוב כמה לידים לתת לפחות לטלפנית אחת');
    try {
        const { result } = await api('/api/tm/distribute', { method: 'POST', body: { allocations, only_untouched: $('#dFresh').checked } });
        showDistResult(result.map((r) => `<div><b>${esc(r.name)}</b>: קיבלה ${r.got} לידים${r.got < r.asked ? ` (ביקשת ${r.asked}, לא היו יותר פנויים בקבוצה שנבחרה)` : ''}</div>`).join(''));
        loadDist();
    } catch (e) { alert(e.message); }
}
function distEqual() {
    const rows = [...document.querySelectorAll('#dRows tr[data-id]')];
    if (!rows.length || !DIST.poolTotal) return;
    const each = Math.floor(DIST.poolTotal / rows.length), extra = DIST.poolTotal % rows.length;
    rows.forEach((tr, i) => { tr.querySelector('input.cnt').value = each + (i < extra ? 1 : 0) || ''; tr.querySelector('.grp-sel').value = ''; });
    distSum();
}

/* ---------- יומן שינויים ---------- */
function histQuery() {
    const p = new URLSearchParams();
    if ($('#hQ').value.trim()) p.set('q', $('#hQ').value.trim());
    if ($('#hUser').value) p.set('user', $('#hUser').value);
    if ($('#hAction').value) p.set('action', $('#hAction').value);
    if ($('#hFrom').value) p.set('from', $('#hFrom').value);
    if ($('#hTo').value) p.set('to', $('#hTo').value);
    return p.toString();
}
let HIST = [];
async function loadHistory() {
    const data = await api('/api/tm/history?' + histQuery());
    HIST = data.rows;
    const keep = (sel, list, first) => {
        const v = $(sel).value;
        $(sel).innerHTML = `<option value="">${first}</option>` + list.map((x) => `<option>${esc(x)}</option>`).join('');
        $(sel).value = list.includes(v) ? v : '';
    };
    keep('#hUser', data.users, 'כל מי שעשתה שינוי');
    keep('#hAction', data.actions, 'כל סוגי הפעולות');
    $('#hRows').innerHTML = HIST.map((h) => `<tr><td>${fmt(h.at)}</td><td><b>${esc(h.user_name || '')}</b></td>
        <td>${esc(h.action)}</td><td>${esc(h.lead_name || '')}</td><td class="det">${esc(h.details || '')}</td></tr>`).join('');
    $('#hEmpty').classList.toggle('hidden', HIST.length > 0);
    $('#hCount').textContent = HIST.length ? `${HIST.length} רישומים${HIST.length >= 5000 ? ' (מוצגים 5000 האחרונים, אפשר לצמצם בסינון)' : ''}` : '';
}

async function downloadXlsx(url, fallbackName) {
    const res = await fetch(url, { headers: { 'x-user-id': USER.id } });
    if (!res.ok) return alert('ההורדה נכשלה');
    const cd = res.headers.get('Content-Disposition') || '';
    const m = cd.match(/filename\*=UTF-8''([^;]+)/);
    const a = document.createElement('a');
    a.href = URL.createObjectURL(await res.blob());
    a.download = m ? decodeURIComponent(m[1]) : fallbackName;
    a.click();
}

// PDF: דף מעוצב להדפסה שנפתח בחלון ההדפסה של הדפדפן — שם בוחרים "שמירה כ-PDF".
// כך העברית יוצאת נכון בלי תלות בגופנים בשרת.
function printTable(title, filterText, headers, rows) {
    const d = new Date();
    const stamp = `${d.getDate()}/${d.getMonth() + 1}/${d.getFullYear()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    const html = `<!doctype html><html lang="he" dir="rtl"><head><meta charset="utf-8"><title>${esc(title)}</title><style>
        @page { size: A4 landscape; margin: 12mm; }
        body { font-family: Arial, 'Segoe UI', sans-serif; color: #1d2433; font-size: 10.5pt; margin: 0; }
        .top { display: flex; justify-content: space-between; align-items: flex-end; border-bottom: 3px solid #1d2433; padding-bottom: 6px; margin-bottom: 10px; }
        h1 { font-size: 17pt; margin: 0; } .sub { color: #5b677a; font-size: 9.5pt; }
        table { width: 100%; border-collapse: collapse; }
        thead { display: table-header-group; }
        th { background: #1d2433; color: #fff; text-align: right; padding: 6px 7px; font-size: 9.5pt; }
        td { padding: 5px 7px; border-bottom: 1px solid #dde3ec; vertical-align: top; }
        tr { page-break-inside: avoid; } tbody tr:nth-child(even) td { background: #f5f7fa; }
        .ltr { direction: ltr; unicode-bidi: embed; } .foot { margin-top: 8px; color: #5b677a; font-size: 9pt; }
        * { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    </style></head><body>
        <div class="top"><div><h1>${esc(title)}</h1><div class="sub">אמא במשמרת · טלפנות מכירה סינית${filterText ? ' · ' + esc(filterText) : ''}</div></div>
        <div class="sub">הופק ${stamp} ע"י ${esc(USER.name || '')}</div></div>
        <table><thead><tr>${headers.map((h) => `<th>${esc(h)}</th>`).join('')}</tr></thead>
        <tbody>${rows.map((r) => `<tr>${r.map((c, i) => `<td${headers[i] === 'טלפון' ? ' class="ltr"' : ''}>${esc(c ?? '')}</td>`).join('')}</tr>`).join('')}</tbody></table>
        <div class="foot">סה"כ ${rows.length} שורות</div></body></html>`;
    const fr = document.createElement('iframe');
    fr.style.cssText = 'position:fixed;width:0;height:0;border:0;left:-9999px';
    document.body.appendChild(fr);
    fr.contentDocument.open(); fr.contentDocument.write(html); fr.contentDocument.close();
    setTimeout(() => {
        fr.contentWindow.focus(); fr.contentWindow.print();
        setTimeout(() => fr.remove(), 60000);
    }, 300);
}
const selText = (sel) => { const o = $(sel).selectedOptions[0]; return $(sel).value && o ? o.textContent : ''; };

function leadsPdf() {
    if (!LEADS.length) return alert('אין לידים להפקה בסינון הנוכחי');
    const filt = [$('#fQ').value.trim() && `חיפוש: ${$('#fQ').value.trim()}`, selText('#fGroup'), META.canManage && selText('#fAssigned'),
        STATUS_FILTER ? statusById(Number(STATUS_FILTER))?.name : ($('#fOpen').checked ? 'רק פתוחים' : ''), $('#fDue').checked && 'לחזור עד היום']
        .filter(Boolean).join(' · ');
    const headers = ['שם', 'טלפון', 'עיר', 'קבוצה', 'סטטוס', ...(META.canManage ? ['טלפנית'] : []), 'שיחות', 'שיחה אחרונה', 'לחזור', 'רכישה', 'עודכן ע"י'];
    const rows = LEADS.map((l) => [l.name, l.phone, l.city, l.group_name, l.status_name, ...(META.canManage ? [l.assigned_name || '—'] : []),
        l.call_count || '', fmt(l.last_call_at), fmt(l.next_call_at),
        [money(l.purchase_amount), l.purchase_tickets ? l.purchase_tickets + ' כרט\'' : ''].filter(Boolean).join(' · '),
        l.updated_by_name ? `${l.updated_by_name} ${fmt(l.updated_at)}` : '']);
    printTable('רשימת לידים', filt, headers, rows);
}
function historyPdf() {
    if (!HIST.length) return alert('אין רישומים להפקה בסינון הנוכחי');
    const filt = [$('#hQ').value.trim() && `חיפוש: ${$('#hQ').value.trim()}`, selText('#hUser'), selText('#hAction'),
        $('#hFrom').value && `מ-${fmt($('#hFrom').value, false)}`, $('#hTo').value && `עד ${fmt($('#hTo').value, false)}`].filter(Boolean).join(' · ');
    printTable('יומן שינויים', filt, ['מתי', 'מי', 'פעולה', 'ליד', 'מה השתנה'],
        HIST.map((h) => [fmt(h.at), h.user_name, h.action, h.lead_name, h.details]));
}

function wire() {
    const MORE = ['import', 'donate', 'settings', 'history'];
    document.querySelectorAll('#tmNav button, #tmSubNav button').forEach((b) => b.onclick = () => {
        const inMore = MORE.includes(b.dataset.tab);
        document.querySelectorAll('#tmNav button').forEach((x) => x.classList.toggle('active', inMore ? x.dataset.group === 'more' : x === b));
        document.querySelectorAll('#tmSubNav button').forEach((x) => x.classList.toggle('active', x.dataset.tab === b.dataset.tab));
        $('#tmSubNav').classList.toggle('hidden', !inMore);
        document.querySelectorAll('.c-section').forEach((s) => s.classList.toggle('active', s.id === 'tab-' + b.dataset.tab));
        if (b.dataset.tab === 'import') loadImports();
        if (b.dataset.tab === 'summary') loadSummary();
        if (b.dataset.tab === 'settings') renderSettings();
        if (b.dataset.tab === 'history') loadHistory();
        if (b.dataset.tab === 'dist') loadDist();
        if (b.dataset.tab === 'msgs') loadMsgs();
        if (b.dataset.tab === 'team') loadTeam();
        if (b.dataset.tab === 'donate') loadDonate();
        if (b.dataset.tab === 'leads') loadLeads();
    });
    let t;
    $('#fQ').addEventListener('input', () => { clearTimeout(t); t = setTimeout(loadLeads, 300); });
    ['#fGroup', '#fAssigned', '#fOpen', '#fDue'].forEach((s) => $(s).addEventListener('change', loadLeads));
    $('#selAll').onchange = (e) => { LEADS.forEach((l) => (e.target.checked ? SELECTED.add(l.id) : SELECTED.delete(l.id))); renderLeads(); };
    $('#bulkApply').onclick = async () => {
        const body = { ids: [...SELECTED] };
        const u = $('#bulkUser').value;
        if (u === '__split') body.user_ids = META.telephonists.map((x) => x.id);
        else if (u === '__none') body.user_ids = [null];
        else if (u) body.user_ids = [Number(u)];
        const g = $('#bulkGroup').value;
        if (g) body.group_id = g === '__none' ? null : Number(g);
        if ($('#bulkStatus').value) body.status_id = Number($('#bulkStatus').value);
        if (!body.user_ids && body.group_id === undefined && !body.status_id) return alert('יש לבחור מה לעשות עם הלידים שנבחרו');
        if (u === '__split' && !body.user_ids.length) return alert('אין טלפניות במערכת');
        try {
            await api('/api/tm/assign', { method: 'POST', body });
            SELECTED.clear();
            ['#bulkUser', '#bulkGroup', '#bulkStatus'].forEach((s) => ($(s).value = ''));
            loadLeads();
        } catch (e) { alert(e.message); }
    };
    $('#bulkDelete').onclick = async () => {
        if (!confirm(`למחוק ${SELECTED.size} לידים יחד עם כל היסטוריית השיחות שלהם? אי אפשר לשחזר.`)) return;
        await api('/api/tm/delete-many', { method: 'POST', body: { ids: [...SELECTED] } });
        SELECTED.clear(); loadLeads();
    };
    $('#exportBtn').onclick = () => downloadXlsx('/api/tm/export.xlsx?' + query(), 'לידים טלפנות.xlsx');
    $('#pdfBtn').onclick = leadsPdf;
    $('#dGo').onclick = doDistribute;
    $('#dEqual').onclick = distEqual;
    $('#dClear').onclick = () => { document.querySelectorAll('#dRows input.cnt').forEach((i) => (i.value = '')); distSum(); };
    $('#dFresh').onchange = () => { $('#dResult').classList.add('hidden'); loadDist(); };
    $('#hXlsx').onclick = () => downloadXlsx('/api/tm/history.xlsx?' + histQuery(), 'יומן שינויים.xlsx');
    $('#hPdf').onclick = historyPdf;
    let ht;
    $('#hQ').addEventListener('input', () => { clearTimeout(ht); ht = setTimeout(loadHistory, 300); });
    ['#hUser', '#hAction', '#hFrom', '#hTo'].forEach((sel) => $(sel).addEventListener('change', loadHistory));
    $('#addLeadBtn').onclick = async () => {
        const name = prompt('שם הליד:');
        if (name === null) return;
        const phone = prompt('טלפון:') || '';
        try { const r = await api('/api/tm/leads', { method: 'POST', body: { name, phone } }); await loadLeads(); openLead(r.id); }
        catch (e) { alert(e.message); }
    };
    $('#lmClose').onclick = () => { NEXT_MODE = false; $('#leadModal').classList.add('hidden'); };
    $('#leadModal').onclick = (e) => { if (e.target.id === 'leadModal') $('#leadModal').classList.add('hidden'); };
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') $('#leadModal').classList.add('hidden'); });
    $('#cfSave').onclick = () => saveCall();
    $('#cfStatus').addEventListener('change', togglePurchase);
    $('#nextBtn').onclick = () => { NEXT_SKIP = []; goNext(); };
    $('#lmSkip').onclick = () => { NEXT_SKIP.push(CURRENT.id); goNext(); };
    $('#lmDonate').onclick = openDonate;
    $('#actMail').onclick = openMail;
    $('#mlSend').onclick = sendMail;
    $('#mlCancel').onclick = () => $('#lmMail').classList.add('hidden');
    $('#actEdit').onclick = () => { $('#lmEdit').classList.toggle('hidden'); $('#actEdit').classList.toggle('on', !$('#lmEdit').classList.contains('hidden')); };
    $('#mSend').onclick = sendMsg;
    $('#tmAddUser').onclick = addTeamUser;
    $('#permApplyAll').onclick = async () => {
        if (!confirm('להחיל את ההגדרות של "טלפנית חדשה" על כל הטלפניות?')) return;
        try { await api('/api/tm/team-defaults', { method: 'PUT', body: { perms: TEAM.defaults, apply_all: true } }); loadTeam(); toast('✔ הוחל על כולן'); } catch (e) { alert(e.message); }
    };
    $('#goalsFab').onclick = toggleGoals;
    $('#goalsClose').onclick = toggleGoals;
    $('#gSave').onclick = saveGoals;
    $('#sumXlsx').onclick = () => downloadXlsx('/api/tm/summary.xlsx', 'סיכום לפי טלפנית.xlsx');
    $('#dsSave').onclick = saveDonate;
    $('#inboxBtn').onclick = openTasks;
    $('#taskClose').onclick = () => $('#taskModal').classList.add('hidden');
    $('#remOn').onchange = async () => { try { await api('/api/tm/reminder', { method: 'PUT', body: { on: $('#remOn').checked } }); } catch (e) { alert(e.message); } };
    $('#remHour').onchange = async () => { try { await api('/api/tm/reminder', { method: 'PUT', body: { hour: Number($('#remHour').value) } }); } catch (e) { alert(e.message); } };
    $('#remSendNow').onclick = async () => {
        if (!confirm('לשלוח עכשיו מייל תזכורת לכל הטלפניות שיש להן כתובת מייל וסימון תזכורת?')) return;
        try {
            const r = await api('/api/tm/reminder/send-now', { method: 'POST', body: {} });
            $('#remResult').innerHTML = r.results.length ? r.results.map((x) => `${esc(x.name)}: ${x.sent ? '✔ נשלח' : '✖ ' + esc(x.reason)}`).join('<br>') : 'אין טלפניות עם כתובת מייל.';
            $('#remResult').classList.remove('hidden');
        } catch (e) { alert(e.message); }
    };
    $('#cfWhoOther').addEventListener('input', () => $('#cfWho').querySelectorAll('button').forEach((x) => x.classList.remove('on')));
    $('#lmDelete').onclick = async () => {
        if (!confirm('למחוק את הליד וכל השיחות שלו? אי אפשר לשחזר.')) return;
        await api('/api/tm/leads/' + CURRENT.id, { method: 'DELETE' });
        $('#leadModal').classList.add('hidden'); loadLeads();
    };
    $('#impFile').onchange = previewImport;
    $('#impCommit').onclick = commitImport;
    $('#addGroupBtn').onclick = async () => { if (await addListItem('groups', { name: $('#newGroup').value })) $('#newGroup').value = ''; };
    $('#addStatusBtn').onclick = async () => {
        if (await addListItem('statuses', { name: $('#newStatus').value, color: $('#newStatusColor').value, is_closed: $('#newStatusClosed').checked, is_purchase: $('#newStatusPurchase').checked }))
            $('#newStatus').value = '';
    };
    $('#logoutBtn').onclick = async () => {
        try { await api('/api/logout', { method: 'POST' }); } catch { /* ממשיכים בכל מקרה */ }
        localStorage.removeItem('gemach_user');
        location.reload();
    };
    // רענון שקט כל דקה — כדי ששיוכים חדשים מהמנהלת יופיעו בלי לרענן
    setInterval(() => { if (META && $('#leadModal').classList.contains('hidden') && $('#tab-leads').classList.contains('active')) loadLeads(); }, 60000);
}

/* ---------- לוח התקדמות, הודעות קופצות ומעקב קישורים — כל חצי דקה ---------- */
const SHOWN_MSGS = new Set();
let PULSE_BUSY = false;
async function pulse() {
    if (!META || PULSE_BUSY) return;
    PULSE_BUSY = true;
    try {
        const r = await api('/api/tm/pulse');
        renderBoard(r.board);
        LAST_BOARD = r.board;
        if (!$('#goalsPanel').classList.contains('hidden')) renderGoalsPanel();
        (r.due || []).forEach(dueAlert);
        TASKS = r.tasks;
        $('#inboxCount').textContent = r.tasks.length;
        $('#inboxBtn').classList.toggle('has', r.tasks.length > 0);
        $('#inboxBtn').style.display = r.tasks.length ? '' : 'none';
        const fresh = r.messages.filter((m) => !SHOWN_MSGS.has(m.id));
        if (fresh.length) showMessages(r.messages);
        if (r.linkEvents.length) {
            r.linkEvents.forEach(linkToast);
            api('/api/tm/pulse/seen-links', { method: 'POST', body: { ids: r.linkEvents.map((e) => e.id) } }).catch(() => {});
            if (CURRENT && !$('#leadModal').classList.contains('hidden') && r.linkEvents.some((e) => e.lead_id === CURRENT.id))
                api('/api/tm/leads/' + CURRENT.id).then((d) => renderLinks(d.links || [])).catch(() => {});
        }
    } catch { /* רשת נפלה רגע — ננסה שוב בעוד חצי דקה */ }
    finally { PULSE_BUSY = false; }
}

function renderBoard(b) {
    if (!b) return;
    const g = b.goals;
    const pct = (v, goal) => (goal ? Math.min(100, Math.round((v / goal) * 100)) : 0);
    // מציגים מספר אחד בכל צד: סכום אם יש יעד סכום (או אין יעד בכלל), אחרת מספר תרומות
    const part = (sum, goalAmt, goalCnt) => {
        if (goalAmt || !goalCnt) return { p: pct(sum.amount, goalAmt), t: `<b>${money(sum.amount) || '₪0'}</b>${goalAmt ? ` מתוך ${money(goalAmt)}` : ''}` };
        return { p: pct(sum.count, goalCnt), t: `<b>${sum.count}</b> מתוך ${goalCnt} תרומות` };
    };
    const team = part(b.team, g.team_amount, g.team_count);
    const me = part(b.meToday, g.daily_amount, g.daily_count);
    $('#tbTeamFill').style.width = team.p + '%';
    $('#tbTeamTxt').innerHTML = team.t;
    $('#tbMeFill').style.width = me.p + '%';
    $('#tbMeTxt').innerHTML = me.t;
    const goalHit = (g.daily_amount && b.meToday.amount >= g.daily_amount) || (g.daily_count && b.meToday.count >= g.daily_count);
    $('#tbCheer').textContent = goalHit ? '🏆 הגעת ליעד!' : (b.meToday.count ? '💪 כל הכבוד!' : '');
    $('#tmBoard').classList.remove('hidden');
    $('#goalsFab').classList.remove('hidden');
    document.body.classList.add('has-board');
}

function showMessages(list) {
    list.forEach((m) => SHOWN_MSGS.add(m.id));
    $('#msgTitle').textContent = list.length > 1 ? `${list.length} הודעות מהמנהלת` : (list[0].kind === 'task' ? '📋 משימה חדשה' : '💬 הודעה מהמנהלת');
    $('#msgList').innerHTML = list.map((m) => `<div class="tm-msg ${m.kind}" data-id="${m.id}">
        <div class="w">${m.kind === 'task' ? '📋 משימה' : '💬 הודעה'} מ${esc(m.from_name || 'המנהלת')} · ${fmt(m.created_at)}</div>
        <div class="b">${esc(m.body)}</div>
        <div class="act">${m.kind === 'task'
            ? '<button class="btn" data-a="done">✔ ביצעתי</button><button class="btn secondary" data-a="read">קראתי, אבצע אחר כך</button>'
            : '<button class="btn" data-a="read">קראתי ✓</button>'}</div></div>`).join('');
    $('#msgList').querySelectorAll('button[data-a]').forEach((btn) => btn.onclick = async () => {
        const box = btn.closest('.tm-msg');
        try { await api(`/api/tm/messages/${box.dataset.id}/read`, { method: 'POST', body: { done: btn.dataset.a === 'done' } }); } catch (e) { return alert(e.message); }
        box.remove();
        if (!$('#msgList').children.length) $('#msgModal').classList.add('hidden');
        pulse();
    });
    $('#msgModal').classList.remove('hidden');
}

let TASKS = [];
function openTasks() {
    $('#taskList').innerHTML = TASKS.length ? TASKS.map((t) => `<div class="tm-msg task" data-id="${t.id}">
        <div class="w">מ${esc(t.from_name || 'המנהלת')} · ${fmt(t.created_at)}</div>
        <div class="b">${esc(t.body)}</div>
        <div class="act"><button class="btn" data-a="done">✔ ביצעתי</button></div></div>`).join('')
        : '<div class="empty">אין משימות פתוחות 🎉</div>';
    $('#taskList').querySelectorAll('button[data-a]').forEach((btn) => btn.onclick = async () => {
        const box = btn.closest('.tm-msg');
        try { await api(`/api/tm/messages/${box.dataset.id}/read`, { method: 'POST', body: { done: true } }); } catch (e) { return alert(e.message); }
        box.remove();
        TASKS = TASKS.filter((t) => String(t.id) !== box.dataset.id);
        $('#inboxCount').textContent = TASKS.length;
        if (!TASKS.length) $('#taskList').innerHTML = '<div class="empty">אין משימות פתוחות 🎉</div>';
    });
    $('#taskModal').classList.remove('hidden');
}

function linkToast(e) {
    const t = document.createElement('div');
    t.className = 'tm-toast';
    const clicked = e.clicked_at && !e.seen_click;
    t.innerHTML = `<span>${clicked ? '💳' : '👀'} <b>${esc(e.name || 'התורם')}</b> ${clicked ? 'לחץ/ה על קישור התרומה' : 'פתח/ה את המייל עם קישור התרומה'}</span>
        <button class="btn secondary">לכרטיס</button><button class="x">✕</button>`;
    t.querySelector('.btn').onclick = () => { t.remove(); openLead(e.lead_id); };
    t.querySelector('.x').onclick = () => t.remove();
    $('#tmToasts').appendChild(t);
    setTimeout(() => t.remove(), 60000);
}

// תזכורת מהבהבת: "הגיע הזמן להתקשר שוב". כל מועד קופץ פעם אחת (נזכר גם אחרי רענון)
const ALERTED = new Set(JSON.parse(localStorage.getItem('tm_alerted') || '[]'));
let TITLE_BLINK = null;
const ORIG_TITLE = document.title;
function dueAlert(l) {
    const key = `${l.id}@${l.next_call_at}`;
    if (ALERTED.has(key)) return;
    ALERTED.add(key);
    localStorage.setItem('tm_alerted', JSON.stringify([...ALERTED].slice(-300)));
    const t = document.createElement('div');
    t.className = 'tm-toast tm-due';
    t.innerHTML = `<span>⏰ הגיע הזמן להתקשר שוב ל<b>${esc(l.name || l.phone || 'ליד')}</b></span>
        <button class="btn" data-a="open">לכרטיס</button><button class="btn secondary" data-a="snooze">עוד שעה</button><button class="x">✕</button>`;
    const close = () => { t.remove(); if (!document.querySelector('.tm-due')) stopBlink(); };
    t.querySelector('[data-a=open]').onclick = () => { close(); openLead(l.id); };
    t.querySelector('[data-a=snooze]').onclick = async () => {
        close();
        try { await api('/api/tm/leads/' + l.id, { method: 'PATCH', body: { next_call_at: inMinutes(60) } }); loadLeads(); } catch (e) { alert(e.message); }
    };
    t.querySelector('.x').onclick = close;
    $('#tmToasts').appendChild(t);
    startBlink();
}
function startBlink() {
    if (TITLE_BLINK) return;
    let on = false;
    TITLE_BLINK = setInterval(() => { on = !on; document.title = on ? '⏰ להתקשר!' : ORIG_TITLE; }, 1000);
}
function stopBlink() { if (!TITLE_BLINK) return; clearInterval(TITLE_BLINK); TITLE_BLINK = null; document.title = ORIG_TITLE; }

/* ---------- יעדים: כפתור צף ולוח צד ---------- */
let LAST_BOARD = null;
function renderGoalsPanel() {
    const b = LAST_BOARD;
    if (!b) return;
    const g = b.goals;
    const bar = (label, val, goal, fmtV) => `<div class="gp-row"><div class="gp-l"><span>${label}</span><b>${fmtV(val)}${goal ? ` <small>מתוך ${fmtV(goal)}</small>` : ''}</b></div>
        ${goal ? `<div class="tb-bar gp-bar"><i style="width:${Math.min(100, Math.round(val / goal * 100))}%"></i></div><div class="gp-p">${Math.round(val / goal * 100)}%${val < goal ? ` · עוד ${fmtV(goal - val)}` : ' 🏆'}</div>` : ''}</div>`;
    const m = (v) => money(v) || '₪0';
    const c = (v) => String(v);
    $('#gpView').innerHTML = `<div class="gp-sec">כולנו יחד</div>${bar('סכום', b.team.amount, g.team_amount, m)}${bar('תרומות', b.team.count, g.team_count, c)}
        <div class="gp-sec">${META.canManage ? 'אני' : 'את'} היום</div>${bar('סכום', b.meToday.amount, g.daily_amount, m)}${bar('תרומות', b.meToday.count, g.daily_count, c)}
        <div class="gp-note">${b.callsToday} שיחות היום</div>`;
    $('#gTeamAmount').value = g.team_amount || ''; $('#gTeamCount').value = g.team_count || '';
    $('#gDailyAmount').value = g.daily_amount || ''; $('#gDailyCount').value = g.daily_count || '';
}
function toggleGoals() {
    const p = $('#goalsPanel');
    p.classList.toggle('hidden');
    if (!p.classList.contains('hidden')) { $('#gSaved').textContent = ''; renderGoalsPanel(); }
}
async function saveGoals() {
    try {
        await api('/api/tm/goals', { method: 'PUT', body: { team_amount: $('#gTeamAmount').value, team_count: $('#gTeamCount').value, daily_amount: $('#gDailyAmount').value, daily_count: $('#gDailyCount').value } });
        $('#gSaved').textContent = '✔ נשמר';
        pulse();
    } catch (e) { alert(e.message); }
}

/* ---------- הרשאות: מה הטלפנית רואה ---------- */
const SEC_TAB = { dist: 'dist', msgs: 'msgs', summary: 'summary', import: 'import', donate: 'donate', settings: 'settings', log: 'history' };
const MORE_SECS = ['import', 'donate', 'settings', 'log'];
function applyPerms() {
    const p = META.perms || {};
    for (const k of Object.keys(p)) document.body.classList.toggle('no-' + k, !p[k]);
    // טלפנית שהמנהלת פתחה לה לשוניות ניהול רואה רק אותן
    const secs = META.canManage ? [] : Object.keys(SEC_TAB).filter((k) => p[k]);
    for (const k of Object.keys(SEC_TAB)) document.body.classList.toggle('sec-' + SEC_TAB[k], secs.includes(k));
    document.body.classList.toggle('has-sec', secs.length > 0);
    const more = MORE_SECS.filter((k) => META.canManage || secs.includes(k));
    document.body.classList.toggle('has-more', !META.canManage && more.length > 0);
    if (more.length) $('#tmNav [data-group=more]').dataset.tab = SEC_TAB[more[0]];
    if (!p.due) $('#fDue').checked = false;
    if (!p.search) $('#fQ').value = '';
}

/* ---------- ניהול: צוות ---------- */
let TEAM = null;
async function loadTeam() {
    TEAM = await api('/api/tm/team');
    const site = location.origin;
    $('#teamTable').innerHTML = `<thead><tr><th>שם</th><th>קוד כניסה</th><th>קישור אישי</th><th>פעילה</th></tr></thead><tbody>` +
        (TEAM.rows.map((u) => `<tr data-id="${u.id}" class="${u.active ? '' : 'closed'}">
            <td><input class="tm-in" data-f="name" value="${esc(u.name)}"></td>
            <td><input class="tm-in code" data-f="code" value="${esc(u.code)}" inputmode="numeric" dir="ltr"></td>
            <td class="lnk">${u.link ? `<button class="btn secondary" data-a="copy">📋 העתקה</button>` : ''}
                <button class="tm-link" data-a="wa">💬 שליחה בוואטסאפ</button> <button class="tm-link" data-a="new">קישור חדש</button></td>
            <td><label class="tm-check"><input type="checkbox" data-f="active" ${u.active ? 'checked' : ''}></label></td>
        </tr>`).join('') || '<tr><td colspan="4" class="empty">עוד אין טלפניות. מוסיפים למעלה.</td></tr>') + '</tbody>';
    const patch = async (id, body) => {
        const r = await api('/api/tm/team/' + id, { method: 'PATCH', body });
        const i = TEAM.rows.findIndex((x) => x.id === r.row.id); if (i >= 0) TEAM.rows[i] = r.row;
        return r.row;
    };
    $('#teamTable').querySelectorAll('tr[data-id]').forEach((tr) => {
        const id = Number(tr.dataset.id);
        const row = () => TEAM.rows.find((x) => x.id === id);
        const full = () => site + row().link;
        tr.querySelectorAll('input[data-f]').forEach((inp) => inp.onchange = async () => {
            try {
                await patch(id, { [inp.dataset.f]: inp.type === 'checkbox' ? inp.checked : inp.value });
                inp.style.outline = '2px solid #2e8b57'; setTimeout(() => (inp.style.outline = ''), 900);
                if (inp.dataset.f !== 'code') loadTeam();
            } catch (e) { alert(e.message); loadTeam(); }
        });
        tr.querySelector('[data-a=copy]')?.addEventListener('click', async () => {
            await navigator.clipboard.writeText(full()); toast('📋 הקישור הועתק');
        });
        tr.querySelector('[data-a=wa]').onclick = () => {
            const u = row();
            const text = `שלום ${u.name}, זה הקישור שלך לטלפנות של אמא במשמרת:\n${full()}\n(או כניסה עם הקוד ${u.code})`;
            window.open('https://wa.me/?text=' + encodeURIComponent(text), '_blank', 'noopener');
        };
        tr.querySelector('[data-a=new]').onclick = async () => {
            if (!confirm('ליצור קישור חדש? הקישור הקודם יפסיק לעבוד.')) return;
            try { await patch(id, { new_link: true }); loadTeam(); toast('נוצר קישור חדש'); } catch (e) { alert(e.message); }
        };
    });
    renderPermTable();
}
function renderPermTable() {
    const L = TEAM.permList;
    const nBtn = L.filter((x) => x[2] !== 'sec').length;
    const cells = (perms, attr) => L.map(([k, , g]) => `<td class="c ${g === 'sec' ? 'sec' : ''}"><input type="checkbox" ${attr} data-k="${k}" ${perms[k] ? 'checked' : ''}></td>`).join('');
    $('#permTable').innerHTML = `<thead><tr class="grp"><th></th><th colspan="${nBtn}">כפתורים בכרטיס ובמסך</th><th colspan="${L.length - nBtn}" class="sec">לשוניות ניהול</th></tr>
        <tr><th></th>${L.map(([, label, g]) => `<th class="c ${g === 'sec' ? 'sec' : ''}">${esc(label)}</th>`).join('')}</tr></thead><tbody>
        <tr class="defaults"><td><b>טלפנית חדשה</b></td>${cells(TEAM.defaults, 'data-def="1"')}</tr>
        ${TEAM.rows.filter((u) => u.active).map((u) => `<tr data-id="${u.id}"><td>${esc(u.name)}</td>${cells(u.perms, '')}</tr>`).join('')}</tbody>`;
    $('#permTable').querySelectorAll('input[type=checkbox]').forEach((cb) => cb.onchange = async () => {
        try {
            if (cb.dataset.def) {
                const r = await api('/api/tm/team-defaults', { method: 'PUT', body: { perms: { [cb.dataset.k]: cb.checked } } });
                TEAM.defaults = r.defaults;
            } else {
                const id = Number(cb.closest('tr').dataset.id);
                await api('/api/tm/team/' + id, { method: 'PATCH', body: { perms: { [cb.dataset.k]: cb.checked } } });
            }
            cb.parentElement.style.background = '#e7f6ee'; setTimeout(() => (cb.parentElement.style.background = ''), 700);
        } catch (e) { alert(e.message); cb.checked = !cb.checked; }
    });
}
async function addTeamUser() {
    const name = $('#tmNewName').value.trim();
    if (!name) return alert('צריך שם');
    try {
        const r = await api('/api/tm/team', { method: 'POST', body: { name, code: $('#tmNewCode').value.trim() } });
        $('#tmNewName').value = ''; $('#tmNewCode').value = '';
        toast(`✔ ${esc(r.row.name)} נוספה · קוד ${esc(r.row.code)}`);
        await loadTeam();
        META = await api('/api/tm/meta'); fillSelects();
    } catch (e) { alert(e.message); }
}

/* ---------- ניהול: הודעות ומשימות ---------- */
async function loadMsgs() {
    const r = await api('/api/tm/messages');
    $('#mTarget').innerHTML = '<option value="">כל הטלפניות</option>' + META.telephonists.map((u) => `<option value="${u.id}">${esc(u.name)}</option>`).join('');
    $('#mEmail').disabled = !r.mailReady;
    $('#mEmail').parentElement.title = r.mailReady ? 'נשלח רק למי שמילאו לה מייל בלשונית הסיכום' : 'המייל של המערכת לא מחובר';
    $('#mList').innerHTML = r.rows.length ? r.rows.map((m) => {
        const seen = m.people.filter((p) => p.read_at || p.done_at);
        const done = m.people.filter((p) => p.done_at);
        const notSeen = m.people.filter((p) => !p.read_at && !p.done_at);
        return `<div class="tm-msg ${m.kind}">
            <div class="w">${m.kind === 'task' ? '📋 משימה' : '💬 הודעה'} · ${fmt(m.created_at)} · ${esc(m.from_name || '')} → ${esc(m.target_name || 'כל הטלפניות')}${m.email_sent ? ` · ✉ נשלח ב-${m.email_sent} מיילים` : ''}</div>
            <div class="b">${esc(m.body)}</div>
            <div class="who">
                <span class="ok">👀 ראו ${seen.length} מתוך ${m.people.length}</span>
                ${m.kind === 'task' ? `<span class="ok">✔ ביצעו: ${done.length ? done.map((p) => esc(p.name)).join(', ') : '—'}</span>` : ''}
                ${notSeen.length ? `<span class="no">עוד לא ראו: ${notSeen.map((p) => esc(p.name)).join(', ')}</span>` : ''}
                <button class="tm-link" data-del="${m.id}">הסרה</button>
            </div></div>`;
    }).join('') : '<div class="empty">עוד לא נשלחו הודעות.</div>';
    $('#mList').querySelectorAll('[data-del]').forEach((b) => b.onclick = async () => {
        if (!confirm('להסיר את ההודעה? היא תיעלם גם מהטלפניות.')) return;
        await api('/api/tm/messages/' + b.dataset.del, { method: 'DELETE' });
        loadMsgs();
    });
}
async function sendMsg() {
    const body = $('#mBody').value.trim();
    if (!body) return alert('צריך לכתוב את ההודעה');
    const kind = document.querySelector('input[name=mKind]:checked').value;
    $('#mSend').disabled = true;
    try {
        const r = await api('/api/tm/messages', { method: 'POST', body: { kind, body, target_user_id: $('#mTarget').value || null, email: $('#mEmail').checked } });
        $('#mBody').value = '';
        $('#mSent').textContent = '✔ נשלח. יקפוץ אצלן תוך חצי דקה' + ($('#mEmail').checked ? ` · ${r.mailed} מיילים` : '') + (r.mailErrors?.length ? ` · נכשלו: ${r.mailErrors.join('; ')}` : '');
        loadMsgs();
    } catch (e) { alert(e.message); }
    finally { $('#mSend').disabled = false; }
}

/* ---------- ניהול: תרומה ויעדים ---------- */
async function loadDonate() {
    const d = await api('/api/tm/donate-settings');
    $('#dsUrl').value = d.url; $('#dsSubject').value = d.subject; $('#dsBody').value = d.body; $('#dsBtn').value = d.btn;
    $('#dsMail').textContent = !d.mailReady ? 'שימי לב: המייל של המערכת לא מחובר, ולכן שליחת מייל לא תעבוד עד שמחברים אותו.' : (d.mailError || '');
    $('#dsFrom').textContent = d.mailReady && !d.mailError ? `המיילים נשלחים מהכתובת: ${d.from}` : '';
    $('#dsSaved').textContent = '';
}
async function saveDonate() {
    try {
        const d = await api('/api/tm/donate-settings', { method: 'PUT', body: { url: $('#dsUrl').value, subject: $('#dsSubject').value, body: $('#dsBody').value, btn: $('#dsBtn').value } });
        META.donateUrl = d.url;
        $('#dsSaved').textContent = '✔ נשמר';
        pulse();
    } catch (e) { alert(e.message); }
}

// כניסה בקישור אישי: telemarketing.html#k=...  (בסימן # כדי שהקישור לא יישמר ביומני שרתים)
async function linkLogin() {
    const m = location.hash.match(/^#k=([\w-]{16,})/);
    if (!m) return false;
    history.replaceState(null, '', location.pathname);
    try {
        const res = await fetch('/t/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: m[1] }) });
        const u = await res.json();
        if (!res.ok) throw new Error(u.error || 'הקישור לא תקין');
        USER = u;
        localStorage.setItem('gemach_user', JSON.stringify(u));
        return true;
    } catch (e) { $('#login-error').textContent = e.message; return false; }
}

wire();
initLogin();
linkLogin().then((ok) => { if (ok || USER) start(); });

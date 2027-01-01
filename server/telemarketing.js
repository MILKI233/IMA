// טלפנות מכירה סינית — לידים מאקסל, כרטיס מעקב שיחות, סטטוס ליד, טלפנית אחראית וקבוצות.
// טלפנית רואה רק את הלידים שמשויכים אליה; מי שיש לה 'telemarketing_manage' רואה הכל,
// מייבאת, משייכת ועורכת את רשימות הקבוצות והסטטוסים.
import express from 'express';
import { randomBytes } from 'node:crypto';
import { read, utils, write } from 'xlsx';
import { db, audit, hasFeature, featuresFor, getSetting, setSetting } from './db.js';
import { sendMailTo, mailReady, mailProvider, mailFrom } from './integrations.js';

db.exec(`
CREATE TABLE IF NOT EXISTS tm_groups (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  sort INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS tm_statuses (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  color TEXT NOT NULL DEFAULT '#6b7a90',
  sort INTEGER NOT NULL DEFAULT 0,
  is_closed INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS tm_imports (
  id INTEGER PRIMARY KEY,
  filename TEXT,
  by_user TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  added INTEGER NOT NULL DEFAULT 0,
  updated INTEGER NOT NULL DEFAULT 0,
  skipped INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS tm_leads (
  id INTEGER PRIMARY KEY,
  name TEXT,
  phone TEXT,
  phone_norm TEXT,
  phone2 TEXT,
  email TEXT,
  city TEXT,
  address TEXT,
  notes TEXT,
  extra TEXT,
  group_id INTEGER REFERENCES tm_groups(id),
  status_id INTEGER REFERENCES tm_statuses(id),
  assigned_user_id INTEGER REFERENCES users(id),
  next_call_at TEXT,
  last_call_at TEXT,
  call_count INTEGER NOT NULL DEFAULT 0,
  import_id INTEGER REFERENCES tm_imports(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS tm_leads_phone ON tm_leads(phone_norm);
CREATE INDEX IF NOT EXISTS tm_leads_assigned ON tm_leads(assigned_user_id);
CREATE TABLE IF NOT EXISTS tm_calls (
  id INTEGER PRIMARY KEY,
  lead_id INTEGER NOT NULL REFERENCES tm_leads(id) ON DELETE CASCADE,
  user_id INTEGER REFERENCES users(id),
  user_name TEXT,
  spoke_with TEXT,
  summary TEXT,
  status_before INTEGER,
  status_after INTEGER,
  next_call_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS tm_calls_lead ON tm_calls(lead_id);
`);

// הרחבות: רישום רכישה (סכום + כרטיסים), סטטוס שמסמן רכישה, ומייל לתזכורת בוקר לכל טלפנית
for (const sql of [
  'ALTER TABLE tm_leads ADD COLUMN purchase_amount REAL NOT NULL DEFAULT 0',
  'ALTER TABLE tm_leads ADD COLUMN purchase_tickets INTEGER NOT NULL DEFAULT 0',
  'ALTER TABLE tm_calls ADD COLUMN amount REAL',
  'ALTER TABLE tm_calls ADD COLUMN tickets INTEGER',
  'ALTER TABLE tm_statuses ADD COLUMN is_purchase INTEGER NOT NULL DEFAULT 0',
  'ALTER TABLE tm_leads ADD COLUMN updated_by_name TEXT',
]) { try { db.exec(sql); } catch { /* העמודה כבר קיימת */ } }
// יומן שינויים — כל פעולה על ליד נרשמת על שם מי שעשתה אותה, בניסוח קריא
db.exec(`CREATE TABLE IF NOT EXISTS tm_history (
  id INTEGER PRIMARY KEY,
  lead_id INTEGER,
  lead_name TEXT,
  user_id INTEGER,
  user_name TEXT,
  action TEXT NOT NULL,
  details TEXT,
  at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS tm_history_lead ON tm_history(lead_id);
CREATE INDEX IF NOT EXISTS tm_history_at ON tm_history(at);`);

const FIELD_LABEL = {
  name: 'שם', phone: 'טלפון', phone2: 'טלפון נוסף', email: 'מייל', city: 'עיר', address: 'כתובת', notes: 'הערות',
  group_id: 'קבוצה', status_id: 'סטטוס', next_call_at: 'מועד חזרה', assigned_user_id: 'טלפנית אחראית',
};
const shortDT = (v) => {
  const m = String(v || '').match(/^(\d{4})-(\d{2})-(\d{2})[ T]?(\d{2}:\d{2})?/);
  return m ? `${m[3]}/${m[2]}/${m[1]}${m[4] && m[4] !== '00:00' ? ' ' + m[4] : ''}` : String(v || '');
};
function showVal(k, v) {
  if (v === null || v === undefined || v === '') return '—';
  if (k === 'group_id') return db.prepare('SELECT name FROM tm_groups WHERE id = ?').get(v)?.name || '—';
  if (k === 'status_id') return db.prepare('SELECT name FROM tm_statuses WHERE id = ?').get(v)?.name || '—';
  if (k === 'assigned_user_id') return db.prepare('SELECT name FROM users WHERE id = ?').get(v)?.name || '—';
  if (k === 'next_call_at') return shortDT(v);
  return String(v).length > 80 ? String(v).slice(0, 80) + '…' : String(v);
}
// שורות "שדה: ישן ← חדש" רק למה שבאמת השתנה
function diffText(before, after) {
  return Object.keys(after).filter((k) => FIELD_LABEL[k] && String(before[k] ?? '') !== String(after[k] ?? ''))
    .map((k) => `${FIELD_LABEL[k]}: ${showVal(k, before[k])} ← ${showVal(k, after[k])}`).join(' · ');
}
const histIns = db.prepare('INSERT INTO tm_history(lead_id, lead_name, user_id, user_name, action, details) VALUES (?,?,?,?,?,?)');
const stampLead = db.prepare('UPDATE tm_leads SET updated_by_name = ? WHERE id = ?');
export function logLead(user, lead, action, details = '') {
  const leadName = lead.name || lead.phone || `ליד ${lead.id}`;
  histIns.run(lead.id, leadName, user?.id ?? null, user?.name || 'מערכת', action, details || null);
  stampLead.run(user?.name || 'מערכת', lead.id);
}

// ליד שנמחק: היומן שלו נשאר (עם השם), אבל מנותק מהמספר — אחרת ליד חדש שיקבל את אותו מספר יירש את ההיסטוריה שלו
function detachLead(id) {
  db.prepare('UPDATE tm_history SET lead_id = NULL WHERE lead_id = ?').run(id);
  try { db.prepare('DELETE FROM tm_links WHERE lead_id = ?').run(id); } catch { /* הטבלה נוצרת בהמשך הקובץ */ }
}

// תיקון חד-פעמי: רשומות יומן שנכתבו לפני שהליד הנוכחי נוצר שייכות לליד קודם שנמחק
if (!getSetting('tm_hist_detached')) {
  db.prepare(`UPDATE tm_history SET lead_id = NULL WHERE lead_id IS NOT NULL AND (
    NOT EXISTS (SELECT 1 FROM tm_leads l WHERE l.id = tm_history.lead_id)
    OR at < (SELECT created_at FROM tm_leads l WHERE l.id = tm_history.lead_id))`).run();
  setSetting('tm_hist_detached', '1');
}

db.exec(`CREATE TABLE IF NOT EXISTS tm_prefs (
  user_id INTEGER PRIMARY KEY REFERENCES users(id),
  email TEXT,
  remind INTEGER NOT NULL DEFAULT 1
)`);

for (const sql of ['ALTER TABLE tm_prefs ADD COLUMN login_token TEXT', 'ALTER TABLE tm_prefs ADD COLUMN perms TEXT']) {
  try { db.exec(sql); } catch { /* קיים */ }
}

// מה טלפנית רואה. המנהלת קובעת לכל אחת בלשונית "צוות"; מנהלות רואות תמיד הכל.
export const TM_PERMS = [
  ['mail', '✉️ שליחת מייל'], ['whatsapp', '💬 וואטסאפ'], ['donate', '💳 תרומה באשראי'], ['edit', '✏️ עריכת פרטי ליד'],
  ['history', '🕓 היסטוריית שיחות'], ['board', '🎯 יעדים ולוח התקדמות'], ['search', '🔍 חיפוש ברשימה'], ['due', '⏰ "לחזור עד היום"'],
  // לשוניות ניהול — כבויות כברירת מחדל; פותחים לטלפנית אחראית שצריכה אותן
  ['dist', 'חלוקת לידים', 'sec'], ['msgs', 'הודעות', 'sec'], ['summary', 'סיכום', 'sec'], ['import', 'ייבוא אקסל', 'sec'],
  ['donate', 'תרומה ויעדים', 'sec'], ['settings', 'קבוצות', 'sec'], ['log', 'יומן שינויים', 'sec'],
];
const TEAM_ROLE = 'טלפנית';
function permDefaults() {
  const d = Object.fromEntries(TM_PERMS.map(([k, , group]) => [k, group !== 'sec']));
  try { Object.assign(d, JSON.parse(getSetting('tm_perm_defaults') || '{}')); } catch { /* ברירת מחדל */ }
  return d;
}
function permsFor(user) {
  if (!user) return permDefaults();
  if (hasFeature(user.role, 'telemarketing_manage')) return Object.fromEntries(TM_PERMS.map(([k]) => [k, true]));
  const p = { ...permDefaults() };
  try { Object.assign(p, JSON.parse(db.prepare('SELECT perms FROM tm_prefs WHERE user_id = ?').get(user.id)?.perms || '{}')); } catch { /* */ }
  return p;
}

// זריעה ראשונית — רק אם הטבלה ריקה, כדי שעריכות שלה לא יידרסו
if (db.prepare('SELECT COUNT(*) c FROM tm_groups').get().c === 0) {
  const ins = db.prepare('INSERT INTO tm_groups(name, sort) VALUES (?,?)');
  ['בעלזא', 'תולדות אהרן'].forEach((n, i) => ins.run(n, i));
}
if (db.prepare('SELECT COUNT(*) c FROM tm_statuses').get().c === 0) {
  const ins = db.prepare('INSERT INTO tm_statuses(name, color, sort, is_closed) VALUES (?,?,?,?)');
  [
    ['חדש — טרם נוצר קשר', '#6b7a90', 0],
    ['לא ענתה', '#c98a1b', 0],
    ['לחזור אליה', '#2f79cf', 0],
    ['מתעניינת', '#7b4fc9', 0],
    ['רכשה', '#2e8b57', 1],
    ['לא מעוניינת', '#c1362f', 1],
    ['מספר שגוי', '#8a8a8a', 1],
  ].forEach(([n, c, closed], i) => ins.run(n, c, i, closed));
}
// הסטטוס "רכשה" מסמן רכישה — פעם אחת בלבד, כדי לא לדרוס בחירה שלה אחר כך
if (!getSetting('tm_purchase_seeded')) {
  db.prepare(`UPDATE tm_statuses SET is_purchase = 1 WHERE name LIKE '%רכש%'`).run();
  setSetting('tm_purchase_seeded', '1');
}
// תיקון חד-פעמי: בייבואים קודמים שם המשפחה נשמר בצד ב"פרטים נוספים" ולא הופיע בשם — מחברים אותו לשם
if (!getSetting('tm_lastname_merged')) {
  const upd = db.prepare('UPDATE tm_leads SET name = ?, extra = ? WHERE id = ?');
  db.transaction(() => {
    for (const l of db.prepare(`SELECT id, name, extra FROM tm_leads WHERE extra LIKE '%משפחה%' OR extra LIKE '%last%'`).all()) {
      let ex; try { ex = JSON.parse(l.extra || '{}'); } catch { continue; }
      const key = Object.keys(ex).find((k) => /משפחה|last\s*name|surname/i.test(k));
      if (!key || !String(ex[key]).trim()) continue;
      const last = String(ex[key]).trim();
      const name = (l.name || '').includes(last) ? l.name : [l.name, last].filter(Boolean).join(' ');
      delete ex[key];
      upd.run(name, Object.keys(ex).length ? JSON.stringify(ex) : null, l.id);
    }
  })();
  setSetting('tm_lastname_merged', '1');
}
// "רוצה לחשוב" — מצב שביקשה, פעם אחת בלבד (אפשר לשנות שם או להסתיר בלשונית קבוצות)
if (!getSetting('tm_think_seeded')) {
  if (!db.prepare(`SELECT 1 FROM tm_statuses WHERE name LIKE '%לחשוב%'`).get()) {
    const after = db.prepare(`SELECT sort FROM tm_statuses WHERE name LIKE '%מתעניינ%'`).get()?.sort ?? 3;
    db.prepare('INSERT INTO tm_statuses(name, color, sort, is_closed) VALUES (?,?,?,0)').run('רוצה לחשוב', '#d97706', after);
  }
  setSetting('tm_think_seeded', '1');
}
// תסריט שיחה — טיוטה ראשונה שהיא עורכת בלשונית "תסריט שיחה"
if (!db.prepare(`SELECT 1 FROM settings WHERE key = 'tm_script_opening'`).get()) {
  setSetting('tm_script_opening', 'שלום, מדברת {טלפנית} מאמא במשמרת. אפשר לדבר עם {שם}?\n\nאנחנו עורכות מכירה סינית, וההכנסות הולכות ל...\nרציתי לספר לך על המתנות השנה ולשאול אם תרצי להשתתף.');
  setSetting('tm_script_objections', JSON.stringify([
    { q: 'אין לי זמן עכשיו', a: 'אין בעיה. מתי נוח לך שאחזור? (לקבוע מועד בטופס למטה)' },
    { q: 'כבר קניתי', a: 'איזה יופי, תודה! רוצה להוסיף עוד כרטיס להגדלת הסיכוי?' },
    { q: 'זה יקר לי', a: 'אפשר להתחיל גם מכרטיס אחד...' },
  ]));
}
const readScript = () => {
  let objections = [];
  try { objections = JSON.parse(getSetting('tm_script_objections') || '[]'); } catch { /* ריק */ }
  return { opening: getSetting('tm_script_opening'), objections };
};

const normPhone = (p) => {
  let d = String(p ?? '').replace(/\D/g, '');
  if (d.startsWith('972')) d = '0' + d.slice(3);
  if (d && !d.startsWith('0') && (d.length === 9 || d.length === 8)) d = '0' + d;
  return d;
};
const clean = (v, max = 500) => {
  const s = String(v ?? '').trim();
  return s ? s.slice(0, max) : null;
};
const normDT = (v) => { const s = clean(v, 20); return s ? s.replace('T', ' ').slice(0, 16) : null; };
const defaultStatusId = () => db.prepare('SELECT id FROM tm_statuses WHERE active=1 ORDER BY sort, id LIMIT 1').get()?.id ?? null;

// השדות שאפשר למפות מעמודות האקסל + מילים שמזהות אותם בכותרת
export const TM_FIELDS = [
  { key: 'name', label: 'שם (או שם פרטי)', words: ['שם', 'name'] },
  { key: 'last_name', label: 'שם משפחה', words: ['משפחה', 'last', 'surname'] },
  { key: 'phone', label: 'טלפון', words: ['טלפון', 'נייד', 'פלאפון', 'סלולרי', 'phone', 'מספר'] },
  { key: 'phone2', label: 'טלפון נוסף', words: ['טלפון 2', 'טלפון נוסף', 'נוסף', 'בית'] },
  { key: 'email', label: 'מייל', words: ['מייל', 'אימייל', 'email', 'דוא'] },
  { key: 'city', label: 'עיר', words: ['עיר', 'ישוב', 'יישוב', 'city'] },
  { key: 'address', label: 'כתובת', words: ['כתובת', 'רחוב', 'address'] },
  { key: 'group', label: 'קבוצה', words: ['קבוצה', 'קהילה', 'חסידות', 'שיוך'] },
  { key: 'notes', label: 'הערות', words: ['הערה', 'הערות', 'notes'] },
];

function guessMapping(headers) {
  const map = {};
  const used = new Set();
  // קודם התאמות ספציפיות (טלפון נוסף לפני טלפון) כדי ש"טלפון 2" לא ייתפס כטלפון הראשי
  // ו"שם משפחה" לפני "שם", אחרת עמודת שם המשפחה נתפסת כשם והשם הפרטי הולך לאיבוד
  const first = ['phone2', 'last_name'];
  const rank = (f) => (first.includes(f.key) ? first.indexOf(f.key) : 9);
  for (const f of [...TM_FIELDS].sort((a, b) => rank(a) - rank(b))) {
    const h = headers.find((x) => !used.has(x) && f.words.some((w) => x.trim().toLowerCase().includes(w.toLowerCase())));
    if (h) { map[f.key] = h; used.add(h); }
  }
  return map;
}

function parseSheet(base64) {
  const wb = read(Buffer.from(base64, 'base64'), { type: 'buffer' });
  const sheet = wb.Sheets[wb.SheetNames[0]];
  const rows = utils.sheet_to_json(sheet, { defval: '', raw: false });
  const headers = rows.length ? Object.keys(rows[0]) : [];
  return { rows, headers };
}

function matchGroup(value, groups) {
  const v = String(value ?? '').trim();
  if (!v) return null;
  const exact = groups.find((g) => g.name === v);
  if (exact) return exact.id;
  const loose = groups.find((g) => v.includes(g.name) || g.name.includes(v));
  return loose ? loose.id : null;
}

// אקסל מסודר: מימין לשמאל, רוחב עמודה לפי התוכן, סינון בכותרות
function sendXlsx(res, sheetName, data, fileBase) {
  const rows = data.length ? data : [{ 'אין נתונים': '' }];
  const ws = utils.json_to_sheet(rows);
  const keys = Object.keys(rows[0]);
  ws['!cols'] = keys.map((k) => ({ wch: Math.min(60, Math.max(10, k.length + 2, ...rows.map((r) => String(r[k] ?? '').length + 2))) }));
  ws['!autofilter'] = { ref: ws['!ref'] };
  const wb = utils.book_new();
  wb.Workbook = { Views: [{ RTL: true }] };
  utils.book_append_sheet(wb, ws, sheetName.slice(0, 31));
  const buf = write(wb, { type: 'buffer', bookType: 'xlsx' });
  const d = new Date(); const p2 = (n) => String(n).padStart(2, '0');
  const name = `${fileBase} ${p2(d.getDate())}-${p2(d.getMonth() + 1)}-${d.getFullYear()}.xlsx`;
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename=export.xlsx; filename*=UTF-8''${encodeURIComponent(name)}`);
  res.send(buf);
}


// ---- קישורי תרומה במייל, הודעות מהמנהלת ויעדים ----
db.exec(`CREATE TABLE IF NOT EXISTS tm_links (
  id INTEGER PRIMARY KEY,
  token TEXT NOT NULL UNIQUE,
  lead_id INTEGER NOT NULL,
  user_id INTEGER,
  user_name TEXT,
  email TEXT,
  sent_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  opened_at TEXT,
  open_count INTEGER NOT NULL DEFAULT 0,
  clicked_at TEXT,
  click_count INTEGER NOT NULL DEFAULT 0,
  seen_open INTEGER NOT NULL DEFAULT 0,
  seen_click INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS tm_links_lead ON tm_links(lead_id);
CREATE INDEX IF NOT EXISTS tm_links_user ON tm_links(user_id);
CREATE TABLE IF NOT EXISTS tm_messages (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL DEFAULT 'message',
  body TEXT NOT NULL,
  target_user_id INTEGER,
  from_id INTEGER,
  from_name TEXT,
  email_sent INTEGER NOT NULL DEFAULT 0,
  archived INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE TABLE IF NOT EXISTS tm_msg_reads (
  message_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  read_at TEXT,
  done_at TEXT,
  PRIMARY KEY (message_id, user_id)
);`);

// Resend בלי כתובת שולח על הדומיין המאומת = שולח מכתובת הבדיקה, שמגיעה רק לבעלת החשבון
function mailSetupError() {
  if (mailProvider() === 'resend' && !(getSetting('resend_from') || '').trim())
    return 'המייל מחובר דרך Resend, אבל לא מולאה "כתובת השולח". בלי זה Resend שולח מכתובת בדיקה שמגיעה רק אלייך. '
      + 'ממלאים בלשונית "חיבורים" כתובת על הדומיין המאומת, למשל info@הדומיין-שלכם.';
  return null;
}
const nowSql = () => db.prepare(`SELECT datetime('now','localtime') t`).get().t;
function donateSettings() {
  return {
    url: getSetting('tm_donate_url') || '',
    subject: getSetting('tm_mail_subject') ?? 'קישור לתרומה — אמא במשמרת',
    body: getSetting('tm_mail_body') ?? 'שלום {שם},\n\nתודה רבה על השיחה!\nכמו שדיברנו, זה הקישור המאובטח לתרומה:',
    btn: getSetting('tm_mail_btn') || 'לתרומה בקישור מאובטח',
  };
}
const fillText = (t, lead, user) => String(t || '').replaceAll('{שם}', lead.name || '').replaceAll('{טלפנית}', user?.name || '');
// {שם} {טלפון} {מייל} {מזהה} {טלפנית} בקישור — כדי שהטופס של חברת הסליקה ייפתח כבר ממולא
function fillDonate(url, lead, user) {
  if (!url) return '';
  const e = (v) => encodeURIComponent(v ?? '');
  return url.replaceAll('{שם}', e(lead.name)).replaceAll('{טלפון}', e(lead.phone_norm || lead.phone))
    .replaceAll('{מייל}', e(lead.email)).replaceAll('{מזהה}', e(lead.id)).replaceAll('{טלפנית}', e(user?.name));
}
function donorMailHtml(ds, lead, user, link, pixel) {
  const esc2 = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  return `<div style="font-size:16px;white-space:pre-wrap">${esc2(fillText(ds.body, lead, user))}</div>
    ${link ? `<p style="margin:22px 0"><a href="${esc2(link)}" style="background:#111;color:#fff;padding:12px 28px;border-radius:999px;text-decoration:none;display:inline-block;font-size:16px">${esc2(ds.btn)}</a></p>` : ''}
    <p style="color:#888;font-size:12px">אמא במשמרת${user?.name ? ' · ' + esc2(user.name) : ''}</p>
    <img src="${esc2(pixel)}" width="1" height="1" alt="" style="display:block;border:0">`;
}
const linksFor = (leadId) => db.prepare('SELECT id, email, user_name, sent_at, opened_at, open_count, clicked_at, click_count FROM tm_links WHERE lead_id = ? ORDER BY id DESC').all(leadId);
function goals() {
  const g = (k) => Number(getSetting('tm_goal_' + k) || 0);
  return { team_amount: g('team_amount'), team_count: g('team_count'), daily_amount: g('daily_amount'), daily_count: g('daily_count') };
}
// תרומה = שיחה שנרשם בה סכום או כרטיסים
function boardFor(userId) {
  const q = (where, ...a) => db.prepare(`SELECT COALESCE(SUM(amount),0) amount, COUNT(*) count FROM tm_calls
    WHERE (COALESCE(amount,0) > 0 OR COALESCE(tickets,0) > 0) ${where}`).get(...a);
  const today = `AND date(created_at) = date('now','localtime')`;
  return {
    goals: goals(),
    team: q(''), teamToday: q(today),
    me: q('AND user_id = ?', userId), meToday: q(`${today} AND user_id = ?`, userId),
    callsToday: db.prepare(`SELECT COUNT(*) c FROM tm_calls WHERE user_id = ? AND date(created_at) = date('now','localtime')`).get(userId).c,
  };
}

// קישור אישי מהמייל: פתיחת המייל (תמונה זעירה) ולחיצה על הכפתור נרשמות, ואז מעבר לדף התשלום.
// בלי כניסה — התורם לא משתמש במערכת. הטוקן אקראי ולא ניתן לנחש.
const PIXEL = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
export function tmPublicRouter() {
  const r = express.Router();
  // כניסה בקישור אישי שהמנהלת שלחה לטלפנית — בלי להקליד קוד. קישור חדש מבטל את הקודם.
  r.post('/login', express.json(), (req, res) => {
    const token = String(req.body?.token || '');
    if (token.length < 16) return res.status(401).json({ error: 'הקישור לא תקין' });
    const user = db.prepare(`SELECT u.* FROM tm_prefs p JOIN users u ON u.id = p.user_id WHERE p.login_token = ? AND u.active = 1`).get(token);
    if (!user) return res.status(401).json({ error: 'הקישור כבר לא פעיל. אפשר לבקש קישור חדש מהמנהלת, או להיכנס עם הקוד.' });
    audit(user.name, 'login.link', 'users', user.id);
    res.json({ id: user.id, name: user.name, role: user.role, features: featuresFor(user.role) });
  });
  const byToken = db.prepare('SELECT k.*, l.name, l.phone, l.phone_norm, l.email AS lead_email FROM tm_links k JOIN tm_leads l ON l.id = k.lead_id WHERE k.token = ?');
  const markOpen = (k) => {
    db.prepare(`UPDATE tm_links SET opened_at = COALESCE(opened_at, datetime('now','localtime')), open_count = open_count + 1 WHERE id = ?`).run(k.id);
    if (!k.opened_at) logLead({ id: null, name: 'התורם' }, { id: k.lead_id, name: k.name, phone: k.phone }, 'התורם פתח את המייל', `מייל ${k.email}`);
  };
  r.get('/:token/o.gif', (req, res) => {
    const k = byToken.get(req.params.token);
    if (k) markOpen(k);
    res.set({ 'Content-Type': 'image/gif', 'Cache-Control': 'no-store, no-cache, must-revalidate', Pragma: 'no-cache' }).send(PIXEL);
  });
  r.get('/:token', (req, res) => {
    const k = byToken.get(req.params.token);
    const url = donateSettings().url;
    if (!k || !url) return res.status(404).send('<p dir="rtl" style="font-family:Arial;font-size:18px;text-align:center;margin-top:60px">הקישור אינו פעיל.</p>');
    // לחיצה מוכיחה גם פתיחה, גם כשתוכנת המייל חסמה את התמונה
    if (!k.opened_at) markOpen(k);
    db.prepare(`UPDATE tm_links SET clicked_at = COALESCE(clicked_at, datetime('now','localtime')), click_count = click_count + 1 WHERE id = ?`).run(k.id);
    if (!k.clicked_at) logLead({ id: null, name: 'התורם' }, { id: k.lead_id, name: k.name, phone: k.phone }, 'התורם לחץ על קישור התרומה', '');
    res.redirect(302, fillDonate(url, { id: k.lead_id, name: k.name, phone: k.phone, phone_norm: k.phone_norm, email: k.lead_email }, { name: k.user_name }));
  });
  return r;
}

const LEAD_SELECT = `
  SELECT l.*, g.name AS group_name, s.name AS status_name, s.color AS status_color, s.is_closed,
         u.name AS assigned_name
  FROM tm_leads l
  LEFT JOIN tm_groups g ON g.id = l.group_id
  LEFT JOIN tm_statuses s ON s.id = l.status_id
  LEFT JOIN users u ON u.id = l.assigned_user_id`;

export function telemarketingRouter({ mustLogin, events }) {
  const router = express.Router();
  const canManage = (req) => hasFeature(req.user.role, 'telemarketing_manage');
  // לשונית ניהול שהמנהלת פתחה לטלפנית מסוימת (בלשונית "צוות")
  const canSec = (req, sec) => canManage(req) || !!permsFor(req.user)[sec];
  const mustSec = (sec) => (req, res, next) =>
    canSec(req, sec) ? next() : res.status(403).json({ error: 'אין לך הרשאה לאזור הזה' });
  const mustTmManage = (req, res, next) =>
    canManage(req) ? next() : res.status(403).json({ error: 'פעולה זו מיועדת לניהול הטלפנות בלבד' });
  const emit = () => events?.emit('tm.update');

  // טלפנית יכולה לגעת רק בליד שמשויך אליה
  function loadLead(req, res) {
    const lead = db.prepare(LEAD_SELECT + ' WHERE l.id = ?').get(req.params.id);
    if (!lead) { res.status(404).json({ error: 'הליד לא נמצא' }); return null; }
    if (!canManage(req) && lead.assigned_user_id !== req.user.id) {
      res.status(403).json({ error: 'הליד הזה לא משויך אלייך' }); return null;
    }
    return lead;
  }

  // טלפניות לשיוך = מי שיש לה גישה לטלפנות בלי הרשאת ניהול (כדי שהמנהלות וכניסת הגיבוי לא יציפו את הרשימה),
  // ובנוסף כל מי שכבר משויכים אליה לידים
  const telephonists = () => {
    const withLeads = new Set(db.prepare('SELECT DISTINCT assigned_user_id id FROM tm_leads WHERE assigned_user_id IS NOT NULL').all().map((r) => r.id));
    return db.prepare('SELECT id, name, role FROM users WHERE active = 1 ORDER BY name').all()
      .filter((u) => withLeads.has(u.id) || (hasFeature(u.role, 'telemarketing') && !hasFeature(u.role, 'telemarketing_manage')));
  };

  router.get('/meta', mustLogin, (req, res) => {
    const brand = Object.fromEntries(db.prepare(`SELECT key, value FROM settings WHERE key LIKE 'campaign_brand_%'`).all()
      .map((r) => [r.key, r.value]));
    res.json({
      me: { id: req.user.id, name: req.user.name, role: req.user.role },
      canManage: canManage(req),
      groups: db.prepare('SELECT * FROM tm_groups ORDER BY active DESC, sort, id').all(),
      statuses: db.prepare('SELECT * FROM tm_statuses ORDER BY active DESC, sort, id').all(),
      telephonists: ['dist', 'msgs', 'summary', 'import'].some((k) => canSec(req, k)) ? telephonists() : [],
      fields: TM_FIELDS.map(({ key, label }) => ({ key, label })),
      script: readScript(),
      donateUrl: donateSettings().url,
      perms: permsFor(req.user),
      mailTpl: (({ subject, body }) => ({ subject, body }))(donateSettings()),
      brand,
    });
  });

  // רשימת הלידים + מונים לפי סטטוס. הסינון בשרת — טלפנית לא מקבלת לידים שאינם שלה בכלל.
  function filtered(req) {
    const where = [];
    const args = [];
    if (!canManage(req)) { where.push('l.assigned_user_id = ?'); args.push(req.user.id); }
    else if (req.query.assigned === 'none') where.push('l.assigned_user_id IS NULL');
    else if (req.query.assigned) { where.push('l.assigned_user_id = ?'); args.push(Number(req.query.assigned)); }
    if (req.query.group === 'none') where.push('l.group_id IS NULL');
    else if (req.query.group) { where.push('l.group_id = ?'); args.push(Number(req.query.group)); }
    if (req.query.due === '1') where.push(`l.next_call_at IS NOT NULL AND l.next_call_at <= datetime('now','localtime','+1 day','start of day')`);
    if (req.query.q) {
      const q = `%${String(req.query.q).trim()}%`;
      const qp = `%${normPhone(req.query.q) || '@@'}%`;
      where.push('(l.name LIKE ? OR l.phone LIKE ? OR l.phone_norm LIKE ? OR l.city LIKE ? OR l.notes LIKE ? OR l.extra LIKE ?)');
      args.push(q, q, qp, q, q, q);
    }
    const base = where.length ? ' WHERE ' + where.join(' AND ') : '';
    return { base, args };
  }

  router.get('/leads', mustLogin, (req, res) => {
    const { base, args } = filtered(req);
    // המונים מחושבים לפני סינון הסטטוס — כדי שהלחיצה על סטטוס לא תאפס את האחרים
    const counts = db.prepare(`SELECT l.status_id, COUNT(*) c FROM tm_leads l ${base} GROUP BY l.status_id`).all(...args);
    let where = base;
    const a2 = [...args];
    if (req.query.status) {
      where += (where ? ' AND ' : ' WHERE ') + 'l.status_id = ?';
      a2.push(Number(req.query.status));
    } else if (req.query.open === '1') {
      where += (where ? ' AND ' : ' WHERE ') + 'COALESCE(s.is_closed,0) = 0';
    }
    // תור עבודה: שיחות חוזרות שהגיע זמנן קודם, אחר כך לידים שלא נגעו בהם, אחר כך השאר
    const rows = db.prepare(`${LEAD_SELECT} ${where}
      ORDER BY COALESCE(s.is_closed,0),
               CASE WHEN l.next_call_at IS NOT NULL AND l.next_call_at <= datetime('now','localtime') THEN 0
                    WHEN l.call_count = 0 THEN 1 ELSE 2 END,
               l.next_call_at IS NULL, l.next_call_at, l.id
      LIMIT 3000`).all(...a2);
    res.json({ rows, counts, total: counts.reduce((s, c) => s + c.c, 0) });
  });

  // "הליד הבא": מי שהגיע זמן לחזור אליה (הכי מוקדם קודם), אחר כך לידים שעוד לא נגעו בהם.
  // לידים שנקבע להם מועד עתידי לא מוצעים לפני הזמן. skip = לידים שדילגה עליהם בסבב הזה.
  router.get('/next', mustLogin, (req, res) => {
    const skip = String(req.query.skip || '').split(',').map(Number).filter(Boolean).slice(0, 500);
    const where = ['COALESCE(s.is_closed,0) = 0',
      `(l.next_call_at IS NULL OR l.next_call_at <= datetime('now','localtime'))`];
    const args = [];
    // גם מנהלת מקבלת רק לידים שמשויכים אליה, אחרת היא "גונבת" לידים של טלפניות
    where.push('l.assigned_user_id = ?'); args.push(req.user.id);
    if (req.query.group) { where.push('l.group_id = ?'); args.push(Number(req.query.group)); }
    if (skip.length) where.push(`l.id NOT IN (${skip.map(() => '?').join(',')})`), args.push(...skip);
    const lead = db.prepare(`${LEAD_SELECT} WHERE ${where.join(' AND ')}
      ORDER BY CASE WHEN l.next_call_at IS NOT NULL THEN 0 WHEN l.call_count = 0 THEN 1 ELSE 2 END,
               l.next_call_at, l.last_call_at, l.id LIMIT 1`).get(...args);
    const left = db.prepare(`SELECT COUNT(*) c FROM tm_leads l LEFT JOIN tm_statuses s ON s.id = l.status_id
      WHERE ${where.join(' AND ')}`).get(...args).c;
    res.json({ id: lead?.id ?? null, left });
  });

  router.get('/leads/:id', mustLogin, (req, res) => {
    const lead = loadLead(req, res);
    if (!lead) return;
    const calls = db.prepare(`SELECT c.*, sb.name AS before_name, sa.name AS after_name, sa.color AS after_color
      FROM tm_calls c LEFT JOIN tm_statuses sb ON sb.id = c.status_before LEFT JOIN tm_statuses sa ON sa.id = c.status_after
      WHERE c.lead_id = ? ORDER BY c.id DESC`).all(lead.id);
    const history = db.prepare('SELECT user_name, action, details, at FROM tm_history WHERE lead_id = ? ORDER BY id DESC LIMIT 300').all(lead.id);
    res.json({ lead, calls, history, links: linksFor(lead.id), mailReady: mailReady() });
  });

  // עדכון פרטי ליד. טלפנית יכולה לעדכן פרטים, קבוצה, סטטוס ומועד חזרה — לא שיוך לטלפנית אחרת.
  router.patch('/leads/:id', mustLogin, (req, res) => {
    const lead = loadLead(req, res);
    if (!lead) return;
    const b = req.body || {};
    const upd = {};
    if (!permsFor(req.user).edit && ['name', 'phone', 'phone2', 'email', 'city', 'address', 'notes', 'group_id'].some((k) => b[k] !== undefined))
      return res.status(403).json({ error: 'אין לך הרשאה לערוך פרטי ליד' });
    for (const k of ['name', 'phone', 'phone2', 'email', 'city', 'address', 'notes']) {
      if (b[k] !== undefined) upd[k] = clean(b[k], k === 'notes' ? 4000 : 300);
    }
    if (upd.phone !== undefined) upd.phone_norm = normPhone(upd.phone);
    if (b.group_id !== undefined) upd.group_id = b.group_id ? Number(b.group_id) : null;
    if (b.status_id !== undefined) upd.status_id = b.status_id ? Number(b.status_id) : null;
    if (b.next_call_at !== undefined) upd.next_call_at = normDT(b.next_call_at);
    if (b.assigned_user_id !== undefined) {
      if (!canManage(req)) return res.status(403).json({ error: 'רק ניהול הטלפנות משייך לידים' });
      upd.assigned_user_id = b.assigned_user_id ? Number(b.assigned_user_id) : null;
    }
    if (!Object.keys(upd).length) return res.json({ ok: true });
    const sets = Object.keys(upd).map((k) => `${k} = @${k}`).join(', ');
    db.prepare(`UPDATE tm_leads SET ${sets}, updated_at = datetime('now','localtime') WHERE id = @id`).run({ ...upd, id: lead.id });
    const changed = diffText(lead, upd);
    if (changed) logLead(req.user, { ...lead, ...upd }, 'עדכון פרטים', changed);
    audit(req.user.name, 'tm.lead.update', 'tm_leads', lead.id,
      Object.fromEntries(Object.keys(upd).map((k) => [k, lead[k]])), upd);
    emit();
    res.json({ ok: true, lead: db.prepare(LEAD_SELECT + ' WHERE l.id = ?').get(lead.id) });
  });

  router.post('/leads', mustLogin, mustTmManage, (req, res) => {
    const b = req.body || {};
    if (!clean(b.name) && !clean(b.phone)) return res.status(400).json({ error: 'יש להזין לפחות שם או טלפון' });
    const pn = normPhone(b.phone);
    if (pn) {
      const dup = db.prepare('SELECT id FROM tm_leads WHERE phone_norm = ?').get(pn);
      if (dup) return res.status(409).json({ error: 'כבר יש ליד עם הטלפון הזה', id: dup.id });
    }
    const r = db.prepare(`INSERT INTO tm_leads(name, phone, phone_norm, phone2, email, city, address, notes, group_id, status_id, assigned_user_id)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(clean(b.name), clean(b.phone), pn || null, clean(b.phone2), clean(b.email),
      clean(b.city), clean(b.address), clean(b.notes, 4000), b.group_id ? Number(b.group_id) : null,
      defaultStatusId(), b.assigned_user_id ? Number(b.assigned_user_id) : null);
    logLead(req.user, { id: r.lastInsertRowid, name: clean(b.name), phone: clean(b.phone) }, 'ליד חדש', 'נוסף ידנית');
    audit(req.user.name, 'tm.lead.create', 'tm_leads', r.lastInsertRowid, null, { name: b.name, phone: b.phone });
    emit();
    res.json({ id: r.lastInsertRowid });
  });

  router.delete('/leads/:id', mustLogin, mustTmManage, (req, res) => {
    const lead = loadLead(req, res);
    if (!lead) return;
    db.prepare('DELETE FROM tm_calls WHERE lead_id = ?').run(lead.id);
    db.prepare('DELETE FROM tm_leads WHERE id = ?').run(lead.id);
    detachLead(lead.id);
    histIns.run(null, lead.name || lead.phone, req.user.id, req.user.name, 'מחיקת ליד', [lead.name, lead.phone].filter(Boolean).join(' · '));
    audit(req.user.name, 'tm.lead.delete', 'tm_leads', lead.id, { name: lead.name, phone: lead.phone }, null);
    emit();
    res.json({ ok: true });
  });

  // תיעוד שיחה: מי דיברה מצד הליד, מה נאמר, הסטטוס אחרי השיחה ומתי לחזור.
  // הטלפנית נרשמת אוטומטית לפי מי שמחוברת.
  router.post('/leads/:id/calls', mustLogin, (req, res) => {
    const lead = loadLead(req, res);
    if (!lead) return;
    const b = req.body || {};
    const summary = clean(b.summary, 4000);
    const statusAfter = b.status_id ? Number(b.status_id) : lead.status_id;
    if (!summary && statusAfter === lead.status_id && !b.outcome) return res.status(400).json({ error: 'יש לכתוב מה נאמר בשיחה או לעדכן סטטוס' });
    if (statusAfter && !db.prepare('SELECT 1 FROM tm_statuses WHERE id = ?').get(statusAfter))
      return res.status(400).json({ error: 'סטטוס לא קיים' });
    const next = normDT(b.next_call_at);
    const amount = Math.max(0, Number(b.amount) || 0) || null;
    const tickets = Math.max(0, Math.round(Number(b.tickets) || 0)) || null;
    const isPurchase = statusAfter && db.prepare('SELECT is_purchase FROM tm_statuses WHERE id = ?').get(statusAfter)?.is_purchase;
    if (isPurchase && !amount && !tickets) return res.status(400).json({ error: 'רכישה — יש לרשום סכום או מספר כרטיסים' });
    let callId;
    db.transaction(() => {
      callId = db.prepare(`INSERT INTO tm_calls(lead_id, user_id, user_name, spoke_with, summary, status_before, status_after, next_call_at, amount, tickets)
        VALUES (?,?,?,?,?,?,?,?,?,?)`).run(lead.id, req.user.id, req.user.name, clean(b.spoke_with, 100), summary,
        lead.status_id, statusAfter, next, amount, tickets).lastInsertRowid;
      db.prepare(`UPDATE tm_leads SET status_id = ?, next_call_at = ?, last_call_at = datetime('now','localtime'),
        call_count = call_count + 1, purchase_amount = purchase_amount + ?, purchase_tickets = purchase_tickets + ?,
        updated_at = datetime('now','localtime') WHERE id = ?`).run(statusAfter, next, amount || 0, tickets || 0, lead.id);
      // ליד בלי טלפנית — מי שתיעדה את השיחה הופכת לאחראית עליו
      if (!lead.assigned_user_id) db.prepare('UPDATE tm_leads SET assigned_user_id = ? WHERE id = ?').run(req.user.id, lead.id);
    })();
    logLead(req.user, lead, 'תיעוד שיחה', [
      clean(b.spoke_with, 100) ? `דיברה עם: ${clean(b.spoke_with, 100)}` : '',
      statusAfter !== lead.status_id ? `סטטוס: ${showVal('status_id', lead.status_id)} ← ${showVal('status_id', statusAfter)}` : '',
      next ? `לחזור: ${shortDT(next)}` : '',
      amount ? `סכום: ₪${amount}` : '', tickets ? `כרטיסים: ${tickets}` : '',
      summary ? `"${summary.length > 120 ? summary.slice(0, 120) + '…' : summary}"` : '',
    ].filter(Boolean).join(' · '));
    audit(req.user.name, 'tm.call.add', 'tm_leads', lead.id, { status_id: lead.status_id },
      { status_id: statusAfter, spoke_with: b.spoke_with, next_call_at: next, amount, tickets });
    emit();
    res.json({ ok: true, call_id: callId });
  });

  router.delete('/calls/:id', mustLogin, (req, res) => {
    const c = db.prepare('SELECT * FROM tm_calls WHERE id = ?').get(req.params.id);
    if (!c) return res.status(404).json({ error: 'השיחה לא נמצאה' });
    if (!canManage(req) && c.user_id !== req.user.id) return res.status(403).json({ error: 'אפשר למחוק רק שיחה שתיעדת בעצמך' });
    const latest = db.prepare('SELECT MAX(id) m FROM tm_calls WHERE lead_id = ?').get(c.lead_id).m === c.id;
    db.prepare('DELETE FROM tm_calls WHERE id = ?').run(c.id);
    // ביטול השיחה האחרונה מחזיר את הליד למצב שלפניה (סטטוס, מועד חזרה, שיחה אחרונה)
    if (latest) {
      const prev = db.prepare('SELECT next_call_at, created_at FROM tm_calls WHERE lead_id = ? ORDER BY id DESC LIMIT 1').get(c.lead_id);
      db.prepare('UPDATE tm_leads SET status_id = ?, next_call_at = ?, last_call_at = ? WHERE id = ?')
        .run(c.status_before, prev?.next_call_at ?? null, prev?.created_at ?? null, c.lead_id);
    }
    db.prepare(`UPDATE tm_leads SET call_count = MAX(call_count - 1, 0),
      purchase_amount = MAX(purchase_amount - ?, 0), purchase_tickets = MAX(purchase_tickets - ?, 0) WHERE id = ?`)
      .run(c.amount || 0, c.tickets || 0, c.lead_id);
    const cl = db.prepare('SELECT id, name, phone FROM tm_leads WHERE id = ?').get(c.lead_id);
    if (cl) logLead(req.user, cl, 'מחיקת תיעוד שיחה', `שיחה של ${c.user_name || ''} מ-${shortDT(c.created_at)}`);
    audit(req.user.name, 'tm.call.delete', 'tm_calls', c.id, c, null);
    emit();
    res.json({ ok: true });
  });

  // שיוך מרוכז: לטלפנית אחת, או חלוקה שווה בין כמה טלפניות
  router.post('/assign', mustLogin, mustTmManage, (req, res) => {
    const ids = (req.body?.ids || []).map(Number).filter(Boolean);
    const users = (req.body?.user_ids || []).map((x) => (x === null || x === '' ? null : Number(x)));
    const groupId = req.body?.group_id;
    const statusId = req.body?.status_id;
    if (!ids.length) return res.status(400).json({ error: 'לא נבחרו לידים' });
    const getLead = db.prepare('SELECT * FROM tm_leads WHERE id = ?');
    const before = new Map(ids.map((id) => [id, getLead.get(id)]).filter(([, l]) => l));
    db.transaction(() => {
      if (users.length) {
        const st = db.prepare(`UPDATE tm_leads SET assigned_user_id = ?, updated_at = datetime('now','localtime') WHERE id = ?`);
        ids.forEach((id, i) => st.run(users[i % users.length], id));
      }
      if (groupId !== undefined) {
        const st = db.prepare(`UPDATE tm_leads SET group_id = ?, updated_at = datetime('now','localtime') WHERE id = ?`);
        ids.forEach((id) => st.run(groupId ? Number(groupId) : null, id));
      }
      if (statusId) {
        const st = db.prepare(`UPDATE tm_leads SET status_id = ?, updated_at = datetime('now','localtime') WHERE id = ?`);
        ids.forEach((id) => st.run(Number(statusId), id));
      }
      for (const [id, old] of before) {
        const now = getLead.get(id);
        const changed = diffText(old, { assigned_user_id: now.assigned_user_id, group_id: now.group_id, status_id: now.status_id });
        if (changed) logLead(req.user, now, 'שינוי מרוכז', changed);
      }
    })();
    audit(req.user.name, 'tm.assign', 'tm_leads', ids.join(',').slice(0, 300), null, { count: ids.length, users, groupId, statusId });
    emit();
    res.json({ ok: true, count: ids.length });
  });

  router.post('/delete-many', mustLogin, mustTmManage, (req, res) => {
    const ids = (req.body?.ids || []).map(Number).filter(Boolean);
    db.transaction(() => {
      for (const id of ids) {
        const l = db.prepare('SELECT name, phone FROM tm_leads WHERE id = ?').get(id);
        detachLead(id);
        if (l) histIns.run(null, l.name || l.phone, req.user.id, req.user.name, 'מחיקת ליד', [l.name, l.phone].filter(Boolean).join(' · '));
        db.prepare('DELETE FROM tm_calls WHERE lead_id = ?').run(id);
        db.prepare('DELETE FROM tm_leads WHERE id = ?').run(id);
      }
    })();
    audit(req.user.name, 'tm.lead.delete_many', 'tm_leads', null, null, { count: ids.length });
    emit();
    res.json({ ok: true, count: ids.length });
  });

  // שלב 1 בייבוא: קריאת הקובץ והחזרת הכותרות + ניחוש מיפוי, בלי לשמור כלום
  router.post('/import/preview', mustLogin, mustSec('import'), (req, res) => {
    let parsed;
    try { parsed = parseSheet(req.body?.data || ''); }
    catch { return res.status(400).json({ error: 'לא ניתן לקרוא את הקובץ — יש להעלות אקסל (xlsx/xls/csv) תקין' }); }
    if (!parsed.rows.length) return res.status(400).json({ error: 'הקובץ ריק או שאין בו שורת כותרות' });
    res.json({ headers: parsed.headers, sample: parsed.rows.slice(0, 5), total: parsed.rows.length, mapping: guessMapping(parsed.headers) });
  });

  // שלב 2: שמירה. כפילות מזוהה לפי טלפון — ליד קיים לא נדרס, רק שדות ריקים בו מתמלאים.
  router.post('/import/commit', mustLogin, mustSec('import'), (req, res) => {
    let parsed;
    try { parsed = parseSheet(req.body?.data || ''); }
    catch { return res.status(400).json({ error: 'לא ניתן לקרוא את הקובץ' }); }
    const mapping = req.body?.mapping || {};
    if (!mapping.phone && !mapping.name) return res.status(400).json({ error: 'יש לבחור לפחות עמודת שם או עמודת טלפון' });
    const defaultGroup = req.body?.group_id ? Number(req.body.group_id) : null;
    const assignees = (req.body?.user_ids || []).map(Number).filter(Boolean);
    const groups = db.prepare('SELECT id, name FROM tm_groups').all();
    const mappedHeaders = new Set(Object.values(mapping).filter(Boolean));
    const statusId = defaultStatusId();
    const get = (row, key) => (mapping[key] ? row[mapping[key]] : '');

    let added = 0, updated = 0, skipped = 0, unknownGroup = 0;
    const unknownGroupNames = new Set();
    const imp = db.prepare('INSERT INTO tm_imports(filename, by_user) VALUES (?,?)').run(clean(req.body?.filename, 200), req.user.name);
    const importId = imp.lastInsertRowid;
    const fname = clean(req.body?.filename, 200) || 'אקסל';
    const seenInFile = new Set();

    db.transaction(() => {
      for (const row of parsed.rows) {
        // שם פרטי + שם משפחה מעמודות נפרדות מתחברים לשם מלא
        const name = clean([get(row, 'name'), get(row, 'last_name')].map((v) => String(v ?? '').trim()).filter(Boolean).join(' '), 200);
        const phone = clean(get(row, 'phone'), 40);
        const pn = normPhone(phone);
        if (!name && !pn) { skipped++; continue; }
        if (pn && seenInFile.has(pn)) { skipped++; continue; }
        if (pn) seenInFile.add(pn);

        let groupId = defaultGroup;
        const gRaw = get(row, 'group');
        if (String(gRaw ?? '').trim()) {
          const g = matchGroup(gRaw, groups);
          if (g) groupId = g; else { unknownGroup++; unknownGroupNames.add(String(gRaw).trim()); }
        }
        const extra = {};
        for (const [k, v] of Object.entries(row)) {
          if (!mappedHeaders.has(k) && String(v ?? '').trim() && !k.startsWith('__EMPTY')) extra[k.trim()] = String(v).trim();
        }
        const vals = {
          name, phone, phone_norm: pn || null, phone2: clean(get(row, 'phone2'), 40), email: clean(get(row, 'email'), 200),
          city: clean(get(row, 'city'), 100), address: clean(get(row, 'address'), 300), notes: clean(get(row, 'notes'), 4000),
        };
        const existing = pn ? db.prepare('SELECT * FROM tm_leads WHERE phone_norm = ?').get(pn) : null;
        if (existing) {
          const fill = {};
          for (const [k, v] of Object.entries(vals)) if (v && !existing[k]) fill[k] = v;
          if (groupId && !existing.group_id) fill.group_id = groupId;
          if (Object.keys(extra).length) {
            const old = JSON.parse(existing.extra || '{}');
            const merged = { ...extra, ...old };
            if (JSON.stringify(merged) !== JSON.stringify(old)) fill.extra = JSON.stringify(merged);
          }
          if (Object.keys(fill).length) {
            const sets = Object.keys(fill).map((k) => `${k} = @${k}`).join(', ');
            db.prepare(`UPDATE tm_leads SET ${sets}, updated_at = datetime('now','localtime') WHERE id = @id`).run({ ...fill, id: existing.id });
            logLead(req.user, existing, 'השלמה מייבוא', `קובץ: ${fname} · ${Object.keys(fill).map((k) => FIELD_LABEL[k] || 'פרטים נוספים').join(', ')}`);
            updated++;
          } else skipped++;
          continue;
        }
        const assigned = assignees.length ? assignees[added % assignees.length] : null;
        const ins = db.prepare(`INSERT INTO tm_leads(name, phone, phone_norm, phone2, email, city, address, notes, extra, group_id, status_id, assigned_user_id, import_id)
          VALUES (@name,@phone,@phone_norm,@phone2,@email,@city,@address,@notes,@extra,@group_id,@status_id,@assigned,@import_id)`)
          .run({ ...vals, extra: Object.keys(extra).length ? JSON.stringify(extra) : null, group_id: groupId,
            status_id: statusId, assigned, import_id: importId });
        logLead(req.user, { id: ins.lastInsertRowid, name, phone }, 'ליד חדש', `מייבוא הקובץ ${fname}` + (assigned ? ` · שויך ל${showVal('assigned_user_id', assigned)}` : ''));
        added++;
      }
      db.prepare('UPDATE tm_imports SET added=?, updated=?, skipped=? WHERE id=?').run(added, updated, skipped, importId);
    })();
    audit(req.user.name, 'tm.import', 'tm_imports', importId, null, { filename: req.body?.filename, added, updated, skipped, total: parsed.rows.length });
    emit();
    res.json({ added, updated, skipped, total: parsed.rows.length, unknownGroup, unknownGroupNames: [...unknownGroupNames].slice(0, 10) });
  });

  router.get('/imports', mustLogin, mustSec('import'), (req, res) => {
    res.json(db.prepare('SELECT * FROM tm_imports ORDER BY id DESC LIMIT 50').all());
  });

  // ---- חלוקת לידים: מצב כל טלפנית + המאגר הפנוי ----
  // "מאגר" = לידים פתוחים שלא משויכים לאף אחת. כך ליד אף פעם לא אצל שתיים.
  const POOL_WHERE = `l.assigned_user_id IS NULL AND COALESCE(s.is_closed,0) = 0`;
  const groupCond = (g, args) => {
    if (g === 'none') return ' AND l.group_id IS NULL';
    if (g) { args.push(Number(g)); return ' AND l.group_id = ?'; }
    return '';
  };
  router.get('/distribution', mustLogin, mustSec('dist'), (req, res) => {
    const people = telephonists().map((u) => ({
      ...u,
      ...db.prepare(`SELECT COUNT(*) total,
          COALESCE(SUM(CASE WHEN COALESCE(s.is_closed,0) = 0 THEN 1 ELSE 0 END),0) open,
          COALESCE(SUM(CASE WHEN COALESCE(s.is_closed,0) = 0 AND l.call_count = 0 THEN 1 ELSE 0 END),0) untouched,
          COALESCE(SUM(CASE WHEN COALESCE(s.is_closed,0) = 0 AND l.next_call_at IS NOT NULL
                    AND l.next_call_at <= datetime('now','localtime','+1 day','start of day') THEN 1 ELSE 0 END),0) due,
          COALESCE(SUM(CASE WHEN s.is_closed = 1 THEN 1 ELSE 0 END),0) closed
        FROM tm_leads l LEFT JOIN tm_statuses s ON s.id = l.status_id WHERE l.assigned_user_id = ?`).get(u.id),
      groups: db.prepare(`SELECT g.name, COUNT(*) c FROM tm_leads l LEFT JOIN tm_groups g ON g.id = l.group_id
        LEFT JOIN tm_statuses s ON s.id = l.status_id
        WHERE l.assigned_user_id = ? AND COALESCE(s.is_closed,0) = 0 GROUP BY l.group_id ORDER BY c DESC`).all(u.id),
    }));
    const pool = db.prepare(`SELECT l.group_id id, g.name, COUNT(*) c FROM tm_leads l
      LEFT JOIN tm_groups g ON g.id = l.group_id LEFT JOIN tm_statuses s ON s.id = l.status_id
      WHERE ${POOL_WHERE}${req.query.fresh === '1' ? ' AND l.call_count = 0' : ''} GROUP BY l.group_id ORDER BY c DESC`).all();
    res.json({ people, pool, poolTotal: pool.reduce((a, p) => a + p.c, 0) });
  });

  // חלוקה לפי כמות: לכל טלפנית כמה לידים ומאיזו קבוצה. נלקחים מהמאגר לפי סדר הייבוא.
  router.post('/distribute', mustLogin, mustSec('dist'), (req, res) => {
    const alloc = (req.body?.allocations || [])
      .map((a) => ({ user_id: Number(a.user_id), count: Math.max(0, Math.floor(Number(a.count) || 0)), group: a.group ?? '' }))
      .filter((a) => a.user_id && a.count > 0);
    if (!alloc.length) return res.status(400).json({ error: 'לא נבחרה כמות לאף טלפנית' });
    const valid = new Set(telephonists().map((u) => u.id));
    if (alloc.some((a) => !valid.has(a.user_id))) return res.status(400).json({ error: 'טלפנית לא מוכרת' });
    const fresh = req.body?.only_untouched !== false;
    const result = [];
    db.transaction(() => {
      for (const a of alloc) {
        const args = [];
        const sql = `SELECT l.* FROM tm_leads l LEFT JOIN tm_statuses s ON s.id = l.status_id
          WHERE ${POOL_WHERE}${fresh ? ' AND l.call_count = 0' : ''}${groupCond(a.group, args)} ORDER BY l.id LIMIT ?`;
        const leads = db.prepare(sql).all(...args, a.count);
        const upd = db.prepare(`UPDATE tm_leads SET assigned_user_id = ?, updated_at = datetime('now','localtime') WHERE id = ?`);
        const who = showVal('assigned_user_id', a.user_id);
        for (const l of leads) { upd.run(a.user_id, l.id); logLead(req.user, l, 'חלוקת לידים', `טלפנית אחראית: — ← ${who}`); }
        result.push({ user_id: a.user_id, name: who, asked: a.count, got: leads.length });
      }
    })();
    audit(req.user.name, 'tm.distribute', 'tm_leads', null, null, { result });
    emit();
    res.json({ result });
  });

  // העברה: לידים פתוחים של טלפנית אחת — חזרה למאגר או לטלפנית אחרת
  router.post('/transfer', mustLogin, mustSec('dist'), (req, res) => {
    const from = Number(req.body?.from_user_id);
    const to = req.body?.to_user_id ? Number(req.body.to_user_id) : null;
    const scope = req.body?.scope === 'open' ? 'open' : 'untouched';
    const count = req.body?.count ? Math.max(0, Math.floor(Number(req.body.count))) : null;
    if (!from) return res.status(400).json({ error: 'לא נבחרה טלפנית' });
    if (to === from) return res.status(400).json({ error: 'אי אפשר להעביר לאותה טלפנית' });
    if (to && !telephonists().some((u) => u.id === to)) return res.status(400).json({ error: 'טלפנית לא מוכרת' });
    const args = [from];
    const leads = db.prepare(`SELECT l.* FROM tm_leads l LEFT JOIN tm_statuses s ON s.id = l.status_id
      WHERE l.assigned_user_id = ? AND COALESCE(s.is_closed,0) = 0${scope === 'untouched' ? ' AND l.call_count = 0' : ''}
      ${groupCond(req.body?.group ?? '', args)} ORDER BY l.id DESC ${count ? 'LIMIT ' + count : ''}`).all(...args);
    const fromName = showVal('assigned_user_id', from);
    const toName = to ? showVal('assigned_user_id', to) : 'המאגר (לא משויך)';
    db.transaction(() => {
      const upd = db.prepare(`UPDATE tm_leads SET assigned_user_id = ?, updated_at = datetime('now','localtime') WHERE id = ?`);
      for (const l of leads) { upd.run(to, l.id); logLead(req.user, l, 'העברת לידים', `טלפנית אחראית: ${fromName} ← ${to ? toName : '—'}`); }
    })();
    audit(req.user.name, 'tm.transfer', 'tm_leads', null, null, { from, to, scope, moved: leads.length });
    emit();
    res.json({ moved: leads.length, from: fromName, to: toName });
  });

  // סיכום לפי טלפנית — כמה לידים, כמה שיחות, כמה נסגרו
  const summaryRows = () => {
    const tIds = new Set(telephonists().map((u) => u.id));
    return db.prepare(`SELECT u.id, u.name,
        (SELECT COUNT(*) FROM tm_leads l WHERE l.assigned_user_id = u.id) AS leads,
        (SELECT COUNT(*) FROM tm_leads l LEFT JOIN tm_statuses s ON s.id = l.status_id
           WHERE l.assigned_user_id = u.id AND l.call_count = 0) AS untouched,
        (SELECT COUNT(*) FROM tm_calls c WHERE c.user_id = u.id) AS calls,
        (SELECT COUNT(*) FROM tm_calls c WHERE c.user_id = u.id AND date(c.created_at) = date('now','localtime')) AS calls_today,
        (SELECT COUNT(*) FROM tm_leads l JOIN tm_statuses s ON s.id = l.status_id
           WHERE l.assigned_user_id = u.id AND s.is_closed = 1) AS closed,
        (SELECT COUNT(DISTINCT c.lead_id) FROM tm_calls c WHERE c.user_id = u.id AND (c.amount > 0 OR c.tickets > 0)) AS buyers,
        (SELECT COALESCE(SUM(c.amount),0) FROM tm_calls c WHERE c.user_id = u.id) AS amount,
        (SELECT COALESCE(SUM(c.tickets),0) FROM tm_calls c WHERE c.user_id = u.id) AS tickets,
        p.email, COALESCE(p.remind, 1) AS remind
      FROM users u LEFT JOIN tm_prefs p ON p.user_id = u.id WHERE u.active = 1 ORDER BY u.name`).all()
      .filter((r) => r.leads || r.calls || tIds.has(r.id));
  };
  router.get('/summary.xlsx', mustLogin, mustSec('summary'), (req, res) => {
    const rows = summaryRows();
    const data = rows.map((r) => ({
      'טלפנית': r.name, 'לידים אצלה': r.leads, 'עוד לא דיברה איתם': r.untouched, 'שיחות': r.calls, 'שיחות היום': r.calls_today,
      'לידים שנסגרו': r.closed, 'תרמו': r.buyers, 'סכום (₪)': Math.round(r.amount), 'כרטיסים': r.tickets,
    }));
    if (data.length) {
      const sum = (k) => data.reduce((a, r) => a + (Number(r[k]) || 0), 0);
      data.push({ 'טלפנית': 'סה"כ', ...Object.fromEntries(Object.keys(data[0]).slice(1).map((k) => [k, sum(k)])) });
    }
    sendXlsx(res, 'סיכום לפי טלפנית', data, 'סיכום לפי טלפנית');
  });
  router.get('/summary', mustLogin, mustSec('summary'), (req, res) => {
    const rows = summaryRows();
    const byStatus = db.prepare(`SELECT s.id, s.name, s.color, COUNT(l.id) c FROM tm_statuses s
      LEFT JOIN tm_leads l ON l.status_id = s.id GROUP BY s.id ORDER BY s.sort, s.id`).all();
    const byGroup = db.prepare(`SELECT g.id, g.name, COUNT(l.id) c FROM tm_groups g
      LEFT JOIN tm_leads l ON l.group_id = g.id GROUP BY g.id ORDER BY g.sort, g.id`).all();
    const unassigned = db.prepare('SELECT COUNT(*) c FROM tm_leads WHERE assigned_user_id IS NULL').get().c;
    const totals = db.prepare(`SELECT COALESCE(SUM(amount),0) amount, COALESCE(SUM(tickets),0) tickets,
      COUNT(DISTINCT CASE WHEN amount > 0 OR tickets > 0 THEN lead_id END) buyers FROM tm_calls`).get();
    res.json({ rows, byStatus, byGroup, unassigned, totals,
      reminder: { on: getSetting('tm_reminder_on') === '1', hour: Number(getSetting('tm_reminder_hour') || 8),
        mailReady: mailReady(), last: getSetting('tm_reminder_last') } });
  });

  // ייצוא בדיוק של מה שמסונן כרגע
  router.get('/export.xlsx', mustLogin, (req, res) => {
    const { base, args } = filtered(req);
    let where = base;
    const a2 = [...args];
    if (req.query.status) { where += (where ? ' AND ' : ' WHERE ') + 'l.status_id = ?'; a2.push(Number(req.query.status)); }
    const rows = db.prepare(`${LEAD_SELECT} ${where} ORDER BY l.id`).all(...a2);
    const lastCall = db.prepare('SELECT summary, spoke_with, user_name, created_at FROM tm_calls WHERE lead_id = ? ORDER BY id DESC LIMIT 1');
    const extraKeys = [...new Set(rows.flatMap((r) => Object.keys(JSON.parse(r.extra || '{}'))))];
    const data = rows.map((r) => {
      const c = lastCall.get(r.id) || {};
      const ex = JSON.parse(r.extra || '{}');
      const o = {
        'שם': r.name || '', 'טלפון': r.phone || '', 'טלפון נוסף': r.phone2 || '', 'מייל': r.email || '',
        'עיר': r.city || '', 'כתובת': r.address || '', 'קבוצה': r.group_name || '', 'סטטוס': r.status_name || '',
        'טלפנית': r.assigned_name || '', 'סכום רכישה': r.purchase_amount || '', 'כרטיסים': r.purchase_tickets || '',
        'מספר שיחות': r.call_count, 'שיחה אחרונה': r.last_call_at ? shortDT(r.last_call_at) : '',
        'מי דיברה בשיחה האחרונה': c.spoke_with || '', 'מה נאמר בשיחה האחרונה': c.summary || '',
        'לחזור בתאריך': r.next_call_at ? shortDT(r.next_call_at) : '', 'הערות': r.notes || '',
        'עודכן לאחרונה ע"י': r.updated_by_name || '', 'עודכן בתאריך': r.updated_at ? shortDT(r.updated_at) : '',
      };
      for (const k of extraKeys) o[k] = ex[k] || '';
      return o;
    });
    sendXlsx(res, 'לידים', data, 'לידים טלפנות');
  });

  // יומן שינויים — ניהול בלבד. אותו סינון משמש לטבלה, לאקסל ול-PDF
  function historyRows(req) {
    const w = [], a = [];
    if (req.query.user) { w.push('h.user_name = ?'); a.push(String(req.query.user)); }
    if (req.query.from) { w.push('h.at >= ?'); a.push(String(req.query.from)); }
    if (req.query.to) { w.push("h.at < date(?, '+1 day')"); a.push(String(req.query.to)); }
    if (req.query.action) { w.push('h.action = ?'); a.push(String(req.query.action)); }
    if (req.query.q) { w.push('(h.lead_name LIKE ? OR h.details LIKE ?)'); a.push(`%${req.query.q}%`, `%${req.query.q}%`); }
    return db.prepare(`SELECT h.*, l.phone FROM tm_history h LEFT JOIN tm_leads l ON l.id = h.lead_id
      ${w.length ? 'WHERE ' + w.join(' AND ') : ''} ORDER BY h.id DESC LIMIT 5000`).all(...a);
  }
  router.get('/history', mustLogin, mustSec('log'), (req, res) => {
    res.json({
      rows: historyRows(req),
      users: db.prepare('SELECT DISTINCT user_name FROM tm_history WHERE user_name IS NOT NULL ORDER BY user_name').all().map((r) => r.user_name),
      actions: db.prepare('SELECT DISTINCT action FROM tm_history ORDER BY action').all().map((r) => r.action),
    });
  });
  router.get('/history.xlsx', mustLogin, mustSec('log'), (req, res) => {
    const data = historyRows(req).map((h) => ({
      'תאריך ושעה': shortDT(h.at), 'מי עשתה': h.user_name || '', 'פעולה': h.action, 'ליד': h.lead_name || '',
      'טלפון': h.phone || '', 'מה השתנה': h.details || '',
    }));
    sendXlsx(res, 'יומן שינויים', data, 'יומן שינויים טלפנות');
  });

  // ---- ניהול רשימות: קבוצות וסטטוסים ----
  for (const [path, table, label] of [['groups', 'tm_groups', 'קבוצה'], ['statuses', 'tm_statuses', 'סטטוס']]) {
    router.post(`/${path}`, mustLogin, mustSec('settings'), (req, res) => {
      const name = clean(req.body?.name, 60);
      if (!name) return res.status(400).json({ error: `יש להזין שם ${label}` });
      if (db.prepare(`SELECT 1 FROM ${table} WHERE name = ?`).get(name)) return res.status(409).json({ error: `${label} בשם הזה כבר קיים/ת` });
      const sort = (db.prepare(`SELECT MAX(sort) m FROM ${table}`).get().m ?? 0) + 1;
      const r = table === 'tm_statuses'
        ? db.prepare('INSERT INTO tm_statuses(name, color, sort, is_closed, is_purchase) VALUES (?,?,?,?,?)').run(name, clean(req.body?.color, 9) || '#6b7a90', sort, req.body?.is_closed ? 1 : 0, req.body?.is_purchase ? 1 : 0)
        : db.prepare('INSERT INTO tm_groups(name, sort) VALUES (?,?)').run(name, sort);
      audit(req.user.name, `tm.${path}.create`, table, r.lastInsertRowid, null, { name });
      emit();
      res.json({ id: r.lastInsertRowid });
    });
    router.patch(`/${path}/:id`, mustLogin, mustSec('settings'), (req, res) => {
      const row = db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(req.params.id);
      if (!row) return res.status(404).json({ error: `${label} לא נמצא/ה` });
      const b = req.body || {};
      const upd = {};
      if (b.name !== undefined) {
        const n = clean(b.name, 60);
        if (!n) return res.status(400).json({ error: 'השם לא יכול להיות ריק' });
        if (db.prepare(`SELECT 1 FROM ${table} WHERE name = ? AND id != ?`).get(n, row.id)) return res.status(409).json({ error: 'השם כבר קיים' });
        upd.name = n;
      }
      if (b.active !== undefined) upd.active = b.active ? 1 : 0;
      if (b.sort !== undefined) upd.sort = Number(b.sort) || 0;
      if (table === 'tm_statuses') {
        if (b.color !== undefined) upd.color = clean(b.color, 9) || '#6b7a90';
        if (b.is_closed !== undefined) upd.is_closed = b.is_closed ? 1 : 0;
        if (b.is_purchase !== undefined) upd.is_purchase = b.is_purchase ? 1 : 0;
      }
      if (!Object.keys(upd).length) return res.json({ ok: true });
      db.prepare(`UPDATE ${table} SET ${Object.keys(upd).map((k) => `${k}=@${k}`).join(', ')} WHERE id=@id`).run({ ...upd, id: row.id });
      audit(req.user.name, `tm.${path}.update`, table, row.id, row, upd);
      emit();
      res.json({ ok: true });
    });
  }

  // ---- תסריט שיחה ----
  router.put('/script', mustLogin, mustTmManage, (req, res) => {
    const opening = String(req.body?.opening ?? '').slice(0, 8000);
    const objections = (Array.isArray(req.body?.objections) ? req.body.objections : [])
      .map((o) => ({ q: String(o?.q ?? '').trim().slice(0, 300), a: String(o?.a ?? '').trim().slice(0, 2000) }))
      .filter((o) => o.q || o.a).slice(0, 40);
    const before = readScript();
    setSetting('tm_script_opening', opening);
    setSetting('tm_script_objections', JSON.stringify(objections));
    audit(req.user.name, 'tm.script.update', 'settings', 'tm_script', before, { opening, objections });
    res.json({ ok: true, script: readScript() });
  });

  // ---- תזכורת בוקר ----
  router.put('/prefs/:userId', mustLogin, mustSec('summary'), (req, res) => {
    const uid = Number(req.params.userId);
    if (!db.prepare('SELECT 1 FROM users WHERE id = ?').get(uid)) return res.status(404).json({ error: 'המשתמשת לא נמצאה' });
    const email = clean(req.body?.email, 200);
    if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ error: 'כתובת המייל לא תקינה' });
    const cur = db.prepare('SELECT * FROM tm_prefs WHERE user_id = ?').get(uid);
    const remind = req.body?.remind !== undefined ? (req.body.remind ? 1 : 0) : (cur?.remind ?? 1);
    const em = req.body?.email !== undefined ? email : (cur?.email ?? null);
    db.prepare(`INSERT INTO tm_prefs(user_id, email, remind) VALUES (?,?,?)
      ON CONFLICT(user_id) DO UPDATE SET email = excluded.email, remind = excluded.remind`).run(uid, em, remind);
    audit(req.user.name, 'tm.prefs.update', 'tm_prefs', uid, cur || null, { email: em, remind });
    res.json({ ok: true });
  });

  router.put('/reminder', mustLogin, mustSec('summary'), (req, res) => {
    if (req.body?.on !== undefined) setSetting('tm_reminder_on', req.body.on ? '1' : '0');
    if (req.body?.hour !== undefined) {
      const h = Math.round(Number(req.body.hour));
      if (!(h >= 5 && h <= 22)) return res.status(400).json({ error: 'שעה בין 5 ל-22' });
      setSetting('tm_reminder_hour', String(h));
    }
    res.json({ ok: true });
  });

  // שליחה עכשיו — לבדיקה. only = מזהה טלפנית אחת (אחרת לכולן)
  router.post('/reminder/send-now', mustLogin, mustSec('summary'), async (req, res) => {
    try { res.json(await sendTmReminders({ only: req.body?.only ? Number(req.body.only) : null, siteUrl: siteUrl(req) })); }
    catch (e) { res.status(500).json({ error: e.message }); }
  });


  // ================= צוות: טלפניות, קודים, קישורי כניסה והרשאות =================
  const isTeamUser = (u) => u && u.role === TEAM_ROLE;
  const teamRow = (u) => {
    const p = db.prepare('SELECT login_token, perms FROM tm_prefs WHERE user_id = ?').get(u.id) || {};
    return { id: u.id, name: u.name, code: u.code, active: !!u.active, perms: permsFor(u),
      link: p.login_token ? `/telemarketing.html#k=${p.login_token}` : '' };
  };
  router.get('/team', mustLogin, mustTmManage, (req, res) => {
    const users = db.prepare('SELECT * FROM users WHERE role = ? ORDER BY active DESC, name').all(TEAM_ROLE);
    // לטלפניות ותיקות עוד אין קישור — נוצר להן אחד בפעם הראשונה שהמסך נפתח
    const giveLink = db.prepare(`INSERT INTO tm_prefs(user_id, login_token) VALUES (?,?)
      ON CONFLICT(user_id) DO UPDATE SET login_token = COALESCE(tm_prefs.login_token, excluded.login_token)`);
    for (const u of users) giveLink.run(u.id, randomBytes(18).toString('base64url'));
    res.json({ rows: users.map(teamRow), defaults: permDefaults(), permList: TM_PERMS, site: siteUrl(req) });
  });
  router.post('/team', mustLogin, mustTmManage, (req, res) => {
    const name = clean(req.body?.name, 80);
    if (!name) return res.status(400).json({ error: 'צריך שם' });
    let code = clean(req.body?.code, 12);
    if (code && !/^\d{4,12}$/.test(code)) return res.status(400).json({ error: 'הקוד צריך להיות ספרות בלבד, 4 עד 12' });
    if (code && db.prepare('SELECT 1 FROM users WHERE code = ?').get(code)) return res.status(409).json({ error: 'הקוד הזה כבר תפוס, בחרי אחר' });
    if (!code) do { code = String(Math.floor(100000 + Math.random() * 900000)); } while (db.prepare('SELECT 1 FROM users WHERE code = ?').get(code));
    const r = db.prepare('INSERT INTO users(name, role, code, active) VALUES (?,?,?,1)').run(name, TEAM_ROLE, code);
    db.prepare(`INSERT INTO tm_prefs(user_id, login_token, perms) VALUES (?,?,?)
      ON CONFLICT(user_id) DO UPDATE SET login_token = excluded.login_token, perms = excluded.perms`)
      .run(r.lastInsertRowid, randomBytes(18).toString('base64url'), JSON.stringify(permDefaults()));
    audit(req.user.name, 'tm.team.create', 'users', r.lastInsertRowid, null, { name, role: TEAM_ROLE });
    res.json({ ok: true, row: teamRow(db.prepare('SELECT * FROM users WHERE id = ?').get(r.lastInsertRowid)) });
  });
  router.patch('/team/:id', mustLogin, mustTmManage, (req, res) => {
    const u = db.prepare('SELECT * FROM users WHERE id = ?').get(Number(req.params.id));
    if (!isTeamUser(u)) return res.status(404).json({ error: 'אפשר לנהל כאן רק טלפניות' });
    const b = req.body || {};
    if (b.name !== undefined) {
      const name = clean(b.name, 80);
      if (!name) return res.status(400).json({ error: 'צריך שם' });
      db.prepare('UPDATE users SET name = ? WHERE id = ?').run(name, u.id);
    }
    if (b.code !== undefined) {
      const code = clean(b.code, 12);
      if (!code || !/^\d{4,12}$/.test(code)) return res.status(400).json({ error: 'הקוד צריך להיות ספרות בלבד, 4 עד 12' });
      if (db.prepare('SELECT 1 FROM users WHERE code = ? AND id != ?').get(code, u.id)) return res.status(409).json({ error: 'הקוד הזה כבר תפוס' });
      db.prepare('UPDATE users SET code = ? WHERE id = ?').run(code, u.id);
    }
    if (b.active !== undefined) db.prepare('UPDATE users SET active = ? WHERE id = ?').run(b.active ? 1 : 0, u.id);
    if (b.perms !== undefined) {
      const cur = permsFor(u);
      for (const [k] of TM_PERMS) if (b.perms[k] !== undefined) cur[k] = !!b.perms[k];
      db.prepare(`INSERT INTO tm_prefs(user_id, perms) VALUES (?,?) ON CONFLICT(user_id) DO UPDATE SET perms = excluded.perms`).run(u.id, JSON.stringify(cur));
    }
    if (b.new_link) db.prepare(`INSERT INTO tm_prefs(user_id, login_token) VALUES (?,?) ON CONFLICT(user_id) DO UPDATE SET login_token = excluded.login_token`)
      .run(u.id, randomBytes(18).toString('base64url'));
    audit(req.user.name, 'tm.team.update', 'users', u.id, { name: u.name, active: u.active }, { ...b, code: b.code ? '***' : undefined });
    res.json({ ok: true, row: teamRow(db.prepare('SELECT * FROM users WHERE id = ?').get(u.id)) });
  });
  // ברירת המחדל לטלפניות חדשות; apply_all = גם להחיל עכשיו על כל הטלפניות
  router.put('/team-defaults', mustLogin, mustTmManage, (req, res) => {
    const d = permDefaults();
    for (const [k] of TM_PERMS) if (req.body?.perms?.[k] !== undefined) d[k] = !!req.body.perms[k];
    setSetting('tm_perm_defaults', JSON.stringify(d));
    if (req.body?.apply_all) {
      const ids = db.prepare('SELECT id FROM users WHERE role = ?').all(TEAM_ROLE).map((x) => x.id);
      const up = db.prepare(`INSERT INTO tm_prefs(user_id, perms) VALUES (?,?) ON CONFLICT(user_id) DO UPDATE SET perms = excluded.perms`);
      for (const id of ids) up.run(id, JSON.stringify(d));
    }
    audit(req.user.name, 'tm.team.defaults', 'settings', 'tm_perm_defaults', null, { d, apply_all: !!req.body?.apply_all });
    res.json({ ok: true, defaults: d });
  });

  // ================= תרומה באשראי, קישור במייל, הודעות מהמנהלת, לוח התקדמות =================

  // הגדרות התרומה: קישור חיצוני של חברת הסליקה + נוסח המייל לתורם
  router.get('/donate-settings', mustLogin, mustSec('donate'), (req, res) => res.json({ ...donateSettings(), mailReady: mailReady(), provider: mailProvider(), from: mailReady() ? mailFrom() : '', mailError: mailSetupError() }));
  router.put('/donate-settings', mustLogin, mustSec('donate'), (req, res) => {
    const b = req.body || {};
    const url = String(b.url ?? '').trim().slice(0, 2000);
    if (url && !/^https:\/\//i.test(url)) return res.status(400).json({ error: 'הקישור צריך להתחיל ב-https://' });
    const before = donateSettings();
    setSetting('tm_donate_url', url);
    setSetting('tm_mail_subject', String(b.subject ?? '').trim().slice(0, 200));
    setSetting('tm_mail_body', String(b.body ?? '').slice(0, 6000));
    setSetting('tm_mail_btn', String(b.btn ?? '').trim().slice(0, 60));
    audit(req.user.name, 'tm.donate.update', 'settings', 'tm_donate', before, donateSettings());
    res.json({ ok: true, ...donateSettings() });
  });

  // הטלפנית לחצה "תרומה באשראי" — נרשם ביומן, הקישור עצמו נפתח אצלה בחלונית
  router.post('/leads/:id/donate-opened', mustLogin, (req, res) => {
    if (!permsFor(req.user).donate) return res.status(403).json({ error: 'אין לך הרשאה לתרומה באשראי' });
    const lead = loadLead(req, res);
    if (!lead) return;
    logLead(req.user, lead, 'פתיחת חלון תרומה', 'נפתח חלון התשלום של חברת הסליקה');
    res.json({ ok: true, url: fillDonate(donateSettings().url, lead, req.user) });
  });

  // שליחת קישור תרומה לתורם במייל, עם קישור אישי שמראה אם פתח ואם לחץ
  router.post('/leads/:id/send-link', mustLogin, async (req, res) => {
    if (!permsFor(req.user).mail) return res.status(403).json({ error: 'אין לך הרשאה לשלוח מייל' });
    const lead = loadLead(req, res);
    if (!lead) return;
    const ds = { ...donateSettings() };
    const withLink = req.body?.with_link !== false;
    if (req.body?.subject !== undefined) ds.subject = String(req.body.subject).slice(0, 200);
    if (req.body?.body !== undefined) ds.body = String(req.body.body).slice(0, 6000);
    if (withLink && !ds.url) return res.status(400).json({ error: 'עוד לא הוגדר קישור תרומה (⚙ עוד ← תרומה ויעדים). אפשר לבטל את "לצרף כפתור לתרומה".' });
    if (!mailReady()) return res.status(400).json({ error: 'המייל של המערכת לא מחובר' });
    const mErr = mailSetupError();
    if (mErr) return res.status(400).json({ error: mErr });
    const email = clean(req.body?.email ?? lead.email, 200);
    if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ error: 'צריך כתובת מייל תקינה של התורם' });
    if (email !== lead.email) {
      db.prepare(`UPDATE tm_leads SET email = ?, updated_at = datetime('now','localtime') WHERE id = ?`).run(email, lead.id);
      logLead(req.user, lead, 'עדכון פרטים', `מייל: ${lead.email || '—'} ← ${email}`);
    }
    const token = randomBytes(12).toString('base64url');
    const base = siteUrl(req);
    try {
      await sendMailTo({ to: email, subject: fillText(ds.subject, lead, req.user) || 'אמא במשמרת', html: donorMailHtml(ds, lead, req.user, withLink ? `${base}/t/${token}` : null, `${base}/t/${token}/o.gif`) });
    } catch (e) { return res.status(500).json({ error: 'המייל לא נשלח: ' + e.message }); }
    db.prepare('INSERT INTO tm_links(token, lead_id, user_id, user_name, email) VALUES (?,?,?,?,?)').run(token, lead.id, req.user.id, req.user.name, email);
    logLead(req.user, { ...lead, email }, withLink ? 'שליחת קישור תרומה' : 'שליחת מייל', `נשלח ל-${email}: "${String(fillText(ds.subject, lead, req.user)).slice(0, 80)}"`);
    emit();
    res.json({ ok: true, links: linksFor(lead.id) });
  });

  // ---- לוח התקדמות + מה שקופץ לטלפנית (הודעות, תורם שפתח קישור). נקרא כל חצי דקה ----
  router.get('/pulse', mustLogin, (req, res) => {
    const me = req.user.id;
    const messages = db.prepare(`SELECT m.id, m.kind, m.body, m.from_name, m.created_at FROM tm_messages m
      LEFT JOIN tm_msg_reads r ON r.message_id = m.id AND r.user_id = ?
      WHERE m.archived = 0 AND (m.target_user_id IS NULL OR m.target_user_id = ?) AND COALESCE(m.from_id,0) != ?
        AND r.read_at IS NULL AND m.created_at >= datetime('now','localtime','-14 day')
      ORDER BY m.id`).all(me, me, me);
    const tasks = db.prepare(`SELECT m.id, m.body, m.from_name, m.created_at, r.read_at FROM tm_messages m
      LEFT JOIN tm_msg_reads r ON r.message_id = m.id AND r.user_id = ?
      WHERE m.archived = 0 AND m.kind = 'task' AND (m.target_user_id IS NULL OR m.target_user_id = ?) AND r.done_at IS NULL
        AND COALESCE(m.from_id,0) != ? ORDER BY m.id`).all(me, me, me);
    const linkEvents = db.prepare(`SELECT k.id, k.lead_id, l.name, k.opened_at, k.clicked_at, k.seen_open, k.seen_click FROM tm_links k
      JOIN tm_leads l ON l.id = k.lead_id
      WHERE k.user_id = ? AND ((k.opened_at IS NOT NULL AND k.seen_open = 0) OR (k.clicked_at IS NOT NULL AND k.seen_click = 0))`).all(me);
    // חזרות שהגיע זמנן (ב-12 השעות האחרונות) — קופצות אצלה בהבהוב
    const due = db.prepare(`SELECT l.id, l.name, l.phone, l.next_call_at FROM tm_leads l LEFT JOIN tm_statuses s ON s.id = l.status_id
      WHERE l.assigned_user_id = ? AND COALESCE(s.is_closed,0) = 0 AND l.next_call_at IS NOT NULL
        AND l.next_call_at <= strftime('%Y-%m-%d %H:%M','now','localtime') AND l.next_call_at >= strftime('%Y-%m-%d %H:%M','now','localtime','-12 hours')
      ORDER BY l.next_call_at LIMIT 10`).all(me);
    res.json({ board: boardFor(me), messages, tasks, linkEvents, due });
  });
  router.post('/pulse/seen-links', mustLogin, (req, res) => {
    const ids = (req.body?.ids || []).map(Number).filter(Boolean).slice(0, 200);
    const up = db.prepare(`UPDATE tm_links SET seen_open = CASE WHEN opened_at IS NOT NULL THEN 1 ELSE seen_open END,
      seen_click = CASE WHEN clicked_at IS NOT NULL THEN 1 ELSE seen_click END WHERE id = ? AND user_id = ?`);
    for (const id of ids) up.run(id, req.user.id);
    res.json({ ok: true });
  });

  // יעדים ללוח ההתקדמות
  router.put('/goals', mustLogin, mustSec('donate'), (req, res) => {
    const n = (v) => Math.max(0, Math.round(Number(v) || 0));
    const b = req.body || {};
    const before = goals();
    for (const k of ['team_amount', 'team_count', 'daily_amount', 'daily_count']) if (b[k] !== undefined) setSetting('tm_goal_' + k, String(n(b[k])));
    audit(req.user.name, 'tm.goals.update', 'settings', 'tm_goals', before, goals());
    res.json({ ok: true, goals: goals() });
  });

  // ---- הודעות ומשימות מהמנהלת ----
  router.get('/messages', mustLogin, mustSec('msgs'), (req, res) => {
    const people = telephonists();
    const rows = db.prepare(`SELECT m.*, u.name AS target_name FROM tm_messages m LEFT JOIN users u ON u.id = m.target_user_id
      WHERE m.archived = 0 ORDER BY m.id DESC LIMIT 100`).all();
    const reads = db.prepare('SELECT user_id, read_at, done_at FROM tm_msg_reads WHERE message_id = ?');
    res.json({ rows: rows.map((m) => {
      const rr = new Map(reads.all(m.id).map((r) => [r.user_id, r]));
      const aud = m.target_user_id ? people.filter((p) => p.id === m.target_user_id) : people;
      const list = (m.target_user_id && !aud.length ? [{ id: m.target_user_id, name: m.target_name }] : aud)
        .map((p) => ({ name: p.name, read_at: rr.get(p.id)?.read_at || null, done_at: rr.get(p.id)?.done_at || null }));
      return { ...m, people: list };
    }), mailReady: mailReady() });
  });
  router.post('/messages', mustLogin, mustSec('msgs'), async (req, res) => {
    const b = req.body || {};
    const body = clean(b.body, 3000);
    if (!body) return res.status(400).json({ error: 'צריך לכתוב את ההודעה' });
    const kind = b.kind === 'task' ? 'task' : 'message';
    const target = b.target_user_id ? Number(b.target_user_id) : null;
    if (target && !db.prepare('SELECT 1 FROM users WHERE id = ? AND active = 1').get(target)) return res.status(400).json({ error: 'הטלפנית לא נמצאה' });
    const r = db.prepare('INSERT INTO tm_messages(kind, body, target_user_id, from_id, from_name) VALUES (?,?,?,?,?)')
      .run(kind, body, target, req.user.id, req.user.name);
    audit(req.user.name, 'tm.message.create', 'tm_messages', r.lastInsertRowid, null, { kind, body, target });
    // גם במייל — רק למי שיש לה כתובת בטבלת הסיכום
    let mailed = 0; const mailErrors = [];
    if (b.email && mailReady()) {
      const to = db.prepare(`SELECT u.id, u.name, p.email FROM tm_prefs p JOIN users u ON u.id = p.user_id
        WHERE u.active = 1 AND p.email IS NOT NULL AND p.email != ''`).all()
        .filter((u) => (target ? u.id === target : telephonists().some((t) => t.id === u.id)));
      for (const u of to) {
        try {
          await sendMailTo({ to: u.email, subject: kind === 'task' ? `משימה חדשה מ${req.user.name}` : `הודעה מ${req.user.name}`,
            html: `<p>שלום ${h(u.name)},</p><p style="white-space:pre-wrap;font-size:16px">${h(body)}</p>
              <p><a href="${h(siteUrl(req))}/telemarketing.html" style="background:#111;color:#fff;padding:10px 22px;border-radius:999px;text-decoration:none;display:inline-block">לכניסה לטלפנות</a></p>` });
          mailed++;
        } catch (e) { mailErrors.push(`${u.name}: ${e.message}`); }
      }
      db.prepare('UPDATE tm_messages SET email_sent = ? WHERE id = ?').run(mailed, r.lastInsertRowid);
    }
    res.json({ ok: true, id: r.lastInsertRowid, mailed, mailErrors });
  });
  router.delete('/messages/:id', mustLogin, mustSec('msgs'), (req, res) => {
    db.prepare('UPDATE tm_messages SET archived = 1 WHERE id = ?').run(Number(req.params.id));
    audit(req.user.name, 'tm.message.archive', 'tm_messages', Number(req.params.id), null, null);
    res.json({ ok: true });
  });
  // קראתי / ביצעתי — כל טלפנית לעצמה
  router.post('/messages/:id/read', mustLogin, (req, res) => {
    const m = db.prepare('SELECT * FROM tm_messages WHERE id = ? AND archived = 0').get(Number(req.params.id));
    if (!m || (m.target_user_id && m.target_user_id !== req.user.id)) return res.status(404).json({ error: 'ההודעה לא נמצאה' });
    db.prepare(`INSERT INTO tm_msg_reads(message_id, user_id, read_at, done_at) VALUES (?, ?, datetime('now','localtime'), ?)
      ON CONFLICT(message_id, user_id) DO UPDATE SET read_at = COALESCE(read_at, excluded.read_at), done_at = COALESCE(excluded.done_at, done_at)`)
      .run(m.id, req.user.id, req.body?.done ? nowSql() : null);
    res.json({ ok: true });
  });

  return router;
}

const siteUrl = (req) => process.env.RENDER_EXTERNAL_URL || (req ? `${req.protocol}://${req.get('host')}` : '');

// מה כל טלפנית צריכה לעשות היום: חזרות שנקבעו עד סוף היום + כמה לידים חדשים מחכים לה
export function remindersFor(userId) {
  const due = db.prepare(`${LEAD_SELECT}
    WHERE l.assigned_user_id = ? AND COALESCE(s.is_closed,0) = 0 AND l.next_call_at IS NOT NULL
      AND l.next_call_at < datetime('now','localtime','+1 day','start of day')
    ORDER BY l.next_call_at LIMIT 200`).all(userId);
  const fresh = db.prepare(`SELECT COUNT(*) c FROM tm_leads l LEFT JOIN tm_statuses s ON s.id = l.status_id
    WHERE l.assigned_user_id = ? AND COALESCE(s.is_closed,0) = 0 AND l.call_count = 0 AND l.next_call_at IS NULL`).get(userId).c;
  const lastCall = db.prepare('SELECT summary FROM tm_calls WHERE lead_id = ? ORDER BY id DESC LIMIT 1');
  return { due: due.map((l) => ({ ...l, last_summary: lastCall.get(l.id)?.summary || '' })), fresh };
}

const h = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

export function reminderHtml(name, { due, fresh }, url) {
  const n = new Date();
  const today = `${n.getFullYear()}-${String(n.getMonth() + 1).padStart(2, '0')}-${String(n.getDate()).padStart(2, '0')}`;
  const rows = due.map((l) => {
    const d = String(l.next_call_at);
    const when = d.slice(0, 10) < today ? `באיחור (${d.slice(8, 10)}/${d.slice(5, 7)})` : d.slice(11, 16);
    return `<tr><td style="padding:6px 10px;border-bottom:1px solid #eee">${h(when)}</td>
      <td style="padding:6px 10px;border-bottom:1px solid #eee"><b>${h(l.name || '')}</b></td>
      <td style="padding:6px 10px;border-bottom:1px solid #eee;direction:ltr;text-align:right">${h(l.phone || '')}</td>
      <td style="padding:6px 10px;border-bottom:1px solid #eee;color:#666">${h(l.last_summary.slice(0, 120))}</td></tr>`;
  }).join('');
  return `<div dir="rtl" style="font-family:Arial,sans-serif;font-size:15px;color:#222">
    <p>בוקר טוב ${h(name)},</p>
    ${due.length ? `<p>${due.length === 1 ? 'היום צריך לחזור <b>לליד אחד</b>:' : `היום צריך לחזור ל-<b>${due.length}</b> לידים:`}</p>
      <table style="border-collapse:collapse;font-size:14px">${rows}</table>` : '<p>אין היום חזרות מתוכננות.</p>'}
    ${fresh ? `<p>${fresh === 1 ? 'ועוד <b>ליד חדש אחד</b> מחכה' : `ועוד <b>${fresh}</b> לידים חדשים מחכים`} לשיחה ראשונה.</p>` : ''}
    ${url ? `<p><a href="${h(url)}/telemarketing.html" style="background:#111;color:#fff;padding:10px 22px;border-radius:999px;text-decoration:none;display:inline-block">לכניסה לטלפנות</a></p>` : ''}
    <p style="color:#888;font-size:12px">אמא במשמרת · טלפנות מכירה סינית</p></div>`;
}

export async function sendTmReminders({ only = null, siteUrl: url = '' } = {}) {
  if (!mailReady()) throw new Error('המייל לא מחובר — מחברים בלשונית "חיבורים" במערכת');
  const list = db.prepare(`SELECT u.id, u.name, p.email FROM tm_prefs p JOIN users u ON u.id = p.user_id
    WHERE u.active = 1 AND p.email IS NOT NULL AND p.email != '' ${only ? 'AND u.id = ?' : 'AND p.remind = 1'}`).all(...(only ? [only] : []));
  const results = [];
  for (const u of list) {
    const r = remindersFor(u.id);
    // בשליחה האוטומטית לא שולחים מייל ריק; בבדיקה ידנית כן, כדי לראות שהמייל מגיע
    if (!only && !r.due.length && !r.fresh) { results.push({ name: u.name, sent: false, reason: 'אין לה מה לעשות היום' }); continue; }
    try {
      await sendMailTo({ to: u.email, subject: r.due.length ? (r.due.length === 1 ? 'היום: ליד אחד לחזור אליו' : `היום: ${r.due.length} לידים לחזור אליהם`) : 'הלידים שלך לטלפנות', html: reminderHtml(u.name, r, url) });
      results.push({ name: u.name, sent: true, due: r.due.length, fresh: r.fresh });
    } catch (e) { results.push({ name: u.name, sent: false, reason: e.message }); }
  }
  audit('מערכת', 'tm.reminder.send', 'tm_prefs', null, null, { only, results });
  return { results };
}

// בדיקה כל 10 דקות; התאריך האחרון נשמר במסד כדי שהפעלה מחדש של השרת לא תשלח פעמיים
export function scheduleTmReminders() {
  setInterval(() => {
    if (getSetting('tm_reminder_on') !== '1' || !mailReady()) return;
    const now = new Date();
    const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    const hour = Number(getSetting('tm_reminder_hour') || 8);
    if (now.getHours() < hour || getSetting('tm_reminder_last') === today) return;
    if (now.getHours() >= hour + 4) return; // אם השרת היה למטה בשעת השליחה — לא שולחים באיחור של חצי יום
    setSetting('tm_reminder_last', today);
    sendTmReminders({ siteUrl: process.env.RENDER_EXTERNAL_URL || '' }).catch((e) => console.error('תזכורת טלפנות נכשלה:', e.message));
  }, 10 * 60 * 1000);
}

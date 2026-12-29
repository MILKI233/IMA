// טלפנות מכירה סינית — לידים מאקסל, כרטיס מעקב שיחות, סטטוס ליד, טלפנית אחראית וקבוצות.
// טלפנית רואה רק את הלידים שמשויכים אליה; מי שיש לה 'telemarketing_manage' רואה הכל,
// מייבאת, משייכת ועורכת את רשימות הקבוצות והסטטוסים.
import express from 'express';
import { read, utils, write } from 'xlsx';
import { db, audit, hasFeature } from './db.js';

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
  { key: 'name', label: 'שם', words: ['שם', 'name'] },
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
  for (const f of [...TM_FIELDS].sort((a, b) => (a.key === 'phone2' ? -1 : b.key === 'phone2' ? 1 : 0))) {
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
      telephonists: canManage(req) ? telephonists() : [],
      fields: TM_FIELDS.map(({ key, label }) => ({ key, label })),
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

  router.get('/leads/:id', mustLogin, (req, res) => {
    const lead = loadLead(req, res);
    if (!lead) return;
    const calls = db.prepare(`SELECT c.*, sb.name AS before_name, sa.name AS after_name, sa.color AS after_color
      FROM tm_calls c LEFT JOIN tm_statuses sb ON sb.id = c.status_before LEFT JOIN tm_statuses sa ON sa.id = c.status_after
      WHERE c.lead_id = ? ORDER BY c.id DESC`).all(lead.id);
    res.json({ lead, calls });
  });

  // עדכון פרטי ליד. טלפנית יכולה לעדכן פרטים, קבוצה, סטטוס ומועד חזרה — לא שיוך לטלפנית אחרת.
  router.patch('/leads/:id', mustLogin, (req, res) => {
    const lead = loadLead(req, res);
    if (!lead) return;
    const b = req.body || {};
    const upd = {};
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
    audit(req.user.name, 'tm.lead.create', 'tm_leads', r.lastInsertRowid, null, { name: b.name, phone: b.phone });
    emit();
    res.json({ id: r.lastInsertRowid });
  });

  router.delete('/leads/:id', mustLogin, mustTmManage, (req, res) => {
    const lead = loadLead(req, res);
    if (!lead) return;
    db.prepare('DELETE FROM tm_calls WHERE lead_id = ?').run(lead.id);
    db.prepare('DELETE FROM tm_leads WHERE id = ?').run(lead.id);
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
    if (!summary && statusAfter === lead.status_id) return res.status(400).json({ error: 'יש לכתוב מה נאמר בשיחה או לעדכן סטטוס' });
    if (statusAfter && !db.prepare('SELECT 1 FROM tm_statuses WHERE id = ?').get(statusAfter))
      return res.status(400).json({ error: 'סטטוס לא קיים' });
    const next = normDT(b.next_call_at);
    db.transaction(() => {
      db.prepare(`INSERT INTO tm_calls(lead_id, user_id, user_name, spoke_with, summary, status_before, status_after, next_call_at)
        VALUES (?,?,?,?,?,?,?,?)`).run(lead.id, req.user.id, req.user.name, clean(b.spoke_with, 100), summary,
        lead.status_id, statusAfter, next);
      db.prepare(`UPDATE tm_leads SET status_id = ?, next_call_at = ?, last_call_at = datetime('now','localtime'),
        call_count = call_count + 1, updated_at = datetime('now','localtime') WHERE id = ?`).run(statusAfter, next, lead.id);
      // ליד בלי טלפנית — מי שתיעדה את השיחה הופכת לאחראית עליו
      if (!lead.assigned_user_id) db.prepare('UPDATE tm_leads SET assigned_user_id = ? WHERE id = ?').run(req.user.id, lead.id);
    })();
    audit(req.user.name, 'tm.call.add', 'tm_leads', lead.id, { status_id: lead.status_id },
      { status_id: statusAfter, spoke_with: b.spoke_with, next_call_at: next });
    emit();
    res.json({ ok: true });
  });

  router.delete('/calls/:id', mustLogin, (req, res) => {
    const c = db.prepare('SELECT * FROM tm_calls WHERE id = ?').get(req.params.id);
    if (!c) return res.status(404).json({ error: 'השיחה לא נמצאה' });
    if (!canManage(req) && c.user_id !== req.user.id) return res.status(403).json({ error: 'אפשר למחוק רק שיחה שתיעדת בעצמך' });
    db.prepare('DELETE FROM tm_calls WHERE id = ?').run(c.id);
    db.prepare('UPDATE tm_leads SET call_count = MAX(call_count - 1, 0) WHERE id = ?').run(c.lead_id);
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
    })();
    audit(req.user.name, 'tm.assign', 'tm_leads', ids.join(',').slice(0, 300), null, { count: ids.length, users, groupId, statusId });
    emit();
    res.json({ ok: true, count: ids.length });
  });

  router.post('/delete-many', mustLogin, mustTmManage, (req, res) => {
    const ids = (req.body?.ids || []).map(Number).filter(Boolean);
    db.transaction(() => {
      for (const id of ids) {
        db.prepare('DELETE FROM tm_calls WHERE lead_id = ?').run(id);
        db.prepare('DELETE FROM tm_leads WHERE id = ?').run(id);
      }
    })();
    audit(req.user.name, 'tm.lead.delete_many', 'tm_leads', null, null, { count: ids.length });
    emit();
    res.json({ ok: true, count: ids.length });
  });

  // שלב 1 בייבוא: קריאת הקובץ והחזרת הכותרות + ניחוש מיפוי, בלי לשמור כלום
  router.post('/import/preview', mustLogin, mustTmManage, (req, res) => {
    let parsed;
    try { parsed = parseSheet(req.body?.data || ''); }
    catch { return res.status(400).json({ error: 'לא ניתן לקרוא את הקובץ — יש להעלות אקסל (xlsx/xls/csv) תקין' }); }
    if (!parsed.rows.length) return res.status(400).json({ error: 'הקובץ ריק או שאין בו שורת כותרות' });
    res.json({ headers: parsed.headers, sample: parsed.rows.slice(0, 5), total: parsed.rows.length, mapping: guessMapping(parsed.headers) });
  });

  // שלב 2: שמירה. כפילות מזוהה לפי טלפון — ליד קיים לא נדרס, רק שדות ריקים בו מתמלאים.
  router.post('/import/commit', mustLogin, mustTmManage, (req, res) => {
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
    const seenInFile = new Set();

    db.transaction(() => {
      for (const row of parsed.rows) {
        const name = clean(get(row, 'name'), 200);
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
            updated++;
          } else skipped++;
          continue;
        }
        const assigned = assignees.length ? assignees[added % assignees.length] : null;
        db.prepare(`INSERT INTO tm_leads(name, phone, phone_norm, phone2, email, city, address, notes, extra, group_id, status_id, assigned_user_id, import_id)
          VALUES (@name,@phone,@phone_norm,@phone2,@email,@city,@address,@notes,@extra,@group_id,@status_id,@assigned,@import_id)`)
          .run({ ...vals, extra: Object.keys(extra).length ? JSON.stringify(extra) : null, group_id: groupId,
            status_id: statusId, assigned, import_id: importId });
        added++;
      }
      db.prepare('UPDATE tm_imports SET added=?, updated=?, skipped=? WHERE id=?').run(added, updated, skipped, importId);
    })();
    audit(req.user.name, 'tm.import', 'tm_imports', importId, null, { filename: req.body?.filename, added, updated, skipped, total: parsed.rows.length });
    emit();
    res.json({ added, updated, skipped, total: parsed.rows.length, unknownGroup, unknownGroupNames: [...unknownGroupNames].slice(0, 10) });
  });

  router.get('/imports', mustLogin, mustTmManage, (req, res) => {
    res.json(db.prepare('SELECT * FROM tm_imports ORDER BY id DESC LIMIT 50').all());
  });

  // סיכום לפי טלפנית — כמה לידים, כמה שיחות, כמה נסגרו
  router.get('/summary', mustLogin, mustTmManage, (req, res) => {
    const tIds = new Set(telephonists().map((u) => u.id));
    const rows = db.prepare(`SELECT u.id, u.name,
        (SELECT COUNT(*) FROM tm_leads l WHERE l.assigned_user_id = u.id) AS leads,
        (SELECT COUNT(*) FROM tm_leads l LEFT JOIN tm_statuses s ON s.id = l.status_id
           WHERE l.assigned_user_id = u.id AND l.call_count = 0) AS untouched,
        (SELECT COUNT(*) FROM tm_calls c WHERE c.user_id = u.id) AS calls,
        (SELECT COUNT(*) FROM tm_calls c WHERE c.user_id = u.id AND date(c.created_at) = date('now','localtime')) AS calls_today,
        (SELECT COUNT(*) FROM tm_leads l JOIN tm_statuses s ON s.id = l.status_id
           WHERE l.assigned_user_id = u.id AND s.is_closed = 1) AS closed
      FROM users u WHERE u.active = 1 ORDER BY u.name`).all()
      .filter((r) => r.leads || r.calls || tIds.has(r.id));
    const byStatus = db.prepare(`SELECT s.id, s.name, s.color, COUNT(l.id) c FROM tm_statuses s
      LEFT JOIN tm_leads l ON l.status_id = s.id GROUP BY s.id ORDER BY s.sort, s.id`).all();
    const byGroup = db.prepare(`SELECT g.id, g.name, COUNT(l.id) c FROM tm_groups g
      LEFT JOIN tm_leads l ON l.group_id = g.id GROUP BY g.id ORDER BY g.sort, g.id`).all();
    const unassigned = db.prepare('SELECT COUNT(*) c FROM tm_leads WHERE assigned_user_id IS NULL').get().c;
    res.json({ rows, byStatus, byGroup, unassigned });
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
        'טלפנית': r.assigned_name || '', 'מספר שיחות': r.call_count, 'שיחה אחרונה': r.last_call_at || '',
        'מי דיברה בשיחה האחרונה': c.spoke_with || '', 'מה נאמר בשיחה האחרונה': c.summary || '',
        'לחזור בתאריך': r.next_call_at || '', 'הערות': r.notes || '',
      };
      for (const k of extraKeys) o[k] = ex[k] || '';
      return o;
    });
    const wb = utils.book_new();
    const ws = utils.json_to_sheet(data);
    ws['!cols'] = Object.keys(data[0] || { a: 1 }).map(() => ({ wch: 18 }));
    wb.Workbook = { Views: [{ RTL: true }] };
    utils.book_append_sheet(wb, ws, 'לידים');
    const buf = write(wb, { type: 'buffer', bookType: 'xlsx' });
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename=leads.xlsx; filename*=UTF-8''${encodeURIComponent('לידים טלפנות.xlsx')}`);
    res.send(buf);
  });

  // ---- ניהול רשימות: קבוצות וסטטוסים ----
  for (const [path, table, label] of [['groups', 'tm_groups', 'קבוצה'], ['statuses', 'tm_statuses', 'סטטוס']]) {
    router.post(`/${path}`, mustLogin, mustTmManage, (req, res) => {
      const name = clean(req.body?.name, 60);
      if (!name) return res.status(400).json({ error: `יש להזין שם ${label}` });
      if (db.prepare(`SELECT 1 FROM ${table} WHERE name = ?`).get(name)) return res.status(409).json({ error: `${label} בשם הזה כבר קיים/ת` });
      const sort = (db.prepare(`SELECT MAX(sort) m FROM ${table}`).get().m ?? 0) + 1;
      const r = table === 'tm_statuses'
        ? db.prepare('INSERT INTO tm_statuses(name, color, sort, is_closed) VALUES (?,?,?,?)').run(name, clean(req.body?.color, 9) || '#6b7a90', sort, req.body?.is_closed ? 1 : 0)
        : db.prepare('INSERT INTO tm_groups(name, sort) VALUES (?,?)').run(name, sort);
      audit(req.user.name, `tm.${path}.create`, table, r.lastInsertRowid, null, { name });
      emit();
      res.json({ id: r.lastInsertRowid });
    });
    router.patch(`/${path}/:id`, mustLogin, mustTmManage, (req, res) => {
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
      }
      if (!Object.keys(upd).length) return res.json({ ok: true });
      db.prepare(`UPDATE ${table} SET ${Object.keys(upd).map((k) => `${k}=@${k}`).join(', ')} WHERE id=@id`).run({ ...upd, id: row.id });
      audit(req.user.name, `tm.${path}.update`, table, row.id, row, upd);
      emit();
      res.json({ ok: true });
    });
  }

  return router;
}

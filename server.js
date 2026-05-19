const express = require('express');
const { createClient } = require('@libsql/client');
const path = require('path');
const fs = require('fs');

// Load .env
const envPath = path.join(__dirname, '.env');
if (fs.existsSync(envPath)) {
  fs.readFileSync(envPath, 'utf8').split('\n').forEach(line => {
    const [k, ...v] = line.split('=');
    if (k && v.length) process.env[k.trim()] = v.join('=').trim();
  });
}

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const db = createClient({
  url: process.env.TURSO_URL,
  authToken: process.env.TURSO_TOKEN
});

async function init() {
  await db.executeMultiple(`
    CREATE TABLE IF NOT EXISTS instructors (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT UNIQUE NOT NULL
    );
    CREATE TABLE IF NOT EXISTS class_types (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS pay_rates (
      instructor_id INTEGER NOT NULL,
      class_type_id INTEGER NOT NULL,
      rate REAL NOT NULL,
      PRIMARY KEY(instructor_id, class_type_id)
    );
    CREATE TABLE IF NOT EXISTS schedules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      class_type_id INTEGER NOT NULL,
      instructor_id INTEGER NOT NULL,
      day_of_week INTEGER NOT NULL,
      time_slot TEXT
    );
    CREATE TABLE IF NOT EXISTS class_sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      class_type_id INTEGER NOT NULL,
      instructor_id INTEGER NOT NULL,
      date TEXT NOT NULL,
      students_present INTEGER DEFAULT 0,
      students_absent INTEGER DEFAULT 0,
      status TEXT DEFAULT 'pending',
      paid INTEGER DEFAULT 0,
      rate_override REAL,
      notes TEXT
    );
    CREATE TABLE IF NOT EXISTS payments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      instructor_id INTEGER NOT NULL,
      amount REAL NOT NULL,
      sessions_count INTEGER NOT NULL,
      cleared_at TEXT DEFAULT (datetime('now')),
      note TEXT
    );
  `);

  // Seed if empty
  const { rows } = await db.execute('SELECT COUNT(*) as c FROM instructors');
  if (rows[0].c === 0) {
    for (const n of ['Arun','Shivani','Manvi','Beau','Anchita']) {
      await db.execute({ sql: 'INSERT INTO instructors (name) VALUES (?)', args: [n] });
    }
    for (const n of ['Twinkle Toes','Regular']) {
      await db.execute({ sql: 'INSERT INTO class_types (name) VALUES (?)', args: [n] });
    }
    const rates = [[1,1,40],[1,2,30],[2,2,20],[3,2,20],[4,2,20],[5,2,20]];
    for (const [i,c,r] of rates) {
      await db.execute({ sql: 'INSERT INTO pay_rates VALUES (?,?,?)', args: [i,c,r] });
    }
  }
}

// Helper
const all = async (sql, args=[]) => (await db.execute({ sql, args })).rows;
const one = async (sql, args=[]) => (await db.execute({ sql, args })).rows[0];
const run = async (sql, args=[]) => await db.execute({ sql, args });

// --- API ---
app.get('/api/instructors', async (req, res) => res.json(await all('SELECT * FROM instructors')));
app.post('/api/instructors', async (req, res) => {
  try { const r = await run('INSERT INTO instructors (name) VALUES (?)', [req.body.name]); res.json({ id: Number(r.lastInsertRowid) }); }
  catch(e) { res.status(400).json({ error: 'Exists' }); }
});
app.delete('/api/instructors/:id', async (req, res) => { await run('DELETE FROM instructors WHERE id=?', [req.params.id]); res.json({ok:1}); });

app.get('/api/class-types', async (req, res) => res.json(await all('SELECT * FROM class_types')));
app.post('/api/class-types', async (req, res) => { const r = await run('INSERT INTO class_types (name) VALUES (?)', [req.body.name]); res.json({ id: Number(r.lastInsertRowid) }); });
app.delete('/api/class-types/:id', async (req, res) => { await run('DELETE FROM class_types WHERE id=?', [req.params.id]); res.json({ok:1}); });

app.get('/api/pay-rates', async (req, res) => {
  res.json(await all('SELECT pr.*, i.name as instructor_name, ct.name as class_type_name FROM pay_rates pr JOIN instructors i ON pr.instructor_id=i.id JOIN class_types ct ON pr.class_type_id=ct.id'));
});
app.put('/api/pay-rates', async (req, res) => {
  const {instructor_id, class_type_id, rate} = req.body;
  await run('INSERT OR REPLACE INTO pay_rates VALUES (?,?,?)', [instructor_id, class_type_id, rate]);
  res.json({ok:1});
});
app.delete('/api/pay-rates', async (req, res) => {
  const {instructor_id, class_type_id} = req.body;
  await run('DELETE FROM pay_rates WHERE instructor_id=? AND class_type_id=?', [instructor_id, class_type_id]);
  res.json({ok:1});
});

// Schedules
app.get('/api/schedules', async (req, res) => {
  res.json(await all('SELECT s.*, i.name as instructor_name, ct.name as class_type_name FROM schedules s JOIN instructors i ON s.instructor_id=i.id JOIN class_types ct ON s.class_type_id=ct.id ORDER BY s.day_of_week, s.time_slot'));
});
app.post('/api/schedules', async (req, res) => {
  const {class_type_id, instructor_id, day_of_week, time_slot} = req.body;
  const r = await run('INSERT INTO schedules (class_type_id, instructor_id, day_of_week, time_slot) VALUES (?,?,?,?)', [class_type_id, instructor_id, day_of_week, time_slot||'']);
  res.json({ id: Number(r.lastInsertRowid) });
});
app.delete('/api/schedules/:id', async (req, res) => { await run('DELETE FROM schedules WHERE id=?', [req.params.id]); res.json({ok:1}); });

// Generate today's classes
app.post('/api/generate-today', async (req, res) => {
  const { date } = req.body;
  const d = date || new Date().toISOString().split('T')[0];
  const dow = new Date(d + 'T12:00:00').getDay();
  const existing = await one('SELECT COUNT(*) as c FROM class_sessions WHERE date=?', [d]);
  if (existing.c > 0) return res.json({ generated: 0, message: 'Already generated' });
  const scheds = await all('SELECT * FROM schedules WHERE day_of_week=?', [dow]);
  for (const s of scheds) {
    await run('INSERT INTO class_sessions (class_type_id, instructor_id, date, status) VALUES (?,?,?,?)', [s.class_type_id, s.instructor_id, d, 'pending']);
  }
  res.json({ generated: scheds.length });
});

// Sessions
app.get('/api/sessions', async (req, res) => {
  const {date, from, to, instructor_id} = req.query;
  let sql = `SELECT cs.*, i.name as instructor_name, ct.name as class_type_name, COALESCE(cs.rate_override, pr.rate, 0) as rate
    FROM class_sessions cs JOIN instructors i ON cs.instructor_id=i.id JOIN class_types ct ON cs.class_type_id=ct.id
    LEFT JOIN pay_rates pr ON cs.instructor_id=pr.instructor_id AND cs.class_type_id=pr.class_type_id WHERE 1=1`;
  const p = [];
  if (date) { sql += ' AND cs.date=?'; p.push(date); }
  if (from) { sql += ' AND cs.date>=?'; p.push(from); }
  if (to) { sql += ' AND cs.date<=?'; p.push(to); }
  if (instructor_id) { sql += ' AND cs.instructor_id=?'; p.push(instructor_id); }
  sql += ' ORDER BY cs.date DESC, cs.id';
  res.json(await all(sql, p));
});

app.put('/api/sessions/:id', async (req, res) => {
  const {instructor_id, students_present, students_absent, status, notes, rate_override} = req.body;
  const sets = [], p = [];
  if (instructor_id !== undefined) { sets.push('instructor_id=?'); p.push(instructor_id); }
  if (students_present !== undefined) { sets.push('students_present=?'); p.push(students_present); }
  if (students_absent !== undefined) { sets.push('students_absent=?'); p.push(students_absent); }
  if (status !== undefined) { sets.push('status=?'); p.push(status); }
  if (notes !== undefined) { sets.push('notes=?'); p.push(notes); }
  if (rate_override !== undefined) { sets.push('rate_override=?'); p.push(rate_override === null ? null : rate_override); }
  p.push(req.params.id);
  await run(`UPDATE class_sessions SET ${sets.join(',')} WHERE id=?`, p);
  res.json({ok:1});
});

app.delete('/api/sessions/:id', async (req, res) => { await run('DELETE FROM class_sessions WHERE id=?', [req.params.id]); res.json({ok:1}); });

// Salary - current unpaid
app.get('/api/salary/:instructor_id', async (req, res) => {
  const iid = req.params.instructor_id;
  const unpaid = await all(`
    SELECT cs.*, ct.name as class_type_name, COALESCE(cs.rate_override, pr.rate, 0) as rate
    FROM class_sessions cs JOIN class_types ct ON cs.class_type_id=ct.id
    LEFT JOIN pay_rates pr ON cs.instructor_id=pr.instructor_id AND cs.class_type_id=pr.class_type_id
    WHERE cs.instructor_id=? AND cs.status='done' AND cs.paid=0 ORDER BY cs.date
  `, [iid]);
  const total = unpaid.reduce((s,r)=>s+r.rate,0);
  res.json({ unpaid, total });
});

// Clear pay
app.post('/api/salary/:instructor_id/clear', async (req, res) => {
  const iid = req.params.instructor_id;
  const unpaid = await all(`
    SELECT cs.id, COALESCE(cs.rate_override, pr.rate, 0) as rate FROM class_sessions cs
    LEFT JOIN pay_rates pr ON cs.instructor_id=pr.instructor_id AND cs.class_type_id=pr.class_type_id
    WHERE cs.instructor_id=? AND cs.status='done' AND cs.paid=0
  `, [iid]);
  if(!unpaid.length) return res.json({cleared:0});
  const amount = unpaid.reduce((s,r)=>s+r.rate,0);
  for (const r of unpaid) { await run('UPDATE class_sessions SET paid=1 WHERE id=?', [r.id]); }
  await run('INSERT INTO payments (instructor_id, amount, sessions_count, note) VALUES (?,?,?,?)', [iid, amount, unpaid.length, req.body.note||'']);
  res.json({cleared:amount, sessions:unpaid.length});
});

// Payment history
app.get('/api/payments', async (req, res) => {
  const {instructor_id} = req.query;
  let sql = 'SELECT p.*, i.name as instructor_name FROM payments p JOIN instructors i ON p.instructor_id=i.id';
  const p = [];
  if(instructor_id){sql+=' WHERE p.instructor_id=?';p.push(instructor_id);}
  sql += ' ORDER BY p.cleared_at DESC';
  res.json(await all(sql, p));
});

// Dashboard summary
app.get('/api/summary', async (req, res) => {
  const {from, to} = req.query;
  let df = '', p = [];
  if (from) { df += ' AND cs.date>=?'; p.push(from); }
  if (to) { df += ' AND cs.date<=?'; p.push(to); }
  const stats = await all(`
    SELECT i.id, i.name, COUNT(cs.id) as classes, SUM(cs.students_present) as students,
      SUM(COALESCE(cs.rate_override, pr.rate, 0)) as pay
    FROM instructors i LEFT JOIN class_sessions cs ON i.id=cs.instructor_id AND cs.status='done' ${df}
    LEFT JOIN pay_rates pr ON cs.instructor_id=pr.instructor_id AND cs.class_type_id=pr.class_type_id
    GROUP BY i.id ORDER BY i.name
  `, p);
  res.json(stats);
});

init().then(() => {
  app.listen(process.env.PORT || 3000, () => console.log('Groove & Grace running on port ' + (process.env.PORT || 3000)));
}).catch(e => { console.error('DB init failed:', e); process.exit(1); });

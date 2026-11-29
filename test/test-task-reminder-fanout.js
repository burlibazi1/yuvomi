/**
 * Test: Erinnerungen an zugewiesenen Aufgaben
 *
 * EIGENER TEST ZU EINEM EIGENEN EINGRIFF (Ticket 10 der Familien-Map,
 * .scratch/familien-app/). Yuvomi verteilt Erinnerungen nur an Terminen; eine
 * Aufgabe kann eine Erinnerung tragen, aber sie blieb beim Setzer. Wer eine
 * Aufgabe zuwies, gab die Aufgabe weiter und die Erinnerung daran nicht.
 *
 * Geprueft wird nicht nur, DASS verteilt wird, sondern vor allem, was dabei
 * NICHT passieren darf - dieselben vier Punkte, die Upstream fuer den Kalender
 * prueft (test-event-reminder-fanout.js):
 *  - eine selbst gesetzte Erinnerung wird nie ueberschrieben
 *  - wer nicht mehr zugewiesen ist, behaelt keine geerbte Meldung
 *  - wer NICHT der Ersteller ist, verteilt beim Setzen gar nichts
 *  - zweimal dasselbe Speichern schreibt nicht zweimal
 *
 * Ausfuehren: node --test test/test-task-reminder-fanout.js
 */

process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-secret';
process.env.DB_PATH = ':memory:';

import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

const dbmod = await import('../server/db.js');
const { default: remindersRouter } = await import('../server/routes/reminders.js');
const { createErrorHandler } = await import('../server/middleware/error-handler.js');
const {
  fanOutTaskReminders, dropInheritedTaskReminders, taskAuthorId,
} = await import('../server/services/task-reminder-fanout.js');
const database = dbmod.get();

const mkUser = (name) => database
  .prepare("INSERT INTO users (username, display_name, password_hash, role) VALUES (?, ?, 'x', 'member')")
  .run(name, name).lastInsertRowid;

const ANNA = mkUser('anna');   // legt Aufgaben an
const BEN  = mkUser('ben');    // wird zugewiesen
const CLEO = mkUser('cleo');   // ebenfalls

let actingUser = ANNA;

const app = express();
app.use(express.json());
app.use((req, _res, next) => {
  req.authUserId = actingUser;
  req.authRole   = 'member';
  req.session    = { userId: actingUser, role: 'member' };
  next();
});
app.use('/api/v1/reminders', remindersRouter);
app.use(createErrorHandler({ warn: () => {}, error: () => {} }));
const server  = app.listen(0, '127.0.0.1');
const baseUrl = await new Promise((r) => server.on('listening',
  () => r(`http://127.0.0.1:${server.address().port}/api/v1/reminders`)));
test.after(() => server.close());

async function call(method, path, body) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try { json = await res.json(); } catch { /* 204 */ }
  return { status: res.status, body: json };
}

/** Eine Aufgabe von ANNA, zugewiesen an die genannten Personen. */
function newTask(assignees = []) {
  const id = database.prepare(`
    INSERT INTO tasks (title, created_by, category, priority, status)
    VALUES ('Muell rausbringen', ?, 'misc', 'none', 'open')
  `).run(ANNA).lastInsertRowid;
  const ins = database.prepare('INSERT OR IGNORE INTO task_assignments (task_id, user_id) VALUES (?, ?)');
  for (const uid of assignees) ins.run(id, uid);
  return id;
}

const remindersOf = (taskId, userId) => database.prepare(`
  SELECT remind_at, assigned_from, dismissed FROM reminders
  WHERE entity_type = 'task' AND entity_id = ? AND created_by = ?
  ORDER BY remind_at ASC
`).all(taskId, userId);

const setReminders = (taskId, remindAts) =>
  call('PUT', `/?entity_type=task&entity_id=${taskId}`, { remind_ats: remindAts });

// --------------------------------------------------------------------------
// Die Luecke, um die es ging
// --------------------------------------------------------------------------

test('die Erinnerung der Erstellerin erreicht die Zugewiesenen', async () => {
  const id = newTask([ANNA, BEN]);
  actingUser = ANNA;
  await setReminders(id, ['2026-12-01T18:00:00']);

  assert.equal(remindersOf(id, ANNA).length, 1, 'die Erstellerin behaelt ihre eigene');
  const bens = remindersOf(id, BEN);
  assert.equal(bens.length, 1, 'der Zugewiesene bekommt eine - genau das fehlte');
  assert.equal(bens[0].remind_at, '2026-12-01T18:00:00');
  assert.equal(bens[0].assigned_from, ANNA, 'sie ist als geerbt gekennzeichnet');
});

test('mehrere Zugewiesene bekommen alle Zeitpunkte', async () => {
  const id = newTask([ANNA, BEN, CLEO]);
  actingUser = ANNA;
  await setReminders(id, ['2026-12-01T18:00:00', '2026-12-02T09:00:00']);

  assert.equal(remindersOf(id, BEN).length, 2);
  assert.equal(remindersOf(id, CLEO).length, 2);
});

// --------------------------------------------------------------------------
// Was NICHT passieren darf
// --------------------------------------------------------------------------

test('eine selbst gesetzte Erinnerung wird nicht ueberschrieben', async () => {
  const id = newTask([ANNA, BEN]);
  actingUser = BEN;
  await setReminders(id, ['2026-11-30T06:00:00']);

  actingUser = ANNA;
  await setReminders(id, ['2026-12-01T18:00:00']);

  const bens = remindersOf(id, BEN);
  assert.equal(bens.length, 1, 'seine bleibt die einzige');
  assert.equal(bens[0].remind_at, '2026-11-30T06:00:00', 'und behaelt seine Uhrzeit');
  assert.equal(bens[0].assigned_from, null, 'sie ist seine, nicht geerbt');
});

test('wer nicht der Ersteller ist, verteilt nichts', async () => {
  const id = newTask([ANNA, BEN, CLEO]);
  actingUser = BEN;
  await setReminders(id, ['2026-12-01T18:00:00']);

  assert.equal(remindersOf(id, BEN).length, 1, 'Ben hat seine eigene');
  assert.equal(remindersOf(id, CLEO).length, 0,
    'Cleo bekommt nichts - sonst meldete sich der halbe Haushalt, weil einer sich einen Merker legt');
  assert.equal(remindersOf(id, ANNA).length, 0, 'und die Erstellerin auch nicht');
  actingUser = ANNA;
});

test('zweimal dasselbe Speichern schreibt nicht zweimal', async () => {
  const id = newTask([ANNA, BEN]);
  actingUser = ANNA;
  await setReminders(id, ['2026-12-01T18:00:00']);
  const ersteZeile = remindersOf(id, BEN)[0];

  // Verworfen: eine zweite Meldung fuer dasselbe waere laestig.
  database.prepare(`
    UPDATE reminders SET dismissed = 1
    WHERE entity_type = 'task' AND entity_id = ? AND created_by = ?
  `).run(id, BEN);

  await setReminders(id, ['2026-12-01T18:00:00']);
  const bens = remindersOf(id, BEN);
  assert.equal(bens.length, 1, 'immer noch genau eine');
  assert.equal(bens[0].dismissed, 1, 'und sie bleibt verworfen');
  assert.equal(bens[0].remind_at, ersteZeile.remind_at);
});

test('eine ANDERE Uhrzeit ist neue Auskunft und kommt auch nach dem Verwerfen', async () => {
  const id = newTask([ANNA, BEN]);
  actingUser = ANNA;
  await setReminders(id, ['2026-12-01T18:00:00']);
  database.prepare(`
    UPDATE reminders SET dismissed = 1
    WHERE entity_type = 'task' AND entity_id = ? AND created_by = ?
  `).run(id, BEN);

  await setReminders(id, ['2026-12-01T20:00:00']);
  const bens = remindersOf(id, BEN);
  assert.equal(bens.length, 1);
  assert.equal(bens[0].remind_at, '2026-12-01T20:00:00', 'die neue Zeit ist da');
  assert.equal(bens[0].dismissed, 0, 'und sie ist nicht verworfen');
});

test('loescht die Erstellerin ihre Erinnerung, verschwindet die geerbte mit', async () => {
  const id = newTask([ANNA, BEN]);
  actingUser = ANNA;
  await setReminders(id, ['2026-12-01T18:00:00']);
  assert.equal(remindersOf(id, BEN).length, 1);

  await setReminders(id, []);
  assert.equal(remindersOf(id, BEN).length, 0,
    'sonst blieben Meldungen stehen, die die Erstellerin gerade abgeschafft hat');
});

// --------------------------------------------------------------------------
// Die Zuweisung selbst
// --------------------------------------------------------------------------

test('wer die Zuweisung verliert, verliert die geerbte Erinnerung', async () => {
  const id = newTask([ANNA, BEN]);
  actingUser = ANNA;
  await setReminders(id, ['2026-12-01T18:00:00']);
  assert.equal(remindersOf(id, BEN).length, 1);

  dropInheritedTaskReminders(database, id, [BEN]);
  assert.equal(remindersOf(id, BEN).length, 0,
    'eine Erinnerung an eine Aufgabe, die einen nichts mehr angeht, ist keine Hilfe');
});

test('eine selbst gesetzte bleibt auch beim Entzug der Zuweisung', async () => {
  const id = newTask([ANNA, BEN]);
  actingUser = BEN;
  await setReminders(id, ['2026-11-30T06:00:00']);
  actingUser = ANNA;

  dropInheritedTaskReminders(database, id, [BEN]);
  assert.equal(remindersOf(id, BEN).length, 1, 'wer sich eine eigene stellt, hat einen eigenen Grund');
});

test('spaeter zugewiesen heisst: die Erinnerung kommt nach', async () => {
  const id = newTask([ANNA]);
  actingUser = ANNA;
  await setReminders(id, ['2026-12-01T18:00:00']);
  assert.equal(remindersOf(id, CLEO).length, 0, 'noch nicht zugewiesen, also nichts');

  database.prepare('INSERT OR IGNORE INTO task_assignments (task_id, user_id) VALUES (?, ?)')
    .run(id, CLEO);
  fanOutTaskReminders(database, id, taskAuthorId(database, id));

  assert.equal(remindersOf(id, CLEO).length, 1, 'nach der Zuweisung ist sie da');
});

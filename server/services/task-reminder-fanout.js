/**
 * Modul: Erinnerungen an zugewiesenen Aufgaben
 * Zweck: Die eine Stelle, die entscheidet, WER eine Erinnerung einer Aufgabe
 *        bekommt - und wessen bestehende dabei unangetastet bleibt.
 * Abhaengigkeiten: keine (die Datenbank kommt als Argument)
 *
 * EIGENER EINGRIFF, NICHT UPSTREAM (Ticket 10 der Familien-Map,
 * .scratch/familien-app/). Yuvomi verteilt Erinnerungen nur an Terminen
 * (services/event-reminder-fanout.js, #921). Eine Aufgabe kann eine Erinnerung
 * tragen, aber sie bleibt beim Setzer: wer eine Aufgabe zuweist, gibt die
 * Aufgabe weiter und die Erinnerung daran nicht. Diese Datei zieht fuer
 * Aufgaben dieselbe Regel nach, die der Kalender schon hat.
 *
 * BEWUSST EINE KOPIE STATT EINER VERALLGEMEINERUNG DES KALENDER-DIENSTES.
 * Eine gemeinsame Fassung haette die fremde Datei umgeschrieben, und die ist
 * Upstream: jeder Rebase auf ein neues Release waere dort ein Konflikt. Eine
 * eigene Datei kennt Upstream nicht und konfligiert nie. Der Preis sind zwei
 * aehnliche Dateien - der Preis der Alternative waere Arbeit bei jedem Release,
 * und Yuvomi released alle zwei bis vier Tage.
 *
 * Wenn Upstream die Verteilung eines Tages selbst fuer Aufgaben baut, faellt
 * diese Datei ersatzlos weg.
 */

/**
 * Die Erinnerungen, die als Vorlage dienen: die der Erstellerin der Aufgabe.
 *
 * NUR WER ANLEGT, VERTEILT - dieselbe Regel wie am Termin. Wer sich sonst an
 * einer geteilten Aufgabe eine Erinnerung setzt, setzt sie fuer sich; sonst
 * bekaeme der halbe Haushalt eine Meldung, weil ein Einzelner sich einen
 * Merker gelegt hat.
 */
function templateReminders(database, taskId, authorId) {
  // Ohne Filter auf `dismissed`: Verwerfen ist ein Zustellungsmerker, keine
  // Abbestellung.
  return database.prepare(`
    SELECT remind_at FROM reminders
    WHERE entity_type = 'task' AND entity_id = ? AND created_by = ?
    ORDER BY remind_at ASC
  `).all(taskId, authorId).map((r) => r.remind_at);
}

/** Wer diese Aufgabe zugewiesen bekommen hat - ohne die angegebene Person. */
function assigneesOf(database, taskId, exceptUserId) {
  return database.prepare(`
    SELECT user_id FROM task_assignments WHERE task_id = ? AND user_id != ?
  `).all(taskId, exceptUserId).map((r) => r.user_id);
}

/**
 * Legt die Erinnerungen der Erstellerin fuer die Zugewiesenen an.
 *
 * WESSEN ZEILEN ANGEFASST WERDEN, IST DIE GANZE FRAGE. Ersetzt werden nur
 * Zeilen mit `assigned_from = <Erstellerin>` - die also, die aus einer
 * frueheren Verteilung desselben Menschen stammen. Eine Erinnerung, die sich
 * jemand SELBST gesetzt hat (`assigned_from IS NULL`), bleibt stehen und
 * unterbindet die Verteilung an ihn ganz: er hat fuer diese Aufgabe bereits
 * entschieden, wann er erinnert werden will.
 *
 * NEU GESCHRIEBEN WIRD NUR, WENN SICH DIE MENGE AENDERT. Wer eine Erinnerung
 * weggewischt hat, hat sie gesehen; sie ihm erneut hinzulegen, nur weil die
 * Erstellerin noch einmal gespeichert hat, waere die zweite Meldung fuer
 * dasselbe.
 *
 * @returns {number} Anzahl der angelegten Zeilen (fuer Tests und Protokoll)
 */
export function fanOutTaskReminders(
  database,
  taskId,
  authorId,
  { dropDerivedWhenOwn = false } = {},
) {
  const remindAts = templateReminders(database, taskId, authorId);
  const targets   = assigneesOf(database, taskId, authorId);
  if (!targets.length) return 0;

  const ownRow = database.prepare(`
    SELECT 1 FROM reminders
    WHERE entity_type = 'task' AND entity_id = ? AND created_by = ? AND assigned_from IS NULL
  `);
  const derivedOf = database.prepare(`
    SELECT remind_at FROM reminders
    WHERE entity_type = 'task' AND entity_id = ? AND created_by = ? AND assigned_from = ?
    ORDER BY remind_at ASC
  `);
  const dropDerived = database.prepare(`
    DELETE FROM reminders
    WHERE entity_type = 'task' AND entity_id = ? AND created_by = ? AND assigned_from = ?
  `);
  const insert = database.prepare(`
    INSERT INTO reminders (entity_type, entity_id, remind_at, created_by, assigned_from)
    VALUES ('task', ?, ?, ?, ?)
  `);

  const wanted = remindAts.join('|');
  let written = 0;
  for (const userId of targets) {
    if (ownRow.get(taskId, userId)) {
      if (dropDerivedWhenOwn) dropDerived.run(taskId, userId, authorId);
      continue;
    }
    const have = derivedOf.all(taskId, userId, authorId).map((r) => r.remind_at).join('|');
    if (have === wanted) continue;

    dropDerived.run(taskId, userId, authorId);
    for (const remindAt of remindAts) {
      insert.run(taskId, remindAt, userId, authorId);
      written++;
    }
  }
  return written;
}

/**
 * Nimmt einer Person die geerbten Erinnerungen einer Aufgabe wieder ab.
 *
 * Zu rufen, wenn sie nicht mehr zugewiesen ist: eine Erinnerung an eine
 * Aufgabe, mit der man nichts mehr zu tun hat, ist keine Hilfe, sondern eine
 * Meldung ohne Anlass. Selbst gesetzte Erinnerungen bleiben.
 *
 * @returns {number} Anzahl der entfernten Zeilen
 */
export function dropInheritedTaskReminders(database, taskId, userIds) {
  if (!userIds?.length) return 0;
  const stmt = database.prepare(`
    DELETE FROM reminders
    WHERE entity_type = 'task' AND entity_id = ? AND created_by = ? AND assigned_from IS NOT NULL
  `);
  let removed = 0;
  for (const userId of userIds) removed += stmt.run(taskId, userId).changes;
  return removed;
}

/**
 * Wer diese Aufgabe angelegt hat - null, wenn es sie nicht (mehr) gibt.
 */
export function taskAuthorId(database, taskId) {
  return database.prepare('SELECT created_by FROM tasks WHERE id = ?')
    .get(taskId)?.created_by ?? null;
}

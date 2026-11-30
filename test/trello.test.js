import test from 'node:test';
import assert from 'node:assert/strict';
import { fresh, SYN } from './helpers.js';
import * as b from '../src/domain/board.js';
import { myNotifications, markNotificationsRead } from '../src/domain/mailer.js';

const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Amman' }).format(new Date());
const bell = (db, as, u) => myNotifications(db, as(u));

test('members and watchers: notified on comments, completion and moves; bell mirrors every email', () => {
  const { db, as } = fresh();
  const E = as(SYN.emp); const P = as(SYN.peer); const S = as(SYN.senior);
  const t = b.createTask(db, E, { title: 'Prepare workshop 2 pack', owner_id: SYN.peer });
  assert.ok(bell(db, as, SYN.peer).items.some((n) => n.kind === 'card.assigned'), 'the bell shows the assignment');
  b.updateCard(db, E, t.id, { members: [SYN.senior] });
  assert.ok(bell(db, as, SYN.senior).items.some((n) => /added you/.test(n.title)));
  assert.ok(b.cardDetail(db, S, t.id), 'members can open the card');
  assert.ok(b.myBoard(db, S).cards.some((c) => c.id === t.id), 'and see it on their board');
  b.watchCard(db, E, t.id, true);
  b.addComment(db, P, t.id, { body: 'Draft is in the folder' });
  assert.ok(bell(db, as, SYN.emp).items.some((n) => n.kind === 'card.comment'));
  assert.ok(bell(db, as, SYN.senior).items.some((n) => n.kind === 'card.comment'));
  assert.ok(!bell(db, as, SYN.peer).items.some((n) => n.kind === 'card.comment'), 'not told about your own comment');
  b.moveTask(db, P, t.id, { column: 'doing' });
  assert.ok(bell(db, as, SYN.emp).items.some((n) => n.kind === 'card.moved'), 'watchers hear about moves');
  b.moveTask(db, P, t.id, { column: 'done' });
  assert.ok(bell(db, as, SYN.emp).items.some((n) => n.kind === 'card.done'), 'the creator hears it is done');
  assert.equal(db.prepare("SELECT COUNT(*) n FROM notification_outbox WHERE event = 'card.comment' AND recipient_id = ?").get(SYN.emp).n, 1, 'and gets the email');
  const before = bell(db, as, SYN.emp).unread; assert.ok(before > 0);
  markNotificationsRead(db, E); assert.equal(bell(db, as, SYN.emp).unread, 0);
  assert.throws(() => b.cardDetail(db, as(SYN.unrelated), t.id), /Not found/);
});

test('repeating cards, reminders, archive and restore, copy, move to a project', () => {
  const { db, as } = fresh();
  const E = as(SYN.emp);
  const t = b.createTask(db, E, { title: 'Update the tracker', repeat: 'weekdays', due_date: today() });
  b.addChecklistItem(db, E, t.id, { text: 'Interviews' });
  b.moveTask(db, E, t.id, { column: 'done' });
  const next = db.prepare('SELECT * FROM deliverables WHERE repeat_of = ?').get(t.id);
  assert.ok(next && next.status === 'todo' && next.due_date > today() && next.repeat === 'weekdays');
  assert.ok(![5, 6].includes(new Date(`${next.due_date}T00:00:00Z`).getUTCDay()), 'weekdays skip Friday and Saturday');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM card_checklist WHERE card_id = ? AND done_at IS NULL').get(next.id).n, 1);
  b.moveTask(db, E, t.id, { column: 'todo' }); b.moveTask(db, E, t.id, { column: 'done' });
  assert.equal(db.prepare('SELECT COUNT(*) n FROM deliverables WHERE repeat_of = ?').get(t.id).n, 1, 'no duplicate next card');
  assert.equal(b.nextDate('2026-01-15', 'monthly'), '2026-02-15'); assert.equal(b.nextDate('2026-11-26', 'weekdays'), '2026-11-29');
  // reminders: on the day only, and none
  const r = b.createTask(db, E, { title: 'Due today, same-day reminder' }); b.updateCard(db, E, r.id, { reminder: 'same' });
  const n = b.createTask(db, E, { title: 'No reminder' }); b.updateCard(db, E, n.id, { reminder: 'none' });
  b.remindCardsDue(db, SYN.tenant);
  const sent = db.prepare("SELECT body FROM notification_outbox WHERE event = 'card.due' AND recipient_id = ?").all(SYN.emp).map((x) => x.body).join('\n');
  assert.match(sent, /Due today, same-day reminder/); assert.doesNotMatch(sent, /No reminder/);
  // archive / restore / copy / move to project
  b.archiveTask(db, E, n.id); assert.ok(b.myBoard(db, E, { view: 'archived' }).cards.some((c) => c.id === n.id));
  b.restoreTask(db, E, n.id); assert.ok(b.myBoard(db, E).cards.some((c) => c.id === n.id));
  const cp = b.copyTask(db, E, t.id); assert.match(cp.title, /\(copy\)/);
  const pt = b.createTask(db, as(SYN.peer), { title: 'Pia’s own task' });
  assert.throws(() => b.moveToProject(db, as(SYN.peer), pt.id, 'prj_alpha'), /Not found/, 'only onto a project you are on');
  b.moveToProject(db, E, n.id, 'prj_alpha');
  assert.equal(db.prepare('SELECT project_id FROM deliverables WHERE id = ?').get(n.id).project_id, 'prj_alpha');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { fresh, SYN } from './helpers.js';
import * as b from '../src/domain/board.js';

test('daily tasks: anyone assigns to anyone; due today by default; only the two people involved can see it', () => {
  const { db, as } = fresh();
  const E = as(SYN.emp); const P = as(SYN.peer); const O = as(SYN.unrelated);
  const t = b.createTask(db, E, { title: 'Send the interview notes to Pia', owner_id: SYN.peer, labels: [{ color: 5, text: 'Urgent' }] });
  assert.equal(t.due_date, new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Amman' }).format(new Date()));
  assert.deepEqual(t.labels, [{ color: 5, text: 'Urgent' }]);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM notification_outbox WHERE event = 'card.assigned' AND recipient_id = ?").get(SYN.peer).n, 1);
  assert.ok(b.myBoard(db, P).cards.some((c) => c.id === t.id && c.creator === 'Eli Employee'));
  assert.ok(b.myBoard(db, E, { view: 'assigned' }).cards.some((c) => c.id === t.id));
  assert.ok(!b.myBoard(db, E).cards.some((c) => c.id === t.id), 'not on my own list — it is Pia’s');
  assert.throws(() => b.cardDetail(db, O, t.id), /Not found/);
  assert.deepEqual(b.searchCards(db, O, 'interview'), []);
  assert.equal(b.searchCards(db, P, 'interview').length, 1);
  assert.ok(b.myCardItems(db, P).some((i) => i.link === `#/tasks?card=${t.id}`), 'on Pia’s Home');
  // Trello columns: todo → doing → done, back again
  b.moveTask(db, P, t.id, { column: 'doing' }); assert.equal(b.myBoard(db, P).cards.find((c) => c.id === t.id).column, 'doing');
  b.moveTask(db, P, t.id, { column: 'done' }); assert.equal(b.myBoard(db, P).cards.find((c) => c.id === t.id).column, 'done');
  b.moveTask(db, E, t.id, { column: 'todo' });
  // mentions on a personal task reach only the two people involved
  b.addComment(db, E, t.id, { body: '@Pia Peer and @Uma', mentions: [SYN.peer, SYN.unrelated] });
  assert.equal(db.prepare('SELECT COUNT(*) n FROM mentions WHERE user_id = ?').get(SYN.unrelated).n, 0);
  // reassigning notifies the new owner
  b.updateCard(db, E, t.id, { owner_id: SYN.senior });
  assert.equal(db.prepare("SELECT COUNT(*) n FROM notification_outbox WHERE event = 'card.assigned' AND recipient_id = ?").get(SYN.senior).n, 1);
  assert.throws(() => b.cardDetail(db, P, t.id), /Not found/, 'Pia no longer has it');
});

test('daily board shows my project cards too; their review rules still apply', () => {
  const { db, as } = fresh();
  const L = as(SYN.lead); const E = as(SYN.emp);
  const c = b.createCard(db, L, 'prj_alpha', { title: 'Draft N-2 structure', owner_id: SYN.emp });
  b.updateCard(db, L, c.id, { reviewer_id: SYN.senior });
  const mine = b.myBoard(db, E);
  assert.equal(mine.cards.find((x) => x.id === c.id).project, 'Project Alpha — strategy');
  b.moveTask(db, E, c.id, { column: 'doing' });
  assert.throws(() => b.moveTask(db, E, c.id, { column: 'done' }), /internal review on the project board/);
});

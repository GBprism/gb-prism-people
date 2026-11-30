// Daily tasks board in a browser (synthetic people): add a card with "@name tomorrow #label", the colleague
// sees it on their board, drags it to Doing, moves it to Done with the keyboard; nobody else can open it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fresh, SYN } from '../helpers.js';
import { createServer } from '../../src/server.js';

let chromium = null;
try { ({ chromium } = createRequire(import.meta.url)('playwright')); } catch { /* not installed */ }

test('daily tasks: assign with @name, drag and keyboard moves, private to the two people', { skip: !chromium && 'playwright not installed' }, async () => {
  const { db } = fresh();
  const srv = createServer(db, { devLogin: true });
  await new Promise((r) => srv.listen(0, r));
  const base = `http://127.0.0.1:${srv.address().port}/`;
  const browser = await chromium.launch();
  const errors = [];
  const pageAs = async (userId, viewport = { width: 1440, height: 950 }) => {
    const p = await (await browser.newContext({ viewport })).newPage();
    p.on('pageerror', (e) => errors.push(e.message));
    p.on('console', (m) => { if (m.type() === 'error' && !/40[0-9]/.test(m.text())) errors.push(m.text()); });
    await p.goto(base);
    await p.evaluate(async (id) => { await fetch('/api/dev/login', { method: 'POST', headers: { 'X-Requested-With': 'prism' }, body: JSON.stringify({ userId: id }) }); }, userId);
    await p.reload(); await p.waitForSelector('.sidebar');
    return p;
  };
  const task = () => db.prepare("SELECT * FROM deliverables WHERE title = 'Send the interview notes'").get();
  const until = async (fn, what) => { for (let i = 0; i < 50; i++) { if (fn()) return; await new Promise((r) => setTimeout(r, 100)); } assert.fail(what); };
  try {
    const emp = await pageAs(SYN.emp);
    await emp.click('a.nav-item[href="#/tasks"]'); await emp.waitForSelector('.tboard');
    await emp.locator('.tcol-todo .add-task-btn').click();
    await emp.fill('textarea[aria-label="New card in To do"]', 'Send the interview notes @Pia tomorrow #Urgent');
    assert.match(await emp.textContent('.add-task .muted'), /→ Pia Peer · due .* · #Urgent/);
    await emp.keyboard.press('Enter'); await emp.waitForSelector('text=Assigned to Pia Peer');
    await until(() => task(), 'task saved');
    assert.equal(task().owner_id, SYN.peer); assert.match(task().labels_json, /Urgent/);
    // Eli sees it under Assigned by me
    await emp.getByRole('button', { name: 'Assigned by me' }).click(); await emp.waitForSelector('.tcard:has-text("Send the interview notes")');
    // Pia: on her board with the label, from Eli; drag to Doing; keyboard to Done
    const pia = await pageAs(SYN.peer);
    await pia.goto(`${base}#/tasks`); await pia.reload(); await pia.waitForSelector('.tcard:has-text("Send the interview notes")');
    assert.match(await pia.textContent('.tcard:has-text("Send the interview notes")'), /Urgent[\s\S]*From Eli Employee/);
    await pia.locator('.tcard:has-text("Send the interview notes")').dragTo(pia.locator('.tcol-doing .board-list'));
    await until(() => task().status === 'in_progress', 'dragged to Doing');
    await pia.waitForSelector('.tcol-doing .tcard'); await pia.locator('.tcard:has-text("Send the interview notes")').focus(); await pia.keyboard.press('Alt+ArrowRight');
    await until(() => task().status === 'accepted', 'moved to Done with the keyboard');
    // open the card, comment
    await pia.click('.tcard:has-text("Send the interview notes")'); await pia.waitForSelector('#tk-title');
    await pia.fill('textarea[aria-label="Comment"]', 'Sent — in the shared folder'); await pia.getByRole('button', { name: 'Comment', exact: true }).click(); await pia.waitForSelector('.card-comments li');
    // someone else: not on their board, refused by link
    const uma = await pageAs(SYN.unrelated);
    assert.equal(await uma.evaluate(async (id) => (await fetch(`/api/cards/${id}`, { headers: { 'X-Requested-With': 'prism' } })).status, task().id), 404);
    await uma.goto(`${base}#/tasks?card=${task().id}`); await uma.reload(); await uma.waitForSelector('.board-status .banner');
    // phone
    const ph = await pageAs(SYN.peer, { width: 390, height: 844 }); await ph.goto(`${base}#/tasks`); await ph.reload(); await ph.waitForSelector('.tboard');
    assert.ok(await ph.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    assert.deepEqual(errors, []);
  } finally { await browser.close(); srv.close(); }
});

test('Trello parity: bell, members, watch, repeat, calendar, archive and restore', { skip: !chromium && 'playwright not installed' }, async () => {
  const { db } = fresh();
  const srv = createServer(db, { devLogin: true });
  await new Promise((r) => srv.listen(0, r));
  const base = `http://127.0.0.1:${srv.address().port}/`;
  const browser = await chromium.launch();
  const errors = [];
  const pageAs = async (userId) => {
    const p = await (await browser.newContext({ viewport: { width: 1440, height: 950 } })).newPage();
    p.on('pageerror', (e) => errors.push(e.message));
    p.on('console', (m) => { if (m.type() === 'error' && !/40[0-9]/.test(m.text())) errors.push(m.text()); });
    await p.goto(base);
    await p.evaluate(async (id) => { await fetch('/api/dev/login', { method: 'POST', headers: { 'X-Requested-With': 'prism' }, body: JSON.stringify({ userId: id }) }); }, userId);
    await p.reload(); await p.waitForSelector('.sidebar');
    return p;
  };
  const card = () => db.prepare("SELECT * FROM deliverables WHERE title = 'Weekly status to Leo'").get();
  try {
    const emp = await pageAs(SYN.emp);
    await emp.goto(`${base}#/tasks`); await emp.reload(); await emp.waitForSelector('.tboard');
    await emp.locator('.tcol-todo .add-task-btn').click();
    await emp.fill('textarea[aria-label="New card in To do"]', 'Weekly status to Leo every week #Internal');
    assert.match(await emp.textContent('.add-task .muted'), /repeats weekly/);
    await emp.keyboard.press('Enter'); 
    await emp.waitForSelector('.tcard:has-text("Weekly status to Leo")');
    assert.equal(card().repeat, 'weekly');
    // add Pia as a member and watch
    await emp.click('.tcard:has-text("Weekly status to Leo")'); await emp.waitForSelector('#tk-title');
    await emp.click('.tmembers-box summary'); await emp.locator('.tmembers label', { hasText: 'Pia Peer' }).locator('input').check(); await emp.waitForTimeout(400);
    assert.ok(db.prepare('SELECT 1 FROM card_members WHERE card_id = ? AND user_id = ?').get(card().id, SYN.peer));
    // Pia's bell shows it; she comments; Eli's bell shows the comment
    const pia = await pageAs(SYN.peer);
    await pia.waitForSelector('.bell-count:not([hidden])'); await pia.click('.bell-btn'); await pia.waitForSelector('.bell-item:has-text("added you")');
    await pia.click('.bell-item:has-text("added you")'); await pia.waitForSelector('#tk-title');
    await pia.fill('textarea[aria-label="Comment"]', 'I will add the Beta numbers'); await pia.getByRole('button', { name: 'Comment', exact: true }).click(); await pia.waitForSelector('.card-comments li');
    await emp.goto(`${base}#/tasks`); await emp.reload(); await emp.waitForSelector('.bell-count:not([hidden])'); await emp.click('.bell-btn'); await emp.waitForSelector('.bell-item:has-text("commented")');
    await emp.getByRole('button', { name: 'Mark all as read' }).click(); await emp.waitForSelector('.bell-count[hidden]', { state: 'attached' });
    // done → the next week's card appears
    await emp.keyboard.press('Escape'); await emp.goto(`${base}#/tasks`); await emp.reload(); await emp.waitForSelector('.tcard');
    await emp.locator('.tcard:has-text("Weekly status to Leo")').first().dragTo(emp.locator('.tcol-done .board-list'));
    for (let i = 0; i < 40 && db.prepare('SELECT COUNT(*) n FROM deliverables WHERE repeat_of = ?').get(card().id).n === 0; i++) await new Promise((r) => setTimeout(r, 100));
    assert.equal(db.prepare('SELECT COUNT(*) n FROM deliverables WHERE repeat_of = ?').get(card().id).n, 1);
    // calendar view
    await emp.getByRole('button', { name: 'Calendar' }).click(); await emp.waitForSelector('.tcal');
    assert.ok(await emp.locator('.tcal-card:has-text("Weekly status to Leo")').count() >= 1);
    // archive and restore
    await emp.getByRole('button', { name: 'Board' }).click(); await emp.click('.tcol-todo .tcard:has-text("Weekly status to Leo")'); await emp.waitForSelector('#tk-title');
    await emp.getByRole('button', { name: 'Archive', exact: true }).click(); await emp.waitForSelector('text=Archived');
    await emp.getByRole('button', { name: 'Archived', exact: true }).click(); await emp.waitForSelector('.tarchive');
    await emp.getByRole('button', { name: 'Restore' }).click(); await emp.waitForSelector('text=Restored to To do');
    assert.deepEqual(errors, []);
  } finally { await browser.close(); srv.close(); }
});

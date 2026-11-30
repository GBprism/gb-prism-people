import test from 'node:test';
import assert from 'node:assert/strict';
import { fresh, SYN } from './helpers.js';
import { createServer } from '../src/server.js';

test('roles: only admins change them; partner only by a partner; never the last admin or your own admin', async () => {
  const { db } = fresh();
  db.prepare("INSERT OR IGNORE INTO user_roles (user_id, role) VALUES (?, 'admin')").run(SYN.ops);
  const srv = createServer(db, { devLogin: true }); await new Promise((r) => srv.listen(0, r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const as = async (u) => { const r = await fetch(`${base}/api/dev/login`, { method: 'POST', headers: { 'X-Requested-With': 'prism' }, body: JSON.stringify({ userId: u }) }); const c = r.headers.get('set-cookie').split(';')[0];
    return async (id, roles) => { const x = await fetch(`${base}/api/admin/roster/${id}/roles`, { method: 'POST', headers: { cookie: c, 'X-Requested-With': 'prism', 'Content-Type': 'application/json' }, body: JSON.stringify({ roles }) }); return [x.status, await x.json()]; }; };
  try {
    const admin = await as(SYN.ops); const emp = await as(SYN.emp);
    assert.equal((await emp(SYN.emp, ['admin']))[0], 403);
    assert.equal((await admin(SYN.emp, ['people_ops']))[0], 200);
    assert.deepEqual(db.prepare('SELECT role FROM user_roles WHERE user_id = ?').all(SYN.emp).map((r) => r.role), ['people_ops']);
    assert.equal((await admin(SYN.emp, ['people_ops', 'partner']))[0], 403, 'the admin is not a partner');
    const [st, b] = await admin(SYN.ops, ['people_ops']); assert.equal(st, 400); assert.match(b.message, /your own admin/);
    assert.ok(db.prepare("SELECT 1 FROM audit_events WHERE action = 'roster.roles'").get());
  } finally { srv.close(); }
});

// Engagement board. Cards ARE the project's deliverables (one record across the board, the project
// page, the register, Home and reminders). Columns are the existing deliverable statuses plus two new ones:
//   todo → in_progress → submitted (Internal review) → ready (Ready to send) → accepted (Done)
// Blocked is a flag with a short reason, not a column. Moving a card only changes the internal workflow;
// sending to the client and formal acceptance stay with their own actions.
// Access: the project's lead and current team, partners and People Ops — checked on every call. Anyone
// else gets "not found", so a deep link does not reveal that a card exists.
import { uid, now, audit, bad, forbid, notFound, conflict } from '../db.js';
import { isOps, has } from './authz.js';
import { todayIn } from './dates.js';
import { notify } from './mailer.js';

export const COLUMNS = [
  { key: 'todo', label: 'To do' },
  { key: 'in_progress', label: 'In progress' },
  { key: 'submitted', label: 'Internal review' },
  { key: 'ready', label: 'Ready to send' },
  { key: 'accepted', label: 'Done' },
];
const KEYS = COLUMNS.map((c) => c.key);
const LABEL = Object.fromEntries(COLUMNS.map((c) => [c.key, c.label]));
const statusOf = (s) => (s === 'done' ? 'accepted' : KEYS.includes(s) ? s : 'in_progress');
const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s || '');
const clip = (s, n) => String(s ?? '').trim().slice(0, n);
const okUrl = (u) => /^https:\/\/[^\s]+$/i.test(u || '');

// ------------------------------------------------------------------ access --
/** People who take part in a project: its lead and everyone on it now. */
export function participants(db, projectId) {
  const p = db.prepare('SELECT lead_user_id FROM projects WHERE id = ?').get(projectId);
  const ids = db.prepare(`SELECT DISTINCT a.user_id FROM project_assignments a JOIN users u ON u.id = a.user_id AND u.active = 1
      WHERE a.project_id = ? AND a.status IN ('confirmed','tentative','provisional') AND (a.end_date IS NULL OR a.end_date >= ?)`).all(projectId, todayIn()).map((r) => r.user_id);
  return [...new Set([p?.lead_user_id, ...ids].filter(Boolean))];
}
export function projectAccess(db, actor, projectId) {
  const p = db.prepare('SELECT * FROM projects WHERE id = ? AND tenant_id = ?').get(projectId, actor.tenantId);
  if (!p) throw notFound();
  const onTeam = participants(db, p.id).includes(actor.id);
  const manage = p.lead_user_id === actor.id || has(actor, 'partner') || isOps(actor);
  if (!onTeam && !manage) throw notFound();
  return { p, onTeam, manage, lead: p.lead_user_id === actor.id };
}
export function canSeeProject(db, actor, projectId) { try { projectAccess(db, actor, projectId); return true; } catch { return false; } }
function cardAccess(db, actor, cardId) {
  const c = db.prepare('SELECT d.* FROM deliverables d WHERE d.id = ? AND d.tenant_id = ?').get(cardId, actor.tenantId);
  if (!c) throw notFound();
  if (!c.project_id) {
    // a task outside any project: the people on it (assignee, members), whoever created it, and its reviewer
    if (!involved(db, c).includes(actor.id)) throw notFound();
    return { c, p: { id: null, name: 'Tasks', lead_user_id: c.created_by }, onTeam: true, manage: c.created_by === actor.id || c.owner_id === actor.id, lead: false, personal: true };
  }
  return { c, ...projectAccess(db, actor, c.project_id) };
}
const memberIds = (db, cardId) => db.prepare('SELECT user_id FROM card_members WHERE card_id = ?').all(cardId).map((r) => r.user_id);
const watcherIds = (db, cardId) => db.prepare('SELECT user_id FROM card_watchers WHERE card_id = ?').all(cardId).map((r) => r.user_id);
/** Everyone attached to a task outside a project. */
function involved(db, c) { return [...new Set([c.owner_id, c.created_by, c.qa_reviewer_id, ...memberIds(db, c.id)].filter(Boolean))]; }
const canSeeCard = (db, actor, c) => (c.project_id ? canSeeProject(db, actor, c.project_id) : involved(db, c).includes(actor.id));
/** People who hear about a card's activity: assignee, members, watchers (and the creator of a personal task). */
const audience = (db, c) => [...new Set([c.owner_id, ...memberIds(db, c.id), ...watcherIds(db, c.id), c.project_id ? null : c.created_by].filter(Boolean))];
const REPEAT = ['daily', 'weekdays', 'weekly', 'monthly'];
const REMINDER = ['none', 'same', '1d', '2d'];
export const LABEL_COLORS = 6;
function cleanLabels(list) {
  if (!Array.isArray(list)) throw bad('Labels are a list');
  return list.slice(0, 6).map((l) => ({ color: Math.min(LABEL_COLORS, Math.max(1, Math.round(Number(l?.color) || 1))), text: clip(l?.text, 24) })).filter((l) => l.text || l.color);
}
const userName = (db, id) => (id ? db.prepare('SELECT name FROM users WHERE id = ?').get(id)?.name || null : null);
const link = (c, extra = '') => (c.project_id ? `#/project/${c.project_id}/board?card=${c.id}${extra}` : `#/tasks?card=${c.id}${extra}`);

function activity(db, c, actorId, action, detail = null) {
  db.prepare('INSERT INTO card_activity (id, tenant_id, card_id, actor_id, action, detail, created_at) VALUES (?,?,?,?,?,?,?)').run(uid('act_'), c.tenant_id, c.id, actorId, action, detail, now());
}
function touch(db, id) { db.prepare("UPDATE deliverables SET rev = rev + 1, updated_at = ? WHERE id = ?").run(now(), id); }

/** One action can create several alerts for the same person (assigned + mentioned): send one email each. */
function alerts(db, tenantId) {
  const sent = new Set();
  return (to, { event, key, subject, text, link: l }) => {
    const list = [].concat(to).filter((u) => u && !sent.has(u));
    list.forEach((u) => sent.add(u));
    if (list.length) notify(db, { tenantId, to: list, event, key, subject, text, link: l });
  };
}

/** @mentions: only people who can open the project; stored for Home until seen. */
export function recordMentions(db, actor, { projectId, userIds = [], cardId = null, commentId = null, conversationId = null, messageId = null, send, where, href, allowedIds = null }) {
  const allowed = new Set(allowedIds || participants(db, projectId));
  const out = [];
  for (const u of new Set(userIds)) {
    if (u === actor.id) continue;
    const ok = allowed.has(u) || (!allowedIds && (() => { const x = db.prepare('SELECT 1 FROM user_roles WHERE user_id = ? AND role IN (\'partner\',\'people_ops\',\'admin\')').get(u); return !!x; })());
    if (!ok) continue;
    db.prepare('INSERT INTO mentions (id, tenant_id, user_id, by_id, project_id, card_id, comment_id, conversation_id, message_id, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run(uid('men_'), actor.tenantId, u, actor.id, projectId, cardId, commentId, conversationId, messageId, now());
    out.push(u);
  }
  if (out.length) send(out, { event: 'mention', key: `mention:${commentId || messageId}`, subject: `${actor.name} mentioned you`, text: `${actor.name} mentioned you ${where}.`, link: href });
  return out;
}
export function markMentionsSeen(db, actor, { cardId, messageIds = [] }) {
  if (cardId) db.prepare('UPDATE mentions SET seen_at = ? WHERE user_id = ? AND card_id = ? AND seen_at IS NULL').run(now(), actor.id, cardId);
  for (const m of messageIds) db.prepare('UPDATE mentions SET seen_at = ? WHERE user_id = ? AND message_id = ? AND seen_at IS NULL').run(now(), actor.id, m);
}

// -------------------------------------------------------------------- board --
function cardRow(db, c) {
  const chk = db.prepare('SELECT COUNT(*) n, COUNT(done_at) d FROM card_checklist WHERE card_id = ?').get(c.id);
  return { id: c.id, project_id: c.project_id, title: c.title, status: statusOf(c.status), workstream: c.workstream, milestone: c.milestone, due_date: c.due_date,
    owner_id: c.owner_id, owner: userName(db, c.owner_id), reviewer_id: c.qa_reviewer_id, reviewer: userName(db, c.qa_reviewer_id),
    blocked: c.blocked_reason ? { reason: c.blocked_reason, by: userName(db, c.blocked_by), at: c.blocked_at } : null,
    checklist: { total: chk.n, done: chk.d }, links: db.prepare('SELECT COUNT(*) n FROM card_links WHERE card_id = ?').get(c.id).n + (c.drive_url ? 1 : 0),
    comments: db.prepare('SELECT COUNT(*) n FROM card_comments WHERE card_id = ?').get(c.id).n, position: c.position, rev: c.rev,
    labels: c.labels_json ? JSON.parse(c.labels_json) : [], created_by: c.created_by, creator: userName(db, c.created_by),
    members: memberIds(db, c.id).map((id) => ({ id, name: userName(db, id) })), watcher_ids: watcherIds(db, c.id),
    start_date: c.start_date || null, reminder: c.reminder || '1d', repeat: c.repeat || null,
    project: c.project_id ? db.prepare('SELECT name FROM projects WHERE id = ?').get(c.project_id)?.name || null : null };
}

export function boardView(db, actor, projectId) {
  const acc = projectAccess(db, actor, projectId);
  const cards = db.prepare("SELECT * FROM deliverables WHERE project_id = ? AND status != 'cancelled' ORDER BY COALESCE(position, 1e9), COALESCE(due_date, '9999'), title").all(projectId).map((c) => cardRow(db, c));
  const people = participants(db, projectId).map((id) => ({ id, name: userName(db, id) })).sort((a, b) => a.name.localeCompare(b.name));
  return { project: { id: acc.p.id, name: acc.p.name, lead_id: acc.p.lead_user_id, lead: userName(db, acc.p.lead_user_id) }, columns: COLUMNS, cards, people,
    workstreams: [...new Set(cards.map((c) => c.workstream).filter(Boolean))].sort(), today: todayIn(), can: { edit: acc.onTeam || acc.manage, manage: acc.manage, pin: acc.manage } };
}

export function cardDetail(db, actor, cardId) {
  const { c, manage, onTeam } = cardAccess(db, actor, cardId);
  markMentionsSeen(db, actor, { cardId });
  const src = c.source_message_id ? db.prepare('SELECT x.id, x.body, x.conversation_id, x.created_at, u.name sender FROM messages x JOIN users u ON u.id = x.sender_id WHERE x.id = ?').get(c.source_message_id) : null;
  return { ...cardRow(db, c), description: c.description, expected_output: c.expected_output, drive_url: c.drive_url,
    review: c.review_passed_by ? { by: userName(db, c.review_passed_by), at: c.review_passed_at } : null,
    checklist_items: db.prepare('SELECT id, text, done_at, done_by FROM card_checklist WHERE card_id = ? ORDER BY position, created_at').all(c.id).map((i) => ({ ...i, done_by_name: userName(db, i.done_by) })),
    link_items: db.prepare('SELECT id, url, label, added_by, created_at FROM card_links WHERE card_id = ? ORDER BY created_at').all(c.id),
    comment_items: db.prepare('SELECT k.id, k.body, k.created_at, k.author_id, u.name author FROM card_comments k JOIN users u ON u.id = k.author_id WHERE k.card_id = ? ORDER BY k.created_at').all(c.id),
    activity: db.prepare('SELECT a.action, a.detail, a.created_at, u.name actor FROM card_activity a LEFT JOIN users u ON u.id = a.actor_id WHERE a.card_id = ? ORDER BY a.created_at DESC LIMIT 50').all(c.id),
    source: src ? { id: src.id, text: src.body.slice(0, 200), sender: src.sender, at: src.created_at, link: `#/project/${c.project_id}/discussion?m=${src.id}` } : null,
    can: { edit: onTeam || manage, review: manage || c.qa_reviewer_id === actor.id, manage } };
}

/** New card. From a column ("Add task") or from a discussion message. */
export function createCard(db, actor, projectId, b = {}) {
  const acc = projectAccess(db, actor, projectId);
  if (!acc.onTeam && !acc.manage) throw forbid();
  const title = clip(b.title, 160); if (!title) throw bad('Give the task a title');
  const status = KEYS.includes(b.status) && !['submitted', 'ready', 'accepted'].includes(b.status) ? b.status : 'todo';
  const team = participants(db, projectId);
  if (b.owner_id && !team.includes(b.owner_id)) throw bad('The owner must be on this project');
  if (b.due_date && !isDate(b.due_date)) throw bad('Due date must be a date');
  let source = null;
  if (b.source_message_id) {
    source = db.prepare('SELECT x.id, x.conversation_id FROM messages x JOIN conversations c ON c.id = x.conversation_id WHERE x.id = ? AND c.project_id = ? AND c.tenant_id = ?').get(b.source_message_id, projectId, actor.tenantId);
    if (!source) throw bad('That message is not in this project’s discussion');
  }
  const pos = (db.prepare('SELECT MAX(position) m FROM deliverables WHERE project_id = ? AND status = ?').get(projectId, status).m ?? 0) + 1;
  const id = uid('dlv_'); const t = now();
  db.prepare(`INSERT INTO deliverables (id, tenant_id, project_id, workstream, title, due_date, status, owner_id, qa_reviewer_id, position, source_message_id, created_by, created_at, updated_at, description)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, actor.tenantId, projectId, clip(b.workstream, 60) || null, title, b.due_date || null, status, b.owner_id || null, null, pos, source?.id || null, actor.id, t, t, clip(b.description, 4000) || null);
  const c = db.prepare('SELECT * FROM deliverables WHERE id = ?').get(id);
  activity(db, c, actor.id, 'created', source ? 'from a discussion message' : LABEL[status]);
  if (c.owner_id && c.owner_id !== actor.id) alerts(db, actor.tenantId)(c.owner_id, { event: 'card.assigned', key: `assign:${id}:${c.owner_id}`, link: link(c), subject: `Assigned to you: ${title}`, text: `${actor.name} assigned you “${title}” on ${acc.p.name}${c.due_date ? `, due ${c.due_date}` : ''}.` });
  audit(db, { tenantId: actor.tenantId, actorId: actor.id, action: 'card.create', entity: 'deliverable', entityId: id });
  return cardRow(db, c);
}

const FIELDS = { title: 160, description: 4000, expected_output: 2000, workstream: 60, milestone: 80 };
export function updateCard(db, actor, cardId, b = {}) {
  const { c, p, onTeam, manage } = cardAccess(db, actor, cardId);
  if (!onTeam && !manage) throw forbid();
  if (b.rev != null && Number(b.rev) !== c.rev) throw conflict('Someone else changed this card a moment ago. The latest version is shown.', cardRow(db, c));
  const team = c.project_id ? participants(db, c.project_id) : db.prepare('SELECT id FROM users WHERE tenant_id = ? AND active = 1').all(actor.tenantId).map((u) => u.id);
  const set = {}; const notes = [];
  if ('labels' in b) { const l = JSON.stringify(cleanLabels(b.labels)); if (l !== (c.labels_json || '[]')) { set.labels_json = l; notes.push('labels'); } }
  if ('start_date' in b) { if (b.start_date && !isDate(b.start_date)) throw bad('Start date must be a date'); if ((b.start_date || null) !== (c.start_date || null)) { set.start_date = b.start_date || null; notes.push(`start ${b.start_date || 'cleared'}`); } }
  if ('reminder' in b) { if (!REMINDER.includes(b.reminder)) throw bad('Reminder is none, on the day, 1 or 2 days before'); if (b.reminder !== (c.reminder || '1d')) set.reminder = b.reminder; }
  if ('repeat' in b) { const r = b.repeat || null; if (r && !REPEAT.includes(r)) throw bad('Repeat is daily, weekdays, weekly or monthly'); if (r !== (c.repeat || null)) { set.repeat = r; notes.push(r ? `repeats ${r}` : 'no longer repeats'); } }
  let addedMembers = [];
  if (Array.isArray(b.members)) {
    const want = [...new Set(b.members)].filter((u) => u !== c.owner_id);
    for (const u of want) if (!team.includes(u)) throw bad(c.project_id ? 'Members must be on this project' : 'Choose colleagues');
    const cur = memberIds(db, c.id);
    for (const u of cur.filter((x) => !want.includes(x))) db.prepare('DELETE FROM card_members WHERE card_id = ? AND user_id = ?').run(c.id, u);
    addedMembers = want.filter((x) => !cur.includes(x));
    for (const u of addedMembers) db.prepare('INSERT INTO card_members (card_id, user_id, added_by, added_at) VALUES (?,?,?,?)').run(c.id, u, actor.id, now());
    if (addedMembers.length || cur.some((x) => !want.includes(x))) notes.push('members');
  }
  for (const [k, n] of Object.entries(FIELDS)) if (k in b) { const v = clip(b[k], n) || null; if (k === 'title' && !v) throw bad('A card needs a title'); if (v !== c[k]) { set[k] = v; notes.push(k.replace('_', ' ')); } }
  if ('due_date' in b) { if (b.due_date && !isDate(b.due_date)) throw bad('Due date must be a date'); if ((b.due_date || null) !== c.due_date) { set.due_date = b.due_date || null; notes.push(`due ${b.due_date || 'cleared'}`); } }
  if ('drive_url' in b) { if (b.drive_url && !okUrl(b.drive_url)) throw bad('Paste a full https:// link'); if ((b.drive_url || null) !== c.drive_url) { set.drive_url = b.drive_url || null; notes.push('working file'); } }
  if ('owner_id' in b && (b.owner_id || null) !== c.owner_id) { if (b.owner_id && !team.includes(b.owner_id)) throw bad('The owner must be on this project'); set.owner_id = b.owner_id || null; notes.push(`owner ${userName(db, b.owner_id) || 'cleared'}`); }
  if ('reviewer_id' in b && (b.reviewer_id || null) !== c.qa_reviewer_id) {
    if (b.reviewer_id && !team.includes(b.reviewer_id) && !manage) throw bad('The reviewer must be on this project');
    set.qa_reviewer_id = b.reviewer_id || null; notes.push(`reviewer ${userName(db, b.reviewer_id) || 'cleared'}`);
  }
  if (!Object.keys(set).length && !notes.length) return cardRow(db, c);
  if (Object.keys(set).length) db.prepare(`UPDATE deliverables SET ${Object.keys(set).map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...Object.values(set), c.id);
  touch(db, c.id);
  activity(db, c, actor.id, 'edited', notes.join(', '));
  const send = alerts(db, actor.tenantId);
  if (addedMembers.length) send(addedMembers.filter((u) => u !== actor.id), { event: 'card.member', key: `member:${c.id}:${now().slice(0, 16)}`, link: link(c), subject: `${actor.name} added you to “${set.title || c.title}”`, text: `${actor.name} added you to the card “${set.title || c.title}”${c.project_id ? ` on ${p.name}` : ''}.` });
  if (set.due_date !== undefined) send(watcherIds(db, c.id).filter((u) => u !== actor.id), { event: 'card.due_changed', key: `due:${c.id}:${set.due_date}`, link: link(c), subject: `Due date changed: ${c.title}`, text: `${actor.name} changed the due date of “${c.title}” to ${set.due_date || 'none'}.` });
  if (set.owner_id && set.owner_id !== actor.id) send(set.owner_id, { event: 'card.assigned', key: `assign:${c.id}:${set.owner_id}`, link: link(c), subject: `Assigned to you: ${set.title || c.title}`, text: c.project_id ? `${actor.name} assigned you “${set.title || c.title}” on ${p.name}.` : `${actor.name} assigned you a task: “${set.title || c.title}”${(set.due_date || c.due_date) ? `, due ${set.due_date || c.due_date}` : ''}.` });
  return cardRow(db, db.prepare('SELECT * FROM deliverables WHERE id = ?').get(c.id));
}

/**
 * Move a card to a column and/or a place in it. The review rules:
 *  - Internal review: by the owner or the lead; the checklist must be complete, nothing blocking;
 *    the reviewer is the card's reviewer, else the project lead. The reviewer is asked by email.
 *  - Ready to send: only the reviewer, the lead, a partner or People Ops — not the owner — and only
 *    from Internal review. Recorded as "review passed".
 *  - Done: from Ready to send (or straight from work when the card has no reviewer), by reviewer / lead.
 *  - Back from review to In progress = changes requested; the owner is told.
 */
export function moveCard(db, actor, cardId, { status, before_id = null, after_id = null, rev } = {}) {
  const { c, p, onTeam, manage } = cardAccess(db, actor, cardId);
  if (!onTeam && !manage) throw forbid();
  if (rev != null && Number(rev) !== c.rev) throw conflict('This card changed since you loaded the board. The latest version is shown.', cardRow(db, c));
  const from = statusOf(c.status); const to = status ? statusOf(status) : from;
  if (status && !KEYS.includes(status)) throw bad('Unknown column');
  const reviewer = c.qa_reviewer_id || (p.lead_user_id !== c.owner_id ? p.lead_user_id : null);
  const isReviewer = actor.id === reviewer || manage;
  const send = alerts(db, actor.tenantId);
  const set = {};
  if (to !== from) {
    if (to === 'submitted') {
      if (!(actor.id === c.owner_id || manage)) throw forbid('Only the owner or the project lead sends a card to internal review');
      if (c.blocked_reason) throw bad(`Clear the blocker first: ${c.blocked_reason}`);
      const chk = db.prepare('SELECT COUNT(*) n, COUNT(done_at) d FROM card_checklist WHERE card_id = ?').get(c.id);
      if (chk.n && chk.d < chk.n) throw bad(`Finish the checklist first (${chk.d} of ${chk.n} done)`);
      if (!reviewer) throw bad('Choose a reviewer first — the owner cannot review their own work');
      if (reviewer === c.owner_id) throw bad('The reviewer must be someone other than the owner');
      Object.assign(set, { status: 'submitted', qa_reviewer_id: reviewer, submitted_by: actor.id, submitted_at: now(), review_passed_by: null, review_passed_at: null });
    } else if (to === 'ready') {
      if (from !== 'submitted') throw bad('A card reaches Ready to send only after internal review');
      if (!isReviewer || actor.id === c.owner_id) throw forbid(`Only the reviewer (${userName(db, reviewer) || 'the project lead'}) or the project lead can pass the review`);
      Object.assign(set, { status: 'ready', review_passed_by: actor.id, review_passed_at: now() });
    } else if (to === 'accepted') {
      const needsReview = !!c.qa_reviewer_id;
      if (needsReview && from !== 'ready') throw bad('This card has a reviewer: it goes through Internal review and Ready to send first');
      if (!(isReviewer || (!needsReview && actor.id === c.owner_id))) throw forbid('Only the reviewer or the project lead marks it done');
      set.status = 'accepted';
    } else {
      // back to To do / In progress
      if (['submitted', 'ready', 'accepted'].includes(from) && !(isReviewer || actor.id === c.owner_id)) throw forbid('Only the owner, reviewer or lead can reopen a card in review');
      set.status = to;
    }
  }
  // position: between the given neighbours (fractional), else at the end of the column
  const pos = (id) => (id ? db.prepare('SELECT position FROM deliverables WHERE id = ? AND tenant_id = ?').get(id, c.tenant_id)?.position : null);
  const a = pos(after_id); const b = pos(before_id);
  if (a != null && b != null) set.position = (a + b) / 2;
  else if (a != null) set.position = a + 1;
  else if (b != null) set.position = b - 1;
  else if (to !== from) set.position = (db.prepare('SELECT MAX(position) m FROM deliverables WHERE project_id IS ? AND status = ?').get(c.project_id, set.status).m ?? 0) + 1;
  if (!Object.keys(set).length) return cardRow(db, c);
  db.prepare(`UPDATE deliverables SET ${Object.keys(set).map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...Object.values(set), c.id);
  touch(db, c.id);
  if (to !== from) {
    activity(db, c, actor.id, 'moved', `${LABEL[from]} → ${LABEL[to]}`);
    if (to === 'accepted') {
      send(audience(db, c).filter((u) => u !== actor.id), { event: 'card.done', key: `done:${c.id}:${now().slice(0, 16)}`, link: link(c), subject: `Done: ${c.title}`, text: `${actor.name} completed “${c.title}”${c.project_id ? ` on ${p.name}` : ''}.` });
      if (c.repeat) nextOccurrence(db, actor, c);
    } else send(watcherIds(db, c.id).filter((u) => u !== actor.id), { event: 'card.moved', key: `moved:${c.id}:${now().slice(0, 16)}`, link: link(c), subject: `${c.title} → ${LABEL[to]}`, text: `${actor.name} moved “${c.title}” to ${LABEL[to]}.` });
    // only the moves that ask someone to act are announced; routine moves stay quiet
    if (to === 'submitted' && set.qa_reviewer_id !== actor.id) send(set.qa_reviewer_id, { event: 'card.review', key: `review:${c.id}:${set.submitted_at}`, link: link(c), subject: `Review requested: ${c.title}`, text: `${actor.name} sent “${c.title}” (${p.name}) to you for internal review.` });
    if (from === 'submitted' && ['todo', 'in_progress'].includes(to) && c.owner_id && c.owner_id !== actor.id) send(c.owner_id, { event: 'card.changes', key: `changes:${c.id}:${now()}`, link: link(c), subject: `Changes requested: ${c.title}`, text: `${actor.name} sent “${c.title}” back for changes. See the comments on the card.` });
    if (to === 'ready' && c.owner_id && c.owner_id !== actor.id) send(c.owner_id, { event: 'card.passed', key: `passed:${c.id}:${set.review_passed_at}`, link: link(c), subject: `Review passed: ${c.title}`, text: `${actor.name} passed the internal review of “${c.title}”. It is ready to send.` });
  }
  return cardRow(db, db.prepare('SELECT * FROM deliverables WHERE id = ?').get(c.id));
}

export function setBlocked(db, actor, cardId, { reason } = {}) {
  const { c, onTeam, manage } = cardAccess(db, actor, cardId);
  if (!onTeam && !manage) throw forbid();
  const r = clip(reason, 200);
  if (r) db.prepare('UPDATE deliverables SET blocked_reason = ?, blocked_by = ?, blocked_at = ? WHERE id = ?').run(r, actor.id, now(), c.id);
  else db.prepare('UPDATE deliverables SET blocked_reason = NULL, blocked_by = NULL, blocked_at = NULL WHERE id = ?').run(c.id);
  touch(db, c.id); activity(db, c, actor.id, r ? 'blocked' : 'unblocked', r || null);
  return cardRow(db, db.prepare('SELECT * FROM deliverables WHERE id = ?').get(c.id));
}

// ------------------------------------------------------------- checklist --
export function addChecklistItem(db, actor, cardId, { text } = {}) {
  const { c, onTeam, manage } = cardAccess(db, actor, cardId); if (!onTeam && !manage) throw forbid();
  const t = clip(text, 200); if (!t) throw bad('Write the checklist item');
  const pos = (db.prepare('SELECT MAX(position) m FROM card_checklist WHERE card_id = ?').get(c.id).m ?? 0) + 1;
  const id = uid('chk_'); db.prepare('INSERT INTO card_checklist (id, tenant_id, card_id, text, position, created_at) VALUES (?,?,?,?,?,?)').run(id, c.tenant_id, c.id, t, pos, now());
  touch(db, c.id); return { id };
}
export function setChecklistItem(db, actor, itemId, { done, text, remove } = {}) {
  const it = db.prepare('SELECT * FROM card_checklist WHERE id = ? AND tenant_id = ?').get(itemId, actor.tenantId); if (!it) throw notFound();
  const { c, onTeam, manage } = cardAccess(db, actor, it.card_id); if (!onTeam && !manage) throw forbid();
  if (remove) db.prepare('DELETE FROM card_checklist WHERE id = ?').run(itemId);
  else {
    if (text != null) { const t = clip(text, 200); if (!t) throw bad('Write the checklist item'); db.prepare('UPDATE card_checklist SET text = ? WHERE id = ?').run(t, itemId); }
    if (done != null) { db.prepare('UPDATE card_checklist SET done_by = ?, done_at = ? WHERE id = ?').run(done ? actor.id : null, done ? now() : null, itemId); activity(db, c, actor.id, done ? 'ticked' : 'unticked', it.text); }
  }
  touch(db, c.id); return { ok: true };
}

// ------------------------------------------------------------------ links --
export function addLink(db, actor, cardId, { url, label } = {}) {
  const { c, onTeam, manage } = cardAccess(db, actor, cardId); if (!onTeam && !manage) throw forbid();
  if (!okUrl(url)) throw bad('Paste a full https:// link (Google Drive, Docs, Sheets or Slides)');
  const id = uid('lnk_'); db.prepare('INSERT INTO card_links (id, tenant_id, card_id, url, label, added_by, created_at) VALUES (?,?,?,?,?,?,?)').run(id, c.tenant_id, c.id, url.trim(), clip(label, 80) || null, actor.id, now());
  touch(db, c.id); activity(db, c, actor.id, 'linked a file', clip(label, 80) || null); return { id };
}
export function removeLink(db, actor, linkId) {
  const l = db.prepare('SELECT * FROM card_links WHERE id = ? AND tenant_id = ?').get(linkId, actor.tenantId); if (!l) throw notFound();
  const { c, onTeam, manage } = cardAccess(db, actor, l.card_id); if (!onTeam && !manage) throw forbid();
  db.prepare('DELETE FROM card_links WHERE id = ?').run(linkId); touch(db, c.id); return { ok: true };
}

// --------------------------------------------------------------- comments --
export function addComment(db, actor, cardId, { body, mentions = [] } = {}) {
  const { c, p } = cardAccess(db, actor, cardId);
  const t = clip(body, 4000); if (!t) throw bad('Write a comment');
  const id = uid('cmt_'); db.prepare('INSERT INTO card_comments (id, tenant_id, card_id, author_id, body, created_at) VALUES (?,?,?,?,?,?)').run(id, c.tenant_id, c.id, actor.id, t, now());
  activity(db, c, actor.id, 'commented');
  const send = alerts(db, actor.tenantId);
  recordMentions(db, actor, { projectId: c.project_id, userIds: mentions, cardId: c.id, commentId: id, send, where: c.project_id ? `on “${c.title}” (${p.name})` : `on the task “${c.title}”`, href: link(c, `&comment=${id}`),
    allowedIds: c.project_id ? null : involved(db, c) });
  // everyone else on the card hears about the comment once (people just mentioned are not emailed twice)
  send(audience(db, c).filter((u) => u !== actor.id), { event: 'card.comment', key: `comment:${id}`, link: link(c, `&comment=${id}`), subject: `${actor.name} commented on “${c.title}”`, text: `${actor.name}: ${t.slice(0, 300)}` });
  return { id };
}

// ------------------------------------------------------- personal queue --
/** For Home: my cards due soon or overdue, reviews I am asked for, mentions I have not opened. */
export function myCardItems(db, actor) {
  const today = todayIn(); const soon = new Date(Date.parse(`${today}T00:00:00Z`) + 7 * 864e5).toISOString().slice(0, 10);
  const visible = (pid) => !pid || canSeeProject(db, actor, pid);
  const items = [];
  // my open cards that are due within a week or overdue, blocked, or sent back to me from review
  const sentBack = db.prepare(`SELECT 1 FROM card_activity a WHERE a.card_id = ? AND a.action = 'moved' AND a.detail LIKE 'Internal review →%'
      AND a.created_at >= COALESCE((SELECT MAX(created_at) FROM card_activity WHERE card_id = a.card_id AND action = 'moved' AND detail LIKE '%→ Internal review'), '')`);
  for (const c of db.prepare(`SELECT d.*, p.name project FROM deliverables d LEFT JOIN projects p ON p.id = d.project_id WHERE d.tenant_id = ? AND (d.owner_id = ? OR d.id IN (SELECT card_id FROM card_members WHERE user_id = ?))
      AND d.status IN ('todo','in_progress') ORDER BY COALESCE(d.due_date, '9999') LIMIT 40`).all(actor.tenantId, actor.id, actor.id)) {
    const back = !!sentBack.get(c.id);
    if (!(back || c.blocked_reason || (c.due_date && c.due_date <= soon)) || !visible(c.project_id)) continue;
    const where = c.project || (c.created_by && c.created_by !== actor.id ? `From ${userName(db, c.created_by)}` : 'Your tasks');
    items.push({ type: 'card', kind: back ? 'Changes requested' : c.blocked_reason ? 'Blocked' : 'Your task', title: c.title, detail: c.blocked_reason ? `${where} · blocked: ${c.blocked_reason}` : where,
      due: c.due_date, link: link(c), action: back ? 'See the feedback' : 'Open task', scope: 'mine' });
  }
  for (const c of db.prepare(`SELECT d.*, p.name project FROM deliverables d LEFT JOIN projects p ON p.id = d.project_id WHERE d.tenant_id = ? AND d.status = 'submitted' AND d.qa_reviewer_id = ? AND COALESCE(d.owner_id, '') != ?`).all(actor.tenantId, actor.id, actor.id)) {
    if (!visible(c.project_id)) continue;
    items.push({ type: 'card_review', kind: 'Review requested', title: `Review “${c.title}”`, detail: `${c.project || 'Task'} · from ${userName(db, c.submitted_by || c.owner_id) || 'the team'}`, due: c.due_date, link: link(c), action: 'Review', scope: 'mine' });
  }
  for (const m of db.prepare(`SELECT m.*, u.name by_name, p.name project, d.title card_title, d.project_id card_project FROM mentions m JOIN users u ON u.id = m.by_id LEFT JOIN projects p ON p.id = m.project_id LEFT JOIN deliverables d ON d.id = m.card_id
      WHERE m.user_id = ? AND m.seen_at IS NULL ORDER BY m.created_at DESC LIMIT 10`).all(actor.id)) {
    if (m.project_id && !visible(m.project_id)) continue;
    const where = m.card_id ? `on “${m.card_title}”` : 'in the project discussion';
    const l = m.card_id ? (m.card_project ? `#/project/${m.card_project}/board?card=${m.card_id}` : `#/tasks?card=${m.card_id}`) : `#/project/${m.project_id}/discussion?m=${m.message_id}`;
    items.push({ type: 'mention', kind: 'Mentioned you', title: `${m.by_name} mentioned you ${where}`, detail: m.project, link: l, action: 'Open', scope: 'mine' });
  }
  return items;
}

/** Daily: the owner hears once when a card is due tomorrow and once when it becomes overdue. */
export function remindCardsDue(db, tenantId) {
  // Reminder per card, like Trello: 1 day before (default), 2 days before, on the day, or none. Overdue once.
  // The assignee and the card's members are told; each reminder is sent once.
  const today = todayIn(); const plus = (n) => new Date(Date.parse(`${today}T00:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
  for (const c of db.prepare("SELECT d.*, COALESCE(p.name, 'your task list') project FROM deliverables d LEFT JOIN projects p ON p.id = d.project_id WHERE d.tenant_id = ? AND d.owner_id IS NOT NULL AND d.status IN ('todo','in_progress') AND d.due_date IS NOT NULL AND d.due_date <= ? AND (p.id IS NULL OR p.status = 'active')").all(tenantId, plus(2))) {
    const r = c.reminder || '1d'; if (r === 'none') continue;
    const overdue = c.due_date < today; const lead = { same: 0, '1d': 1, '2d': 2 }[r];
    if (!overdue && c.due_date !== plus(lead)) continue;
    const when = overdue ? `was due ${c.due_date}` : lead === 0 ? 'is due today' : lead === 1 ? 'is due tomorrow' : `is due on ${c.due_date}`;
    notify(db, { tenantId, to: [c.owner_id, ...memberIds(db, c.id)], event: overdue ? 'card.overdue' : 'card.due', key: `${overdue ? 'overdue' : `due${lead}`}:${c.id}:${c.due_date}`, link: link(c),
      subject: overdue ? `Overdue: ${c.title}` : `${lead === 0 ? 'Due today' : lead === 1 ? 'Due tomorrow' : 'Due soon'}: ${c.title}`, text: `“${c.title}” on ${c.project} ${when}.` });
  }
}

/** Search: cards in projects the person can open. */
export function searchCards(db, actor, q) {
  const like = `%${q.replace(/[%_]/g, '')}%`;
  return db.prepare(`SELECT d.id, d.title, d.project_id, d.status, d.owner_id, d.created_by, d.qa_reviewer_id, COALESCE(p.name, 'Tasks') project FROM deliverables d LEFT JOIN projects p ON p.id = d.project_id
      WHERE d.tenant_id = ? AND d.status != 'cancelled' AND (d.title LIKE ? OR d.description LIKE ?) ORDER BY d.updated_at DESC LIMIT 40`).all(actor.tenantId, like, like)
    .filter((c) => canSeeCard(db, actor, c)).slice(0, 10).map((c) => ({ id: c.id, title: c.title, project: c.project, status: LABEL[statusOf(c.status)], link: link(c) }));
}

// ------------------------------------------------------------ daily tasks --
// My Work → Tasks: one Trello-style board per person with three columns. It shows tasks assigned to me (from
// anyone, with or without a project) and, in "Assigned by me", what I handed to colleagues. Project cards keep
// their project's review rules: Doing covers In progress, Internal review and Ready to send.
export const TASK_COLUMNS = [{ key: 'todo', label: 'To do' }, { key: 'doing', label: 'Doing' }, { key: 'done', label: 'Done' }];
const columnOf = (status) => (status === 'todo' ? 'todo' : status === 'accepted' || status === 'done' ? 'done' : 'doing');

export function createTask(db, actor, b = {}) {
  if (b.project_id) return createCard(db, actor, b.project_id, b);
  const title = clip(b.title, 160); if (!title) throw bad('Give the task a title');
  const owner = b.owner_id || actor.id;
  if (!db.prepare('SELECT 1 FROM users WHERE id = ? AND tenant_id = ? AND active = 1').get(owner, actor.tenantId)) throw bad('Assign it to a colleague');
  const due = b.due_date === null ? null : b.due_date || todayIn(); // daily by default: due today
  if (due && !isDate(due)) throw bad('Due date must be a date');
  const status = ['todo', 'in_progress'].includes(b.status) ? b.status : 'todo';
  const pos = (db.prepare('SELECT MAX(position) m FROM deliverables WHERE project_id IS NULL AND status = ? AND tenant_id = ?').get(status, actor.tenantId).m ?? 0) + 1;
  const id = uid('dlv_'); const t = now();
  const repeat = b.repeat && REPEAT.includes(b.repeat) ? b.repeat : null;
  db.prepare(`INSERT INTO deliverables (id, tenant_id, project_id, title, due_date, status, owner_id, position, created_by, created_at, updated_at, description, labels_json, repeat)
      VALUES (?,?,NULL,?,?,?,?,?,?,?,?,?,?,?)`).run(id, actor.tenantId, title, due, status, owner, pos, actor.id, t, t, clip(b.description, 4000) || null, JSON.stringify(cleanLabels(b.labels || [])), repeat);
  const c = db.prepare('SELECT * FROM deliverables WHERE id = ?').get(id);
  activity(db, c, actor.id, 'created', owner !== actor.id ? `assigned to ${userName(db, owner)}` : null);
  if (owner !== actor.id) alerts(db, actor.tenantId)(owner, { event: 'card.assigned', key: `assign:${id}:${owner}`, link: link(c), subject: `New task from ${actor.name}: ${title}`, text: `${actor.name} assigned you a task: “${title}”${due ? `, due ${due}` : ''}.` });
  return cardRow(db, c);
}

/** view: 'mine' (assigned to me) | 'assigned' (I gave to others) | 'all' (both) */
export function myBoard(db, actor, { view = 'mine' } = {}) {
  const since = new Date(Date.now() - (view === 'archived' ? 90 : 14) * 864e5).toISOString(); // Done keeps two weeks; archive three months
  const mineSql = '(d.owner_id = ? OR d.id IN (SELECT card_id FROM card_members WHERE user_id = ?))';
  const where = view === 'assigned' ? 'd.created_by = ? AND COALESCE(d.owner_id, \'\') != ?' : view === 'all' || view === 'archived' ? `(${mineSql} OR d.created_by = ?)` : mineSql;
  const args = view === 'all' || view === 'archived' ? [actor.id, actor.id, actor.id] : [actor.id, actor.id];
  const archived = view === 'archived';
  const rows = db.prepare(`SELECT d.* FROM deliverables d LEFT JOIN projects p ON p.id = d.project_id WHERE d.tenant_id = ? AND ${where} AND d.status ${archived ? "= 'cancelled' AND d.project_id IS NULL" : "!= 'cancelled'"}
      AND (${archived ? "COALESCE(d.updated_at, '') >= ?" : "d.status NOT IN ('accepted','done') OR COALESCE(d.updated_at, d.created_at, '') >= ?"}) AND (p.id IS NULL OR p.status = 'active')
      ORDER BY COALESCE(d.position, 1e9), COALESCE(d.due_date, '9999')`).all(actor.tenantId, ...args, since)
    .filter((c) => canSeeCard(db, actor, c));
  const cards = rows.map((c) => ({ ...cardRow(db, c), column: columnOf(c.status), stage: statusOf(c.status) }));
  const people = db.prepare('SELECT id, name FROM users WHERE tenant_id = ? AND active = 1 ORDER BY name').all(actor.tenantId);
  const projects = db.prepare("SELECT p.id, p.name FROM projects p WHERE p.tenant_id = ? AND p.kind = 'engagement' AND p.status = 'active' ORDER BY p.name").all(actor.tenantId).filter((p) => canSeeProject(db, actor, p.id));
  return { columns: TASK_COLUMNS, cards, people, projects, today: todayIn(), view, stages: LABEL };
}

/** Move on the daily board. Project cards go through moveCard, so their review rules still apply. */
export function moveTask(db, actor, cardId, { column, before_id = null, after_id = null, rev } = {}) {
  const { c } = cardAccess(db, actor, cardId);
  if (!['todo', 'doing', 'done'].includes(column)) throw bad('Unknown column');
  const cur = statusOf(c.status);
  const status = column === 'todo' ? 'todo' : column === 'done' ? 'accepted' : (['submitted', 'ready'].includes(cur) ? cur : 'in_progress');
  if (c.project_id && column === 'done' && cur !== 'ready' && c.qa_reviewer_id) throw bad('This project task has a reviewer: send it to internal review on the project board first');
  return { ...moveCard(db, actor, cardId, { status, before_id, after_id, rev }), column };
}

/** Archive a task outside a project (its owner or creator). Project cards are not archived from here. */
export function archiveTask(db, actor, cardId) {
  const { c, manage } = cardAccess(db, actor, cardId);
  if (c.project_id) throw bad('Project cards stay on the project board');
  if (!manage) throw forbid();
  db.prepare("UPDATE deliverables SET status = 'cancelled', rev = rev + 1, updated_at = ? WHERE id = ?").run(now(), c.id);
  activity(db, c, actor.id, 'archived');
  return { ok: true };
}

// ------------------------------------------------- Trello extras --
/** Next date for a repeating card. */
export function nextDate(from, repeat) {
  const d = new Date(`${from}T00:00:00Z`);
  if (repeat === 'daily') d.setUTCDate(d.getUTCDate() + 1);
  else if (repeat === 'weekdays') { do d.setUTCDate(d.getUTCDate() + 1); while ([5, 6].includes(d.getUTCDay())); } // Jordan: Fri and Sat off
  else if (repeat === 'weekly') d.setUTCDate(d.getUTCDate() + 7);
  else if (repeat === 'monthly') d.setUTCMonth(d.getUTCMonth() + 1);
  return d.toISOString().slice(0, 10);
}
/** When a repeating card is done, the next one appears in To do with the same labels, members and checklist (unticked). */
function nextOccurrence(db, actor, c) {
  if (db.prepare("SELECT 1 FROM deliverables WHERE repeat_of = ? AND status != 'cancelled'").get(c.id)) return null;
  let due = nextDate(c.due_date || todayIn(), c.repeat);
  while (due < todayIn()) due = nextDate(due, c.repeat);
  const id = uid('dlv_'); const t = now();
  db.prepare(`INSERT INTO deliverables (id, tenant_id, project_id, workstream, title, due_date, status, owner_id, qa_reviewer_id, position, created_by, created_at, updated_at, description, labels_json, reminder, repeat, repeat_of)
      VALUES (?,?,?,?,?,?, 'todo', ?,?,?,?,?,?,?,?,?,?,?)`).run(id, c.tenant_id, c.project_id, c.workstream, c.title, due, c.owner_id, c.qa_reviewer_id,
    (db.prepare("SELECT MAX(position) m FROM deliverables WHERE project_id IS ? AND status = 'todo'").get(c.project_id).m ?? 0) + 1, c.created_by || actor.id, t, t, c.description, c.labels_json, c.reminder, c.repeat, c.id);
  for (const m of memberIds(db, c.id)) db.prepare('INSERT INTO card_members (card_id, user_id, added_by, added_at) VALUES (?,?,?,?)').run(id, m, actor.id, t);
  for (const w of watcherIds(db, c.id)) db.prepare('INSERT INTO card_watchers (card_id, user_id, added_at) VALUES (?,?,?)').run(id, w, t);
  for (const it of db.prepare('SELECT text, position FROM card_checklist WHERE card_id = ? ORDER BY position').all(c.id)) db.prepare('INSERT INTO card_checklist (id, tenant_id, card_id, text, position, created_at) VALUES (?,?,?,?,?,?)').run(uid('chk_'), c.tenant_id, id, it.text, it.position, t);
  activity(db, { id, tenant_id: c.tenant_id }, actor.id, 'created', `repeats ${c.repeat} — next after “${c.title}”`);
  return id;
}
export function watchCard(db, actor, cardId, on = true) {
  const { c } = cardAccess(db, actor, cardId);
  if (on) db.prepare('INSERT OR IGNORE INTO card_watchers (card_id, user_id, added_at) VALUES (?,?,?)').run(c.id, actor.id, now());
  else db.prepare('DELETE FROM card_watchers WHERE card_id = ? AND user_id = ?').run(c.id, actor.id);
  return { watching: !!on };
}
/** Copy a card to my own list (title, description, labels, checklist — unticked). */
export function copyTask(db, actor, cardId) {
  const { c } = cardAccess(db, actor, cardId);
  const n = createTask(db, actor, { title: `${c.title} (copy)`.slice(0, 160), due_date: c.due_date, description: c.description, labels: c.labels_json ? JSON.parse(c.labels_json) : [] });
  for (const it of db.prepare('SELECT text, position FROM card_checklist WHERE card_id = ? ORDER BY position').all(c.id)) db.prepare('INSERT INTO card_checklist (id, tenant_id, card_id, text, position, created_at) VALUES (?,?,?,?,?,?)').run(uid('chk_'), c.tenant_id, n.id, it.text, it.position, now());
  return n;
}
/** Move a personal task onto a project board I am on. Everyone on it must be on the project. */
export function moveToProject(db, actor, cardId, projectId) {
  const { c, manage } = cardAccess(db, actor, cardId);
  if (c.project_id) throw bad('This card is already on a project board');
  if (!manage) throw forbid();
  const acc = projectAccess(db, actor, projectId); if (!acc.onTeam && !acc.manage) throw forbid();
  const team = participants(db, projectId);
  const outside = [c.owner_id, ...memberIds(db, c.id)].filter((u) => u && !team.includes(u));
  if (outside.length) throw bad(`${outside.map((u) => userName(db, u)).join(', ')} ${outside.length === 1 ? 'is' : 'are'} not on that project`);
  db.prepare('UPDATE deliverables SET project_id = ?, position = ?, rev = rev + 1, updated_at = ? WHERE id = ?').run(projectId, (db.prepare('SELECT MAX(position) m FROM deliverables WHERE project_id = ?').get(projectId).m ?? 0) + 1, now(), c.id);
  activity(db, c, actor.id, 'moved to project', acc.p.name);
  return { project_id: projectId };
}
export function restoreTask(db, actor, cardId) {
  const { c, manage } = cardAccess(db, actor, cardId);
  if (c.status !== 'cancelled') throw bad('Not archived');
  if (!manage) throw forbid();
  db.prepare("UPDATE deliverables SET status = 'todo', rev = rev + 1, updated_at = ? WHERE id = ?").run(now(), c.id);
  activity(db, c, actor.id, 'restored');
  return { ok: true };
}

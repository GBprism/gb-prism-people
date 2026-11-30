// My Work → Tasks: a Trello-style daily board. To do → Doing → Done.
// Add a card at the bottom of a column — type "@Tamer" to assign, "today", "tomorrow" or a weekday for the due
// date, and "#Urgent" for a label. Drag cards, or open one and change its column (works on a phone and with a
// keyboard; Alt + ← / → on a focused card). Project tasks assigned to you show here too and open on their board.
import { h, icon, button, emptyState, filterChips, select, input, textarea, field, toast, openDrawer, avatar } from '/ui.js';
import { composer, renderRich } from '/rich.js';

const d0 = (s) => new Date(`${s}T00:00:00`);
const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const fmtShort = (s) => d0(s).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
const when = (x) => new Date(x).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const LABEL_NAMES = ['', 'Client', 'Internal', 'Research', 'Waiting', 'Urgent', 'Admin'];
const hashColor = (t) => { const k = LABEL_NAMES.findIndex((n) => n.toLowerCase() === t.toLowerCase()); if (k > 0) return k; let x = 0; for (const c of t) x = (x * 31 + c.charCodeAt(0)) % 997; return (x % 6) + 1; };

/** "Draft RACI @Tamer tomorrow #Urgent" → { title, owner_id, due_date, labels } */
export function parseQuickAdd(text, people, today) {
  let t = ` ${text} `; let owner = null; let due; const labels = [];
  const p = people.slice().sort((a, b) => b.name.length - a.name.length).find((x) => new RegExp(`@(${x.name}|${x.name.split(' ')[0]})\\b`, 'i').test(t));
  if (p) { owner = p.id; t = t.replace(new RegExp(`@(${p.name}|${p.name.split(' ')[0]})\\b`, 'i'), ' '); }
  t = t.replace(/#([\w-]{1,24})/g, (_, l) => { labels.push({ text: l, color: hashColor(l) }); return ' '; });
  const td = d0(today);
  t = t.replace(/\b(today|tomorrow|tmrw|no date|sun(?:day)?|mon(?:day)?|tue(?:sday)?|wed(?:nesday)?|thu(?:rsday)?|fri(?:day)?|sat(?:urday)?)\b/i, (m) => {
    const w = m.toLowerCase();
    if (w === 'today') due = today; else if (w === 'no date') due = null; else if (w.startsWith('tom') || w === 'tmrw') { const d = new Date(td); d.setDate(d.getDate() + 1); due = iso(d); }
    else { const k = DAYS.indexOf(w.slice(0, 3)); const d = new Date(td); const add = (k - d.getDay() + 7) % 7 || 7; d.setDate(d.getDate() + add); due = iso(d); }
    return ' ';
  });
  return { title: t.replace(/\s+/g, ' ').trim(), owner_id: owner, due_date: due, labels };
}

export async function tasksScreen({ api, me, query = '' }) {
  const params = new URLSearchParams(query);
  let view = ['assigned', 'all'].includes(params.get('view')) ? params.get('view') : 'mine';
  let when_ = 'any';
  let v;
  const team = await api('/api/team').catch(() => []);
  const photo = (id, name) => team.find((p) => p.id === id) || { name: name || '?' };
  const status = h('div', { class: 'board-status', role: 'status', 'aria-live': 'polite' });
  const boardEl = h('div', { class: 'board tboard', role: 'region', 'aria-label': 'Tasks board' });
  const chips = h('div', { class: 'toolbar' });
  const say = (text) => { status.replaceChildren(h('div', { class: 'banner banner-danger' }, icon('circle-alert'), h('span', {}, text))); setTimeout(() => status.replaceChildren(), 8000); };
  const weekEnd = () => { const d = d0(v.today); d.setDate(d.getDate() + (6 - d.getDay() + 7) % 7); return iso(d); };
  const shown = (c) => when_ === 'any' || (when_ === 'today' ? c.due_date && c.due_date <= v.today && c.column !== 'done' : when_ === 'week' ? c.due_date && c.due_date <= weekEnd() : c.due_date && c.due_date < v.today && c.column !== 'done');
  async function load() { v = await api(`/api/tasks?view=${view}`); draw(); }

  async function move(card, column, pos = {}) {
    const saved = v.cards.map((c) => ({ ...c })); const c = v.cards.find((x) => x.id === card.id); const from = c.column;
    c.column = column; draw();
    try { await api(`/api/tasks/${card.id}/move`, { method: 'POST', body: { column, before_id: pos.before || null, after_id: pos.after || null, rev: c.rev } }); await load(); document.querySelector(`[data-card="${card.id}"]`)?.focus(); }
    catch (e) { v.cards = saved; draw(); say(`“${c.title}” stayed in ${v.columns.find((k) => k.key === from).label}: ${e.message}`); if (e.status === 409) load(); }
  }

  function cardEl(c) {
    const overdue = c.due_date && c.due_date < v.today && c.column !== 'done'; const isToday = c.due_date === v.today && c.column !== 'done';
    const el = h('li', { class: 'board-card-wrap' }, h('div', { role: 'button', tabindex: '0', class: 'board-card tcard', draggable: 'true', 'data-card': c.id,
      'aria-label': `${c.title}${c.project ? `, ${c.project}` : ''}${c.owner ? `, assigned to ${c.owner}` : ''}${c.due_date ? `, due ${fmtShort(c.due_date)}` : ''}. Enter to open; Alt and arrow keys to move.`,
      onclick: () => open(c), onkeydown: (e) => { if (!e.altKey && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); open(c); return; } if (!e.altKey) return; const i = v.columns.findIndex((k) => k.key === c.column); const n = e.key === 'ArrowRight' ? i + 1 : e.key === 'ArrowLeft' ? i - 1 : -1; if (n >= 0 && n < 3) { e.preventDefault(); move(c, v.columns[n].key); } },
      ondragstart: (e) => { e.dataTransfer.setData('text/plain', c.id); el.classList.add('is-dragging'); }, ondragend: () => el.classList.remove('is-dragging') },
    c.labels.length ? h('span', { class: 'tlabels' }, c.labels.map((l) => h('span', { class: `tlabel block-${l.color}`, title: l.text }, l.text))) : null,
    h('span', { class: 'card-title' }, c.title),
    c.project ? h('span', { class: 'tproject' }, icon('briefcase'), c.project, c.stage && c.column === 'doing' && c.stage !== 'in_progress' ? ` · ${v.stages[c.stage]}` : '') : null,
    h('span', { class: 'card-foot' },
      c.due_date ? h('span', { class: `tdue${c.column === 'done' ? ' is-done' : overdue ? ' is-late' : isToday ? ' is-today' : ''}` }, icon('clock'), isToday ? 'Today' : fmtShort(c.due_date)) : null,
      c.checklist.total ? h('span', { class: `card-meta${c.checklist.done === c.checklist.total ? ' is-done' : ''}` }, icon('list-checks'), `${c.checklist.done}/${c.checklist.total}`) : null,
      c.links ? h('span', { class: 'card-meta' }, icon('paperclip'), String(c.links)) : null,
      c.comments ? h('span', { class: 'card-meta' }, icon('messages-square'), String(c.comments)) : null,
      h('span', { class: 'tavatars' },
        c.owner ? h('span', { title: `Assigned to ${c.owner}` }, avatar(photo(c.owner_id, c.owner), 'sm')) : null),
    ), c.created_by && c.created_by !== c.owner_id ? h('span', { class: 'tfrom muted' }, c.owner_id === me.id ? `From ${c.creator}` : `For ${c.owner}`) : null));
    return el;
  }

  function addBox(col) {
    const box = h('div', { class: 'add-task' });
    const reset = () => box.replaceChildren(h('button', { type: 'button', class: 'add-task-btn', onclick: openForm }, icon('plus'), 'Add a card'));
    function openForm() {
      const t = textarea({ rows: 2, class: 'textarea', placeholder: 'Task — @name to assign, “tomorrow” or a weekday, #label', 'aria-label': `New card in ${col.label}` });
      const hint = h('p', { class: 'muted small' });
      const preview = () => { const p = parseQuickAdd(t.value, v.people, v.today); hint.textContent = [p.owner_id ? `→ ${v.people.find((x) => x.id === p.owner_id).name}` : '→ you', p.due_date === null ? 'no date' : `due ${p.due_date ? fmtShort(p.due_date) : 'today'}`, ...p.labels.map((l) => `#${l.text}`)].join(' · '); };
      const save = async () => {
        const p = parseQuickAdd(t.value, v.people, v.today); if (!p.title) return reset();
        try { await api('/api/tasks', { method: 'POST', body: { ...p, status: col.key === 'doing' ? 'in_progress' : 'todo', owner_id: p.owner_id || (view === 'assigned' ? null : me.id) || me.id } }); toast(p.owner_id && p.owner_id !== me.id ? `Assigned to ${v.people.find((x) => x.id === p.owner_id).name}` : 'Card added'); await load(); }
        catch (e) { toast(e.message, 'danger'); }
      };
      t.addEventListener('input', preview);
      t.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); save(); } if (e.key === 'Escape') reset(); });
      box.replaceChildren(t, hint, h('div', { class: 'row' }, button('Add card', { size: 'sm', variant: 'primary', onClick: save }), button('', { size: 'sm', variant: 'ghost', iconName: 'x', ariaLabel: 'Cancel', onClick: reset })));
      preview(); t.focus();
    }
    reset(); return box;
  }

  function columnEl(col) {
    const cards = v.cards.filter((c) => c.column === col.key && shown(c));
    const list = h('ul', { class: 'board-list', 'aria-label': col.label }, cards.map(cardEl));
    list.addEventListener('dragover', (e) => { e.preventDefault(); list.classList.add('is-over'); });
    list.addEventListener('dragleave', () => list.classList.remove('is-over'));
    list.addEventListener('drop', (e) => {
      e.preventDefault(); list.classList.remove('is-over');
      const id = e.dataTransfer.getData('text/plain'); const card = v.cards.find((x) => x.id === id); if (!card) return;
      const others = [...list.querySelectorAll('.board-card')].filter((b) => b.dataset.card !== id);
      const next = others.find((b) => { const r = b.getBoundingClientRect(); return e.clientY < r.top + r.height / 2; });
      move(card, col.key, { before: next?.dataset.card, after: !next && others.length ? others.at(-1).dataset.card : null });
    });
    return h('section', { class: `board-col tcol tcol-${col.key}`, 'aria-label': `${col.label}, ${cards.length}` },
      h('header', { class: 'board-col-head' }, h('h2', {}, col.label), h('span', { class: 'col-count' }, String(cards.length))), list, col.key !== 'done' ? addBox(col) : null);
  }

  function draw() {
    const count = (f) => v.cards.filter(f).length;
    chips.replaceChildren(
      filterChips([{ value: 'mine', label: 'Assigned to me' }, { value: 'assigned', label: 'Assigned by me' }, { value: 'all', label: 'Both' }], view, (x) => { view = x; history.replaceState(null, '', `#/tasks?view=${x}`); load(); }),
      filterChips([{ value: 'any', label: 'Any date' }, { value: 'today', label: 'Today', count: count((c) => c.due_date && c.due_date <= v.today && c.column !== 'done') }, { value: 'week', label: 'This week' }, { value: 'overdue', label: 'Overdue', count: count((c) => c.due_date && c.due_date < v.today && c.column !== 'done') }], when_, (x) => { when_ = x; draw(); }));
    boardEl.replaceChildren(...v.columns.map(columnEl));
    if (!v.cards.length) boardEl.append(h('div', { class: 'tempty' }, emptyState({ iconName: 'list-checks', title: view === 'assigned' ? 'You have not assigned anything yet' : 'No tasks yet', text: 'Click “Add a card”. Type @ and a name to assign it to a colleague.' })));
  }

  async function open(card) {
    if (card.project_id) { location.hash = `#/project/${card.project_id}/board?card=${card.id}`; return; }
    let d; try { d = await api(`/api/cards/${card.id}`); } catch (e) { return say(e.status === 404 ? 'That task does not exist or is not yours to open.' : e.message); }
    history.replaceState(null, '', `#/tasks?card=${card.id}${view !== 'mine' ? `&view=${view}` : ''}`);
    let close;
    const refresh = async () => { close?.(); await load(); open(card); };
    const rev = () => v.cards.find((x) => x.id === card.id)?.rev ?? d.rev;
    const patch = async (body) => { try { await api(`/api/cards/${card.id}`, { method: 'PATCH', body: { ...body, rev: rev() } }); await load(); toast('Saved'); } catch (e) { toast(e.message, 'danger'); if (e.status === 409) refresh(); } };
    const title = input({ id: 'tk-title', value: d.title, onchange: (e) => patch({ title: e.target.value }) });
    const col = select(v.columns.map((k) => [k.key, k.label]), { id: 'tk-col', onchange: async (e) => { const to = e.target.value; close(); await move(card, to); open(card); } }); col.value = card.column;
    const owner = select(v.people.map((p) => [p.id, p.name]), { id: 'tk-owner', onchange: (e) => patch({ owner_id: e.target.value }) }); owner.value = d.owner_id || me.id;
    const due = input({ id: 'tk-due', type: 'date', value: d.due_date || '', onchange: (e) => patch({ due_date: e.target.value || null }) });
    const desc = textarea({ id: 'tk-desc', rows: 3, placeholder: 'Add a more detailed description…', onchange: (e) => patch({ description: e.target.value }) }, d.description || '');
    // labels
    const labels = d.labels.map((l) => ({ ...l }));
    const labelBox = h('div', { class: 'tlabel-edit' });
    const drawLabels = () => labelBox.replaceChildren(...labels.map((l, i) => h('span', { class: `tlabel big block-${l.color}` }, l.text || ' ', h('button', { type: 'button', class: 'tlabel-x', 'aria-label': `Remove label ${l.text}`, onclick: () => { labels.splice(i, 1); drawLabels(); patch({ labels }); } }, '×'))),
      ...[1, 2, 3, 4, 5, 6].map((n) => h('button', { type: 'button', class: `tlabel-add block-${n}`, 'aria-label': `Add ${LABEL_NAMES[n]} label`, title: LABEL_NAMES[n], onclick: () => { labels.push({ color: n, text: LABEL_NAMES[n] }); drawLabels(); patch({ labels }); } }, '+')));
    drawLabels();
    const chk = h('ul', { class: 'card-checklist' }, d.checklist_items.map((i) => h('li', {}, h('label', { class: 'check-row' }, h('input', { type: 'checkbox', checked: !!i.done_at, onchange: async (e) => { try { await api(`/api/checklist/${i.id}`, { method: 'PATCH', body: { done: e.target.checked } }); await load(); } catch (err) { e.target.checked = !e.target.checked; toast(err.message, 'danger'); } } }), h('span', {}, i.text)))));
    const newItem = input({ class: 'input input-sm', placeholder: 'Add an item', 'aria-label': 'New checklist item' });
    newItem.addEventListener('keydown', async (e) => { if (e.key === 'Enter' && newItem.value.trim()) { await api(`/api/cards/${card.id}/checklist`, { method: 'POST', body: { text: newItem.value } }); refresh(); } });
    const linkUrl = input({ class: 'input input-sm', type: 'url', placeholder: 'https://docs.google.com/…', 'aria-label': 'Link' });
    const involved = v.people.filter((p) => [d.owner_id, d.created_by].includes(p.id) && p.id !== me.id);
    const box = composer({ people: involved, cards: [], placeholder: 'Write a comment…', label: 'Comment' });
    close = openDrawer({ title: d.title, iconName: 'list-checks', body: h('div', { class: 'stack card-detail' },
      d.created_by && d.created_by !== d.owner_id ? h('p', { class: 'muted' }, `Assigned by ${d.creator} to ${d.owner}`) : null,
      field({ label: 'Title', id: 'tk-title', control: title }),
      h('div', { class: 'form-grid' }, field({ label: 'Column', id: 'tk-col', control: col }), field({ label: 'Due date', id: 'tk-due', control: due }), field({ label: 'Assigned to', id: 'tk-owner', control: owner })),
      h('h3', { class: 'kv-head' }, 'Labels'), labelBox,
      field({ label: 'Description', id: 'tk-desc', control: desc }),
      h('h3', { class: 'kv-head' }, `Checklist ${d.checklist.total ? `(${d.checklist.done}/${d.checklist.total})` : ''}`), chk, newItem,
      h('h3', { class: 'kv-head' }, 'Attachments'), h('ul', { class: 'card-files' }, d.drive_url ? h('li', {}, h('a', { href: d.drive_url, target: '_blank', rel: 'noopener' }, icon('folder-open'), ' File')) : null, d.link_items.map((l) => h('li', {}, h('a', { href: l.url, target: '_blank', rel: 'noopener' }, icon('external-link'), ` ${l.label || l.url.slice(0, 40)}`)))),
      h('div', { class: 'edit-row' }, linkUrl, button('Attach link', { size: 'sm', iconName: 'paperclip', onClick: async () => { try { await api(`/api/cards/${card.id}/links`, { method: 'POST', body: { url: linkUrl.value } }); refresh(); } catch (e) { toast(e.message, 'danger'); } } })),
      h('h3', { class: 'kv-head' }, 'Comments'), h('ol', { class: 'card-comments' }, d.comment_items.map((k) => h('li', {}, h('div', { class: 'comment-head' }, avatar(photo(k.author_id, k.author), 'sm'), h('strong', {}, k.author), h('time', { class: 'muted' }, when(k.created_at))), h('p', {}, renderRich(k.body, { people: v.people }))))),
      box.el, h('div', { class: 'row' }, button('Comment', { variant: 'primary', iconName: 'send', onClick: async () => { const body = box.value(); if (!body) return; try { await api(`/api/cards/${card.id}/comments`, { method: 'POST', body: { body, mentions: box.mentions() } }); box.clear(); refresh(); } catch (e) { toast(e.message, 'danger'); } } })),
      h('details', { class: 'card-activity' }, h('summary', {}, 'Activity'), h('ul', {}, d.activity.map((a) => h('li', {}, h('strong', {}, a.actor || ''), ` ${a.action}${a.detail ? `: ${a.detail}` : ''} `, h('time', { class: 'muted' }, when(a.created_at)))))),
      button('Archive', { size: 'sm', variant: 'ghost', iconName: 'trash-2', onClick: async () => { try { await api(`/api/tasks/${card.id}/archive`, { method: 'POST' }); close(); toast('Archived'); load(); } catch (e) { toast(e.message, 'danger'); } } })) });
    document.querySelector('.drawer')?.classList.add('card-drawer');
  }

  await load();
  const root = h('div', { class: 'stack tasks-page' }, chips, status, boardEl,
    h('p', { class: 'muted small' }, icon('info'), ' Tip: “Draft the RACI @Tamer thursday #Client” adds a card for Tamer due Thursday with a Client label. Tasks are due today unless you say otherwise. Only you and the person you assign can see a task.'));
  const cid = params.get('card'); if (cid) { const c = v.cards.find((x) => x.id === cid) || { id: cid, project_id: null, column: 'todo' }; setTimeout(() => open(c), 0); }
  root.modern = true;
  return root;
}

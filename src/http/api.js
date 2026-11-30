// API routes. Every handler receives the authenticated actor; authorization is
// enforced inside the domain functions (record level) and here (role level).
import { Router } from './router.js';
import { P, bad, forbid, notFound, J, uid, now, audit, tx } from '../db.js';
import { loadActor, isOps, has, planAccess, currentEmployment, leaveAccess, assertTenantUsers } from '../domain/authz.js';
import * as perf from '../domain/performance.js';
import * as leave from '../domain/leave.js';
import * as proj from '../domain/projects.js';
import * as ai from '../domain/ai.js';
import * as week from '../domain/myweek.js';
import * as pchg from '../domain/projectchanges.js';
import * as board from '../domain/board.js';
import * as hr from '../domain/hrrecords.js';
import * as perf2 from '../domain/perf/cycle.js';
import * as pout from '../domain/perf/outcomes.js';
import * as phist from '../imports/perf-history.js';
import * as ntf from '../domain/notifications.js';
import * as prof from '../domain/profiles.js';
import * as lib from '../domain/library.js';
import * as exp from '../domain/expenses.js';
import * as ts from '../domain/timesheets.js';
import * as wp from '../domain/workplace.js';
import { cvDeck } from '../domain/cv.js';
import * as office from '../domain/office.js';
import * as ev from '../domain/events.js';
import * as msg from '../domain/messages.js';
import * as gym from '../domain/gym.js';
import * as claude from '../domain/claude.js';
import { reports } from '../domain/reports.js';
import * as com from '../domain/commercial.js';
import * as staff from '../domain/staffing.js';
import * as pipe from '../domain/pipeline.js';
import * as srv from '../domain/surveys.js';
import * as life from '../domain/lifecycle.js';
import * as clo from '../domain/closeout.js';
import { notifyExternal } from '../domain/mailer.js';
import * as mailer from '../domain/mailer.js';
import { previewLeaveboard, applyLeaveboard, postOpeningBalances, reconcile, compareSnapshots } from '../imports/leaveboard.js';
import { previewPlans, applyPlans, previewHistory, applyHistory } from '../imports/pms.js';
import { previewGbForms, applyGbForms } from '../imports/gbform.js';
import { importGeminiLog } from '../imports/gemini.js';
import { getBatch, reverseBatch } from '../imports/batch.js';
import { fmtX100, toX100 } from '../domain/decimal.js';
import { todayIn } from '../domain/dates.js';

export function buildApi(db) {
  const r = new Router();
  const q = (ctx, k) => ctx.url.searchParams.get(k);

  // ------------------------------------------------------------ identity --
  r.get('/api/me', ({ actor }) => {
    const emp = currentEmployment(db, actor.id);
    const reviews = db.prepare('SELECT COUNT(*) n FROM plans WHERE reviewer_id = ?').get(actor.id).n;
    const approvals = db.prepare("SELECT COUNT(*) n FROM employments WHERE (manager_id = ? OR backup_approver_id = ?) AND effective_to IS NULL").get(actor.id, actor.id).n;
    const leads = db.prepare('SELECT COUNT(*) n FROM projects WHERE lead_user_id = ?').get(actor.id).n;
    return { id: actor.id, name: actor.name, email: actor.email, roles: [...actor.roles], title: emp?.title, view_as: actor.viewAs || null, google_slides: !!(process.env.GOOGLE_CLIENT_ID && process.env.BASE_URL), can_view_as: (actor.realRoles || [...actor.roles]).some((r) => r !== 'employee'),
      nav: { inbox: true, office: office.canOffice(db, actor), commercial: has(actor, 'partner'),
        pipeline: isOps(actor) || has(actor, 'partner') || !!db.prepare('SELECT 1 FROM proposals WHERE owner_user_id = ?').get(actor.id),
        offboarding: isOps(actor) || has(actor, 'partner') || !!db.prepare("SELECT 1 FROM offboardings o LEFT JOIN employments e ON e.user_id = o.user_id AND e.effective_to IS NULL WHERE o.status = 'open' AND (o.user_id = ? OR e.manager_id = ?)").get(actor.id, actor.id), calibration: has(actor, 'partner'), hr: hr.canAdmin(actor), founder: perf2.isFounder(db, actor), comp: pout.compAccess(db, actor), perf_admin: perf2.isFounder(db, actor) || has(actor, 'admin'), manager: has(actor, 'partner') || isOps(actor) || reviews > 0 || approvals > 0 || leads > 0, admin: isOps(actor), people: isOps(actor) || has(actor, 'partner') }, photo: prof.photoUrl(db, actor.id) };
  });

  // personal settings: email notifications on/off, walkthrough seen
  r.get('/api/me/prefs', ({ actor }) => Object.fromEntries(db.prepare("SELECT key, value_json FROM user_prefs WHERE user_id = ? AND key NOT LIKE 'ts_projects:%'").all(actor.id).map((x) => [x.key, JSON.parse(x.value_json)])));
  r.post('/api/me/prefs', ({ actor, body }) => {
    for (const [k, v] of Object.entries(body || {})) {
      if (!['email_notifications', 'tour_done'].includes(k)) throw bad('Unknown setting');
      db.prepare('INSERT INTO user_prefs (user_id, key, value_json) VALUES (?,?,?) ON CONFLICT(user_id, key) DO UPDATE SET value_json = excluded.value_json').run(actor.id, k, JSON.stringify(!!v));
    }
    return { ok: true };
  });

  // directory (names only) for pickers such as "who covers your work"
  r.get('/api/people', ({ actor }) => db.prepare('SELECT id, name FROM users WHERE tenant_id = ? AND active = 1 AND id != ? ORDER BY name').all(actor.tenantId, actor.id));

  // --------------------------------------------------------- HR profiles --
  // the person, People Ops/admin and partners only (enforced in the domain)
  r.get('/api/profile', ({ actor }) => prof.getProfile(db, actor, actor.id));
  r.get('/api/team', ({ actor }) => prof.teamDirectory(db, actor));
  r.get('/api/people/:id/photo', ({ actor, params }) => { const p = prof.getPhoto(db, actor, params.id); return { __raw: Buffer.from(p.data), contentType: p.mime, inline: true }; });
  r.post('/api/profiles/:id/photo', ({ actor, params, raw }) => prof.setPhoto(db, actor, params.id, raw), { raw: true });
  r.get('/api/profiles', ({ actor }) => prof.listProfiles(db, actor));
  r.get('/api/profiles/:id', ({ actor, params }) => prof.getProfile(db, actor, params.id));
  r.patch('/api/profiles/:id', ({ actor, params, body }) => prof.updateProfile(db, actor, params.id, body || {}, { source: 'Edited in GB Prism' }));

  // ----------------------------------------------------------------- home --
  r.get('/api/home', ({ actor }) => {
    const year = Number(todayIn().slice(0, 4));
    const plans = db.prepare(`SELECT p.id, p.state, c.name cycle, c.year, c.self_due FROM plans p JOIN cycles c ON c.id = p.cycle_id WHERE p.user_id = ? AND c.status != 'historical' ORDER BY c.year`).all(actor.id);
    const balances = leave.balancesForUser(db, actor, actor.id, year).filter((b) => b.tracks_balance).map((b) => ({ ...b, posted: fmtX100(b.posted_x100), pending: fmtX100(b.pending_x100), projected: fmtX100(b.projected_x100) }));
    const wfhType = db.prepare("SELECT id FROM leave_types WHERE tenant_id = ? AND code = 'WFH'").get(actor.tenantId);
    const month = todayIn().slice(0, 7);
    const pol = leave.activePolicy(db, actor.tenantId, todayIn());
    let offsiteUsed = 0;
    if (wfhType) for (const x of db.prepare("SELECT breakdown_json FROM leave_requests WHERE user_id = ? AND type_id = ? AND state IN ('submitted','approved')").all(actor.id, wfhType.id)) for (const d of P(x.breakdown_json).days) if (d.date.startsWith(month)) offsiteUsed += d.charge_x100;
    const requests = db.prepare("SELECT * FROM leave_requests WHERE user_id = ? ORDER BY start_date DESC LIMIT 5").all(actor.id).map((x) => leave.requestView(db, actor, x));
    const next = nextAction(actor, plans);
    const devActions = db.prepare("SELECT d.* FROM development_actions d JOIN plans p ON p.id = d.plan_id WHERE d.user_id = ? AND p.state IN ('released','acknowledged','closed') AND d.status IN ('open','in_progress')").all(actor.id);
    return { next, plans: plans.map((p) => ({ ...p, stateLabel: perf.STATE_LABEL[p.state] })), balances, offsite: { month, used: fmtX100(offsiteUsed), quota: pol.settings.offsite.monthlyQuota },
      policy_status: pol.status, requests, development_actions: devActions };
  });
  function nextAction(actor, plans) {
    const p = plans.find((x) => ['approved_plan', 'self_assessment'].includes(x.state));
    if (p) return { label: `Complete your ${p.cycle} self-assessment`, due: p.self_due, link: `#/review/${p.id}` };
    const rel = plans.find((x) => x.state === 'released');
    if (rel) return { label: 'Read and acknowledge your review result', link: `#/review/${rel.id}` };
    const draft = plans.find((x) => x.state === 'draft_plan');
    if (draft) return { label: `Finish your ${draft.cycle} goals and send them for approval`, link: `#/review/${draft.id}` };
    return { label: 'Nothing waiting for you right now', link: null };
  }

  // ---------------------------------------------------------------- inbox --
  // Everything waiting for the person. scope 'mine' = their own task (Home); 'team' = deciding on
  // someone else's work (Manager → Approvals).
  const buildInbox = (actor) => {
    const items = [];
    for (const p of db.prepare(`SELECT p.*, u.name emp, c.name cycle, c.manager_due due FROM plans p JOIN users u ON u.id = p.user_id JOIN cycles c ON c.id = p.cycle_id
        WHERE p.tenant_id = ? AND p.reviewer_id = ? AND p.state IN ('draft_plan','manager_review','released','acknowledged')`).all(actor.tenantId, actor.id)) {
      const kind = { draft_plan: 'Approve plan', manager_review: 'Manager review', released: 'Hold 1:1 and agree actions', acknowledged: 'Close review' }[p.state];
      items.push({ type: 'review', kind, title: `${p.emp} — ${p.cycle}`, due: p.state === 'manager_review' ? p.due : null, link: `#/review/${p.id}`, state: perf.STATE_LABEL[p.state] });
    }
    for (const p of db.prepare(`SELECT p.*, u.name emp, c.name cycle, c.manager_due due, group_concat(r.category) cats FROM plan_category_reviewers r JOIN plans p ON p.id = r.plan_id
        JOIN users u ON u.id = p.user_id JOIN cycles c ON c.id = p.cycle_id WHERE r.user_id = ? AND p.tenant_id = ? AND p.state = 'manager_review' AND p.reviewer_id != ? GROUP BY p.id`).all(actor.id, actor.tenantId, actor.id))
      items.push({ type: 'review', kind: `Rate ${p.cats.replace(/,/g, ' & ')}`, title: `${p.emp} — ${p.cycle}`, due: p.due, link: `#/review/${p.id}`, state: 'Manager review' });
    for (const p of db.prepare(`SELECT p.id, u.name emp, i.label FROM plan_input_invites i JOIN plans p ON p.id = i.plan_id JOIN users u ON u.id = p.user_id
        WHERE i.invitee_id = ? AND p.state IN ('approved_plan','self_assessment','manager_review') AND NOT EXISTS (SELECT 1 FROM plan_inputs x WHERE x.plan_id = p.id AND x.author_id = i.invitee_id)`).all(actor.id))
      items.push({ type: 'feedback', kind: p.label, title: p.emp, link: `#/review/${p.id}`, state: 'Input requested' });
    if (has(actor, 'partner')) for (const p of db.prepare(`SELECT p.*, u.name emp, c.name cycle, c.calibration_due due FROM plans p JOIN users u ON u.id = p.user_id JOIN cycles c ON c.id = p.cycle_id
        WHERE p.tenant_id = ? AND p.partner_id = ? AND p.state = 'partner_calibration'`).all(actor.tenantId, actor.id)) items.push({ type: 'calibration', kind: 'Calibrate', title: `${p.emp} — ${p.cycle}`, due: p.due, link: `#/review/${p.id}`, state: 'Partner calibration' });
    for (const x of db.prepare("SELECT * FROM leave_requests WHERE tenant_id = ? AND state = 'submitted' AND stage = 'pm' AND pm_id = ? AND user_id != ?").all(actor.tenantId, actor.id, actor.id)) {
      const v = leave.requestView(db, actor, x);
      items.push({ type: 'request', kind: 'Time off — project manager', title: `${v.user.name} — ${v.type.name} ${v.start_date}${v.end_date !== v.start_date ? ' → ' + v.end_date : ''} (${v.chargeable} d)`, due: v.start_date, link: `#/request/${x.id}`, state: `Your approval first${v.pm?.project ? ` · ${v.pm.project}` : ''}`, warnings: v.warnings.length });
    }
    // GB's approver sees a request once its project manager has approved it (or when there is none)
    for (const x of db.prepare("SELECT * FROM leave_requests WHERE tenant_id = ? AND state = 'submitted' AND stage = 'final' AND (approver_id = ? OR backup_approver_id = ?) AND user_id != ?").all(actor.tenantId, actor.id, actor.id, actor.id)) {
      // the backup sees a request only when the approver is away or it has waited too long
      const asBackup = x.approver_id !== actor.id;
      const why = asBackup ? leave.waitingForBackup(db, actor.tenantId, x) : null;
      if (asBackup && !why) continue;
      const v = leave.requestView(db, actor, x);
      items.push({ type: 'request', kind: v.type.category === 'offsite' ? 'Off-site request' : 'Time-off request', title: `${v.user.name} — ${v.type.name} ${v.start_date}${v.end_date !== v.start_date ? ' → ' + v.end_date : ''} (${v.chargeable} d)`, due: v.start_date, link: `#/request/${x.id}`, state: asBackup ? `As backup · ${why}` : 'Waiting for you', warnings: v.warnings.length });
    }
    for (const f of db.prepare(`SELECT fi.plan_id, u.name emp, pr.name project FROM feedback_invites fi JOIN plans p ON p.id = fi.plan_id JOIN users u ON u.id = p.user_id
        JOIN project_assignments pa ON pa.id = fi.assignment_id JOIN projects pr ON pr.id = pa.project_id WHERE fi.invitee_id = ? AND p.state IN ('manager_review','self_assessment')
        AND NOT EXISTS (SELECT 1 FROM project_feedback pf WHERE pf.plan_id = fi.plan_id AND pf.assignment_id = fi.assignment_id AND pf.author_id = fi.invitee_id)`).all(actor.id))
      items.push({ type: 'feedback', kind: 'Project feedback', title: `${f.emp} on ${f.project}`, link: `#/review/${f.plan_id}`, state: 'Invited' });
    for (const c of db.prepare(`SELECT c.*, d.title FROM contributions c JOIN deliverables d ON d.id = c.deliverable_id JOIN projects p ON p.id = d.project_id WHERE p.lead_user_id = ? AND c.status = 'claimed' AND c.user_id != ?`).all(actor.id, actor.id))
      items.push({ type: 'contribution', kind: 'Confirm contribution', title: `${c.title} — ${c.responsibility}`, link: '#/projects', state: 'Claimed' });
    // project leads confirm who worked on their projects; partners approve new register entries
    for (const g of db.prepare(`SELECT p.id, p.name, COUNT(*) n FROM project_assignments a JOIN projects p ON p.id = a.project_id
        WHERE p.tenant_id = ? AND p.lead_user_id = ? AND a.status IN ('provisional','tentative') AND a.user_id != ? GROUP BY p.id`).all(actor.tenantId, actor.id, actor.id))
      items.push({ type: 'assignment', kind: 'Confirm team', title: `${g.name} (${g.n} ${g.n === 1 ? 'person' : 'people'})`, link: `#/projects?p=${g.id}`, state: 'Lead to confirm' });
    if (has(actor, 'partner') || isOps(actor)) {
      // a lead cannot confirm their own work: partners / People Ops do
      for (const a of db.prepare(`SELECT p.id, p.name, u.name person FROM project_assignments a JOIN projects p ON p.id = a.project_id JOIN users u ON u.id = a.user_id
          WHERE p.tenant_id = ? AND a.user_id = p.lead_user_id AND a.user_id != ? AND a.status IN ('provisional','tentative') ORDER BY p.name`).all(actor.tenantId, actor.id))
        items.push({ type: 'assignment', kind: 'Confirm lead’s work', title: `${a.person} on ${a.name}`, link: `#/projects?p=${a.id}`, state: 'Partner to confirm' });
      const n = db.prepare("SELECT COUNT(*) n FROM projects WHERE tenant_id = ? AND register_status = 'candidate'").get(actor.tenantId).n;
      if (n) items.push({ type: 'assignment', kind: 'Approve projects', title: `${n} new project${n === 1 ? '' : 's'} in the register`, link: '#/projects?status=candidate', state: 'Awaiting approval' });
    }
    for (const c of exp.listClaims(db, actor, { scope: 'approve' }))
      items.push({ type: 'expense', kind: 'Expense claim', title: `${c.employee} — ${c.title} (${(c.total_x100 / 100).toFixed(2)} ${c.currency})`, link: '#/expenses?tab=approve', state: 'Awaiting approval' });
    for (const m of ts.pendingMonths(db, actor))
      items.push({ type: 'timesheet', kind: 'Timesheet', title: `${m.name} — ${m.month}`, link: `#/timesheet?tab=report&m=${m.month}`, state: 'Submitted' });
    if (has(actor, 'partner') || isOps(actor)) {
      for (const l of db.prepare("SELECT r.kind, u.name FROM letter_requests r JOIN users u ON u.id = r.user_id WHERE r.tenant_id = ? AND r.status = 'requested'").all(actor.tenantId))
        items.push({ type: 'letter', kind: 'Letter request', title: `${l.name} — ${l.kind.replace(/_/g, ' ')}`, link: '#/letters', state: 'Requested' });
      const cv = db.prepare("SELECT COUNT(*) n FROM cv_updates WHERE tenant_id = ? AND status = 'pending'").get(actor.tenantId).n;
      if (cv) items.push({ type: 'cv', kind: 'CV updates', title: `${cv} CV update${cv === 1 ? '' : 's'} to review`, link: '#/company', state: 'Pending' });
    }
    for (const d of office.expiringDocuments(db, actor))
      items.push({ type: 'document', kind: d.status === 'expired' ? 'Expired document' : 'Renew soon', title: `${d.title}${d.number ? ` (${d.number})` : ''}`, due: d.expires_on, link: '#/documents', state: d.status === 'expired' ? 'Expired' : 'Expiring' });
    for (const p of srv.openPulsesFor(db, actor)) items.push({ type: 'survey', kind: 'Team pulse', title: `${p.title} — 2 minutes, anonymous`, due: p.closes_on, link: '#/surveys', state: 'Open' });
    for (const o of pipe.overdueSteps(db, actor)) items.push({ type: 'pipeline', kind: 'Pipeline next step', title: `${o.short || o.name_en}: ${o.next_step || o.title_en}`, due: o.next_step_on, link: '#/pipeline', state: 'Overdue' });
    for (const e of clo.missingCloseouts(db, actor)) items.push({ type: 'closeout', kind: 'Close-out', title: `${e.short || e.name_en} — ${e.title_en}: lessons learned and reusable assets`, link: `#/library?closeout=${e.id}`, state: 'To write' });
    for (const s of db.prepare("SELECT s.id, s.title, s.owner FROM offboarding_steps s JOIN offboardings o ON o.id = s.offboarding_id WHERE o.status = 'open' AND s.done_at IS NULL AND ((s.owner = 'leaver' AND o.user_id = ?) OR (s.owner = 'manager' AND o.user_id IN (SELECT user_id FROM employments WHERE manager_id = ? AND effective_to IS NULL)))").all(actor.id, actor.id))
      items.push({ type: 'offboarding', kind: 'Leaving checklist', title: s.title, link: '#/offboarding', state: 'To do', scope: s.owner === 'leaver' ? 'mine' : 'team' });
    const unread = db.prepare('SELECT COUNT(*) n FROM policies p LEFT JOIN policy_acks a ON a.policy_id = p.id AND a.user_id = ? WHERE p.tenant_id = ? AND p.requires_ack = 1 AND (a.acked_at IS NULL OR COALESCE(a.version, \'\') != COALESCE(p.version, \'\'))').get(actor.id, actor.tenantId).n;
    if (unread) items.push({ type: 'policy', kind: 'Policies', title: `${unread} polic${unread === 1 ? 'y' : 'ies'} to read and acknowledge`, link: '#/policies', state: 'To acknowledge' });
    for (const c of db.prepare("SELECT c.*, u.name FROM clarifications c JOIN users u ON u.id = c.raised_by WHERE c.route_to = ? AND c.status = 'open'").all(actor.id))
      items.push({ type: 'clarification', kind: 'Clarification', title: `${c.name}: ${c.question.slice(0, 80)}`, link: `#/review/${c.plan_id}`, state: 'Open' });
    for (const r of pchg.pendingFor(db, actor)) items.push({ type: 'project_change', id: r.id, kind: 'Project change', title: `${r.person} — ${r.summary}`, note: r.note, link: '#/manager', state: 'Waiting for you' });
    for (const i of board.myCardItems(db, actor)) items.push(i);
    for (const i of hr.hrInboxItems(db, actor)) items.push(i);
    for (const i of perf2.perfInboxItems(db, actor)) items.push(i);
    const MINE = { feedback: 'Give feedback', survey: 'Answer the pulse', pipeline: 'Update the opportunity', closeout: 'Write the close-out', policy: 'Read and acknowledge', offboarding: 'Open checklist', hr_record: 'Complete my record', perf: 'Open', card: 'Open task', card_review: 'Review', mention: 'Open' };
    return items.map((i) => { const scope = i.scope || (MINE[i.type] ? 'mine' : 'team'); return { ...i, scope, action: i.action || (scope === 'mine' ? MINE[i.type] : i.type === 'request' ? 'Decide' : 'Review') }; });
  };
  r.get('/api/inbox', ({ actor, ctx }) => { const scope = q(ctx, 'scope'); const items = buildInbox(actor); return { items: scope ? items.filter((i) => i.scope === scope) : items }; });

  // ------------------------------------------------- my week / project page --
  r.get('/api/my-week', ({ actor }) => {
    const plans = db.prepare(`SELECT p.id, p.state, c.name cycle, c.year, c.self_due FROM plans p JOIN cycles c ON c.id = p.cycle_id WHERE p.user_id = ? AND c.status != 'historical' ORDER BY c.year`).all(actor.id);
    const seats = (() => { try { return ai.mySeatAttributions(db, actor).filter((x) => x.status === 'candidate').length; } catch { return 0; } })();
    const all = buildInbox(actor);
    return { ...week.myWeek(db, actor, { personal: all.filter((i) => i.scope === 'mine'), reviewNext: nextAction(actor, plans), seatsToConfirm: seats }), team_waiting: all.filter((i) => i.scope === 'team').length };
  });
  r.get('/api/my-projects', ({ actor }) => pchg.myProjectsEditor(db, actor));
  r.post('/api/my-projects/requests', ({ actor, body }) => pchg.requestChanges(db, actor, body || {}));
  r.post('/api/my-projects/requests/:id/withdraw', ({ actor, params }) => pchg.withdrawChange(db, actor, params.id));
  r.post('/api/project-changes/:id/decide', ({ actor, params, body }) => pchg.decideChange(db, actor, params.id, body || {}));
  r.get('/api/projects/:id/overview', ({ actor, params }) => week.projectOverview(db, actor, params.id));

  // -------------------------------------------------------- performance --
  r.get('/api/my/plans', ({ actor }) => db.prepare('SELECT p.id, p.state, c.name cycle, c.year, c.status cycle_status FROM plans p JOIN cycles c ON c.id = p.cycle_id WHERE p.user_id = ? ORDER BY c.year DESC').all(actor.id)
    .map((p) => ({ ...p, stateLabel: perf.STATE_LABEL[p.state] })));
  r.get('/api/cycles', ({ actor }) => db.prepare('SELECT id, year, name, status, self_due, manager_due, calibration_due FROM cycles WHERE tenant_id = ? ORDER BY year DESC').all(actor.tenantId));
  r.get('/api/templates', ({ actor }) => db.prepare('SELECT id, role_family, version, status, category_weights_json FROM role_templates WHERE tenant_id = ?').all(actor.tenantId).map((t) => ({ ...t, category_weights: P(t.category_weights_json), category_weights_json: undefined })));
  r.post('/api/cycles/:id/open-self', ({ actor, params }) => ({ opened: perf.openSelfAssessment(db, actor, params.id) }));
  r.get('/api/plans/:id', ({ actor, params }) => perf.planView(db, actor, params.id));
  r.post('/api/plans', ({ actor, body }) => {
    const emp = currentEmployment(db, body.userId || actor.id);
    return perf.createPlan(db, actor, { ...body, userId: body.userId || actor.id, reviewerId: body.reviewerId ?? emp?.manager_id, partnerId: body.partnerId ?? partnerFor(actor) });
  });
  const partnerFor = (actor) => db.prepare("SELECT u.id FROM users u JOIN user_roles r ON r.user_id = u.id AND r.role = 'partner' WHERE u.tenant_id = ? AND u.id != ? LIMIT 1").get(actor.tenantId, actor.id)?.id ?? null;
  r.post('/api/plans/:id/draft', ({ actor, params, body }) => perf.editDraft(db, actor, params.id, body));
  r.post('/api/plans/:id/approve', ({ actor, params, body }) => perf.approvePlan(db, actor, params.id, body));
  r.post('/api/plans/:id/amend', ({ actor, params, body }) => perf.amendPlan(db, actor, params.id, body));
  r.post('/api/plans/:id/self', ({ actor, params, body }) => perf.saveSelf(db, actor, params.id, body));
  r.post('/api/plans/:id/self/submit', ({ actor, params }) => perf.submitSelf(db, actor, params.id));
  r.post('/api/plans/:id/manager', ({ actor, params, body }) => perf.saveManager(db, actor, params.id, body));
  r.post('/api/plans/:id/manager/submit', ({ actor, params }) => perf.submitManager(db, actor, params.id));
  r.post('/api/plans/:id/return', ({ actor, params, body }) => perf.returnPlan(db, actor, params.id, body));
  r.post('/api/plans/:id/items/:item/calibrate', ({ actor, params, body }) => perf.calibrateItem(db, actor, params.id, params.item, body));
  r.post('/api/plans/:id/items/:item/approve-na', ({ actor, params }) => perf.approveNa(db, actor, params.id, params.item));
  r.post('/api/plans/:id/confirm', ({ actor, params }) => perf.confirmFinal(db, actor, params.id));
  r.post('/api/plans/:id/release', ({ actor, params, body }) => perf.release(db, actor, params.id, body));
  r.post('/api/plans/:id/acknowledge', ({ actor, params, body }) => perf.acknowledge(db, actor, params.id, body));
  r.post('/api/plans/:id/close', ({ actor, params }) => perf.closePlan(db, actor, params.id));
  r.post('/api/plans/:id/reopen', ({ actor, params, body }) => perf.reopen(db, actor, params.id, body));
  r.post('/api/plans/:id/feedback-invite', ({ actor, params, body }) => ({ invitee: perf.inviteProjectFeedback(db, actor, params.id, body.assignmentId) }));
  r.post('/api/plans/:id/feedback', ({ actor, params, body }) => ({ id: perf.addProjectFeedback(db, actor, params.id, body) }));
  r.post('/api/plans/:id/category-reviewers', ({ actor, params, body }) => ({ ok: perf.setCategoryReviewer(db, actor, params.id, body) }));
  r.post('/api/plans/:id/input-invites', ({ actor, params, body }) => ({ ok: perf.inviteInput(db, actor, params.id, body) }));
  r.post('/api/plans/:id/input-invites/remove', ({ actor, params, body }) => ({ removed: perf.removeInputInvite(db, actor, params.id, body || {}) }));
  r.post('/api/plans/:id/inputs', ({ actor, params, body }) => ({ id: perf.addInput(db, actor, params.id, body) }));
  r.post('/api/plans/:id/reviewer-note', ({ actor, params, body }) => perf.decideReviewerNote(db, actor, params.id, body || {}));
  r.post('/api/plans/:id/actions', ({ actor, params, body }) => ({ id: perf.addDevelopmentAction(db, actor, params.id, body) }));
  r.patch('/api/actions/:id', ({ actor, params, body }) => perf.updateDevelopmentAction(db, actor, params.id, body));
  r.post('/api/plans/:id/check-ins', ({ actor, params, body }) => ({ id: perf.addCheckIn(db, actor, params.id, body) }));
  r.post('/api/plans/:id/clarifications', ({ actor, params, body }) => ({ id: perf.raiseClarification(db, actor, params.id, body) }));
  r.post('/api/plans/:id/basis-decision', ({ actor, params, body }) => perf.recordBasisDecision(db, actor, params.id, body));
  r.get('/api/plans/:id/export', ({ actor, params }) => {
    const v = perf.planView(db, actor, params.id);
    if (!['reviewer', 'partner', 'granted'].includes(v.access.relation)) throw forbid('Exports are for reviewers and calibrators');
    const rows = [['Category', 'Item', 'Weight', 'Target', 'Actual', 'Self rating', 'Manager rating', 'Calibrated rating', 'N/A']];
    for (const i of v.items) rows.push([i.category, i.title, i.weight, i.target, i.actual, i.self_rating, i.manager_rating, i.calibrated_rating, i.na ? 'N/A' : '']);
    audit(db, { tenantId: actor.tenantId, actorId: actor.id, action: 'plan.export', entity: 'plan', entityId: params.id });
    return { __raw: rows.map((r) => r.map(csvCell).join(',')).join('\n'), contentType: 'text/csv; charset=utf-8', filename: `review-${params.id}.csv` };
  });
  r.get('/api/team/progress', ({ actor }) => {
    // manager progress tracking: own reviewees only, state + check-ins + open actions (no ratings)
    return db.prepare(`SELECT p.id, u.name, c.name cycle, p.state, (SELECT COUNT(*) FROM check_ins k WHERE k.plan_id = p.id) check_ins,
        (SELECT COUNT(*) FROM development_actions d WHERE d.user_id = p.user_id AND d.status IN ('open','in_progress')) open_actions
        FROM plans p JOIN users u ON u.id = p.user_id JOIN cycles c ON c.id = p.cycle_id WHERE p.reviewer_id = ? AND c.status != 'historical' ORDER BY c.year DESC, u.name`).all(actor.id)
      .map((x) => ({ ...x, stateLabel: perf.STATE_LABEL[x.state] }));
  });

  // ---------------------------------------------------------------- leave --
  r.get('/api/leave/status', ({ actor }) => leave.leaveStatus(db, actor.tenantId));
  r.get('/api/leave/types', ({ actor }) => db.prepare('SELECT code, name, category, allow_partial, requires_cover, reason_required, tracks_balance FROM leave_types WHERE tenant_id = ? AND active = 1').all(actor.tenantId));
  r.get('/api/leave/balances', ({ actor, ctx }) => leave.balancesForUser(db, actor, q(ctx, 'userId') || actor.id, Number(q(ctx, 'year') || todayIn().slice(0, 4)))
    .map((b) => ({ ...b, posted: fmtX100(b.posted_x100), pending: fmtX100(b.pending_x100), projected: fmtX100(b.projected_x100) })));
  r.get('/api/leave/ledger', ({ actor, ctx }) => {
    const userId = q(ctx, 'userId') || actor.id;
    leave.balancesForUser(db, actor, userId, 2000); // permission check
    return db.prepare('SELECT l.period_year, t.code type, l.kind, l.amount_x100, l.effective_date, l.note, l.request_id, l.created_at FROM leave_ledger l JOIN leave_types t ON t.id = l.type_id WHERE l.tenant_id = ? AND l.user_id = ? ORDER BY l.id DESC LIMIT 300')
      .all(actor.tenantId, userId).map((e) => ({ ...e, amount: fmtX100(e.amount_x100) }));
  });
  r.post('/api/leave/preview', ({ actor, body }) => {
    const ev = leave.previewRequest(db, actor, body);
    return { chargeable: fmtX100(ev.calc.total_x100), days: ev.calc.days.map((d) => ({ ...d, charge: fmtX100(d.charge_x100) })), by_year: Object.fromEntries(Object.entries(ev.calc.byYear).map(([y, v]) => [y, fmtX100(v)])),
      projected: ev.projected && Object.fromEntries(Object.entries(ev.projected).map(([y, p]) => [y, { before: fmtX100(p.before_x100), after: fmtX100(p.after_x100) }])),
      blocking: ev.blocking, warnings: ev.warnings, policy: ev.policy, approver: db.prepare('SELECT name FROM users WHERE id = ?').get(ev.approverId || '')?.name ?? null };
  });
  r.post('/api/leave/requests', ({ actor, body }) => { const x = leave.submitRequest(db, actor, body); ev.leaveChanged(db, x); return leave.requestView(db, actor, x); });
  r.get('/api/leave/requests', ({ actor, ctx }) => {
    const scope = q(ctx, 'scope') || 'mine';
    const rows = scope === 'approvals'
      ? db.prepare('SELECT * FROM leave_requests WHERE tenant_id = ? AND (approver_id = ? OR backup_approver_id = ?) ORDER BY created_at DESC LIMIT 200').all(actor.tenantId, actor.id, actor.id)
      : scope === 'all' && isOps(actor) ? db.prepare('SELECT * FROM leave_requests WHERE tenant_id = ? ORDER BY start_date DESC LIMIT 500').all(actor.tenantId)
        : db.prepare('SELECT * FROM leave_requests WHERE tenant_id = ? AND user_id = ? ORDER BY start_date DESC').all(actor.tenantId, actor.id);
    return rows.map((x) => leave.requestView(db, actor, x)).filter(Boolean);
  });
  r.get('/api/leave/requests/:id', ({ actor, params }) => {
    const x = db.prepare('SELECT * FROM leave_requests WHERE id = ?').get(params.id);
    const v = x && leave.requestView(db, actor, x);
    if (!v) throw notFound();
    // balances only for GB's approver; a project manager sees the dates, not the person's balance
    if (v.can_decide && x.pm_id !== actor.id) v.balances = leave.balancesForUser(db, actor, x.user_id, Number(x.start_date.slice(0, 4))).filter((b) => b.tracks_balance).map((b) => ({ name: b.name, posted: fmtX100(b.posted_x100), pending: fmtX100(b.pending_x100) }));
    return v;
  });
  r.post('/api/leave/requests/:id/decide', ({ actor, params, body }) => { const x = leave.decideRequest(db, actor, params.id, body); ev.leaveChanged(db, x); return leave.requestView(db, actor, x); });
  r.post('/api/leave/requests/:id/cancel', ({ actor, params, body }) => { const x = leave.cancelRequest(db, actor, params.id, body); if (x.user_id !== actor.id) ev.leaveChanged(db, x); return leave.requestView(db, actor, x); });
  r.get('/api/leave/calendar', ({ actor, ctx }) => leave.teamCalendar(db, actor, { from: q(ctx, 'from') || todayIn(), to: q(ctx, 'to') || todayIn() }));
  r.post('/api/leave/adjust', ({ actor, body }) => leave.adjustBalance(db, actor, { ...body, amountX100: toX100(body.amount) }));
  r.post('/api/leave/carryover', ({ actor, body }) => leave.runCarryover(db, actor, body));
  r.post('/api/leave/expiry', ({ actor, body }) => leave.runCarryoverExpiry(db, actor, body));

  // ---------------------------------------------------------------- admin --
  const ops = (actor) => { if (!isOps(actor)) throw forbid(); };
  r.get('/api/admin/roster', ({ actor }) => { ops(actor);
    return db.prepare(`SELECT u.id, u.name, u.email, u.active, u.synthetic, e.title, e.role_family, e.country, e.hire_date, e.probation_end, m.name manager, b.name backup
        FROM users u LEFT JOIN employments e ON e.user_id = u.id AND e.effective_to IS NULL LEFT JOIN users m ON m.id = e.manager_id LEFT JOIN users b ON b.id = e.backup_approver_id
        WHERE u.tenant_id = ? ORDER BY u.name`).all(actor.tenantId).map((u) => ({ ...u, roles: db.prepare('SELECT role FROM user_roles WHERE user_id = ?').all(u.id).map((x) => x.role) }));
  });
  r.post('/api/admin/roster/:id/employment', ({ actor, params, body }) => { ops(actor);
    return tx(db, () => {
      const u = db.prepare('SELECT * FROM users WHERE id = ? AND tenant_id = ?').get(params.id, actor.tenantId); if (!u) throw notFound();
      if (!body.effectiveFrom || !body.title) throw bad('Title and effective date required');
      assertTenantUsers(db, actor, body.managerId, body.backupId);
      const cur = currentEmployment(db, u.id);
      if (cur) db.prepare("UPDATE employments SET effective_to = date(?, '-1 day') WHERE id = ?").run(body.effectiveFrom, cur.id); // keep history
      db.prepare(`INSERT INTO employments (id, tenant_id, user_id, title, role_family, manager_id, backup_approver_id, country, hire_date, probation_end, effective_from) VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
        .run(uid('emp_'), actor.tenantId, u.id, body.title, body.roleFamily || cur?.role_family || 'consultant', body.managerId ?? cur?.manager_id ?? null, body.backupId ?? cur?.backup_approver_id ?? null, body.country || cur?.country || 'JO', body.hireDate ?? cur?.hire_date ?? null, body.probationEnd ?? cur?.probation_end ?? null, body.effectiveFrom);
      audit(db, { tenantId: actor.tenantId, actorId: actor.id, action: 'roster.employment', entity: 'user', entityId: u.id, before: cur, after: body });
      return { ok: true };
    });
  });
  // Roles. Only admins change them; the partner role (founder decisions) only by a partner. Nobody removes
  // their own admin access, and there is always at least one admin.
  const ROLES = ['people_ops', 'admin', 'partner'];
  r.post('/api/admin/roster/:id/roles', ({ actor, params, body }) => {
    if (!has(actor, 'admin')) throw forbid('Only an admin changes roles');
    const u = db.prepare('SELECT * FROM users WHERE id = ? AND tenant_id = ?').get(params.id, actor.tenantId); if (!u) throw notFound();
    const want = [...new Set((body?.roles || []).filter((x) => ROLES.includes(x)))];
    const cur = db.prepare('SELECT role FROM user_roles WHERE user_id = ?').all(u.id).map((x) => x.role).filter((x) => ROLES.includes(x));
    const changes = ROLES.filter((x) => want.includes(x) !== cur.includes(x));
    if (changes.includes('partner') && !has(actor, 'partner')) throw forbid('Only a partner grants or removes the partner role');
    if (u.id === actor.id && cur.includes('admin') && !want.includes('admin')) throw bad('You cannot remove your own admin access');
    if (cur.includes('admin') && !want.includes('admin') && db.prepare("SELECT COUNT(*) n FROM user_roles r JOIN users x ON x.id = r.user_id WHERE r.role = 'admin' AND x.tenant_id = ? AND x.active = 1").get(actor.tenantId).n <= 1) throw bad('There must always be at least one admin');
    tx(db, () => {
      for (const x of changes) {
        if (want.includes(x)) db.prepare('INSERT OR IGNORE INTO user_roles (user_id, role) VALUES (?, ?)').run(u.id, x);
        else db.prepare('DELETE FROM user_roles WHERE user_id = ? AND role = ?').run(u.id, x);
      }
    });
    audit(db, { tenantId: actor.tenantId, actorId: actor.id, action: 'roster.roles', entity: 'user', entityId: u.id, before: { roles: cur }, after: { roles: want } });
    return { roles: want };
  });
  r.get('/api/admin/aliases', ({ actor }) => { ops(actor); return db.prepare('SELECT a.*, u.name FROM identity_aliases a LEFT JOIN users u ON u.id = a.user_id WHERE a.tenant_id = ?').all(actor.tenantId); });
  r.post('/api/admin/aliases', ({ actor, body }) => { ops(actor);
    if (!body.alias || !body.source || !body.userId) throw bad('alias, source and userId required');
    assertTenantUsers(db, actor, body.userId);
    db.prepare('INSERT INTO identity_aliases (id, tenant_id, user_id, source, alias, verified) VALUES (?,?,?,?,?,?) ON CONFLICT(tenant_id, source, alias) DO UPDATE SET user_id = excluded.user_id, verified = excluded.verified')
      .run(uid('al_'), actor.tenantId, body.userId, body.source, body.alias, body.verified ? 1 : 0);
    audit(db, { tenantId: actor.tenantId, actorId: actor.id, action: 'alias.set', entity: 'user', entityId: body.userId, after: body });
    return { ok: true };
  });
  r.get('/api/admin/policy', ({ actor }) => { ops(actor); return db.prepare('SELECT * FROM policy_versions WHERE tenant_id = ? ORDER BY version DESC').all(actor.tenantId).map((p) => ({ ...p, settings: P(p.settings_json), settings_json: undefined })); });
  r.post('/api/admin/policy', ({ actor, body }) => { ops(actor);
    const v = (db.prepare('SELECT MAX(version) m FROM policy_versions WHERE tenant_id = ?').get(actor.tenantId).m || 0) + 1;
    if (!body.effectiveFrom) throw bad('Effective date required');
    db.prepare("INSERT INTO policy_versions (id, tenant_id, version, effective_from, status, settings_json, note) VALUES (?,?,?,?, 'awaiting_confirmation', ?, ?)").run(uid('pol_'), actor.tenantId, v, body.effectiveFrom, J({ ...leave.CANDIDATE_POLICY, ...body.settings }), body.note ?? null);
    audit(db, { tenantId: actor.tenantId, actorId: actor.id, action: 'policy.draft', entity: 'policy', entityId: String(v), after: body });
    return { version: v };
  });
  r.post('/api/admin/policy/:version/approve', ({ actor, params, body }) => {
    if (!has(actor, 'partner') && !has(actor, 'admin')) throw forbid();
    if (!body.note) throw bad('Record who at GB approved this policy and where');
    return tx(db, () => {
      const p = db.prepare('SELECT * FROM policy_versions WHERE tenant_id = ? AND version = ?').get(actor.tenantId, Number(params.version)); if (!p) throw notFound();
      db.prepare("UPDATE policy_versions SET status = 'superseded', effective_to = date(?, '-1 day') WHERE tenant_id = ? AND status = 'approved' AND version != ?").run(p.effective_from, actor.tenantId, p.version);
      db.prepare("UPDATE policy_versions SET status = 'approved', approved_by = ?, approved_at = ?, note = ? WHERE id = ?").run(actor.id, now(), body.note, p.id);
      audit(db, { tenantId: actor.tenantId, actorId: actor.id, action: 'policy.approve', entity: 'policy', entityId: String(p.version), reason: body.note });
      return { ok: true };
    });
  });
  r.get('/api/admin/dashboard', ({ actor, ctx }) => { ops(actor);
    const cycleId = q(ctx, 'cycleId') || db.prepare("SELECT id FROM cycles WHERE tenant_id = ? AND status = 'open' ORDER BY year DESC LIMIT 1").get(actor.tenantId)?.id;
    const rows = db.prepare(`SELECT p.id, u.name, p.state, p.basis_status, r.name reviewer, pa.name partner, p.self_submitted_at, p.manager_submitted_at, p.released_at, p.acknowledged_at
        FROM plans p JOIN users u ON u.id = p.user_id LEFT JOIN users r ON r.id = p.reviewer_id LEFT JOIN users pa ON pa.id = p.partner_id WHERE p.cycle_id = ? AND p.tenant_id = ? ORDER BY u.name`).all(cycleId, actor.tenantId);
    const active = db.prepare('SELECT u.id, u.name FROM users u WHERE u.tenant_id = ? AND u.active = 1').all(actor.tenantId);
    const missing = active.filter((u) => !rows.find((x) => x.name === u.name) && !db.prepare("SELECT 1 FROM employments WHERE user_id = ? AND role_family IN ('partner','admin')").get(u.id));
    const by = rows.reduce((a, x) => ((a[x.state] = (a[x.state] || 0) + 1), a), {});
    // completion only — ratings are never shown on the admin dashboard
    return { cycleId, by_state: by, rows: rows.map((x) => ({ ...x, stateLabel: perf.STATE_LABEL[x.state] })), without_plan: missing, needs_basis_decision: rows.filter((x) => x.basis_status === 'unverified').length };
  });
  r.get('/api/admin/audit', ({ actor, ctx }) => { ops(actor);
    return db.prepare(`SELECT a.id, a.action, a.entity, a.entity_id, a.reason, a.at, u.name actor FROM audit_events a LEFT JOIN users u ON u.id = a.actor_id WHERE a.tenant_id = ? ${q(ctx, 'entity') ? 'AND a.entity = ?' : ''} ORDER BY a.id DESC LIMIT 300`)
      .all(...[actor.tenantId, q(ctx, 'entity')].filter(Boolean));
  });
  r.post('/api/admin/grants', ({ actor, body }) => {
    if (!has(actor, 'partner')) throw forbid('Only a partner can grant review access');
    if (!body.reason) throw bad('Reason required');
    assertTenantUsers(db, actor, body.userId);
    const id = uid('grant_');
    db.prepare('INSERT INTO access_grants (id, tenant_id, user_id, scope, object_id, granted_by, reason, created_at) VALUES (?,?,?,?,?,?,?,?)').run(id, actor.tenantId, body.userId, body.scope, body.objectId ?? null, actor.id, body.reason, now());
    audit(db, { tenantId: actor.tenantId, actorId: actor.id, action: 'grant.create', entity: 'user', entityId: body.userId, reason: body.reason, after: body });
    return { id };
  });

  // -------------------------------------------------------------- imports --
  r.post('/api/imports/leaveboard', async ({ actor, ctx, raw }) => previewLeaveboard(db, actor, { filename: q(ctx, 'filename') || 'upload.xlsx', buffer: raw, reportingFrom: q(ctx, 'from'), reportingTo: q(ctx, 'to'), filtersNote: q(ctx, 'filters') }), { raw: true });
  r.post('/api/imports/pms-plans', async ({ actor, ctx, raw }) => previewPlans(db, actor, { filename: q(ctx, 'filename') || 'plans.xlsx', buffer: raw, sheetName: q(ctx, 'sheet'), cycleId: q(ctx, 'cycleId') }), { raw: true });
  r.post('/api/imports/pms-history', async ({ actor, ctx, raw }) => previewHistory(db, actor, { filename: q(ctx, 'filename') || 'history.xlsx', buffer: raw, sheetName: q(ctx, 'sheet') || 'PMS', year: Number(q(ctx, 'year')), precision: Number(q(ctx, 'precision') || 1) }), { raw: true });
  // several GB evaluation-form workbooks at once: JSON { cycleId, files: [{ filename, base64 }] }
  r.post('/api/imports/gb-forms', async ({ actor, raw }) => {
    const b = JSON.parse(raw.toString() || '{}');
    if (!Array.isArray(b.files) || !b.files.length) throw bad('Add at least one form');
    return previewGbForms(db, actor, { cycleId: b.cycleId, files: b.files.map((f) => ({ filename: String(f.filename), buffer: Buffer.from(String(f.base64), 'base64') })) });
  }, { raw: true });
  r.get('/api/imports', ({ actor }) => { ops(actor); return db.prepare(`SELECT b.id, b.kind, b.filename, b.status, b.created_at, b.applied_at, b.reporting_from, b.reporting_to, b.generated_at,
      u.name created_by_name, (SELECT COUNT(*) FROM import_rows r WHERE r.batch_id = b.id) row_count
      FROM import_batches b LEFT JOIN users u ON u.id = b.created_by WHERE b.tenant_id = ? ORDER BY b.created_at DESC`).all(actor.tenantId); });
  r.get('/api/imports/:id', ({ actor, params }) => getBatch(db, actor, params.id));
  r.post('/api/imports/:id/apply', ({ actor, params, body }) => {
    const b = getBatch(db, actor, params.id);
    if (b.kind.startsWith('leaveboard_')) return applyLeaveboard(db, actor, b.id, body);
    if (b.kind === 'pms_plans') return applyPlans(db, actor, b.id, body);
    if (b.kind === 'pms_history') return applyHistory(db, actor, b.id);
    if (b.kind === 'pms_gb_form') return applyGbForms(db, actor, b.id, body);
    throw bad('Unknown batch kind');
  });
  r.post('/api/imports/:id/reverse', ({ actor, params, body }) => reverseBatch(db, actor, params.id, body));
  r.post('/api/imports/:id/opening-balances', ({ actor, params, body }) => postOpeningBalances(db, actor, { batchId: params.id, cutover: body.cutover }));
  r.get('/api/imports/:id/reconcile', ({ actor, params }) => reconcile(db, actor, { batchId: params.id }));
  r.get('/api/imports-compare', ({ actor, ctx }) => compareSnapshots(db, actor, { batchA: q(ctx, 'a'), batchB: q(ctx, 'b') }));

  // ------------------------------------------------------------- projects --
  r.get('/api/projects', ({ actor }) => proj.registerView(db, actor));
  r.post('/api/projects', ({ actor, body }) => ({ id: proj.createProject(db, actor, body) }));
  r.post('/api/projects/:id/service-line', ({ actor, params, body }) => proj.setServiceLine(db, actor, params.id, body.line));
  r.get('/api/service-lines', () => proj.SERVICE_LINES);

  // ---------------------------------------------- library and strategy (everyone reads) --
  r.get('/api/library', ({ actor }) => lib.libraryView(db, actor));
  r.post('/api/library/engagements', ({ actor, body }) => lib.saveEngagement(db, actor, null, body));
  r.patch('/api/library/engagements/:id', ({ actor, params, body }) => lib.saveEngagement(db, actor, params.id, body));
  r.patch('/api/library/clients/:id', ({ actor, params, body }) => lib.saveClient(db, actor, params.id, body));
  r.post('/api/library/proposals', ({ actor, body }) => lib.saveProposal(db, actor, null, body));
  r.patch('/api/library/proposals/:id', ({ actor, params, body }) => lib.saveProposal(db, actor, params.id, body));
  r.get('/api/strategy', ({ actor }) => lib.strategyView(db, actor));
  // ------------------------------------------------------------ expenses --
  r.get('/api/expenses', ({ actor, ctx }) => exp.listClaims(db, actor, { scope: ctx.url.searchParams.get('scope') || 'mine' }));
  r.get('/api/expenses/meta', () => ({ categories: exp.EXPENSE_CATEGORIES, currencies: exp.CURRENCIES }));
  r.post('/api/expenses', ({ actor, body }) => exp.createClaim(db, actor, body));
  r.get('/api/expenses/:id', ({ actor, params }) => exp.claimView(db, actor, params.id));
  r.post('/api/expenses/:id/delete', ({ actor, params }) => exp.deleteClaim(db, actor, params.id));
  r.post('/api/expenses/:id/lines', ({ actor, params, body }) => exp.saveLine(db, actor, params.id, null, body));
  r.patch('/api/expenses/:id/lines/:line', ({ actor, params, body }) => exp.saveLine(db, actor, params.id, params.line, body));
  r.post('/api/expenses/:id/lines/:line/delete', ({ actor, params }) => exp.removeLine(db, actor, params.id, params.line));
  r.post('/api/expenses/:id/lines/:line/receipt', ({ actor, params, raw, ctx }) => exp.attachReceipt(db, actor, params.id, params.line, raw, ctx.url.searchParams.get('name')), { raw: true });
  r.get('/api/expenses/:id/lines/:line/receipt', ({ actor, params }) => exp.receipt(db, actor, params.id, params.line));
  r.post('/api/expenses/:id/submit', ({ actor, params }) => { const o = exp.submitClaim(db, actor, params.id); ev.expenseChanged(db, db.prepare('SELECT * FROM expense_claims WHERE id = ?').get(params.id)); return o; });
  r.post('/api/expenses/:id/decide', ({ actor, params, body }) => { const o = exp.decideClaim(db, actor, params.id, body); ev.expenseChanged(db, db.prepare('SELECT * FROM expense_claims WHERE id = ?').get(params.id)); return o; });
  r.post('/api/expenses/:id/cancel', ({ actor, params, body }) => { const o = exp.cancelClaim(db, actor, params.id, body); ev.expenseChanged(db, db.prepare('SELECT * FROM expense_claims WHERE id = ?').get(params.id)); return o; });
  r.post('/api/expenses/:id/paid', ({ actor, params }) => { const o = exp.markPaid(db, actor, params.id); ev.expenseChanged(db, db.prepare('SELECT * FROM expense_claims WHERE id = ?').get(params.id)); return o; });

  // ---------------------------------------------------------- timesheets --
  r.get('/api/timesheets/:user/:month', ({ actor, params }) => ts.monthView(db, actor, params.user === 'me' ? actor.id : params.user, params.month));
  r.post('/api/timesheets/me/:month/autofill', ({ actor, params, body }) => ts.autofill(db, actor, params.month, { overwrite: !!body.overwrite }));
  r.post('/api/timesheets/me/:month/projects', ({ actor, params, body }) => ts.pinProject(db, actor, params.month, body.projectId, body.on !== false));
  r.get('/api/active-projects', ({ actor }) => proj.activeProjects(db, actor));
  r.post('/api/timesheets/me/:month/entries', ({ actor, params, body }) => ts.saveEntries(db, actor, params.month, body.cells || []));
  r.post('/api/timesheets/me/:month/submit', ({ actor, params }) => { const o = ts.submitMonth(db, actor, params.month); ev.timesheetSubmitted(db, actor.tenantId, actor.id, params.month); return o; });
  r.post('/api/timesheets/:user/:month/decide', ({ actor, params, body }) => ts.decideMonth(db, actor, params.user, params.month, body));
  r.get('/api/timesheet-report/:month', ({ actor, params }) => ts.monthReport(db, actor, params.month));

  // ------------------------------------------- letters, checklists, policies, onboarding, brand, CVs --
  r.get('/api/letters', ({ actor }) => wp.listLetters(db, actor));
  r.post('/api/letters', ({ actor, body }) => { const o = wp.requestLetter(db, actor, body); ev.letterRequested(db, db.prepare('SELECT * FROM letter_requests WHERE id = ?').get(o.id)); return o; });
  r.get('/api/letters/:id/draft', ({ actor, params }) => wp.letterDraft(db, actor, params.id));
  r.post('/api/letters/:id/decide', ({ actor, params, body }) => { const o = wp.decideLetter(db, actor, params.id, body); ev.letterDecided(db, db.prepare('SELECT * FROM letter_requests WHERE id = ?').get(params.id)); return o; });
  r.post('/api/letters/:id/cancel', ({ actor, params }) => wp.cancelLetter(db, actor, params.id));
  r.get('/api/checklists', ({ actor }) => wp.checklistsView(db, actor));
  r.post('/api/deliverables/:id/submit', ({ actor, params, body }) => wp.submitDeliverable(db, actor, params.id, body));
  r.get('/api/policies', ({ actor }) => wp.policiesView(db, actor));
  r.post('/api/policies/:key/ack', ({ actor, params }) => wp.ackPolicy(db, actor, params.key));
  r.get('/api/policies/:key/acks', ({ actor, params }) => wp.policyAckReport(db, actor, params.key));
  r.get('/api/onboarding/:user', ({ actor, params }) => wp.onboardingView(db, actor, params.user === 'me' ? actor.id : params.user));
  r.post('/api/onboarding/:user/:item', ({ actor, params, body }) => wp.setOnboardingDone(db, actor, params.user === 'me' ? actor.id : params.user, params.item, !!body.done));
  r.get('/api/brand', ({ actor }) => wp.brandFiles(db, actor));
  r.get('/api/brand/:id', ({ actor, params, ctx }) => wp.brandFile(db, actor, params.id, ctx.url.searchParams.get('download') === '1'));
  const PPTX = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
  r.get('/api/cv/:id', async ({ actor, params }) => { const d = await cvDeck(db, actor, params.id === 'all' ? null : params.id === 'me' ? actor.id : params.id); return { __raw: d.buffer, contentType: PPTX, filename: d.filename }; });
  r.get('/api/cv-updates', ({ actor }) => wp.cvUpdates(db, actor));
  r.post('/api/cv-updates', ({ actor, body }) => { const o = wp.proposeCvUpdate(db, actor, body.fields || {}); ev.cvUpdateProposed(db, actor.tenantId, actor.id); return o; });
  r.post('/api/cv-updates/:id/decide', ({ actor, params, body }) => wp.decideCvUpdate(db, actor, params.id, body));
  r.post('/api/projects/:id/links', ({ actor, params, body }) => proj.setProjectLinks(db, actor, params.id, body));
  // ------------------------------------------- office costs and company documents --
  r.get('/api/office', ({ actor, ctx }) => office.officeView(db, actor, { month: ctx.url.searchParams.get('month') }));
  r.post('/api/office/admins', ({ actor, body }) => office.setOfficeAdmins(db, actor, body.userIds || []));
  r.post('/api/office/expenses', ({ actor, body }) => office.saveOfficeExpense(db, actor, null, body));
  r.patch('/api/office/expenses/:id', ({ actor, params, body }) => office.saveOfficeExpense(db, actor, params.id, body));
  r.post('/api/office/expenses/:id/delete', ({ actor, params }) => office.deleteOfficeExpense(db, actor, params.id));
  r.post('/api/office/expenses/:id/receipt', ({ actor, params, raw, ctx }) => office.attachOfficeReceipt(db, actor, params.id, raw, ctx.url.searchParams.get('name')), { raw: true });
  r.get('/api/office/expenses/:id/receipt', ({ actor, params }) => office.officeReceipt(db, actor, params.id));
  r.get('/api/office/csv/:year', ({ actor, params }) => office.officeCsv(db, actor, params.year));
  r.get('/api/documents', ({ actor }) => office.documentsView(db, actor));
  r.post('/api/documents', ({ actor, body }) => office.saveDocument(db, actor, null, body));
  r.patch('/api/documents/:id', ({ actor, params, body }) => office.saveDocument(db, actor, params.id, body));
  r.post('/api/documents/:id/archive', ({ actor, params }) => office.archiveDocument(db, actor, params.id));
  r.post('/api/documents/:id/file', ({ actor, params, raw, ctx }) => office.attachDocumentFile(db, actor, params.id, raw, ctx.url.searchParams.get('name')), { raw: true });
  r.get('/api/documents/:id/file', ({ actor, params }) => office.documentFile(db, actor, params.id));
  // ------------------------------------------------- commercial (partners) --
  r.get('/api/commercial', ({ actor, ctx }) => com.portfolio(db, actor, { year: ctx.url.searchParams.get('year') }));
  r.get('/api/commercial/rates', ({ actor }) => com.costRates(db, actor));
  r.post('/api/commercial/rates', ({ actor, body }) => com.saveCostRates(db, actor, body.rates || []));
  r.get('/api/commercial/projects/:id', ({ actor, params }) => com.projectFinance(db, actor, params.id, { forLead: true }));
  r.post('/api/commercial/projects/:id/budget', ({ actor, params, body }) => com.saveBudget(db, actor, params.id, body));
  r.post('/api/commercial/projects/:id/milestones', ({ actor, params, body }) => com.saveMilestone(db, actor, params.id, null, body));
  r.patch('/api/commercial/projects/:id/milestones/:m', ({ actor, params, body }) => com.saveMilestone(db, actor, params.id, params.m, body));
  r.post('/api/commercial/projects/:id/milestones/:m/delete', ({ actor, params }) => com.deleteMilestone(db, actor, params.id, params.m));
  // ---------------------------------------------------------- staffing --
  r.get('/api/staffing', ({ actor, ctx }) => staff.calendar(db, actor, { from: ctx.url.searchParams.get('from'), weeks: ctx.url.searchParams.get('weeks') }));
  r.post('/api/staffing/assignments/:id', ({ actor, params, body }) => staff.setAllocation(db, actor, params.id, body.pct));
  r.post('/api/staffing/bookings', ({ actor, body }) => staff.saveBooking(db, actor, null, body));
  r.patch('/api/staffing/bookings/:id', ({ actor, params, body }) => staff.saveBooking(db, actor, params.id, body));
  r.post('/api/staffing/bookings/:id/delete', ({ actor, params }) => staff.deleteBooking(db, actor, params.id));
  // ---------------------------------------------------------- pipeline --
  r.get('/api/pipeline', ({ actor }) => pipe.pipelineView(db, actor));
  r.post('/api/pipeline', ({ actor, body }) => pipe.saveOpportunity(db, actor, null, body));
  r.patch('/api/pipeline/:id', ({ actor, params, body }) => pipe.saveOpportunity(db, actor, params.id, body));
  r.post('/api/pipeline/:id/project', ({ actor, params }) => pipe.convertToProject(db, actor, params.id));
  r.get('/api/clients/:id/contacts', ({ actor, params }) => pipe.contacts(db, actor, params.id));
  r.post('/api/contacts', ({ actor, body }) => pipe.saveContact(db, actor, null, body));
  r.patch('/api/contacts/:id', ({ actor, params, body }) => pipe.saveContact(db, actor, params.id, body));
  // ----------------------------------------------------------- surveys --
  r.get('/api/surveys', ({ actor }) => srv.surveysView(db, actor));
  r.post('/api/surveys/pulse', ({ actor, body }) => srv.openPulse(db, actor, body));
  r.post('/api/surveys/:id/answer', ({ actor, params, body }) => srv.answerPulse(db, actor, params.id, body.answers || {}, body.comment));
  r.post('/api/surveys/:id/close', ({ actor, params }) => srv.closeSurvey(db, actor, params.id));
  r.post('/api/surveys/client', ({ actor, body }) => {
    const o = srv.createClientSurvey(db, actor, body);
    const base = (process.env.BASE_URL || '').replace(/\/$/, '');
    const link = `${base}/survey/${o.token}`;
    let emailed = false;
    if (body.send && body.contact_email) emailed = notifyExternal(db, { tenantId: actor.tenantId, senderId: actor.id, to: body.contact_email, event: 'survey.client', key: o.id,
      subject: `GB Advisory – your feedback on ${o.title.replace(/^Client feedback – /, '')}`,
      text: `Dear ${body.contact_name || 'colleague'},\n\nThank you for working with GB Advisory. We would value two minutes of your feedback on our recent engagement. Your answers go to the GB partners and help us improve.\n\n${link}\n\nThe link is personal to you and can be used once.\n\nWith thanks,\n${actor.name}\nGB Advisory` });
    return { id: o.id, link, emailed };
  });
  // ---------------------------------------------- offboarding and training --
  r.get('/api/offboarding', ({ actor }) => life.offboardingView(db, actor));
  r.post('/api/offboarding', ({ actor, body }) => life.startOffboarding(db, actor, body));
  r.post('/api/offboarding/steps/:id', ({ actor, params, body }) => life.tickOffboardingStep(db, actor, params.id, !!body.done, body.note));
  r.post('/api/offboarding/:id/complete', ({ actor, params, body }) => life.completeOffboarding(db, actor, params.id, { deactivate: body.deactivate !== false }));
  r.get('/api/training/overview', ({ actor }) => life.trainingOverview(db, actor));
  r.get('/api/training/:user', ({ actor, params }) => life.trainingView(db, actor, params.user === 'me' ? actor.id : params.user));
  r.post('/api/training', ({ actor, raw, ctx }) => { const q = Object.fromEntries(ctx.url.searchParams); return life.saveTraining(db, actor, q.id || null, q, raw?.length ? { buffer: raw, name: q.name } : null); }, { raw: true });
  r.post('/api/training/:id/verify', ({ actor, params }) => life.verifyTraining(db, actor, params.id));
  r.post('/api/training/:id/delete', ({ actor, params }) => life.deleteTraining(db, actor, params.id));
  r.get('/api/training/:id/file', ({ actor, params }) => life.trainingFile(db, actor, params.id));
  // ---------------------------------------------------------- close-outs --
  r.get('/api/closeouts/:engagement', ({ actor, params }) => clo.closeoutFor(db, actor, params.engagement));
  r.post('/api/closeouts/:engagement', ({ actor, params, body }) => clo.saveCloseout(db, actor, params.engagement, body));
  r.get('/api/toolkit', ({ actor }) => ({ assets: clo.toolkit(db, actor), kpi: clo.knowledgeKpi(db, actor.tenantId) }));
  r.get('/api/reports', ({ actor, ctx }) => reports(db, actor, { year: ctx.url.searchParams.get('year') }));
  // ------------------------------------------------------ Claude accounts --
  r.get('/api/claude-accounts', ({ actor }) => { if (has(actor, 'partner') || isOps(actor)) claude.seedFromAttributions(db, actor); return claude.claudeView(db, actor); });
  r.post('/api/claude-accounts', ({ actor, body }) => claude.saveAccount(db, actor, null, body));
  r.patch('/api/claude-accounts/:id', ({ actor, params, body }) => claude.saveAccount(db, actor, params.id, body));
  r.post('/api/claude-accounts/:id/my-work', ({ actor, params, body }) => claude.setMyWork(db, actor, params.id, body));
  // -------------------------------------------------------- gym allowance --
  r.get('/api/gym', ({ actor }) => gym.gymView(db, actor));
  r.post('/api/gym', ({ actor, raw, ctx }) => { const q = (k) => ctx.url.searchParams.get(k); const g = gym.submitGym(db, actor, { gym_name: q('gym'), valid_from: q('from'), valid_to: q('to') }, raw, q('name')); ev.gymSubmitted(db, g); return { id: g.id }; }, { raw: true });
  r.post('/api/gym/:id/decide', ({ actor, params, body }) => { const g = gym.decideGym(db, actor, params.id, body); ev.gymDecided(db, g); return { ok: true }; });
  r.get('/api/gym/:id/file', ({ actor, params }) => gym.gymFile(db, actor, params.id));
  // ----------------------------------------------------------- messages --
  r.get('/api/messages', ({ actor }) => ({ conversations: msg.listConversations(db, actor), unread: msg.unreadCount(db, actor) }));
  r.get('/api/messages/unread', ({ actor }) => ({ unread: msg.unreadCount(db, actor) }));
  r.post('/api/messages/direct', ({ actor, body }) => msg.directWith(db, actor, body.userId));
  r.post('/api/messages/groups', ({ actor, body }) => msg.createGroup(db, actor, body));
  r.get('/api/messages/:id', ({ actor, params, ctx }) => msg.readMessages(db, actor, params.id, { after: ctx.url.searchParams.get('after'), thread: ctx.url.searchParams.get('thread') }));
  r.post('/api/messages/:id', ({ actor, params, body }) => { const o = msg.sendMessage(db, actor, params.id, body.text, { parentId: body.parentId || null, mentions: Array.isArray(body.mentions) ? body.mentions : [] }); ev.messageSent(db, params.id, actor.id); return o; });
  r.post('/api/messages/:id/pin/:mid', ({ actor, params, body }) => msg.pinMessage(db, actor, params.id, params.mid, body?.pin !== false));

  // ------------------------------------------------- engagement board --
  // ------------------------------------------------ employee records (admin only) --
  r.get('/api/hr-records', ({ actor }) => hr.listRecords(db, actor));
  r.post('/api/hr-records/prefill', ({ actor }) => hr.prefillAll(db, actor));
  r.post('/api/hr-records/requests', ({ actor, body }) => hr.requestData(db, actor, body || {}));
  r.post('/api/hr-records/requests/:id/decide', ({ actor, params, body }) => hr.decideSubmission(db, actor, params.id, body || {}));
  r.get('/api/hr-records/export', async ({ actor }) => ({ __raw: await hr.exportXlsx(db, actor), contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', filename: `GB-employee-records-${todayIn()}.xlsx` }));
  r.get('/api/hr-records/:user', ({ actor, params }) => hr.getRecord(db, actor, params.user));
  r.patch('/api/hr-records/:user', ({ actor, params, body }) => hr.saveRecord(db, actor, params.user, body || {}));
  r.get('/api/my-record', ({ actor }) => hr.myRecord(db, actor));
  r.post('/api/my-record', ({ actor, body }) => hr.submitMyRecord(db, actor, body?.values || {}));
  // -------------------------------------------- performance cycle (2027+) --
  r.get('/api/performance/me', ({ actor }) => ({ ...perf2.myPerformance(db, actor), outcome: pout.myOutcome(db, actor) }));
  r.get('/api/performance/team', ({ actor }) => perf2.teamPerformance(db, actor));
  r.get('/api/performance/admin', ({ actor }) => perf2.adminView(db, actor));
  r.post('/api/performance/policy', ({ actor, body }) => perf2.savePolicy(db, actor, body?.policy));
  r.post('/api/performance/policy/approve', ({ actor }) => perf2.approvePolicy(db, actor));
  r.post('/api/performance/cycles', ({ actor, body }) => perf2.launchCycle(db, actor, body || {}));
  r.post('/api/performance/cycles/:id/stage', ({ actor, params, body }) => perf2.setCycleStage(db, actor, params.id, body?.stage));
  r.get('/api/performance/reviews/:id', ({ actor, params }) => perf2.reviewView(db, actor, params.id));
  r.post('/api/performance/reviews/:id/goals', ({ actor, params, body }) => perf2.saveGoals(db, actor, params.id, body || {}));
  r.post('/api/performance/reviews/:id/goals/agree', ({ actor, params }) => perf2.agreeGoals(db, actor, params.id));
  r.post('/api/performance/goal-changes/:id', ({ actor, params, body }) => perf2.decideGoalChange(db, actor, params.id, body || {}));
  r.post('/api/performance/kickoffs', ({ actor, body }) => perf2.saveKickoff(db, actor, body || {}));
  r.post('/api/performance/snapshots', ({ actor, body }) => perf2.requestSnapshot(db, actor, body || {}));
  r.get('/api/performance/snapshots/:id', ({ actor, params }) => perf2.getSnapshot(db, actor, params.id));
  r.post('/api/performance/snapshots/:id', ({ actor, params, body }) => perf2.saveSnapshot(db, actor, params.id, body || {}, { submit: !!body?.submit }));
  r.post('/api/performance/snapshots/:id/respond', ({ actor, params, body }) => perf2.snapshotResponse(db, actor, params.id, body || {}));
  r.post('/api/performance/snapshots/:id/reopen', ({ actor, params }) => perf2.reopenSnapshot(db, actor, params.id));
  r.post('/api/performance/reviews/:id/coaching', ({ actor, params, body }) => perf2.saveCoaching(db, actor, params.id, body || {}));
  r.post('/api/performance/reviews/:id/reflection', ({ actor, params, body }) => perf2.saveReflection(db, actor, params.id, body || {}, { submit: !!body?.submit }));
  r.post('/api/performance/reviews/:id/ratings', ({ actor, params, body }) => perf2.saveRatings(db, actor, params.id, body || {}));
  r.post('/api/performance/reviews/:id/submit', ({ actor, params }) => perf2.submitManager(db, actor, params.id));
  r.post('/api/performance/reviews/:id/na/:dim', ({ actor, params }) => perf2.approveNa(db, actor, params.id, params.dim));
  r.post('/api/performance/reviews/:id/calibrate', ({ actor, params, body }) => perf2.calibrate(db, actor, params.id, body || {}));
  r.post('/api/performance/reviews/:id/calibrated', ({ actor, params, body }) => perf2.finishCalibration(db, actor, params.id, body || {}));
  r.post('/api/performance/reviews/:id/approve', ({ actor, params }) => perf2.founderApprove(db, actor, params.id));
  r.post('/api/performance/reviews/:id/release', ({ actor, params }) => perf2.releaseReview(db, actor, params.id));
  r.post('/api/performance/reviews/:id/acknowledge', ({ actor, params, body }) => perf2.acknowledgeReview(db, actor, params.id, body || {}));
  r.post('/api/performance/reviews/:id/amend', ({ actor, params, body }) => perf2.amendReview(db, actor, params.id, body || {}));
  r.post('/api/performance/reviews/:id/note', ({ actor, params, body }) => perf2.saveLeadershipNote(db, actor, params.id, body?.note));
  r.get('/api/promotions', ({ actor }) => pout.listPromotions(db, actor));
  r.post('/api/promotions', ({ actor, body }) => pout.savePromotion(db, actor, null, body || {}));
  r.patch('/api/promotions/:id', ({ actor, params, body }) => pout.savePromotion(db, actor, params.id, body || {}));
  r.post('/api/promotions/:id/readiness', ({ actor, params, body }) => pout.setReadiness(db, actor, params.id, body || {}));
  r.post('/api/promotions/:id/approve', ({ actor, params, body }) => pout.approvePromotion(db, actor, params.id, body || {}));
  r.get('/api/compensation', ({ actor, ctx }) => pout.listComp(db, actor, { year: Number(q(ctx, 'year')) || null }));
  r.get('/api/compensation/admins', ({ actor }) => pout.compAdmins(db, actor));
  r.post('/api/compensation/admins', ({ actor, body }) => pout.compAdmins(db, actor, body?.ids || []));
  r.get('/api/compensation/:id/message', ({ actor, params }) => pout.compMessage(db, actor, params.id));
  r.post('/api/compensation', ({ actor, body }) => pout.saveCompProposal(db, actor, null, body || {}));
  r.patch('/api/compensation/:id', ({ actor, params, body }) => pout.saveCompProposal(db, actor, params.id, body || {}));
  r.post('/api/compensation/:id/approve', ({ actor, params }) => pout.approveComp(db, actor, params.id));
  r.post('/api/compensation/:id/release', ({ actor, params }) => pout.releaseComp(db, actor, params.id));
  r.post('/api/compensation/:id/acknowledge', ({ actor, params }) => pout.acknowledgeComp(db, actor, params.id));
  r.get('/api/compensation/preview/:user/:year', ({ actor, params }) => pout.outcomePreview(db, actor, params.user, params.year));
  r.get('/api/performance/imports', ({ actor }) => phist.listBatches(db, actor));
  r.post('/api/performance/imports/outcomes', ({ actor, ctx, raw }) => phist.previewOutcomeCsv(db, actor, { filename: q(ctx, 'filename'), text: raw.toString('utf8') }), { raw: true });
  r.post('/api/performance/imports/worksheet', async ({ actor, ctx, raw }) => phist.previewWorksheet(db, actor, { filename: q(ctx, 'filename'), buffer: raw, year: Number(q(ctx, 'year')) || 2025 }), { raw: true });
  r.post('/api/performance/imports/:id/apply', ({ actor, params, body }) => phist.applyBatch(db, actor, params.id, body || {}));
  r.post('/api/performance/imports/:id/discard', ({ actor, params }) => phist.discardBatch(db, actor, params.id));
  // ------------------------------------------------------- daily tasks --
  r.get('/api/tasks', ({ actor, ctx }) => board.myBoard(db, actor, { view: q(ctx, 'view') || 'mine' }));
  r.post('/api/tasks', ({ actor, body }) => board.createTask(db, actor, body || {}));
  r.post('/api/tasks/:id/watch', ({ actor, params, body }) => board.watchCard(db, actor, params.id, body?.on !== false));
  r.post('/api/tasks/:id/copy', ({ actor, params }) => board.copyTask(db, actor, params.id));
  r.post('/api/tasks/:id/to-project', ({ actor, params, body }) => board.moveToProject(db, actor, params.id, body?.project_id));
  r.post('/api/tasks/:id/restore', ({ actor, params }) => board.restoreTask(db, actor, params.id));
  r.get('/api/notifications', ({ actor }) => mailer.myNotifications(db, actor));
  r.post('/api/notifications/read', ({ actor, body }) => mailer.markNotificationsRead(db, actor, body?.ids || null));
  r.post('/api/tasks/:id/archive', ({ actor, params }) => board.archiveTask(db, actor, params.id));
  r.post('/api/tasks/:id/move', ({ actor, params, body }) => board.moveTask(db, actor, params.id, body || {}));
  r.get('/api/projects/:id/board', ({ actor, params }) => board.boardView(db, actor, params.id));
  r.get('/api/projects/:id/people', ({ actor, params }) => { board.projectAccess(db, actor, params.id); return board.participants(db, params.id).map((id) => ({ id, name: db.prepare('SELECT name FROM users WHERE id = ?').get(id).name })); });
  r.get('/api/projects/:id/discussion', ({ actor, params }) => msg.projectConversation(db, actor, params.id));
  r.post('/api/projects/:id/cards', ({ actor, params, body }) => board.createCard(db, actor, params.id, body || {}));
  r.get('/api/cards/:id', ({ actor, params }) => board.cardDetail(db, actor, params.id));
  r.patch('/api/cards/:id', ({ actor, params, body }) => board.updateCard(db, actor, params.id, body || {}));
  r.post('/api/cards/:id/move', ({ actor, params, body }) => board.moveCard(db, actor, params.id, body || {}));
  r.post('/api/cards/:id/block', ({ actor, params, body }) => board.setBlocked(db, actor, params.id, body || {}));
  r.post('/api/cards/:id/checklist', ({ actor, params, body }) => board.addChecklistItem(db, actor, params.id, body || {}));
  r.patch('/api/checklist/:id', ({ actor, params, body }) => board.setChecklistItem(db, actor, params.id, body || {}));
  r.post('/api/cards/:id/links', ({ actor, params, body }) => board.addLink(db, actor, params.id, body || {}));
  r.post('/api/card-links/:id/delete', ({ actor, params }) => board.removeLink(db, actor, params.id));
  r.post('/api/cards/:id/comments', ({ actor, params, body }) => board.addComment(db, actor, params.id, body || {}));
  r.get('/api/search', ({ actor, ctx }) => { const qq = String(q(ctx, 'q') || '').trim(); if (qq.length < 2) return { cards: [], messages: [] }; return { cards: board.searchCards(db, actor, qq), messages: msg.searchMessages(db, actor, qq) }; });
  r.post('/api/messages/:id/members', ({ actor, params, body }) => msg.addMembers(db, actor, params.id, body.userIds || []));
  r.post('/api/messages/:id/leave', ({ actor, params }) => msg.leaveConversation(db, actor, params.id));
  r.post('/api/plan-items/:id/strategy', ({ actor, params, body }) => lib.linkPlanItem(db, actor, params.id, body.kpiIds || []));
  r.post('/api/projects/:id/lead', ({ actor, params, body }) => proj.setProjectLead(db, actor, params.id, body.userId));
  r.post('/api/projects/:id/approve', ({ actor, params }) => { proj.approveProject(db, actor, params.id); return { ok: true }; });
  r.post('/api/projects/:id/assignments', ({ actor, params, body }) => ({ id: proj.addAssignment(db, actor, { ...body, projectId: params.id }) }));
  r.post('/api/assignment-removals/:id/restore', ({ actor, params }) => proj.restoreAssignment(db, actor, params.id));
  r.post('/api/assignments/:id/review', ({ actor, params, body }) => proj.confirmAssignment(db, actor, params.id, body));
  r.post('/api/projects/:id/deliverables', ({ actor, params, body }) => ({ id: proj.addDeliverable(db, actor, { ...body, projectId: params.id }) }));
  r.post('/api/deliverables/:id/contributions', ({ actor, params, body }) => ({ id: proj.claimContribution(db, actor, { ...body, deliverableId: params.id }) }));
  r.post('/api/contributions/:id/review', ({ actor, params, body }) => proj.reviewContribution(db, actor, params.id, body));

  // ------------------------------------------------------------------- AI --
  r.get('/api/ai/adoption', ({ actor }) => ai.adoptionSummary(db, actor));
  r.post('/api/ai/usage', ({ actor, body }) => ai.importUsage(db, actor, body));
  // raw Gemini log-events CSV; every active roster account counts as licensed so "no events" shows as zero
  r.post('/api/ai/gemini-log', ({ actor, raw }) => {
    if (!isOps(actor)) throw forbid();
    const licensed = db.prepare('SELECT email FROM users WHERE tenant_id = ? AND active = 1').all(actor.tenantId).map((u) => u.email);
    const dec = db.prepare("SELECT value_json FROM settings WHERE tenant_id = ? AND key = 'decisions'").get(actor.tenantId);
    return importGeminiLog(db, actor, { text: raw.toString('utf8'), licensedEmails: licensed, excludeEmails: dec ? JSON.parse(dec.value_json).exclude_people || [] : [], fileBuffer: raw });
  }, { raw: true });
  r.get('/api/ai/seats/mine', ({ actor }) => ai.mySeatAttributions(db, actor));
  r.post('/api/ai/seats/:id/confirm', ({ actor, params, body }) => ({ status: ai.confirmSeatAttribution(db, actor, params.id, body) }));
  r.post('/api/ai/examples', ({ actor, body }) => ({ id: ai.saveExample(db, actor, body) }));
  r.get('/api/ai/examples/mine', ({ actor }) => db.prepare('SELECT * FROM ai_examples WHERE user_id = ? ORDER BY created_at DESC').all(actor.id));

  // -------------------------------------------------------- notifications --
  r.get('/api/notifications/plan', ({ actor, ctx }) => ntf.planReminders(db, actor, { cycleId: q(ctx, 'cycleId'), asOf: q(ctx, 'asOf') || undefined }));
  r.post('/api/notifications/queue', ({ actor, body }) => ntf.planReminders(db, actor, { cycleId: body.cycleId, asOf: body.asOf, queue: true }));
  r.get('/api/notifications/outbox', ({ actor }) => ntf.outbox(db, actor));
  r.post('/api/notifications/deliver', async ({ actor }) => { if (!isOps(actor)) throw forbid(); return ntf.deliver(db, { tenantId: actor.tenantId, transport: ntf.fileTransport(process.env.OUTBOX_DIR || 'data/outbox') }); });

  return r;
}

function csvCell(v) {
  if (v === null || v === undefined) return '';
  let s = String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; // spreadsheet formula injection guard
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

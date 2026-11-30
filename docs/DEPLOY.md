# Deploying GB Prism on Google Cloud (small VM)

Why a VM rather than Cloud Run: Prism keeps its data in one SQLite file. Cloud Run's disk is wiped on every restart, but a VM's persistent disk keeps the data. For ~15 users an `e2-small` is enough (about US$15–20 a month including disk and static IP).

Time needed: about 45 minutes. You need to be able to edit the DNS of gb-advisory.com.

## 1. Billing and project
1. https://console.cloud.google.com → select the **GB Prism** project.
2. Menu ☰ → **Billing**. Link a billing account if asked.

## 2. Reserve an address
1. ☰ → **VPC network → IP addresses** → **Reserve external static IP address**.
2. Name `gb-prism-ip`, Network Service Tier **Premium**, IP version **IPv4**, Type **Regional**. For Region choose **me-central1 (Doha)**, the closest to Amman, unless GB prefers an EU region for data-protection reasons. → **Reserve**.
3. Note the IP address.

## 3. Create the VM
1. ☰ → **Compute Engine → VM instances** → **Create instance**. Enable the API if asked.
2. Name `gb-prism`. Region: the **same** region as the IP.
3. Machine type **e2-small**.
4. Boot disk → **Change** → **Debian 12**, **Balanced persistent disk**, **20 GB** → Select.
5. Networking:
   - Tick **Allow HTTP traffic** and **Allow HTTPS traffic**.
   - Under **Network interfaces** → **default** → External IPv4 address: choose `gb-prism-ip`.
6. Data protection: tick **Back up your data** / snapshot schedule (daily) if offered.
7. **Create**.

## 4. Point the web address at it
In the place that manages gb-advisory.com's DNS, add a record:
- Type **A**, Host/Name **prism**, Value **the IP from step 2**, TTL 1 hour.

To find who manages the DNS: Google Admin console → **Account → Domains → Manage domains** shows where it is hosted. It may also be your website or domain provider (GoDaddy, Namecheap, Cloudflare, Squarespace…).

## 5. Backup bucket (recommended)
1. ☰ → **Cloud Storage → Buckets → Create**. Name it `gb-prism-backups-<something unique>`, same region, **Standard**, **Prevent public access** on.
2. Open the bucket → **Protection** → add a **retention** or lifecycle rule (for example, delete objects older than 365 days).
3. ☰ → **IAM**. Find the VM's service account (`…-compute@developer.gserviceaccount.com`) and give it **Storage Object Creator** on this bucket.

## 6. Install Prism on the VM
1. Compute Engine → VM instances → **SSH** next to `gb-prism` (opens a terminal in the browser).
2. Give the VM read-only access to the private GitHub repo:
   ```bash
   ssh-keygen -t ed25519 -N "" -f ~/.ssh/id_ed25519 -C gb-prism-vm
   cat ~/.ssh/id_ed25519.pub
   ```
   Copy the printed line. Then on GitHub go to **GBprism/gb-prism-people → Settings → Deploy keys → Add deploy key**: title `gb-prism-vm`, paste the line, leave **Allow write access unticked**, and click **Add key**.
3. Get the code and run the installer (replace the bucket name):
   ```bash
   sudo apt-get update && sudo apt-get install -y git
   ```
   ```bash
   git clone git@github.com:GBprism/gb-prism-people.git ~/gb-prism-people
   ```
   Type `yes` when asked to trust github.com.
   ```bash
   sudo bash ~/gb-prism-people/deploy/vm-setup.sh prism.gb-advisory.com gs://gb-prism-backups-XXXX
   ```
4. Put the Google sign-in client in the server settings. Never put it in chat or in GitHub:
   ```bash
   sudo nano /etc/gb-prism/env
   ```
   Replace `PASTE_CLIENT_ID_HERE` and `PASTE_CLIENT_SECRET_HERE` with the values from the JSON you downloaded. Save with **Ctrl+O, Enter**, then exit with **Ctrl+X**.
   ```bash
   sudo systemctl restart gb-prism caddy
   ```
5. Check it works by opening https://people.gb-advisory.com/healthz in your browser. It should say `{"ok":true}`. The HTTPS certificate is issued automatically once DNS (step 4) has updated, which can take up to an hour.

## 7. Load GB's private setup files
1. In the SSH window, click **Upload file** (the ⬆ icon at the top right) and upload `gb-prism-private-config.zip`. You receive this zip privately; it is never stored in GitHub.
2. Unpack it into the app's private folder and load the workspace:
   ```bash
   sudo apt-get install -y unzip && sudo unzip -o ~/gb-prism-private-config.zip -d /opt/gb-prism/config/private && sudo chown -R gbprism:gbprism /opt/gb-prism/config/private
   ```
   ```bash
   sudo bash /opt/gb-prism/deploy/run.sh scripts/setup-gb.js --roster config/private/roster.csv --decisions config/private/gb-decisions.json
   ```
3. Sign in at https://people.gb-advisory.com with your @gb-advisory.com Google account.
4. Go to **Admin → Import center**:
   - Upload the seven 2026 evaluation forms (**GB 2026 evaluation forms**, select all at once) → **Preview** → **Apply**.
   - Upload the LeaveBoard exports one at a time → **Preview** → **Apply**.
5. Apply the reviewer matrix:
   ```bash
   sudo bash /opt/gb-prism/deploy/run.sh scripts/assign-reviewers.js --matrix config/private/reviewers.csv --cycle cyc_gb-advisory_2026
   ```

## Updating later
```bash
cd ~/gb-prism-people && bash deploy/update.sh
```
This pulls the latest code from GitHub and restarts the app. Data, settings and private files are kept.

## Where things live on the server
| What | Where |
|---|---|
| App code | `/opt/gb-prism` |
| Database | `/var/lib/gb-prism/prism-people.db` (nightly backup to your bucket at 01:15 UTC) |
| Secrets and settings | `/etc/gb-prism/env` (readable only by root and the app) |
| GB private config | `/opt/gb-prism/config/private` |
| Logs | `sudo journalctl -u gb-prism -n 100` |

## Loading GB's real data (one command)

All real data lives in a private folder that is never committed: roster, decisions, 2026 forms, the 2025 PMS tab, LeaveBoard exports, the reviewer workbook and `hr-evidence.json` (facts checked against email). Upload the private bundle `gb-real-data.zip` to the server, then:

```bash
sudo mkdir -p /opt/gb-prism/config/private/real && sudo unzip -o ~/gb-real-data.zip -d /opt/gb-prism/config/private/real && sudo chown -R gbprism /opt/gb-prism/config/private && rm ~/gb-real-data.zip
```

```bash
cd /opt/gb-prism && sudo -u gbprism node --no-warnings scripts/load-gb-all.js --dir config/private/real --db /var/lib/gb-prism/prism-people.db --dry-run
```

Read the report, then run it again without `--dry-run`. Add `--cutover yyyy-mm-dd` only once GB has set the LeaveBoard cutover date; this posts opening balances. Re-running is safe. Restart afterwards with `sudo systemctl restart gb-prism`.

## Library and strategy KPIs

`library.json` in the private bundle holds every client, engagement (English and Arabic scope, years, status, lead, team, Drive folder), proposal outcome, and the 2026–2028 strategy objectives and KPIs. `load-gb-all.js` loads it after the projects so engagements link to the projects register (confirmed team members then appear automatically). Re-running never overwrites an engagement or proposal a partner has edited in the portal.

Everyone signed in can read the Library. Partners and People Ops change status, Drive links, scope and proposal outcomes there. No fees, contract values or client contacts are stored. Each person links their objectives to up to three strategy KPIs from their review page; colleagues see how many people support each KPI, partners and People Ops also see who.

## Timesheets, expenses, letters, checklists, policies, onboarding, CVs

The private bundle also carries `title-renames.json` (job-title decisions, e.g. Business Analyst (Grade 1) → Consultant), `onboarding-letters.json`, `checklists.json`, `policies-brand-expenses.json`, `brand/` (logo files) and `cv-template/media/` (the icons and logo used on CV slides). `load-gb-all.js` loads them all; re-running is safe.

- **Expenses** follow GB's claim form. Every line needs its receipt or invoice (PDF, JPEG, PNG or WebP, up to 5 MB, stored in the database). Claims go to the leave approver unless an `expense_approver` setting is set; the approver's own claims go to another partner. People Ops marks approved claims paid.
- **Timesheets** draft each month from assignments: 8 hours per working day, minus public holidays and approved leave. People correct and submit; partners and People Ops approve and see man-hours per project.
- **Letters**: People Ops prints from the template on letterhead (browser print / save as PDF). Pay fields are typed at print time and never saved.
- **CV slides** are generated as .pptx in GB's layout (`/api/cv/<id>` or `/api/cv/all`). Set `CV_ASSET_DIR` only if the icons live somewhere other than `config/private/real/cv-template/media`.

## Email notifications (requests, approvals, messages)

The portal emails whoever must act: a project manager or the final approver for time off, the approver for an expense claim, People Ops and the leave approver for letters, profile changes, timesheets and gym registrations, members of a conversation for new messages (at most one email per conversation per hour), and the office administrators for expiring documents. People can switch these emails off in My profile. Emails carry a one-line summary and a link — never balances, pay or ratings.

To send them, add SMTP settings to the server settings file (never to GitHub or chat):
```bash
sudo nano /etc/gb-prism/env
```
Add these lines (Google Workspace example: a mailbox such as notifications@gb-advisory.com with 2-Step Verification on and an **app password** created at myaccount.google.com → Security → App passwords):
```
SMTP_HOST=smtp.gmail.com
SMTP_PORT=587
SMTP_USER=notifications@gb-advisory.com
SMTP_PASS=the-16-letter-app-password
MAIL_FROM=GB People <notifications@gb-advisory.com>
```
Then `sudo systemctl restart gb-prism`. Until SMTP is set, emails wait in the outbox (Admin → Reminders) and nothing is lost.

## CVs in Google Slides

“Open in Google Slides” creates the CV as a Google Slides file in the person’s own Drive. It uses the same Google sign-in client, asking each person once for access to files the portal creates (drive.file — it cannot see anything else). One-time setup in Google Cloud (same project as the sign-in client): **APIs & Services → Library → Google Drive API → Enable**, then **OAuth consent screen → Data access → Add or remove scopes** → tick `.../auth/drive.file` → Save. No new redirect address is needed.

## Commercial, resource calendar, pipeline, surveys, offboarding, training, close-outs

Nothing to load: these start empty and are filled in the portal.

1. **Commercial (partners):** Commercial → *Cost rates and targets*: set a standard hourly cost per level (salary plus overheads ÷ working hours — never one person's salary) and a utilisation target. Then open each active project → *Set budget* (fee or T&M rate, budget hours) and add billing milestones. Partners are emailed at 75 %, 90 % and 100 % of budgeted hours; the lead gets the same alert with hours only.
2. **Resource calendar:** leads click a week to set each person's allocation %; until then time is split evenly and marked “estimated”. Book proposal time as tentative; it becomes the project team when the opportunity is won.
3. **Pipeline:** the Library's proposals appear by stage. Add values, owners and next steps; owners are reminded in the inbox when a next step is overdue. *Won* → *Create the project*.
4. **Surveys:** open a team pulse each quarter (anonymous; results from 3 answers). After each engagement, *Ask a client for feedback* — the client gets a private link at `https://<your address>/survey/…` (no sign-in). Results feed the strategy KPIs.
5. **Offboarding:** People Ops → Offboarding → *Start offboarding*; completing it switches the account off (history kept).
6. **Training** is on each person's Training page; certificate expiry reminders go out 60 days before.
7. **Close-outs:** when an engagement is marked completed in the Library, its lead gets a close-out in the inbox; reusable assets appear in Library → Toolkit.

## Office expenses and company documents

`office.json` names who keeps them (GB decision: Abdullah Abu-Alhija). It is applied only while nobody has been chosen in the portal; after that, partners change it on the Office expenses page. Office administrators, People Ops and partners see both pages; nobody else does. Documents expiring within 60 days, or expired, appear in their inbox. Receipts and scans are stored in the database (PDF or photo).

## Leave approver and LeaveBoard cutover (GB decisions)

```bash
cd /opt/gb-prism && sudo -u gbprism node --no-warnings scripts/set-leave-rules.js --db /var/lib/gb-prism/prism-people.db --approver layan@gb-advisory.com --cutover 2026-11-24
```

Until opening balances are posted, Time off tells people to keep using LeaveBoard. At close of business on the cutover day, export a fresh LeaveBoard **Annual situation** report (and the **Leaves** report for bookings after the cutover). Upload them in Admin → Imports, apply, then **Post opening balances** with the cutover date. That opens time off in Prism.

## LeaveBoard cutover checklist (24 Nov 2026)

1. **Before 24 Nov:** approve the leave policy in Admin → Policy settings.
2. **2027 entitlements (GB decision E):** dry-run, then post, so January requests are not charged against 0:
   `node scripts/leave-cutover.js grant --year 2027 --file config/private/real/entitlements-2027.csv --dry-run`, then without `--dry-run`.
3. **Close of business 24 Nov:** export LeaveBoard *Annual situation* and *Leaves*. In Admin → Imports upload each → Preview → Apply. On the Annual situation import, set the switch-over date to `2026-11-24` and click **Post opening balances**.
4. **Verify:** `node scripts/leave-cutover.js check --db /var/lib/gb-prism/prism-people.db`. Every row must say OK (exit code 0). Anything "NOT posted", "≠ LeaveBoard" or "0 days – confirm" is fixed before telling the team.
5. Time off opens in Prism only once opening balances exist at the cutover date. Set LeaveBoard to read-only.

## Changing the web address (e.g. prism → people.gb-advisory.com)

1. DNS: add an A record for the new name pointing at the server's static IP (keep the old record).
2. Google Cloud → APIs & Services → Credentials → the OAuth client → add `https://<new>/auth/google/callback` to Authorized redirect URIs (keep the old one until the switch is done).
3. On the server, set the new address and keep the old one forwarding:
   `sudo sed -i 's#^BASE_URL=.*#BASE_URL=https://<new>#' /etc/gb-prism/env && (sudo grep -q '^REDIRECT_FROM=' /etc/gb-prism/env || echo 'REDIRECT_FROM=<old>' | sudo tee -a /etc/gb-prism/env)`, then `./deploy/update.sh`.

## Workspace layout (November 2026 redesign)

Nothing to configure: the update changes how the portal is organised, not its data.

- **My workspace** (everyone) has four destinations: **Home**, **My Work** (Projects, Timesheet, Requests, Messages), **My Growth** (Reviews & goals, Training, Profile & CV, AI examples) and **Company** (Team, Library, Policies, Checklists, Profile & brand, Onboarding, Claude accounts).
- **Home** shows only the person's own tasks: onboarding in their first weeks, their review step when it is due, timesheets, deliverables due, policies, pulses. Approvals of other people's work never appear there.
- **Manager** (partners, People Ops, line managers, reviewers and project leads) holds **Approvals** (one queue: leave, expenses, timesheets, reviews, project teams, letters, CVs), **Team reviews**, the **Resource calendar** (week view with project blocks, leave and capacity; 12-week view one click away), and Pipeline, Commercial and Surveys where permitted.
- **Admin** (People Ops; partners see People, Reports and Offboarding; the office administrator sees Office expenses and Company documents) holds the remaining admin pages.
- Each project has one page, `#/project/<id>`: client, lead, your assignment, next milestone, timeline and deliverables. Deliverables and milestones are shown only to the project's team, its lead, partners and People Ops. Billing milestones and fees stay in Commercial.
- Old links keep working: `#/inbox` opens Manager → Approvals.

## Active projects list, project changes by employees, black-and-white photos

**What is running now.** GB's own list of running projects and who is on each is kept privately in `active-projects.json` (private bundle). It is authoritative: listed projects become active with exactly the listed people; every other running project is marked completed and its open assignments end the day before. Project leads are kept. Library engagements still marked running but not on the list are reported, not changed. Always dry-run first:

```bash
cd /opt/gb-prism && sudo -u gbprism node --no-warnings scripts/set-active-projects.js --db /var/lib/gb-prism/prism-people.db --file config/private/real/active-projects.json --by layan@gb-advisory.com
```

Read the report, then run the same command with `--apply` at the end.

**Employees keep it current.** My Work → Projects → **Update my projects**: join a running project (with their role), mark one they have left (last day), or correct their role. Each change goes to the project lead — or to partners and People Ops when there is no lead or the lead is asking — in Manager → Approvals, with an email. Declines need a reason, which the employee sees.

**Photos** are shown in black and white everywhere in the portal, and the stored photos (used on CV slides) are black and white from the private bundle.

## Engagement board and project discussion

Nothing to configure: migration 022 runs on start. Each engagement under My Work → Projects has **Overview**, **Board** and **Discussion**.

- **Board.** Cards are the project's deliverables, so the register, the project page, Home and reminders all show the same record. Columns: To do → In progress → Internal review → Ready to send → Done. *Blocked* is a flag with a reason.
  - Moving to Internal review needs a complete checklist and a reviewer (the card's reviewer, else the project lead). The owner cannot review their own work.
  - Only the reviewer, the lead, a partner or People Ops can pass a review (Ready to send) or mark a card Done.
  - Moves change only the internal workflow; sending to the client stays outside the board.
  - Cards move by drag-and-drop, by the Status control in the card (phone and keyboard), or with Alt + ←/→ on a focused card. A move that fails is undone on screen with the reason.
- **Discussion.** The project's discussion is the same conversation as in Messages. It has replies in threads, @mentions (only of people on the engagement), #card links, *Create task from message* (the task links back to the message) and *Pin as a decision* (lead, partners, People Ops).
- **Alerts.** Emails go out for an assignment, a review request, changes requested, a review passed, @mentions, and due tomorrow / overdue (once each). Routine moves and ordinary discussion send nothing; one action never emails the same person twice. Home shows your due tasks, the reviews asked of you and unread mentions, each linking to the exact card or thread.
- **Access.** Boards, cards, comments, threads, search results, alerts and deep links are limited to the project's lead and current team, partners and People Ops. Anyone else gets "not found". Drive links open with the file's own Google sharing.

## Employee records (admin only)

Admin → **Employee records** is GB's HR master file. It holds:
- **Job:** code, names and titles in English and Arabic, grade, department and division, dates, manager (from the org chart), employment type and contract end.
- **Pay:** basic salary, mobile and transportation allowances; gross is calculated.
- **Personal and identity:** birth date, gender, nationality, religion, marital status, national number, social security number and passport number.
- **Education, contacts and bank:** education, address and contacts, emergency contact, bank name and IBAN.

Only people with the **admin** role can open it — not partners, People Ops or managers. Everything except the employee code is **encrypted** on the server (AES-256-GCM). Every view, change and export is written to the audit log; the log records which fields changed, never the values.

**One-time setup (required before first use).** Create the encryption key on the server:

```bash
echo "HR_DATA_KEY=$(openssl rand -base64 32)" | sudo tee -a /etc/gb-prism/env > /dev/null && sudo systemctl restart gb-prism
```

Then **keep a copy of the key somewhere safe outside the server** (for example a password manager only partners can open):

```bash
sudo grep HR_DATA_KEY /etc/gb-prism/env
```

Without the key, the records — including those in backups — cannot be read. Never change it once records exist.

**Use.**
1. **Create records from GB People.** This fills codes (GB-001… by joining date), names, titles in English and Arabic, departments, joining and probation dates, birth dates, education, certificates and a proposed grade.
2. Add pay and confirm the grade.
3. **Ask employees for their details.** Each person gets an email and a Home task, and fills only their personal fields under My Growth → Employee record. They never see pay or grade.
4. Check what each person sent, tick what to apply, or return it with a note.
5. **Download Excel** exports the full file.

**Proposed grade** (A, B, C within each title): A in the first two years at GB, B from two years, C from four. Partners and directors have no grade. It is a starting point only: confirm or change it for each person.

## Performance management (2027 onward), promotions, compensation, 2025 history

**What changes for 2026.** The 2026 year-end review runs to completion on the current form, because that is what was communicated. One new rule applies now: a result can be released only after **every founder (Layan and Ghaith) confirms the exact final ratings**. Any calibration change afterwards needs confirming again. Employees see ratings and scores only after release. 2025 and 2026 results keep their original scale.

**The process from 2027.**

| Step | Who | Screen |
|---|---|---|
| Founders approve the policy (each of them) | Layan, Ghaith | Admin → Performance setup |
| Start the cycle; everyone except the founders takes part with their line manager as review manager | founder or admin | Admin → Performance setup |
| Up to three priorities (delivery, growth, firm contribution); the manager agrees them; later changes need approval | employee, manager | My Growth → My performance |
| Assignment kickoff (owns / what good looks like / dependencies); deadline clashes flagged | employee or manager | review page |
| Project snapshots: automatic at a milestone, roll-off and closure, and quarterly on long engagements, due in 5 working days; duplicates suppressed; shared when submitted; the employee can add context or ask for a correction | project lead (observer) | Manager → Team performance |
| Coaching in March, June (career) and September — no rating | manager | review page |
| Reflection: up to 3 accomplishments with evidence, 1 growth area, next responsibility | employee | My performance |
| Ratings 1–5 per dimension with evidence and rationale; N/A only with founder approval; insufficient evidence is recorded, never scored | manager | review page |
| Calibration side by side; changes need a rationale; score computed on the server | founders | Admin → Calibration |
| **Both founders confirm**, then one releases privately; the email has no scores | founders | review page |
| Acknowledge receipt or ask for a correction; amendments are audited and go back to both founders | employee, founders | — |
| Promotion cases: eligibility gates, readiness, the founders' approval of role, scope and date; overrides recorded; the roster is never changed automatically | manager, founders | Manager → Promotions |
| Compensation: founders and named compensation administrators only (the admin role alone is refused); encrypted; never triggers payroll or emails | founders | Admin → Compensation |

**2025 history import.** This is for the admin with compensation access: Ghaith or Layan names the person under Compensation → admins. Go to Admin → PMS history import:
1. Upload `2025_PMS_Outcome_Confidential.csv`, check the dry run (who matched, what needs mapping, flagged differences), then **Import**.
2. Optionally upload the Salaries tab workbook and `Bonuses.xlsx`. They are kept as separate worksheet proposals and compared with what was communicated.

Rules:
- People are matched by exact work email (CSV) or exact full name (worksheets).
- Anyone else, including people who have left, is skipped unless mapped by hand.
- Age is never read.
- Re-uploading the same file, or the same email message, does nothing.
- Nothing changes current profiles.

**Decisions the founders need to make before launch:**
1. Approve the four dimensions and weights (35/30/20/15), the 1–5 scale and the bands (4.50 Exceptional, 3.75 Exceeds, 3.00 Meets, 2.00 Partially, below 2.00 Below).
2. Promotion gates: score at least 4.00, no dimension below 3, six months of next-level responsibility. **Set the minimum time in grade** (left empty until decided).
3. Bonus guidance in months of salary (used only to flag proposals) and salary bands (not configured).
4. Whether employees see their approved compensation in GB People.
5. Who, besides the founders, may open compensation.

**Deployment order:** merge the employee-records PR (#21) first, then this one. Then on the server: `cd ~/gb-prism-people && bash deploy/update.sh` and `sudo systemctl restart gb-prism`. Migration 024 runs on start. `HR_DATA_KEY` must already be set (see Employee records): compensation uses the same encryption.

## Daily tasks (My Work → Tasks)

A Trello-style board for every employee: To do → Doing → Done.
- **Add a card** at the bottom of a column. Type `@Name` to assign it to a colleague, `today`, `tomorrow` or a weekday for the due date, and `#Label` for a colour label. Cards are due today unless you say otherwise.
- **Assigned to me / Assigned by me / Both**, plus Today, This week and Overdue filters.
- **Moving cards:** drag them, use the Column control in the card (phone and keyboard), or press Alt + ←/→. Done keeps the last two weeks.
- **Card detail:** labels, description, checklist, attachment links, comments and activity. Personal tasks can be archived.
- **Who can see a task:** only the person it's assigned to and the person who assigned it. Assigning emails the colleague, and their tasks due soon appear on their Home.
- **Project tasks** assigned to you also appear on this board. They open on their project board and keep the project's review rules.

Migration 025 rebuilds the task table so a task can exist without a project. Existing records and ids are kept.

## Trello features on Tasks, and the notification bell

- **Bell (top right, every page).** Lists every notification: assignments, comments, mentions, due dates, approvals and results. The same events are emailed to anyone who has email notifications on (My profile).
- **Members:** several people on one card. They see it on their board and are notified.
- **Watch** a card to hear about every comment, move and due-date change.
- **Start date** and a **reminder** per card: 1 day before (default), 2 days before, on the day, or none. Overdue is sent once.
- **Repeat:** every day, every working day (Sun–Thu), weekly or monthly. When the card is done, the next one appears in To do with the same labels, members and checklist (unticked). In quick add, write "every week" (or "weekly" at the end).
- **Filters:** search, label and member filters, an **Archived** list with Restore, and a **Calendar** view by due date.
- **Copy** a card, or **move** a personal card onto a project board you are on.

Migration 026 adds the notifications, card members and watchers tables, and the start date, reminder and repeat fields.

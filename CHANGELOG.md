# Changelog

## 31 December 2026

**Secondary**
- Wren makes its own timetable (`src/lib/timetabler/`). It fills itself in from the staff, rooms, classes and subjects already in Wren, says in plain words what will not fit, keeps drafts, and can put the old timetable back. A second check, written separately, makes sure nobody and no room is in two places at once. No other program is needed any more

**Primary and secondary**
- Early career teachers: the dates for the two years of induction, what is due or late, reviews with the new teacher's own comments, and a record to print. The dates follow the guidance for England as it stood in December 2026. That guidance changes on 1 September 2027
- Roost offers the school's own classes instead of nursery rooms

**Not finished**
- The database that comes with this repository is the nursery one. On it, the secondary timetable can be made, checked and kept as a draft, but not put into use: that needs the school's own lesson-period tables, which are not here yet
- Early career teachers opens for a school. If your database is not named `demo_primary` or `demo_secondary`, add `setting_kind` with the value `school` to the settings table

## 30 December 2026

**Security (all editions): please update**
- Half a sign-in opens nothing. When a head or manager has typed a PIN but not yet the code from their phone, only the page for that code answers (`src/middleware/two-factor-gate.js`). In the primary and secondary editions the PIN alone used to be enough for some pages
- A link to one form, or a ticket for one picture, is not a sign-in any more. The list of phone calls accepted them
- A pupil's sign-in opens the pupil's own pages and nothing else (`src/middleware/pupil-guard.js`). "Who am I" could answer a pupil with the details of a member of staff who had the same number

**Primary and secondary**
- Buttons that did nothing on the school pages work again: sign-in keypads, tabs, points, detentions, homework
- Photos show on observations, incidents, messages and profiles
- Saving a register updates each pupil's attendance figure, which the front page and lists show
- Attainment 8 is added up the way the Department for Education does it. The invented Progress 8 figure is gone: it needs Key Stage 2 results, which Wren does not hold
- Heads and managers can set up the code from their phone on first sign-in
- Training, resources, classes and a teacher's own class open with the right list first

## 29 December 2026 (since 10 December 2026)

**Security (nursery, primary and secondary editions): please update**
- Nothing under `/api` answers somebody who is not signed in, except sign-in itself, public pages and machines with their own proof (`src/middleware/signed-in-only.js`). Before this, points, clubs, trips, planning and who is in today answered anybody who could reach the address
- A signed-in parent can only ask for what the parent pages use, for their own children (`src/middleware/school-parent-guard.js`). Before this, a parent's sign-in on the main address could read other children's records
- Later the same day: a made-up signature in an address could get past the first rule above, and the parents' own address could still show another child's trips, points or consents. Both are closed. If you took a copy before this, please update
- Uploads are scanned for viruses where a scanner is set up; dependencies updated

**Children and families**
- Trips: families see a trip and answer for their child from their own app (off until a setting switches it on)
- Diary: an older or empty copy never overwrites a sleep, nappy, drink, note or meal; a second save with no photos works
- An unfinished observation keeps the words from every box; a removed observation is no longer counted
- Children list shows booked days, date of birth and who has no days booked; adding a child refuses a date that does not exist
- Phonics games, picture sheets and a checked grapheme catalogue; five big-movement activity cards

**Rooms and safety**
- Health and safety page: drills, daily checks, risk assessments and substances in one place
- Saves made off Wi-Fi are kept with the time they were made
- A medicine correction is shown beside the first entry in every export
- Safeguarding training counts for two years; reminders stay quiet on days the setting is shut

**Staff and management**
- Holiday: worked out in parts when working days change in the year, one limit on days carried over, no double booking
- Rota: a closed day counts everybody still on it, and one-off changes show; staff see only their own hours from published weeks
- Private supervision notes stay with managers; nobody signs their own supervision as the manager
- Staff handbook: read, search and sign on a phone, with each version kept
- Hide names: a page for swapping names for codes before text leaves the building

**Dates**
- School year, term and month steps that broke in January or on the 31st

## 10 December 2026 (since 2 December 2026)

**Money and funding**
- Funding claims month by month: what the council portal window was, what was claimed, what arrived, and the difference
- A funding check that lists where a bill and a funding record disagree, and a plain-words funding summary
- "How this bill was worked out" on a child's page, and invoice PDF buttons on each bill
- Read-only council portal exports kept in Wren, with a "compare with Wren" view; the accountant pack gains two funding sheets
- Fundraising appeals with a match ledger (nothing shows until an appeal is opened)

**Children and families**
- Termly updates written by the key person, with an evidence picker and a "who has written" view
- Ideas board for staff and families
- Health record page and birth certificate at registration, into an encrypted store (upload is off until switched on)
- Parent medicine form fixes (accept, doses, complete)

**Rooms and safety**
- Room boards for wall screens (own token; nothing happens until a board is added)
- Radiators shown as they are, with an optional radiator guard (off by default)
- Cot-room cameras: clearer failure message, zoom, pan and tilt behind a switch (off by default)
- Weekly register in the office portal; repairs summary
- Fix: staff-to-child ratios counted every child in the oldest age band when a date of birth arrived as a date object

**Staff and management**
- Supervision cycle: monthly notes, a short chat, both sign, PDF
- Handover pages: who does what if the owner is away, a tick list, foundation courses
- Decisions page: Wren explains, the owner decides
- Review queue: anything going to families, staff or outside bodies waits for an approve
- Send module with printed letters; "message a group" in Communications
- Key rotation centre and rotate requests (read-only inventory; nothing rotates by itself)

**Layout and AI (local models)**
- Layout editor on all four portals and keyword search
- One setting chooses the local model for each kind of job
- Task list the assistant can work from (off by default); content creator fix

**Fixes**: weekly bug-fix releases (homework sign-in, CCTV alerts, sleep-time guard, whiteboard requests, room groups).

Some newer features are in the source but are not yet switched on in the self-host (EYFS) server.

## 2 December 2026 (since 5 November 2026)

**Money**
- Itemised bills that show every working, a two-page invoice PDF with a plain "you owe" box, account statements
- Reconcile learns who pays, with types for money that isn't a fee
- Monthly "ready to sign off" packs (invoices, newsletter, payroll sheet, funding headcount), all switched off until you turn them on
- An owner-only money and funding assistant on a local model

**Children and families**
- One kind of termly report, one-tap termly updates, updates written from collected evidence
- Observations: edit history, editing after send, long video uploads in pieces
- Diary and sleep corrections, clearer medicine forms, accident-at-home and add-medication forms for parents
- "Sent home" activities, a SEN/EHCP guide, visual-support tools, sign-of-the-week for families
- Parents: calendar link, today's sleep and meals shown live, reactions and comments on observations, ID document upload
- Surveys and "what would help" ideas

**Rooms and safety**
- Room alarms and timers, headcount prompts, offline fire evacuation sheet
- Room tap-in and door fob support, heating and air-con page, accident and incident trend report
- Weekly security-scan summary

**Staff and management**
- Rota caps from bookings, searchable rota history, day-exact occupancy ratios
- Staff notices and sign-offs with signed records, supervision recorder, "My Record"
- Management rhythm calendar, shared task board, daily planner, pattern watch
- Key word signing course

**Messages and AI (local models)**
- Inbox by mailbox, context above each email or message, supplier and contacts directory
- Wren Assistant: chat, browser panel API, PDF reports, "do it for me" (off by default)
- Newsletter: simpler builder, import from a document, pictures
- Phone: routing engine and softphone (off until configured)

**Fixes** across all four portals: phone-width layouts, dark and light themes, double-send races, expired photo links, security hardening (signed media links, upload checks, login limits).

Some newer features are in the source but are not yet switched on in the self-host (EYFS) server.

-- 2026-12-25 — Wren Workflows: one engine, in Wren's own database, instead of n8n.
-- Decision: wren-docs/decisions/2026-12-25-wren-workflows-replace-n8n.md
--
-- ADDITIVE. No row is changed and nothing is dropped. No schema name in here: run it with the search path set to
-- the schema it is for (ladn, or a customer's own). The engine also applies this same file by itself the first time
-- it starts against a schema that has not had it, which is how customer installs get it.
--   docker exec -i wren-postgres psql -U wren -d wren -v ON_ERROR_STOP=1 -c "SET search_path TO ladn" -f - < this file
-- (migrations/2026-12-25-workflows-engine.sql is a link to this file: customer images carry src/ but not migrations/.)
-- Ships OFF: no workflow runs until settings.workflows_enabled is 'true'.

CREATE TABLE IF NOT EXISTS automations (
  id SERIAL PRIMARY KEY, recipe_key TEXT, name TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'notify', audience TEXT NOT NULL DEFAULT 'managers',
  title TEXT NOT NULL, body TEXT, schedule JSONB NOT NULL DEFAULT '{}', enabled BOOLEAN NOT NULL DEFAULT true, last_run_at TIMESTAMPTZ,
  next_run_at TIMESTAMPTZ, last_result TEXT, created_by INTEGER, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS automation_runs (
  id SERIAL PRIMARY KEY, automation_id INTEGER NOT NULL REFERENCES automations(id) ON DELETE CASCADE,
  ran_at TIMESTAMPTZ NOT NULL DEFAULT now(), result TEXT, ok BOOLEAN NOT NULL DEFAULT true);
CREATE INDEX IF NOT EXISTS automation_runs_automation_idx ON automation_runs (automation_id, ran_at DESC);

-- the workflow itself: when, if, then
ALTER TABLE automations ADD COLUMN IF NOT EXISTS template_key  TEXT;
ALTER TABLE automations ADD COLUMN IF NOT EXISTS trigger       JSONB;
ALTER TABLE automations ADD COLUMN IF NOT EXISTS conditions    JSONB NOT NULL DEFAULT '[]';
ALTER TABLE automations ADD COLUMN IF NOT EXISTS steps         JSONB;
ALTER TABLE automations ADD COLUMN IF NOT EXISTS active_from   TIMESTAMPTZ;   -- when it was switched on: nothing older starts it
ALTER TABLE automations ADD COLUMN IF NOT EXISTS checked_at    TIMESTAMPTZ;   -- the last time the engine looked
ALTER TABLE automations ADD COLUMN IF NOT EXISTS problem       TEXT;          -- why it could not look, in plain words
ALTER TABLE automations ADD COLUMN IF NOT EXISTS held_at       TIMESTAMPTZ;   -- it wanted to start too many at once
ALTER TABLE automations ADD COLUMN IF NOT EXISTS held_count    INTEGER;
ALTER TABLE automations ADD COLUMN IF NOT EXISTS updated_by    INTEGER;
ALTER TABLE automations ADD COLUMN IF NOT EXISTS archived_at   TIMESTAMPTZ;   -- "deleted": kept, because its log is kept
CREATE UNIQUE INDEX IF NOT EXISTS automations_moved_form_uq ON automations (template_key) WHERE template_key LIKE 'form:%';

-- one row each time a workflow starts for one thing (one certificate, one enquiry, one Monday)
ALTER TABLE automation_runs ADD COLUMN IF NOT EXISTS occurrence_key TEXT;
ALTER TABLE automation_runs ADD COLUMN IF NOT EXISTS status         TEXT;
ALTER TABLE automation_runs ADD COLUMN IF NOT EXISTS subject_type   TEXT;
ALTER TABLE automation_runs ADD COLUMN IF NOT EXISTS subject_id     INTEGER;
ALTER TABLE automation_runs ADD COLUMN IF NOT EXISTS facts          JSONB NOT NULL DEFAULT '{}';
ALTER TABLE automation_runs ADD COLUMN IF NOT EXISTS steps          JSONB;         -- the steps as they were when it started
ALTER TABLE automation_runs ADD COLUMN IF NOT EXISTS why            TEXT;
ALTER TABLE automation_runs ADD COLUMN IF NOT EXISTS step_no        INTEGER NOT NULL DEFAULT 1;
ALTER TABLE automation_runs ADD COLUMN IF NOT EXISTS attempts       INTEGER NOT NULL DEFAULT 0;
ALTER TABLE automation_runs ADD COLUMN IF NOT EXISTS next_at        TIMESTAMPTZ;
ALTER TABLE automation_runs ADD COLUMN IF NOT EXISTS finished_at    TIMESTAMPTZ;
ALTER TABLE automation_runs ADD COLUMN IF NOT EXISTS last_error     TEXT;
-- EXACTLY ONCE is this line, not careful code: the same thing cannot start the same workflow twice.
CREATE UNIQUE INDEX IF NOT EXISTS automation_runs_once_uq ON automation_runs (automation_id, occurrence_key) WHERE occurrence_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS automation_runs_due_idx ON automation_runs (next_at) WHERE status IN ('running', 'waiting');

-- what each step did, in words a manager can read. One row per step per run: a step cannot be done twice.
CREATE TABLE IF NOT EXISTS automation_run_steps (
  id        BIGSERIAL PRIMARY KEY,
  run_id    INTEGER NOT NULL REFERENCES automation_runs(id) ON DELETE CASCADE,
  step_no   INTEGER NOT NULL,
  kind      TEXT NOT NULL,
  state     TEXT NOT NULL DEFAULT 'done' CHECK (state IN ('done', 'open', 'stopped', 'failed')),
  said      TEXT NOT NULL,
  ref_type  TEXT,
  ref_id    BIGINT,
  detail    JSONB NOT NULL DEFAULT '{}',
  at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (run_id, step_no));

-- everything that waits for a person: a question, or something written that would leave the building.
-- PRIVATE: subject, body and addresses are a family's or a member of staff's. Managers only.
CREATE TABLE IF NOT EXISTS automation_approvals (
  id            SERIAL PRIMARY KEY,
  run_id        INTEGER NOT NULL REFERENCES automation_runs(id) ON DELETE CASCADE,
  automation_id INTEGER NOT NULL REFERENCES automations(id) ON DELETE CASCADE,
  step_no       INTEGER NOT NULL,
  kind          TEXT NOT NULL CHECK (kind IN ('question', 'email', 'letter', 'app', 'survey')),
  audience      TEXT NOT NULL CHECK (audience IN ('families', 'staff', 'internal')),
  who           TEXT,                       -- who may answer a question
  to_type       TEXT,
  to_id         INTEGER,
  to_emails     TEXT NOT NULL DEFAULT '',   -- the exact addresses the approver saw, comma separated
  subject       TEXT NOT NULL DEFAULT '',
  body          TEXT NOT NULL DEFAULT '',
  fingerprint   TEXT GENERATED ALWAYS AS (md5(kind || '|' || coalesce(to_type, '') || '|' || coalesce(to_id, 0)::text || '|' || to_emails || '|' || subject || '|' || body)) STORED,
  status        TEXT NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'approved', 'sending', 'sent', 'by_hand', 'no', 'failed')),
  made_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  approved_by   INTEGER,
  approved_fingerprint TEXT,
  decided_by    INTEGER,
  decided_at    TIMESTAMPTZ,
  reason        TEXT,
  sent_at       TIMESTAMPTZ,
  sent_to       TEXT NOT NULL DEFAULT '',
  test_only     BOOLEAN NOT NULL DEFAULT false,
  UNIQUE (run_id, step_no),
  -- THE GATE. The database itself refuses to mark anything as going out unless a named person approved these exact words.
  -- Changing a word after the approval changes the fingerprint, and the row is refused.
  CONSTRAINT automation_approvals_person_gate CHECK (
    kind = 'question' OR status NOT IN ('approved', 'sending', 'sent')
    OR (approved_by IS NOT NULL AND approved_fingerprint IS NOT DISTINCT FROM fingerprint)));
CREATE INDEX IF NOT EXISTS automation_approvals_open_idx ON automation_approvals (status, made_at) WHERE status IN ('waiting', 'approved', 'sending', 'failed');

-- who switched it on, who changed it
CREATE TABLE IF NOT EXISTS automation_changes (
  id            BIGSERIAL PRIMARY KEY,
  automation_id INTEGER REFERENCES automations(id) ON DELETE CASCADE,
  staff_id      INTEGER,
  what          TEXT NOT NULL,
  at            TIMESTAMPTZ NOT NULL DEFAULT now());

INSERT INTO settings (key, value) VALUES ('workflows_enabled', 'false') ON CONFLICT (key) DO NOTHING;

-- the new tables belong to whoever owns the old one (live: wren_app, the app's own login), and the empty scaffolding is labelled
DO $$
DECLARE o name; t text;
BEGIN
  SELECT tableowner INTO o FROM pg_tables WHERE schemaname = current_schema() AND tablename = 'automations';
  IF o IS NOT NULL AND o <> current_user THEN
    FOREACH t IN ARRAY ARRAY['automation_runs', 'automation_run_steps', 'automation_approvals', 'automation_changes'] LOOP
      EXECUTE format('ALTER TABLE %I OWNER TO %I', t, o);
    END LOOP;
  END IF;
  FOREACH t IN ARRAY ARRAY['automation_rules', 'automation_audit', 'wren_workflow_templates', 'wren_workflow_instances', 'wren_workflow_executions', 'module_workflows'] LOOP
    IF to_regclass(t) IS NOT NULL AND (SELECT tableowner FROM pg_tables WHERE schemaname = current_schema() AND tablename = t) IN (current_user, o) THEN
      BEGIN
        EXECUTE format('COMMENT ON TABLE %I IS %L', t, 'Not used since 25 Dec 2026. Workflows live in automations, automation_runs, automation_run_steps and automation_approvals.');
      EXCEPTION WHEN insufficient_privilege THEN NULL;
      END;
    END IF;
  END LOOP;
END $$;

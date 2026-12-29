
ALTER TABLE staff_fobs ADD COLUMN IF NOT EXISTS device_recno        INTEGER;
ALTER TABLE staff_fobs ADD COLUMN IF NOT EXISTS device_state        VARCHAR(24) DEFAULT 'unverified';
ALTER TABLE staff_fobs ADD COLUMN IF NOT EXISTS device_synced_at    TIMESTAMPTZ;
ALTER TABLE staff_fobs ADD COLUMN IF NOT EXISTS device_last_result  TEXT;
ALTER TABLE staff_fobs ADD COLUMN IF NOT EXISTS device_is_valid     BOOLEAN;
ALTER TABLE staff_fobs ADD COLUMN IF NOT EXISTS revoke_requested_at TIMESTAMPTZ;
ALTER TABLE staff_fobs ADD COLUMN IF NOT EXISTS revoke_requested_by INTEGER;
ALTER TABLE staff_fobs ADD COLUMN IF NOT EXISTS revoke_attempts     INTEGER DEFAULT 0;
ALTER TABLE staff_fobs ADD COLUMN IF NOT EXISTS revoke_last_error   TEXT;
ALTER TABLE staff_fobs ADD COLUMN IF NOT EXISTS issued_by           INTEGER;
ALTER TABLE staff_fobs ADD COLUMN IF NOT EXISTS replaced_by_fob_id  INTEGER;

-- Existing rows predate device verification and must not masquerade as verified.
UPDATE staff_fobs SET device_state = 'unverified' WHERE device_state IS NULL;

-- The pending-removal sweeper asks one question on a timer: "any fob still to be
-- pulled off the door?" A partial index keeps that a no-op when the answer is none.
CREATE INDEX IF NOT EXISTS idx_staff_fobs_pending_removal
  ON staff_fobs (revoke_requested_at)
  WHERE device_state = 'pending_removal';

INSERT INTO capabilities (key, display_name, category, description)
VALUES ('staff.access-fobs', 'Door fobs (issue / revoke)', 'staff',
        'Issue, replace and revoke NFC door fobs on the Dahua door station. ' ||
        '''view'' shows the keyring and the reconcile view; ''manage'' is required ' ||
        'to write to or remove a card from the door itself.')
ON CONFLICT (key) DO NOTHING;

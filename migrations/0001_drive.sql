-- Drive state. Everything lives in a space (a folder with no parent). Rights are OpenFGA tuples; the
-- `shares` table mirrors the share tuples only to be able to list them ("who has access") without scanning OpenFGA.

CREATE TABLE settings (
  id   int PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  data jsonb NOT NULL DEFAULT '{}'
);
INSERT INTO settings (id) VALUES (1);

CREATE TABLE folders (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  parent_id        uuid REFERENCES folders (id),
  space_id         uuid NOT NULL,                    -- the space this folder belongs to (itself for a space)
  name             text NOT NULL,
  owner_id         text,                             -- null for a team, company or HR space (the admins manage it)
  space_kind       text CHECK (space_kind IN ('personal', 'team', 'company', 'hr')),
  team_id          text,
  personal_for     text,                             -- the account a personal space was made for (it keeps it after a hand-over)
  employee_urn     text,                             -- the HR folder of an employee, and the welcome folder's owner link
  archived         boolean NOT NULL DEFAULT false,
  external_sharing text NOT NULL DEFAULT 'inherit' CHECK (external_sharing IN ('inherit', 'allowed', 'forbidden', 'approval')),
  trashed_at       timestamptz,
  trashed_by       text,
  trash_root       uuid,                             -- the folder or file that was deleted: what restore brings back
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX folders_parent ON folders (parent_id);
CREATE INDEX folders_space ON folders (space_id);
CREATE UNIQUE INDEX folders_personal_for ON folders (personal_for) WHERE space_kind = 'personal';
CREATE UNIQUE INDEX folders_team ON folders (team_id) WHERE space_kind = 'team';
CREATE UNIQUE INDEX folders_company ON folders (space_kind) WHERE space_kind IN ('company', 'hr');
CREATE UNIQUE INDEX folders_hr_employee ON folders (employee_urn) WHERE parent_id IS NOT NULL AND employee_urn IS NOT NULL AND owner_id IS NULL;

CREATE TABLE files (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  folder_id   uuid NOT NULL REFERENCES folders (id),
  space_id    uuid NOT NULL,
  name        text NOT NULL,
  owner_id    text NOT NULL,
  mime_type   text NOT NULL,
  size        bigint NOT NULL DEFAULT 0,             -- bytes of the latest version
  version     int NOT NULL DEFAULT 1,
  ocr_status  text NOT NULL DEFAULT 'none' CHECK (ocr_status IN ('none', 'pending', 'done', 'failed')),
  scan_status text NOT NULL DEFAULT 'skipped' CHECK (scan_status IN ('skipped', 'pending', 'clean', 'infected', 'failed')),
  scan_released boolean NOT NULL DEFAULT false,      -- an admin released it: never scanned again
  text_content text,                                 -- the text of a text file (searchable)
  ocr_text    text,                                  -- what OCR read (searchable)
  trashed_at  timestamptz,
  trashed_by  text,
  trash_root  uuid,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX files_folder ON files (folder_id);
CREATE INDEX files_space ON files (space_id);
CREATE INDEX files_owner ON files (owner_id);

CREATE TABLE file_versions (
  file_id     uuid NOT NULL REFERENCES files (id) ON DELETE CASCADE,
  version     int NOT NULL,
  size        bigint NOT NULL,
  storage_key text NOT NULL,
  storage_version_id text,                           -- the S3 version id: what an emergency restore copies from
  label       text,
  created_by  text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (file_id, version)
);

CREATE TABLE shares (
  item_id      uuid NOT NULL,
  item_kind    text NOT NULL CHECK (item_kind IN ('file', 'folder')),
  subject_kind text NOT NULL CHECK (subject_kind IN ('user', 'team')),
  subject_id   text NOT NULL,
  role         text NOT NULL CHECK (role IN ('reader', 'editor', 'owner')),
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (item_id, subject_kind, subject_id)
);
CREATE INDEX shares_subject ON shares (subject_kind, subject_id);

CREATE TABLE links (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  token         text NOT NULL UNIQUE,
  kind          text NOT NULL CHECK (kind IN ('file', 'folder', 'deposit')),
  target_id     uuid NOT NULL,
  status        text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'pending-approval', 'rejected', 'revoked')),
  expires_at    timestamptz,
  password_hash text,
  allow_download boolean NOT NULL DEFAULT true,
  max_file_size bigint,
  created_by    text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  revoked_at    timestamptz,
  open_count    int NOT NULL DEFAULT 0,
  last_opened_at timestamptz
);
CREATE INDEX links_target ON links (target_id);

CREATE TABLE activity (
  id        bigserial PRIMARY KEY,
  at        timestamptz NOT NULL DEFAULT now(),
  item_id   uuid NOT NULL,                           -- a file or a folder
  actor_id  text,                                    -- null for somebody using an external link
  action    text NOT NULL,
  detail    jsonb NOT NULL DEFAULT '{}'
);
CREATE INDEX activity_item ON activity (item_id, id DESC);

CREATE TABLE favorites (
  user_id    text NOT NULL,
  item_id    uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, item_id)
);

CREATE TABLE recents (
  user_id text NOT NULL,
  file_id uuid NOT NULL REFERENCES files (id) ON DELETE CASCADE,
  at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, file_id)
);

CREATE TABLE tags (
  item_id uuid NOT NULL,
  tag     text NOT NULL,
  PRIMARY KEY (item_id, tag)
);
CREATE INDEX tags_tag ON tags (tag);

CREATE TABLE uploads (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     text NOT NULL,
  name        text NOT NULL,
  size        bigint NOT NULL,
  mime_type   text NOT NULL,
  folder_id   uuid,
  file_id     uuid,                                   -- set: a new version of this file
  chunk_size  int NOT NULL,
  next_chunk  int NOT NULL DEFAULT 0,
  received    bigint NOT NULL DEFAULT 0,
  storage_key text NOT NULL,
  s3_upload_id text NOT NULL,
  parts       jsonb NOT NULL DEFAULT '[]',
  result_file_id uuid,                                -- set once completed: completing again returns it
  touched_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL
);

CREATE TABLE access_requests (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  target_urn   text NOT NULL,
  target_kind  text,
  target_id    uuid,
  requester_id text NOT NULL,
  role         text NOT NULL DEFAULT 'reader' CHECK (role IN ('reader', 'editor')),
  message      text,
  status       text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'refused')),
  decided_by   text,
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE backups (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  at         timestamptz NOT NULL DEFAULT now(),
  size_bytes bigint NOT NULL DEFAULT 0,
  status     text NOT NULL CHECK (status IN ('ok', 'failed')),
  snapshot_key text,
  message    text
);

CREATE TABLE restore_jobs (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  backup_id  uuid NOT NULL REFERENCES backups (id),
  status     text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'done', 'failed')),
  restored_folder_id uuid,
  message    text,
  created_by text NOT NULL
);

-- Background work: scan, OCR, object deletion, restore, ownership transfer. Polled, no extra service.
CREATE TABLE jobs (
  id       bigserial PRIMARY KEY,
  kind     text NOT NULL,
  payload  jsonb NOT NULL DEFAULT '{}',
  run_at   timestamptz NOT NULL DEFAULT now(),
  attempts int NOT NULL DEFAULT 0,
  done_at  timestamptz,
  error    text
);
CREATE INDEX jobs_due ON jobs (run_at) WHERE done_at IS NULL;

-- Accounts ID disabled: their external links are suspended, not deleted.
CREATE TABLE disabled_users (user_id text PRIMARY KEY);

CREATE TABLE audit_log (
  id       bigserial PRIMARY KEY,
  at       timestamptz NOT NULL DEFAULT now(),
  actor_id text NOT NULL,
  action   text NOT NULL,
  detail   jsonb NOT NULL DEFAULT '{}'
);

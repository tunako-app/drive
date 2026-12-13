-- Phase 3: the commenter share role, version locks, and who shared an item.

ALTER TABLE shares DROP CONSTRAINT shares_role_check;
ALTER TABLE shares ADD CONSTRAINT shares_role_check CHECK (role IN ('reader', 'commenter', 'editor', 'owner'));
-- Whoever made the share, for "shared with me". Null on a share made before this column: the screen then shows the owner.
ALTER TABLE shares ADD COLUMN shared_by text;

-- A frozen version. One lock per holder and version; a version with a lock is never pruned.
CREATE TABLE file_locks (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  file_id     uuid NOT NULL REFERENCES files (id) ON DELETE CASCADE,
  version     int NOT NULL,
  holder_urn  text NOT NULL,                       -- a sign:signrequest
  reason      text NOT NULL CHECK (reason IN ('signature-pending', 'signed-evidence')),
  read_only   boolean NOT NULL DEFAULT true,       -- true: the file takes no new version while the lock lives
  sha256      text,
  created_by  text NOT NULL,                       -- the user it was made for (the sender)
  holder_account text NOT NULL,                    -- the account that called: only it (or an admin) may release
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (file_id, version, holder_urn),
  -- No cascade: a prune that forgot the lock fails loudly instead of silently dropping the proof.
  FOREIGN KEY (file_id, version) REFERENCES file_versions (file_id, version)
);

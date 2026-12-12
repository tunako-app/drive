import { randomUUID } from 'node:crypto';
import { Injectable, Logger, NotFoundException, type OnModuleInit } from '@nestjs/common';
import { type AuthUser, Db, Outbox } from '@tunako/nest';
import type { PoolClient } from 'pg';
import { Items } from './items';
import { Jobs } from './jobs';
import { type FileRow, type FolderRow, UUID, type VersionRow } from './model';
import { ownerTuple, parentTuple, shareTuple } from './rights';
import { Storage } from './storage';

interface Snapshot {
  at: string;
  folders: FolderRow[];
  files: FileRow[];
  versions: VersionRow[];
  shares: Array<{
    item_id: string;
    item_kind: 'file' | 'folder';
    subject_kind: 'user' | 'team';
    subject_id: string;
    role: 'reader' | 'editor' | 'owner';
  }>;
}

/**
 * Backups and the emergency restore. The backup SOURCE is two things together:
 *  - the bytes: the bucket is versioned and Drive never overwrites a key, so a key it deletes (trash emptied,
 *    version pruned) stays readable as a noncurrent S3 version. Keep noncurrent versions at least as long as the
 *    oldest backup you want to restore from (an S3 lifecycle rule on the bucket, outside Drive).
 *  - the metadata: each run writes a JSON snapshot of the tree, versions and shares to `backups/<id>.json` in the
 *    same bucket (so it is encrypted and versioned like the rest).
 * A restore reads a snapshot and copies the bytes back from the recorded S3 version ids.
 */
@Injectable()
export class Backups implements OnModuleInit {
  private readonly log = new Logger('Backups');

  constructor(
    private readonly db: Db,
    private readonly items: Items,
    private readonly storage: Storage,
    private readonly jobs: Jobs,
    private readonly outbox: Outbox,
  ) {}

  onModuleInit(): void {
    this.jobs.register('restore', (p) => this.runRestore(p.jobId as string));
  }

  /** One backup run, reported to Home with `app.tunako.drive.backup.reported`. */
  async run(): Promise<{ id: string; status: 'ok' | 'failed' }> {
    const startedAt = new Date();
    const id = randomUUID();
    let status: 'ok' | 'failed' = 'ok';
    let message: string | null = null;
    let size = 0;
    let key: string | null = null;
    try {
      const snap = await this.snapshot();
      size = snap.versions.reduce((n, v) => n + Number(v.size), 0);
      key = `backups/${id}.json`;
      await this.storage.putBuffer(key, Buffer.from(JSON.stringify(snap)));
    } catch (err) {
      status = 'failed';
      message = (err as Error).message;
      this.log.error(`backup failed: ${message}`);
    }
    await this.db.tx(async (c) => {
      await c.query(
        'INSERT INTO backups (id, status, size_bytes, snapshot_key, message) VALUES ($1, $2, $3, $4, $5)',
        [id, status, size, key, message],
      );
      await this.outbox.add(
        c,
        'app.tunako.drive.backup.reported',
        this.items.urn('backup', id),
        {
          app: 'drive',
          status,
          startedAt: startedAt.toISOString(),
          finishedAt: new Date().toISOString(),
          sizeBytes: status === 'ok' ? size : null,
          message,
          refs: [],
        },
        'system',
      );
    });
    return { id, status };
  }

  private async snapshot(): Promise<Snapshot> {
    const folders = (await this.db.query<FolderRow>('SELECT * FROM folders')).rows;
    const files = (await this.db.query<FileRow>('SELECT * FROM files')).rows;
    const versions = (await this.db.query<VersionRow>('SELECT * FROM file_versions')).rows;
    const shares = (
      await this.db.query('SELECT item_id, item_kind, subject_kind, subject_id, role FROM shares')
    ).rows;
    return { at: new Date().toISOString(), folders, files, versions, shares } as Snapshot;
  }

  async list() {
    const { rows } = await this.db.query<{
      id: string;
      at: Date;
      size_bytes: string;
      status: 'ok' | 'failed';
    }>('SELECT id, at, size_bytes, status FROM backups ORDER BY at DESC LIMIT 200');
    return rows.map((b) => ({
      id: b.id,
      at: b.at.toISOString(),
      sizeBytes: Number(b.size_bytes),
      status: b.status,
    }));
  }

  async startRestore(u: AuthUser, backupId: string, body: { itemIds: string[]; targetFolderId?: string }) {
    const backup = UUID.test(backupId)
      ? (
          await this.db.query<{ id: string; snapshot_key: string | null }>(
            "SELECT id, snapshot_key FROM backups WHERE id = $1 AND status = 'ok'",
            [backupId],
          )
        ).rows[0]
      : undefined;
    if (!backup) throw new NotFoundException('unknown backup');
    if (body.targetFolderId) await this.items.folder(body.targetFolderId);
    const { rows } = await this.db.query<{ id: string }>(
      'INSERT INTO restore_jobs (backup_id, created_by) VALUES ($1, $2) RETURNING id',
      [backupId, u.id],
    );
    await this.db.tx(async (c) => {
      await c.query("INSERT INTO audit_log (actor_id, action, detail) VALUES ($1, 'backup.restore', $2)", [
        u.id,
        JSON.stringify({ backupId, ...body }),
      ]);
      await this.jobs.enqueue(
        'restore',
        { jobId: rows[0].id, itemIds: body.itemIds, targetFolderId: body.targetFolderId ?? null, by: u.id },
        c,
      );
    });
    return this.job(rows[0].id);
  }

  async job(id: string) {
    const row = UUID.test(id)
      ? (
          await this.db.query<{
            id: string;
            backup_id: string;
            status: string;
            restored_folder_id: string | null;
            message: string | null;
          }>('SELECT * FROM restore_jobs WHERE id = $1', [id])
        ).rows[0]
      : undefined;
    if (!row) throw new NotFoundException('unknown job');
    return {
      id: row.id,
      backupId: row.backup_id,
      status: row.status,
      restoredFolderId: row.restored_folder_id,
      message: row.message,
    };
  }

  /** The restore itself. Never overwrites: an item whose id is still in use comes back under a new id. */
  private async runRestore(jobId: string): Promise<void> {
    const { rows } = await this.db.query<{
      payload: { itemIds: string[]; targetFolderId: string | null; by: string };
    }>(
      "SELECT payload FROM jobs WHERE kind = 'restore' AND payload->>'jobId' = $1 ORDER BY id DESC LIMIT 1",
      [jobId],
    );
    const { itemIds, targetFolderId, by } = rows[0].payload;
    const backup = (
      await this.db.query<{ snapshot_key: string }>(
        'SELECT b.snapshot_key FROM restore_jobs j JOIN backups b ON b.id = j.backup_id WHERE j.id = $1',
        [jobId],
      )
    ).rows[0];
    try {
      const snap = await this.readSnapshot(backup.snapshot_key);
      const result = await this.restoreInto(snap, itemIds, targetFolderId, by);
      await this.db.query(
        "UPDATE restore_jobs SET status = 'done', restored_folder_id = $2, message = $3 WHERE id = $1",
        [jobId, result.folderId, result.message],
      );
    } catch (err) {
      await this.db.query("UPDATE restore_jobs SET status = 'failed', message = $2 WHERE id = $1", [
        jobId,
        (err as Error).message,
      ]);
    }
  }

  private async readSnapshot(key: string): Promise<Snapshot> {
    const { body } = await this.storage.get(key);
    const chunks: Buffer[] = [];
    for await (const c of body) chunks.push(c as Buffer);
    return JSON.parse(Buffer.concat(chunks).toString('utf8'), (k, v) =>
      typeof v === 'string' && /_at$/.test(k) ? new Date(v) : v,
    );
  }

  private async restoreInto(snap: Snapshot, itemIds: string[], targetFolderId: string | null, by: string) {
    const wantedFolders = new Set<string>();
    const wantedFiles = new Set<string>();
    const kids = new Map<string, FolderRow[]>();
    for (const f of snap.folders) kids.set(f.parent_id ?? '', [...(kids.get(f.parent_id ?? '') ?? []), f]);
    const addTree = (id: string) => {
      wantedFolders.add(id);
      for (const k of kids.get(id) ?? []) addTree(k.id);
    };
    for (const id of itemIds) {
      if (snap.folders.some((f) => f.id === id)) addTree(id);
      else if (snap.files.some((f) => f.id === id)) wantedFiles.add(id);
    }
    for (const f of snap.files) if (wantedFolders.has(f.folder_id)) wantedFiles.add(f.id);

    const parent = targetFolderId ? await this.items.folder(targetFolderId) : await this.restoreParent(by);
    const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ');
    const restoreRoot = targetFolderId ? parent : await this.makeFolder(parent, `Restauration ${stamp}`, by);
    const idMap = new Map<string, string>();
    const folderRows = new Map<string, FolderRow>();
    const tuples = [] as ReturnType<typeof ownerTuple>[];

    // Folders, parents first. The topmost wanted folders hang from the restore folder.
    const ordered = snap.folders.filter((f) => wantedFolders.has(f.id));
    const depth = (f: FolderRow): number =>
      f.parent_id && wantedFolders.has(f.parent_id)
        ? 1 + depth(snap.folders.find((x) => x.id === f.parent_id) as FolderRow)
        : 0;
    ordered.sort((a, b) => depth(a) - depth(b));
    for (const f of ordered) {
      const parentRow =
        f.parent_id && idMap.has(f.parent_id) ? (folderRows.get(f.parent_id) as FolderRow) : restoreRoot;
      const row = await this.db.tx(async (c) => this.insertFolder(c, f, parentRow, idMap));
      folderRows.set(f.id, row);
      idMap.set(f.id, row.id);
      tuples.push(parentTuple('folder', row.id, parentRow.id));
      if (row.owner_id) tuples.push(ownerTuple('folder', row.id, row.owner_id));
    }
    let restored = 0;
    let skipped = 0;
    for (const f of snap.files.filter((x) => wantedFiles.has(x.id))) {
      const parentRow = idMap.has(f.folder_id) ? (folderRows.get(f.folder_id) as FolderRow) : restoreRoot;
      const ok = await this.insertFile(snap, f, parentRow, idMap, tuples);
      if (ok) restored++;
      else skipped++;
    }
    for (const s of snap.shares) {
      const newId = idMap.get(s.item_id);
      if (!newId) continue;
      await this.db.query(
        'INSERT INTO shares (item_id, item_kind, subject_kind, subject_id, role) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING',
        [newId, s.item_kind, s.subject_kind, s.subject_id, s.role],
      );
      tuples.push(shareTuple(s.item_kind, newId, s.subject_kind, s.subject_id, s.role));
    }
    await this.items.rights.write(tuples);
    return {
      folderId: restoreRoot.id,
      message: `${restored} file(s) restored${skipped ? `, ${skipped} could not be read back from the object store` : ''}`,
    };
  }

  private async restoreParent(adminId: string): Promise<FolderRow> {
    const { rows } = await this.db.query<FolderRow>(
      "SELECT * FROM folders WHERE space_kind = 'personal' AND personal_for = $1 UNION ALL SELECT * FROM folders WHERE space_kind = 'company'",
      [adminId],
    );
    return rows[0];
  }

  private async makeFolder(parent: FolderRow, name: string, owner: string): Promise<FolderRow> {
    const row = await this.db.tx(async (c) => {
      const { rows } = await c.query<FolderRow>(
        'INSERT INTO folders (parent_id, space_id, name, owner_id) VALUES ($1, $2, $3, $4) RETURNING *',
        [parent.id, parent.space_id, name, owner],
      );
      await this.items.announceFolder(c, rows[0], owner);
      return rows[0];
    });
    await this.items.rights.write([
      ownerTuple('folder', row.id, owner),
      parentTuple('folder', row.id, parent.id),
    ]);
    return row;
  }

  private async idFree(c: PoolClient, id: string): Promise<boolean> {
    const used = await c.query(
      'SELECT 1 FROM folders WHERE id = $1 UNION ALL SELECT 1 FROM files WHERE id = $1',
      [id],
    );
    return used.rowCount === 0;
  }

  private async insertFolder(
    c: PoolClient,
    f: FolderRow,
    parent: FolderRow,
    idMap: Map<string, string>,
  ): Promise<FolderRow> {
    const id = (await this.idFree(c, f.id)) ? f.id : randomUUID();
    const { rows } = await c.query<FolderRow>(
      'INSERT INTO folders (id, parent_id, space_id, name, owner_id, archived) VALUES ($1, $2, $3, $4, $5, false) RETURNING *',
      [id, parent.id, parent.space_id, f.name, f.owner_id],
    );
    idMap.set(f.id, id);
    await this.items.announceFolder(c, rows[0], f.owner_id ?? 'system');
    return rows[0];
  }

  /** One file with the versions whose bytes can still be read. False when none can. */
  private async insertFile(
    snap: Snapshot,
    f: FileRow,
    parent: FolderRow,
    idMap: Map<string, string>,
    tuples: ReturnType<typeof ownerTuple>[],
  ): Promise<boolean> {
    const versions = snap.versions.filter((v) => v.file_id === f.id).sort((a, b) => a.version - b.version);
    const copies: Array<{ v: VersionRow; key: string; versionId?: string }> = [];
    for (const v of versions) {
      const key = `blobs/${randomUUID()}`;
      try {
        const copied = await this.storage.copy(v.storage_key, key, v.storage_version_id ?? undefined);
        copies.push({ v, key, versionId: copied.versionId });
      } catch {
        // that version's bytes are gone (past the noncurrent-version retention): skip it
      }
    }
    if (copies.length === 0) return false;
    const latest = copies[copies.length - 1];
    await this.db.tx(async (c) => {
      const id = (await this.idFree(c, f.id)) ? f.id : randomUUID();
      idMap.set(f.id, id);
      await c.query(
        `INSERT INTO files (id, folder_id, space_id, name, owner_id, mime_type, size, version, ocr_status, scan_status, scan_released, text_content, ocr_text)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
        [
          id,
          parent.id,
          parent.space_id,
          f.name,
          f.owner_id,
          f.mime_type,
          latest.v.size,
          latest.v.version,
          f.ocr_status === 'pending' ? 'none' : f.ocr_status,
          f.scan_status === 'pending' ? 'skipped' : f.scan_status,
          f.scan_released,
          f.text_content,
          f.ocr_text,
        ],
      );
      for (const cp of copies)
        await c.query(
          'INSERT INTO file_versions (file_id, version, size, storage_key, storage_version_id, label, created_by, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
          [
            id,
            cp.v.version,
            cp.v.size,
            cp.key,
            cp.versionId ?? null,
            cp.v.label,
            cp.v.created_by,
            cp.v.created_at,
          ],
        );
      await this.outbox.add(
        c,
        'app.tunako.drive.file.created',
        this.items.urn('file', id),
        {
          fileUrn: this.items.urn('file', id),
          name: f.name,
          ownerId: f.owner_id,
          mimeType: f.mime_type,
          size: Number(latest.v.size),
          ...(f.text_content ? { textContent: [...f.text_content].slice(0, 4096).join('') } : {}),
          folderUrn: this.items.urn('folder', parent.id),
          refs: [],
        },
        'system',
      );
      await this.items.log(c, id, null, 'created', { restoredFromBackup: true });
      tuples.push(ownerTuple('file', id, f.owner_id), parentTuple('file', id, parent.id));
    });
    return true;
  }
}

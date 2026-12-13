import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Readable } from 'node:stream';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Inject,
  Injectable,
  NotFoundException,
  PayloadTooLargeException,
} from '@nestjs/common';
import { type AuthUser, Db } from '@tunako/nest';
import archiver from 'archiver';
import type { Response } from 'express';
import type { PoolClient } from 'pg';
import { DRIVE_CONFIG, type DriveConfig } from './config';
import { Items } from './items';
import { type FileRow, type FolderRow, isOcrMime, isTextMime, safeName, type VersionRow } from './model';
import { parseUpload } from './multipart';
import { ownerTuple, parentTuple } from './rights';
import { Storage, type Stored } from './storage';

/** The multipart call takes files up to 100 MB; bigger ones are resumable uploads. */
export const SINGLE_UPLOAD_MAX = 100 * 1024 * 1024;
const TEXT_READ_BYTES = 400_000;
const EVENT_TEXT_CHARS = 4096;
const MIB = 1024 * 1024;
const MAX_PARTS = 9000; // S3 allows 10000; keep headroom

export const chunkSizeFor = (size: number) => Math.max(8 * MIB, Math.ceil(size / MAX_PARTS / MIB) * MIB);

export interface Incoming extends Stored {
  key: string;
  name: string;
  mime: string;
}

const newKey = () => `blobs/${randomUUID()}`;

/** What bytes become: files and versions, uploads, downloads, copies. */
@Injectable()
export class Content {
  constructor(
    private readonly items: Items,
    private readonly db: Db,
    readonly storage: Storage,
    @Inject(DRIVE_CONFIG) private readonly cfg: DriveConfig,
  ) {}

  // ---- guards ----

  /** 507 when storing `extra` more bytes would pass the owner's (or the team space's) quota. */
  async assertQuota(
    ownerId: string,
    space: FolderRow | { id: string; space_kind: string | null },
    extra: number,
  ) {
    const s = await this.items.settings.get();
    if (s.quotaPerUserBytes !== null) {
      const { rows } = await this.db.query<{ n: string }>(
        `SELECT coalesce(sum(v.size), 0) AS n FROM file_versions v JOIN files f ON f.id = v.file_id WHERE f.owner_id = $1`,
        [ownerId],
      );
      if (Number(rows[0].n) + extra > s.quotaPerUserBytes)
        throw new HttpException('your quota is reached', 507);
    }
    if (s.quotaPerTeamBytes !== null && space.space_kind === 'team') {
      const { rows } = await this.db.query<{ n: string }>(
        `SELECT coalesce(sum(v.size), 0) AS n FROM file_versions v JOIN files f ON f.id = v.file_id WHERE f.space_id = $1`,
        [space.id],
      );
      if (Number(rows[0].n) + extra > s.quotaPerTeamBytes)
        throw new HttpException('the team quota is reached', 507);
    }
  }

  async maxBytes(): Promise<number> {
    return (await this.items.settings.get()).maxFileSizeBytes;
  }

  // ---- committing stored bytes ----

  private async statuses(mime: string) {
    const s = await this.items.settings.get();
    const scanning = s.antivirusEnabled && !!this.cfg.clamd;
    return {
      scan: scanning ? ('pending' as const) : ('skipped' as const),
      ocr: isOcrMime(mime) ? ('pending' as const) : ('none' as const),
    };
  }

  /** The text of a text file: the first part of it, decoded (searchable, and 4 KB of it travels in the event). */
  private async readText(key: string, mime: string): Promise<string | null> {
    if (!isTextMime(mime)) return null;
    return (await this.storage.head(key, TEXT_READ_BYTES)).toString('utf8');
  }

  /** Makes a new file (version 1) from bytes already in the store. */
  async commitNew(actor: string | null, owner: string, folder: FolderRow, inc: Incoming): Promise<FileRow> {
    const st = await this.statuses(inc.mime);
    const text = await this.readText(inc.key, inc.mime);
    const row = await this.db.tx(async (c) => {
      const { rows } = await c.query<FileRow>(
        `INSERT INTO files (folder_id, space_id, name, owner_id, mime_type, size, ocr_status, scan_status, text_content)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
        [folder.id, folder.space_id, inc.name, owner, inc.mime, inc.size, st.ocr, st.scan, text],
      );
      const f = rows[0];
      await c.query(
        'INSERT INTO file_versions (file_id, version, size, storage_key, storage_version_id, created_by) VALUES ($1, 1, $2, $3, $4, $5)',
        [f.id, inc.size, inc.key, inc.versionId ?? null, owner],
      );
      await this.items.outbox.add(
        c,
        'app.tunako.drive.file.created',
        this.items.urn('file', f.id),
        {
          fileUrn: this.items.urn('file', f.id),
          name: f.name,
          ownerId: owner,
          mimeType: f.mime_type,
          size: inc.size,
          ...(text !== null ? { textContent: [...text].slice(0, EVENT_TEXT_CHARS).join('') } : {}),
          folderUrn: this.items.urn('folder', folder.id),
          refs: [],
        },
        actor ?? 'system',
      );
      await this.items.log(c, f.id, actor, 'created', { folderId: folder.id });
      if (actor)
        await c.query('INSERT INTO recents (user_id, file_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [
          actor,
          f.id,
        ]);
      await this.queueProcessing(c, f.id, st);
      return f;
    });
    await this.items.rights.write([
      ownerTuple('file', row.id, owner),
      parentTuple('file', row.id, folder.id),
    ]);
    return row;
  }

  private async queueProcessing(c: PoolClient, fileId: string, st: { scan: string; ocr: string }) {
    if (st.scan === 'pending') await this.items.jobs.enqueue('scan', { fileId }, c);
    if (st.ocr === 'pending') await this.items.jobs.enqueue('ocr', { fileId }, c);
  }

  /**
   * Adds a version to a file from bytes already in the store. With `coalesceSeconds`, a latest version written
   * by the same person that long ago or less, with no label and no lock, is replaced instead: the autosave of
   * Docs keeps the history to meaningful versions. Its `created_at` stays, so the window does not slide and a
   * long editing session still gets a version every `coalesceSeconds`.
   */
  async commitVersion(
    actor: string,
    file: FileRow,
    inc: Incoming,
    restoredFrom?: number,
    coalesceSeconds = 0,
  ): Promise<FileRow> {
    const st = await this.statuses(file.mime_type);
    const text = await this.readText(inc.key, file.mime_type);
    try {
      return await this.db.tx(async (c) => {
        const locked = (await c.query<FileRow>('SELECT * FROM files WHERE id = $1 FOR UPDATE', [file.id]))
          .rows[0];
        // Checked again under the row lock: a lock taken while the bytes were uploading still wins.
        await this.assertNotFrozen(file.id, c);
        const previous =
          coalesceSeconds > 0
            ? (
                await c.query<{ storage_key: string }>(
                  `SELECT v.storage_key FROM file_versions v
                   WHERE v.file_id = $1 AND v.version = $2 AND v.created_by = $3 AND v.label IS NULL
                     AND v.created_at > now() - make_interval(secs => $4)
                     AND NOT EXISTS (SELECT 1 FROM file_locks l WHERE l.file_id = v.file_id AND l.version = v.version)`,
                  [file.id, locked.version, actor, coalesceSeconds],
                )
              ).rows[0]
            : undefined;
        const version = previous ? locked.version : locked.version + 1;
        if (previous) {
          await c.query(
            'UPDATE file_versions SET size = $3, storage_key = $4, storage_version_id = $5 WHERE file_id = $1 AND version = $2',
            [file.id, version, inc.size, inc.key, inc.versionId ?? null],
          );
          await this.items.jobs.enqueue('purge-objects', { keys: [previous.storage_key] }, c);
        } else {
          await c.query(
            'INSERT INTO file_versions (file_id, version, size, storage_key, storage_version_id, created_by) VALUES ($1, $2, $3, $4, $5, $6)',
            [file.id, version, inc.size, inc.key, inc.versionId ?? null, actor],
          );
        }
        const { rows } = await c.query<FileRow>(
          `UPDATE files SET version = $2, size = $3, updated_at = now(), text_content = $4,
                  ocr_status = $5, ocr_text = CASE WHEN $5 = 'pending' THEN NULL ELSE ocr_text END,
                  scan_status = CASE WHEN scan_released THEN scan_status ELSE $6 END
           WHERE id = $1 RETURNING *`,
          [file.id, version, inc.size, text, st.ocr, st.scan],
        );
        if (!previous) {
          await this.items.outbox.add(
            c,
            'app.tunako.drive.file.version.added',
            this.items.urn('file', file.id),
            { fileUrn: this.items.urn('file', file.id), version, size: inc.size, name: file.name, refs: [] },
            actor,
          );
          await this.items.log(c, file.id, actor, restoredFrom ? 'version-restored' : 'version-added', {
            version,
            ...(restoredFrom ? { restoredFrom } : {}),
          });
          await this.prune(c, file.id);
        }
        await this.queueProcessing(c, file.id, {
          scan: rows[0].scan_status === 'pending' ? 'pending' : 'skipped',
          ocr: st.ocr,
        });
        return rows[0];
      });
    } catch (err) {
      // Refused by a lock that came in while the bytes uploaded: nothing points at them.
      if (err instanceof HttpException && err.getStatus() === 423)
        await this.storage.remove(inc.key).catch(() => undefined);
      throw err;
    }
  }

  /**
   * Drops the versions past the retention settings (never the latest, never in an archived folder, never a
   * locked version). A locked version does not count toward `versionsMax`: the cap is on the others.
   */
  async prune(c: PoolClient, fileId?: string): Promise<number> {
    const s = await this.items.settings.get();
    const { rows } = await c.query<{ storage_key: string }>(
      `WITH ranked AS (
         SELECT v.file_id, v.version, v.label, v.created_at,
                row_number() OVER (PARTITION BY v.file_id ORDER BY v.version DESC) AS rn
         FROM file_versions v
         WHERE ($1::uuid IS NULL OR v.file_id = $1)
           AND NOT EXISTS (SELECT 1 FROM file_locks l WHERE l.file_id = v.file_id AND l.version = v.version)
       )
       DELETE FROM file_versions v USING ranked r, files f
       WHERE v.file_id = r.file_id AND v.version = r.version AND f.id = v.file_id AND v.version <> f.version
         AND (r.rn > $2 OR (r.label IS NULL AND r.created_at < now() - make_interval(days => $3)))
         AND NOT EXISTS (
           WITH RECURSIVE up AS (
             SELECT id, parent_id, archived FROM folders WHERE id = f.folder_id
             UNION ALL SELECT p.id, p.parent_id, p.archived FROM folders p JOIN up ON p.id = up.parent_id
           ) SELECT 1 FROM up WHERE archived)
       RETURNING v.storage_key`,
      [fileId ?? null, s.versionsMax, s.versionsKeepDays],
    );
    if (rows.length)
      await this.items.jobs.enqueue('purge-objects', { keys: rows.map((r) => r.storage_key) }, c);
    return rows.length;
  }

  /** 423 while a `readOnly` lock stands on the file (a signature in progress, a signed document). */
  async assertNotFrozen(
    fileId: string,
    c: { query: (text: string, params?: unknown[]) => Promise<{ rows: unknown[] }> } = this.db,
  ): Promise<void> {
    const { rows } = await c.query('SELECT 1 FROM file_locks WHERE file_id = $1 AND read_only', [fileId]);
    if (rows.length) throw new HttpException('the file is locked read only: it takes no new version', 423);
  }

  // ---- creating files ----

  private async folderForNewFile(
    u: AuthUser | null,
    owner: string,
    folderId: string,
    name: string,
    extra = 0,
  ) {
    const folder = await this.items.folder(folderId);
    if (u) await this.items.rights.require(u, 'edit', 'folder', folderId);
    await this.items.assertWritable(folderId);
    await this.items.settingsForbid(name);
    await this.assertQuota(owner, folder, extra);
    return folder;
  }

  private async personalSpaceId(userId: string): Promise<string> {
    const { rows } = await this.db.query<{ id: string }>(
      "SELECT id FROM folders WHERE space_kind = 'personal' AND personal_for = $1",
      [userId],
    );
    if (!rows[0]) throw new NotFoundException('you have no personal space yet');
    return rows[0].id;
  }

  async createTextFile(
    u: AuthUser,
    body: { name: string; content: string; mimeType?: string; folderId?: string },
  ) {
    if (!body.name?.trim()) throw new BadRequestException('name is empty');
    const buf = Buffer.from(body.content ?? '', 'utf8');
    if (buf.length > SINGLE_UPLOAD_MAX) throw new PayloadTooLargeException('use a resumable upload');
    const folderId = body.folderId ?? (await this.personalSpaceId(u.id));
    const folder = await this.folderForNewFile(u, u.id, folderId, body.name, buf.length);
    const key = newKey();
    const stored = await this.storage.putBuffer(key, buf);
    const row = await this.commitNew(u.id, u.id, folder, {
      ...stored,
      key,
      name: body.name.trim(),
      mime: body.mimeType ?? 'text/plain',
    });
    return this.items.getFile(u, row.id);
  }

  /** Streams a multipart upload (new file, or a new version when `fileId` is given) into the store. */
  async uploadMultipart(u: AuthUser, req: IncomingMessage, fileId?: string, coalesceSeconds = 0) {
    const id = await parseUpload(req, async (fields, file) => {
      const max = Math.min(await this.maxBytes(), SINGLE_UPLOAD_MAX);
      const name = (fields.name || file.filename || 'file').trim();
      if (fileId) {
        const row = await this.items.file(fileId);
        await this.items.rights.require(u, 'edit', 'file', fileId);
        await this.items.assertWritable(row.folder_id);
        await this.assertNotFrozen(fileId);
        const inc = await this.store(file.stream, max, name, file.mime);
        await this.assertQuotaAfter(u.id, row.space_id, inc);
        return (await this.commitVersion(u.id, row, inc, undefined, coalesceSeconds)).id;
      }
      const folderId = fields.folderId || (await this.personalSpaceId(u.id));
      const folder = await this.folderForNewFile(u, u.id, folderId, name);
      const inc = await this.store(file.stream, max, name, file.mime);
      await this.assertQuotaAfter(u.id, folder.space_id, inc, folder);
      return (await this.commitNew(u.id, u.id, folder, inc)).id;
    });
    return this.items.getFile(u, id);
  }

  private async store(stream: Readable, max: number, name: string, mime: string): Promise<Incoming> {
    const key = newKey();
    const stored = await this.storage.putStream(key, stream, max).catch(async (err) => {
      await this.storage.remove(key).catch(() => undefined);
      throw err instanceof PayloadTooLargeException
        ? new PayloadTooLargeException('over 100 MB or over the size limit: use a resumable upload')
        : err;
    });
    if ((stream as unknown as { truncated?: boolean }).truncated) {
      await this.storage.remove(key).catch(() => undefined);
      throw new PayloadTooLargeException('file is over the size limit');
    }
    return { ...stored, key, name, mime: mime || 'application/octet-stream' };
  }

  /** Quota is checked once the real size is known (a multipart request does not announce it). */
  private async assertQuotaAfter(owner: string, spaceId: string, inc: Incoming, folder?: FolderRow) {
    const space = folder ?? (await this.items.folder(spaceId));
    try {
      await this.assertQuota(owner, space, inc.size);
    } catch (err) {
      await this.storage.remove(inc.key).catch(() => undefined);
      throw err;
    }
  }

  /** A visitor's file through a deposit link: owned by the link's creator, no user to check rights for. */
  async deposit(linkOwner: string, folderId: string, req: IncomingMessage, maxFileSize: number | null) {
    return parseUpload(req, async (fields, file) => {
      const max = Math.min(maxFileSize ?? Number.MAX_SAFE_INTEGER, await this.maxBytes(), SINGLE_UPLOAD_MAX);
      const name = (fields.name || file.filename || 'file').trim();
      const folder = await this.folderForNewFile(null, linkOwner, folderId, name);
      const inc = await this.store(file.stream, max, name, file.mime);
      await this.assertQuotaAfter(linkOwner, folder.space_id, inc, folder);
      await this.commitNew(null, linkOwner, folder, inc);
      return { name, size: inc.size };
    });
  }

  async copyFile(u: AuthUser, id: string, folderId: string, name?: string) {
    const row = await this.items.file(id);
    await this.items.rights.require(u, 'view', 'file', id);
    this.blockIfQuarantined(row);
    const folder = await this.folderForNewFile(u, u.id, folderId, name ?? row.name, Number(row.size));
    const v = await this.latestVersion(row);
    const key = newKey();
    const copied = await this.storage.copy(v.storage_key, key, v.storage_version_id ?? undefined);
    const copy = await this.commitNew(u.id, u.id, folder, {
      key,
      versionId: copied.versionId,
      size: Number(v.size),
      name: (name ?? row.name).trim(),
      mime: row.mime_type,
    });
    await this.db.tx((c) => this.items.log(c, id, u.id, 'copied', { to: copy.id }));
    return this.items.getFile(u, copy.id);
  }

  // ---- versions ----

  async latestVersion(row: FileRow): Promise<VersionRow> {
    return this.version(row.id, row.version);
  }

  async version(fileId: string, version: number): Promise<VersionRow> {
    const { rows } = await this.db.query<VersionRow>(
      'SELECT * FROM file_versions WHERE file_id = $1 AND version = $2',
      [fileId, version],
    );
    if (!rows[0]) throw new NotFoundException('unknown version');
    return rows[0];
  }

  async listVersions(u: AuthUser, id: string) {
    await this.items.file(id);
    await this.items.rights.require(u, 'view', 'file', id);
    const { rows } = await this.db.query<VersionRow>(
      'SELECT * FROM file_versions WHERE file_id = $1 ORDER BY version DESC',
      [id],
    );
    return rows.map(versionDto);
  }

  async labelVersion(u: AuthUser, id: string, version: number, label: string | null) {
    const row = await this.items.file(id);
    await this.items.rights.require(u, 'edit', 'file', id);
    await this.items.assertWritable(row.folder_id);
    await this.version(id, version);
    const { rows } = await this.db.query<VersionRow>(
      'UPDATE file_versions SET label = $3 WHERE file_id = $1 AND version = $2 RETURNING *',
      [id, version, label?.trim() || null],
    );
    return versionDto(rows[0]);
  }

  async restoreVersion(u: AuthUser, id: string, version: number) {
    const row = await this.items.file(id);
    await this.items.rights.require(u, 'edit', 'file', id);
    await this.items.assertWritable(row.folder_id);
    this.blockIfQuarantined(row);
    await this.assertNotFrozen(id);
    const old = await this.version(id, version);
    await this.assertQuota(row.owner_id, { id: row.space_id, space_kind: null }, Number(old.size));
    const key = newKey();
    const copied = await this.storage.copy(old.storage_key, key, old.storage_version_id ?? undefined);
    await this.commitVersion(
      u.id,
      row,
      { key, versionId: copied.versionId, size: Number(old.size), name: row.name, mime: row.mime_type },
      version,
    );
    return this.items.getFile(u, id);
  }

  // ---- resumable uploads ----

  async startUpload(
    u: AuthUser,
    body: { name: string; size: number; mimeType: string; folderId?: string; fileId?: string },
  ) {
    if (!body.name?.trim() || !Number.isInteger(body.size) || body.size < 0)
      throw new BadRequestException('name and a size in bytes are required');
    if (body.size > (await this.maxBytes())) throw new PayloadTooLargeException('over the size limit');
    let folderId = body.folderId;
    let owner = u.id;
    if (body.fileId) {
      const row = await this.items.file(body.fileId);
      await this.items.rights.require(u, 'edit', 'file', body.fileId);
      await this.items.assertWritable(row.folder_id);
      await this.assertNotFrozen(body.fileId);
      await this.assertQuota(row.owner_id, { id: row.space_id, space_kind: null }, body.size);
      owner = row.owner_id;
      folderId = undefined;
    } else {
      folderId = folderId ?? (await this.personalSpaceId(u.id));
      await this.folderForNewFile(u, u.id, folderId, body.name, body.size);
    }
    const key = newKey();
    const uploadId = await this.storage.startMultipart(key);
    const { rows } = await this.db.query<UploadRow>(
      `INSERT INTO uploads (user_id, name, size, mime_type, folder_id, file_id, chunk_size, storage_key, s3_upload_id, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, now() + interval '7 days') RETURNING *`,
      [
        owner === u.id ? u.id : u.id,
        body.name.trim(),
        body.size,
        body.mimeType || 'application/octet-stream',
        folderId ?? null,
        body.fileId ?? null,
        chunkSizeFor(body.size),
        key,
        uploadId,
      ],
    );
    return uploadDto(rows[0]);
  }

  private async upload(u: AuthUser, id: string): Promise<UploadRow> {
    const { rows } = await this.db.query<UploadRow>(
      'SELECT * FROM uploads WHERE id = $1 AND user_id = $2 AND expires_at > now()',
      [id, u.id],
    );
    if (!rows[0]) throw new NotFoundException('unknown or expired upload');
    return rows[0];
  }

  async getUpload(u: AuthUser, id: string) {
    return uploadDto(await this.upload(u, id));
  }

  async abortUpload(u: AuthUser, id: string) {
    const up = await this.upload(u, id);
    await this.storage.abortMultipart(up.storage_key, up.s3_upload_id);
    await this.db.query('DELETE FROM uploads WHERE id = $1', [id]);
  }

  /** One chunk, streamed from the request to the store. Idempotent: a chunk already received is not stored twice. */
  async uploadChunk(u: AuthUser, id: string, index: number, req: IncomingMessage) {
    const up = await this.upload(u, id);
    if (up.result_file_id) throw new ConflictException(uploadDto(up));
    if (index < up.next_chunk) return uploadDto(up);
    if (index > up.next_chunk) throw new ConflictException(uploadDto(up));
    const expected = Math.min(up.chunk_size, Number(up.size) - index * up.chunk_size);
    if (expected <= 0) throw new BadRequestException('no chunk with this index');
    if (Number(req.headers['content-length']) !== expected)
      throw new BadRequestException(
        `this chunk must be ${expected} bytes (a Content-Length header is required)`,
      );
    const etag = await this.storage.uploadPart(
      up.storage_key,
      up.s3_upload_id,
      index + 1,
      req as unknown as Readable,
      expected,
    );
    const { rows } = await this.db.query<UploadRow>(
      `UPDATE uploads SET next_chunk = next_chunk + 1, received = received + $3, parts = parts || $4::jsonb,
              touched_at = now(), expires_at = now() + interval '7 days'
       WHERE id = $1 AND next_chunk = $2 RETURNING *`,
      [id, index, expected, JSON.stringify([{ ETag: etag, PartNumber: index + 1 }])],
    );
    return uploadDto(rows[0] ?? (await this.upload(u, id)));
  }

  async completeUpload(u: AuthUser, id: string) {
    const up = await this.upload(u, id);
    if (up.result_file_id) return this.items.getFile(u, up.result_file_id);
    const total = Math.ceil(Number(up.size) / up.chunk_size);
    if (up.next_chunk < total) throw new ConflictException(uploadDto(up));
    let versionId: string | undefined;
    if (total === 0) {
      await this.storage.abortMultipart(up.storage_key, up.s3_upload_id);
      versionId = (await this.storage.putBuffer(up.storage_key, Buffer.alloc(0))).versionId;
    } else {
      versionId = await this.storage.completeMultipart(up.storage_key, up.s3_upload_id, up.parts);
    }
    const inc: Incoming = {
      key: up.storage_key,
      versionId,
      size: Number(up.size),
      name: up.name,
      mime: up.mime_type,
    };
    const file = up.file_id
      ? await this.commitVersion(u.id, await this.items.file(up.file_id), inc)
      : await this.commitNew(u.id, u.id, await this.items.folder(up.folder_id as string), inc);
    await this.db.query('UPDATE uploads SET result_file_id = $2 WHERE id = $1', [id, file.id]);
    return this.items.getFile(u, file.id);
  }

  /** Drops uploads nobody touched for seven days and frees their parts. */
  async dropExpiredUploads(): Promise<number> {
    const { rows } = await this.db.query<UploadRow>(
      'DELETE FROM uploads WHERE expires_at <= now() RETURNING *',
    );
    for (const up of rows)
      if (!up.result_file_id) await this.storage.abortMultipart(up.storage_key, up.s3_upload_id);
    return rows.length;
  }

  // ---- downloads ----

  blockIfQuarantined(row: FileRow) {
    if (row.scan_status === 'infected') throw new ForbiddenException('the file is quarantined');
  }

  /** Streams a version (the latest by default) to the response, honouring a `Range` header. */
  async sendFile(res: Response, row: FileRow, v: VersionRow, range?: string, inline = false) {
    const { body, length, contentRange } = await this.storage.get(v.storage_key, {
      versionId: undefined,
      range,
    });
    res.status(contentRange ? 206 : 200);
    res.setHeader(
      'Content-Type',
      inline && isTextMime(row.mime_type) ? 'text/plain; charset=utf-8' : row.mime_type,
    );
    res.setHeader('Content-Length', String(length));
    res.setHeader('Accept-Ranges', 'bytes');
    if (contentRange) res.setHeader('Content-Range', contentRange);
    if (!inline)
      res.setHeader(
        'Content-Disposition',
        `attachment; filename*=UTF-8''${encodeURIComponent(safeName(row.name))}`,
      );
    await pipeToResponse(body, res);
  }

  async downloadFile(
    u: AuthUser,
    res: Response,
    id: string,
    opts: { version?: number; range?: string; inline?: boolean } = {},
  ) {
    const row = await this.items.file(id);
    await this.items.rights.require(u, 'view', 'file', id);
    this.blockIfQuarantined(row);
    const v = opts.version ? await this.version(id, opts.version) : await this.latestVersion(row);
    await this.db.tx(async (c) => {
      await this.items.log(c, id, u.id, 'downloaded', { version: v.version });
    });
    await this.items.touchRecent(u.id, id);
    await this.sendFile(res, row, v, opts.range, opts.inline);
  }

  /** The folder as a ZIP, streamed: files are opened one at a time, nothing is held whole. */
  async downloadFolder(u: AuthUser, res: Response, id: string) {
    const root = await this.items.folder(id);
    await this.items.rights.require(u, 'view', 'folder', id);
    const folders = (
      await this.db.query<FolderRow>(
        `WITH RECURSIVE d AS (SELECT * FROM folders WHERE id = $1
         UNION ALL SELECT f.* FROM folders f JOIN d ON f.parent_id = d.id WHERE f.trashed_at IS NULL)
       SELECT * FROM d`,
        [id],
      )
    ).rows;
    const byId = new Map(folders.map((f) => [f.id, f]));
    const pathOf = (folderId: string): string => {
      const f = byId.get(folderId) as FolderRow;
      return f.id === id ? '' : `${pathOf(f.parent_id as string)}${safeName(f.name)}/`;
    };
    const files = (
      await this.db.query<FileRow & { storage_key: string }>(
        `SELECT f.*, v.storage_key FROM files f JOIN file_versions v ON v.file_id = f.id AND v.version = f.version
       WHERE f.folder_id = ANY($1) AND f.trashed_at IS NULL AND f.scan_status <> 'infected' ORDER BY f.name`,
        [folders.map((f) => f.id)],
      )
    ).rows;
    res.status(200);
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename*=UTF-8''${encodeURIComponent(safeName(root.name))}.zip`,
    );
    const zip = archiver('zip', { zlib: { level: 1 } });
    zip.on('error', (err) => res.destroy(err));
    zip.pipe(res);
    for (const f of files) {
      const { body } = await this.storage.get(f.storage_key);
      const done = new Promise<void>((r) => zip.once('entry', () => r()));
      zip.append(body, { name: `${pathOf(f.folder_id)}${safeName(f.name)}` });
      await done;
    }
    await zip.finalize();
  }
}

/** Resolves when the body has been fully written, rejects (and ends the response) when the read fails. */
export function pipeToResponse(body: Readable, res: Response): Promise<void> {
  return new Promise((resolve) => {
    body.on('error', (err) => res.destroy(err));
    res.on('close', () => {
      body.destroy();
      resolve();
    });
    body.pipe(res);
  });
}

export interface UploadRow {
  id: string;
  user_id: string;
  name: string;
  size: string | number;
  mime_type: string;
  folder_id: string | null;
  file_id: string | null;
  chunk_size: number;
  next_chunk: number;
  received: string | number;
  storage_key: string;
  s3_upload_id: string;
  parts: Array<{ ETag: string; PartNumber: number }>;
  result_file_id: string | null;
  expires_at: Date;
}

export const uploadDto = (r: UploadRow) => ({
  id: r.id,
  name: r.name,
  size: Number(r.size),
  chunkSize: r.chunk_size,
  received: Number(r.received),
  nextChunk: r.next_chunk,
  expiresAt: r.expires_at.toISOString(),
});

export const versionDto = (v: VersionRow) => ({
  version: v.version,
  size: Number(v.size),
  label: v.label,
  createdAt: v.created_at.toISOString(),
  createdBy: v.created_by,
});

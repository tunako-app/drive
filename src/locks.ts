import { BadRequestException, ConflictException, ForbiddenException, Injectable } from '@nestjs/common';
import { Db, parseUrn } from '@tunako/nest';
import type { Actor } from './act-as';
import { Content } from './content';
import { Items } from './items';
import { type FileLockRow, lockDto, UUID } from './model';
import { Rights } from './rights';

const REASONS = ['signature-pending', 'signed-evidence'];

export interface LockBody {
  version?: number;
  holderUrn?: string;
  reason?: string;
  readOnly?: boolean;
}

/** Version locks: a service freezes a version (Sign: the PDF of a request, then the signed PDF and its proof). */
@Injectable()
export class Locks {
  constructor(
    private readonly items: Items,
    private readonly content: Content,
    private readonly db: Db,
    private readonly rights: Rights,
  ) {}

  async list(u: Actor, fileId: string) {
    await this.items.file(fileId);
    await this.rights.require(u, 'view', 'file', fileId);
    const { rows } = await this.db.query<FileLockRow>(
      'SELECT * FROM file_locks WHERE file_id = $1 ORDER BY created_at DESC, id',
      [fileId],
    );
    return rows.map(lockDto);
  }

  /** `created` is false when this holder had already locked this version: the first lock is answered. */
  async create(u: Actor, fileId: string, body: LockBody) {
    const { version, holderUrn, reason, readOnly } = this.parse(u, body);
    const file = await this.items.file(fileId, { trashed: true });
    // `can_edit`, not `viewer`: a reader must not freeze somebody else's file (Sign locks its own copy).
    await this.rights.require(u, 'edit', 'file', fileId);
    if (file.trashed_at) throw new ConflictException('the file is in the trash');
    const v = await this.content.version(fileId, version);
    const mine = await this.find(fileId, version, holderUrn);
    if (mine) return { lock: lockDto(mine), created: false };
    // The contract's 409: in an archived folder a version already frozen as signed evidence takes no other holder.
    if (await this.items.isArchived(file.folder_id)) {
      const { rows } = await this.db.query(
        "SELECT 1 FROM file_locks WHERE file_id = $1 AND version = $2 AND reason = 'signed-evidence'",
        [fileId, version],
      );
      if (rows.length)
        throw new ConflictException('the folder is archived and this version is frozen by another holder');
    }
    const sha256 = await this.content.storage.sha256(v.storage_key);
    const made = await this.db.tx(async (c) => {
      // Same row lock as a new version takes: either the lock stands before the version, or after it.
      await c.query('SELECT 1 FROM files WHERE id = $1 FOR UPDATE', [fileId]);
      const { rows } = await c.query<FileLockRow>(
        `INSERT INTO file_locks (file_id, version, holder_urn, reason, read_only, sha256, created_by, holder_account)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (file_id, version, holder_urn) DO NOTHING RETURNING *`,
        [fileId, version, holderUrn, reason, readOnly, sha256, u.id, u.via ?? u.id],
      );
      if (rows[0]) await this.items.log(c, fileId, u.id, 'locked', { version, holderUrn, reason, readOnly });
      return rows[0];
    });
    if (made) return { lock: lockDto(made), created: true };
    return { lock: lockDto((await this.find(fileId, version, holderUrn)) as FileLockRow), created: false };
  }

  /** Idempotent: a lock that is not there is already released. */
  async release(u: Actor, fileId: string, lockId: string) {
    if (!UUID.test(fileId) || !UUID.test(lockId)) return;
    const { rows } = await this.db.query<FileLockRow>(
      'SELECT * FROM file_locks WHERE id = $1 AND file_id = $2',
      [lockId, fileId],
    );
    const lock = rows[0];
    if (!lock) return;
    // The holder is the account that took the lock (Sign's service account), not the person it acted for.
    const caller = u.via ?? u.id;
    const holder = caller === lock.holder_account;
    if (!holder && !(await this.rights.isAdmin(caller)))
      throw new ForbiddenException('only the holder of the lock or an admin may release it');
    await this.db.tx(async (c) => {
      await c.query('DELETE FROM file_locks WHERE id = $1', [lockId]);
      await this.items.log(c, fileId, u.id, 'unlocked', {
        version: lock.version,
        holderUrn: lock.holder_urn,
        reason: lock.reason,
        ...(holder ? {} : { byAdmin: caller }),
      });
    });
  }

  private find(fileId: string, version: number, holderUrn: string) {
    return this.db
      .query<FileLockRow>(
        'SELECT * FROM file_locks WHERE file_id = $1 AND version = $2 AND holder_urn = $3',
        [fileId, version, holderUrn],
      )
      .then((r) => r.rows[0]);
  }

  private parse(u: Actor, b: LockBody) {
    const body = (b ?? {}) as Record<string, unknown>;
    const extra = Object.keys(body).filter(
      (k) => !['version', 'holderUrn', 'reason', 'readOnly'].includes(k),
    );
    if (extra.length) throw new BadRequestException(`unknown field ${extra[0]}`);
    const { version, holderUrn, reason, readOnly = true } = b;
    if (!Number.isInteger(version) || (version as number) < 1)
      throw new BadRequestException('version must be an integer from 1');
    const urn = typeof holderUrn === 'string' ? parseUrn(holderUrn) : null;
    if (urn?.app !== 'sign' || urn.type !== 'signrequest' || urn.org !== u.org)
      throw new BadRequestException('holderUrn must be a sign:signrequest of this organization');
    if (!REASONS.includes(reason as string))
      throw new BadRequestException('reason must be signature-pending or signed-evidence');
    if (typeof readOnly !== 'boolean') throw new BadRequestException('readOnly must be a boolean');
    return { version: version as number, holderUrn: holderUrn as string, reason: reason as string, readOnly };
  }
}

import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  GoneException,
  Inject,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { type AuthUser, Db, TUNAKO_CONFIG, type TunakoConfig } from '@tunako/nest';
import type { Response } from 'express';
import { Content } from './content';
import { Items } from './items';
import { type FileRow, type FolderRow, type ItemKind, UUID } from './model';
import { Rights } from './rights';

export interface LinkRow {
  id: string;
  token: string;
  kind: 'file' | 'folder' | 'deposit';
  target_id: string;
  status: 'active' | 'pending-approval' | 'rejected' | 'revoked';
  expires_at: Date | null;
  password_hash: string | null;
  allow_download: boolean;
  max_file_size: string | null;
  created_by: string;
  created_at: Date;
  revoked_at: Date | null;
  open_count: number;
  last_opened_at: Date | null;
}

export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  return `${salt.toString('hex')}:${scryptSync(password, salt, 32).toString('hex')}`;
}

export function passwordMatches(password: string, stored: string): boolean {
  const [salt, hash] = stored.split(':');
  const got = scryptSync(password, Buffer.from(salt, 'hex'), 32);
  return timingSafeEqual(got, Buffer.from(hash, 'hex'));
}

export interface NewLinkBody {
  expiresAt?: string | null;
  password?: string;
  allowDownload?: boolean;
}

/**
 * External links are NOT OpenFGA: a random token Drive checks itself, no tuple, no user. The token is the
 * credential, so it is long and random; the optional password is stored as a salted scrypt hash.
 */
@Injectable()
export class Links {
  constructor(
    private readonly items: Items,
    private readonly rights: Rights,
    private readonly content: Content,
    private readonly db: Db,
    @Inject(TUNAKO_CONFIG) private readonly cfg: TunakoConfig,
  ) {}

  // ---- dto ----

  private statusOf(r: LinkRow): 'active' | 'pending-approval' | 'rejected' | 'revoked' | 'expired' {
    if (r.status === 'active' && r.expires_at && r.expires_at.getTime() <= Date.now()) return 'expired';
    return r.status;
  }

  dto(r: LinkRow) {
    const prefix = r.kind === 'deposit' ? 'd' : 'l';
    return {
      id: r.id,
      url: `${this.cfg.appUrls.drive}/${prefix}/${r.token}`,
      targetUrn: this.items.urn(r.kind === 'file' ? 'file' : 'folder', r.target_id),
      kind: r.kind,
      status: this.statusOf(r),
      expiresAt: r.expires_at ? r.expires_at.toISOString() : null,
      passwordProtected: r.password_hash !== null,
      allowDownload: r.allow_download,
      createdBy: r.created_by,
      createdAt: r.created_at.toISOString(),
      revokedAt: r.revoked_at ? r.revoked_at.toISOString() : null,
      openCount: r.open_count,
      lastOpenedAt: r.last_opened_at ? r.last_opened_at.toISOString() : null,
      ...(r.max_file_size !== null ? { maxFileSizeBytes: Number(r.max_file_size) } : {}),
    };
  }

  // ---- policy ----

  /** The rule for a folder: its own override, else the nearest ancestor's, else the organization's. */
  async policyFor(folderId: string): Promise<'allowed' | 'approval' | 'forbidden'> {
    for (const f of await this.items.ancestors(folderId)) {
      if (f.external_sharing !== 'inherit') return f.external_sharing;
    }
    return (await this.items.settings.get()).externalSharing;
  }

  private async checkExpiry(expiresAt: string | null | undefined, required: boolean): Promise<Date | null> {
    let at: Date | null = null;
    if (expiresAt) {
      at = new Date(expiresAt);
      if (Number.isNaN(at.getTime())) throw new BadRequestException('expiresAt is not a date');
      if (at.getTime() <= Date.now()) throw new BadRequestException('expiresAt must be in the future');
    }
    if (required && !at) throw new BadRequestException('a deposit link always ends: expiresAt is required');
    const { externalLinkMaxDays } = await this.items.settings.get();
    if (externalLinkMaxDays !== null) {
      const max = Date.now() + externalLinkMaxDays * 86_400_000;
      if (!at || at.getTime() > max)
        throw new BadRequestException(`an external link lives ${externalLinkMaxDays} days at most`);
    }
    return at;
  }

  // ---- creating, listing, changing ----

  private async make(
    u: AuthUser,
    kind: 'file' | 'folder' | 'deposit',
    targetId: string,
    folderForPolicy: string,
    body: NewLinkBody & { maxFileSizeBytes?: number | null },
    expiryRequired: boolean,
  ) {
    const policy = await this.policyFor(folderForPolicy);
    if (policy === 'forbidden') throw new ForbiddenException('external links are forbidden here');
    if (body.password !== undefined && (typeof body.password !== 'string' || body.password.length < 8))
      throw new BadRequestException('the password needs at least 8 characters');
    const expiresAt = await this.checkExpiry(body.expiresAt, expiryRequired);
    const status = policy === 'approval' ? 'pending-approval' : 'active';
    const row = await this.db.tx(async (c) => {
      const { rows } = await c.query<LinkRow>(
        `INSERT INTO links (token, kind, target_id, status, expires_at, password_hash, allow_download, max_file_size, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
        [
          randomBytes(24).toString('base64url'),
          kind,
          targetId,
          status,
          expiresAt,
          body.password ? hashPassword(body.password) : null,
          body.allowDownload ?? true,
          body.maxFileSizeBytes ?? null,
          u.id,
        ],
      );
      await this.items.log(c, targetId, u.id, 'link-created', { linkId: rows[0].id, kind, status });
      if (status === 'active') await this.announce(c, rows[0], u.id);
      return rows[0];
    });
    return this.dto(row);
  }

  private async announce(c: import('pg').PoolClient, r: LinkRow, actor: string) {
    const target = this.items.urn(r.kind === 'file' ? 'file' : 'folder', r.target_id);
    await this.items.outbox.add(
      c,
      'app.tunako.drive.link.created',
      target,
      {
        targetUrn: target,
        linkId: r.id,
        expiresAt: r.expires_at ? r.expires_at.toISOString() : null,
        passwordProtected: r.password_hash !== null,
        allowDownload: r.allow_download,
        kind: r.kind,
        refs: [],
      },
      actor,
    );
  }

  async createFileLink(u: AuthUser, id: string, body: NewLinkBody) {
    const row = await this.items.file(id);
    await this.rights.require(u, 'owner', 'file', id);
    this.content.blockIfQuarantined(row);
    return this.make(u, 'file', id, row.folder_id, body, false);
  }

  async createFolderLink(u: AuthUser, id: string, body: NewLinkBody) {
    await this.items.folder(id);
    await this.rights.require(u, 'owner', 'folder', id);
    return this.make(u, 'folder', id, id, body, false);
  }

  async createDeposit(u: AuthUser, id: string, body: NewLinkBody & { maxFileSizeBytes?: number | null }) {
    await this.items.folder(id);
    await this.rights.require(u, 'owner', 'folder', id);
    return this.make(u, 'deposit', id, id, { ...body, allowDownload: false }, true);
  }

  async listFor(u: AuthUser, kind: ItemKind, id: string, deposits = false) {
    if (kind === 'file') await this.items.file(id);
    else await this.items.folder(id);
    await this.rights.require(u, 'owner', kind, id);
    const kinds = deposits ? ['deposit'] : kind === 'file' ? ['file'] : ['folder'];
    const { rows } = await this.db.query<LinkRow>(
      'SELECT * FROM links WHERE target_id = $1 AND kind = ANY($2) ORDER BY created_at DESC',
      [id, kinds],
    );
    return rows.map((r) => this.dto(r));
  }

  async listAll(u: AuthUser, status?: string) {
    await this.rights.requireAdmin(u);
    const { rows } = await this.db.query<LinkRow>('SELECT * FROM links ORDER BY created_at DESC LIMIT 500');
    return rows.map((r) => this.dto(r)).filter((l) => !status || l.status === status);
  }

  private async mine(u: AuthUser, id: string): Promise<LinkRow> {
    const row = UUID.test(id)
      ? (await this.db.query<LinkRow>('SELECT * FROM links WHERE id = $1', [id])).rows[0]
      : undefined;
    if (!row) throw new NotFoundException('unknown link');
    await this.rights.require(u, 'owner', row.kind === 'file' ? 'file' : 'folder', row.target_id);
    return row;
  }

  async update(u: AuthUser, id: string, body: NewLinkBody) {
    const row = await this.mine(u, id);
    if (
      body.password !== undefined &&
      body.password !== null &&
      (typeof body.password !== 'string' || body.password.length < 8)
    )
      throw new BadRequestException('the password needs at least 8 characters');
    const expiresAt =
      body.expiresAt === undefined
        ? row.expires_at
        : await this.checkExpiry(body.expiresAt, row.kind === 'deposit');
    const hash =
      body.password === undefined
        ? row.password_hash
        : body.password === null
          ? null
          : hashPassword(body.password);
    const { rows } = await this.db.query<LinkRow>(
      'UPDATE links SET expires_at = $2, password_hash = $3, allow_download = COALESCE($4, allow_download) WHERE id = $1 RETURNING *',
      [id, expiresAt, hash, body.allowDownload ?? null],
    );
    await this.db.tx((c) => this.items.log(c, row.target_id, u.id, 'link-updated', { linkId: id }));
    return this.dto(rows[0]);
  }

  async revoke(u: AuthUser, id: string) {
    const row = await this.mine(u, id);
    if (row.status === 'revoked') return;
    await this.db.tx(async (c) => {
      await c.query("UPDATE links SET status = 'revoked', revoked_at = now() WHERE id = $1", [id]);
      await this.items.log(c, row.target_id, u.id, 'link-revoked', { linkId: id });
    });
  }

  async approve(u: AuthUser, id: string) {
    await this.rights.requireAdmin(u);
    const row = (
      await this.db.query<LinkRow>('SELECT * FROM links WHERE id = $1', [UUID.test(id) ? id : null])
    ).rows[0];
    if (!row) throw new NotFoundException('unknown link');
    if (row.status === 'rejected' || row.status === 'revoked')
      throw new ConflictException(`already ${row.status}`);
    if (row.status === 'pending-approval') {
      return this.dto(
        await this.db.tx(async (c) => {
          const { rows } = await c.query<LinkRow>(
            "UPDATE links SET status = 'active' WHERE id = $1 RETURNING *",
            [id],
          );
          await this.announce(c, rows[0], u.id);
          return rows[0];
        }),
      );
    }
    return this.dto(row);
  }

  async reject(u: AuthUser, id: string) {
    await this.rights.requireAdmin(u);
    const row = (
      await this.db.query<LinkRow>('SELECT * FROM links WHERE id = $1', [UUID.test(id) ? id : null])
    ).rows[0];
    if (!row) throw new NotFoundException('unknown link');
    if (row.status === 'active') throw new ConflictException('already approved');
    if (row.status === 'pending-approval') {
      const { rows } = await this.db.query<LinkRow>(
        "UPDATE links SET status = 'rejected' WHERE id = $1 RETURNING *",
        [id],
      );
      return this.dto(rows[0]);
    }
    return this.dto(row);
  }

  // ---- public side: no account ----

  /** The link a token names, if it may be used now. 404 unknown, 401 password, 410 not usable. */
  private async usable(
    token: string,
    password: string | undefined,
    kinds: Array<LinkRow['kind']>,
  ): Promise<LinkRow> {
    const row = (await this.db.query<LinkRow>('SELECT * FROM links WHERE token = $1', [token])).rows[0];
    if (!row || !kinds.includes(row.kind)) throw new NotFoundException('unknown link');
    if (row.status !== 'active') throw new GoneException('this link is not active');
    if (row.expires_at && row.expires_at.getTime() <= Date.now())
      throw new GoneException('this link has expired');
    const disabled = await this.db.query('SELECT 1 FROM disabled_users WHERE user_id = $1', [row.created_by]);
    if (disabled.rowCount) throw new GoneException('this link is suspended');
    const target = await this.liveTarget(row);
    if ((await this.policyFor(target.folderId)) === 'forbidden')
      throw new GoneException('external links are forbidden now');
    if (row.password_hash && !(password && passwordMatches(password, row.password_hash)))
      throw new UnauthorizedException({ passwordRequired: true });
    return row;
  }

  /** The file or folder a link points at, or 410 when it is trashed or gone. */
  private async liveTarget(row: LinkRow): Promise<{ folderId: string; file?: FileRow; folder?: FolderRow }> {
    if (row.kind === 'file') {
      const file = (await this.db.query<FileRow>('SELECT * FROM files WHERE id = $1', [row.target_id]))
        .rows[0];
      if (!file || file.trashed_at) throw new GoneException('the file is gone');
      return { folderId: file.folder_id, file };
    }
    const folder = (await this.db.query<FolderRow>('SELECT * FROM folders WHERE id = $1', [row.target_id]))
      .rows[0];
    if (!folder || folder.trashed_at) throw new GoneException('the folder is gone');
    return { folderId: folder.id, folder };
  }

  async open(token: string, password: string | undefined, folderId?: string) {
    const link = await this.usable(token, password, ['file', 'folder']);
    const target = await this.liveTarget(link);
    await this.db.tx(async (c) => {
      await c.query('UPDATE links SET open_count = open_count + 1, last_opened_at = now() WHERE id = $1', [
        link.id,
      ]);
      await this.items.log(c, link.target_id, null, 'link-opened', { linkId: link.id });
    });
    if (target.file) {
      const f = target.file;
      return {
        kind: 'file' as const,
        name: f.name,
        mimeType: f.mime_type,
        size: Number(f.size),
        allowDownload: link.allow_download,
        expiresAt: link.expires_at ? link.expires_at.toISOString() : null,
      };
    }
    const folder = folderId ? await this.insideLink(link, folderId) : (target.folder as FolderRow);
    const folders = (
      await this.db.query<FolderRow>(
        'SELECT * FROM folders WHERE parent_id = $1 AND trashed_at IS NULL ORDER BY lower(name)',
        [folder.id],
      )
    ).rows;
    const files = (
      await this.db.query<FileRow>(
        "SELECT * FROM files WHERE folder_id = $1 AND trashed_at IS NULL AND scan_status <> 'infected' ORDER BY lower(name)",
        [folder.id],
      )
    ).rows;
    return {
      kind: 'folder' as const,
      name: folder.name,
      allowDownload: link.allow_download,
      expiresAt: link.expires_at ? link.expires_at.toISOString() : null,
      items: [
        ...folders.map((d) => ({ id: d.id, kind: 'folder' as const, name: d.name })),
        ...files.map((f) => ({
          id: f.id,
          kind: 'file' as const,
          name: f.name,
          size: Number(f.size),
          mimeType: f.mime_type,
        })),
      ],
    };
  }

  /** A sub-folder of the shared folder (404 for anything else: the link grants nothing outside its folder). */
  private async insideLink(link: LinkRow, folderId: string): Promise<FolderRow> {
    if (!UUID.test(folderId)) throw new NotFoundException('unknown folder');
    const inside = await this.items.subtreeIds(link.target_id);
    const folder = (
      await this.db.query<FolderRow>('SELECT * FROM folders WHERE id = $1 AND trashed_at IS NULL', [folderId])
    ).rows[0];
    if (!folder || !inside.includes(folderId)) throw new NotFoundException('unknown folder');
    return folder;
  }

  async download(res: Response, token: string, password: string | undefined, fileId?: string) {
    const link = await this.usable(token, password, ['file', 'folder']);
    if (!link.allow_download) throw new ForbiddenException('this link does not allow downloading');
    let file: FileRow | undefined;
    if (link.kind === 'file') file = (await this.liveTarget(link)).file;
    else {
      if (!fileId || !UUID.test(fileId)) throw new NotFoundException('unknown file');
      const row = (
        await this.db.query<FileRow>('SELECT * FROM files WHERE id = $1 AND trashed_at IS NULL', [fileId])
      ).rows[0];
      const inside = await this.items.subtreeIds(link.target_id);
      if (!row || !inside.includes(row.folder_id)) throw new NotFoundException('unknown file');
      file = row;
    }
    if (!file) throw new NotFoundException('unknown file');
    this.content.blockIfQuarantined(file);
    await this.db.tx((c) => this.items.log(c, file.id, null, 'downloaded', { linkId: link.id }));
    await this.content.sendFile(res, file, await this.content.latestVersion(file));
  }

  async depositInfo(token: string, password: string | undefined) {
    const link = await this.usable(token, password, ['deposit']);
    const folder = (await this.liveTarget(link)).folder as FolderRow;
    return {
      folderName: folder.name,
      expiresAt: (link.expires_at as Date).toISOString(),
      maxFileSizeBytes: link.max_file_size === null ? null : Number(link.max_file_size),
    };
  }

  async depositFile(token: string, password: string | undefined, req: IncomingMessage) {
    const link = await this.usable(token, password, ['deposit']);
    const out = await this.content.deposit(
      link.created_by,
      link.target_id,
      req,
      link.max_file_size === null ? null : Number(link.max_file_size),
    );
    await this.db.tx((c) =>
      this.items.log(c, link.target_id, null, 'created', { linkId: link.id, name: out.name }),
    );
    return { name: out.name, size: out.size };
  }
}

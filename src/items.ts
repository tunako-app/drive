import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import { type AuthUser, Db, Outbox, TUNAKO_CONFIG, type TunakoConfig } from '@tunako/nest';
import type { PoolClient } from 'pg';
import { viaStore } from './act-as';
import { Jobs } from './jobs';
import {
  type Decor,
  type FileLockRow,
  type FileRow,
  type FolderRow,
  fileDto,
  folderDto,
  type ItemKind,
  lockDto,
  type Role,
  UUID,
  urnOf,
} from './model';
import { ownerTuple, parentTuple, Rights, shareTuple } from './rights';
import { SettingsStore } from './settings';

const SUBTREE = `WITH RECURSIVE d AS (
  SELECT id FROM folders WHERE id = $1
  UNION ALL SELECT f.id FROM folders f JOIN d ON f.parent_id = d.id
) `;

/** Folders and files as rows: loading, listing, trash, move, tags, favourites, activity. */
@Injectable()
export class Items {
  constructor(
    readonly db: Db,
    readonly outbox: Outbox,
    readonly rights: Rights,
    readonly jobs: Jobs,
    readonly settings: SettingsStore,
    @Inject(TUNAKO_CONFIG) readonly cfg: TunakoConfig,
  ) {}

  get org(): string {
    return this.cfg.org;
  }

  urn(kind: ItemKind | 'backup', id: string): string {
    return urnOf(this.org, kind, id);
  }

  // ---- loading ----

  async folder(id: string, opts: { trashed?: boolean } = {}): Promise<FolderRow> {
    const row = UUID.test(id)
      ? (await this.db.query<FolderRow>('SELECT * FROM folders WHERE id = $1', [id])).rows[0]
      : undefined;
    if (!row || (!opts.trashed && row.trashed_at)) throw new NotFoundException('unknown folder');
    return row;
  }

  async file(id: string, opts: { trashed?: boolean } = {}): Promise<FileRow> {
    const row = UUID.test(id)
      ? (await this.db.query<FileRow>('SELECT * FROM files WHERE id = $1', [id])).rows[0]
      : undefined;
    if (!row || (!opts.trashed && row.trashed_at)) throw new NotFoundException('unknown file');
    return row;
  }

  /** A file or a folder by id, whichever it is. Null when there is none. */
  async anyItem(id: string): Promise<{ kind: ItemKind; row: FileRow | FolderRow } | null> {
    if (!UUID.test(id)) return null;
    const f = (await this.db.query<FileRow>('SELECT * FROM files WHERE id = $1', [id])).rows[0];
    if (f) return { kind: 'file', row: f };
    const d = (await this.db.query<FolderRow>('SELECT * FROM folders WHERE id = $1', [id])).rows[0];
    return d ? { kind: 'folder', row: d } : null;
  }

  // ---- decoration: tags and favourites of the caller ----

  async decor(userId: string, ids: string[]): Promise<Map<string, Decor>> {
    const out = new Map<string, Decor>(ids.map((id) => [id, { tags: [], favorite: false }]));
    if (ids.length === 0) return out;
    const tags = await this.db.query<{ item_id: string; tag: string }>(
      'SELECT item_id, tag FROM tags WHERE item_id = ANY($1) ORDER BY tag',
      [ids],
    );
    for (const t of tags.rows) out.get(t.item_id)?.tags.push(t.tag);
    const favs = await this.db.query<{ item_id: string }>(
      'SELECT item_id FROM favorites WHERE user_id = $1 AND item_id = ANY($2)',
      [userId, ids],
    );
    for (const f of favs.rows) {
      const d = out.get(f.item_id);
      if (d) d.favorite = true;
    }
    return out;
  }

  async folderDtos(userId: string, rows: FolderRow[]) {
    const decor = await this.decor(
      userId,
      rows.map((r) => r.id),
    );
    return rows.map((r) => folderDto(r, this.org, decor.get(r.id)));
  }

  async fileDtos(userId: string, rows: FileRow[]) {
    const decor = await this.decor(
      userId,
      rows.map((r) => r.id),
    );
    return rows.map((r) => fileDto(r, this.org, decor.get(r.id)));
  }

  // ---- archive and quota guards ----

  /** True when this folder or any folder above it is archived (read only, versions frozen). */
  async isArchived(folderId: string): Promise<boolean> {
    const { rows } = await this.db.query<{ archived: boolean }>(
      `WITH RECURSIVE up AS (
         SELECT id, parent_id, archived FROM folders WHERE id = $1
         UNION ALL SELECT f.id, f.parent_id, f.archived FROM folders f JOIN up ON f.id = up.parent_id
       ) SELECT coalesce(bool_or(archived), false) AS archived FROM up`,
      [folderId],
    );
    return rows[0].archived;
  }

  async assertWritable(folderId: string): Promise<void> {
    if (await this.isArchived(folderId)) throw new ForbiddenException('the folder is archived (read only)');
  }

  /** Ids from the folder up to its space, nearest first. */
  async ancestors(folderId: string): Promise<FolderRow[]> {
    const { rows } = await this.db.query<FolderRow>(
      `WITH RECURSIVE up AS (
         SELECT *, 0 AS depth FROM folders WHERE id = $1
         UNION ALL SELECT f.*, up.depth + 1 FROM folders f JOIN up ON f.id = up.parent_id
       ) SELECT * FROM up ORDER BY depth`,
      [folderId],
    );
    return rows;
  }

  async subtreeIds(folderId: string): Promise<string[]> {
    const { rows } = await this.db.query<{ id: string }>(`${SUBTREE} SELECT id FROM d`, [folderId]);
    return rows.map((r) => r.id);
  }

  // ---- activity ----

  async log(c: PoolClient, itemId: string, actorId: string | null, action: string, detail: object = {}) {
    // A service account acting for a person (X-Tunako-Act-As): the person is the actor, the service is `via`.
    const via = viaStore.getStore()?.via;
    await c.query('INSERT INTO activity (item_id, actor_id, action, detail) VALUES ($1, $2, $3, $4)', [
      itemId,
      actorId,
      action,
      JSON.stringify(via ? { ...detail, via } : detail),
    ]);
  }

  async activity(u: AuthUser, fileId: string, limit: number, cursor?: string) {
    await this.file(fileId);
    await this.rights.require(u, 'view', 'file', fileId);
    const { rows } = await this.db.query<{
      id: string;
      at: Date;
      actor_id: string | null;
      action: string;
      detail: object;
    }>(
      `SELECT id, at, actor_id, action, detail FROM activity
       WHERE item_id = $1 AND ($2::bigint IS NULL OR id < $2) ORDER BY id DESC LIMIT $3`,
      [fileId, cursor ? Number(cursor) : null, limit + 1],
    );
    const page = rows.slice(0, limit);
    return {
      items: page.map((r) => ({
        id: String(r.id),
        at: r.at.toISOString(),
        actorId: r.actor_id,
        action: r.action,
        detail: r.detail,
      })),
      nextCursor: rows.length > limit ? String(page[page.length - 1].id) : null,
    };
  }

  // ---- folders ----

  async listSpaces(u: AuthUser) {
    const { rows } = await this.db.query<FolderRow>(
      `SELECT * FROM folders WHERE parent_id IS NULL AND trashed_at IS NULL
       ORDER BY (space_kind = 'personal' AND owner_id = $1) DESC,
                CASE space_kind WHEN 'company' THEN 1 WHEN 'hr' THEN 2 WHEN 'team' THEN 3 ELSE 4 END, name`,
      [u.id],
    );
    const ok = await this.rights.filterViewable(
      u,
      'folder',
      rows.map((r) => r.id),
    );
    // Another person's personal space is theirs alone, even for an admin: it shows up in no list.
    const mine = rows.filter((r) => ok.has(r.id) && (r.space_kind !== 'personal' || r.owner_id === u.id));
    return this.folderDtos(u.id, mine);
  }

  async listFolders(u: AuthUser, parentId?: string) {
    if (!parentId) return this.listSpaces(u);
    await this.folder(parentId);
    await this.rights.require(u, 'view', 'folder', parentId);
    const { rows } = await this.db.query<FolderRow>(
      'SELECT * FROM folders WHERE parent_id = $1 AND trashed_at IS NULL ORDER BY lower(name)',
      [parentId],
    );
    return this.folderDtos(u.id, rows);
  }

  async getFolder(u: AuthUser, id: string) {
    const row = await this.folder(id);
    await this.rights.require(u, 'view', 'folder', id);
    return (await this.folderDtos(u.id, [row]))[0];
  }

  async createFolder(u: AuthUser, name: string, parentId: string) {
    const parent = await this.folder(parentId);
    await this.rights.require(u, 'edit', 'folder', parentId);
    await this.assertWritable(parentId);
    const row = await this.db.tx(async (c) => {
      const { rows } = await c.query<FolderRow>(
        'INSERT INTO folders (parent_id, space_id, name, owner_id) VALUES ($1, $2, $3, $4) RETURNING *',
        [parentId, parent.space_id, name.trim(), u.id],
      );
      await this.announceFolder(c, rows[0], u.id);
      return rows[0];
    });
    await this.rights.write([ownerTuple('folder', row.id, u.id), parentTuple('folder', row.id, parentId)]);
    return (await this.folderDtos(u.id, [row]))[0];
  }

  /** `folder.created` for a folder: used by users, and by the spaces Drive makes itself. */
  async announceFolder(c: PoolClient, row: FolderRow, actor: string) {
    await this.outbox.add(
      c,
      'app.tunako.drive.folder.created',
      this.urn('folder', row.id),
      {
        folderUrn: this.urn('folder', row.id),
        name: row.name,
        parentUrn: row.parent_id ? this.urn('folder', row.parent_id) : null,
        ownerId: row.owner_id ?? 'system',
        refs: [],
      },
      actor,
    );
  }

  async updateFolder(
    u: AuthUser,
    id: string,
    patch: { name?: string; parentId?: string; externalSharing?: FolderRow['external_sharing'] },
  ) {
    const row = await this.folder(id);
    if (patch.externalSharing !== undefined) await this.rights.requireAdmin(u);
    if (patch.name !== undefined || patch.parentId !== undefined) {
      if (row.parent_id === null) throw new BadRequestException('a space cannot be renamed or moved here');
      await this.rights.require(u, patch.parentId !== undefined ? 'owner' : 'edit', 'folder', id);
      await this.assertWritable(id);
    }
    if (
      patch.externalSharing &&
      !['inherit', 'allowed', 'forbidden', 'approval'].includes(patch.externalSharing)
    )
      throw new BadRequestException('unknown externalSharing');
    if (patch.name !== undefined && !patch.name.trim()) throw new BadRequestException('name is empty');
    if (patch.parentId !== undefined && patch.parentId !== row.parent_id)
      await this.moveFolder(u, row, patch.parentId);
    await this.db.query(
      `UPDATE folders SET name = COALESCE($2, name), external_sharing = COALESCE($3, external_sharing) WHERE id = $1`,
      [id, patch.name?.trim() ?? null, patch.externalSharing ?? null],
    );
    return this.getFolder(u, id);
  }

  private async moveFolder(u: AuthUser, row: FolderRow, targetId: string) {
    const target = await this.folder(targetId);
    await this.rights.require(u, 'edit', 'folder', targetId);
    await this.assertWritable(targetId);
    const inside = await this.subtreeIds(row.id);
    if (inside.includes(targetId)) throw new BadRequestException('a folder cannot move into itself');
    await this.db.tx(async (c) => {
      await c.query('UPDATE folders SET parent_id = $2 WHERE id = $1', [row.id, targetId]);
      await c.query('UPDATE folders SET space_id = $2 WHERE id = ANY($1)', [inside, target.space_id]);
      await c.query('UPDATE files SET space_id = $2 WHERE folder_id = ANY($1)', [inside, target.space_id]);
      await this.log(c, row.id, u.id, 'moved', { to: targetId });
    });
    await this.rights.delete([parentTuple('folder', row.id, row.parent_id as string)]);
    await this.rights.write([parentTuple('folder', row.id, targetId)]);
  }

  async tree(u: AuthUser) {
    const ids = (await this.rights.isAdmin(u.id)) ? null : await this.rights.viewable(u, 'folder');
    const { rows } = await this.db.query<FolderRow>(
      `SELECT * FROM folders WHERE trashed_at IS NULL AND ($1::uuid[] IS NULL OR id = ANY($1))
         AND NOT (space_kind = 'personal' AND owner_id <> $2) ORDER BY lower(name)`,
      [ids, u.id],
    );
    const dtos = await this.folderDtos(u.id, rows);
    const nodes = new Map(dtos.map((f) => [f.id, { folder: f, children: [] as unknown[] }]));
    const roots: unknown[] = [];
    for (const n of nodes.values()) {
      if (n.folder.parentId === null) roots.push(n);
      else nodes.get(n.folder.parentId)?.children.push(n);
    }
    return roots;
  }

  async setArchived(u: AuthUser, id: string, archived: boolean) {
    const row = await this.folder(id);
    if (archived) {
      if (row.parent_id === null) throw new BadRequestException('a space cannot be archived');
      await this.rights.require(u, 'owner', 'folder', id);
    } else await this.rights.requireAdmin(u);
    if (row.archived !== archived) {
      await this.db.tx(async (c) => {
        await c.query('UPDATE folders SET archived = $2 WHERE id = $1', [id, archived]);
        await this.outbox.add(
          c,
          archived ? 'app.tunako.drive.folder.archived' : 'app.tunako.drive.folder.unarchived',
          this.urn('folder', id),
          { folderUrn: this.urn('folder', id), name: row.name, refs: [] },
          u.id,
        );
      });
    }
    return this.getFolder(u, id);
  }

  // ---- files: listing, rename, move, copy ----

  async listFiles(u: AuthUser, q: { folderId?: string; q?: string; tag?: string }) {
    const like = q.q ? `%${q.q.replace(/[\\%_]/g, '\\$&')}%` : null;
    let rows: FileRow[];
    if (q.folderId) {
      await this.folder(q.folderId);
      await this.rights.require(u, 'view', 'folder', q.folderId);
      rows = (
        await this.db.query<FileRow>(
          `SELECT * FROM files WHERE folder_id = $1 AND trashed_at IS NULL AND ($2::text IS NULL OR name ILIKE $2)
             AND ($3::text IS NULL OR id IN (SELECT item_id FROM tags WHERE tag = $3))
           ORDER BY created_at DESC LIMIT 500`,
          [q.folderId, like, q.tag ?? null],
        )
      ).rows;
    } else {
      const ids = (await this.rights.isAdmin(u.id)) ? null : await this.rights.viewable(u, 'file');
      rows = (
        await this.db.query<FileRow>(
          `SELECT * FROM files WHERE trashed_at IS NULL AND ($1::uuid[] IS NULL OR id = ANY($1))
             AND ($2::text IS NULL OR name ILIKE $2) AND ($3::text IS NULL OR id IN (SELECT item_id FROM tags WHERE tag = $3))
           ORDER BY created_at DESC LIMIT 500`,
          [ids, like, q.tag ?? null],
        )
      ).rows;
    }
    return this.fileDtos(u.id, rows);
  }

  async getFile(u: AuthUser, id: string) {
    const row = await this.file(id);
    await this.rights.require(u, 'view', 'file', id);
    await this.touchRecent(u.id, id);
    return (await this.fileDtos(u.id, [row]))[0];
  }

  async renameFile(u: AuthUser, id: string, name: string) {
    const row = await this.file(id);
    await this.rights.require(u, 'edit', 'file', id);
    await this.assertWritable(row.folder_id);
    if (!name.trim()) throw new BadRequestException('name is empty');
    await this.settingsForbid(name);
    await this.db.tx(async (c) => {
      await c.query('UPDATE files SET name = $2, updated_at = now() WHERE id = $1', [id, name.trim()]);
      await this.outbox.add(
        c,
        'app.tunako.drive.file.updated',
        this.urn('file', id),
        { fileUrn: this.urn('file', id), version: row.version, name: name.trim(), refs: [] },
        u.id,
      );
      await this.log(c, id, u.id, 'renamed', { from: row.name, to: name.trim() });
    });
    return this.getFile(u, id);
  }

  /** 415 for an extension the admin forbade. */
  async settingsForbid(name: string): Promise<void> {
    const { forbiddenExtensions } = await this.settings.get();
    const dot = name.lastIndexOf('.');
    const ext = dot <= 0 ? '' : name.slice(dot + 1).toLowerCase();
    if (ext && forbiddenExtensions.includes(ext)) {
      throw new UnsupportedMediaTypeException(`.${ext} files are not accepted`);
    }
  }

  async moveFile(u: AuthUser, id: string, folderId: string) {
    const row = await this.file(id);
    await this.rights.require(u, 'owner', 'file', id);
    const target = await this.folder(folderId);
    await this.rights.require(u, 'edit', 'folder', folderId);
    await this.assertWritable(folderId);
    await this.assertWritable(row.folder_id);
    await this.db.tx(async (c) => {
      await c.query('UPDATE files SET folder_id = $2, space_id = $3, updated_at = now() WHERE id = $1', [
        id,
        folderId,
        target.space_id,
      ]);
      await this.outbox.add(
        c,
        'app.tunako.drive.file.moved',
        this.urn('file', id),
        {
          fileUrn: this.urn('file', id),
          fromFolderUrn: this.urn('folder', row.folder_id),
          toFolderUrn: this.urn('folder', folderId),
          refs: [],
        },
        u.id,
      );
      await this.log(c, id, u.id, 'moved', { from: row.folder_id, to: folderId });
    });
    await this.rights.delete([parentTuple('file', id, row.folder_id)]);
    await this.rights.write([parentTuple('file', id, folderId)]);
    return this.getFile(u, id);
  }

  // ---- trash ----

  /** Marks an item and everything under it as trashed, with one `trash_root` that restore undoes. */
  private async markTrashed(c: PoolClient, kind: ItemKind, id: string, by: string) {
    const folderIds = kind === 'folder' ? await this.subtreeIdsIn(c, id) : [];
    const touched: Array<{ kind: ItemKind; id: string; name: string; owner: string }> = [];
    if (kind === 'file') {
      const r = await c.query<{ id: string; name: string; owner_id: string }>(
        'UPDATE files SET trashed_at = now(), trashed_by = $2, trash_root = $1 WHERE id = $1 AND trashed_at IS NULL RETURNING id, name, owner_id',
        [id, by],
      );
      for (const f of r.rows) touched.push({ kind: 'file', id: f.id, name: f.name, owner: f.owner_id });
    } else {
      const d = await c.query<{ id: string; name: string; owner_id: string | null }>(
        `UPDATE folders SET trashed_at = now(), trashed_by = $3, trash_root = $2 WHERE id = ANY($1) AND trashed_at IS NULL RETURNING id, name, owner_id`,
        [folderIds, id, by],
      );
      const f = await c.query<{ id: string; name: string; owner_id: string }>(
        `UPDATE files SET trashed_at = now(), trashed_by = $3, trash_root = $2 WHERE folder_id = ANY($1) AND trashed_at IS NULL RETURNING id, name, owner_id`,
        [folderIds, id, by],
      );
      for (const r of d.rows)
        touched.push({ kind: 'folder', id: r.id, name: r.name, owner: r.owner_id ?? by });
      for (const r of f.rows) touched.push({ kind: 'file', id: r.id, name: r.name, owner: r.owner_id });
    }
    return touched;
  }

  private async subtreeIdsIn(c: PoolClient, id: string): Promise<string[]> {
    return (await c.query<{ id: string }>(`${SUBTREE} SELECT id FROM d`, [id])).rows.map((r) => r.id);
  }

  /** The locks on a file, or on every file under a folder, newest first. */
  async locksUnder(kind: ItemKind, id: string): Promise<FileLockRow[]> {
    const { rows } = await this.db.query<FileLockRow>(
      `${SUBTREE} SELECT l.* FROM file_locks l JOIN files f ON f.id = l.file_id
       WHERE ($2 = 'file' AND f.id = $1) OR ($2 = 'folder' AND f.folder_id IN (SELECT id FROM d))
       ORDER BY l.created_at DESC, l.id`,
      [id, kind],
    );
    return rows;
  }

  async trash(u: AuthUser, kind: ItemKind, id: string, confirmLocked = false) {
    const row = kind === 'file' ? await this.file(id) : await this.folder(id);
    if (kind === 'folder' && (row as FolderRow).parent_id === null)
      throw new BadRequestException('a space cannot be deleted');
    await this.rights.require(u, 'owner', kind, id);
    await this.assertWritable(kind === 'file' ? (row as FileRow).folder_id : (row as FolderRow).id);
    // A signed document is not trashed by mistake (C-118). A folder goes to the trash whatever it holds
    // (restore undoes it); it is the final erasure that never touches a lock.
    if (kind === 'file' && !confirmLocked) {
      const locks = await this.locksUnder('file', id);
      if (locks.length) throw new ConflictException({ code: 'locked-versions', locks: locks.map(lockDto) });
    }
    await this.db.tx(async (c) => {
      const touched = await this.markTrashed(c, kind, id, u.id);
      for (const t of touched) {
        await this.outbox.add(
          c,
          t.kind === 'file' ? 'app.tunako.drive.file.trashed' : 'app.tunako.drive.folder.trashed',
          this.urn(t.kind, t.id),
          { itemUrn: this.urn(t.kind, t.id), name: t.name, ownerId: t.owner, refs: [] },
          u.id,
        );
      }
      await this.log(c, id, u.id, 'trashed');
    });
  }

  async restore(u: AuthUser, kind: ItemKind, id: string) {
    const row =
      kind === 'file' ? await this.file(id, { trashed: true }) : await this.folder(id, { trashed: true });
    // Only the owner or an admin; the owner of a space-level item is the admin side.
    const owner = (row as { owner_id: string | null }).owner_id;
    if (
      !(await this.rights.isAdmin(u.id)) &&
      owner !== u.id &&
      !(await this.rights.can(u, 'owner', kind, id))
    )
      throw new ForbiddenException('only the owner or an admin may restore');
    if (!row.trashed_at) return kind === 'file' ? this.getFile(u, id) : this.getFolder(u, id);
    const parentId = kind === 'file' ? (row as FileRow).folder_id : (row as FolderRow).parent_id;
    const parent = parentId
      ? (await this.db.query<FolderRow>('SELECT * FROM folders WHERE id = $1', [parentId])).rows[0]
      : null;
    const home = parent && !parent.trashed_at ? null : await this.personalSpaceOf(owner ?? u.id);
    await this.db.tx(async (c) => {
      const root = row.trash_root ?? id;
      if (home) await this.relocateInTx(c, kind, id, home);
      const folders = await c.query<{ id: string; name: string; owner_id: string | null }>(
        'UPDATE folders SET trashed_at = NULL, trashed_by = NULL, trash_root = NULL WHERE trash_root = $1 RETURNING id, name, owner_id',
        [root],
      );
      const files = await c.query<{ id: string; name: string; owner_id: string }>(
        'UPDATE files SET trashed_at = NULL, trashed_by = NULL, trash_root = NULL WHERE trash_root = $1 RETURNING id, name, owner_id',
        [root],
      );
      for (const f of folders.rows)
        await this.outbox.add(
          c,
          'app.tunako.drive.folder.restored',
          this.urn('folder', f.id),
          {
            itemUrn: this.urn('folder', f.id),
            name: f.name,
            ownerId: f.owner_id ?? u.id,
            refs: [],
          },
          u.id,
        );
      for (const f of files.rows)
        await this.outbox.add(
          c,
          'app.tunako.drive.file.restored',
          this.urn('file', f.id),
          {
            itemUrn: this.urn('file', f.id),
            name: f.name,
            ownerId: f.owner_id,
            refs: [],
          },
          u.id,
        );
      await this.log(c, id, u.id, 'restored');
    });
    if (home) {
      const old = parentId as string;
      await this.rights.delete([parentTuple(kind, id, old)]);
      await this.rights.write([parentTuple(kind, id, home.id)]);
    }
    return kind === 'file' ? this.getFile(u, id) : this.getFolder(u, id);
  }

  private async personalSpaceOf(userId: string): Promise<FolderRow> {
    const { rows } = await this.db.query<FolderRow>(
      "SELECT * FROM folders WHERE space_kind = 'personal' AND personal_for = $1",
      [userId],
    );
    if (!rows[0])
      throw new ConflictException(
        'the original folder is gone and there is no personal space to restore into',
      );
    return rows[0];
  }

  private async relocateInTx(c: PoolClient, kind: ItemKind, id: string, target: FolderRow) {
    if (kind === 'file') {
      await c.query('UPDATE files SET folder_id = $2, space_id = $3 WHERE id = $1', [
        id,
        target.id,
        target.space_id,
      ]);
      return;
    }
    const inside = await this.subtreeIdsIn(c, id);
    await c.query('UPDATE folders SET parent_id = $2 WHERE id = $1', [id, target.id]);
    await c.query('UPDATE folders SET space_id = $2 WHERE id = ANY($1)', [inside, target.space_id]);
    await c.query('UPDATE files SET space_id = $2 WHERE folder_id = ANY($1)', [inside, target.space_id]);
  }

  async listTrash(u: AuthUser, scope: 'mine' | 'all') {
    if (scope === 'all') await this.rights.requireAdmin(u);
    const { trashKeepDays } = await this.settings.get();
    const mine = scope === 'mine' ? u.id : null;
    const { rows } = await this.db.query<{
      kind: ItemKind;
      id: string;
      name: string;
      owner_id: string | null;
      trashed_at: Date;
      trashed_by: string | null;
      parent_id: string | null;
    }>(
      `SELECT 'file' AS kind, id, name, owner_id, trashed_at, trashed_by, folder_id AS parent_id FROM files
         WHERE trash_root = id AND ($1::text IS NULL OR owner_id = $1)
       UNION ALL
       SELECT 'folder', id, name, owner_id, trashed_at, trashed_by, parent_id FROM folders
         WHERE trash_root = id AND ($1::text IS NULL OR owner_id = $1)
       ORDER BY trashed_at DESC`,
      [mine],
    );
    return rows.map((r) => ({
      id: r.id,
      kind: r.kind,
      urn: this.urn(r.kind, r.id),
      name: r.name,
      ownerId: r.owner_id ?? 'system',
      trashedAt: r.trashed_at.toISOString(),
      ...(r.trashed_by ? { trashedBy: r.trashed_by } : {}),
      purgeAt: new Date(r.trashed_at.getTime() + trashKeepDays * 86_400_000).toISOString(),
      parentId: r.parent_id,
    }));
  }

  /** Deletes a trashed root (and everything under it) for good: `.deleted` per file and per folder. */
  async purge(u: AuthUser, id: string) {
    const item = await this.anyItem(id);
    if (!item || item.row.trash_root !== id) throw new NotFoundException('not in the trash');
    const owner = (item.row as { owner_id: string | null }).owner_id;
    if (!(await this.rights.isAdmin(u.id)) && owner !== u.id)
      throw new ForbiddenException('only the owner or an admin');
    const locks = await this.locksUnder(item.kind, id);
    if (locks.length) throw new ConflictException({ code: 'locked-versions', locks: locks.map(lockDto) });
    await this.purgeRoots([{ kind: item.kind, id }], u.id);
  }

  async emptyTrash(u: AuthUser) {
    const roots = await this.listTrash(u, 'mine');
    await this.purgeRoots(
      roots.map((r) => ({ kind: r.kind, id: r.id })),
      u.id,
    );
  }

  /** Erases trashed roots for good. A root with a version lock under it stays in the trash, whoever asks. */
  async purgeRoots(roots: Array<{ kind: ItemKind; id: string }>, actor: string) {
    for (const r of roots) {
      if ((await this.locksUnder(r.kind, r.id)).length) continue;
      const tuples = await this.db.tx((c) => this.deleteForGood(c, r.kind, r.id, actor));
      await this.rights.delete(tuples);
    }
  }

  private async deleteForGood(c: PoolClient, kind: ItemKind, id: string, actor: string) {
    const folderIds = kind === 'folder' ? await this.subtreeIdsIn(c, id) : [];
    const files = (
      await c.query<FileRow>(
        kind === 'file'
          ? 'SELECT * FROM files WHERE id = $1'
          : 'SELECT * FROM files WHERE folder_id = ANY($1)',
        [kind === 'file' ? id : folderIds],
      )
    ).rows;
    const folders =
      kind === 'folder'
        ? (await c.query<FolderRow>('SELECT * FROM folders WHERE id = ANY($1)', [folderIds])).rows
        : [];
    const fileIds = files.map((f) => f.id);
    const allIds = [...fileIds, ...folders.map((f) => f.id)];
    const tuples = [];
    const shares = (
      await c.query<{
        item_id: string;
        item_kind: ItemKind;
        subject_kind: 'user' | 'team';
        subject_id: string;
        role: Role;
      }>('SELECT item_id, item_kind, subject_kind, subject_id, role FROM shares WHERE item_id = ANY($1)', [
        allIds,
      ])
    ).rows;
    for (const s of shares)
      tuples.push(shareTuple(s.item_kind, s.item_id, s.subject_kind, s.subject_id, s.role));
    for (const f of files)
      tuples.push(ownerTuple('file', f.id, f.owner_id), parentTuple('file', f.id, f.folder_id));
    for (const f of folders) {
      if (f.owner_id) tuples.push(ownerTuple('folder', f.id, f.owner_id));
      if (f.parent_id) tuples.push(parentTuple('folder', f.id, f.parent_id));
    }
    const keys = (
      await c.query<{ storage_key: string }>(
        'SELECT storage_key FROM file_versions WHERE file_id = ANY($1)',
        [fileIds],
      )
    ).rows.map((v) => v.storage_key);
    if (keys.length) await this.jobs.enqueue('purge-objects', { keys }, c);
    for (const f of files) await this.outbox.addDeleted(c, this.urn('file', f.id), actor);
    for (const f of folders) await this.outbox.addDeleted(c, this.urn('folder', f.id), actor);
    await c.query('DELETE FROM shares WHERE item_id = ANY($1)', [allIds]);
    await c.query('DELETE FROM tags WHERE item_id = ANY($1)', [allIds]);
    await c.query('DELETE FROM favorites WHERE item_id = ANY($1)', [allIds]);
    await c.query('DELETE FROM links WHERE target_id = ANY($1)', [allIds]);
    await c.query('DELETE FROM files WHERE id = ANY($1)', [fileIds]);
    // Deepest folders first: a child row references its parent.
    for (const f of [...folders].reverse()) await c.query('DELETE FROM folders WHERE id = $1', [f.id]);
    return tuples;
  }

  // ---- favourites, recents, tags ----

  async setFavorite(u: AuthUser, id: string, on: boolean) {
    if (!on) {
      await this.db.query('DELETE FROM favorites WHERE user_id = $1 AND item_id = $2', [u.id, id]);
      return;
    }
    const item = await this.anyItem(id);
    if (!item || item.row.trashed_at) throw new NotFoundException('unknown item');
    await this.rights.require(u, 'view', item.kind, id);
    await this.db.query('INSERT INTO favorites (user_id, item_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [
      u.id,
      id,
    ]);
  }

  async listFavorites(u: AuthUser) {
    const { rows } = await this.db.query<{ item_id: string }>(
      'SELECT item_id FROM favorites WHERE user_id = $1 ORDER BY created_at DESC',
      [u.id],
    );
    return this.itemsByIds(
      u,
      rows.map((r) => r.item_id),
    );
  }

  /** Files and folders by id, in that order, those the caller may still view and that are not trashed. */
  async itemsByIds(u: AuthUser, ids: string[]) {
    if (ids.length === 0) return [];
    const files = (
      await this.db.query<FileRow>('SELECT * FROM files WHERE id = ANY($1) AND trashed_at IS NULL', [ids])
    ).rows;
    const folders = (
      await this.db.query<FolderRow>('SELECT * FROM folders WHERE id = ANY($1) AND trashed_at IS NULL', [ids])
    ).rows;
    const okFiles = await this.rights.filterViewable(
      u,
      'file',
      files.map((f) => f.id),
    );
    const okFolders = await this.rights.filterViewable(
      u,
      'folder',
      folders.map((f) => f.id),
    );
    const fileDtos = new Map(
      (
        await this.fileDtos(
          u.id,
          files.filter((f) => okFiles.has(f.id)),
        )
      ).map((f) => [f.id, f]),
    );
    const folderDtos = new Map(
      (
        await this.folderDtos(
          u.id,
          folders.filter((f) => okFolders.has(f.id)),
        )
      ).map((f) => [f.id, f]),
    );
    const out: Array<{
      kind: ItemKind;
      file?: ReturnType<typeof fileDto>;
      folder?: ReturnType<typeof folderDto>;
    }> = [];
    for (const id of ids) {
      const f = fileDtos.get(id);
      const d = folderDtos.get(id);
      if (f) out.push({ kind: 'file', file: f });
      else if (d) out.push({ kind: 'folder', folder: d });
    }
    return out;
  }

  async touchRecent(userId: string, fileId: string) {
    await this.db.query(
      'INSERT INTO recents (user_id, file_id) VALUES ($1, $2) ON CONFLICT (user_id, file_id) DO UPDATE SET at = now()',
      [userId, fileId],
    );
  }

  async listRecents(u: AuthUser, limit: number) {
    const { rows } = await this.db.query<FileRow>(
      `SELECT f.* FROM recents r JOIN files f ON f.id = r.file_id
       WHERE r.user_id = $1 AND f.trashed_at IS NULL ORDER BY r.at DESC LIMIT $2`,
      [u.id, limit * 2],
    );
    const ok = await this.rights.filterViewable(
      u,
      'file',
      rows.map((r) => r.id),
    );
    return this.fileDtos(u.id, rows.filter((r) => ok.has(r.id)).slice(0, limit));
  }

  async setTags(u: AuthUser, kind: ItemKind, id: string, tags: string[]) {
    if (kind === 'file') await this.file(id);
    else await this.folder(id);
    await this.rights.require(u, 'edit', kind, id);
    const clean = [...new Set(tags.map((t) => t.trim()).filter(Boolean))].slice(0, 20);
    await this.db.tx(async (c) => {
      await c.query('DELETE FROM tags WHERE item_id = $1', [id]);
      for (const t of clean) await c.query('INSERT INTO tags (item_id, tag) VALUES ($1, $2)', [id, t]);
    });
    return kind === 'file' ? this.getFile(u, id) : this.getFolder(u, id);
  }

  async listTags(u: AuthUser) {
    const { rows } = await this.db.query<{ item_id: string; tag: string }>(
      `SELECT t.item_id, t.tag FROM tags t
       WHERE t.item_id IN (SELECT id FROM files WHERE trashed_at IS NULL UNION SELECT id FROM folders WHERE trashed_at IS NULL)
       LIMIT 5000`,
    );
    const ids = [...new Set(rows.map((r) => r.item_id))];
    const kinds = new Map<string, ItemKind>();
    const files = (await this.db.query<{ id: string }>('SELECT id FROM files WHERE id = ANY($1)', [ids]))
      .rows;
    for (const f of files) kinds.set(f.id, 'file');
    const okFiles = await this.rights.filterViewable(
      u,
      'file',
      files.map((f) => f.id),
    );
    const folderIds = ids.filter((i) => !kinds.has(i));
    const okFolders = await this.rights.filterViewable(u, 'folder', folderIds);
    const counts = new Map<string, number>();
    for (const r of rows) {
      if (!okFiles.has(r.item_id) && !okFolders.has(r.item_id)) continue;
      counts.set(r.tag, (counts.get(r.tag) ?? 0) + 1);
    }
    return [...counts].sort(([a], [b]) => a.localeCompare(b)).map(([tag, count]) => ({ tag, count }));
  }

  /** Items that are viewable only because somebody shared them with the caller or one of their teams. */
  async sharedWithMe(u: AuthUser) {
    const teams = await this.rights.teamsOf(u.id);
    const { rows } = await this.db.query<{
      item_id: string;
      space_id: string;
      role: Role;
      shared_by: string;
      created_at: Date;
    }>(
      `SELECT s.item_id, COALESCE(f.space_id, d.space_id) AS space_id, s.role, s.created_at,
              COALESCE(s.shared_by, f.owner_id, d.owner_id, 'system') AS shared_by
       FROM shares s LEFT JOIN files f ON f.id = s.item_id LEFT JOIN folders d ON d.id = s.item_id
       WHERE ((s.subject_kind = 'user' AND s.subject_id = $1) OR (s.subject_kind = 'team' AND s.subject_id = ANY($2)))
         AND COALESCE(f.owner_id, d.owner_id) IS DISTINCT FROM $1
       ORDER BY s.created_at DESC LIMIT 200`,
      [u.id, teams],
    );
    const mySpaces = new Set((await this.listSpaces(u)).map((s) => s.id));
    // An item shared twice (with the person and with their team) shows the higher level.
    const shares = new Map<string, (typeof rows)[number]>();
    for (const r of rows) {
      const seen = shares.get(r.item_id);
      if (!mySpaces.has(r.space_id) && (!seen || ROLE_RANK[r.role] > ROLE_RANK[seen.role]))
        shares.set(r.item_id, r);
    }
    const found = await this.itemsByIds(
      u,
      [...new Set(rows.map((r) => r.item_id))].filter((id) => shares.has(id)),
    );
    return found.map((item) => {
      const s = shares.get((item.file ?? item.folder)?.id as string) as (typeof rows)[number];
      return {
        ...item,
        share: { sharedBy: s.shared_by, sharedAt: s.created_at.toISOString(), role: s.role },
      };
    });
  }
}

const ROLE_RANK: Record<Role, number> = { reader: 0, commenter: 1, editor: 2, owner: 3 };

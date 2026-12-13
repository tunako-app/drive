import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { type AuthUser, Db, parseUrn } from '@tunako/nest';
import { Items } from './items';
import { type FileRow, type FolderRow, type ItemKind, type Role, UUID } from './model';
import { Rights, shareTuple } from './rights';

export interface ShareBody {
  userId?: string;
  teamId?: string;
  role?: Role;
}

interface ShareRow {
  item_id: string;
  item_kind: ItemKind;
  subject_kind: 'user' | 'team';
  subject_id: string;
  role: Role;
}

const ROLES: Role[] = ['reader', 'commenter', 'editor', 'owner'];

/** Internal shares (users and teams) and access requests. The tuples are the rights; `shares` only lists them. */
@Injectable()
export class Sharing {
  constructor(
    private readonly items: Items,
    private readonly db: Db,
    private readonly rights: Rights,
  ) {}

  private async target(kind: ItemKind, id: string): Promise<FileRow | FolderRow> {
    return kind === 'file' ? this.items.file(id) : this.items.folder(id);
  }

  async list(u: AuthUser, kind: ItemKind, id: string) {
    const row = await this.target(kind, id);
    await this.rights.require(u, 'owner', kind, id);
    const folderId = kind === 'file' ? (row as FileRow).folder_id : (row as FolderRow).parent_id;
    const chain = folderId ? await this.items.ancestors(folderId) : [];
    const direct = (await this.db.query<ShareRow>('SELECT * FROM shares WHERE item_id = $1', [id])).rows;
    const out = direct.map((s) => ({
      kind: s.subject_kind,
      id: s.subject_id,
      role: s.role,
      inheritedFromUrn: null as string | null,
    }));
    const owner = (row as { owner_id: string | null }).owner_id;
    if (owner && !out.some((s) => s.kind === 'user' && s.id === owner))
      out.unshift({ kind: 'user', id: owner, role: 'owner', inheritedFromUrn: null });
    if (chain.length) {
      const inherited = (
        await this.db.query<ShareRow>('SELECT * FROM shares WHERE item_id = ANY($1)', [
          chain.map((f) => f.id),
        ])
      ).rows;
      for (const s of inherited)
        out.push({
          kind: s.subject_kind,
          id: s.subject_id,
          role: s.role,
          inheritedFromUrn: this.items.urn('folder', s.item_id),
        });
    }
    return out;
  }

  private parseSubject(body: ShareBody) {
    const hasUser = typeof body.userId === 'string' && body.userId !== '';
    const hasTeam = typeof body.teamId === 'string' && body.teamId !== '';
    if (hasUser === hasTeam) throw new BadRequestException('exactly one of userId and teamId is required');
    const role = body.role ?? 'reader';
    if (!ROLES.includes(role))
      throw new BadRequestException('role must be reader, commenter, editor or owner');
    if (hasTeam && role === 'owner') throw new BadRequestException('owner is only for a user');
    return {
      subject: hasUser ? ('user' as const) : ('team' as const),
      subjectId: (hasUser ? body.userId : body.teamId) as string,
      role,
    };
  }

  async share(u: AuthUser, kind: ItemKind, id: string, body: ShareBody) {
    const row = await this.target(kind, id);
    await this.rights.require(u, 'owner', kind, id);
    if (kind === 'file' && (row as FileRow).scan_status === 'infected')
      throw new ForbiddenException('the file is quarantined');
    const { subject, subjectId, role } = this.parseSubject(body);
    await this.grant(u.id, kind, row, subject, subjectId, role);
  }

  /** Writes a share (rights already checked by the caller). Sharing again with another role changes the role. */
  async grant(
    actor: string,
    kind: ItemKind,
    row: FileRow | FolderRow,
    subject: 'user' | 'team',
    subjectId: string,
    role: Role,
  ) {
    const before = (
      await this.db.query<ShareRow>(
        'SELECT * FROM shares WHERE item_id = $1 AND subject_kind = $2 AND subject_id = $3',
        [row.id, subject, subjectId],
      )
    ).rows[0];
    if (before?.role === role) return;
    await this.db.tx(async (c) => {
      await c.query(
        `INSERT INTO shares (item_id, item_kind, subject_kind, subject_id, role, shared_by) VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (item_id, subject_kind, subject_id)
         DO UPDATE SET role = EXCLUDED.role, shared_by = EXCLUDED.shared_by, created_at = now()`,
        [row.id, kind, subject, subjectId, role, actor],
      );
      if (kind === 'file' && subject === 'user') {
        await this.items.outbox.add(
          c,
          'app.tunako.drive.file.shared',
          this.items.urn('file', row.id),
          { fileUrn: this.items.urn('file', row.id), userId: subjectId, refs: [] },
          actor,
        );
      }
      await this.items.log(c, row.id, actor, 'shared', { subject, subjectId, role });
    });
    await this.rights.delete(
      ROLES.map((r) => shareTuple(kind, row.id, subject, subjectId, r)).filter((t) => t.relation !== role),
    );
    await this.rights.write([shareTuple(kind, row.id, subject, subjectId, role)]);
  }

  async unshare(u: AuthUser, kind: ItemKind, id: string, q: { userId?: string; teamId?: string }) {
    const row = await this.target(kind, id);
    await this.rights.require(u, 'owner', kind, id);
    const hasUser = !!q.userId;
    const hasTeam = !!q.teamId;
    if (hasUser === hasTeam) throw new BadRequestException('exactly one of userId and teamId is required');
    const subject = hasUser ? 'user' : 'team';
    const subjectId = (hasUser ? q.userId : q.teamId) as string;
    if (subject === 'user' && subjectId === (row as { owner_id: string | null }).owner_id)
      throw new BadRequestException('the owner keeps access');
    await this.db.tx(async (c) => {
      await c.query('DELETE FROM shares WHERE item_id = $1 AND subject_kind = $2 AND subject_id = $3', [
        id,
        subject,
        subjectId,
      ]);
      await this.items.log(c, id, u.id, 'unshared', { subject, subjectId });
    });
    // Immediate: once the tuples are gone, every card in every app stops resolving for that person.
    await this.rights.delete(ROLES.map((r) => shareTuple(kind, id, subject, subjectId, r)));
  }

  // ---- access requests ----

  async request(u: AuthUser, body: { urn?: string; role?: 'reader' | 'editor'; message?: string }) {
    const p = body.urn ? parseUrn(body.urn) : null;
    if (
      p?.app !== 'drive' ||
      p.org !== u.org ||
      (p.type !== 'file' && p.type !== 'folder') ||
      !UUID.test(p.id)
    )
      throw new BadRequestException('urn must be a Drive file or folder');
    const role = body.role ?? 'reader';
    if (role !== 'reader' && role !== 'editor')
      throw new BadRequestException('role must be reader or editor');
    const found = await this.items.anyItem(p.id);
    const open = (
      await this.db.query<AccessRow>(
        "SELECT * FROM access_requests WHERE target_urn = $1 AND requester_id = $2 AND status = 'pending'",
        [body.urn, u.id],
      )
    ).rows[0];
    if (open) return requestDto(open, false);
    // Whether the item exists is never revealed: an unknown id gets the same answer, and is simply never seen by an owner.
    const { rows } = await this.db.query<AccessRow>(
      `INSERT INTO access_requests (target_urn, target_kind, target_id, requester_id, role, message)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
      [body.urn, found?.kind ?? null, found?.row.id ?? null, u.id, role, body.message ?? null],
    );
    return requestDto(rows[0], false);
  }

  async listRequests(u: AuthUser, scope: 'inbox' | 'sent', status?: string) {
    if (status && !['pending', 'approved', 'refused'].includes(status))
      throw new BadRequestException('unknown status');
    if (scope === 'sent') {
      const { rows } = await this.db.query<AccessRow>(
        'SELECT * FROM access_requests WHERE requester_id = $1 AND ($2::text IS NULL OR status = $2) ORDER BY created_at DESC LIMIT 200',
        [u.id, status ?? null],
      );
      return rows.map((r) => requestDto(r, false));
    }
    const { rows } = await this.db.query<AccessRow>(
      'SELECT * FROM access_requests WHERE ($1::text IS NULL OR status = $1) AND target_id IS NOT NULL ORDER BY created_at DESC LIMIT 500',
      [status ?? null],
    );
    const mine: AccessRow[] = [];
    for (const r of rows)
      if (await this.rights.can(u, 'owner', r.target_kind as ItemKind, r.target_id as string)) mine.push(r);
    const out = [];
    for (const r of mine.slice(0, 200)) out.push(requestDto(r, true, await this.nameOf(r)));
    return out;
  }

  private async nameOf(r: AccessRow): Promise<string | null> {
    const item = r.target_id ? await this.items.anyItem(r.target_id) : null;
    return item ? (item.row as { name: string }).name : null;
  }

  private async decidable(u: AuthUser, id: string): Promise<AccessRow> {
    const row = UUID.test(id)
      ? (await this.db.query<AccessRow>('SELECT * FROM access_requests WHERE id = $1', [id])).rows[0]
      : undefined;
    if (!row) throw new NotFoundException('unknown request');
    if (!row.target_id || !(await this.rights.can(u, 'owner', row.target_kind as ItemKind, row.target_id)))
      throw new ForbiddenException('only an owner of the item may answer');
    return row;
  }

  async approve(u: AuthUser, id: string, role?: 'reader' | 'editor') {
    const row = await this.decidable(u, id);
    if (row.status === 'refused') throw new ConflictException('already refused');
    if (row.status === 'pending') {
      const item = (await this.items.anyItem(row.target_id as string)) as {
        kind: ItemKind;
        row: FileRow | FolderRow;
      };
      await this.grant(u.id, item.kind, item.row, 'user', row.requester_id, role ?? row.role);
      await this.db.query("UPDATE access_requests SET status = 'approved', decided_by = $2 WHERE id = $1", [
        id,
        u.id,
      ]);
    }
    return requestDto(
      (await this.db.query<AccessRow>('SELECT * FROM access_requests WHERE id = $1', [id])).rows[0],
      true,
      await this.nameOf(row),
    );
  }

  async refuse(u: AuthUser, id: string) {
    const row = await this.decidable(u, id);
    if (row.status === 'approved') throw new ConflictException('already approved');
    if (row.status === 'pending')
      await this.db.query("UPDATE access_requests SET status = 'refused', decided_by = $2 WHERE id = $1", [
        id,
        u.id,
      ]);
    return requestDto(
      (await this.db.query<AccessRow>('SELECT * FROM access_requests WHERE id = $1', [id])).rows[0],
      true,
      await this.nameOf(row),
    );
  }
}

interface AccessRow {
  id: string;
  target_urn: string;
  target_kind: string | null;
  target_id: string | null;
  requester_id: string;
  role: 'reader' | 'editor';
  message: string | null;
  status: 'pending' | 'approved' | 'refused';
  decided_by: string | null;
  created_at: Date;
}

const requestDto = (r: AccessRow, owner: boolean, name: string | null = null) => ({
  id: r.id,
  targetUrn: r.target_urn,
  ...(owner ? { targetName: name } : {}),
  requesterId: r.requester_id,
  role: r.role,
  message: r.message,
  status: r.status,
  decidedBy: r.decided_by,
  createdAt: r.created_at.toISOString(),
});

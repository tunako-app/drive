import { ForbiddenException, Inject, Injectable } from '@nestjs/common';
import { type AuthUser, Db, Fga, TUNAKO_CONFIG, type TunakoConfig, type Tuple } from '@tunako/nest';
import type { ItemKind, Role } from './model';

export type Level = 'view' | 'edit' | 'owner';

const user = (id: string) => `user:${id}`;
export const fgaObject = (kind: ItemKind, id: string) => `${kind}:${id}`;

/** The OpenFGA subject of a share: a person, or every member of a team. */
export const subjectOf = (kind: 'user' | 'team', id: string) =>
  kind === 'user' ? user(id) : `team:${id}#member`;

export const ownerTuple = (kind: ItemKind, id: string, userId: string): Tuple => ({
  user: user(userId),
  relation: 'owner',
  object: fgaObject(kind, id),
});

export const parentTuple = (kind: ItemKind, id: string, folderId: string): Tuple => ({
  user: `folder:${folderId}`,
  relation: 'parent',
  object: fgaObject(kind, id),
});

export const shareTuple = (
  kind: ItemKind,
  id: string,
  subject: 'user' | 'team',
  subjectId: string,
  role: Role,
): Tuple => ({ user: subjectOf(subject, subjectId), relation: role, object: fgaObject(kind, id) });

const RELATION: Record<Level, string> = { view: 'viewer', edit: 'can_edit', owner: 'owner' };

/**
 * May this person do this to this item? An admin (the `admin` relation ID writes on the organization) may
 * do anything. OpenFGA is the only source of truth for everybody else: inheritance through `parent`
 * tuples is in the model, not here.
 *
 * Tuples are written AFTER the database commit (no outbox for OpenFGA yet): a crash in between leaves an
 * item whose creator cannot see it until the tuples are rewritten. Acceptable for now; the platform
 * plans a tuple outbox.
 */
@Injectable()
export class Rights {
  constructor(
    private readonly fga: Fga,
    readonly db: Db,
    @Inject(TUNAKO_CONFIG) private readonly cfg: TunakoConfig,
  ) {}

  isAdmin(userId: string): Promise<boolean> {
    return this.fga.check(user(userId), 'admin', `organization:${this.cfg.org}`);
  }

  async can(u: AuthUser, level: Level, kind: ItemKind, id: string): Promise<boolean> {
    if (await this.isAdmin(u.id)) return true;
    return this.fga.check(user(u.id), RELATION[level], fgaObject(kind, id));
  }

  async require(u: AuthUser, level: Level, kind: ItemKind, id: string): Promise<void> {
    if (!(await this.can(u, level, kind, id)))
      throw new ForbiddenException(`you may not ${level} this ${kind}`);
  }

  async requireAdmin(u: AuthUser): Promise<void> {
    if (!(await this.isAdmin(u.id))) throw new ForbiddenException('admin only');
  }

  /** The ids among `ids` the person may view (everything for an admin). */
  async filterViewable(u: AuthUser, kind: ItemKind, ids: string[]): Promise<Set<string>> {
    if (await this.isAdmin(u.id)) return new Set(ids);
    const checks = ids.map((id) => ({ user: user(u.id), relation: 'viewer', object: fgaObject(kind, id) }));
    const allowed = await this.fga.batchCheck(checks);
    return new Set(ids.filter((_, i) => allowed[i]));
  }

  /** The teams (ID groups) the person belongs to. */
  teamsOf(userId: string): Promise<string[]> {
    return this.fga.listObjects(user(userId), 'member', 'team');
  }

  /** Ids of the folders (or files) the person may view, for listings that start from nothing. */
  viewable(u: AuthUser, kind: ItemKind): Promise<string[]> {
    return this.fga.listObjects(user(u.id), 'viewer', kind);
  }

  write(tuples: Tuple[]): Promise<void> {
    return this.fga.write(tuples);
  }

  delete(tuples: Tuple[]): Promise<void> {
    return this.fga.delete(tuples);
  }
}

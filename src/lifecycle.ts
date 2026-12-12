import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import {
  Db,
  Events,
  Outbox,
  parseUrn,
  TUNAKO_CONFIG,
  type TunakoConfig,
  type TunakoEvent,
} from '@tunako/nest';
import type { PoolClient } from 'pg';
import { Content } from './content';
import { Items } from './items';
import { Jobs } from './jobs';
import type { FileRow, FolderRow } from './model';
import { ownerTuple, parentTuple } from './rights';

export const LIFECYCLE_DURABLE = 'drive-lifecycle';

type Kind = NonNullable<FolderRow['space_kind']>;

/**
 * Spaces made from what other apps announce: the company and HR spaces at boot, a team space when a People team
 * appears, a personal space and a welcome folder when an account appears, an HR folder per employee. Every handler
 * is idempotent (unique indexes decide, a retry finds what exists), because the kit redelivers on failure.
 */
@Injectable()
export class Lifecycle implements OnModuleInit {
  constructor(
    private readonly db: Db,
    private readonly items: Items,
    private readonly content: Content,
    private readonly jobs: Jobs,
    private readonly events: Events,
    private readonly outbox: Outbox,
    @Inject(TUNAKO_CONFIG) private readonly cfg: TunakoConfig,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.db.ready();
    await this.ensureCompany();
    await this.ensureHr();
    await this.events.subscribe({
      durable: LIFECYCLE_DURABLE,
      subjects: [
        'app.tunako.id.user.created',
        'app.tunako.id.user.disabled',
        'app.tunako.id.user.enabled',
        'app.tunako.id.team.created',
        'app.tunako.people.employee.joined',
        'app.tunako.people.employee.left',
        'app.tunako.home.privacy.requested',
      ],
      handler: (e) => this.handle(e),
    });
  }

  async handle(event: TunakoEvent): Promise<void> {
    const d = event.data as Record<string, unknown>;
    switch (event.type) {
      case 'app.tunako.id.user.created':
        return this.userCreated(d as never);
      case 'app.tunako.id.user.disabled':
        await this.db.query('INSERT INTO disabled_users (user_id) VALUES ($1) ON CONFLICT DO NOTHING', [
          d.userId,
        ]);
        return;
      case 'app.tunako.id.user.enabled':
        await this.db.query('DELETE FROM disabled_users WHERE user_id = $1', [d.userId]);
        return;
      case 'app.tunako.id.team.created':
        return this.teamCreated(d as never);
      case 'app.tunako.people.employee.joined':
        return this.employeeJoined(d as never);
      case 'app.tunako.people.employee.left':
        return this.employeeLeft(d as never);
      case 'app.tunako.home.privacy.requested':
        return this.privacy(d as never);
    }
  }

  // ---- spaces ----

  /** Inserts a space unless it exists (the unique indexes say what "exists" means) and returns the row. */
  private async ensureSpace(
    c: PoolClient,
    kind: Kind,
    name: string,
    extra: { ownerId?: string; teamId?: string },
  ): Promise<FolderRow> {
    const found = await c.query<FolderRow>(
      kind === 'personal'
        ? "SELECT * FROM folders WHERE space_kind = 'personal' AND personal_for = $1"
        : kind === 'team'
          ? "SELECT * FROM folders WHERE space_kind = 'team' AND team_id = $1"
          : 'SELECT * FROM folders WHERE space_kind = $1',
      [kind === 'personal' ? extra.ownerId : kind === 'team' ? extra.teamId : kind],
    );
    if (found.rows[0]) return found.rows[0];
    const id = (await c.query<{ id: string }>('SELECT gen_random_uuid() AS id')).rows[0].id;
    const { rows } = await c.query<FolderRow>(
      `INSERT INTO folders (id, space_id, name, owner_id, space_kind, team_id, personal_for) VALUES ($1, $1, $2, $3, $4, $5, $3) RETURNING *`,
      [id, name, extra.ownerId ?? null, kind, extra.teamId ?? null],
    );
    await this.items.announceFolder(c, rows[0], 'system');
    return rows[0];
  }

  private async makeSpace(kind: Kind, name: string, extra: { ownerId?: string; teamId?: string } = {}) {
    const row = await this.db.tx((c) => this.ensureSpace(c, kind, name, extra));
    const org = `organization:${this.cfg.org}`;
    const object = `folder:${row.id}`;
    const t = {
      personal: [ownerTuple('folder', row.id, extra.ownerId as string)],
      team: [{ user: `team:${extra.teamId}#member`, relation: 'editor', object }],
      company: [
        { user: `${org}#member`, relation: 'reader', object },
        { user: `${org}#admin`, relation: 'editor', object },
      ],
      hr: [
        { user: `${org}#hr`, relation: 'reader', object },
        { user: `${org}#hr`, relation: 'editor', object },
      ],
    }[kind];
    await this.items.rights.write(t);
    if (kind === 'team') {
      await this.db.query(
        "INSERT INTO shares (item_id, item_kind, subject_kind, subject_id, role) VALUES ($1, 'folder', 'team', $2, 'editor') ON CONFLICT DO NOTHING",
        [row.id, extra.teamId],
      );
    }
    return row;
  }

  ensureCompany() {
    return this.makeSpace('company', "Espace de l'entreprise");
  }

  ensureHr() {
    return this.makeSpace('hr', 'Ressources humaines');
  }

  async teamCreated(d: { teamUrn: string; name: string; origin?: string }): Promise<void> {
    // A manual ID group is not a People team: it gets no space of its own.
    if (d.origin !== 'people') return;
    const id = parseUrn(d.teamUrn)?.id;
    if (id) await this.makeSpace('team', d.name, { teamId: id });
  }

  // ---- arrival ----

  async userCreated(d: { userId: string; name: string; kind?: string; employeeUrn?: string | null }) {
    if (d.kind === 'service') return;
    const urns = await this.ensurePersonal(d.userId, d.name);
    if (d.employeeUrn) {
      const hr = await this.ensureHrFolder(d.employeeUrn, d.name);
      await this.reportArrival(d.employeeUrn, { ...urns, hrFolder: this.items.urn('folder', hr.id) });
    }
  }

  async employeeJoined(d: { employeeUrn: string; userId: string | null; name: string }) {
    const hr = await this.ensureHrFolder(d.employeeUrn, d.name);
    const urns: Record<string, string> = { hrFolder: this.items.urn('folder', hr.id) };
    if (d.userId) Object.assign(urns, await this.ensurePersonal(d.userId, d.name));
    await this.reportArrival(d.employeeUrn, urns);
  }

  /** The personal space and the welcome folder (a copy of the template folder, owned by the person). */
  async ensurePersonal(userId: string, _name: string): Promise<Record<string, string>> {
    const space = await this.makeSpace('personal', 'Mon Drive', { ownerId: userId });
    const existing = (
      await this.db.query<FolderRow>(
        "SELECT * FROM folders WHERE parent_id = $1 AND name = 'Bienvenue' AND owner_id = $2",
        [space.id, userId],
      )
    ).rows[0];
    const welcome = existing ?? (await this.makeWelcome(space, userId));
    return {
      personalSpace: this.items.urn('folder', space.id),
      welcomeFolder: this.items.urn('folder', welcome.id),
    };
  }

  private async makeWelcome(space: FolderRow, userId: string): Promise<FolderRow> {
    const welcome = await this.db.tx(async (c) => {
      const { rows } = await c.query<FolderRow>(
        "INSERT INTO folders (parent_id, space_id, name, owner_id) VALUES ($1, $2, 'Bienvenue', $3) RETURNING *",
        [space.id, space.space_id, userId],
      );
      await this.items.announceFolder(c, rows[0], 'system');
      return rows[0];
    });
    await this.items.rights.write([
      ownerTuple('folder', welcome.id, userId),
      parentTuple('folder', welcome.id, space.id),
    ]);
    const { welcomeTemplateFolderId } = await this.items.settings.get();
    if (welcomeTemplateFolderId)
      await this.copyTree(welcomeTemplateFolderId, welcome, userId).catch(() => undefined);
    return welcome;
  }

  /** Copies a template folder's content (latest versions) under `target`, everything owned by `owner`. */
  private async copyTree(sourceId: string, target: FolderRow, owner: string): Promise<void> {
    const files = (
      await this.db.query<FileRow>('SELECT * FROM files WHERE folder_id = $1 AND trashed_at IS NULL', [
        sourceId,
      ])
    ).rows;
    for (const f of files) {
      const v = await this.content.latestVersion(f);
      const key = `blobs/${crypto.randomUUID()}`;
      const copied = await this.content.storage.copy(v.storage_key, key, v.storage_version_id ?? undefined);
      await this.content.commitNew(null, owner, target, {
        key,
        versionId: copied.versionId,
        size: Number(v.size),
        name: f.name,
        mime: f.mime_type,
      });
    }
    const subs = (
      await this.db.query<FolderRow>('SELECT * FROM folders WHERE parent_id = $1 AND trashed_at IS NULL', [
        sourceId,
      ])
    ).rows;
    for (const s of subs) {
      const child = await this.db.tx(async (c) => {
        const { rows } = await c.query<FolderRow>(
          'INSERT INTO folders (parent_id, space_id, name, owner_id) VALUES ($1, $2, $3, $4) RETURNING *',
          [target.id, target.space_id, s.name, owner],
        );
        await this.items.announceFolder(c, rows[0], 'system');
        return rows[0];
      });
      await this.items.rights.write([
        ownerTuple('folder', child.id, owner),
        parentTuple('folder', child.id, target.id),
      ]);
      await this.copyTree(s.id, child, owner);
    }
  }

  async ensureHrFolder(employeeUrn: string, name: string): Promise<FolderRow> {
    const hr = await this.ensureHr();
    const existing = (
      await this.db.query<FolderRow>('SELECT * FROM folders WHERE parent_id = $1 AND employee_urn = $2', [
        hr.id,
        employeeUrn,
      ])
    ).rows[0];
    if (existing) return existing;
    const row = await this.db.tx(async (c) => {
      const { rows } = await c.query<FolderRow>(
        'INSERT INTO folders (parent_id, space_id, name, owner_id, employee_urn) VALUES ($1, $2, $3, NULL, $4) RETURNING *',
        [hr.id, hr.space_id, name, employeeUrn],
      );
      await this.items.announceFolder(c, rows[0], 'system');
      return rows[0];
    });
    await this.items.rights.write([parentTuple('folder', row.id, hr.id)]);
    return row;
  }

  private async reportArrival(employeeUrn: string, urns: Record<string, string>) {
    await this.db.tx((c) =>
      this.outbox.add(
        c,
        'app.tunako.drive.lifecycle.reported',
        employeeUrn,
        { employeeUrn, phase: 'arrival', status: 'done', reason: null, urns, refs: [] },
        'system',
      ),
    );
  }

  // ---- departure ----

  async employeeLeft(d: {
    employeeUrn: string;
    userId: string | null;
    endsAt?: string;
    immediate?: boolean;
    successors?: Record<string, string>;
  }) {
    const to = d.successors?.drive;
    if (!d.userId || !to) {
      const reason = d.userId ? 'no successor was designated for Drive' : null;
      await this.db.tx((c) =>
        this.outbox.add(
          c,
          'app.tunako.drive.lifecycle.reported',
          d.employeeUrn,
          {
            employeeUrn: d.employeeUrn,
            phase: 'departure',
            status: reason ? 'failed' : 'done',
            reason,
            urns: {},
            refs: [],
          },
          'system',
        ),
      );
      return;
    }
    // A scheduled departure hands over at its date, not when it is recorded.
    const at =
      !d.immediate && d.endsAt && new Date(d.endsAt).getTime() > Date.now() ? new Date(d.endsAt) : undefined;
    await this.jobs.enqueue(
      'transfer-ownership',
      { employeeUrn: d.employeeUrn, fromUserId: d.userId, toUserId: to },
      undefined,
      at,
    );
  }

  // ---- privacy ----

  /** Answers an access or erasure request opened in Home. Erasure is not automated yet: it says so. */
  async privacy(d: { requestUrn: string; kind: 'access' | 'erasure'; subjectUserId: string }) {
    const { rows } = await this.db.query<{ n: string }>(
      'SELECT count(*) AS n FROM files WHERE owner_id = $1',
      [d.subjectUserId],
    );
    const n = Number(rows[0].n);
    const summary =
      d.kind === 'access'
        ? `${d.subjectUserId} owns ${n} file(s) in Drive.`
        : `${n} file(s) owned by ${d.subjectUserId} were found; none was erased: erasure in Drive is done by an admin, who must keep what is under legal retention.`;
    await this.db.tx((c) =>
      this.outbox.add(
        c,
        'app.tunako.drive.privacy.reported',
        d.requestUrn,
        {
          requestUrn: d.requestUrn,
          app: 'drive',
          status: d.kind === 'access' ? 'done' : 'partial',
          summary,
          exportFileUrn: null,
          refs: [],
        },
        'system',
      ),
    );
  }
}

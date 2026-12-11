import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { type AuthUser, Db } from '@tunako/nest';
import { Backups } from './backups';
import { DRIVE_CONFIG, type DriveConfig } from './config';
import { Content } from './content';
import { Items } from './items';
import { type FileRow, type FolderRow, UUID } from './model';
import { Rights } from './rights';
import { type Settings, SettingsStore } from './settings';
import { Sharing } from './sharing';

type Match = { in: 'name' | 'content' | 'ocr'; snippet: string };

const SNIPPET = 80;

/** Lower case without accents, one character for one character, so an index in it is an index in the original. */
export const fold = (s: string) =>
  Array.from(s, (c) => c.normalize('NFD')[0])
    .join('')
    .toLowerCase();

/** The text around the first occurrence of `q`, with an ellipsis where it was cut. */
export function snippetAround(text: string, q: string): string {
  const at = fold(text).indexOf(fold(q));
  const from = Math.max(0, at - SNIPPET);
  const to = Math.min(text.length, at + q.length + SNIPPET);
  return `${from > 0 ? '…' : ''}${text.slice(from, to).replace(/\s+/g, ' ')}${to < text.length ? '…' : ''}`;
}

/** Search, usage, the To do list, quarantine and settings. */
@Injectable()
export class Admin {
  constructor(
    private readonly db: Db,
    private readonly items: Items,
    private readonly rights: Rights,
    private readonly store: SettingsStore,
    private readonly sharing: Sharing,
  ) {}

  // ---- settings ----

  async getSettings(u: AuthUser) {
    const s = await this.store.get();
    if (await this.rights.isAdmin(u.id)) return s;
    // A member sees the limits that shape what they do, not the admin's policy details.
    return {
      maxFileSizeBytes: s.maxFileSizeBytes,
      versionsMax: s.versionsMax,
      versionsKeepDays: s.versionsKeepDays,
      trashKeepDays: s.trashKeepDays,
      quotaAlertPercent: s.quotaAlertPercent,
      externalSharing: s.externalSharing,
      forbiddenExtensions: s.forbiddenExtensions,
      quotaPerUserBytes: s.quotaPerUserBytes,
    };
  }

  async setSettings(u: AuthUser, body: Settings) {
    await this.rights.requireAdmin(u);
    return this.store.set(body, u.id);
  }

  // ---- search ----

  async search(
    u: AuthUser,
    q: {
      q: string;
      folderId?: string;
      ownerId?: string;
      tag?: string;
      mimeType?: string;
      from?: string;
      to?: string;
      limit?: number;
    },
  ) {
    if (!q.q?.trim()) throw new BadRequestException('q is required');
    const term = q.q.trim();
    const like = `%${term.replace(/[\\%_]/g, '\\$&')}%`;
    const limit = Math.min(Math.max(q.limit ?? 20, 1), 100);
    const scope = q.folderId ? await this.items.subtreeIds(q.folderId) : null;
    const mime = q.mimeType ?? null;
    const { rows } = await this.db.query<FileRow>(
      `SELECT * FROM files
       WHERE trashed_at IS NULL AND (unaccent(name) ILIKE unaccent($1) OR unaccent(coalesce(text_content, '')) ILIKE unaccent($1)
           OR unaccent(coalesce(ocr_text, '')) ILIKE unaccent($1))
         AND ($2::uuid[] IS NULL OR folder_id = ANY($2)) AND ($3::text IS NULL OR owner_id = $3)
         AND ($4::text IS NULL OR id IN (SELECT item_id FROM tags WHERE tag = $4))
         AND ($5::text IS NULL OR mime_type = $5 OR ($5 LIKE '%/' AND mime_type LIKE $5 || '%'))
         AND ($6::timestamptz IS NULL OR updated_at >= $6) AND ($7::timestamptz IS NULL OR updated_at <= $7)
       ORDER BY (unaccent(name) ILIKE unaccent($1)) DESC, updated_at DESC LIMIT $8`,
      [like, scope, q.ownerId ?? null, q.tag ?? null, mime, q.from ?? null, q.to ?? null, limit * 5],
    );
    // Rights are checked on every hit: a file the person cannot see never shows, even when its text matches.
    const ok = await this.rights.filterViewable(
      u,
      'file',
      rows.map((r) => r.id),
    );
    const hits = rows.filter((r) => ok.has(r.id)).slice(0, limit);
    const dtos = await this.items.fileDtos(u.id, hits);
    return hits.map((r, i) => {
      const matches: Match[] = [];
      if (fold(r.name).includes(fold(term))) matches.push({ in: 'name', snippet: r.name });
      if (r.text_content && fold(r.text_content).includes(fold(term)))
        matches.push({ in: 'content', snippet: snippetAround(r.text_content, term) });
      if (r.ocr_text && fold(r.ocr_text).includes(fold(term)))
        matches.push({ in: 'ocr', snippet: snippetAround(r.ocr_text, term) });
      return { file: dtos[i], matches };
    });
  }

  // ---- usage ----

  private async usedByOwner(): Promise<Map<string, number>> {
    const { rows } = await this.db.query<{ owner_id: string; n: string }>(
      'SELECT f.owner_id, sum(v.size) AS n FROM file_versions v JOIN files f ON f.id = v.file_id GROUP BY f.owner_id',
    );
    return new Map(rows.map((r) => [r.owner_id, Number(r.n)]));
  }

  private async usedBySpace(): Promise<Map<string, number>> {
    const { rows } = await this.db.query<{ space_id: string; n: string }>(
      'SELECT f.space_id, sum(v.size) AS n FROM file_versions v JOIN files f ON f.id = v.file_id GROUP BY f.space_id',
    );
    return new Map(rows.map((r) => [r.space_id, Number(r.n)]));
  }

  async usage(u: AuthUser, scope: 'mine' | 'all') {
    const s = await this.store.get();
    const byOwner = await this.usedByOwner();
    const bySpace = await this.usedBySpace();
    const teamSpaces = (await this.db.query<FolderRow>("SELECT * FROM folders WHERE space_kind = 'team'"))
      .rows;
    const line = async (id: string, used: number, quota: number | null, spaceId?: string) => ({
      id,
      usedBytes: used,
      quotaBytes: quota,
      ...(scope === 'all' && quota !== null && used * 100 >= quota * s.quotaAlertPercent && spaceId
        ? { heaviestFolders: await this.heaviest(spaceId) }
        : {}),
    });
    if (scope === 'all') {
      await this.rights.requireAdmin(u);
      const personal = (await this.db.query<FolderRow>("SELECT * FROM folders WHERE space_kind = 'personal'"))
        .rows;
      const users = await Promise.all(
        [...byOwner]
          .sort((a, b) => b[1] - a[1])
          .map(([id, n]) =>
            line(id, n, s.quotaPerUserBytes, personal.find((p) => p.personal_for === id)?.id),
          ),
      );
      const teams = await Promise.all(
        teamSpaces.map((t) => line(t.team_id as string, bySpace.get(t.id) ?? 0, s.quotaPerTeamBytes, t.id)),
      );
      return { teams, users };
    }
    const mine = new Set(await this.rights.teamsOf(u.id));
    return {
      user: { usedBytes: byOwner.get(u.id) ?? 0, quotaBytes: s.quotaPerUserBytes },
      teams: await Promise.all(
        teamSpaces
          .filter((t) => mine.has(t.team_id as string))
          .map((t) => line(t.team_id as string, bySpace.get(t.id) ?? 0, s.quotaPerTeamBytes)),
      ),
    };
  }

  /** The heaviest folders directly under a space, to tell an admin what fills a quota. */
  private async heaviest(spaceId: string) {
    const folders = (
      await this.db.query<FolderRow>('SELECT * FROM folders WHERE space_id = $1 AND trashed_at IS NULL', [
        spaceId,
      ])
    ).rows;
    const files = (
      await this.db.query<{ folder_id: string; n: string }>(
        'SELECT f.folder_id, sum(v.size) AS n FROM files f JOIN file_versions v ON v.file_id = f.id WHERE f.space_id = $1 GROUP BY f.folder_id',
        [spaceId],
      )
    ).rows;
    const own = new Map(files.map((r) => [r.folder_id, Number(r.n)]));
    const parent = new Map(folders.map((f) => [f.id, f.parent_id]));
    const topOf = (id: string): string =>
      parent.get(id) && parent.get(id) !== spaceId ? topOf(parent.get(id) as string) : id;
    const sums = new Map<string, number>();
    for (const [fid, n] of own) sums.set(topOf(fid), (sums.get(topOf(fid)) ?? 0) + n);
    return [...sums]
      .filter(([id]) => id !== spaceId)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([id, n]) => ({ folderId: id, name: folders.find((f) => f.id === id)?.name ?? '', usedBytes: n }));
  }

  // ---- quarantine ----

  async quarantine(u: AuthUser) {
    await this.rights.requireAdmin(u);
    const { rows } = await this.db.query<FileRow>(
      "SELECT * FROM files WHERE scan_status = 'infected' AND trashed_at IS NULL ORDER BY updated_at DESC",
    );
    return this.items.fileDtos(u.id, rows);
  }

  async release(u: AuthUser, id: string) {
    await this.rights.requireAdmin(u);
    const row = await this.items.file(id);
    if (row.scan_status !== 'infected') throw new ConflictException('the file is not quarantined');
    await this.db.tx(async (c) => {
      await c.query("UPDATE files SET scan_status = 'clean', scan_released = true WHERE id = $1", [id]);
      await c.query("INSERT INTO audit_log (actor_id, action, detail) VALUES ($1, 'file.released', $2)", [
        u.id,
        JSON.stringify({ fileId: id, name: row.name }),
      ]);
    });
    return this.items.getFile(u, id);
  }

  // ---- To do ----

  async todo(u: AuthUser, limit: number) {
    const out: Array<{ urn: string; title: string; due: string | null; actions: object[] }> = [];
    for (const r of await this.sharing.listRequests(u, 'inbox', 'pending')) {
      out.push({
        urn: r.targetUrn,
        title: `${r.requesterId} demande l'accès à « ${r.targetName ?? r.targetUrn} »`,
        due: null,
        actions: [
          {
            id: 'approve',
            label: 'Accepter',
            method: 'POST',
            path: `/api/access-requests/${r.id}/approve`,
            style: 'primary',
          },
          {
            id: 'refuse',
            label: 'Refuser',
            method: 'POST',
            path: `/api/access-requests/${r.id}/refuse`,
            style: 'danger',
          },
        ],
      });
    }
    if (await this.rights.isAdmin(u.id)) {
      const { rows } = await this.db.query<{
        id: string;
        kind: string;
        target_id: string;
        created_by: string;
      }>(
        "SELECT id, kind, target_id, created_by FROM links WHERE status = 'pending-approval' ORDER BY created_at",
      );
      for (const l of rows) {
        const target = await this.items.anyItem(l.target_id);
        out.push({
          urn: this.items.urn(l.kind === 'file' ? 'file' : 'folder', l.target_id),
          title: `Lien externe à approuver : « ${(target?.row as { name?: string } | undefined)?.name ?? l.target_id} » (${l.created_by})`,
          due: null,
          actions: [
            {
              id: 'approve',
              label: 'Approuver',
              method: 'POST',
              path: `/api/links/${l.id}/approve`,
              style: 'primary',
            },
            {
              id: 'refuse',
              label: 'Refuser',
              method: 'POST',
              path: `/api/links/${l.id}/reject`,
              style: 'danger',
            },
          ],
        });
      }
      out.push(...(await this.quotaAlerts()));
    }
    return { count: out.length, items: out.slice(0, limit) };
  }

  private async quotaAlerts() {
    const s = await this.store.get();
    const alerts: Array<{ urn: string; title: string; due: null; actions: object[] }> = [];
    const pct = s.quotaAlertPercent;
    if (s.quotaPerUserBytes !== null) {
      const personal = (await this.db.query<FolderRow>("SELECT * FROM folders WHERE space_kind = 'personal'"))
        .rows;
      for (const [owner, used] of await this.usedByOwner()) {
        const space = personal.find((p) => p.personal_for === owner);
        if (space && used * 100 >= s.quotaPerUserBytes * pct)
          alerts.push({
            urn: this.items.urn('folder', space.id),
            title: `${owner} a utilisé ${Math.round((used * 100) / s.quotaPerUserBytes)} % de son quota`,
            due: null,
            actions: [],
          });
      }
    }
    if (s.quotaPerTeamBytes !== null) {
      const bySpace = await this.usedBySpace();
      for (const t of (await this.db.query<FolderRow>("SELECT * FROM folders WHERE space_kind = 'team'"))
        .rows) {
        const used = bySpace.get(t.id) ?? 0;
        if (used * 100 >= s.quotaPerTeamBytes * pct)
          alerts.push({
            urn: this.items.urn('folder', t.id),
            title: `L'équipe « ${t.name} » a utilisé ${Math.round((used * 100) / s.quotaPerTeamBytes)} % de son quota`,
            due: null,
            actions: [],
          });
      }
    }
    return alerts;
  }

  uuid = UUID;
}

/** Retention and backups on a timer (one process at a time, by advisory lock). */
@Injectable()
export class Maintenance implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('Maintenance');
  private timers: NodeJS.Timeout[] = [];

  constructor(
    private readonly db: Db,
    private readonly items: Items,
    private readonly content: Content,
    private readonly backups: Backups,
    @Inject(DRIVE_CONFIG) private readonly cfg: DriveConfig,
  ) {}

  onModuleInit(): void {
    if (!this.cfg.background) return;
    if (this.cfg.maintenanceMs > 0) this.every(this.cfg.maintenanceMs, () => this.run());
    if (this.cfg.backupEveryMs > 0) this.every(this.cfg.backupEveryMs, () => this.backups.run());
  }

  onModuleDestroy(): void {
    for (const t of this.timers) clearInterval(t);
  }

  private every(ms: number, fn: () => Promise<unknown>) {
    const t = setInterval(() => fn().catch((e) => this.log.error((e as Error).message)), ms);
    t.unref();
    this.timers.push(t);
  }

  /** Empties what outlived the trash retention, prunes versions past their limits, drops stale uploads. */
  async run(): Promise<{ purged: number; versions: number; uploads: number }> {
    const { trashKeepDays } = await this.items.settings.get();
    const { rows } = await this.db.query<{ kind: 'file' | 'folder'; id: string }>(
      `SELECT 'file' AS kind, id FROM files WHERE trash_root = id AND trashed_at < now() - make_interval(days => $1)
       UNION ALL SELECT 'folder', id FROM folders WHERE trash_root = id AND trashed_at < now() - make_interval(days => $1)`,
      [trashKeepDays],
    );
    await this.items.purgeRoots(rows, 'system');
    const versions = await this.db.tx((c) => this.content.prune(c));
    const uploads = await this.content.dropExpiredUploads();
    return { purged: rows.length, versions, uploads };
  }
}

import { Inject, Injectable } from '@nestjs/common';
import {
  type AuthUser,
  type Card,
  type CardProvider,
  Db,
  Fga,
  ForbiddenRefError,
  MissingRefError,
  parseUrn,
  TUNAKO_CONFIG,
  type TunakoConfig,
} from '@tunako/nest';
import { UUID } from './model';

const size = (bytes: number) =>
  bytes < 1024
    ? `${bytes} o`
    : bytes < 1024 ** 2
      ? `${(bytes / 1024).toFixed(0)} Ko`
      : `${(bytes / 1024 ** 2).toFixed(1)} Mo`;

/**
 * Cards for `drive:file` and `drive:folder`. Built by the kit module, so it only injects kit providers. OpenFGA
 * answers FIRST: a person who may not view the item gets a restricted card (no name, no preview) whether it exists
 * or not. An admin may view anything, so an admin asking for an unknown id is the one who learns it is missing.
 */
@Injectable()
export class DriveCards implements CardProvider {
  constructor(
    private readonly db: Db,
    private readonly fga: Fga,
    @Inject(TUNAKO_CONFIG) private readonly cfg: TunakoConfig,
  ) {}

  private async mayView(user: AuthUser, type: string, id: string): Promise<boolean> {
    const u = `user:${user.id}`;
    return (
      (await this.fga.check(u, 'viewer', `${type}:${id}`)) ||
      (await this.fga.check(u, 'admin', `organization:${this.cfg.org}`))
    );
  }

  async describe(urn: string, user: AuthUser): Promise<Card> {
    const p = parseUrn(urn);
    if (!p || (p.type !== 'file' && p.type !== 'folder')) throw new MissingRefError();
    if (!(await this.mayView(user, p.type, p.id))) throw new ForbiddenRefError();
    if (!UUID.test(p.id)) throw new MissingRefError();
    const url = `${this.cfg.appUrls.drive}/r/${urn}`;
    if (p.type === 'folder') {
      const { rows } = await this.db.query<{
        name: string;
        trashed_at: Date | null;
        space_kind: string | null;
      }>('SELECT name, trashed_at, space_kind FROM folders WHERE id = $1', [p.id]);
      if (!rows[0]) throw new MissingRefError();
      return {
        urn,
        app: 'drive',
        type: 'folder',
        title: rows[0].name,
        url,
        subtitle: rows[0].space_kind ? 'Espace' : 'Dossier',
        state: rows[0].trashed_at ? 'trashed' : 'available',
      };
    }
    const { rows } = await this.db.query<{
      name: string;
      mime_type: string;
      size: string;
      trashed_at: Date | null;
      scan_status: string;
      text_content: string | null;
      ocr_text: string | null;
    }>(
      'SELECT name, mime_type, size, trashed_at, scan_status, text_content, ocr_text FROM files WHERE id = $1',
      [p.id],
    );
    const f = rows[0];
    if (!f) throw new MissingRefError();
    return {
      urn,
      app: 'drive',
      type: 'file',
      title: f.name,
      url,
      subtitle: `${f.mime_type}, ${size(Number(f.size))}`,
      // "trashed" is what other apps turn into "file deleted" with a restore link.
      state: f.trashed_at ? 'trashed' : f.scan_status === 'infected' ? 'quarantined' : 'available',
      ...(f.trashed_at || f.scan_status === 'infected'
        ? {}
        : { preview: (f.text_content ?? f.ocr_text ?? '').slice(0, 280) }),
    };
  }
}

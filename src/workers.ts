import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { Db, Outbox } from '@tunako/nest';
import { DRIVE_CONFIG, type DriveConfig } from './config';
import { Content } from './content';
import { Items } from './items';
import { Jobs } from './jobs';
import type { FileRow, FolderRow } from './model';
import { OcrUnavailable, readText } from './ocr';
import { ownerTuple } from './rights';
import { clamScan } from './scan';
import { Storage } from './storage';

/** What the background jobs do: scan, OCR, delete objects, hand over what a leaver owned. */
@Injectable()
export class Workers implements OnModuleInit {
  private readonly log = new Logger('Workers');

  constructor(
    private readonly jobs: Jobs,
    private readonly db: Db,
    private readonly items: Items,
    private readonly content: Content,
    private readonly storage: Storage,
    private readonly outbox: Outbox,
    @Inject(DRIVE_CONFIG) private readonly cfg: DriveConfig,
  ) {}

  onModuleInit(): void {
    this.jobs.register('scan', (p) => this.scan(p.fileId as string));
    this.jobs.register('ocr', (p) => this.ocr(p.fileId as string));
    this.jobs.register('purge-objects', (p) => this.purgeObjects(p.keys as string[]));
    this.jobs.register('transfer-ownership', (p) => this.transfer(p as unknown as Transfer));
  }

  private async liveFile(id: string): Promise<FileRow | undefined> {
    return (await this.db.query<FileRow>('SELECT * FROM files WHERE id = $1', [id])).rows[0];
  }

  /** Asks clamd. Without clamd nothing is queued (the file is `skipped`), so reaching here means there is one. */
  async scan(fileId: string): Promise<void> {
    const file = await this.liveFile(fileId);
    const clamd = this.cfg.clamd;
    if (!file || file.scan_released || file.scan_status !== 'pending' || !clamd) return;
    const v = await this.content.latestVersion(file);
    try {
      const { body } = await this.storage.get(v.storage_key);
      const verdict = await clamScan(clamd.host, clamd.port, body);
      if (!verdict.infected) {
        await this.db.query(
          "UPDATE files SET scan_status = 'clean' WHERE id = $1 AND scan_status = 'pending'",
          [fileId],
        );
        return;
      }
      await this.db.tx(async (c) => {
        await c.query("UPDATE files SET scan_status = 'infected' WHERE id = $1", [fileId]);
        await this.outbox.add(
          c,
          'app.tunako.drive.file.quarantined',
          this.items.urn('file', fileId),
          {
            fileUrn: this.items.urn('file', fileId),
            name: file.name,
            ownerId: file.owner_id,
            signature: verdict.signature ?? 'unknown',
            refs: [],
          },
          'system',
        );
      });
    } catch (err) {
      await this.db.query(
        "UPDATE files SET scan_status = 'failed' WHERE id = $1 AND scan_status = 'pending'",
        [fileId],
      );
      throw err;
    }
  }

  async ocr(fileId: string): Promise<void> {
    const file = await this.liveFile(fileId);
    if (file?.ocr_status !== 'pending') return;
    const v = await this.content.latestVersion(file);
    try {
      const { body } = await this.storage.get(v.storage_key);
      const text = await readText(body, file.mime_type, {
        ocrUrl: this.cfg.ocrUrl,
        tesseractBin: this.cfg.tesseractBin,
        langs: this.cfg.ocrLangs,
      });
      await this.db.tx(async (c) => {
        // The file may have got a newer version while this ran: only the latest one's text counts.
        const done = await c.query(
          "UPDATE files SET ocr_text = $2, ocr_status = 'done' WHERE id = $1 AND version = $3 AND ocr_status = 'pending'",
          [fileId, text.slice(0, 1_000_000), file.version],
        );
        if (!done.rowCount) return;
        await this.outbox.add(
          c,
          'app.tunako.drive.file.text.extracted',
          this.items.urn('file', fileId),
          {
            fileUrn: this.items.urn('file', fileId),
            source: 'ocr',
            textContent: [...text].slice(0, 4096).join(''),
            refs: [],
          },
          'system',
        );
      });
    } catch (err) {
      if (err instanceof OcrUnavailable) {
        this.log.warn(`${file.name}: ${err.message}`);
        await this.db.query("UPDATE files SET ocr_status = 'none' WHERE id = $1 AND ocr_status = 'pending'", [
          fileId,
        ]);
        return;
      }
      await this.db.query("UPDATE files SET ocr_status = 'failed' WHERE id = $1 AND ocr_status = 'pending'", [
        fileId,
      ]);
      throw err;
    }
  }

  /** The keys are removed from the bucket; being versioned, the bytes stay recoverable for the backups. */
  async purgeObjects(keys: string[]): Promise<void> {
    for (const key of keys) await this.storage.remove(key);
  }

  /** A leaver's personal space and everything they own go to their successor (ownership, not just access). */
  async transfer(t: Transfer): Promise<void> {
    const folders = (
      await this.db.query<FolderRow>('SELECT * FROM folders WHERE owner_id = $1', [t.fromUserId])
    ).rows;
    const files = (await this.db.query<FileRow>('SELECT * FROM files WHERE owner_id = $1', [t.fromUserId]))
      .rows;
    await this.db.tx(async (c) => {
      // The successor may have a personal space of their own: the leaver's keeps its own name.
      await c.query(
        "UPDATE folders SET name = 'Espace de ' || $1 WHERE space_kind = 'personal' AND personal_for = $1",
        [t.fromUserId],
      );
      await c.query('UPDATE folders SET owner_id = $2 WHERE owner_id = $1', [t.fromUserId, t.toUserId]);
      await c.query('UPDATE files SET owner_id = $2 WHERE owner_id = $1', [t.fromUserId, t.toUserId]);
    });
    const del = [
      ...folders.map((f) => ownerTuple('folder', f.id, t.fromUserId)),
      ...files.map((f) => ownerTuple('file', f.id, t.fromUserId)),
    ];
    const add = [
      ...folders.map((f) => ownerTuple('folder', f.id, t.toUserId)),
      ...files.map((f) => ownerTuple('file', f.id, t.toUserId)),
    ];
    // Write first, then delete: the item is never without an owner.
    await this.items.rights.write(add);
    await this.items.rights.delete(del);
    const personal = folders.find((f) => f.space_kind === 'personal' && f.parent_id === null);
    await this.db.tx(async (c) => {
      await this.outbox.add(
        c,
        'app.tunako.drive.lifecycle.reported',
        t.employeeUrn,
        {
          employeeUrn: t.employeeUrn,
          phase: 'departure',
          status: 'done',
          reason: null,
          urns: personal ? { personalSpace: this.items.urn('folder', personal.id) } : {},
          refs: [],
        },
        'system',
      );
    });
  }
}

export interface Transfer {
  employeeUrn: string;
  fromUserId: string;
  toUserId: string;
}

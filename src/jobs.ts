import { Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { Db } from '@tunako/nest';
import type { PoolClient } from 'pg';
import { DRIVE_CONFIG, type DriveConfig } from './config';

type Handler = (payload: Record<string, unknown>) => Promise<void>;

const MAX_ATTEMPTS = 5;
const CLAIM_SECONDS = 300;

/**
 * Background work (scan, OCR, deleting objects, restores, ownership transfers) as rows in `jobs`,
 * claimed with `FOR UPDATE SKIP LOCKED`: any number of API or worker processes can run the loop and a job
 * is handled by one at a time. A failing job is retried with a growing delay, then kept with its error.
 */
@Injectable()
export class Jobs implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('Jobs');
  private readonly handlers = new Map<string, Handler>();
  private timer?: NodeJS.Timeout;
  private stopped = false;

  constructor(
    private readonly db: Db,
    @Inject(DRIVE_CONFIG) private readonly cfg: DriveConfig,
  ) {}

  register(kind: string, handler: Handler): void {
    this.handlers.set(kind, handler);
  }

  /** Queues a job; with `client` it commits or rolls back with the caller's transaction. */
  async enqueue(kind: string, payload: Record<string, unknown>, client?: PoolClient, runAt?: Date) {
    const sql = 'INSERT INTO jobs (kind, payload, run_at) VALUES ($1, $2, COALESCE($3, now()))';
    const args = [kind, JSON.stringify(payload), runAt ?? null];
    if (client) await client.query(sql, args);
    else await this.db.query(sql, args);
  }

  onModuleInit(): void {
    if (this.cfg.background) this.loop();
  }

  onModuleDestroy(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
  }

  private loop(): void {
    const tick = async () => {
      try {
        while (await this.runOne()) {
          if (this.stopped) return;
        }
      } catch (err) {
        if (!this.stopped) this.log.error(`job loop: ${(err as Error).message}`);
      }
      if (!this.stopped) this.timer = setTimeout(tick, this.cfg.jobsPollMs);
    };
    this.timer = setTimeout(tick, this.cfg.jobsPollMs);
  }

  /** Handles one due job. False when there was none. */
  async runOne(): Promise<boolean> {
    await this.db.ready();
    const { rows } = await this.db.query<{
      id: string;
      kind: string;
      payload: Record<string, unknown>;
      attempts: number;
    }>(
      `UPDATE jobs SET attempts = attempts + 1, run_at = now() + make_interval(secs => $1)
       WHERE id = (SELECT id FROM jobs WHERE done_at IS NULL AND run_at <= now() ORDER BY run_at, id
                   FOR UPDATE SKIP LOCKED LIMIT 1)
       RETURNING id, kind, payload, attempts`,
      [CLAIM_SECONDS],
    );
    const job = rows[0];
    if (!job) return false;
    const handler = this.handlers.get(job.kind);
    try {
      if (!handler) throw new Error(`no handler for ${job.kind}`);
      await handler(job.payload);
      await this.db.query('UPDATE jobs SET done_at = now(), error = NULL WHERE id = $1', [job.id]);
    } catch (err) {
      const message = (err as Error).message;
      this.log.warn(`job ${job.kind} #${job.id} failed (attempt ${job.attempts}): ${message}`);
      if (job.attempts >= MAX_ATTEMPTS) {
        await this.db.query('UPDATE jobs SET done_at = now(), error = $2 WHERE id = $1', [job.id, message]);
      } else {
        await this.db.query(
          'UPDATE jobs SET run_at = now() + make_interval(secs => $2), error = $3 WHERE id = $1',
          [job.id, 2 ** job.attempts, message],
        );
      }
    }
    return true;
  }

  /** Waits until every job queued so far is done (tests, restores that wait for their own jobs). */
  async drain(timeoutMs = 20_000): Promise<void> {
    const end = Date.now() + timeoutMs;
    for (;;) {
      const { rows } = await this.db.query<{ n: string }>(
        'SELECT count(*) AS n FROM jobs WHERE done_at IS NULL AND attempts < $1',
        [MAX_ATTEMPTS],
      );
      if (Number(rows[0].n) === 0) return;
      if (Date.now() > end) {
        const { rows: failing } = await this.db.query<{ kind: string; error: string | null }>(
          'SELECT kind, error FROM jobs WHERE done_at IS NULL LIMIT 3',
        );
        throw new Error(`jobs did not drain: ${JSON.stringify(failing)}`);
      }
      await new Promise((r) => setTimeout(r, 50));
    }
  }
}

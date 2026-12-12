import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { OpenFgaClient } from '@openfga/sdk';
import {
  buildEvent,
  type EventType,
  Fga,
  Nats,
  subjectForType,
  TUNAKO_CONFIG,
  type TunakoConfig,
  TunakoModule,
  type Tuple,
} from '@tunako/nest';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import pg from 'pg';
import { DriveCards } from '../src/cards';
import type { DriveConfig } from '../src/config';
import { DriveModule } from '../src/drive.module';
import { Jobs } from '../src/jobs';
import { LIFECYCLE_DURABLE, Lifecycle } from '../src/lifecycle';

// Real Postgres, NATS JetStream and OpenFGA (`npm run stack:services` of the platform) and the SeaweedFS S3
// gateway of compose.dev.yaml. A test owns a database, a stream and an OpenFGA store, thrown away at the end.
// The bucket is shared: object keys are random UUIDs, so tests never meet.
const ADMIN_URL = process.env.TEST_ADMIN_DATABASE_URL ?? 'postgres://postgres@127.0.0.1:5132/postgres';
const FGA_URL = process.env.TEST_OPENFGA_URL ?? 'http://127.0.0.1:5180';
const PLATFORM = process.env.PLATFORM_DIR ?? join(__dirname, '../../platform');
const MODEL = JSON.parse(readFileSync(join(PLATFORM, 'stack/openfga/model.json'), 'utf8'), (_k, v) =>
  v === null ? undefined : v,
);

export const waitFor = async (cond: () => Promise<boolean> | boolean, ms = 15_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('waitFor timed out');
};

export type TestDrive = Awaited<ReturnType<typeof startDrive>>;

export interface Reply<T = unknown> {
  status: number;
  body: T;
  headers: Headers;
}

export async function startDrive(config: Partial<DriveConfig> = {}) {
  const id = randomBytes(4).toString('hex');
  const dbName = `drive_test_${id}`;
  const storeName = `drive-test-${id}`;

  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${dbName}`);
  await admin.end();

  const storeId = (await new OpenFgaClient({ apiUrl: FGA_URL }).createStore({ name: storeName })).id;
  await new OpenFgaClient({ apiUrl: FGA_URL, storeId }).writeAuthorizationModel(MODEL);

  // Tunako ID stand-in: a JWKS endpoint and a key to sign tokens with.
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
  const jwks: Server = createServer((_req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ keys: [jwk] }));
  });
  await new Promise<void>((r) => jwks.listen(0, '127.0.0.1', r));

  const module = await Test.createTestingModule({
    imports: [
      TunakoModule.forRoot({
        app: 'drive',
        migrationsDir: join(__dirname, '..', 'migrations'),
        cards: DriveCards,
        config: {
          databaseUrl: ADMIN_URL.replace(/\/postgres$/, `/${dbName}`),
          natsStream: `TEST_${id}`,
          natsSubjectPrefix: `tunakotest${id}`,
          openfgaUrl: FGA_URL,
          openfgaStoreName: storeName,
          oidcJwksUrl: `http://127.0.0.1:${(jwks.address() as AddressInfo).port}/jwks`,
          relay: false,
          enabledApps: ['id', 'drive'],
        },
      }),
      DriveModule.register({
        s3: {
          endpoint: 'http://127.0.0.1:5133',
          region: 'us-east-1',
          bucket: 'tunako-drive-test',
          accessKey: process.env.S3_ACCESS_KEY ?? '',
          secretKey: process.env.S3_SECRET_KEY ?? '',
        },
        background: true,
        jobsPollMs: 50,
        maintenanceMs: 0,
        backupEveryMs: 0,
        tesseractBin: 'tesseract',
        ...config,
      }),
    ],
  }).compile();
  const app: INestApplication = module.createNestApplication();
  app.setGlobalPrefix('api', { exclude: ['config.json'] });
  await app.listen(0, '127.0.0.1');
  const url = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;

  const cfg = app.get<TunakoConfig>(TUNAKO_CONFIG);
  const nats = app.get(Nats);
  const fga = app.get(Fga);
  const pool = new pg.Pool({ connectionString: cfg.databaseUrl, max: 2 });
  const tokens = new Map<string, string>();

  const sign = (userId: string, claims: Record<string, unknown> = {}) =>
    new SignJWT({ name: userId, org: 'acme', ...claims })
      .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
      .setIssuer(cfg.oidcIssuer)
      .setAudience(cfg.oidcResource)
      .setSubject(userId)
      .setExpirationTime('30m')
      .sign(privateKey);

  const token = async (userId: string) => {
    let t = tokens.get(userId);
    if (!t) {
      t = await sign(userId);
      tokens.set(userId, t);
    }
    return t;
  };

  async function call<T = unknown>(
    userId: string | null,
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ): Promise<Reply<T>> {
    const h: Record<string, string> = { ...headers };
    if (userId) h.Authorization = `Bearer ${await token(userId)}`;
    let payload: RequestInit['body'];
    if (body !== undefined) {
      if (body instanceof FormData || body instanceof Uint8Array || typeof body === 'string')
        payload = body as RequestInit['body'];
      else {
        payload = JSON.stringify(body);
        h['content-type'] = 'application/json';
      }
    }
    const res = await fetch(`${url}${path}`, { method, headers: h, body: payload });
    const type = res.headers.get('content-type') ?? '';
    const parsed = type.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer());
    return { status: res.status, body: parsed as T, headers: res.headers };
  }

  const outbox = async (type?: string) =>
    (
      await pool.query<{
        type: string;
        subject: string;
        envelope: { data: Record<string, unknown>; actor?: string };
      }>('SELECT type, subject, envelope FROM outbox WHERE ($1::text IS NULL OR type = $1) ORDER BY seq', [
        type ?? null,
      ])
    ).rows;

  return {
    app,
    url,
    cfg,
    nats,
    fga,
    pool,
    token,
    call,
    outbox,
    jobs: app.get(Jobs),
    lifecycle: app.get(Lifecycle),
    /** From now on `userId` signs in with a token of this kind and these app roles (an ID service account: `service`). */
    async signInAs(userId: string, claims: { kind?: string; app_roles?: string[] }) {
      tokens.set(userId, await sign(userId, claims));
    },
    get: <T = unknown>(u: string | null, p: string, headers: Record<string, string> = {}) =>
      call<T>(u, 'GET', p, undefined, headers),
    post: <T = unknown>(u: string | null, p: string, b?: unknown) => call<T>(u, 'POST', p, b ?? {}),
    put: <T = unknown>(u: string | null, p: string, b?: unknown) => call<T>(u, 'PUT', p, b ?? {}),
    patch: <T = unknown>(u: string | null, p: string, b?: unknown) => call<T>(u, 'PATCH', p, b ?? {}),
    del: <T = unknown>(u: string | null, p: string) => call<T>(u, 'DELETE', p),
    /** Writes OpenFGA tuples (what ID and People write in production). */
    grant: (t: Tuple[]) => fga.write(t),
    /** Publishes an event the way another app's outbox relay would, and waits until Drive has handled it. */
    async publish<T extends EventType>(type: T, subject: string, data: never, actor = 'system') {
      const event = buildEvent({ org: 'acme', app: type.split('.')[2], type, subject, actor, data });
      const { js, jsm } = await nats.ready();
      const ack = await js.publish(subjectForType(type, cfg.natsSubjectPrefix), JSON.stringify(event), {
        msgID: event.id,
      });
      await waitFor(async () => {
        const info = await jsm.consumers.info(cfg.natsStream, LIFECYCLE_DURABLE);
        return info.delivered.stream_seq >= ack.seq && info.num_pending === 0 && info.num_ack_pending === 0;
      });
      return event;
    },
    /** A member of the organization, and optionally an admin. */
    async member(userId: string, opts: { admin?: boolean; hr?: boolean } = {}) {
      const t: Tuple[] = [{ user: `user:${userId}`, relation: 'member', object: 'organization:acme' }];
      if (opts.admin) t.push({ user: `user:${userId}`, relation: 'admin', object: 'organization:acme' });
      if (opts.hr) t.push({ user: `user:${userId}`, relation: 'hr', object: 'organization:acme' });
      await fga.write(t);
    },
    /** What a new account gets: a personal space (as `app.tunako.id.user.created` does). Returns the space id. */
    async account(userId: string) {
      await this.member(userId);
      await app.get(Lifecycle).userCreated({ userId, name: userId });
      const spaces = await call<Array<{ id: string; spaceKind: string }>>(userId, 'GET', '/api/spaces');
      return (spaces.body.find((s) => s.spaceKind === 'personal') as { id: string }).id;
    },
    async stop() {
      await app.close();
      await new Promise((r) => jwks.close(r));
      await pool.end();
      await new OpenFgaClient({ apiUrl: FGA_URL, storeId }).deleteStore();
      const a = new pg.Client({ connectionString: ADMIN_URL });
      await a.connect();
      await a.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await a.end();
    },
  };
}

/** A multipart form with the text fields first (Drive needs them before the file). */
export function form(
  fields: Record<string, string>,
  file: { name: string; data: Uint8Array | string; type?: string },
): FormData {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.append(k, v);
  f.append(
    'file',
    new Blob([file.data as unknown as ConstructorParameters<typeof Blob>[0][number]], {
      type: file.type ?? 'application/octet-stream',
    }),
    file.name,
  );
  return f;
}

export const text = (r: Reply) => (r.body as Buffer).toString('utf8');
export const raw = (r: Reply) => r.body as Buffer;

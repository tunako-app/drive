import { createHash } from 'node:crypto';
import { Db } from '@tunako/nest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Content } from '../src/content';
import { form, raw, startDrive, type TestDrive, text } from './helpers';

interface File {
  id: string;
  urn: string;
  size: number;
  version: number;
  ownerId: string;
}
interface Lock {
  id: string;
  fileId: string;
  version: number;
  holderUrn: string;
  reason: string;
  readOnly: boolean;
  sha256: string | null;
  createdBy: string;
}
interface Version {
  version: number;
  label: string | null;
  createdBy: string;
}

let d: TestDrive;
let space: string; // alice's personal space

const SIGN = 'urn:tunako:acme:sign:signrequest:';
const ACT_AS = { 'X-Tunako-Act-As': 'alice' };

beforeAll(async () => {
  d = await startDrive();
  space = await d.account('alice');
  await d.account('bob');
  await d.member('root', { admin: true });
  // ID service accounts: Sign may act for a person, `plain-svc` holds no role, `person-with-role` is no service.
  await d.signInAs('sign-svc', { kind: 'service', app_roles: ['drive:act-as'] });
  await d.signInAs('docs-svc', { kind: 'service', app_roles: ['drive:act-as'] });
  await d.signInAs('plain-svc', { kind: 'service', app_roles: [] });
  await d.signInAs('person-with-role', { app_roles: ['drive:act-as'] });
});
afterAll(() => d.stop());

const upload = async (name: string, data: string, as = 'alice') =>
  (await d.call<File>(as, 'POST', '/api/files/upload', form({ folderId: space }, { name, data }))).body;
const addVersion = (id: string, data: string, as = 'alice', query = '', headers = {}) =>
  d.call<File>(as, 'POST', `/api/files/${id}/versions${query}`, form({}, { name: 'f.txt', data }), headers);
const versions = async (id: string) =>
  (await d.get<Version[]>('alice', `/api/files/${id}/versions`)).body.map((v) => v.version);
const lock = (id: string, body: object, as = 'alice', headers = {}) =>
  d.call<Lock>(as, 'POST', `/api/files/${id}/locks`, body, headers);
const req = (n: string) => `${SIGN}${n}`;
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const activity = async (id: string) =>
  (
    await d.get<{
      items: Array<{ action: string; actorId: string | null; detail: Record<string, unknown> }>;
    }>('alice', `/api/files/${id}/activity`)
  ).body.items;

describe('commenter', () => {
  it('reads and comments, changes nothing, and the relation is the one of the model', async () => {
    const f = await upload('c.txt', 'one');
    expect(
      (await d.post('alice', `/api/files/${f.id}/shares`, { userId: 'bob', role: 'commenter' })).status,
    ).toBe(204);
    const shares = await d.get<Array<{ id: string; role: string }>>('alice', `/api/files/${f.id}/shares`);
    expect(shares.body.find((s) => s.id === 'bob')?.role).toBe('commenter');
    // viewer includes it, can_comment is true, can_edit is not
    expect((await d.get('bob', `/api/files/${f.id}`)).status).toBe(200);
    expect(await d.fga.check('user:bob', 'can_comment', `file:${f.id}`)).toBe(true);
    expect(await d.fga.check('user:bob', 'can_edit', `file:${f.id}`)).toBe(false);
    expect((await addVersion(f.id, 'two', 'bob')).status).toBe(403);
    expect(
      (await lock(f.id, { version: 1, holderUrn: req('a'), reason: 'signature-pending' }, 'bob')).status,
    ).toBe(403);
    expect((await d.patch('bob', `/api/files/${f.id}`, { name: 'x.txt' })).status).toBe(403);
  });

  it('is a role of a team and of a folder too, and sharing again changes the level', async () => {
    await d.grant([{ user: 'user:bob', relation: 'member', object: 'team:eng' }]);
    const folder = (await d.post<{ id: string }>('alice', '/api/folders', { name: 'docs', parentId: space }))
      .body;
    expect(
      (await d.post('alice', `/api/folders/${folder.id}/shares`, { teamId: 'eng', role: 'commenter' }))
        .status,
    ).toBe(204);
    const inside = (
      await d.call<File>(
        'alice',
        'POST',
        '/api/files/upload',
        form({ folderId: folder.id }, { name: 'in.txt', data: 'x' }),
      )
    ).body;
    expect(await d.fga.check('user:bob', 'can_comment', `file:${inside.id}`)).toBe(true);
    expect((await d.get('bob', `/api/files/${inside.id}`)).status).toBe(200);
    expect((await addVersion(inside.id, 'y', 'bob')).status).toBe(403);
    // commenter -> editor: the old tuple is gone, the new one stands
    await d.post('alice', `/api/folders/${folder.id}/shares`, { teamId: 'eng', role: 'editor' });
    expect((await addVersion(inside.id, 'y', 'bob')).status).toBe(201);
    expect(
      (await d.post('alice', `/api/folders/${folder.id}/shares`, { teamId: 'eng', role: 'nope' })).status,
    ).toBe(400);
  });
});

describe('shared with me', () => {
  it('says who shared, when, and the highest level the caller has', async () => {
    await d.account('carol');
    await d.grant([{ user: 'user:carol', relation: 'member', object: 'team:ops' }]);
    const f = await upload('s.txt', 'x');
    await d.post('alice', `/api/files/${f.id}/shares`, { userId: 'carol', role: 'commenter' });
    await d.post('alice', `/api/files/${f.id}/shares`, { teamId: 'ops', role: 'reader' });
    const mine = await d.get<
      Array<{ kind: string; file?: File; share?: { sharedBy: string; sharedAt: string; role: string } }>
    >('carol', '/api/shared-with-me');
    const item = mine.body.filter((i) => i.file?.id === f.id);
    expect(item).toHaveLength(1);
    expect(item[0].share).toMatchObject({ sharedBy: 'alice', role: 'commenter' });
    expect(Number.isNaN(Date.parse(item[0].share?.sharedAt ?? ''))).toBe(false);
    // the field exists only on this endpoint
    expect(
      ((await d.get<{ share?: unknown }>('carol', `/api/files/${f.id}`)).body as { share?: unknown }).share,
    ).toBeUndefined();
  });
});

describe('version locks', () => {
  it('freezes a version, answers its sha256, and is idempotent per holder and version', async () => {
    const f = await upload('l.txt', 'signed bytes');
    const made = await lock(f.id, { version: 1, holderUrn: req('1'), reason: 'signature-pending' });
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject({
      fileId: f.id,
      version: 1,
      holderUrn: req('1'),
      reason: 'signature-pending',
      readOnly: true,
      sha256: sha('signed bytes'),
      createdBy: 'alice',
    });
    const again = await lock(f.id, {
      version: 1,
      holderUrn: req('1'),
      reason: 'signed-evidence',
      readOnly: false,
    });
    expect(again.status).toBe(200);
    expect(again.body.id).toBe(made.body.id); // the first lock, unchanged
    expect(again.body.reason).toBe('signature-pending');
    expect((await lock(f.id, { version: 1, holderUrn: req('2'), reason: 'signed-evidence' })).status).toBe(
      201,
    );
    const list = await d.get<Lock[]>('alice', `/api/files/${f.id}/locks`);
    expect(list.body).toHaveLength(2);
    expect(list.body[0].holderUrn).toBe(req('2')); // newest first
    expect((await activity(f.id)).filter((a) => a.action === 'locked')).toHaveLength(2);
  });

  it('refuses what the contract refuses', async () => {
    const f = await upload('v.txt', 'x');
    const ok = { version: 1, holderUrn: req('v'), reason: 'signature-pending' };
    expect((await lock(f.id, { ...ok, version: 0 })).status).toBe(400);
    expect((await lock(f.id, { ...ok, holderUrn: 'urn:tunako:acme:drive:file:1' })).status).toBe(400);
    expect((await lock(f.id, { ...ok, holderUrn: 'urn:tunako:other:sign:signrequest:1' })).status).toBe(400);
    expect((await lock(f.id, { ...ok, reason: 'because' })).status).toBe(400);
    expect((await lock(f.id, { ...ok, extra: 1 })).status).toBe(400);
    expect((await lock(f.id, { ...ok, version: 9 })).status).toBe(404);
    expect((await lock('00000000-0000-4000-8000-000000000000', ok)).status).toBe(404);
    // a reader may list the locks but not freeze somebody else's file
    await d.post('alice', `/api/files/${f.id}/shares`, { userId: 'bob', role: 'reader' });
    expect((await lock(f.id, ok, 'bob')).status).toBe(403);
    expect((await d.get('bob', `/api/files/${f.id}/locks`)).status).toBe(200);
    // somebody with no right at all may not even list
    await d.account('dave');
    expect((await d.get('dave', `/api/files/${f.id}/locks`)).status).toBe(403);
    // a file in the trash takes no lock
    await d.del('alice', `/api/files/${f.id}`);
    expect((await lock(f.id, ok)).status).toBe(409);
  });

  it('a read only lock refuses every new version with 423 until released, a lock without readOnly does not', async () => {
    const f = await upload('ro.txt', 'v1');
    const l = (await lock(f.id, { version: 1, holderUrn: req('ro'), reason: 'signature-pending' })).body;
    expect((await addVersion(f.id, 'v2')).status).toBe(423);
    expect((await d.post('alice', `/api/files/${f.id}/versions/1/restore`)).status).toBe(423);
    const start = await d.post('alice', '/api/uploads', {
      name: 'ro.txt',
      size: 3,
      mimeType: 'text/plain',
      fileId: f.id,
    });
    expect(start.status).toBe(423);
    expect(await versions(f.id)).toEqual([1]);
    expect((await d.del('alice', `/api/files/${f.id}/locks/${l.id}`)).status).toBe(204);
    expect((await addVersion(f.id, 'v2')).status).toBe(201);
    const open = (
      await lock(f.id, { version: 2, holderUrn: req('rw'), reason: 'signed-evidence', readOnly: false })
    ).body;
    expect(open.readOnly).toBe(false);
    expect((await addVersion(f.id, 'v3')).status).toBe(201);
  });

  it('is released by its holder or an admin only, and releasing twice is fine', async () => {
    const f = await upload('rel.txt', 'x');
    // Sign takes the lock for alice: the holder is Sign's account, not alice.
    const l = (
      await lock(f.id, { version: 1, holderUrn: req('rel'), reason: 'signature-pending' }, 'sign-svc', ACT_AS)
    ).body;
    expect(l.createdBy).toBe('alice');
    expect((await d.del('alice', `/api/files/${f.id}/locks/${l.id}`)).status).toBe(403);
    expect((await d.del('bob', `/api/files/${f.id}/locks/${l.id}`)).status).toBe(403);
    expect(
      (await d.call('docs-svc', 'DELETE', `/api/files/${f.id}/locks/${l.id}`, undefined, ACT_AS)).status,
    ).toBe(403);
    expect((await d.get<Lock[]>('alice', `/api/files/${f.id}/locks`)).body).toHaveLength(1);
    expect(
      (await d.call('sign-svc', 'DELETE', `/api/files/${f.id}/locks/${l.id}`, undefined, ACT_AS)).status,
    ).toBe(204);
    expect(
      (await d.call('sign-svc', 'DELETE', `/api/files/${f.id}/locks/${l.id}`, undefined, ACT_AS)).status,
    ).toBe(204);
    expect((await d.del('alice', `/api/files/${f.id}/locks/not-a-uuid`)).status).toBe(204);
    // an admin releases any lock, and it is logged
    const again = (
      await lock(f.id, { version: 1, holderUrn: req('rel2'), reason: 'signed-evidence' }, 'sign-svc', ACT_AS)
    ).body;
    expect((await d.del('root', `/api/files/${f.id}/locks/${again.id}`)).status).toBe(204);
    const log = (await activity(f.id)).filter((a) => a.action === 'unlocked');
    expect(log[0].detail).toMatchObject({ holderUrn: req('rel2'), byAdmin: 'root' });
    expect(log[1].detail.byAdmin).toBeUndefined();
  });

  it('keeps a locked version out of the retention and out of the versions cap', async () => {
    const root = (await d.get<Record<string, unknown>>('root', '/api/settings')).body;
    await d.put('root', '/api/settings', { ...root, versionsMax: 2 });
    const f = await upload('keep.txt', '1');
    await lock(f.id, { version: 1, holderUrn: req('keep'), reason: 'signed-evidence', readOnly: false });
    for (const n of [2, 3, 4, 5]) await addVersion(f.id, String(n));
    // 2 unlocked versions are kept besides the locked one, which does not count
    expect(await versions(f.id)).toEqual([5, 4, 1]);
    // the age rule spares it too
    await d.pool.query(
      "UPDATE file_versions SET created_at = now() - interval '10 years' WHERE file_id = $1",
      [f.id],
    );
    await d.app.get(Db).tx((c) => d.app.get(Content).prune(c, f.id));
    expect(await versions(f.id)).toEqual([5, 1]);
    // and the bytes are still there
    expect(text(await d.get('alice', `/api/files/${f.id}/versions/1/download`))).toBe('1');
    await d.put('root', '/api/settings', root);
  });

  it('trashing a file with a lock needs confirmLocked, and the trash never erases it while it stands', async () => {
    const f = await upload('signed.txt', 'proof');
    const l = (await lock(f.id, { version: 1, holderUrn: req('t'), reason: 'signed-evidence' })).body;
    const refused = await d.del<{ code: string; locks: Lock[] }>('alice', `/api/files/${f.id}`);
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('locked-versions');
    expect(refused.body.locks.map((x) => x.id)).toEqual([l.id]);
    expect((await d.get<File>('alice', `/api/files/${f.id}`)).status).toBe(200);
    expect((await d.del('alice', `/api/files/${f.id}?confirmLocked=false`)).status).toBe(409);
    expect((await d.del('alice', `/api/files/${f.id}?confirmLocked=true`)).status).toBe(204);
    expect((await d.get('alice', `/api/files/${f.id}`)).status).toBe(404);
    // one purge is refused, emptying the trash leaves it in place
    const purge = await d.del<{ code: string }>('alice', `/api/trash/${f.id}`);
    expect(purge.status).toBe(409);
    expect(purge.body.code).toBe('locked-versions');
    expect((await d.del('alice', '/api/trash')).status).toBe(204);
    const trash = await d.get<Array<{ id: string }>>('alice', '/api/trash');
    expect(trash.body.map((t) => t.id)).toContain(f.id);
    expect((await d.post('alice', `/api/files/${f.id}/restore`)).status).toBe(200);
    // a file in a trashed folder is protected the same way
    const folder = (await d.post<{ id: string }>('alice', '/api/folders', { name: 'bin', parentId: space }))
      .body;
    await d.post('alice', `/api/files/${f.id}/move`, { folderId: folder.id });
    await d.del('alice', `/api/folders/${folder.id}`);
    expect((await d.del('alice', `/api/trash/${folder.id}`)).status).toBe(409);
    await d.del('alice', '/api/trash');
    expect((await d.get<Array<{ id: string }>>('alice', '/api/trash')).body.map((t) => t.id)).toContain(
      folder.id,
    );
    // released, it goes
    await d.del('root', `/api/files/${f.id}/locks/${l.id}`);
    expect((await d.del('alice', '/api/trash')).status).toBe(204);
    expect((await d.get<Array<{ id: string }>>('alice', '/api/trash')).body.map((t) => t.id)).not.toContain(
      folder.id,
    );
  });

  it('answers 409 for a second holder once the folder is archived and the version is signed evidence', async () => {
    const folder = (
      await d.post<{ id: string }>('alice', '/api/folders', { name: 'archive', parentId: space })
    ).body;
    const f = (
      await d.call<File>(
        'alice',
        'POST',
        '/api/files/upload',
        form({ folderId: folder.id }, { name: 'a.txt', data: 'a' }),
      )
    ).body;
    await lock(f.id, { version: 1, holderUrn: req('a'), reason: 'signed-evidence' });
    expect((await lock(f.id, { version: 1, holderUrn: req('b'), reason: 'signature-pending' })).status).toBe(
      201,
    );
    await d.post('alice', `/api/folders/${folder.id}/archive`);
    expect((await lock(f.id, { version: 1, holderUrn: req('c'), reason: 'signature-pending' })).status).toBe(
      409,
    );
    expect((await lock(f.id, { version: 1, holderUrn: req('a'), reason: 'signed-evidence' })).status).toBe(
      200,
    );
  });
});

describe('coalesceSeconds', () => {
  const body = async (id: string, v?: number) =>
    text(await d.get('alice', `/api/files/${id}${v ? `/versions/${v}` : ''}/download`));

  it('replaces the latest version of the same author inside the window, without a new version or event', async () => {
    const f = await upload('auto.txt', 'draft 1');
    const events = (await d.outbox('app.tunako.drive.file.version.added')).length;
    const old = (await d.pool.query('SELECT storage_key FROM file_versions WHERE file_id = $1', [f.id]))
      .rows[0].storage_key;
    const saved = await addVersion(f.id, 'draft 22', 'alice', '?coalesceSeconds=300');
    expect(saved.status).toBe(201);
    expect(saved.body).toMatchObject({ version: 1, size: 8 });
    expect(await versions(f.id)).toEqual([1]);
    expect(await body(f.id)).toBe('draft 22');
    expect((await d.outbox('app.tunako.drive.file.version.added')).length).toBe(events);
    // the replaced bytes are queued for deletion
    const jobs = await d.pool.query("SELECT payload FROM jobs WHERE kind = 'purge-objects'");
    expect(jobs.rows.some((j) => j.payload.keys.includes(old))).toBe(true);
  });

  it('counts the person a service account acts for as the author', async () => {
    const f = await upload('auto4.txt', 'a');
    const saved = await addVersion(f.id, 'b', 'docs-svc', '?coalesceSeconds=300', ACT_AS);
    expect(saved.body.version).toBe(1);
    expect(await versions(f.id)).toEqual([1]);
  });

  it('adds a version when the author, the label, a lock, the window or the parameter says so', async () => {
    const f = await upload('auto2.txt', 'a');
    // another person
    await d.post('alice', `/api/files/${f.id}/shares`, { userId: 'bob', role: 'editor' });
    expect((await addVersion(f.id, 'b', 'bob', '?coalesceSeconds=300')).body.version).toBe(2);
    expect((await addVersion(f.id, 'a2', 'alice', '?coalesceSeconds=300')).body.version).toBe(3);
    expect((await addVersion(f.id, 'a3', 'alice', '?coalesceSeconds=300')).body.version).toBe(3);
    // 0 and no parameter always add
    expect((await addVersion(f.id, 'a4', 'alice', '?coalesceSeconds=0')).body.version).toBe(4);
    expect((await addVersion(f.id, 'a5')).body.version).toBe(5);
    // a label keeps it
    await d.patch('alice', `/api/files/${f.id}/versions/5`, { label: 'final' });
    expect((await addVersion(f.id, 'a6', 'alice', '?coalesceSeconds=300')).body.version).toBe(6);
    // so does a lock, even one that lets new versions in
    await lock(f.id, { version: 6, holderUrn: req('co'), reason: 'signed-evidence', readOnly: false });
    expect((await addVersion(f.id, 'a7', 'alice', '?coalesceSeconds=300')).body.version).toBe(7);
    // and a latest version older than the window
    await d.pool.query(
      "UPDATE file_versions SET created_at = now() - interval '10 minutes' WHERE file_id = $1 AND version = 7",
      [f.id],
    );
    expect((await addVersion(f.id, 'a8', 'alice', '?coalesceSeconds=300')).body.version).toBe(8);
    expect(await versions(f.id)).toEqual([8, 7, 6, 5, 4, 3, 2, 1]);
    // a read only lock still wins
    await lock(f.id, { version: 8, holderUrn: req('co2'), reason: 'signature-pending' });
    expect((await addVersion(f.id, 'a9', 'alice', '?coalesceSeconds=300')).status).toBe(423);
  });

  it('refuses a value outside 0..3600', async () => {
    const f = await upload('auto3.txt', 'a');
    for (const bad of ['-1', '3601', '1.5', 'abc'])
      expect((await addVersion(f.id, 'x', 'alice', `?coalesceSeconds=${bad}`)).status).toBe(400);
    expect(await versions(f.id)).toEqual([1]);
  });
});

describe('X-Tunako-Act-As', () => {
  it('lets a service account with drive:act-as work with the rights of the user, and writes both in the trail', async () => {
    const f = await upload('docs.txt', 'one');
    // without the header the service account has no right of its own
    expect((await d.get('docs-svc', `/api/files/${f.id}`)).status).toBe(403);
    expect((await d.get<File>('docs-svc', `/api/files/${f.id}`, ACT_AS)).status).toBe(200);
    // a WOPI save: the person is the author of the version
    const saved = await addVersion(f.id, 'two', 'docs-svc', '', ACT_AS);
    expect(saved.status).toBe(201);
    const list = (await d.get<Version[]>('alice', `/api/files/${f.id}/versions`)).body;
    expect(list[0]).toMatchObject({ version: 2, createdBy: 'alice' });
    const added = (await d.outbox('app.tunako.drive.file.version.added')).find(
      (e) => e.subject === saved.body.urn,
    );
    expect(added).toBeDefined();
    expect((added as NonNullable<typeof added>).envelope).toMatchObject({ tunakoactor: 'alice' });
    const trail = (await activity(f.id)).find((a) => a.action === 'version-added');
    expect(trail).toMatchObject({ actorId: 'alice', detail: { version: 2, via: 'docs-svc' } });
    // a plain call by the person has no `via`
    await addVersion(f.id, 'three');
    expect((await activity(f.id)).find((a) => a.action === 'version-added')?.detail.via).toBeUndefined();
    // a new file made for the person is theirs
    const made = await d.call<File>(
      'docs-svc',
      'POST',
      '/api/files',
      { name: 'new.txt', content: 'x', folderId: space },
      ACT_AS,
    );
    expect(made.status).toBe(201);
    expect(made.body.ownerId).toBe('alice');
    expect(raw(await d.get('docs-svc', `/api/files/${made.body.id}/download`, ACT_AS)).toString()).toBe('x');
  });

  it('checks the rights of the user, not of the service account', async () => {
    const f = await upload('private.txt', 'x');
    expect((await d.get('docs-svc', `/api/files/${f.id}`, { 'X-Tunako-Act-As': 'bob' })).status).toBe(403);
    expect((await d.get('docs-svc', `/api/files/${f.id}/locks`, { 'X-Tunako-Act-As': 'bob' })).status).toBe(
      403,
    );
    expect((await addVersion(f.id, 'y', 'docs-svc', '', { 'X-Tunako-Act-As': 'bob' })).status).toBe(403);
    // a reader of the file is a reader through the service too
    await d.post('alice', `/api/files/${f.id}/shares`, { userId: 'bob', role: 'reader' });
    expect((await d.get('docs-svc', `/api/files/${f.id}`, { 'X-Tunako-Act-As': 'bob' })).status).toBe(200);
    expect((await addVersion(f.id, 'y', 'docs-svc', '', { 'X-Tunako-Act-As': 'bob' })).status).toBe(403);
  });

  it('is refused with 403 to anything but a service account that holds drive:act-as', async () => {
    const f = await upload('refused.txt', 'x');
    const path = `/api/files/${f.id}`;
    expect((await d.get('alice', path, ACT_AS)).status).toBe(403); // a person
    expect((await d.get('plain-svc', path, ACT_AS)).status).toBe(403); // a service without the role
    expect((await d.get('person-with-role', path, ACT_AS)).status).toBe(403); // the role on a person
    expect((await d.get('docs-svc', path, { 'X-Tunako-Act-As': '' })).status).toBe(403);
    expect(await versions(f.id)).toEqual([1]);
    expect((await addVersion(f.id, 'y', 'alice', '', ACT_AS)).status).toBe(403);
    expect(
      (
        await lock(
          f.id,
          { version: 1, holderUrn: req('x'), reason: 'signature-pending' },
          'plain-svc',
          ACT_AS,
        )
      ).status,
    ).toBe(403);
    expect((await d.get<Lock[]>('alice', `/api/files/${f.id}/locks`)).body).toEqual([]);
  });

  it('is refused on the operations that do not list it, and to unshare or to delete; a share only gives read access', async () => {
    const f = await upload('only.txt', 'x');
    const as = ACT_AS;
    // Sharing is the one write a service account may do for a user, and only read access to a person: the approver of
    // an expense report reads its receipts, which the employee owns.
    for (const body of [
      { userId: 'bob', role: 'editor' },
      { userId: 'bob', role: 'owner' },
      { teamId: 't1' },
    ])
      expect((await d.call('sign-svc', 'POST', `/api/files/${f.id}/shares`, body, as)).status).toBe(403);
    expect((await d.get('bob', `/api/files/${f.id}`)).status).toBe(403);
    expect(
      (await d.call('sign-svc', 'POST', `/api/files/${f.id}/shares`, { userId: 'bob', role: 'reader' }, as))
        .status,
    ).toBe(204);
    expect((await d.get('bob', `/api/files/${f.id}`)).status).toBe(200);
    expect(
      (await d.call('sign-svc', 'DELETE', `/api/files/${f.id}/shares?userId=bob`, undefined, as)).status,
    ).toBe(403);
    expect((await d.get('bob', `/api/files/${f.id}`)).status).toBe(200); // still shared: only the owner unshares
    expect((await d.call('sign-svc', 'DELETE', `/api/files/${f.id}`, undefined, as)).status).toBe(403);
    expect(
      (await d.call('sign-svc', 'POST', `/api/files/${f.id}/move`, { folderId: space }, as)).status,
    ).toBe(403);
    expect((await d.call('sign-svc', 'GET', '/api/shared-with-me', undefined, as)).status).toBe(403);
    expect((await d.call('sign-svc', 'DELETE', '/api/trash', undefined, as)).status).toBe(403);
    expect((await d.get('alice', `/api/files/${f.id}`)).status).toBe(200); // nothing happened
    expect(
      (await d.get<Array<{ id: string }>>('alice', `/api/files/${f.id}/shares`)).body.map((s) => s.id),
    ).toEqual(['alice', 'bob']); // alice, and bob's read access
  });

  it('takes a lock for the sender, who may then not release it', async () => {
    const f = await upload('sig.pdf', 'pdf bytes');
    const l = await lock(
      f.id,
      { version: 1, holderUrn: req('sig'), reason: 'signature-pending' },
      'sign-svc',
      ACT_AS,
    );
    expect(l.status).toBe(201);
    expect(l.body.createdBy).toBe('alice');
    expect((await activity(f.id)).find((a) => a.action === 'locked')).toMatchObject({
      actorId: 'alice',
      detail: { via: 'sign-svc', holderUrn: req('sig') },
    });
    expect((await d.get<Lock[]>('sign-svc', `/api/files/${f.id}/locks`, ACT_AS)).body).toHaveLength(1);
  });
});

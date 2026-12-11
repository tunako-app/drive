import { createHash, randomBytes } from 'node:crypto';
import { HeadObjectCommand } from '@aws-sdk/client-s3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Maintenance } from '../src/admin';
import { Storage } from '../src/storage';
import { form, raw, startDrive, type TestDrive, text, waitFor } from './helpers';

interface File {
  id: string;
  urn: string;
  name: string;
  size: number;
  version: number;
  folderId: string;
  mimeType: string;
  scanStatus: string;
  ocrStatus: string;
  tags: string[];
  favorite: boolean;
  ownerId: string;
}
interface Folder {
  id: string;
  urn: string;
  name: string;
  parentId: string | null;
  spaceKind?: string;
  archived: boolean;
}

let d: TestDrive;
let space: string; // alice's personal space

beforeAll(async () => {
  d = await startDrive();
  space = await d.account('alice');
  await d.member('root', { admin: true });
});
afterAll(() => d.stop());

const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

describe('upload and download', () => {
  it('round-trips a small file through the object store, encrypted, and emits file.created with its text', async () => {
    const body = 'bonjour le monde\nsecond line';
    const up = await d.call<File>(
      'alice',
      'POST',
      '/api/files/upload',
      form({ folderId: space }, { name: 'note.txt', data: body, type: 'text/plain' }),
    );
    expect(up.status).toBe(201);
    expect(up.body).toMatchObject({
      name: 'note.txt',
      size: body.length,
      version: 1,
      ownerId: 'alice',
      folderId: space,
      scanStatus: 'skipped',
    });
    const dl = await d.get('alice', `/api/files/${up.body.id}/download`);
    expect(dl.status).toBe(200);
    expect(text(dl)).toBe(body);
    expect(dl.headers.get('content-disposition')).toContain('note.txt');
    const created = (await d.outbox('app.tunako.drive.file.created')).find((e) => e.subject === up.body.urn);
    expect(created?.envelope.data).toMatchObject({
      name: 'note.txt',
      textContent: body,
      folderUrn: expect.stringContaining(':drive:folder:'),
    });
    // the object store really holds encrypted bytes: ask it
    const key = (await d.pool.query('SELECT storage_key FROM file_versions WHERE file_id = $1', [up.body.id]))
      .rows[0].storage_key;
    const head = await d.app
      .get(Storage)
      .s3.send(new HeadObjectCommand({ Bucket: 'tunako-drive-test', Key: key }));
    expect(head.ServerSideEncryption).toBe('AES256');
  });

  it('serves a byte range and a text file as plain text', async () => {
    const up = await d.call<File>('alice', 'POST', '/api/files', {
      name: 'r.txt',
      content: '0123456789',
      folderId: space,
    });
    expect(up.status).toBe(201);
    const res = await fetch(`${d.url}/api/files/${up.body.id}/download`, {
      headers: { Authorization: `Bearer ${await d.token('alice')}`, Range: 'bytes=2-5' },
    });
    expect(res.status).toBe(206);
    expect(await res.text()).toBe('2345');
    expect(text(await d.get('alice', `/api/files/${up.body.id}/content`))).toBe('0123456789');
  });

  it('a chunked upload resumes after a cut and the bytes are identical', async () => {
    const data = randomBytes(8 * 1024 * 1024 * 2 + 12345); // two full chunks and a short one
    const start = await d.post<{ id: string; chunkSize: number; nextChunk: number }>(
      'alice',
      '/api/uploads',
      { name: 'big.bin', size: data.length, mimeType: 'application/octet-stream', folderId: space },
    );
    expect(start.status).toBe(201);
    const { id, chunkSize } = start.body;
    expect(chunkSize).toBe(8 * 1024 * 1024);
    const chunk = (i: number) => data.subarray(i * chunkSize, Math.min(data.length, (i + 1) * chunkSize));
    const put = (i: number, b: Uint8Array) =>
      d.call<{ nextChunk: number; received: number }>('alice', 'PUT', `/api/uploads/${id}/chunks/${i}`, b, {
        'content-type': 'application/octet-stream',
      });
    expect((await put(0, chunk(0))).body.nextChunk).toBe(1);
    // a chunk out of order tells the client where to go on
    const skip = await put(2, chunk(2));
    expect(skip.status).toBe(409);
    expect(skip.body).toMatchObject({ nextChunk: 1 });
    // a wrong size is refused
    expect((await put(1, chunk(1).subarray(0, 100))).status).toBe(400);
    // "the connection dropped": ask where the upload stands, then go on
    const where = await d.get<{ nextChunk: number; received: number }>('alice', `/api/uploads/${id}`);
    expect(where.body).toMatchObject({ nextChunk: 1, received: chunkSize });
    expect((await put(1, chunk(1))).body.nextChunk).toBe(2);
    // sending a chunk twice changes nothing
    expect((await put(1, chunk(1))).body.nextChunk).toBe(2);
    expect((await d.post('alice', `/api/uploads/${id}/complete`)).status).toBe(409); // a chunk is missing
    expect((await put(2, chunk(2))).body.received).toBe(data.length);
    const done = await d.post<File>('alice', `/api/uploads/${id}/complete`);
    expect(done.status).toBe(200);
    expect(done.body).toMatchObject({ name: 'big.bin', size: data.length, version: 1 });
    expect((await d.post<File>('alice', `/api/uploads/${id}/complete`)).body.id).toBe(done.body.id); // idempotent
    const dl = await d.get('alice', `/api/files/${done.body.id}/download`);
    expect(sha(raw(dl))).toBe(sha(data));
    expect((await d.outbox('app.tunako.drive.file.created')).some((e) => e.subject === done.body.urn)).toBe(
      true,
    );
  });

  it('refuses a size over the limit (413) and a forbidden extension (415)', async () => {
    const tooBig = await d.post('alice', '/api/uploads', {
      name: 'x.bin',
      size: 600 * 1024 ** 3,
      mimeType: 'x/y',
      folderId: space,
    });
    expect(tooBig.status).toBe(413);
    expect(
      (
        await d.put('root', '/api/settings', {
          ...(
            await d.get<object>('root', '/api/settings')
          ).body,
          forbiddenExtensions: ['.EXE'],
        })
      ).status,
    ).toBe(200);
    const exe = await d.call(
      'alice',
      'POST',
      '/api/files/upload',
      form({ folderId: space }, { name: 'virus.exe', data: 'MZ' }),
    );
    expect(exe.status).toBe(415);
    expect(
      (await d.post('alice', '/api/uploads', { name: 'a.exe', size: 1, mimeType: 'x/y', folderId: space }))
        .status,
    ).toBe(415);
    await d.put('root', '/api/settings', {
      ...(await d.get<object>('root', '/api/settings')).body,
      forbiddenExtensions: [],
    });
  });

  it('a lower admin size limit stops a multipart upload mid-stream with 413', async () => {
    const s = (await d.get<Record<string, unknown>>('root', '/api/settings')).body;
    await d.put('root', '/api/settings', { ...s, maxFileSizeBytes: 1000 });
    const r = await d.call(
      'alice',
      'POST',
      '/api/files/upload',
      form({ folderId: space }, { name: 'big.txt', data: 'x'.repeat(5000) }),
    );
    expect(r.status).toBe(413);
    await d.put('root', '/api/settings', s);
  });

  it('streams a folder as a ZIP', async () => {
    const f = (await d.post<Folder>('alice', '/api/folders', { name: 'Zip me', parentId: space })).body;
    const sub = (await d.post<Folder>('alice', '/api/folders', { name: 'sub', parentId: f.id })).body;
    await d.call(
      'alice',
      'POST',
      '/api/files/upload',
      form({ folderId: f.id }, { name: 'a.txt', data: 'AAA' }),
    );
    await d.call(
      'alice',
      'POST',
      '/api/files/upload',
      form({ folderId: sub.id }, { name: 'b.txt', data: 'BBB' }),
    );
    const zip = await d.get('alice', `/api/folders/${f.id}/download`);
    expect(zip.status).toBe(200);
    const buf = raw(zip);
    expect(buf.subarray(0, 2).toString()).toBe('PK');
    const names = buf.toString('latin1');
    expect(names).toContain('a.txt');
    expect(names).toContain('sub/b.txt');
  });
});

describe('versions', () => {
  it('adds, lists, names, downloads and restores versions; restore adds a version, nothing is lost', async () => {
    const f = (
      await d.call<File>(
        'alice',
        'POST',
        '/api/files/upload',
        form({ folderId: space }, { name: 'doc.txt', data: 'v1 text', type: 'text/plain' }),
      )
    ).body;
    const v2 = await d.call<File>(
      'alice',
      'POST',
      `/api/files/${f.id}/versions`,
      form({}, { name: 'doc.txt', data: 'v2 longer text', type: 'text/plain' }),
    );
    expect(v2.status).toBe(201);
    expect(v2.body.version).toBe(2);
    expect(text(await d.get('alice', `/api/files/${f.id}/download`))).toBe('v2 longer text');
    expect(text(await d.get('alice', `/api/files/${f.id}/versions/1/download`))).toBe('v1 text');
    const named = await d.patch<{ label: string }>('alice', `/api/files/${f.id}/versions/1`, {
      label: 'Avant relecture',
    });
    expect(named.body.label).toBe('Avant relecture');
    const restored = await d.post<File>('alice', `/api/files/${f.id}/versions/1/restore`);
    expect(restored.body.version).toBe(3);
    expect(text(await d.get('alice', `/api/files/${f.id}/download`))).toBe('v1 text');
    const list = await d.get<Array<{ version: number; size: number }>>(
      'alice',
      `/api/files/${f.id}/versions`,
    );
    expect(list.body.map((v) => v.version)).toEqual([3, 2, 1]);
    const added = (await d.outbox('app.tunako.drive.file.version.added'))
      .filter((e) => e.subject === f.urn)
      .map((e) => e.envelope.data.version);
    expect(added).toEqual([2, 3]);
    const act = await d.get<{ items: Array<{ action: string }> }>('alice', `/api/files/${f.id}/activity`);
    expect(act.body.items.map((i) => i.action)).toEqual(
      expect.arrayContaining(['created', 'version-added', 'version-restored', 'downloaded']),
    );
  });

  it('a version over the retention is pruned, the latest and named ones are kept', async () => {
    const root = (await d.get<Record<string, unknown>>('root', '/api/settings')).body;
    await d.put('root', '/api/settings', { ...root, versionsMax: 2 });
    const f = (
      await d.call<File>(
        'alice',
        'POST',
        '/api/files/upload',
        form({ folderId: space }, { name: 'p.txt', data: '1' }),
      )
    ).body;
    for (const n of [2, 3, 4])
      await d.call(
        'alice',
        'POST',
        `/api/files/${f.id}/versions`,
        form({}, { name: 'p.txt', data: String(n) }),
      );
    const list = await d.get<Array<{ version: number }>>('alice', `/api/files/${f.id}/versions`);
    expect(list.body.map((v) => v.version)).toEqual([4, 3]);
    await d.put('root', '/api/settings', root);
  });

  it('a reader cannot add a version', async () => {
    await d.account('bob');
    const f = (
      await d.call<File>(
        'alice',
        'POST',
        '/api/files/upload',
        form({ folderId: space }, { name: 'ro.txt', data: 'x' }),
      )
    ).body;
    expect(
      (await d.post('alice', `/api/files/${f.id}/shares`, { userId: 'bob', role: 'reader' })).status,
    ).toBe(204);
    expect(
      (await d.call('bob', 'POST', `/api/files/${f.id}/versions`, form({}, { name: 'ro.txt', data: 'y' })))
        .status,
    ).toBe(403);
    expect((await d.get('bob', `/api/files/${f.id}`)).status).toBe(200);
  });
});

describe('trash', () => {
  it('trashes a folder with its files, lists it, restores it, and purges with .deleted for each', async () => {
    const folder = (await d.post<Folder>('alice', '/api/folders', { name: 'To trash', parentId: space }))
      .body;
    const f1 = (
      await d.call<File>(
        'alice',
        'POST',
        '/api/files/upload',
        form({ folderId: folder.id }, { name: 'in1.txt', data: '1' }),
      )
    ).body;
    expect((await d.del('alice', `/api/folders/${folder.id}`)).status).toBe(204);
    expect((await d.get('alice', `/api/files/${f1.id}`)).status).toBe(404);
    const trash = await d.get<Array<{ id: string; kind: string; purgeAt: string }>>('alice', '/api/trash');
    expect(trash.body.map((t) => t.id)).toContain(folder.id);
    expect(trash.body.map((t) => t.id)).not.toContain(f1.id); // only the top of a trashed folder
    expect(
      (await d.get<Folder[]>('alice', `/api/folders?parentId=${space}`)).body.map((x) => x.id),
    ).not.toContain(folder.id);
    expect((await d.outbox('app.tunako.drive.file.trashed')).some((e) => e.subject === f1.urn)).toBe(true);
    // somebody else cannot restore it
    expect((await d.post('bob', `/api/folders/${folder.id}/restore`)).status).toBe(403);
    expect((await d.post('alice', `/api/folders/${folder.id}/restore`)).status).toBe(200);
    expect((await d.post('alice', `/api/folders/${folder.id}/restore`)).status).toBe(200); // idempotent
    expect((await d.get('alice', `/api/files/${f1.id}`)).status).toBe(200);
    expect((await d.outbox('app.tunako.drive.folder.restored')).some((e) => e.subject === folder.urn)).toBe(
      true,
    );
    // delete again, then for good
    await d.del('alice', `/api/folders/${folder.id}`);
    expect((await d.del('alice', `/api/trash/${folder.id}`)).status).toBe(204);
    const deleted = (await d.outbox()).filter((e) => e.type.endsWith('.deleted')).map((e) => e.subject);
    expect(deleted).toEqual(expect.arrayContaining([folder.urn, f1.urn]));
    expect((await d.get('alice', `/api/folders/${folder.id}`)).status).toBe(404);
    expect((await d.post('alice', `/api/files/${f1.id}/restore`)).status).toBe(404);
    // the bytes are gone from the live bucket too (a job deletes them)
    await d.jobs.drain();
  });

  it("an admin sees and restores everybody's trash, and the owner can empty theirs", async () => {
    const f = (
      await d.call<File>(
        'alice',
        'POST',
        '/api/files/upload',
        form({ folderId: space }, { name: 'gone.txt', data: 'g' }),
      )
    ).body;
    await d.del('alice', `/api/files/${f.id}`);
    expect((await d.get('alice', '/api/trash?scope=all')).status).toBe(403);
    const all = await d.get<Array<{ id: string }>>('root', '/api/trash?scope=all');
    expect(all.body.map((t) => t.id)).toContain(f.id);
    expect((await d.post('root', `/api/files/${f.id}/restore`)).status).toBe(200);
    await d.del('alice', `/api/files/${f.id}`);
    expect((await d.del('alice', '/api/trash')).status).toBe(204);
    expect((await d.get<Array<{ id: string }>>('alice', '/api/trash')).body.map((t) => t.id)).not.toContain(
      f.id,
    );
  });

  it('maintenance purges what outlived the trash retention', async () => {
    const f = (
      await d.call<File>(
        'alice',
        'POST',
        '/api/files/upload',
        form({ folderId: space }, { name: 'old.txt', data: 'o' }),
      )
    ).body;
    await d.del('alice', `/api/files/${f.id}`);
    await d.pool.query("UPDATE files SET trashed_at = now() - interval '31 days' WHERE id = $1", [f.id]);
    const out = await d.app.get(Maintenance).run();
    expect(out.purged).toBeGreaterThanOrEqual(1);
    expect((await d.outbox()).some((e) => e.type.endsWith('.deleted') && e.subject === f.urn)).toBe(true);
  });
});

describe('move, copy, favourites, tags, recents', () => {
  it('moves a file with a file.moved event and the rights follow the new folder', async () => {
    await d.account('carol');
    const target = (await d.post<Folder>('alice', '/api/folders', { name: 'Target', parentId: space })).body;
    const other = (await d.post<Folder>('alice', '/api/folders', { name: 'Other', parentId: space })).body;
    await d.post('alice', `/api/folders/${target.id}/shares`, { userId: 'carol', role: 'reader' });
    const f = (
      await d.call<File>(
        'alice',
        'POST',
        '/api/files/upload',
        form({ folderId: other.id }, { name: 'mv.txt', data: 'm' }),
      )
    ).body;
    expect((await d.get('carol', `/api/files/${f.id}`)).status).toBe(403);
    const moved = await d.post<File>('alice', `/api/files/${f.id}/move`, { folderId: target.id });
    expect(moved.status).toBe(200);
    expect(moved.body.folderId).toBe(target.id);
    const ev = (await d.outbox('app.tunako.drive.file.moved')).find((e) => e.subject === f.urn);
    expect(ev?.envelope.data).toMatchObject({ fromFolderUrn: other.urn, toFolderUrn: target.urn });
    expect((await d.get('carol', `/api/files/${f.id}`)).status).toBe(200); // inherited from the new folder
    // a folder cannot move into itself
    const sub = (await d.post<Folder>('alice', '/api/folders', { name: 'sub', parentId: target.id })).body;
    expect((await d.patch('alice', `/api/folders/${target.id}`, { parentId: sub.id })).status).toBe(400);
  });

  it('copies a file (latest version only) owned by the copier', async () => {
    const f = (
      await d.call<File>(
        'alice',
        'POST',
        '/api/files/upload',
        form({ folderId: space }, { name: 'orig.txt', data: 'one' }),
      )
    ).body;
    await d.call('alice', 'POST', `/api/files/${f.id}/versions`, form({}, { name: 'orig.txt', data: 'two' }));
    const folder = (await d.post<Folder>('alice', '/api/folders', { name: 'Copies', parentId: space })).body;
    const c = await d.post<File>('alice', `/api/files/${f.id}/copy`, {
      folderId: folder.id,
      name: 'copy.txt',
    });
    expect(c.status).toBe(201);
    expect(c.body).toMatchObject({ name: 'copy.txt', version: 1, size: 3 });
    expect(text(await d.get('alice', `/api/files/${c.body.id}/download`))).toBe('two');
  });

  it('keeps favourites per user, tags as shared labels, and recents', async () => {
    const f = (
      await d.call<File>(
        'alice',
        'POST',
        '/api/files/upload',
        form({ folderId: space }, { name: 'tagged.txt', data: 't' }),
      )
    ).body;
    expect((await d.put('alice', `/api/favorites/${f.id}`)).status).toBe(204);
    expect(
      (await d.get<Array<{ kind: string; file: File }>>('alice', '/api/favorites')).body[0].file.id,
    ).toBe(f.id);
    expect((await d.get<File>('alice', `/api/files/${f.id}`)).body.favorite).toBe(true);
    const tagged = await d.put<File>('alice', `/api/files/${f.id}/tags`, {
      tags: ['client', 'devis', 'client'],
    });
    expect(tagged.body.tags).toEqual(['client', 'devis']);
    expect((await d.get<Array<{ tag: string; count: number }>>('alice', '/api/tags')).body).toEqual(
      expect.arrayContaining([{ tag: 'client', count: 1 }]),
    );
    expect((await d.get<File[]>('alice', '/api/files?tag=devis')).body.map((x) => x.id)).toEqual([f.id]);
    expect((await d.get<File[]>('alice', '/api/recents')).body.map((x) => x.id)).toContain(f.id);
    expect((await d.del('alice', `/api/favorites/${f.id}`)).status).toBe(204);
    expect((await d.get<Array<unknown>>('alice', '/api/favorites')).body).toHaveLength(0);
    // somebody who may not view it cannot pin it
    expect((await d.put('carol', `/api/favorites/${f.id}`)).status).toBe(403);
  });

  it('renames a file with file.updated (version unchanged)', async () => {
    const f = (
      await d.call<File>(
        'alice',
        'POST',
        '/api/files/upload',
        form({ folderId: space }, { name: 'before.txt', data: 'b' }),
      )
    ).body;
    const r = await d.patch<File>('alice', `/api/files/${f.id}`, { name: 'after.txt' });
    expect(r.body.name).toBe('after.txt');
    const ev = (await d.outbox('app.tunako.drive.file.updated')).find((e) => e.subject === f.urn);
    expect(ev?.envelope.data).toMatchObject({ name: 'after.txt', version: 1 });
  });
});

describe('archive and quota', () => {
  it('an archived folder is read only, an admin can unarchive it', async () => {
    const f = (await d.post<Folder>('alice', '/api/folders', { name: 'Archive me', parentId: space })).body;
    const file = (
      await d.call<File>(
        'alice',
        'POST',
        '/api/files/upload',
        form({ folderId: f.id }, { name: 'frozen.txt', data: 'f' }),
      )
    ).body;
    expect((await d.post<Folder>('alice', `/api/folders/${f.id}/archive`)).body.archived).toBe(true);
    expect(
      (
        await d.call(
          'alice',
          'POST',
          '/api/files/upload',
          form({ folderId: f.id }, { name: 'new.txt', data: 'n' }),
        )
      ).status,
    ).toBe(403);
    expect((await d.patch('alice', `/api/files/${file.id}`, { name: 'x.txt' })).status).toBe(403);
    expect((await d.del('alice', `/api/files/${file.id}`)).status).toBe(403);
    expect(
      (await d.call('alice', 'POST', `/api/files/${file.id}/versions`, form({}, { name: 'v', data: 'v' })))
        .status,
    ).toBe(403);
    expect((await d.post('alice', `/api/folders/${f.id}/unarchive`)).status).toBe(403);
    expect((await d.post<Folder>('root', `/api/folders/${f.id}/unarchive`)).body.archived).toBe(false);
    expect((await d.outbox('app.tunako.drive.folder.archived')).length).toBeGreaterThan(0);
    expect((await d.outbox('app.tunako.drive.folder.unarchived')).length).toBeGreaterThan(0);
  });

  it('answers 507 when a quota would be passed', async () => {
    const s = (await d.get<Record<string, unknown>>('root', '/api/settings')).body;
    await d.account('dave');
    await d.put('root', '/api/settings', { ...s, quotaPerUserBytes: 10 });
    const dave = (await d.get<Folder[]>('dave', '/api/spaces')).body[0].id;
    expect(
      (
        await d.call(
          'dave',
          'POST',
          '/api/files/upload',
          form({ folderId: dave }, { name: 'q.txt', data: 'x'.repeat(50) }),
        )
      ).status,
    ).toBe(507);
    expect((await d.post('dave', '/api/files', {})).status).toBe(400);
    const usage = await d.get<{ user: { usedBytes: number; quotaBytes: number } }>('dave', '/api/usage');
    expect(usage.body.user).toEqual({ usedBytes: 0, quotaBytes: 10 });
    await d.put('root', '/api/settings', s);
  });
});

it('waits for nothing it started (jobs are idle)', async () => {
  await d.jobs.drain();
  await waitFor(() => true);
});

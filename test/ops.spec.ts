import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Maintenance } from '../src/admin';
import { Backups } from '../src/backups';
import { fakeClamd } from './fake-clamd';
import { form, raw, startDrive, type TestDrive, text, waitFor } from './helpers';

interface File {
  id: string;
  urn: string;
  name: string;
  scanStatus: string;
  ocrStatus: string;
  version: number;
}
interface Folder {
  id: string;
  urn: string;
  name: string;
}
interface Hit {
  file: File;
  matches: Array<{ in: string; snippet: string }>;
}

let d: TestDrive;
let clam: Awaited<ReturnType<typeof fakeClamd>>;
let alice: string;
const EICAR = 'X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*';
const scanPng = readFileSync(join(__dirname, 'fixtures/scan.png'));

beforeAll(async () => {
  clam = await fakeClamd();
  d = await startDrive({ clamd: { host: '127.0.0.1', port: clam.port } });
  alice = await d.account('alice');
  await d.account('bob');
  await d.member('root', { admin: true });
});
afterAll(async () => {
  await d.stop();
  await clam.close();
});

const upload = async (
  user: string,
  folderId: string,
  name: string,
  data: string | Uint8Array,
  type = 'text/plain',
) => (await d.call<File>(user, 'POST', '/api/files/upload', form({ folderId }, { name, data, type }))).body;
const status = (id: string) => async () => (await d.get<File>('alice', `/api/files/${id}`)).body.scanStatus;

describe('antivirus and quarantine', () => {
  it('scans every new file; a clean one becomes clean', async () => {
    const f = await upload('alice', alice, 'fine.txt', 'harmless');
    expect(f.scanStatus).toBe('pending');
    await waitFor(async () => (await status(f.id)()) === 'clean');
    expect(clam.scans.length).toBeGreaterThan(0);
  });

  it('an infected file is quarantined: blocked, announced, listed for the admin, released only by an admin', async () => {
    const f = await upload('alice', alice, 'eicar.txt', EICAR);
    await waitFor(async () => (await status(f.id)()) === 'infected');
    expect((await d.get('alice', `/api/files/${f.id}/download`)).status).toBe(403);
    expect((await d.post('alice', `/api/files/${f.id}/shares`, { userId: 'bob' })).status).toBe(403);
    expect((await d.post('alice', `/api/files/${f.id}/links`, {})).status).toBe(403);
    const ev = (await d.outbox('app.tunako.drive.file.quarantined')).find((e) => e.subject === f.urn);
    expect(ev?.envelope.data).toMatchObject({
      name: 'eicar.txt',
      ownerId: 'alice',
      signature: 'Eicar-Test-Signature',
    });
    expect((await d.get('alice', '/api/quarantine')).status).toBe(403);
    const list = await d.get<File[]>('root', '/api/quarantine');
    expect(list.body.map((x) => x.id)).toContain(f.id);
    // the folder ZIP leaves it out
    expect(raw(await d.get('alice', `/api/folders/${alice}/download`)).toString('latin1')).not.toContain(
      'eicar.txt',
    );
    expect((await d.post('alice', `/api/files/${f.id}/release`)).status).toBe(403);
    expect((await d.post<File>('root', `/api/files/${f.id}/release`)).body.scanStatus).toBe('clean');
    expect((await d.post('root', `/api/files/${f.id}/release`)).status).toBe(409);
    expect(text(await d.get('alice', `/api/files/${f.id}/download`))).toBe(EICAR);
    // released for good: a new version is not scanned again
    const v2 = await d.call<File>(
      'alice',
      'POST',
      `/api/files/${f.id}/versions`,
      form({}, { name: 'eicar.txt', data: EICAR }),
    );
    expect(v2.body.scanStatus).toBe('clean');
    expect((await d.pool.query("SELECT 1 FROM audit_log WHERE action = 'file.released'")).rowCount).toBe(1);
  });

  it('marks files skipped when the admin turns the antivirus off', async () => {
    const s = (await d.get<Record<string, unknown>>('root', '/api/settings')).body;
    await d.put('root', '/api/settings', { ...s, antivirusEnabled: false });
    expect((await upload('alice', alice, 'noscan.txt', 'x')).scanStatus).toBe('skipped');
    await d.put('root', '/api/settings', s);
  });
});

describe('OCR with Tesseract and search', () => {
  let scan: File;

  it('reads a scanned image in the background and emits file.text.extracted', async () => {
    scan = await upload('alice', alice, 'Attestation decennale.png', scanPng, 'image/png');
    expect(scan.ocrStatus).toBe('pending');
    await waitFor(
      async () => (await d.get<File>('alice', `/api/files/${scan.id}`)).body.ocrStatus === 'done',
      30_000,
    );
    const ev = (await d.outbox('app.tunako.drive.file.text.extracted')).find((e) => e.subject === scan.urn);
    expect(ev?.envelope.data).toMatchObject({ source: 'ocr' });
    expect(String(ev?.envelope.data.textContent)).toMatch(/DECENNALE/i);
  });

  it('finds text in a scan, in a text file and in a name, with snippets, and only what the person may see', async () => {
    const txt = await upload(
      'alice',
      alice,
      'Devis Verdier.txt',
      'Nos travaux sont couverts par la garantie decennale de notre assureur.',
    );
    await upload('alice', alice, 'Rien a voir.txt', 'nothing');
    const hits = await d.get<Hit[]>('alice', '/api/search?q=decennale');
    expect(hits.status).toBe(200);
    const byId = new Map(hits.body.map((h) => [h.file.id, h]));
    expect(byId.get(scan.id)?.matches.map((m) => m.in)).toEqual(expect.arrayContaining(['ocr', 'name']));
    expect(byId.get(scan.id)?.matches.find((m) => m.in === 'ocr')?.snippet).toMatch(/DECENNALE/);
    expect(byId.get(txt.id)?.matches).toEqual([
      { in: 'content', snippet: expect.stringContaining('garantie decennale') },
    ]);
    expect(hits.body.some((h) => h.file.name === 'Rien a voir.txt')).toBe(false);
    // filters
    expect(
      (await d.get<Hit[]>('alice', '/api/search?q=decennale&mimeType=image/')).body.map((h) => h.file.id),
    ).toEqual([scan.id]);
    expect(
      (await d.get<Hit[]>('alice', `/api/search?q=decennale&folderId=${alice}&ownerId=alice`)).body.length,
    ).toBe(2);
    expect((await d.get<Hit[]>('alice', '/api/search?q=decennale&ownerId=bob')).body).toEqual([]);
    // rights are checked on every hit: bob sees nothing, until the file is shared
    expect((await d.get<Hit[]>('bob', '/api/search?q=decennale')).body).toEqual([]);
    await d.post('alice', `/api/files/${scan.id}/shares`, { userId: 'bob' });
    expect((await d.get<Hit[]>('bob', '/api/search?q=decennale')).body.map((h) => h.file.id)).toEqual([
      scan.id,
    ]);
    // trashed files are left out
    await d.del('alice', `/api/files/${txt.id}`);
    expect((await d.get<Hit[]>('alice', '/api/search?q=decennale')).body.map((h) => h.file.id)).not.toContain(
      txt.id,
    );
    expect((await d.get('alice', '/api/search')).status).toBe(400);
  });

  it('a new version is read again, the older text is dropped', async () => {
    const f = await upload('alice', alice, 'second.png', scanPng, 'image/png');
    await waitFor(
      async () => (await d.get<File>('alice', `/api/files/${f.id}`)).body.ocrStatus === 'done',
      30_000,
    );
    const v2 = await d.call<File>(
      'alice',
      'POST',
      `/api/files/${f.id}/versions`,
      form({}, { name: 'second.png', data: scanPng, type: 'image/png' }),
    );
    expect(v2.body.ocrStatus).toBe('pending');
    await waitFor(
      async () => (await d.get<File>('alice', `/api/files/${f.id}`)).body.ocrStatus === 'done',
      30_000,
    );
  });

  it('leaves a PDF unread (none) when no engine can read it', async () => {
    const f = await upload('alice', alice, 'scan.pdf', '%PDF-1.4 fake', 'application/pdf');
    await waitFor(async () => (await d.get<File>('alice', `/api/files/${f.id}`)).body.ocrStatus === 'none');
  });
});

describe('backups and emergency restore', () => {
  it('backs up, reports to Home, and restores a purged file with its id, versions, owner and shares', async () => {
    const folder = (await d.post<Folder>('alice', '/api/folders', { name: 'Precieux', parentId: alice }))
      .body;
    const f = await upload('alice', folder.id, 'contrat.txt', 'version un');
    await d.call(
      'alice',
      'POST',
      `/api/files/${f.id}/versions`,
      form({}, { name: 'contrat.txt', data: 'version deux', type: 'text/plain' }),
    );
    await d.post('alice', `/api/files/${f.id}/shares`, { userId: 'bob', role: 'reader' });

    const run = await d.app.get(Backups).run();
    expect(run.status).toBe('ok');
    const list = await d.get<Array<{ id: string; status: string; sizeBytes: number }>>(
      'root',
      '/api/backups',
    );
    expect(list.body[0]).toMatchObject({ id: run.id, status: 'ok' });
    expect(list.body[0].sizeBytes).toBeGreaterThan(0);
    expect((await d.get('alice', '/api/backups')).status).toBe(403);
    const reported = (await d.outbox('app.tunako.drive.backup.reported')).find((e) =>
      e.subject.endsWith(`:backup:${run.id}`),
    );
    expect(reported?.envelope.data).toMatchObject({ app: 'drive', status: 'ok' });

    // disaster: the file is deleted and the trash emptied, the bytes removed
    await d.del('alice', `/api/files/${f.id}`);
    await d.del('alice', '/api/trash');
    await d.jobs.drain();
    expect((await d.get('alice', `/api/files/${f.id}`)).status).toBe(404);

    expect((await d.post('alice', `/api/backups/${run.id}/restore`, { itemIds: [f.id] })).status).toBe(403);
    expect(
      (await d.post('root', `/api/backups/${crypto.randomUUID()}/restore`, { itemIds: [f.id] })).status,
    ).toBe(404);
    const started = await d.post<{ id: string; status: string }>('root', `/api/backups/${run.id}/restore`, {
      itemIds: [f.id],
      targetFolderId: alice,
    });
    expect(started.status).toBe(202);
    await waitFor(
      async () =>
        (await d.get<{ status: string }>('root', `/api/restore-jobs/${started.body.id}`)).body.status !==
        'running',
      30_000,
    );
    const job = (
      await d.get<{ status: string; message: string; restoredFolderId: string }>(
        'root',
        `/api/restore-jobs/${started.body.id}`,
      )
    ).body;
    expect(job).toMatchObject({ status: 'done', restoredFolderId: alice });
    expect(job.message).toContain('1 file(s) restored');

    // the same id is back (cards and links elsewhere resolve again), with its history, owner and rights
    const back = await d.get<File & { ownerId: string }>('alice', `/api/files/${f.id}`);
    expect(back.status).toBe(200);
    expect(back.body).toMatchObject({ ownerId: 'alice', version: 2, name: 'contrat.txt' });
    expect(text(await d.get('alice', `/api/files/${f.id}/download`))).toBe('version deux');
    expect(text(await d.get('alice', `/api/files/${f.id}/versions/1/download`))).toBe('version un');
    expect((await d.get('bob', `/api/files/${f.id}`)).status).toBe(200);
    expect((await d.get('bob', `/api/files/${f.id}/download`)).status).toBe(200);
    // restoring something that exists again never overwrites: it comes back under a new id
    const again = await d.post<{ id: string }>('root', `/api/backups/${run.id}/restore`, {
      itemIds: [f.id],
      targetFolderId: folder.id,
    });
    await waitFor(
      async () =>
        (await d.get<{ status: string }>('root', `/api/restore-jobs/${again.body.id}`)).body.status ===
        'done',
      30_000,
    );
    const inFolder = await d.get<File[]>('alice', `/api/files?folderId=${folder.id}`);
    expect(inFolder.body).toHaveLength(1);
    expect(inFolder.body[0].id).not.toBe(f.id);
    expect((await d.pool.query("SELECT 1 FROM audit_log WHERE action = 'backup.restore'")).rowCount).toBe(2);
  });

  it('restores a whole folder under a restore folder when no target is given', async () => {
    const folder = (await d.post<Folder>('alice', '/api/folders', { name: 'Archive 2026', parentId: alice }))
      .body;
    const sub = (await d.post<Folder>('alice', '/api/folders', { name: 'Interne', parentId: folder.id }))
      .body;
    const a = await upload('alice', folder.id, 'a.txt', 'AAA');
    const b = await upload('alice', sub.id, 'b.txt', 'BBB');
    const run = await d.app.get(Backups).run();
    await d.del('alice', `/api/folders/${folder.id}`);
    await d.del('alice', '/api/trash');
    await d.jobs.drain();
    const job = (
      await d.post<{ id: string }>('root', `/api/backups/${run.id}/restore`, { itemIds: [folder.id] })
    ).body;
    await waitFor(
      async () =>
        (await d.get<{ status: string }>('root', `/api/restore-jobs/${job.id}`)).body.status === 'done',
      30_000,
    );
    const { restoredFolderId } = (
      await d.get<{ restoredFolderId: string }>('root', `/api/restore-jobs/${job.id}`)
    ).body;
    expect((await d.get<Folder>('root', `/api/folders/${restoredFolderId}`)).body.name).toMatch(
      /^Restauration /,
    );
    expect(text(await d.get('alice', `/api/files/${a.id}/download`))).toBe('AAA');
    expect(text(await d.get('alice', `/api/files/${b.id}/download`))).toBe('BBB');
    expect((await d.get<Folder>('alice', `/api/folders/${folder.id}`)).status).toBe(200);
  });
});

describe('settings, usage, retention', () => {
  it('shows the limits to everybody, the rest and the changes to admins, and rejects invalid values', async () => {
    const asMember = (await d.get<Record<string, unknown>>('bob', '/api/settings')).body;
    expect(asMember).toMatchObject({
      maxFileSizeBytes: 536_870_912_000,
      versionsMax: 100,
      versionsKeepDays: 30,
      trashKeepDays: 30,
    });
    expect(asMember.welcomeTemplateFolderId).toBeUndefined();
    const full = (await d.get<Record<string, unknown>>('root', '/api/settings')).body;
    expect(full).toMatchObject({
      quotaPerUserBytes: null,
      quotaPerTeamBytes: null,
      quotaAlertPercent: 90,
      externalSharing: 'allowed',
      antivirusEnabled: true,
    });
    expect((await d.put('bob', '/api/settings', full)).status).toBe(403);
    expect((await d.put('root', '/api/settings', { ...full, versionsMax: 0 })).status).toBe(400);
    expect((await d.put('root', '/api/settings', { ...full, externalSharing: 'sometimes' })).status).toBe(
      400,
    );
    const saved = await d.put<Record<string, unknown>>('root', '/api/settings', {
      ...full,
      trashKeepDays: 7,
      forbiddenExtensions: ['.BAT', 'scr'],
    });
    expect(saved.body).toMatchObject({ trashKeepDays: 7, forbiddenExtensions: ['bat', 'scr'] });
    await d.put('root', '/api/settings', full);
  });

  it('reports usage per user and per team (admin: everybody, heaviest first) and warns at the alert threshold', async () => {
    const full = (await d.get<Record<string, unknown>>('root', '/api/settings')).body;
    const mine = await d.get<{ user: { usedBytes: number; quotaBytes: number | null } }>(
      'alice',
      '/api/usage',
    );
    expect(mine.body.user.usedBytes).toBeGreaterThan(0);
    expect((await d.get('alice', '/api/usage?scope=all')).status).toBe(403);
    await d.put('root', '/api/settings', { ...full, quotaPerUserBytes: mine.body.user.usedBytes + 10 });
    const all = await d.get<{
      users: Array<{
        id: string;
        usedBytes: number;
        quotaBytes: number;
        heaviestFolders?: Array<{ name: string }>;
      }>;
    }>('root', '/api/usage?scope=all');
    const line = all.body.users.find((u) => u.id === 'alice');
    expect(line?.quotaBytes).toBe(mine.body.user.usedBytes + 10);
    expect(line?.heaviestFolders?.length).toBeGreaterThan(0);
    const todo = await d.get<{ items: Array<{ title: string }> }>('root', '/api/todo');
    expect(todo.body.items.some((i) => i.title.includes('alice') && i.title.includes('quota'))).toBe(true);
    expect((await d.get<{ items: unknown[] }>('bob', '/api/todo')).body.items).toEqual([]);
    await d.put('root', '/api/settings', full);
  });

  it('drops an upload nobody touched for seven days', async () => {
    const start = await d.post<{ id: string }>('alice', '/api/uploads', {
      name: 'abandoned.bin',
      size: 20 * 1024 * 1024,
      mimeType: 'x/y',
      folderId: alice,
    });
    await d.pool.query("UPDATE uploads SET expires_at = now() - interval '1 second' WHERE id = $1", [
      start.body.id,
    ]);
    expect((await d.get('alice', `/api/uploads/${start.body.id}`)).status).toBe(404);
    expect((await d.app.get(Maintenance).run()).uploads).toBeGreaterThanOrEqual(1);
    const second = await d.post<{ id: string }>('alice', '/api/uploads', {
      name: 'cancel.bin',
      size: 5,
      mimeType: 'x/y',
      folderId: alice,
    });
    expect((await d.del('alice', `/api/uploads/${second.body.id}`)).status).toBe(204);
    expect((await d.get('bob', `/api/uploads/${second.body.id}`)).status).toBe(404);
  });

  it('prunes versions past their age but keeps the latest and the named ones', async () => {
    const f = await upload('alice', alice, 'aging.txt', 'one');
    for (const n of ['two', 'three', 'four'])
      await d.call(
        'alice',
        'POST',
        `/api/files/${f.id}/versions`,
        form({}, { name: 'aging.txt', data: n, type: 'text/plain' }),
      );
    await d.patch('alice', `/api/files/${f.id}/versions/1`, { label: 'keep me' });
    await d.pool.query(
      "UPDATE file_versions SET created_at = now() - interval '40 days' WHERE file_id = $1 AND version <= 3",
      [f.id],
    );
    const out = await d.app.get(Maintenance).run();
    expect(out.versions).toBeGreaterThanOrEqual(2);
    const left = await d.get<Array<{ version: number }>>('alice', `/api/files/${f.id}/versions`);
    expect(left.body.map((v) => v.version)).toEqual([4, 1]);
    expect(text(await d.get('alice', `/api/files/${f.id}/versions/1/download`))).toBe('one');
  });
});

describe('accents', () => {
  it('search ignores accents both ways', async () => {
    const f = await upload('alice', alice, 'Assurance décennale.txt', 'La garantie décennale couvre dix ans');
    const plain = await d.get<Hit[]>('alice', '/api/search?q=decennale');
    expect(plain.body.map((h) => h.file.id)).toContain(f.id);
    const accented = await d.get<Hit[]>('alice', `/api/search?q=${encodeURIComponent('GARANTIE DÉCENNALE')}`);
    expect(
      accented.body.find((h) => h.file.id === f.id)?.matches.find((m) => m.in === 'content')?.snippet,
    ).toContain('garantie décennale');
  });
});

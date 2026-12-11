import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { form, startDrive, type TestDrive, text } from './helpers';

interface File {
  id: string;
  urn: string;
  name: string;
  folderId: string;
}
interface Folder {
  id: string;
  urn: string;
  name: string;
}
interface Link {
  id: string;
  url: string;
  status: string;
  passwordProtected: boolean;
  openCount: number;
  expiresAt: string | null;
  kind: string;
  allowDownload: boolean;
}
interface Request {
  id: string;
  targetName?: string | null;
  status: string;
  targetUrn: string;
}

let d: TestDrive;
let alice: string; // alice's personal space

beforeAll(async () => {
  d = await startDrive();
  alice = await d.account('alice');
  for (const u of ['bob', 'carol', 'erin']) await d.account(u);
  await d.member('root', { admin: true });
});
afterAll(() => d.stop());

const upload = async (user: string, folderId: string, name: string, data: string) =>
  (
    await d.call<File>(
      user,
      'POST',
      '/api/files/upload',
      form({ folderId }, { name, data, type: 'text/plain' }),
    )
  ).body;
const folder = async (user: string, parentId: string, name: string) =>
  (await d.post<Folder>(user, '/api/folders', { name, parentId })).body;
const token = (l: Link) => l.url.split('/').pop() as string;
const hours = (n: number) => new Date(Date.now() + n * 3_600_000).toISOString();

describe('internal shares with inheritance (real OpenFGA)', () => {
  it('sharing a folder shares everything below it, at any depth, with the role given', async () => {
    const top = await folder('alice', alice, 'Projet');
    const deep = await folder('alice', top.id, 'Livrables');
    const f = await upload('alice', deep.id, 'plan.txt', 'plan');
    expect((await d.get('bob', `/api/files/${f.id}`)).status).toBe(403);

    expect(
      (await d.post('alice', `/api/folders/${top.id}/shares`, { userId: 'bob', role: 'reader' })).status,
    ).toBe(204);
    expect((await d.get('bob', `/api/files/${f.id}`)).status).toBe(200);
    expect(text(await d.get('bob', `/api/files/${f.id}/download`))).toBe('plan');
    expect((await d.get<Folder>('bob', `/api/folders/${deep.id}`)).status).toBe(200);
    // a reader may not write
    expect((await d.patch('bob', `/api/files/${f.id}`, { name: 'x.txt' })).status).toBe(403);
    expect((await d.post('bob', '/api/folders', { name: 'nope', parentId: deep.id })).status).toBe(403);
    // ...until made an editor
    expect(
      (await d.post('alice', `/api/folders/${top.id}/shares`, { userId: 'bob', role: 'editor' })).status,
    ).toBe(204);
    expect((await d.patch('bob', `/api/files/${f.id}`, { name: 'plan-v2.txt' })).status).toBe(200);
    // but an editor still cannot share or trash: only the owner does
    expect((await d.post('bob', `/api/files/${f.id}/shares`, { userId: 'carol' })).status).toBe(403);
    expect((await d.del('bob', `/api/files/${f.id}`)).status).toBe(403);

    // the owner sees the direct share on the folder and the inherited one on the file
    const onFile = await d.get<
      Array<{ kind: string; id: string; role: string; inheritedFromUrn: string | null }>
    >('alice', `/api/files/${f.id}/shares`);
    expect(onFile.body).toEqual(
      expect.arrayContaining([{ kind: 'user', id: 'bob', role: 'editor', inheritedFromUrn: top.urn }]),
    );
    expect(onFile.body.find((s) => s.role === 'owner')).toMatchObject({
      id: 'alice',
      inheritedFromUrn: null,
    });

    // it shows in "shared with me", not in bob's own spaces
    const shared = await d.get<Array<{ kind: string; folder?: Folder }>>('bob', '/api/shared-with-me');
    expect(shared.body.map((i) => i.folder?.id)).toContain(top.id);

    // revoking takes effect at once, everywhere below
    expect((await d.del('alice', `/api/folders/${top.id}/shares?userId=bob`)).status).toBe(204);
    expect((await d.get('bob', `/api/files/${f.id}`)).status).toBe(403);
    expect((await d.del('alice', `/api/folders/${top.id}/shares?userId=bob`)).status).toBe(204); // idempotent
    expect(
      (await d.post('alice', `/api/folders/${top.id}/shares`, { userId: 'bob', teamId: 't' })).status,
    ).toBe(400);
    expect(
      (await d.post('alice', `/api/folders/${top.id}/shares`, { teamId: 'eng', role: 'owner' })).status,
    ).toBe(400);
  });

  it('a share of a file with a user emits file.shared, a share with a team writes the tuple but no event', async () => {
    await d.grant([{ user: 'user:carol', relation: 'member', object: 'team:eng' }]);
    const f = await upload('alice', alice, 'team.txt', 't');
    expect(
      (await d.post('alice', `/api/files/${f.id}/shares`, { teamId: 'eng', role: 'editor' })).status,
    ).toBe(204);
    expect((await d.patch('carol', `/api/files/${f.id}`, { name: 'by-team.txt' })).status).toBe(200);
    expect((await d.get('erin', `/api/files/${f.id}`)).status).toBe(403);
    expect((await d.outbox('app.tunako.drive.file.shared')).some((e) => e.subject === f.urn)).toBe(false);
    await d.post('alice', `/api/files/${f.id}/shares`, { userId: 'erin', role: 'reader' });
    const events = (await d.outbox('app.tunako.drive.file.shared')).filter((e) => e.subject === f.urn);
    expect(events.map((e) => e.envelope.data.userId)).toEqual(['erin']);
    // the same share again is a no-op: no second event
    await d.post('alice', `/api/files/${f.id}/shares`, { userId: 'erin', role: 'reader' });
    expect((await d.outbox('app.tunako.drive.file.shared')).filter((e) => e.subject === f.urn)).toHaveLength(
      1,
    );
    const shares = await d.get<Array<{ kind: string; id: string }>>('alice', `/api/files/${f.id}/shares`);
    expect(shares.body).toEqual(
      expect.arrayContaining([expect.objectContaining({ kind: 'team', id: 'eng' })]),
    );
    expect((await d.del('alice', `/api/files/${f.id}/shares?teamId=eng`)).status).toBe(204);
    expect((await d.get('carol', `/api/files/${f.id}`)).status).toBe(403);
  });
});

describe('cards for drive:file and drive:folder', () => {
  it('answers 200 for a viewer, 403 with nothing for a stranger, 404 for a missing object', async () => {
    const f = await upload('alice', alice, 'card.txt', 'the preview of the card');
    const ok = await d.get<Record<string, string>>(
      'alice',
      `/api/refs/describe?urn=${encodeURIComponent(f.urn)}`,
    );
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({
      app: 'drive',
      type: 'file',
      title: 'card.txt',
      state: 'available',
      preview: 'the preview of the card',
    });
    expect(ok.body.url).toBe(`http://localhost:5103/r/${f.urn}`);

    const denied = await d.get<Record<string, unknown>>(
      'erin',
      `/api/refs/describe?urn=${encodeURIComponent(f.urn)}`,
    );
    expect(denied.status).toBe(403);
    expect(denied.body).toEqual({ urn: f.urn, restricted: true });

    const ghost = `urn:tunako:acme:drive:file:${crypto.randomUUID()}`;
    await d.grant([{ user: 'user:alice', relation: 'owner', object: `file:${ghost.split(':').pop()}` }]);
    const missing = await d.get<Record<string, unknown>>(
      'alice',
      `/api/refs/describe?urn=${encodeURIComponent(ghost)}`,
    );
    expect(missing.status).toBe(404);
    expect(missing.body).toEqual({ urn: ghost, missing: true });
    // for a stranger, a missing file looks exactly like a restricted one
    const strangerGhost = await d.get('erin', `/api/refs/describe?urn=${encodeURIComponent(ghost)}`);
    expect(strangerGhost.status).toBe(403);

    const fd = await folder('alice', alice, 'Cards');
    expect(
      (await d.get<Record<string, string>>('alice', `/api/refs/describe?urn=${encodeURIComponent(fd.urn)}`))
        .body,
    ).toMatchObject({ type: 'folder', title: 'Cards' });
    // trashed: other apps turn the card into "file deleted"
    await d.del('alice', `/api/files/${f.id}`);
    expect(
      (await d.get<Record<string, string>>('alice', `/api/refs/describe?urn=${encodeURIComponent(f.urn)}`))
        .body.state,
    ).toBe('trashed');
    expect((await d.get('alice', '/api/refs/describe?urn=nonsense')).status).toBe(400);
    expect(
      (
        await d.get(
          'alice',
          `/api/refs/describe?urn=${encodeURIComponent('urn:tunako:acme:chat:message:abc')}`,
        )
      ).status,
    ).toBe(404);
  });
});

describe('external links', () => {
  it('opens with a password, counts openings, expires, is revoked, and lands in the activity', async () => {
    const f = await upload('alice', alice, 'contract.txt', 'secret terms');
    const made = await d.post<Link>('alice', `/api/files/${f.id}/links`, {
      expiresAt: hours(2),
      password: 'correct horse',
      allowDownload: true,
    });
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject({
      kind: 'file',
      status: 'active',
      passwordProtected: true,
      openCount: 0,
    });
    expect(made.body.url).toMatch(/^http:\/\/localhost:5103\/l\/.{20,}$/);
    expect(
      (await d.outbox('app.tunako.drive.link.created')).find((e) => e.subject === f.urn)?.envelope.data,
    ).toMatchObject({ passwordProtected: true, kind: 'file' });
    const t = token(made.body);

    // no account, no token: a bearer is not needed
    const none = await d.get<{ passwordRequired: boolean }>(null, `/api/public/links/${t}`);
    expect(none.status).toBe(401);
    expect(none.body).toEqual({ passwordRequired: true });
    expect(
      (
        await d.call(null, 'GET', `/api/public/links/${t}`, undefined, {
          'x-link-password': 'wrong password',
        })
      ).status,
    ).toBe(401);
    const open = await d.call<{ kind: string; name: string }>(
      null,
      'GET',
      `/api/public/links/${t}`,
      undefined,
      { 'x-link-password': 'correct horse' },
    );
    expect(open.status).toBe(200);
    expect(open.body).toMatchObject({ kind: 'file', name: 'contract.txt', allowDownload: true });
    const dl = await d.call(null, 'GET', `/api/public/links/${t}/download`, undefined, {
      'x-link-password': 'correct horse',
    });
    expect(text(dl)).toBe('secret terms');
    expect((await d.get<Link[]>('alice', `/api/files/${f.id}/links`)).body[0]).toMatchObject({
      openCount: 1,
    });
    const act = await d.get<{ items: Array<{ action: string; actorId: string | null }> }>(
      'alice',
      `/api/files/${f.id}/activity`,
    );
    expect(act.body.items).toEqual(
      expect.arrayContaining([expect.objectContaining({ action: 'link-opened', actorId: null })]),
    );

    // download can be switched off
    await d.patch('alice', `/api/links/${made.body.id}`, { allowDownload: false });
    expect(
      (
        await d.call(null, 'GET', `/api/public/links/${t}/download`, undefined, {
          'x-link-password': 'correct horse',
        })
      ).status,
    ).toBe(403);
    // the password can be removed
    expect(
      (await d.patch<Link>('alice', `/api/links/${made.body.id}`, { password: null })).body.passwordProtected,
    ).toBe(false);
    expect((await d.get(null, `/api/public/links/${t}`)).status).toBe(200);

    // expiry
    await d.pool.query("UPDATE links SET expires_at = now() - interval '1 minute' WHERE id = $1", [
      made.body.id,
    ]);
    expect((await d.get(null, `/api/public/links/${t}`)).status).toBe(410);
    expect((await d.get<Link[]>('alice', `/api/files/${f.id}/links`)).body[0].status).toBe('expired');
    // moving the date forward revives it
    expect(
      (await d.patch<Link>('alice', `/api/links/${made.body.id}`, { expiresAt: hours(1) })).body.status,
    ).toBe('active');
    expect((await d.get(null, `/api/public/links/${t}`)).status).toBe(200);
    // a past date is refused
    expect(
      (await d.patch('alice', `/api/links/${made.body.id}`, { expiresAt: '2020-01-01T00:00:00Z' })).status,
    ).toBe(400);

    // only the owner of the target changes or revokes it
    expect((await d.del('bob', `/api/links/${made.body.id}`)).status).toBe(403);
    expect((await d.del('alice', `/api/links/${made.body.id}`)).status).toBe(204);
    expect((await d.del('alice', `/api/links/${made.body.id}`)).status).toBe(204);
    expect((await d.get(null, `/api/public/links/${t}`)).status).toBe(410);
    expect((await d.get(null, '/api/public/links/does-not-exist')).status).toBe(404);
    // a short password is refused
    expect((await d.post('alice', `/api/files/${f.id}/links`, { password: 'short' })).status).toBe(400);
  });

  it('a trashed target stops answering and works again once restored; a suspended owner suspends the link', async () => {
    const f = await upload('alice', alice, 'brief.txt', 'brief');
    const l = (await d.post<Link>('alice', `/api/files/${f.id}/links`, { expiresAt: hours(1) })).body;
    await d.del('alice', `/api/files/${f.id}`);
    expect((await d.get(null, `/api/public/links/${token(l)}`)).status).toBe(410);
    await d.post('alice', `/api/files/${f.id}/restore`);
    expect((await d.get(null, `/api/public/links/${token(l)}`)).status).toBe(200);
    await d.pool.query("INSERT INTO disabled_users (user_id) VALUES ('alice')");
    expect((await d.get(null, `/api/public/links/${token(l)}`)).status).toBe(410);
    await d.pool.query("DELETE FROM disabled_users WHERE user_id = 'alice'");
    expect((await d.get(null, `/api/public/links/${token(l)}`)).status).toBe(200);
  });

  it('a folder link browses sub-folders and downloads only files inside the folder', async () => {
    const top = await folder('alice', alice, 'Pour le client');
    const sub = await folder('alice', top.id, 'Annexes');
    const inTop = await upload('alice', top.id, 'a.txt', 'A');
    const inSub = await upload('alice', sub.id, 'b.txt', 'B');
    const outside = await upload('alice', alice, 'c.txt', 'C');
    const l = (await d.post<Link>('alice', `/api/folders/${top.id}/links`, { expiresAt: hours(5) })).body;
    const root = await d.get<{ items: Array<{ id: string; kind: string }> }>(
      null,
      `/api/public/links/${token(l)}`,
    );
    expect(root.body.items.map((i) => i.id).sort()).toEqual([inTop.id, sub.id].sort());
    const inner = await d.get<{ items: Array<{ id: string }> }>(
      null,
      `/api/public/links/${token(l)}?folderId=${sub.id}`,
    );
    expect(inner.body.items.map((i) => i.id)).toEqual([inSub.id]);
    expect((await d.get(null, `/api/public/links/${token(l)}?folderId=${alice}`)).status).toBe(404);
    expect(text(await d.get(null, `/api/public/links/${token(l)}/download?fileId=${inSub.id}`))).toBe('B');
    expect((await d.get(null, `/api/public/links/${token(l)}/download?fileId=${outside.id}`)).status).toBe(
      404,
    );
  });

  it('the organization policy: cap on lifetime, approval by an admin, or forbidden', async () => {
    const f = await upload('alice', alice, 'policy.txt', 'p');
    const s = (await d.get<Record<string, unknown>>('root', '/api/settings')).body;
    const set = (patch: object) => d.put('root', '/api/settings', { ...s, ...patch });

    await set({ externalLinkMaxDays: 7 });
    expect((await d.post('alice', `/api/files/${f.id}/links`, { expiresAt: hours(24 * 30) })).status).toBe(
      400,
    );
    expect((await d.post('alice', `/api/files/${f.id}/links`, {})).status).toBe(400); // no expiry at all
    expect((await d.post('alice', `/api/files/${f.id}/links`, { expiresAt: hours(24) })).status).toBe(201);

    await set({ externalLinkMaxDays: null, externalSharing: 'approval' });
    const before = (await d.outbox('app.tunako.drive.link.created')).length;
    const pending = (await d.post<Link>('alice', `/api/files/${f.id}/links`, {})).body;
    expect(pending.status).toBe('pending-approval');
    expect((await d.outbox('app.tunako.drive.link.created')).length).toBe(before); // announced at approval
    expect((await d.get(null, `/api/public/links/${token(pending)}`)).status).toBe(410);
    expect((await d.get('alice', '/api/links')).status).toBe(403);
    const todo = await d.get<{
      count: number;
      items: Array<{ title: string; actions: Array<{ id: string; path: string }> }>;
    }>('root', '/api/todo');
    const item = todo.body.items.find((i) =>
      i.actions.some((a) => a.path === `/api/links/${pending.id}/approve`),
    );
    expect(item).toBeTruthy();
    expect(
      (await d.get<Link[]>('root', '/api/links?status=pending-approval')).body.map((l) => l.id),
    ).toContain(pending.id);
    expect((await d.post('alice', `/api/links/${pending.id}/approve`)).status).toBe(403);
    expect((await d.post<Link>('root', `/api/links/${pending.id}/approve`)).body.status).toBe('active');
    expect((await d.outbox('app.tunako.drive.link.created')).length).toBe(before + 1);
    expect((await d.get(null, `/api/public/links/${token(pending)}`)).status).toBe(200);
    expect((await d.post('root', `/api/links/${pending.id}/reject`)).status).toBe(409);
    const second = (await d.post<Link>('alice', `/api/files/${f.id}/links`, {})).body;
    expect((await d.post<Link>('root', `/api/links/${second.id}/reject`)).body.status).toBe('rejected');
    expect((await d.post('root', `/api/links/${second.id}/approve`)).status).toBe(409);

    // a folder can override: forbidden here although the organization asks for approval
    const closed = await folder('alice', alice, 'Interne');
    const g = await upload('alice', closed.id, 'g.txt', 'g');
    await d.patch('root', `/api/folders/${closed.id}`, { externalSharing: 'forbidden' });
    expect((await d.patch('alice', `/api/folders/${closed.id}`, { externalSharing: 'allowed' })).status).toBe(
      403,
    ); // admin only
    expect((await d.post('alice', `/api/files/${g.id}/links`, {})).status).toBe(403);

    await set({ externalSharing: 'forbidden' });
    expect((await d.post('alice', `/api/files/${f.id}/links`, { expiresAt: hours(1) })).status).toBe(403);
    expect((await d.get(null, `/api/public/links/${token(pending)}`)).status).toBe(410); // existing links stop at once
    await set({});
  });
});

describe('deposit links', () => {
  it('lets an outsider drop files into a folder without seeing it, owned by the link creator', async () => {
    const box = await folder('alice', alice, 'Boite de depot');
    const noExpiry = await d.post('alice', `/api/folders/${box.id}/deposit-links`, {});
    expect(noExpiry.status).toBe(400);
    const made = await d.post<Link>('alice', `/api/folders/${box.id}/deposit-links`, {
      expiresAt: hours(3),
      password: 'depot-secret',
      maxFileSizeBytes: 100,
    });
    expect(made.status).toBe(201);
    expect(made.body.kind).toBe('deposit');
    expect(made.body.url).toContain('/d/');
    const t = token(made.body);
    const pw = { 'x-link-password': 'depot-secret' };
    expect((await d.get(null, `/api/public/deposits/${t}`)).status).toBe(401);
    const info = await d.call<{ folderName: string; maxFileSizeBytes: number }>(
      null,
      'GET',
      `/api/public/deposits/${t}`,
      undefined,
      pw,
    );
    expect(info.body).toMatchObject({ folderName: 'Boite de depot', maxFileSizeBytes: 100 });
    // a deposit link does not open as a read link, and a read link does not accept deposits
    expect((await d.get(null, `/api/public/links/${t}`)).status).toBe(404);

    const ok = await d.call<{ name: string; size: number }>(
      null,
      'POST',
      `/api/public/deposits/${t}`,
      form({}, { name: 'cv.txt', data: 'my cv' }),
      pw,
    );
    expect(ok.status).toBe(201);
    expect(ok.body).toEqual({ name: 'cv.txt', size: 5 });
    expect(
      (
        await d.call(
          null,
          'POST',
          `/api/public/deposits/${t}`,
          form({}, { name: 'big.txt', data: 'x'.repeat(500) }),
          pw,
        )
      ).status,
    ).toBe(413);
    expect(
      (
        await d.call(null, 'POST', `/api/public/deposits/${t}`, form({}, { name: 'cv.txt', data: 'x' }), {
          'x-link-password': 'nope nope',
        })
      ).status,
    ).toBe(401);

    const inFolder = await d.get<Array<{ name: string; ownerId: string; scanStatus: string }>>(
      'alice',
      `/api/files?folderId=${box.id}`,
    );
    expect(inFolder.body).toEqual([expect.objectContaining({ name: 'cv.txt', ownerId: 'alice' })]);
    expect((await d.get<Link[]>('alice', `/api/folders/${box.id}/deposit-links`)).body).toHaveLength(1);
    // the visitor still cannot read what is in the folder
    expect((await d.get(null, `/api/public/links/${t}`)).status).toBe(404);

    await d.pool.query("UPDATE links SET expires_at = now() - interval '1 second' WHERE id = $1", [
      made.body.id,
    ]);
    expect(
      (await d.call(null, 'POST', `/api/public/deposits/${t}`, form({}, { name: 'late.txt', data: 'x' }), pw))
        .status,
    ).toBe(410);
    // an archived folder takes no deposit
    await d.patch('alice', `/api/links/${made.body.id}`, { expiresAt: hours(1) });
    await d.post('alice', `/api/folders/${box.id}/archive`);
    expect(
      (await d.call(null, 'POST', `/api/public/deposits/${t}`, form({}, { name: 'arch.txt', data: 'x' }), pw))
        .status,
    ).toBe(403);
  });
});

describe('access requests', () => {
  it('a stranger asks, the owner sees it in the To do list and approves in one click, and the share is written', async () => {
    const f = await upload('alice', alice, 'secret-plan.txt', 'for few eyes');
    expect((await d.get('erin', `/api/files/${f.id}`)).status).toBe(403);
    const asked = await d.post<Request>('erin', '/api/access-requests', {
      urn: f.urn,
      role: 'reader',
      message: 'Je prepare le dossier',
    });
    expect(asked.status).toBe(201);
    expect(asked.body.status).toBe('pending');
    expect(asked.body.targetName).toBeUndefined(); // the requester learns nothing about the item
    // asking twice does not duplicate
    expect((await d.post<Request>('erin', '/api/access-requests', { urn: f.urn })).body.id).toBe(
      asked.body.id,
    );
    // an unknown id gets the very same answer
    expect(
      (
        await d.post('erin', '/api/access-requests', {
          urn: `urn:tunako:acme:drive:file:${crypto.randomUUID()}`,
        })
      ).status,
    ).toBe(201);
    expect(
      (await d.post('erin', '/api/access-requests', { urn: 'urn:tunako:acme:chat:message:abc' })).status,
    ).toBe(400);

    const inbox = await d.get<Request[]>('alice', '/api/access-requests');
    expect(inbox.body.find((r) => r.id === asked.body.id)).toMatchObject({
      targetName: 'secret-plan.txt',
      status: 'pending',
    });
    expect(
      (await d.get<Request[]>('carol', '/api/access-requests')).body.some((r) => r.id === asked.body.id),
    ).toBe(false);
    expect(
      (await d.get<Request[]>('erin', '/api/access-requests?scope=sent')).body.map((r) => r.id),
    ).toContain(asked.body.id);

    const todo = await d.get<{
      count: number;
      items: Array<{ urn: string; actions: Array<{ id: string; method: string; path: string }> }>;
    }>('alice', '/api/todo');
    const item = todo.body.items.find((i) => i.urn === f.urn) as {
      actions: Array<{ id: string; method: string; path: string }>;
    };
    expect(item.actions.map((a) => a.id)).toEqual(['approve', 'refuse']);
    // "Approve" in Home is the very call the item carries
    const approve = item.actions[0];
    expect((await d.call('carol', approve.method, approve.path, {})).status).toBe(403);
    const done = await d.call<Request>('alice', approve.method, approve.path, {});
    expect(done.status).toBe(200);
    expect(done.body.status).toBe('approved');
    expect((await d.get('erin', `/api/files/${f.id}`)).status).toBe(200);
    expect(
      (await d.outbox('app.tunako.drive.file.shared')).some(
        (e) => e.subject === f.urn && e.envelope.data.userId === 'erin',
      ),
    ).toBe(true);
    expect((await d.post('alice', `/api/access-requests/${asked.body.id}/approve`)).status).toBe(200); // idempotent
    expect((await d.post('alice', `/api/access-requests/${asked.body.id}/refuse`)).status).toBe(409);
  });

  it('the owner can refuse, or grant less than was asked', async () => {
    const f = await upload('alice', alice, 'less.txt', 'x');
    const r1 = (await d.post<Request>('erin', '/api/access-requests', { urn: f.urn, role: 'editor' })).body;
    expect(
      (await d.post<Request>('alice', `/api/access-requests/${r1.id}/approve`, { role: 'reader' })).body
        .status,
    ).toBe('approved');
    expect((await d.get('erin', `/api/files/${f.id}`)).status).toBe(200);
    expect((await d.patch('erin', `/api/files/${f.id}`, { name: 'y.txt' })).status).toBe(403);
    const g = await upload('alice', alice, 'no.txt', 'x');
    const r2 = (await d.post<Request>('bob', '/api/access-requests', { urn: g.urn })).body;
    expect((await d.post<Request>('alice', `/api/access-requests/${r2.id}/refuse`)).body.status).toBe(
      'refused',
    );
    expect((await d.get('bob', `/api/files/${g.id}`)).status).toBe(403);
    expect((await d.post('alice', `/api/access-requests/${r2.id}/approve`)).status).toBe(409);
  });
});

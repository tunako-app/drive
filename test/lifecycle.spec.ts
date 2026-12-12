import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { form, startDrive, type TestDrive, waitFor } from './helpers';

interface Folder {
  id: string;
  urn: string;
  name: string;
  spaceKind?: string;
  ownerId: string | null;
  teamId: string | null;
}

let d: TestDrive;
const org = 'acme';
const urn = (app: string, type: string, id: string) => `urn:tunako:${org}:${app}:${type}:${id}`;
const refs: never[] = [];

beforeAll(async () => {
  d = await startDrive();
  await d.member('root', { admin: true });
});
afterAll(() => d.stop());

describe('spaces created from events', () => {
  it('has a company space (readable by members, editable by admins) and an HR space from the start', async () => {
    await d.member('ann');
    const spaces = (await d.get<Folder[]>('ann', '/api/spaces')).body;
    expect(spaces.map((s) => s.spaceKind)).toContain('company');
    expect(spaces.map((s) => s.spaceKind)).not.toContain('hr'); // the HR role only
    const company = spaces.find((s) => s.spaceKind === 'company') as Folder;
    expect(company.ownerId).toBeNull();
    expect((await d.post('ann', '/api/folders', { name: 'x', parentId: company.id })).status).toBe(403);
    expect((await d.post('root', '/api/folders', { name: 'Procedures', parentId: company.id })).status).toBe(
      201,
    );
    expect((await d.get('ann', `/api/folders?parentId=${company.id}`)).status).toBe(200);
  });

  it('creates a team space when a People team appears (ID team.created, origin people), editable by its members', async () => {
    await d.grant([{ user: 'user:ann', relation: 'member', object: 'team:commerce' }]);
    await d.member('zed');
    await d.publish('app.tunako.id.team.created', urn('id', 'team', 'commerce'), {
      teamUrn: urn('id', 'team', 'commerce'),
      name: 'Commerce',
      origin: 'people',
      peopleTeamUrn: urn('people', 'team', 'p1'),
      refs,
    } as never);
    const spaces = (await d.get<Folder[]>('ann', '/api/spaces')).body;
    const team = spaces.find((s) => s.spaceKind === 'team') as Folder;
    expect(team).toMatchObject({ name: 'Commerce', teamId: 'commerce', ownerId: null });
    expect((await d.post('ann', '/api/folders', { name: 'Devis', parentId: team.id })).status).toBe(201);
    expect((await d.get<Folder[]>('zed', '/api/spaces')).body.map((s) => s.spaceKind)).not.toContain('team');
    // a manual group is not a team space, and a replay changes nothing
    await d.publish('app.tunako.id.team.created', urn('id', 'team', 'manual'), {
      teamUrn: urn('id', 'team', 'manual'),
      name: 'Club',
      origin: 'manual',
      peopleTeamUrn: null,
      refs,
    } as never);
    await d.publish('app.tunako.id.team.created', urn('id', 'team', 'commerce'), {
      teamUrn: urn('id', 'team', 'commerce'),
      name: 'Commerce',
      origin: 'people',
      peopleTeamUrn: null,
      refs,
    } as never);
    const all = (await d.pool.query("SELECT * FROM folders WHERE space_kind = 'team'")).rows;
    expect(all).toHaveLength(1);
    expect((await d.outbox('app.tunako.drive.folder.created')).some((e) => e.subject === team.urn)).toBe(
      true,
    );
    // a team member can upload and the team space shows the team as editor
    const up = await d.call<{ id: string }>(
      'ann',
      'POST',
      '/api/files/upload',
      form({ folderId: team.id }, { name: 't.txt', data: 't' }),
    );
    expect(up.status).toBe(201);
    const shares = (
      await d.get<Array<{ kind: string; id: string; role: string }>>('root', `/api/folders/${team.id}/shares`)
    ).body;
    expect(shares).toEqual(
      expect.arrayContaining([{ kind: 'team', id: 'commerce', role: 'editor', inheritedFromUrn: null }]),
    );
  });

  it('creates a personal space and a welcome folder when an account appears, and reports it to People', async () => {
    await d.member('lea');
    const employee = urn('people', 'employee', 'e-lea');
    await d.publish('app.tunako.id.user.created', urn('id', 'user', 'lea'), {
      userUrn: urn('id', 'user', 'lea'),
      userId: 'lea',
      name: 'Lea Martin',
      email: 'lea@acme.test',
      kind: 'person',
      status: 'active',
      employeeUrn: employee,
      refs,
    } as never);
    const spaces = (await d.get<Folder[]>('lea', '/api/spaces')).body;
    const personal = spaces.find((s) => s.spaceKind === 'personal') as Folder;
    expect(personal.ownerId).toBe('lea');
    expect(spaces[0].id).toBe(personal.id); // personal first
    const kids = (await d.get<Folder[]>('lea', `/api/folders?parentId=${personal.id}`)).body;
    expect(kids.map((k) => k.name)).toEqual(['Bienvenue']);
    expect(kids[0].ownerId).toBe('lea');
    // nobody else sees it, not even an admin's space list
    expect((await d.get<Folder[]>('root', '/api/spaces')).body.some((s) => s.id === personal.id)).toBe(false);
    // the person's lifecycle report carries the URNs of what Drive made
    const report = (await d.outbox('app.tunako.drive.lifecycle.reported')).find(
      (e) => e.subject === employee,
    ) as { envelope: { data: Record<string, unknown> } };
    expect(report.envelope.data).toMatchObject({
      employeeUrn: employee,
      phase: 'arrival',
      status: 'done',
      reason: null,
    });
    const urns = report.envelope.data.urns as Record<string, string>;
    expect(urns.personalSpace).toBe(personal.urn);
    expect(urns.welcomeFolder).toBe(kids[0].urn);
    expect(urns.hrFolder).toMatch(/:drive:folder:/);
  });

  it('copies the welcome template folder into the welcome folder of each arrival', async () => {
    await d.account('tpl');
    const mine = (await d.get<Folder[]>('tpl', '/api/spaces')).body[0];
    const tpl = (await d.post<Folder>('tpl', '/api/folders', { name: 'Modele accueil', parentId: mine.id }))
      .body;
    await d.call(
      'tpl',
      'POST',
      '/api/files/upload',
      form({ folderId: tpl.id }, { name: 'Bienvenue.txt', data: 'hello new colleague' }),
    );
    const settings = (await d.get<Record<string, unknown>>('root', '/api/settings')).body;
    await d.put('root', '/api/settings', { ...settings, welcomeTemplateFolderId: tpl.id });
    await d.member('nina');
    await d.publish('app.tunako.id.user.created', urn('id', 'user', 'nina'), {
      userUrn: urn('id', 'user', 'nina'),
      userId: 'nina',
      name: 'Nina',
      email: 'n@acme.test',
      kind: 'person',
      employeeUrn: null,
      refs,
    } as never);
    const space = (await d.get<Folder[]>('nina', '/api/spaces')).body[0];
    const welcome = (await d.get<Folder[]>('nina', `/api/folders?parentId=${space.id}`)).body[0];
    const files = (
      await d.get<Array<{ name: string; ownerId: string }>>('nina', `/api/files?folderId=${welcome.id}`)
    ).body;
    expect(files).toEqual([expect.objectContaining({ name: 'Bienvenue.txt', ownerId: 'nina' })]);
    await d.put('root', '/api/settings', settings);
  });

  it('makes one HR folder per employee in the HR space, readable by the hr role only', async () => {
    await d.member('hrbob', { hr: true });
    await d.member('mgr');
    const employee = urn('people', 'employee', 'e-max');
    const joined = {
      employeeUrn: employee,
      userId: null,
      name: 'Max Durand',
      jobTitle: 'Carpenter',
      teamUrn: null,
      managerId: null,
      startDate: '2026-12-14',
      refs,
    };
    await d.publish('app.tunako.people.employee.joined', employee, joined as never);
    await d.publish('app.tunako.people.employee.joined', employee, joined as never); // People retries: still one folder
    const hrSpace = (await d.get<Folder[]>('hrbob', '/api/spaces')).body.find(
      (s) => s.spaceKind === 'hr',
    ) as Folder;
    const folders = (await d.get<Folder[]>('hrbob', `/api/folders?parentId=${hrSpace.id}`)).body.filter(
      (f) => f.name === 'Max Durand',
    );
    expect(folders.filter((f) => f.name === 'Max Durand')).toHaveLength(1);
    expect(
      (await d.post('hrbob', '/api/folders', { name: 'Contrats', parentId: folders[0].id })).status,
    ).toBe(201);
    expect((await d.get('mgr', `/api/folders/${folders[0].id}`)).status).toBe(403);
    const report = (await d.outbox('app.tunako.drive.lifecycle.reported')).filter(
      (e) => e.subject === employee,
    );
    expect(report.length).toBeGreaterThan(0);
    expect(report[0].envelope.data.urns).toEqual({
      hrFolder: folders.find((f) => f.name === 'Max Durand')?.urn,
    });
    // the account arrives later: the personal space and the welcome folder follow, on the same HR folder
    await d.member('max');
    await d.publish('app.tunako.id.user.created', urn('id', 'user', 'max'), {
      userUrn: urn('id', 'user', 'max'),
      userId: 'max',
      name: 'Max Durand',
      email: 'm@acme.test',
      kind: 'person',
      employeeUrn: employee,
      refs,
    } as never);
    expect((await d.pool.query('SELECT 1 FROM folders WHERE employee_urn = $1', [employee])).rowCount).toBe(
      1,
    );
    const last = (await d.outbox('app.tunako.drive.lifecycle.reported'))
      .filter((e) => e.subject === employee)
      .pop();
    expect(Object.keys(last?.envelope.data.urns as Record<string, string>).sort()).toEqual([
      'hrFolder',
      'personalSpace',
      'welcomeFolder',
    ]);
  });
});

describe('departure and suspension', () => {
  it("hands the leaver's personal space and what they own to the successor, ownership included", async () => {
    await d.account('pat');
    await d.account('boss');
    const pat = (await d.get<Folder[]>('pat', '/api/spaces')).body[0];
    const f = (
      await d.call<{ id: string }>(
        'pat',
        'POST',
        '/api/files/upload',
        form({ folderId: pat.id }, { name: 'dossier.txt', data: 'd' }),
      )
    ).body;
    expect((await d.get('boss', `/api/files/${f.id}`)).status).toBe(403);
    const employee = urn('people', 'employee', 'e-pat');
    await d.publish('app.tunako.people.employee.left', employee, {
      employeeUrn: employee,
      userId: 'pat',
      endDate: '2026-12-11',
      immediate: true,
      successors: { drive: 'boss' },
      refs,
    } as never);
    await d.jobs.drain();
    expect((await d.get('boss', `/api/files/${f.id}`)).status).toBe(200);
    expect((await d.post('boss', `/api/files/${f.id}/shares`, { userId: 'zed' })).status).toBe(204); // an owner's right
    expect((await d.get('pat', `/api/files/${f.id}`)).status).toBe(403);
    expect(
      (await d.pool.query('SELECT owner_id FROM folders WHERE id = $1', [pat.id])).rows[0].owner_id,
    ).toBe('boss');
    const report = (await d.outbox('app.tunako.drive.lifecycle.reported'))
      .filter((e) => e.subject === employee)
      .pop() as { envelope: { data: Record<string, unknown> } };
    expect(report.envelope.data).toMatchObject({ phase: 'departure', status: 'done' });
  });

  it('a scheduled departure hands over at its date, not when it is recorded; no successor is reported as failed', async () => {
    await d.account('quinn');
    await d.account('lead');
    const employee = urn('people', 'employee', 'e-quinn');
    const later = new Date(Date.now() + 3_600_000).toISOString();
    await d.publish('app.tunako.people.employee.left', employee, {
      employeeUrn: employee,
      userId: 'quinn',
      endDate: '2026-12-31',
      endsAt: later,
      successors: { drive: 'lead' },
      refs,
    } as never);
    const job = (
      await d.pool.query(
        "SELECT run_at FROM jobs WHERE kind = 'transfer-ownership' AND payload->>'fromUserId' = 'quinn'",
      )
    ).rows[0];
    expect(new Date(job.run_at).getTime()).toBeGreaterThan(Date.now() + 3_000_000);
    const other = urn('people', 'employee', 'e-none');
    await d.publish('app.tunako.people.employee.left', other, {
      employeeUrn: other,
      userId: 'zed',
      endDate: '2026-12-11',
      refs,
    } as never);
    const failed = (await d.outbox('app.tunako.drive.lifecycle.reported')).find(
      (e) => e.subject === other,
    ) as { envelope: { data: Record<string, unknown> } };
    expect(failed.envelope.data).toMatchObject({ phase: 'departure', status: 'failed' });
    expect(failed.envelope.data.reason).toMatch(/successor/);
  });

  it('suspends the external links of a disabled account and brings them back when it is enabled', async () => {
    const space = await d.account('sue');
    const f = (
      await d.call<{ id: string }>(
        'sue',
        'POST',
        '/api/files/upload',
        form({ folderId: space }, { name: 'l.txt', data: 'l' }),
      )
    ).body;
    const link = (
      await d.post<{ url: string }>('sue', `/api/files/${f.id}/links`, {
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      })
    ).body;
    const t = link.url.split('/').pop();
    expect((await d.get(null, `/api/public/links/${t}`)).status).toBe(200);
    await d.publish('app.tunako.id.user.disabled', urn('id', 'user', 'sue'), {
      userUrn: urn('id', 'user', 'sue'),
      userId: 'sue',
      reason: 'suspended',
      refs,
    } as never);
    expect((await d.get(null, `/api/public/links/${t}`)).status).toBe(410);
    await d.publish('app.tunako.id.user.enabled', urn('id', 'user', 'sue'), {
      userUrn: urn('id', 'user', 'sue'),
      userId: 'sue',
      refs,
    } as never);
    await waitFor(async () => (await d.get(null, `/api/public/links/${t}`)).status === 200);
  });

  it('answers a privacy request from Home', async () => {
    const req = urn('home', 'request', 'r1');
    await d.publish('app.tunako.home.privacy.requested', req, {
      requestUrn: req,
      kind: 'access',
      subjectUserId: 'sue',
      refs,
    } as never);
    const out = (await d.outbox('app.tunako.drive.privacy.reported')).find((e) => e.subject === req);
    expect(out?.envelope.data).toMatchObject({
      requestUrn: req,
      app: 'drive',
      status: 'done',
      exportFileUrn: null,
    });
  });
});

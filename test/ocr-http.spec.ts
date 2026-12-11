import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { form, startDrive, type TestDrive, waitFor } from './helpers';

// The OCR engine of Invoicerr (`ghcr.io/invoicerr-app/ocr-image`) is reused through its HTTP contract:
// `POST {url}/ocr`, raw bytes in, text/plain out. A stand-in speaks it here; the real engine is a container.
let d: TestDrive;
let engine: ReturnType<typeof createServer>;
const received: Array<{ type: string | undefined; bytes: number }> = [];

beforeAll(async () => {
  engine = createServer((req, res) => {
    let bytes = 0;
    req.on('data', (c) => {
      bytes += c.length;
    });
    req.on('end', () => {
      received.push({ type: req.headers['content-type'], bytes });
      res.setHeader('content-type', 'text/plain');
      res.end('Contrat-cadre Verdier\npage 4: garantie decennale pendant toute la duree');
    });
  });
  await new Promise<void>((r) => engine.listen(0, '127.0.0.1', r));
  d = await startDrive({ ocrUrl: `http://127.0.0.1:${(engine.address() as AddressInfo).port}` });
  await d.member('root', { admin: true });
});
afterAll(async () => {
  await d.stop();
  await new Promise((r) => engine.close(r));
});

it('sends a scanned PDF to the engine and makes its text searchable', async () => {
  const space = await d.account('alice');
  const pdf = Buffer.from('%PDF-1.4 pretend scan');
  const up = await d.call<{ id: string; urn: string; ocrStatus: string }>(
    'alice',
    'POST',
    '/api/files/upload',
    form({ folderId: space }, { name: 'Contrat scan.pdf', data: pdf, type: 'application/pdf' }),
  );
  expect(up.body.ocrStatus).toBe('pending');
  await waitFor(
    async () =>
      (await d.get<{ ocrStatus: string }>('alice', `/api/files/${up.body.id}`)).body.ocrStatus === 'done',
  );
  expect(received).toEqual([{ type: 'application/pdf', bytes: pdf.length }]);
  const hits = await d.get<Array<{ file: { id: string }; matches: Array<{ in: string }> }>>(
    'alice',
    '/api/search?q=garantie decennale',
  );
  expect(hits.body.map((h) => h.file.id)).toEqual([up.body.id]);
  expect(hits.body[0].matches.map((m) => m.in)).toEqual(['ocr']);
  expect(
    (await d.outbox('app.tunako.drive.file.text.extracted')).some((e) => e.subject === up.body.urn),
  ).toBe(true);
});

import { spawn } from 'node:child_process';
import { Readable } from 'node:stream';

export class OcrUnavailable extends Error {}

/**
 * Plain text out of an image or a scan. Two engines, in this order:
 *  1. `OCR_URL`: Invoicerr's OCR engine (`ghcr.io/invoicerr-app/ocr-image`, ocrmypdf and the Tesseract language
 *     packs behind a tiny HTTP server). Its contract is `POST {url}/ocr`, raw bytes in, `text/plain` out. This is
 *     the one that reads PDFs. Drive reuses the engine and the contract, not Invoicerr's code (which also maps
 *     the text to invoice fields, which Drive does not want).
 *  2. the `tesseract` binary, for images only (it cannot read a PDF without a rasterizer).
 * With neither, `OcrUnavailable`: the file stays unread (`ocrStatus` none) instead of failing forever.
 */
export async function readText(
  body: Readable,
  mime: string,
  opts: { ocrUrl?: string; tesseractBin: string; langs: string },
): Promise<string> {
  if (opts.ocrUrl) return viaHttp(opts.ocrUrl, body, mime);
  if (mime.startsWith('image/') && opts.tesseractBin)
    return viaTesseract(opts.tesseractBin, body, opts.langs);
  throw new OcrUnavailable(`no OCR engine for ${mime}`);
}

async function viaHttp(url: string, body: Readable, mime: string): Promise<string> {
  const res = await fetch(`${url.replace(/\/+$/, '')}/ocr`, {
    method: 'POST',
    headers: { 'content-type': mime, accept: 'text/plain' },
    body: Readable.toWeb(body) as ReadableStream,
    duplex: 'half',
    signal: AbortSignal.timeout(5 * 60_000),
  } as RequestInit);
  const text = await res.text();
  if (!res.ok) throw new Error(`OCR engine answered ${res.status}: ${text.slice(0, 200)}`);
  return text;
}

let installedLangs: Promise<Set<string>> | undefined;

function listLangs(bin: string): Promise<Set<string>> {
  installedLangs ??= new Promise((resolve) => {
    const p = spawn(bin, ['--list-langs']);
    let out = '';
    p.stdout.on('data', (d) => {
      out += d;
    });
    p.on('error', () => resolve(new Set()));
    p.on('close', () =>
      resolve(
        new Set(
          out
            .split('\n')
            .slice(1)
            .map((l) => l.trim())
            .filter(Boolean),
        ),
      ),
    );
  });
  return installedLangs;
}

async function viaTesseract(bin: string, body: Readable, langs: string): Promise<string> {
  const installed = await listLangs(bin);
  if (installed.size === 0) throw new OcrUnavailable('tesseract is not installed');
  // Ask only for languages that are installed: one missing pack must not break every scan.
  const wanted = langs.split('+').filter((l) => installed.has(l));
  const lang = wanted.length ? wanted.join('+') : installed.has('eng') ? 'eng' : [...installed][0];
  return new Promise((resolve, reject) => {
    const p = spawn(bin, ['stdin', 'stdout', '-l', lang]);
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => {
      out += d;
    });
    p.stderr.on('data', (d) => {
      err += d;
    });
    p.on('error', reject);
    p.on('close', (code) =>
      code === 0 ? resolve(out) : reject(new Error(`tesseract exited ${code}: ${err.slice(0, 200)}`)),
    );
    p.stdin.on('error', () => undefined);
    body.pipe(p.stdin);
  });
}

import type { IncomingMessage } from 'node:http';
import type { Readable } from 'node:stream';
import { BadRequestException } from '@nestjs/common';
import Busboy from 'busboy';

export interface IncomingFile {
  stream: Readable;
  filename: string;
  mime: string;
}

/**
 * Streams the one `file` part of a multipart request into `handler`, never buffering it: busboy hands over a
 * Readable and the handler pipes it to the object store. Text fields (`name`, `folderId`) must come BEFORE the
 * file in the form, because the handler needs them to check rights before the first byte is stored.
 */
export function parseUpload<T>(
  req: IncomingMessage,
  handler: (fields: Record<string, string>, file: IncomingFile) => Promise<T>,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let bb: ReturnType<typeof Busboy>;
    try {
      bb = Busboy({ headers: req.headers, limits: { files: 1 }, defParamCharset: 'utf8' });
    } catch {
      return reject(new BadRequestException('expected multipart/form-data'));
    }
    const fields: Record<string, string> = {};
    let result: Promise<T> | undefined;
    bb.on('field', (name, value) => {
      fields[name] = value;
    });
    bb.on('file', (name, stream, info) => {
      if (name !== 'file' || result) return void stream.resume();
      result = handler(fields, { stream, filename: info.filename ?? '', mime: info.mimeType }).catch(
        (err) => {
          stream.resume(); // let the rest of the body drain so the response can go out
          throw err;
        },
      );
      result.catch(() => undefined);
    });
    bb.on('error', reject);
    bb.on('close', () => {
      if (!result) return reject(new BadRequestException('the `file` part is missing'));
      result.then(resolve, reject);
    });
    req.pipe(bb);
  });
}

import { connect } from 'node:net';
import type { Readable } from 'node:stream';

export interface ScanResult {
  infected: boolean;
  signature?: string;
}

/**
 * Streams a file to clamd with the INSTREAM command (`zINSTREAM\0`, then `<4-byte length><bytes>` chunks, then a
 * zero length) and reads its verdict: `stream: OK` or `stream: <Signature> FOUND`. Nothing is buffered whole.
 * clamd refuses a stream bigger than its `StreamMaxLength` (25 MB by default): raise it for big files.
 */
export function clamScan(host: string, port: number, body: Readable): Promise<ScanResult> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host, port });
    let answer = '';
    socket.on('data', (d) => {
      answer += d.toString('utf8');
    });
    socket.on('error', reject);
    socket.on('close', () => {
      const text = answer.replace(/\0/g, '').trim();
      const found = /^stream: (.+) FOUND$/.exec(text);
      if (found) return resolve({ infected: true, signature: found[1] });
      if (/^stream: OK$/.test(text)) return resolve({ infected: false });
      reject(new Error(`clamd answered: ${text || '(nothing)'}`));
    });
    socket.on('connect', async () => {
      try {
        socket.write('zINSTREAM\0');
        for await (const chunk of body) {
          const buf = chunk as Buffer;
          const size = Buffer.alloc(4);
          size.writeUInt32BE(buf.length);
          if (!socket.write(Buffer.concat([size, buf]))) await new Promise((r) => socket.once('drain', r));
        }
        socket.end(Buffer.alloc(4));
      } catch (err) {
        socket.destroy();
        reject(err);
      }
    });
  });
}

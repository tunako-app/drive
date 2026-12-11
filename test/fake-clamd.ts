import { createServer, type Server } from 'node:net';

/** A clamd stand-in speaking the INSTREAM protocol: anything containing "EICAR" is "found". */
export async function fakeClamd(): Promise<{ port: number; scans: number[]; close: () => Promise<void> }> {
  const scans: number[] = [];
  const server: Server = createServer((socket) => {
    let buf = Buffer.alloc(0);
    let payload = Buffer.alloc(0);
    let started = false;
    socket.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      if (!started) {
        const nul = buf.indexOf(0);
        if (nul < 0) return;
        started = buf.subarray(0, nul).toString() === 'zINSTREAM';
        buf = buf.subarray(nul + 1);
      }
      while (buf.length >= 4) {
        const len = buf.readUInt32BE(0);
        if (len === 0) {
          scans.push(payload.length);
          const found = payload.toString('latin1').includes('EICAR');
          socket.end(found ? 'stream: Eicar-Test-Signature FOUND\0' : 'stream: OK\0');
          return;
        }
        if (buf.length < 4 + len) return;
        payload = Buffer.concat([payload, buf.subarray(4, 4 + len)]);
        buf = buf.subarray(4 + len);
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    port: (server.address() as { port: number }).port,
    scans,
    close: () => new Promise((r) => server.close(() => r())),
  };
}

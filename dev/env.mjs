// `npm run dev:env`: creates .env.dev once with random development secrets (nothing secret is committed)
// and writes the SeaweedFS S3 config from them to dev/s3.generated.json (gitignored). Idempotent.
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const envFile = join(root, '.env.dev');
const s3File = join(root, 'dev', 's3.generated.json');

export function ensureDevEnv() {
  if (!existsSync(envFile)) {
    writeFileSync(
      envFile,
      [
        `WEED_S3_SSE_KEK=${randomBytes(32).toString('hex')}`,
        `S3_ACCESS_KEY=${randomBytes(12).toString('hex')}`,
        `S3_SECRET_KEY=${randomBytes(24).toString('hex')}`,
        '',
      ].join('\n'),
      { mode: 0o600 },
    );
  }
  const env = Object.fromEntries(
    readFileSync(envFile, 'utf8')
      .split('\n')
      .filter((l) => l.includes('='))
      .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
  );
  const example = JSON.parse(readFileSync(join(root, 'dev', 's3.example.json'), 'utf8'));
  example.identities[0].credentials = [{ accessKey: env.S3_ACCESS_KEY, secretKey: env.S3_SECRET_KEY }];
  writeFileSync(s3File, `${JSON.stringify(example, null, 2)}\n`);
  return env;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  ensureDevEnv();
  console.log('dev env ready: .env.dev and dev/s3.generated.json');
}

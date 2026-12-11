export const DRIVE_CONFIG = 'DRIVE_CONFIG';

/** Everything Drive reads from the environment besides what the Tunako kit already reads. */
export interface DriveConfig {
  s3: { endpoint: string; region: string; bucket: string; accessKey: string; secretKey: string };
  /** HTTP OCR engine speaking Invoicerr's contract (`POST {url}/ocr`, raw bytes in, text out). Optional. */
  ocrUrl?: string;
  /** The `tesseract` binary, used for images when no OCR_URL is set. Empty = not available. */
  tesseractBin: string;
  /** Tesseract languages, `+` separated (the admin picks them in the settings screen later). */
  ocrLangs: string;
  /** clamd address. Without it files are marked `skipped`: there is no antivirus to ask. */
  clamd?: { host: string; port: number };
  /** How often the background worker looks for a job. */
  jobsPollMs: number;
  /** How often retention (trash, versions, stale uploads) runs. 0 = never (tests call it). */
  maintenanceMs: number;
  /** How often Drive backs itself up. 0 = never. */
  backupEveryMs: number;
  /** The background worker and timers (API role). Off in tests that drive them by hand. */
  background: boolean;
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (!value) throw new Error(`${name} is not set (locally: run "npm run dev:env", it creates .env.dev)`);
  return value;
}

export function driveConfigFromEnv(env: NodeJS.ProcessEnv = process.env): DriveConfig {
  const clamd = env.CLAMD_HOST ? { host: env.CLAMD_HOST, port: Number(env.CLAMD_PORT ?? 3310) } : undefined;
  return {
    s3: {
      endpoint: env.S3_ENDPOINT ?? 'http://127.0.0.1:5133',
      region: env.S3_REGION ?? 'us-east-1',
      bucket: env.S3_BUCKET ?? 'tunako-drive',
      // No default: locally `npm run dev:env` creates them in .env.dev, production sets its own.
      accessKey: required(env, 'S3_ACCESS_KEY'),
      secretKey: required(env, 'S3_SECRET_KEY'),
    },
    ocrUrl: env.OCR_URL || undefined,
    tesseractBin: env.TESSERACT_BIN ?? 'tesseract',
    ocrLangs: env.OCR_LANGS ?? 'fra+eng',
    clamd,
    jobsPollMs: Number(env.JOBS_POLL_MS ?? 500),
    maintenanceMs: Number(env.MAINTENANCE_SECONDS ?? 300) * 1000,
    backupEveryMs: Number(env.BACKUP_EVERY_HOURS ?? 24) * 3_600_000,
    background: env.DRIVE_BACKGROUND !== 'off',
  };
}

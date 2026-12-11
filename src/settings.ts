import { BadRequestException, Injectable } from '@nestjs/common';
import { Db } from '@tunako/nest';

export interface Settings {
  maxFileSizeBytes: number;
  versionsMax: number;
  versionsKeepDays: number;
  trashKeepDays: number;
  quotaPerUserBytes: number | null;
  quotaPerTeamBytes: number | null;
  quotaAlertPercent: number;
  externalSharing: 'allowed' | 'approval' | 'forbidden';
  forbiddenExtensions: string[];
  antivirusEnabled: boolean;
  welcomeTemplateFolderId: string | null;
  externalLinkMaxDays: number | null;
}

/** 500 GB, 100 versions, 30 days, 30 days, no quota: the defaults of the decisions (section 8 of the spec). */
export const DEFAULT_SETTINGS: Settings = {
  maxFileSizeBytes: 536_870_912_000,
  versionsMax: 100,
  versionsKeepDays: 30,
  trashKeepDays: 30,
  quotaPerUserBytes: null,
  quotaPerTeamBytes: null,
  quotaAlertPercent: 90,
  externalSharing: 'allowed',
  forbiddenExtensions: [],
  antivirusEnabled: true,
  welcomeTemplateFolderId: null,
  externalLinkMaxDays: null,
};

const positive = (v: unknown, name: string, nullable = false) => {
  if (nullable && v === null) return;
  if (!Number.isInteger(v) || (v as number) < 1)
    throw new BadRequestException(`${name} must be a positive integer`);
};

export function validateSettings(s: Settings): Settings {
  positive(s.maxFileSizeBytes, 'maxFileSizeBytes');
  positive(s.versionsMax, 'versionsMax');
  positive(s.versionsKeepDays, 'versionsKeepDays');
  positive(s.trashKeepDays, 'trashKeepDays');
  positive(s.quotaPerUserBytes, 'quotaPerUserBytes', true);
  positive(s.quotaPerTeamBytes, 'quotaPerTeamBytes', true);
  positive(s.externalLinkMaxDays, 'externalLinkMaxDays', true);
  if (!Number.isInteger(s.quotaAlertPercent) || s.quotaAlertPercent < 1 || s.quotaAlertPercent > 100)
    throw new BadRequestException('quotaAlertPercent must be between 1 and 100');
  if (!['allowed', 'approval', 'forbidden'].includes(s.externalSharing))
    throw new BadRequestException('externalSharing must be allowed, approval or forbidden');
  if (!Array.isArray(s.forbiddenExtensions) || s.forbiddenExtensions.some((e) => typeof e !== 'string'))
    throw new BadRequestException('forbiddenExtensions must be a list of strings');
  return {
    ...s,
    forbiddenExtensions: [...new Set(s.forbiddenExtensions.map((e) => e.replace(/^\./, '').toLowerCase()))],
  };
}

@Injectable()
export class SettingsStore {
  constructor(private readonly db: Db) {}

  async get(): Promise<Settings> {
    const { rows } = await this.db.query<{ data: Partial<Settings> }>(
      'SELECT data FROM settings WHERE id = 1',
    );
    return { ...DEFAULT_SETTINGS, ...rows[0]?.data };
  }

  async set(next: Settings, actorId: string): Promise<Settings> {
    const clean = validateSettings({ ...DEFAULT_SETTINGS, ...next });
    await this.db.tx(async (c) => {
      await c.query('UPDATE settings SET data = $1 WHERE id = 1', [JSON.stringify(clean)]);
      await c.query("INSERT INTO audit_log (actor_id, action, detail) VALUES ($1, 'settings.changed', $2)", [
        actorId,
        JSON.stringify(clean),
      ]);
    });
    return clean;
  }
}

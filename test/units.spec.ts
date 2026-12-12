import { describe, expect, it } from 'vitest';
import { fold, snippetAround } from '../src/admin';
import { chunkSizeFor } from '../src/content';
import { hashPassword, passwordMatches } from '../src/links';
import { extensionOf, isOcrMime, isTextMime, safeName } from '../src/model';
import { DEFAULT_SETTINGS, validateSettings } from '../src/settings';

describe('chunk size', () => {
  it('is 8 MiB for ordinary files and grows so that 500 GB stays under the S3 limit of 10000 parts', () => {
    expect(chunkSizeFor(1)).toBe(8 * 1024 * 1024);
    expect(chunkSizeFor(100 * 1024 ** 3)).toBe(12 * 1024 * 1024);
    const max = DEFAULT_SETTINGS.maxFileSizeBytes;
    expect(max).toBe(500 * 1024 ** 3);
    expect(Math.ceil(max / chunkSizeFor(max))).toBeLessThanOrEqual(10_000);
  });
});

describe('model helpers', () => {
  it('reads extensions, text and OCR types, and file names', () => {
    expect(extensionOf('Report.PDF')).toBe('pdf');
    expect(extensionOf('.bashrc')).toBe('');
    expect(extensionOf('noext')).toBe('');
    expect(isTextMime('text/csv')).toBe(true);
    expect(isTextMime('application/json')).toBe(true);
    expect(isTextMime('image/png')).toBe(false);
    expect(isOcrMime('image/jpeg')).toBe(true);
    expect(isOcrMime('application/pdf')).toBe(true);
    expect(safeName('a/b\\c"d\u0001.txt')).toBe('a_b_c_d_.txt');
  });
});

describe('search text', () => {
  it('folds accents and case one character for one character', () => {
    expect(fold('Décennale ÉTÉ')).toBe('decennale ete');
    expect(snippetAround('Une garantie décennale couvre dix ans', 'DECENNALE')).toBe(
      'Une garantie décennale couvre dix ans',
    );
    const long = `${'a '.repeat(100)}décennale${' b'.repeat(100)}`;
    const s = snippetAround(long, 'decennale');
    expect(s.startsWith('…')).toBe(true);
    expect(s.endsWith('…')).toBe(true);
    expect(s).toContain('décennale');
  });
});

describe('link passwords', () => {
  it('are salted hashes that only the right password matches', () => {
    const a = hashPassword('correct horse');
    expect(a).not.toContain('correct');
    expect(hashPassword('correct horse')).not.toBe(a);
    expect(passwordMatches('correct horse', a)).toBe(true);
    expect(passwordMatches('wrong horse', a)).toBe(false);
  });
});

describe('settings', () => {
  it('has the decided defaults and cleans the extension list', () => {
    expect(DEFAULT_SETTINGS).toMatchObject({
      versionsMax: 100,
      versionsKeepDays: 30,
      trashKeepDays: 30,
      quotaPerUserBytes: null,
    });
    expect(
      validateSettings({ ...DEFAULT_SETTINGS, forbiddenExtensions: ['.EXE', 'exe', 'Bat'] })
        .forbiddenExtensions,
    ).toEqual(['exe', 'bat']);
    expect(() => validateSettings({ ...DEFAULT_SETTINGS, maxFileSizeBytes: 0 })).toThrow();
  });
});

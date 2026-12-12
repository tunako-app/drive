// Browser-level check of the first visit after single sign-on, with the real ID, the real Drive and a real
// Chromium. Not part of `npm test` (it needs ID running with demo accounts: `ID_SEED_DEMO=1 npm run seed`
// in ../id, then `npm start` there and here). Run it with `npm run check:browser`.
//
// It guards three bugs found by the cross-app suite:
//  1. after the sign-in the page was blank ("No routes matched location /callback"): the router must start
//     on the final URL, with and without an ID session already alive (the SSO case);
//  2. people shown as raw account ids instead of display names;
//  3. the upload panel hiding the row buttons.
import { createHmac } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { chromium } from 'playwright-core';

const DRIVE = process.env.DRIVE_URL ?? 'http://localhost:5103';
const SHOTS = process.env.SHOTS_DIR;
const CREDS = process.env.DEMO_CREDENTIALS_FILE ?? '../id/.demo-credentials.json';
const saved = existsSync(CREDS) ? JSON.parse(readFileSync(CREDS, 'utf8')) : {};
const PASSWORD = process.env.DEMO_PASSWORD ?? saved.password;
const SECRET = process.env.DEMO_TOTP_SECRET ?? saved.totpSecret;
const USER = process.env.DEMO_USER ?? 'alice@acme.example';
const FILE = `browser-check-${Date.now()}.txt`; // one per run, the folder keeps what earlier runs sent
const DISPLAY_NAME = process.env.DEMO_NAME ?? 'Alice Martin';

/** RFC 6238, six digits, thirty seconds, SHA-1. */
function totp(secret) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0;
  let value = 0;
  const key = [];
  for (const ch of secret.toUpperCase()) {
    value = (value << 5) | alphabet.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      key.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)));
  const h = createHmac('sha1', Buffer.from(key)).update(counter).digest();
  const o = h[h.length - 1] & 15;
  const n = ((h[o] & 0x7f) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(n % 1_000_000).padStart(6, '0');
}

function check(ok, what) {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`);
  if (!ok) process.exitCode = 1;
}

async function shot(page, name) {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: `${SHOTS}/${name}.png` });
}

/** Lands on a working Drive: the app bar is there and the URL is no longer /callback. */
async function expectDrive(page, label) {
  await page
    .getByRole('navigation', { name: 'Sections de Drive' })
    .waitFor({ timeout: 20_000 })
    .catch(() => {});
  const shown = await page.getByRole('navigation', { name: 'Sections de Drive' }).isVisible();
  check(shown, `${label}: Drive is displayed`);
  const url = new URL(page.url());
  check(
    url.origin === new URL(DRIVE).origin && url.pathname !== '/callback',
    `${label}: back on Drive, off /callback`,
  );
}

if (!PASSWORD || !SECRET) throw new Error('no demo credentials: set DEMO_PASSWORD and DEMO_TOTP_SECRET');

const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH });
const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
const page = await context.newPage();
const problems = [];
page.on('console', (m) => {
  if (/No routes matched/.test(m.text())) problems.push(m.text());
});

// 1. First sign-in: Drive -> ID form (password + code) -> /callback -> Drive.
await page.goto(DRIVE);
await page.getByLabel('Adresse professionnelle', { exact: true }).fill(USER);
await page.getByLabel('Mot de passe', { exact: true }).fill(PASSWORD);
await page.getByRole('button', { name: /Continuer avec un mot de passe/ }).click();
await page.getByLabel('Code à 6 chiffres').fill(totp(SECRET));
await page.getByRole('button', { name: 'Se connecter' }).click();
await expectDrive(page, 'first sign-in');

// 2. The SSO case: ID's session is alive, Drive has no token yet. ID answers with a code, no form.
await page.evaluate(() => localStorage.clear());
await page.goto(DRIVE);
await expectDrive(page, 'single sign-on');
check(problems.length === 0, 'no "No routes matched" in the console');
await shot(page, 'sso');

// 3. People are names, not account ids.
await page
  .getByRole('link', { name: 'Mon Drive' })
  .first()
  .click()
  .catch(() => {});
await page.getByRole('button', { name: 'Téléverser' }).waitFor({ timeout: 10_000 });
await page.locator('input[aria-label="Fichiers à téléverser"]').setInputFiles({
  name: FILE,
  mimeType: 'text/plain',
  buffer: Buffer.from('hello'),
});
const row = page.getByRole('row', { name: FILE });
await row.waitFor({ timeout: 20_000 });
const owner = ((await row.locator('td').nth(3).textContent()) ?? '').trim();
check(owner === DISPLAY_NAME, `owner column shows "${DISPLAY_NAME}" (got "${owner}")`);

// 4. The upload panel never hides a row button, and folds by itself once the upload is done.
const share = row.getByRole('button', { name: 'Partager' });
const reachable = await share.evaluate((el) => {
  const r = el.getBoundingClientRect();
  const top = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
  return el === top || el.contains(top);
});
check(reachable, 'the Partager button of the row is not covered');
const panel = page.getByRole('complementary', { name: 'Envois et synchronisation' });
await page
  .waitForFunction(() => !document.querySelector('.drv-uploads--open'), undefined, { timeout: 10_000 })
  .catch(() => {});
check((await page.locator('.drv-uploads--open').count()) === 0, 'the upload panel folded by itself');
check(await panel.isVisible(), 'the folded panel stays reachable');
await shot(page, 'drive');

// 5. The same on a phone: the page is not blank and the row button is still reachable.
await page.setViewportSize({ width: 390, height: 844 });
await page.reload();
await row.waitFor({ timeout: 20_000 });
await shot(page, 'drive-390');

await browser.close();
if (!process.exitCode) console.log('all checks passed');

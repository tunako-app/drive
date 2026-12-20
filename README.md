<p>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/logo-dark.svg">
    <img alt="Tunako Drive" src=".github/assets/logo.svg" height="48">
  </picture>
</p>

**File storage, sharing and archiving.** Tunako Drive is one of the sixteen apps of [Tunako](https://tunako-app.github.io/landing/), a suite of business apps with one account, one look, and links between the apps instead of copies, made by the team behind [Invoicerr](https://invoicerr.app).

> [!NOTE]
> Tunako Drive is in development: the first version below runs, but nothing here is a promise of a date.

## What works now

Everything below is built and covered by integration tests against the real PostgreSQL, NATS, OpenFGA and an S3-compatible store.

- **Spaces.** Personal (one per account, with a welcome folder copied from a template folder), team (one per People team), company, and HR (one folder per employee). They are made from events: `id.user.created`, `id.team.created`, `people.employee.joined`. Drive reports `drive.lifecycle.reported` with the URNs it made.
- **Folders and files of any type**, copy, move, rename, favourites, tags, recents, activity, archive (read only).
- **Uploads.** Up to 100 MB in one multipart call; any size up to the limit (500 GB by default, adjustable) as resumable chunked uploads (`/api/uploads`). Bytes are streamed to the object store, never held whole. Downloads stream too (byte ranges supported); a folder downloads as a streamed ZIP.
- **Versions** (100 and 30 days by default, adjustable, named versions do not expire by age), **trash** (30 days, adjustable), restore, `.deleted` events when something goes for good.
- **Sharing.** Users and teams, roles reader / editor / owner, inheritance through folders (OpenFGA model of the platform), access requests answered from the To do list (`GET /api/todo`), external links with expiry and optional password, deposit links, external-sharing policy (allowed / approval / forbidden, per folder or for the organization).
- **Search** by name, text and the text OCR read from scans, accent-insensitive, rights checked on every hit.
- **OCR** in a background job: Invoicerr's OCR engine over HTTP (`OCR_URL`, reads PDFs) or the `tesseract` binary (images).
- **Antivirus.** Files are scanned through ClamAV (`CLAMD_HOST`); an infected file is quarantined (blocked, `drive.file.quarantined`) until an admin releases it. **Without clamd configured every file is marked `skipped`**: there is nothing to scan with.
- **Emergency restore.** Each backup run writes a metadata snapshot next to the data and reports to Home. Restoring brings items back with their id, versions, owner and shares (see [Backups](#backups)).
- **Admin.** Settings (limits, retention, forbidden extensions, external sharing, antivirus, optional quotas and alert threshold), usage per person and team, quarantine, links waiting for approval, backups.
- **Cards** for `drive:file` and `drive:folder` (`GET /api/refs/describe`), `GET /api/todo`.
- **UI** (French, following the validated mockups): folder tree, list and thumbnails, file view with preview, details, versions, activity, links and discussion, Share window, trash, search with OCR hits, upload progress, admin, a mobile layout. The desktop sync client is a later piece: its status panel is shown as a preview and talks to nothing yet.

Not built yet (V2 or later in the spec): retention rules and legal hold, classification, audit log screen, SharePoint migration, duplicate detection, folder templates, AI features, desktop sync client.

## Run it locally

Needs Node 22.22+ (or 24), Docker, and a checkout of [tunako-app/platform](https://github.com/tunako-app/platform) next to this one (`../platform`, built: `npm ci && npm run build`).

```sh
# 1. the shared services (PostgreSQL :5132, NATS :5122, OpenFGA :5180, Meilisearch :5177)
(cd ../platform && npm run stack:services && npm run seed)

# 2. the object store (run `npm run dev:env` once first, see below): SeaweedFS with its S3 gateway on :5133, encrypted at rest (SSE-S3)
docker compose --env-file .env.dev -f compose.dev.yaml up -d --wait

# 3. Drive
npm install
npm run build
npm start                     # http://localhost:5103 (API under /api, SPA at /)
npm test                      # integration tests against the services above
```

While developing the SPA: `npm run dev:web` (Vite on :5173, proxying `/api` to :5103). Sign-in goes through Tunako ID (`http://localhost:5100`); the tests sign their own tokens with a local JWKS and publish synthetic events, so they need neither ID nor People.

OCR of images needs `tesseract` (`apt install tesseract-ocr tesseract-ocr-fra`); the tests skip nothing, so install it to run them.

## Environment variables

The kit's own variables apply (`DATABASE_URL`, `NATS_URL`, `OPENFGA_URL`, `OIDC_ISSUER`, `OIDC_JWKS_URL`, `TUNAKO_ORG`, `TUNAKO_APPS`, `HOST`, `PORT`, `OUTBOX_RELAY`...). Drive adds:

| Variable | Default | What it does |
| --- | --- | --- |
| `S3_ENDPOINT` | `http://127.0.0.1:5133` | S3-compatible store |
| `S3_BUCKET` | `tunako-drive` | Bucket, created with versioning on at boot |
| `S3_ACCESS_KEY`, `S3_SECRET_KEY` | none (required) | Locally `npm run dev:env` creates them in `.env.dev`. Set your own in production |
| `S3_REGION` | `us-east-1` | |
| `OCR_URL` | none | Invoicerr's OCR engine (`POST {url}/ocr`, bytes in, text out). Reads PDFs and images |
| `TESSERACT_BIN`, `OCR_LANGS` | `tesseract`, `fra+eng` | Local Tesseract for images when there is no `OCR_URL` |
| `CLAMD_HOST`, `CLAMD_PORT` | none, `3310` | ClamAV. Unset: files are `skipped`. Raise clamd's `StreamMaxLength` for big files |
| `JOBS_POLL_MS` | `500` | Background job polling |
| `MAINTENANCE_SECONDS` | `300` | Retention run (trash, versions, stale uploads). `0` = never |
| `BACKUP_EVERY_HOURS` | `24` | Backup run. `0` = never |
| `DRIVE_BACKGROUND` | on | `off` stops the job worker and the timers in this process |

## Storage and encryption

File bytes live in an S3-compatible store (SeaweedFS in development; the AWS SDK v3 speaks to any S3). Every write asks for server-side encryption (`ServerSideEncryption: AES256`, SSE-S3). Encryption at rest is one key per store, not end to end, so preview, OCR and search keep working. Nothing secret is committed. `npm run dev:env` creates `.env.dev` once (gitignored) with a random SSE key and random S3 credentials, and writes SeaweedFS's `dev/s3.generated.json` from them (`dev/s3.example.json` shows the shape). Compose, `npm start` and the tests read the same values. Production generates its own and keeps them out of the repository.

> SeaweedFS lives in this repository's `compose.dev.yaml` for now. It should move to the platform stack (`platform/stack/compose.yaml`) once the platform owns an object store.

## Backups

The backup source is two things together. The **bytes**: the bucket is versioned and Drive never overwrites a key, so a key Drive deletes (emptied trash, pruned version) stays readable as a noncurrent S3 version. The **metadata**: every run writes a JSON snapshot of the tree, versions and shares to `backups/<id>.json` in the same bucket and reports `drive.backup.reported`. Keep noncurrent versions at least as long as the oldest backup you want to restore from (an S3 lifecycle rule on the bucket, outside Drive). `POST /api/backups/{id}/restore` copies the bytes back from the recorded S3 version ids and recreates the rows with the same id when it is free (a new one otherwise), the original owner and the direct shares. It never overwrites.

## Image

Pushing a tag `v*` (for example `git tag v2026.12.1 && git push origin v2026.12.1`) runs `.github/workflows/release.yml`,
which publishes `ghcr.io/tunako-app/drive:<version>` and `:latest` for `linux/amd64` and `linux/arm64`, with a provenance
attestation. The image listens on port 5103.

## How it fits in the suite

- One account for every app, through [Tunako ID](https://github.com/tunako-app/id).
- One look, from the [Tunako brand](https://github.com/tunako-app/brand): the same type, colours and components in every app.
- Links instead of copies: what Drive shares with another app is a link to the original, not a duplicate.

## The mark

<img src=".github/assets/mark.svg" width="64" height="64" alt="">

The drawer pulls out. Every Tunako app cuts the same rounded plane along the same two faults, and the piece that says what the app does takes its family colour, here the Create family. The logos come from the [brand repository](https://github.com/tunako-app/brand).

## The sixteen apps

| | App | What it is |
| --- | --- | --- |
| <img src="https://raw.githubusercontent.com/tunako-app/chat/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Chat](https://github.com/tunako-app/chat) | Team chat and video calls. |
| <img src="https://raw.githubusercontent.com/tunako-app/mail/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Mail](https://github.com/tunako-app/mail) | Mail, calendars, contacts and booking pages. |
| <img src="https://raw.githubusercontent.com/tunako-app/crm/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako CRM](https://github.com/tunako-app/crm) | Client accounts, contacts and the sales pipeline. |
| <img src="https://raw.githubusercontent.com/tunako-app/ai/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako AI](https://github.com/tunako-app/ai) | One AI chat for the whole company. |
| <img src="https://raw.githubusercontent.com/tunako-app/docs/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Docs](https://github.com/tunako-app/docs) | Documents, spreadsheets and presentations. |
| <img src="https://raw.githubusercontent.com/tunako-app/notes/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Notes](https://github.com/tunako-app/notes) | Collaborative pages, wiki and notes. |
| <img src="https://raw.githubusercontent.com/tunako-app/drive/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Drive](https://github.com/tunako-app/drive) | File storage, sharing and archiving. |
| <img src="https://raw.githubusercontent.com/tunako-app/tasks/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Tasks](https://github.com/tunako-app/tasks) | Tasks and projects. |
| <img src="https://raw.githubusercontent.com/tunako-app/forms/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Forms](https://github.com/tunako-app/forms) | Internal and public forms and surveys. |
| <img src="https://raw.githubusercontent.com/tunako-app/home/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Home](https://github.com/tunako-app/home) | The start page that links every app. |
| <img src="https://raw.githubusercontent.com/tunako-app/expenses/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Expenses](https://github.com/tunako-app/expenses) | Expense reports. |
| <img src="https://raw.githubusercontent.com/tunako-app/people/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako People](https://github.com/tunako-app/people) | Simple HR. |
| <img src="https://raw.githubusercontent.com/tunako-app/vault/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Vault](https://github.com/tunako-app/vault) | A password manager for teams. |
| <img src="https://raw.githubusercontent.com/tunako-app/id/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako ID](https://github.com/tunako-app/id) | One account for every app. |
| <img src="https://raw.githubusercontent.com/tunako-app/devices/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Devices](https://github.com/tunako-app/devices) | Company computers, set up and signed in with Tunako ID. |
| <img src="https://raw.githubusercontent.com/tunako-app/sign/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Sign](https://github.com/tunako-app/sign) | Electronic signature of documents. |

## Licence

[AGPL-3.0](LICENSE). The Tunako name and logos are not licensed for reuse.

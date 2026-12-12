/** Rows, DTOs and the small pure helpers every service shares. */

export interface FolderRow {
  id: string;
  parent_id: string | null;
  space_id: string;
  name: string;
  owner_id: string | null;
  space_kind: 'personal' | 'team' | 'company' | 'hr' | null;
  team_id: string | null;
  personal_for: string | null;
  employee_urn: string | null;
  archived: boolean;
  external_sharing: 'inherit' | 'allowed' | 'forbidden' | 'approval';
  trashed_at: Date | null;
  trashed_by: string | null;
  trash_root: string | null;
  created_at: Date;
}

export interface FileRow {
  id: string;
  folder_id: string;
  space_id: string;
  name: string;
  owner_id: string;
  mime_type: string;
  size: string | number;
  version: number;
  ocr_status: 'none' | 'pending' | 'done' | 'failed';
  scan_status: 'skipped' | 'pending' | 'clean' | 'infected' | 'failed';
  scan_released: boolean;
  text_content: string | null;
  ocr_text: string | null;
  trashed_at: Date | null;
  trashed_by: string | null;
  trash_root: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface VersionRow {
  file_id: string;
  version: number;
  size: string | number;
  storage_key: string;
  storage_version_id: string | null;
  label: string | null;
  created_by: string;
  created_at: Date;
}

export type Role = 'reader' | 'commenter' | 'editor' | 'owner';
export type ItemKind = 'file' | 'folder';

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const urnOf = (org: string, kind: ItemKind | 'backup', id: string) =>
  `urn:tunako:${org}:drive:${kind}:${id}`;

export const iso = (d: Date | null): string | null => (d ? d.toISOString() : null);

export interface Decor {
  tags: string[];
  favorite: boolean;
}

export function folderDto(r: FolderRow, org: string, d: Decor = { tags: [], favorite: false }) {
  return {
    id: r.id,
    urn: urnOf(org, 'folder', r.id),
    name: r.name,
    parentId: r.parent_id,
    ...(r.space_kind ? { spaceKind: r.space_kind } : {}),
    teamId: r.team_id,
    archived: r.archived,
    externalSharing: r.external_sharing,
    tags: d.tags,
    favorite: d.favorite,
    ownerId: r.owner_id,
    createdAt: r.created_at.toISOString(),
    trashedAt: iso(r.trashed_at),
  };
}

export function fileDto(r: FileRow, org: string, d: Decor = { tags: [], favorite: false }) {
  return {
    id: r.id,
    urn: urnOf(org, 'file', r.id),
    name: r.name,
    ownerId: r.owner_id,
    mimeType: r.mime_type,
    size: Number(r.size),
    folderId: r.folder_id,
    version: r.version,
    ocrStatus: r.ocr_status,
    scanStatus: r.scan_status,
    tags: d.tags,
    favorite: d.favorite,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
    trashedAt: iso(r.trashed_at),
  };
}

export type FileDto = ReturnType<typeof fileDto>;
export type FolderDto = ReturnType<typeof folderDto>;

/** Lower-case extension without the dot (`Report.PDF` -> `pdf`), empty when there is none. */
export function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot <= 0 ? '' : name.slice(dot + 1).toLowerCase();
}

const TEXT_TYPES = ['application/json', 'application/xml', 'application/javascript', 'application/x-yaml'];
export const isTextMime = (mime: string) => mime.startsWith('text/') || TEXT_TYPES.includes(mime);

/** Scans and photos: what OCR can read. */
export const isOcrMime = (mime: string) => mime.startsWith('image/') || mime === 'application/pdf';

/** A file name safe to put in a header and in a ZIP entry. */
export const safeName = (name: string) => name.replace(/[\\/"]/g, '_').replace(/\p{Cc}/gu, '_');

export interface FileLockRow {
  id: string;
  file_id: string;
  version: number;
  holder_urn: string;
  reason: 'signature-pending' | 'signed-evidence';
  read_only: boolean;
  sha256: string | null;
  created_by: string;
  holder_account: string;
  created_at: Date;
}

export const lockDto = (l: FileLockRow) => ({
  id: l.id,
  fileId: l.file_id,
  version: l.version,
  holderUrn: l.holder_urn,
  reason: l.reason,
  readOnly: l.read_only,
  sha256: l.sha256,
  createdAt: l.created_at.toISOString(),
  createdBy: l.created_by,
});

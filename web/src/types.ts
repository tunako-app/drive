/** The shapes of openapi/drive.yaml the screens read. */
export interface Folder {
  id: string;
  urn: string;
  name: string;
  parentId: string | null;
  spaceKind?: 'personal' | 'team' | 'company' | 'hr';
  teamId?: string | null;
  archived: boolean;
  ownerId: string | null;
  tags: string[];
  favorite: boolean;
  trashedAt: string | null;
}
export interface DriveFile {
  id: string;
  urn: string;
  name: string;
  ownerId: string;
  mimeType: string;
  size: number;
  folderId: string;
  version: number;
  ocrStatus: 'none' | 'pending' | 'done' | 'failed';
  scanStatus: 'skipped' | 'pending' | 'clean' | 'infected' | 'failed';
  tags: string[];
  favorite: boolean;
  createdAt: string;
  updatedAt: string;
  trashedAt: string | null;
}
export interface Item {
  kind: 'file' | 'folder';
  file?: DriveFile;
  folder?: Folder;
}
export interface FolderNode {
  folder: Folder;
  children: FolderNode[];
}
export interface Share {
  kind: 'user' | 'team';
  id: string;
  role: 'reader' | 'commenter' | 'editor' | 'owner';
  inheritedFromUrn: string | null;
}
export interface Link {
  id: string;
  url: string;
  targetUrn: string;
  kind: 'file' | 'folder' | 'deposit';
  status: string;
  expiresAt: string | null;
  passwordProtected: boolean;
  allowDownload: boolean;
  createdBy: string;
  openCount: number;
  lastOpenedAt: string | null;
}
export interface Version {
  version: number;
  size: number;
  label: string | null;
  createdAt: string;
  createdBy: string;
}
/** A version frozen by Sign: a signature in progress, or the signed document and its proof. */
export interface FileLock {
  id: string;
  version: number;
  holderUrn: string;
  reason: 'signature-pending' | 'signed-evidence';
  readOnly: boolean;
  sha256: string | null;
}
export interface Activity {
  id: string;
  at: string;
  actorId: string | null;
  action: string;
  detail?: Record<string, unknown>;
}
export interface TrashItem {
  id: string;
  kind: 'file' | 'folder';
  name: string;
  ownerId: string;
  trashedAt: string;
  trashedBy?: string;
  purgeAt: string;
}
export interface Hit {
  file: DriveFile;
  matches: Array<{ in: 'name' | 'content' | 'ocr'; snippet: string }>;
}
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
export interface Usage {
  user?: { usedBytes: number; quotaBytes: number | null };
  teams: Array<{ id: string; usedBytes: number; quotaBytes: number | null }>;
  users?: Array<{ id: string; usedBytes: number; quotaBytes: number | null }>;
}

import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Headers,
  HttpCode,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Put,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import { type AuthUser, CurrentUser, Public } from '@tunako/nest';
import type { Request, Response } from 'express';
import { AcceptsActAs, ActingUser, type Actor } from './act-as';
import { Admin } from './admin';
import { Backups } from './backups';
import { Content } from './content';
import { Items } from './items';
import { Links, type NewLinkBody } from './links';
import { type LockBody, Locks } from './locks';
import type { Settings } from './settings';
import { type ShareBody, Sharing } from './sharing';

type Q = Record<string, string | undefined>;
const num = (v: string | undefined, d: number) => (v && Number.isFinite(Number(v)) ? Number(v) : d);

/** `coalesceSeconds`: an integer from 0 to 3600, 0 (the default) always adds a version. */
const coalesceOf = (v: string | undefined) => {
  const n = v === undefined ? 0 : Number(v);
  if (!Number.isInteger(n) || n < 0 || n > 3600)
    throw new BadRequestException('coalesceSeconds must be an integer from 0 to 3600');
  return n;
};

/** Everything under /api that needs a signed-in user. Controllers only delegate. */
@Controller()
export class DriveController {
  constructor(
    private readonly items: Items,
    private readonly content: Content,
    private readonly sharing: Sharing,
    private readonly links: Links,
    private readonly admin: Admin,
    private readonly backups: Backups,
    private readonly locks: Locks,
  ) {}

  // ---- spaces and folders ----

  @Get('spaces')
  spaces(@CurrentUser() u: AuthUser) {
    return this.items.listSpaces(u);
  }

  @Get('shared-with-me')
  sharedWithMe(@CurrentUser() u: AuthUser) {
    return this.items.sharedWithMe(u);
  }

  @Get('folders')
  @AcceptsActAs()
  listFolders(@ActingUser() u: Actor, @Query('parentId') parentId?: string) {
    return this.items.listFolders(u, parentId);
  }

  @Post('folders')
  @AcceptsActAs()
  createFolder(@ActingUser() u: Actor, @Body() b: { name: string; parentId: string }) {
    return this.items.createFolder(u, b.name ?? '', b.parentId);
  }

  @Get('folders/tree')
  tree(@CurrentUser() u: AuthUser) {
    return this.items.tree(u);
  }

  @Get('folders/:id')
  getFolder(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.items.getFolder(u, id);
  }

  @Patch('folders/:id')
  updateFolder(
    @CurrentUser() u: AuthUser,
    @Param('id') id: string,
    @Body() b: Parameters<Items['updateFolder']>[2],
  ) {
    return this.items.updateFolder(u, id, b);
  }

  @Delete('folders/:id')
  @HttpCode(204)
  async deleteFolder(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    await this.items.trash(u, 'folder', id);
  }

  @Post('folders/:id/restore')
  @HttpCode(200)
  restoreFolder(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.items.restore(u, 'folder', id);
  }

  @Get('folders/:id/download')
  downloadFolder(@CurrentUser() u: AuthUser, @Param('id') id: string, @Res() res: Response) {
    return this.content.downloadFolder(u, res, id);
  }

  @Get('folders/:id/shares')
  folderShares(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.sharing.list(u, 'folder', id);
  }

  @Post('folders/:id/shares')
  @HttpCode(204)
  async shareFolder(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: ShareBody) {
    await this.sharing.share(u, 'folder', id, b);
  }

  @Delete('folders/:id/shares')
  @HttpCode(204)
  async unshareFolder(@CurrentUser() u: AuthUser, @Param('id') id: string, @Query() q: Q) {
    await this.sharing.unshare(u, 'folder', id, q);
  }

  @Get('folders/:id/links')
  folderLinks(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.links.listFor(u, 'folder', id);
  }

  @Post('folders/:id/links')
  createFolderLink(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: NewLinkBody) {
    return this.links.createFolderLink(u, id, b ?? {});
  }

  @Put('folders/:id/tags')
  folderTags(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: { tags: string[] }) {
    return this.items.setTags(u, 'folder', id, b.tags ?? []);
  }

  @Post('folders/:id/archive')
  @HttpCode(200)
  archive(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.items.setArchived(u, id, true);
  }

  @Post('folders/:id/unarchive')
  @HttpCode(200)
  unarchive(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.items.setArchived(u, id, false);
  }

  @Get('folders/:id/deposit-links')
  depositLinks(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.links.listFor(u, 'folder', id, true);
  }

  @Post('folders/:id/deposit-links')
  createDeposit(
    @CurrentUser() u: AuthUser,
    @Param('id') id: string,
    @Body() b: NewLinkBody & { maxFileSizeBytes?: number | null },
  ) {
    return this.links.createDeposit(u, id, b ?? {});
  }

  // ---- files ----

  @Get('files')
  @AcceptsActAs()
  listFiles(@ActingUser() u: Actor, @Query() q: Q) {
    return this.items.listFiles(u, q);
  }

  @Post('files')
  @AcceptsActAs()
  createFile(
    @ActingUser() u: Actor,
    @Body() b: { name: string; content: string; mimeType?: string; folderId?: string },
  ) {
    return this.content.createTextFile(u, b);
  }

  @Post('files/upload')
  @AcceptsActAs()
  upload(@ActingUser() u: Actor, @Req() req: Request) {
    return this.content.uploadMultipart(u, req);
  }

  @Get('files/:id')
  @AcceptsActAs()
  getFile(@ActingUser() u: Actor, @Param('id') id: string) {
    return this.items.getFile(u, id);
  }

  @Patch('files/:id')
  @AcceptsActAs()
  renameFile(@ActingUser() u: Actor, @Param('id') id: string, @Body() b: { name: string }) {
    return this.items.renameFile(u, id, b.name ?? '');
  }

  @Delete('files/:id')
  @HttpCode(204)
  async deleteFile(
    @CurrentUser() u: AuthUser,
    @Param('id') id: string,
    @Query('confirmLocked') confirmLocked?: string,
  ) {
    await this.items.trash(u, 'file', id, confirmLocked === 'true');
  }

  @Post('files/:id/restore')
  @HttpCode(200)
  restoreFile(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.items.restore(u, 'file', id);
  }

  @Post('files/:id/copy')
  @AcceptsActAs()
  copy(@ActingUser() u: Actor, @Param('id') id: string, @Body() b: { folderId: string; name?: string }) {
    return this.content.copyFile(u, id, b.folderId, b.name);
  }

  @Get('files/:id/content')
  fileContent(@CurrentUser() u: AuthUser, @Param('id') id: string, @Res() res: Response) {
    return this.content.downloadFile(u, res, id, { inline: true });
  }

  @Get('files/:id/download')
  @AcceptsActAs()
  downloadFile(
    @ActingUser() u: Actor,
    @Param('id') id: string,
    @Headers('range') range: string | undefined,
    @Res() res: Response,
  ) {
    return this.content.downloadFile(u, res, id, { range });
  }

  @Get('files/:id/versions')
  @AcceptsActAs()
  versions(@ActingUser() u: Actor, @Param('id') id: string) {
    return this.content.listVersions(u, id);
  }

  @Post('files/:id/versions')
  @AcceptsActAs()
  async newVersion(
    @ActingUser() u: Actor,
    @Param('id') id: string,
    @Query('coalesceSeconds') coalesce: string | undefined,
    @Req() req: Request,
  ) {
    return this.content.uploadMultipart(u, req, id, coalesceOf(coalesce));
  }

  @Patch('files/:id/versions/:version')
  labelVersion(
    @CurrentUser() u: AuthUser,
    @Param('id') id: string,
    @Param('version', ParseIntPipe) v: number,
    @Body() b: { label: string | null },
  ) {
    return this.content.labelVersion(u, id, v, b.label ?? null);
  }

  @Get('files/:id/versions/:version/download')
  @AcceptsActAs()
  downloadVersion(
    @ActingUser() u: Actor,
    @Param('id') id: string,
    @Param('version', ParseIntPipe) v: number,
    @Headers('range') range: string | undefined,
    @Res() res: Response,
  ) {
    return this.content.downloadFile(u, res, id, { version: v, range });
  }

  @Post('files/:id/versions/:version/restore')
  @HttpCode(200)
  restoreVersion(
    @CurrentUser() u: AuthUser,
    @Param('id') id: string,
    @Param('version', ParseIntPipe) v: number,
  ) {
    return this.content.restoreVersion(u, id, v);
  }

  @Get('files/:id/locks')
  @AcceptsActAs()
  fileLocks(@ActingUser() u: Actor, @Param('id') id: string) {
    return this.locks.list(u, id);
  }

  @Post('files/:id/locks')
  @AcceptsActAs()
  async lockVersion(
    @ActingUser() u: Actor,
    @Param('id') id: string,
    @Body() b: LockBody,
    @Res({ passthrough: true }) res: Response,
  ) {
    const { lock, created } = await this.locks.create(u, id, b);
    res.status(created ? 201 : 200);
    return lock;
  }

  @Delete('files/:id/locks/:lockId')
  @HttpCode(204)
  @AcceptsActAs()
  async unlockVersion(@ActingUser() u: Actor, @Param('id') id: string, @Param('lockId') lockId: string) {
    await this.locks.release(u, id, lockId);
  }

  @Post('files/:id/move')
  @HttpCode(200)
  move(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: { folderId: string }) {
    return this.items.moveFile(u, id, b.folderId);
  }

  @Get('files/:id/shares')
  fileShares(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.sharing.list(u, 'file', id);
  }

  @Post('files/:id/shares')
  @HttpCode(204)
  @AcceptsActAs()
  async shareFile(@ActingUser() u: Actor, @Param('id') id: string, @Body() b: ShareBody) {
    // Acting for a user, a service account only opens a file for reading, to a person (Expenses: the approver of a
    // report reads its receipts, which the employee owns). Any other share, and every unshare, is the person's own.
    if (u.via && ((b.role ?? 'reader') !== 'reader' || b.teamId))
      throw new ForbiddenException(
        'acting for a user, a service account only shares read access with a person',
      );
    await this.sharing.share(u, 'file', id, b);
  }

  @Delete('files/:id/shares')
  @HttpCode(204)
  async unshareFile(@CurrentUser() u: AuthUser, @Param('id') id: string, @Query() q: Q) {
    await this.sharing.unshare(u, 'file', id, q);
  }

  @Get('files/:id/links')
  fileLinks(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.links.listFor(u, 'file', id);
  }

  @Post('files/:id/links')
  createFileLink(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: NewLinkBody) {
    return this.links.createFileLink(u, id, b ?? {});
  }

  @Get('files/:id/activity')
  activity(@CurrentUser() u: AuthUser, @Param('id') id: string, @Query() q: Q) {
    return this.items.activity(u, id, Math.min(num(q.limit, 50), 200), q.cursor);
  }

  @Put('files/:id/tags')
  fileTags(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: { tags: string[] }) {
    return this.items.setTags(u, 'file', id, b.tags ?? []);
  }

  @Post('files/:id/release')
  @HttpCode(200)
  release(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.admin.release(u, id);
  }

  // ---- resumable uploads ----

  @Post('uploads')
  startUpload(@CurrentUser() u: AuthUser, @Body() b: Parameters<Content['startUpload']>[1]) {
    return this.content.startUpload(u, b);
  }

  @Get('uploads/:id')
  getUpload(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.content.getUpload(u, id);
  }

  @Delete('uploads/:id')
  @HttpCode(204)
  async abortUpload(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    await this.content.abortUpload(u, id);
  }

  @Put('uploads/:id/chunks/:index')
  @HttpCode(200)
  chunk(
    @CurrentUser() u: AuthUser,
    @Param('id') id: string,
    @Param('index', ParseIntPipe) index: number,
    @Req() req: Request,
  ) {
    return this.content.uploadChunk(u, id, index, req);
  }

  @Post('uploads/:id/complete')
  @HttpCode(200)
  complete(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.content.completeUpload(u, id);
  }

  // ---- links, access requests ----

  @Get('links')
  allLinks(@CurrentUser() u: AuthUser, @Query('status') status?: string) {
    return this.links.listAll(u, status);
  }

  @Patch('links/:id')
  updateLink(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: NewLinkBody) {
    return this.links.update(u, id, b ?? {});
  }

  @Delete('links/:id')
  @HttpCode(204)
  async revoke(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    await this.links.revoke(u, id);
  }

  @Post('links/:id/approve')
  @HttpCode(200)
  approveLink(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.links.approve(u, id);
  }

  @Post('links/:id/reject')
  @HttpCode(200)
  rejectLink(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.links.reject(u, id);
  }

  @Get('access-requests')
  accessRequests(@CurrentUser() u: AuthUser, @Query() q: Q) {
    return this.sharing.listRequests(u, q.scope === 'sent' ? 'sent' : 'inbox', q.status);
  }

  @Post('access-requests')
  requestAccess(
    @CurrentUser() u: AuthUser,
    @Body() b: { urn: string; role?: 'reader' | 'editor'; message?: string },
  ) {
    return this.sharing.request(u, b);
  }

  @Post('access-requests/:id/approve')
  @HttpCode(200)
  approveRequest(
    @CurrentUser() u: AuthUser,
    @Param('id') id: string,
    @Body() b?: { role?: 'reader' | 'editor' },
  ) {
    return this.sharing.approve(u, id, b?.role);
  }

  @Post('access-requests/:id/refuse')
  @HttpCode(200)
  refuseRequest(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.sharing.refuse(u, id);
  }

  // ---- admin, trash, search, settings ----

  @Get('quarantine')
  quarantine(@CurrentUser() u: AuthUser) {
    return this.admin.quarantine(u);
  }

  @Get('backups')
  async listBackups(@CurrentUser() u: AuthUser) {
    await this.items.rights.requireAdmin(u);
    return this.backups.list();
  }

  @Post('backups/:id/restore')
  @HttpCode(202)
  async restoreBackup(
    @CurrentUser() u: AuthUser,
    @Param('id') id: string,
    @Body() b: { itemIds: string[]; targetFolderId?: string },
  ) {
    await this.items.rights.requireAdmin(u);
    return this.backups.startRestore(u, id, b);
  }

  @Get('restore-jobs/:id')
  async restoreJob(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    await this.items.rights.requireAdmin(u);
    return this.backups.job(id);
  }

  @Get('trash')
  trash(@CurrentUser() u: AuthUser, @Query('scope') scope?: string) {
    return this.items.listTrash(u, scope === 'all' ? 'all' : 'mine');
  }

  @Delete('trash')
  @HttpCode(204)
  async emptyTrash(@CurrentUser() u: AuthUser) {
    await this.items.emptyTrash(u);
  }

  @Delete('trash/:id')
  @HttpCode(204)
  async purge(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    await this.items.purge(u, id);
  }

  @Get('search')
  search(@CurrentUser() u: AuthUser, @Query() q: Q) {
    return this.admin.search(u, { ...(q as { q: string }), limit: num(q.limit, 20) });
  }

  @Get('settings')
  settings(@CurrentUser() u: AuthUser) {
    return this.admin.getSettings(u);
  }

  @Put('settings')
  setSettings(@CurrentUser() u: AuthUser, @Body() b: Settings) {
    return this.admin.setSettings(u, b);
  }

  @Get('usage')
  usage(@CurrentUser() u: AuthUser, @Query('scope') scope?: string) {
    return this.admin.usage(u, scope === 'all' ? 'all' : 'mine');
  }

  @Get('favorites')
  favorites(@CurrentUser() u: AuthUser) {
    return this.items.listFavorites(u);
  }

  @Put('favorites/:id')
  @HttpCode(204)
  async addFavorite(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    await this.items.setFavorite(u, id, true);
  }

  @Delete('favorites/:id')
  @HttpCode(204)
  async removeFavorite(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    await this.items.setFavorite(u, id, false);
  }

  @Get('recents')
  recents(@CurrentUser() u: AuthUser, @Query('limit') limit?: string) {
    return this.items.listRecents(u, Math.min(num(limit, 20), 100));
  }

  @Get('tags')
  tags(@CurrentUser() u: AuthUser) {
    return this.items.listTags(u);
  }

  @Get('todo')
  todo(@CurrentUser() u: AuthUser, @Query('limit') limit?: string) {
    return this.admin.todo(u, Math.min(num(limit, 20), 100));
  }
}

/** The links people open without an account. The token (and the password) is the only credential. */
@Public()
@Controller('public')
export class PublicController {
  constructor(private readonly links: Links) {}

  @Get('links/:token')
  open(
    @Param('token') token: string,
    @Headers('x-link-password') password: string | undefined,
    @Query('folderId') folderId?: string,
  ) {
    return this.links.open(token, password, folderId);
  }

  @Get('links/:token/download')
  download(
    @Param('token') token: string,
    @Headers('x-link-password') password: string | undefined,
    @Query('fileId') fileId: string | undefined,
    @Res() res: Response,
  ) {
    return this.links.download(res, token, password, fileId);
  }

  @Get('deposits/:token')
  depositInfo(@Param('token') token: string, @Headers('x-link-password') password: string | undefined) {
    return this.links.depositInfo(token, password);
  }

  @Post('deposits/:token')
  deposit(
    @Param('token') token: string,
    @Headers('x-link-password') password: string | undefined,
    @Req() req: Request,
  ) {
    return this.links.depositFile(token, password, req);
  }
}

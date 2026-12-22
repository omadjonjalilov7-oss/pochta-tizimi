import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Res,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { createReadStream, existsSync } from 'fs';
import type { Response } from 'express';
import { DocumentsService } from './documents.service';
import { QrApprovalService } from './qr-approval.service';
import { ReportService } from './report.service';
import { CreateDocumentDto } from './dto/create-document.dto';
import { MarkBulkDto } from './dto/mark-bulk.dto';
import { UpdateDocumentDto } from './dto/update-document.dto';
import { SendDocumentDto } from './dto/send-document.dto';
import { AddApproversDto, ApproveDocumentDto, ApproveOverdueDocumentDto, CommentDto, ExtendDeadlineDto, ForwardDto, PresentToLeaderDto, RejectDto } from './dto/document-action.dto';
import {
  CompleteTargetDto,
  CreateResolutionDto,
  RescheduleTargetDto,
  UpdateResolutionDto,
} from './dto/resolution.dto';
import { SignDocumentDto } from './dto/sign.dto';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentUser, CurrentUserPayload } from '../auth/decorators/current-user.decorator';

@Controller('documents')
@UseGuards(JwtAuthGuard)
export class DocumentsController {
  constructor(
    private readonly docs: DocumentsService,
    private readonly qrApproval: QrApprovalService,
    private readonly reports: ReportService,
  ) {}

  @Post()
  create(@CurrentUser() user: CurrentUserPayload, @Body() dto: CreateDocumentDto) {
    return this.docs.create(user.id, dto);
  }

  @Get('mine')
  listMine(@CurrentUser() user: CurrentUserPayload) {
    return this.docs.listMine(user.id);
  }

  @Get('drafts')
  listDrafts(@CurrentUser() user: CurrentUserPayload) {
    return this.docs.listDrafts(user.id);
  }

  @Get('tasks')
  listTasks(@CurrentUser() user: CurrentUserPayload) {
    return this.docs.listTasks(user.id);
  }

  @Get('executions')
  listExecutions(@CurrentUser() user: CurrentUserPayload) {
    return this.docs.listExecutions(user.id);
  }

  @Get('incoming')
  listIncoming(@CurrentUser() user: CurrentUserPayload) {
    return this.docs.listIncoming(user.id);
  }

  @Get('outgoing')
  listOutgoing(@CurrentUser() user: CurrentUserPayload) {
    return this.docs.listOutgoing(user.id);
  }

  @Get('internal')
  listInternal(@CurrentUser() user: CurrentUserPayload) {
    return this.docs.listInternal(user.id);
  }

  @Get('archive')
  listArchive(@CurrentUser() user: CurrentUserPayload) {
    return this.docs.listArchive(user.id);
  }

  @Get('to-sign')
  listToSign(@CurrentUser() user: CurrentUserPayload) {
    return this.docs.listToSign(user.id);
  }

  // "Tayyor hujjatlar" — bosh direktor (avazbek) tasdiqlagan hujjatlar
  // (asosan admin/kanselyariya menyusi uchun).
  @Get('leader-approved')
  listLeaderApproved(@CurrentUser() user: CurrentUserPayload) {
    return this.docs.listLeaderApproved(user.id);
  }

  @Get('control')
  listControl(@CurrentUser() user: CurrentUserPayload) {
    return this.docs.listControl(user.id);
  }

  // ── Buxgalter oynasi — bajarilgan (done) hujjatlar + shaxsiy "to'langan" belgilari ──
  // mini_bux ham to'liq ishlaydi (o'z belgilari bilan, mustaqil).
  @Get('accountant/done')
  listAccountantDone(@CurrentUser() user: CurrentUserPayload) {
    this.ensureAccountant(user);
    return this.docs.listAccountantDone(user.id);
  }

  @Post('accountant/mark')
  markAccountantPaid(
    @CurrentUser() user: CurrentUserPayload,
    @Body('documentId', ParseUUIDPipe) documentId: string,
    @Body('kind') kind?: string,
  ) {
    this.ensureAccountant(user);
    const markKind: 'paid' | 'other' = kind === 'other' ? 'other' : 'paid';
    return this.docs.markAccountantPaid(user.id, documentId, markKind);
  }

  @Delete('accountant/mark/:id')
  unmarkAccountantPaid(
    @CurrentUser() user: CurrentUserPayload,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    this.ensureAccountant(user);
    return this.docs.unmarkAccountantPaid(user.id, id);
  }

  // Galichka bilan tanlab, bir nechta hujjatни birдан ko'chirish.
  @Post('accountant/mark-bulk')
  markAccountantBulk(
    @CurrentUser() user: CurrentUserPayload,
    @Body() dto: MarkBulkDto,
  ) {
    this.ensureAccountant(user);
    return this.docs.markAccountantBulk(user.id, dto.documentIds, dto.kind);
  }

  // Buxgalter oynasida ishlay oladiganlar: admin, kanselyariya, buxgalter, mini_bux.
  // Har biri O'Z belgilari bilan mustaqil ishlaydi (boshqalarники buzilmaydi).
  private ensureAccountant(user: CurrentUserPayload) {
    if (
      user.role !== 'admin' &&
      user.role !== 'chancellery' &&
      user.role !== 'buxgalter' &&
      user.role !== 'mini_bux'
    ) {
      throw new ForbiddenException('Buxgalter oynasi uchun ruxsat yo‘q');
    }
  }

  // ── Nazorat oynalari (faqat admin/kanselyariya) ──
  private ensureStaff(user: CurrentUserPayload) {
    if (user.role !== 'admin' && user.role !== 'chancellery' && user.role !== 'buxgalter') {
      throw new ForbiddenException('Nazorat oynalari faqat administrator, kanselyariya yoki buxgalter uchun');
    }
  }

  @Get('control/stats')
  controlStats(@CurrentUser() user: CurrentUserPayload) {
    this.ensureStaff(user);
    return this.docs.getControlStats();
  }

  @Get('control/incoming')
  controlIncoming(@CurrentUser() user: CurrentUserPayload) {
    this.ensureStaff(user);
    return this.docs.listControlByType('incoming');
  }

  @Get('control/outgoing')
  controlOutgoing(@CurrentUser() user: CurrentUserPayload) {
    this.ensureStaff(user);
    return this.docs.listControlByType('outgoing');
  }

  @Get('control/internal')
  controlInternal(@CurrentUser() user: CurrentUserPayload) {
    this.ensureStaff(user);
    return this.docs.listControlByType('internal');
  }

  @Get('control/ready-internal')
  controlReadyInternal(@CurrentUser() user: CurrentUserPayload) {
    this.ensureStaff(user);
    return this.docs.listControlReadyInternal();
  }

  // Ochiq topshiriqlar nazorati — kanselyariya hali "bajarildi" belgilamagan
  @Get('control/open-tasks')
  controlOpenTasks(@CurrentUser() user: CurrentUserPayload) {
    this.ensureStaff(user);
    return this.docs.listControlOpenTasks();
  }

  @Get('department')
  listDepartment(@CurrentUser() user: CurrentUserPayload) {
    return this.docs.listDepartment(user.id);
  }

  @Get('calendar')
  getCalendar(
    @CurrentUser() user: CurrentUserPayload,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    return this.docs.getCalendar(user.id, from, to);
  }

  // Bo'lim bo'yicha keyingi hujjat raqamini oldindan ko'rsatish (counter'ni oshirmaydi)
  @Get('next-number')
  previewNextNumber(@Query('deptId') deptId: string) {
    if (!deptId) return { number: null };
    return this.docs.previewNextNumber(deptId);
  }

  // Yagona ID (asaka-...), tartib raqami yoki mavzu bo'yicha qidiruv — rolga qarab
  @Get('search')
  search(@CurrentUser() user: CurrentUserPayload, @Query('q') q?: string) {
    return this.docs.search(user.id, q ?? '');
  }

  @Get('stats/mine')
  myStats(
    @CurrentUser() user: CurrentUserPayload,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    return this.docs.getStats(user.id, from, to);
  }

  @Get('stats/global')
  globalStats(
    @CurrentUser() user: CurrentUserPayload,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    const canSeeAll = user.role === 'admin' || user.role === 'chancellery' || user.role === 'buxgalter';
    if (!canSeeAll) {
      throw new ForbiddenException("Global statistika faqat administrator yoki konselyariya uchun");
    }
    return this.docs.getGlobalStats(from, to);
  }

  @Get('report/preview')
  reportPreview(
    @CurrentUser() user: CurrentUserPayload,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('type') type?: string,
    @Query('search') search?: string,
  ) {
    const canSeeAll = user.role === 'admin' || user.role === 'chancellery' || user.role === 'buxgalter';
    return this.reports.preview(user.id, canSeeAll, from, to, type, search);
  }

  @Get('report')
  async exportReport(
    @CurrentUser() user: CurrentUserPayload,
    @Res() res: Response,
    @Query('format') format?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('type') type?: string,
    @Query('search') search?: string,
  ) {
    const fmt = format === 'pdf' ? 'pdf' : 'excel';
    const canSeeAll = user.role === 'admin' || user.role === 'chancellery' || user.role === 'buxgalter';
    const { filename, mime, buffer } = await this.reports.generate(
      user.id,
      canSeeAll,
      fmt,
      from,
      to,
      type,
      search,
    );
    res.setHeader('Content-Type', mime);
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(buffer);
  }

  @Get(':id/pdf')
  async exportPdf(
    @CurrentUser() user: CurrentUserPayload,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Res() res: Response,
  ) {
    const { filename, buffer } = await this.docs.exportPdf(user.id, id);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${filename}"`,
    );
    res.send(buffer);
  }

  @Get(':id/signable-payload')
  getSignablePayload(
    @CurrentUser() user: CurrentUserPayload,
    @Param('id', new ParseUUIDPipe()) id: string,
  ) {
    return this.docs.getSignablePayload(user.id, id);
  }

  @Post('resolution-target/:id/complete')
  completeTarget(
    @CurrentUser() user: CurrentUserPayload,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: CompleteTargetDto,
  ) {
    return this.docs.completeTarget(user.id, id, dto, user.role);
  }

  // Ijrochi xodim topshiriqqa izoh (javob) yozadi — bajarilgan deb belgilamaydi
  @Post('resolution-target/:id/note')
  addTargetNote(
    @CurrentUser() user: CurrentUserPayload,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: CompleteTargetDto,
  ) {
    return this.docs.addTargetNote(user.id, id, dto);
  }

  // Topshiriqni "qayta yuklash" — muddatni o'zgartirib, ijrochini qayta xabardor qilish
  @Patch('resolution-target/:id/reschedule')
  rescheduleTarget(
    @CurrentUser() user: CurrentUserPayload,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: RescheduleTargetDto,
  ) {
    return this.docs.rescheduleTarget(user.id, id, dto, user.role);
  }

  // Rezolyutsiyani tahrirlash / o'chirish — muallif yoki kanselyariya
  @Patch('resolution/:id')
  updateResolution(
    @CurrentUser() user: CurrentUserPayload,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: UpdateResolutionDto,
  ) {
    return this.docs.updateResolution(user.id, id, dto, user.role);
  }

  @Delete('resolution/:id')
  deleteResolution(
    @CurrentUser() user: CurrentUserPayload,
    @Param('id', new ParseUUIDPipe()) id: string,
  ) {
    return this.docs.deleteResolution(user.id, id, user.role);
  }

  // MUHIM: quyidagi ikki route ':id' (findOne) dan OLDIN turishi shart, aks holda
  // '/documents/approval-status' so'rovi ':id' route'iga tushib, UUID validatsiya
  // xatosi (400) beradi va sahifa doim bo'sh ko'rinadi.
  @Get('approval-status')
  getApprovalStats(@CurrentUser() user: CurrentUserPayload) {
    return this.qrApproval.getAggregateApprovalStats(user.id);
  }

  @Get('approval-status/filter')
  filterByApprovalStatus(
    @CurrentUser() user: CurrentUserPayload,
    @Query('status') status: 'approved' | 'pending' | 'rejected' | 'partially_approved' = 'pending',
    @Query('limit') limit: string = '50',
    @Query('offset') offset: string = '0',
  ) {
    return this.qrApproval.filterDocumentsByApprovalStatus(
      user.id,
      status,
      parseInt(limit),
      parseInt(offset),
    );
  }

  @Get(':id')
  findOne(
    @CurrentUser() user: CurrentUserPayload,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Query('lang') lang?: string,
  ) {
    return this.docs.findOne(user.id, id, lang);
  }

  // Hujjat uchun QR kod (PNG data URL) + ommaviy skaner linki
  @Get(':id/qr')
  getQr(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Query('base') base?: string,
  ) {
    return this.docs.generateQr(id, base);
  }

  @Patch(':id')
  update(
    @CurrentUser() user: CurrentUserPayload,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: UpdateDocumentDto,
  ) {
    return this.docs.update(user.id, id, dto);
  }

  @Delete(':id')
  remove(
    @CurrentUser() user: CurrentUserPayload,
    @Param('id', new ParseUUIDPipe()) id: string,
  ) {
    return this.docs.remove(user.id, id);
  }

  // Admin uchun bir yoki bir nechta hujjatni ommaviy o'chirish
  @Post('bulk-delete')
  bulkRemove(
    @CurrentUser() user: CurrentUserPayload,
    @Body() dto: { ids: string[] },
  ) {
    if (user.role !== 'admin') {
      throw new ForbiddenException("Ommaviy o'chirish faqat administrator uchun");
    }
    return this.docs.bulkRemove(dto.ids ?? []);
  }

  @Post(':id/send')
  send(
    @CurrentUser() user: CurrentUserPayload,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: SendDocumentDto,
  ) {
    return this.docs.sendForApproval(user.id, id, dto);
  }

  @Post(':id/approve')
  approve(
    @CurrentUser() user: CurrentUserPayload,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: ApproveDocumentDto,
  ) {
    return this.docs.approve(user.id, id, dto);
  }

  @Post(':id/add-approvers')
  addApprovers(
    @CurrentUser() user: CurrentUserPayload,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: AddApproversDto,
  ) {
    return this.docs.addApprovers(user.id, id, dto);
  }

  @Post(':id/reject')
  reject(
    @CurrentUser() user: CurrentUserPayload,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: RejectDto,
  ) {
    return this.docs.reject(user.id, id, dto);
  }

  @Post(':id/approve-overdue')
  approveOverdue(
    @CurrentUser() user: CurrentUserPayload,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: ApproveOverdueDocumentDto,
  ) {
    return this.docs.approveOverdueDocument(user.id, id, dto);
  }

  @Patch(':id/extend-deadline')
  extendDeadline(
    @CurrentUser() user: CurrentUserPayload,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: ExtendDeadlineDto,
  ) {
    return this.docs.extendDeadline(user.id, id, dto);
  }

  @Post(':id/comment')
  comment(
    @CurrentUser() user: CurrentUserPayload,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: CommentDto,
  ) {
    return this.docs.addComment(user.id, id, dto);
  }

  // Izohni tahrirlash — faqat izoh muallifi yoki admin.
  @Patch(':id/comment/:commentId')
  editComment(
    @CurrentUser() user: CurrentUserPayload,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Param('commentId', new ParseUUIDPipe()) commentId: string,
    @Body() dto: CommentDto,
  ) {
    return this.docs.editComment(user.id, id, commentId, dto);
  }

  // Izohni o'chirish — faqat izoh muallifi yoki admin.
  @Delete(':id/comment/:commentId')
  deleteComment(
    @CurrentUser() user: CurrentUserPayload,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Param('commentId', new ParseUUIDPipe()) commentId: string,
  ) {
    return this.docs.deleteComment(user.id, id, commentId);
  }

  // Tasdiqlash zanjiridan ishtirokchini olib tashlash — faqat admin.
  @Delete(':id/participants/:participantId')
  removeParticipant(
    @CurrentUser() user: CurrentUserPayload,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Param('participantId', new ParseUUIDPipe()) participantId: string,
  ) {
    return this.docs.removeParticipant(user.id, id, participantId);
  }

  @Post(':id/forward')
  forward(
    @CurrentUser() user: CurrentUserPayload,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: ForwardDto,
  ) {
    return this.docs.forward(user.id, id, dto);
  }

  @Post(':id/resolution')
  addResolution(
    @CurrentUser() user: CurrentUserPayload,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: CreateResolutionDto,
  ) {
    return this.docs.addResolution(user.id, id, dto, user.role);
  }

  @Post(':id/present-to-leader')
  presentToLeader(
    @CurrentUser() user: CurrentUserPayload,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: PresentToLeaderDto,
  ) {
    return this.docs.presentToLeader(user.id, id, dto, user.role);
  }

  @Post(':id/sign')
  sign(
    @CurrentUser() user: CurrentUserPayload,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: SignDocumentDto,
  ) {
    return this.docs.sign(user.id, id, dto);
  }

  // "Podpisat" — hujjatni imzolash uchun bosh direktorga (avazbek) yuborish.
  @Post(':id/send-to-sign')
  sendToSign(
    @CurrentUser() user: CurrentUserPayload,
    @Param('id', new ParseUUIDPipe()) id: string,
  ) {
    return this.docs.sendToSign(user.id, id);
  }

  // "Raxbarga yuborish" — tasdiqlash zanjiri tugagach hujjatni bosh direktorga
  // (avazbek) tasdiq uchun yuborish. Ichki hujjatlar uchun ham ishlaydi.
  @Post(':id/send-to-leader')
  sendToLeader(
    @CurrentUser() user: CurrentUserPayload,
    @Param('id', new ParseUUIDPipe()) id: string,
  ) {
    return this.docs.sendToLeader(user.id, id);
  }

  @Post(':id/attachments')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 100 * 1024 * 1024 } }))
  uploadAttachment(
    @CurrentUser() user: CurrentUserPayload,
    @Param('id', new ParseUUIDPipe()) id: string,
    @UploadedFile() file: Express.Multer.File,
  ) {
    return this.docs.uploadAttachment(user.id, id, file);
  }

  // Biriktirilgan faylni (Word'da tahrirlangandan so'ng) o'rniga qayta yuklash.
  @Post(':id/attachments/:attId/replace')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 100 * 1024 * 1024 } }))
  replaceAttachment(
    @CurrentUser() user: CurrentUserPayload,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Param('attId', new ParseUUIDPipe()) attId: string,
    @UploadedFile() file: Express.Multer.File,
  ) {
    return this.docs.replaceAttachment(user.id, id, attId, file);
  }

  // O'zimizning brauzer ichi muharriri: biriktirmani tahrirlash uchun HTML
  // ko'rinishда beradi (LibreOffice orqali Word/ODT/RTF → HTML).
  @Get(':id/attachments/:attId/html')
  getAttachmentHtml(
    @CurrentUser() user: CurrentUserPayload,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Param('attId', new ParseUUIDPipe()) attId: string,
  ) {
    return this.docs.getAttachmentAsHtml(user.id, id, attId);
  }

  // Tahrirlangan HTML'ни yana asl formatga aylantirib saqlaydi.
  @Post(':id/attachments/:attId/html')
  saveAttachmentHtml(
    @CurrentUser() user: CurrentUserPayload,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Param('attId', new ParseUUIDPipe()) attId: string,
    @Body('html') html: string,
  ) {
    return this.docs.saveAttachmentFromHtml(user.id, id, attId, html ?? '');
  }

  @Get(':id/attachments/:attId/download')
  async downloadAttachment(
    @CurrentUser() user: CurrentUserPayload,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Param('attId', new ParseUUIDPipe()) attId: string,
    @Res() res: Response,
  ) {
    const f = await this.docs.downloadAttachment(user.id, id, attId);
    res.set({
      'Content-Type': f.mimeType,
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(f.filename)}`,
      'Content-Length': String(f.sizeBytes),
    });
    createReadStream(f.fullPath).pipe(res);
  }

  // Biriktirmani online ko'rish uchun PDF ko'rinishida beradi (Office fayllar
  // LibreOffice orqali PDF'ga aylantiriladi va keshlanadi).
  @Get(':id/attachments/:attId/pdf')
  async attachmentPdf(
    @CurrentUser() user: CurrentUserPayload,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Param('attId', new ParseUUIDPipe()) attId: string,
    @Res() res: Response,
  ) {
    const f = await this.docs.getAttachmentAsPdf(user.id, id, attId);
    if (!existsSync(f.fullPath)) {
      res.status(404).send('Not found');
      return;
    }
    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(f.filename)}`,
    });
    createReadStream(f.fullPath).pipe(res);
  }

  // Tasdiqlash zanjirini Word'ga eksport qilish uchun ma'lumot (F.I.Sh., sana,
  // QR). QR faqat serverda yaratiladi, shu bois frontend shu endpoint'dan oladi.
  @Get(':id/chain-export')
  chainExport(
    @CurrentUser() user: CurrentUserPayload,
    @Param('id', new ParseUUIDPipe()) id: string,
  ) {
    return this.docs.getChainExport(user.id, id);
  }

  // Hujjatni yagona PDF sifatida beradi (shablon + biriktirilgan fayl birga).
  // ?inline=1 bo'lsa brauzerda ochiladigan (preview), aks holda yuklanadigan.
  @Get(':id/export-pdf')
  async exportDocPdf(
    @CurrentUser() user: CurrentUserPayload,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Query('inline') inline: string | undefined,
    @Res() res: Response,
  ) {
    const { buffer, filename } = await this.docs.buildExportPdf(user.id, id);
    const disposition = inline === '1' ? 'inline' : 'attachment';
    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': `${disposition}; filename*=UTF-8''${encodeURIComponent(
        filename,
      )}`,
      'Content-Length': String(buffer.length),
    });
    res.end(buffer);
  }

  @Delete(':id/attachments/:attId')
  deleteAttachment(
    @CurrentUser() user: CurrentUserPayload,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Param('attId', new ParseUUIDPipe()) attId: string,
  ) {
    return this.docs.deleteAttachment(user.id, id, attId);
  }

  // ── QR TASDIQQA VA APPROVAL STATUS ──────────────────────────────
  // DIQQAT: 'approval-status' va 'approval-status/filter' route'lari @Get(':id')
  // dan YUQORIDA (findOne'dan oldin) e'lon qilingan — aks holda NestJS ularni
  // ':id' deb qabul qilib, ParseUUIDPipe 400 xato beradi.

  @Get(':id/approval-status')
  getApprovalStatus(
    @CurrentUser() user: CurrentUserPayload,
    @Param('id', new ParseUUIDPipe()) id: string,
  ) {
    return this.qrApproval.getApprovalStatus(id);
  }

  @Patch(':id/approve-with-qr')
  approveWithQr(
    @CurrentUser() user: CurrentUserPayload,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: { qrCode: string; participantId: string },
  ) {
    return this.docs.approveDocumentWithQr(user.id, id, dto.participantId, dto.qrCode);
  }

  @Patch(':id/reject-with-qr')
  rejectWithQr(
    @CurrentUser() user: CurrentUserPayload,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: { qrCode: string; participantId: string; reason: string },
  ) {
    return this.docs.rejectDocumentWithQr(user.id, id, dto.participantId, dto.qrCode, dto.reason);
  }
}

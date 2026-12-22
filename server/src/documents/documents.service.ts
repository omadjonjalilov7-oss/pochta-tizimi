import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  forwardRef,
  Inject,
} from '@nestjs/common';
import {
  DocumentStatus,
  DocumentType,
  EdoTaskStatus,
  ParticipantRole,
  ParticipantStatus,
  Prisma,
} from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { MessagesService } from '../messages/messages.service';
import { MessagesGateway } from '../messages/messages.gateway';
import { UsersService } from '../users/users.service';
import { SettingsService } from '../settings/settings.service';
import { NotificationsService } from '../notifications/notifications.service';
import { CreateDocumentDto } from './dto/create-document.dto';
import { UpdateDocumentDto } from './dto/update-document.dto';
import { SendDocumentDto } from './dto/send-document.dto';
import { sanitizeRichHtml } from '../common/sanitize';
import { decodeMulterFilename } from '../common/filename';
import {
  convertOfficeToPdf,
  convertDocToHtml,
  convertHtmlToDoc,
  convertHtmlToPdf,
} from '../common/office-to-pdf';
import { mergePdfBuffers } from '../common/pdf-merge';
import { randomBytes } from 'crypto';
import { JwtService } from '@nestjs/jwt';
import * as QRCode from 'qrcode';
import {
  AddApproversDto,
  ApproveDocumentDto,
  ApproveOverdueDocumentDto,
  CommentDto,
  ExtendDeadlineDto,
  ForwardDto,
  PresentToLeaderDto,
  RejectDto,
} from './dto/document-action.dto';
import { CompleteTargetDto, CreateResolutionDto, UpdateResolutionDto } from './dto/resolution.dto';
import { SignDocumentDto } from './dto/sign.dto';
import { buildDocumentPdf } from './documents.pdf';
import {
  AUTO_CHAIN_LOGINS,
  MANDATORY_APPROVER_LOGINS,
  buildIchkiTokens,
  renderIchki,
  renderIchkiYangi,
  renderInternalDefault,
  internalKindLabel,
  fillCustomPlaceholders,
  stripTaskTypePrefix,
  toCyrillic,
} from './template-fill';
import { ConfigService } from '@nestjs/config';
import { QrApprovalService } from './qr-approval.service';
import { EimzoVerifyService, SignatureVerifyResult } from './eimzo-verify.service';
import { promises as fs } from 'fs';
import * as path from 'path';
import * as os from 'os';
import { v4 as uuid } from 'uuid';

const FORBIDDEN_EXTS = ['.exe', '.bat', '.cmd', '.ps1', '.vbs', '.scr', '.js', '.msi'];

const MAX_CHAIN_DEPTH = 10;

function countBy<T>(arr: T[], key: (x: T) => string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const x of arr) {
    const k = key(x);
    out[k] = (out[k] || 0) + 1;
  }
  return out;
}

function categoryFromType(type: DocumentType): string {
  switch (type) {
    case 'internal':
      return 'INT';
    case 'incoming':
      return 'IN';
    case 'outgoing':
      return 'OUT';
  }
}

// Bo'limning eng yuqori (rank kichik) lavozimga ega xodimini topadi
async function findDeptHead(
  prisma: PrismaService,
  deptId: string,
  excludeUserId?: string,
): Promise<string | null> {
  const candidates = await prisma.user.findMany({
    where: {
      departmentId: deptId,
      isActive: true,
      ...(excludeUserId ? { NOT: { id: excludeUserId } } : {}),
    },
    select: { id: true, position: { select: { rank: true } } },
    orderBy: [{ position: { rank: 'asc' } }],
  });
  if (candidates.length === 0) return null;
  // Eng kichik rank — eng yuqori lavozim
  return candidates[0].id;
}

const FULL_INCLUDE = {
  createdBy: {
    select: { id: true, fullName: true, login: true, avatarPath: true, position: { select: { name: true, rank: true } }, department: { select: { name: true } } },
  },
  numberDept: { select: { id: true, name: true, code: true } },
  targetDept: { select: { id: true, name: true, code: true } },
  senderOrg: { select: { id: true, name: true, inn: true, address: true, phone: true, note: true } },
  journal: { select: { id: true, name: true, prefix: true, kind: true } },
  attachments: {
    orderBy: { createdAt: 'asc' as const },
    include: {
      uploadedBy: { select: { id: true, fullName: true, login: true, avatarPath: true } },
    },
  },
  currentHolder: {
    select: { id: true, fullName: true, login: true, avatarPath: true },
  },
  participants: {
    orderBy: { order: 'asc' as const },
    include: {
      user: {
        select: {
          id: true,
          fullName: true,
          login: true,
          avatarPath: true,
          position: { select: { name: true, rank: true } },
          department: { select: { name: true } },
        },
      },
    },
  },
  comments: {
    orderBy: { createdAt: 'asc' as const },
    include: {
      author: { select: { id: true, fullName: true, login: true, avatarPath: true } },
    },
  },
  audit: {
    orderBy: { createdAt: 'asc' as const },
    include: {
      actor: { select: { id: true, fullName: true, login: true, avatarPath: true } },
    },
  },
  resolutions: {
    orderBy: { createdAt: 'asc' as const },
    include: {
      author: { select: { id: true, fullName: true, login: true, avatarPath: true } },
      targets: {
        include: {
          user: { select: { id: true, fullName: true, login: true, avatarPath: true } },
        },
      },
    },
  },
  signatures: {
    orderBy: { signedAt: 'asc' as const },
    select: {
      id: true,
      documentId: true,
      signerId: true,
      certSerial: true,
      certSubject: true,
      certIssuer: true,
      certValidFrom: true,
      certValidTo: true,
      signatureHash: true,
      signedAt: true,
      verified: true,
      verifiedAt: true,
      verifyError: true,
      verifyMethod: true,
      tsaTime: true,
      signer: { select: { id: true, fullName: true, login: true, avatarPath: true } },
    },
  },
};

@Injectable()
export class DocumentsService {
  private readonly attDir: string;
  private readonly attMaxBytes: number;
  private readonly pdfCacheDir: string;

  constructor(
    private readonly prisma: PrismaService,
    @Inject(forwardRef(() => MessagesService))
    private readonly messages: MessagesService,
    @Inject(forwardRef(() => MessagesGateway))
    private readonly gateway: MessagesGateway,
    private readonly config: ConfigService,
    private readonly users: UsersService,
    private readonly settings: SettingsService,
    @Inject(forwardRef(() => QrApprovalService))
    private readonly qrApproval: QrApprovalService,
    private readonly jwt: JwtService,
    private readonly notifications: NotificationsService,
    private readonly eimzoVerify: EimzoVerifyService,
  ) {
    this.attDir =
      this.config.get<string>('ATTACHMENTS_DIR') || 'C:\\D\\pochta\\storage\\attachments';
    this.attMaxBytes =
      parseInt(this.config.get('MAX_FILE_SIZE_MB', '50'), 10) * 1024 * 1024;
    // Office fayllardan yasalgan PDF'lar keshi.
    this.pdfCacheDir = path.join(this.attDir, '_pdf_cache');
  }

  // ── YARATISH / TAHRIRLASH ──────────────────────────────────────────────

  async create(userId: string, dto: CreateDocumentDto) {
    const year = new Date().getFullYear();
    const category = categoryFromType(dto.type);
    // Qoralama uchun raqam vaqtinchalik — yuborilganda haqiqiy raqamga almashtiriladi
    const draftNumber = `DRAFT-${Date.now().toString(36).toUpperCase()}-${Math.random()
      .toString(36)
      .slice(2, 6)
      .toUpperCase()}`;

    // Har qanday foydalanuvchi istalgan turdagi hujjatni (jumladan chiquvchi)
    // yarata oladi. Tashqi hujjatni IMZOLASH/YUBORISH esa alohida huquq
    // (canSignExternal/canSendExternal) talab qiladi — u o'z joyida tekshiriladi.

    // Ro'yxatga olish jurnali har doim yaratuvchining bo'limi bo'ladi —
    // hech kim (admin ham) uni o'zgartira olmaydi.
    const creator = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { departmentId: true },
    });
    const numberDeptId = creator?.departmentId ?? null;

    // Ijro muddati faqat xodim qo'lda kiritganda o'rnatiladi (avtomatik 3/5/7 kun yo'q).
    const deadline: Date | null = dto.deadline ? new Date(dto.deadline) : null;

    // Foydalanuvchi hujjat raqamini qo'lda kiritgan bo'lsa (har qanday turdagi
    // hujjat uchun) — uni to'g'ridan-to'g'ri ishlatamiz (finalizeNumber DRAFT-
    // bilan boshlanmagan raqamni saqlab qoladi). Aks holda vaqtinchalik draft
    // raqami beriladi va yuborilganda/tasdiqlanganda avtomat raqam olinadi.
    const manualNum = dto.manualNumber?.trim();
    if (manualNum) await this.assertNumberAvailable(manualNum);
    const initialNumber = manualNum || draftNumber;

    const doc = await this.prisma.$transaction(async (tx) => {
      const docUid = await this.allocateDocUid(tx);
      const d = await tx.document.create({
        data: {
          number: initialNumber,
          docUid,
          numberCategory: category,
          publicToken: randomBytes(16).toString('hex'), // 32 belgili ommaviy QR token
          year,
          type: dto.type,
          internalKind:
            dto.type === 'internal' ? (dto.internalKind ?? 'service_letter') : null,
          subject: dto.subject,
          shortInfo: dto.shortInfo,
          body: sanitizeRichHtml(dto.body ?? ''),
          status: 'draft',
          isExternal: dto.type === 'outgoing',
          externalRecipient: dto.type === 'outgoing' ? dto.externalRecipient : null,
          senderOrgId: dto.type !== 'internal' ? (dto.senderOrgId ?? null) : null,
          journalId: dto.journalId ?? null,
          deadline,
          createdById: userId,
          currentHolderId: userId,
          numberDeptId,
          targetDeptId: dto.targetDeptId ?? null,
          templateId: dto.templateId ?? null,
          issueGroup: dto.issueGroup ?? null,
          issues: dto.issues ?? null,
          tags: dto.tags ?? [],
          xdfuDsp: dto.xdfuDsp ?? false,
          qrLess: dto.qrLess ?? false,
          deliverAsAppeal: dto.type === 'outgoing' ? (dto.deliverAsAppeal ?? false) : false,
          replyRequired: dto.type === 'outgoing' ? (dto.replyRequired ?? false) : false,
          formApproversAfterSign:
            dto.type === 'internal' ? (dto.formApproversAfterSign ?? false) : false,
          // Kiruvchi korrespondensiyani ro'yxatga olish maydonlari
          deliveryType: dto.deliveryType ?? null,
          incomingDocKind: dto.incomingDocKind ?? null,
          docName: dto.docName ?? null,
          higherOrder: dto.higherOrder ?? null,
          predmet: dto.predmet ?? null,
          incomingNumber: dto.incomingNumber ?? null,
          outgoingNumber: dto.outgoingNumber ?? null,
          incomingDate: dto.incomingDate ? new Date(dto.incomingDate) : null,
          outgoingDate: dto.outgoingDate ? new Date(dto.outgoingDate) : null,
          signatory: dto.signatory ?? null,
          executor: dto.executor ?? null,
          contactPhone: dto.contactPhone ?? null,
          directRouting: dto.directRouting ?? false,
          urgent: dto.urgent ?? false,
        },
      });
      await tx.documentParticipant.create({
        data: {
          documentId: d.id,
          userId,
          role: ParticipantRole.creator,
          order: 0,
          status: ParticipantStatus.approved,
          actedAt: new Date(),
        },
      });
      if (dto.approverIds && dto.approverIds.length > 0) {
        await this.saveApproverChain(tx, d.id, dto.approverIds, userId);
      }
      await tx.documentAuditLog.create({
        data: { documentId: d.id, actorId: userId, action: 'created' },
      });
      return d;
    });

    return this.findOne(userId, doc.id);
  }

  async update(userId: string, id: string, dto: UpdateDocumentDto) {
    const doc = await this.prisma.document.findUnique({ where: { id } });
    if (!doc) throw new NotFoundException('Hujjat topilmadi');

    // omadjon / omadjon1 loginlari — maxsus tahrirchi: hujjat allaqachon
    // tasdiqlash uchun yuborilgan (draft bo'lmagan) bo'lsa ham mavzu va matnni
    // o'zgartira oladi. Qolgan foydalanuvchilar faqat o'z qoralamasini tahrirlaydi.
    const editor = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { login: true },
    });
    const isSuperEditor =
      editor?.login === 'omadjon' || editor?.login === 'omadjon1';
    const isDraft = doc.status === 'draft';

    if (!isSuperEditor) {
      if (doc.createdById !== userId) {
        throw new ForbiddenException('Hujjatni faqat yaratuvchi tahrirlay oladi');
      }
      if (!isDraft) {
        throw new BadRequestException('Faqat qoralama tahrirlanadi');
      }
    }

    // Maxsus tahrirchi draft bo'lmagan hujjatni tahrirlaganda faqat mavzu/matn
    // o'zgartiriladi — tur, raqam, tasdiqlovchilar zanjiri va h.k. o'zgarmaydi.
    const restrictToContent = isSuperEditor && !isDraft;

    const data: Prisma.DocumentUpdateInput = {};
    if (dto.subject !== undefined) data.subject = dto.subject;
    if (dto.shortInfo !== undefined) data.shortInfo = dto.shortInfo;
    if (dto.body !== undefined) data.body = sanitizeRichHtml(dto.body);
    if (dto.externalRecipient !== undefined && doc.type === 'outgoing') {
      data.externalRecipient = dto.externalRecipient;
    }
    if (dto.senderOrgId !== undefined) {
      const effTypeForSender = dto.type ?? doc.type;
      data.senderOrg =
        effTypeForSender !== 'internal' && dto.senderOrgId
          ? { connect: { id: dto.senderOrgId } }
          : { disconnect: true };
    }
    if (dto.journalId !== undefined) {
      data.journal = dto.journalId
        ? { connect: { id: dto.journalId } }
        : { disconnect: true };
    }
    if (dto.type !== undefined && dto.type !== doc.type) {
      // Qoralama bo'lgani uchun tipni o'zgartirishga ruxsat berishimiz mumkin
      data.type = dto.type;
      data.numberCategory = categoryFromType(dto.type);
      data.isExternal = dto.type === 'outgoing';
    }
    if (dto.deadline !== undefined) {
      data.deadline = dto.deadline ? new Date(dto.deadline) : null;
    }
    // Ro'yxatga olish jurnali (numberDept) — hech kim o'zgartira olmaydi,
    // har doim yaratuvchining bo'limi qat'iy qoladi.
    if (dto.targetDeptId !== undefined) {
      data.targetDept = dto.targetDeptId
        ? { connect: { id: dto.targetDeptId } }
        : { disconnect: true };
    }
    if (dto.templateId !== undefined) {
      data.template = dto.templateId
        ? { connect: { id: dto.templateId } }
        : { disconnect: true };
    }
    if (dto.issueGroup !== undefined) data.issueGroup = dto.issueGroup || null;
    if (dto.issues !== undefined) data.issues = dto.issues || null;
    if (dto.tags !== undefined) data.tags = dto.tags;
    if (dto.xdfuDsp !== undefined) data.xdfuDsp = dto.xdfuDsp;
    if (dto.qrLess !== undefined) data.qrLess = dto.qrLess;
    // Faqat mos tur uchun saqlaymiz
    const effType = dto.type ?? doc.type;
    // Hujjat raqamini qo'lda kiritish/avtomatga qaytarish (barcha turlar uchun).
    if (dto.manualNumber !== undefined) {
      const mn = dto.manualNumber.trim();
      if (mn) {
        // Qo'lda raqam berildi — bandligini tekshirib, saqlaymiz
        // (finalize DRAFT- bo'lmagan raqamni saqlab qoladi).
        if (mn !== doc.number) await this.assertNumberAvailable(mn);
        data.number = mn;
      } else if (!doc.number.startsWith('DRAFT-')) {
        // Bayroqcha qayta qo'yildi (avtomat) — vaqtinchalik draft raqamini tiklaymiz.
        data.number = `DRAFT-${Date.now().toString(36).toUpperCase()}-${Math.random()
          .toString(36)
          .slice(2, 6)
          .toUpperCase()}`;
      }
    }
    if (dto.deliverAsAppeal !== undefined) {
      data.deliverAsAppeal = effType === 'outgoing' ? dto.deliverAsAppeal : false;
    }
    if (dto.replyRequired !== undefined) {
      data.replyRequired = effType === 'outgoing' ? dto.replyRequired : false;
    }
    if (dto.formApproversAfterSign !== undefined) {
      data.formApproversAfterSign =
        effType === 'internal' ? dto.formApproversAfterSign : false;
    }
    // Kiruvchi korrespondensiyani ro'yxatga olish maydonlari
    if (dto.deliveryType !== undefined) data.deliveryType = dto.deliveryType || null;
    if (dto.incomingDocKind !== undefined) data.incomingDocKind = dto.incomingDocKind || null;
    if (dto.docName !== undefined) data.docName = dto.docName || null;
    if (dto.higherOrder !== undefined) data.higherOrder = dto.higherOrder || null;
    if (dto.predmet !== undefined) data.predmet = dto.predmet || null;
    if (dto.incomingNumber !== undefined) data.incomingNumber = dto.incomingNumber || null;
    if (dto.outgoingNumber !== undefined) data.outgoingNumber = dto.outgoingNumber || null;
    if (dto.incomingDate !== undefined) {
      data.incomingDate = dto.incomingDate ? new Date(dto.incomingDate) : null;
    }
    if (dto.outgoingDate !== undefined) {
      data.outgoingDate = dto.outgoingDate ? new Date(dto.outgoingDate) : null;
    }
    if (dto.signatory !== undefined) data.signatory = dto.signatory || null;
    if (dto.executor !== undefined) data.executor = dto.executor || null;
    if (dto.contactPhone !== undefined) data.contactPhone = dto.contactPhone || null;
    if (dto.directRouting !== undefined) data.directRouting = dto.directRouting;
    if (dto.urgent !== undefined) data.urgent = dto.urgent;
    // Ichki hujjat turi (xizmat xati / buyruq)
    if (effType === 'internal') {
      if (dto.internalKind !== undefined) {
        data.internalKind = dto.internalKind;
      } else if (dto.type !== undefined && doc.type !== 'internal') {
        // internal'ga o'zgardi, lekin kind kelmadi — default xizmat xati
        data.internalKind = 'service_letter';
      }
    } else if (dto.type !== undefined) {
      data.internalKind = null;
    }

    // Draft bo'lmagan hujjatda maxsus tahrirchi faqat mavzu/qisqa ma'lumot/matnni
    // saqlaydi; boshqa maydonlar (tur, raqam, jurnal, muddat va h.k.) o'zgartirilmaydi.
    if (restrictToContent) {
      const allowedKeys = ['subject', 'shortInfo', 'body'];
      for (const key of Object.keys(data)) {
        if (!allowedKeys.includes(key)) {
          delete (data as Record<string, unknown>)[key];
        }
      }
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.document.update({ where: { id }, data });
      if (!restrictToContent && dto.approverIds !== undefined) {
        await this.saveApproverChain(tx, id, dto.approverIds, userId);
      }
    });
    return this.findOne(userId, id);
  }

  async remove(userId: string, id: string) {
    const doc = await this.prisma.document.findUnique({ where: { id } });
    if (!doc) throw new NotFoundException('Hujjat topilmadi');
    if (doc.createdById !== userId) {
      throw new ForbiddenException("Faqat yaratuvchi o'chira oladi");
    }
    if (doc.status !== 'draft' && doc.status !== 'rejected') {
      throw new BadRequestException(
        "Faqat qoralama yoki rad etilgan hujjatlarni o'chirish mumkin",
      );
    }
    await this.prisma.document.delete({ where: { id } });
    return { ok: true };
  }

  // Admin — bir nechta hujjatni ommaviy o'chirish (holatidan qat'i nazar)
  async bulkRemove(ids: string[]) {
    const clean = [...new Set(ids)].filter((x) => typeof x === 'string' && x);
    if (clean.length === 0) return { ok: true, deleted: 0 };
    const res = await this.prisma.document.deleteMany({
      where: { id: { in: clean } },
    });
    return { ok: true, deleted: res.count };
  }

  // ── YUBORISH ──────────────────────────────────────────────────────────

  async sendForApproval(userId: string, id: string, dto?: SendDocumentDto) {
    const doc = await this.prisma.document.findUnique({
      where: { id },
      include: { participants: true, numberDept: true, targetDept: true },
    });
    if (!doc) throw new NotFoundException('Hujjat topilmadi');
    if (doc.createdById !== userId) {
      throw new ForbiddenException('Faqat yaratuvchi hujjatni yubora oladi');
    }
    if (doc.status !== 'draft') {
      throw new BadRequestException('Faqat qoralamani yuborish mumkin');
    }
    // numberDeptId qoralama YARATILGANDA muzlatiladi (yaratuvchining o'sha paytdagi
    // bo'limi). Agar bo'sh bo'lsa — yaratuvchiga bo'lim keyinchalik biriktirilgan
    // bo'lishi mumkin (masalan, admin profildan tayinlagan). Shu holatda hozirgi
    // profil bo'limidan yangilaymiz, aks holda foydalanuvchi bo'lim tanlagan bo'lsa
    // ham "bo'lim tanlanmagan" xatoligi qaytaverardi.
    if (!doc.numberDeptId) {
      const creator = await this.prisma.user.findUnique({
        where: { id: userId },
        include: { department: true },
      });
      if (creator?.department) {
        doc.numberDeptId = creator.department.id;
        doc.numberDept = creator.department;
        await this.prisma.document.update({
          where: { id },
          data: { numberDeptId: creator.department.id },
        });
      }
    }
    if (!doc.numberDeptId || !doc.numberDept?.code) {
      throw new BadRequestException(
        "Yaratuvchi bo'limi tanlanmagan yoki bo'lim kodi yo'q. Bo'lim sozlamalarini tekshiring",
      );
    }

    // Shablon endi AVTOMAT biriktirilmaydi. Foydalanuvchi qo'lda tanlagan
    // shablon (doc.templateId) bo'lsa — o'sha ishlatiladi; tanlanmasa hujjatga
    // hech qanday shablon qo'shilmaydi.

    // Yuborish paytida tanlangan tasdiqlovchilar ustuvor. Bo'lmasa — qoralamaga
    // biriktirilgan zanjir; u ham bo'lmasa: ichki hujjat uchun odatdagi qat'iy
    // zanjir (aziza → raxmatjon → abduxalil → mirzaxid), boshqa turlar uchun
    // bo'lim rahbarlari.
    const selectedApprovers = (dto?.approverIds ?? []).filter(
      (uid, i, arr) => uid !== userId && arr.indexOf(uid) === i,
    );
    const persistedApprovers = doc.participants
      .filter((p) => p.role === ParticipantRole.approver)
      .sort((a, b) => a.order - b.order)
      .map((p) => p.userId);

    // Alohida-alohida (parallel) yuborish: tanlangan xodimlarning har biriga hujjat
    // bir vaqtda boradi, ular navbat kutmasdan mustaqil tasdiqlaydi. Bu holatda
    // avtomat zanjir/bo'lim rahbarlari va majburiy tasdiqlovchilar QO'SHILMAYDI —
    // aynan tanlangan xodimlar ishlatiladi.
    const isParallel = dto?.parallel === true;

    // RANK bo'yicha bosqichma-bosqich zanjir: foydalanuvchi qo'lda tasdiqlovchilar
    // tanlaganda (parallel emas) — ular lavozim RANKiga qarab guruhlanadi. Bir xil
    // rankdagilar bitta guruhda (parallel), guruh to'liq tasdiqlagach keyingi
    // (kattaroq vakolatli) guruhga o'tiladi, oxirida rahbar (avazbek).
    const useRankChain = !isParallel && selectedApprovers.length > 0;

    let chain: string[];
    if (isParallel) {
      if (selectedApprovers.length === 0) {
        throw new BadRequestException(
          'Alohida-alohida yuborish uchun kamida bitta xodim tanlang',
        );
      }
      chain = selectedApprovers;
    } else if (selectedApprovers.length > 0) {
      chain = selectedApprovers;
    } else if (persistedApprovers.length > 0) {
      chain = persistedApprovers;
    } else if (doc.type === 'internal') {
      // Ichki hujjatda hech qanday xodim tanlanmasa — odatdagi qat'iy zanjirga
      // (aziza → raxmatjon → abduxalil → mirzaxid) yuboriladi.
      const chainUsers = await this.prisma.user.findMany({
        where: { login: { in: [...AUTO_CHAIN_LOGINS] } },
        select: { id: true, login: true, isActive: true },
      });
      const byLogin = new Map(chainUsers.map((u) => [u.login, u] as const));
      chain = [];
      for (const login of AUTO_CHAIN_LOGINS) {
        const u = byLogin.get(login);
        if (!u) {
          throw new BadRequestException(
            `Tasdiqlovchi topilmadi: "${login}". Foydalanuvchini yarating`,
          );
        }
        if (!u.isActive) {
          throw new BadRequestException(`Tasdiqlovchi faol emas: "${login}"`);
        }
        if (u.id === userId) continue; // yaratuvchining o'zi zanjirda emas
        chain.push(u.id);
      }
    } else {
      // Chiquvchi/kiruvchi — bo'lim rahbarlari orqali quriladi. Faqat shu holatda
      // yuboriladigan bo'lim ko'rsatilishi shart (rahbarni topish uchun).
      if (!doc.targetDeptId) {
        throw new BadRequestException("Hujjat yuboriladigan bo'lim tanlanmagan");
      }
      chain = [];
      const ownHead = await findDeptHead(this.prisma, doc.numberDeptId, userId);
      if (ownHead) chain.push(ownHead);
      const targetHead = await findDeptHead(this.prisma, doc.targetDeptId, userId);
      if (targetHead && !chain.includes(targetHead)) chain.push(targetHead);
    }

    if (chain.length === 0) {
      throw new BadRequestException(
        "Tasdiqlash zanjirini qurib bo'lmadi: bo'lim raxbarlari aniqlanmadi yoki zanjir tanlanmagan",
      );
    }

    // ── Majburiy tasdiqlovchilar (chiquvchi va ichki hujjatlar uchun) ──
    // Zanjirdan qat'iy nazar quyidagi xodimlar har doim tasdiqlovchi qilib
    // qo'shiladi. Ular xabar oladi, navbatdan tashqari tasdiqlay oladi va
    // hujjatni ko'ra oladi. Mavjud bo'lmagan/faol bo'lmagan loginlar o'tkazib
    // yuboriladi (hujjat yuborilishini to'xtatmaydi).
    // MUHIM: foydalanuvchi tasdiqlovchilarni O'ZI tanlaganda (useRankChain) — faqat
    // tanlangan xodimlar RANK bo'yicha ketadi va avazbek (rahbar) avtomat oxirida
    // qo'shiladi; qo'shimcha majburiy xodimlar ARALASHTIRILMAYDI. Majburiy blok
    // faqat hech kim tanlanmagan (eski avtomat zanjir) holatida ishlaydi.
    const mandatoryNotify: string[] = [];
    if (!isParallel && !useRankChain && (doc.type === 'outgoing' || doc.type === 'internal')) {
      const mUsers = await this.prisma.user.findMany({
        where: { login: { in: [...MANDATORY_APPROVER_LOGINS] }, isActive: true },
        select: { id: true, login: true },
      });
      const byLogin = new Map(mUsers.map((u) => [u.login, u.id] as const));
      for (const login of MANDATORY_APPROVER_LOGINS) {
        // avazbek (rahbar) avtomat zanjirga qo'shilmaydi — u faqat qo'lda
        // "Rahbarga yuborish" orqali qo'shiladi (sendToLeader).
        if (login === 'avazbek') continue;
        const uid = byLogin.get(login);
        if (!uid || uid === userId) continue;
        if (!chain.includes(uid)) chain.push(uid);
        mandatoryNotify.push(uid);
      }
    }

    // ── "ichki_yuristli" shabloni: "gayratbek" loginiga avtomat xabar ──
    // Bu shablon tanlangan hujjat yuborilganda "gayratbek" ma'lumot uchun
    // (observer) qo'shiladi va unga xabar boradi. Tasdiqlash zanjiriga
    // aralashmaydi. Login topilmasa/faol bo'lmasa — jimgina o'tkazib yuboriladi.
    const notifyObservers: string[] = [];
    if (doc.templateId) {
      const tpl = await this.prisma.documentTemplate.findUnique({
        where: { id: doc.templateId },
        select: { name: true },
      });
      const tplName = (tpl?.name ?? '').trim().toLowerCase();
      if (tplName === 'ichki_yuristli') {
        const gb = await this.prisma.user.findUnique({
          where: { login: 'gayratbek' },
          select: { id: true, isActive: true },
        });
        if (gb?.isActive && gb.id !== userId && !chain.includes(gb.id)) {
          notifyObservers.push(gb.id);
        }
      }
    }

    // Raqam berish qoidasi:
    //  - kiruvchi (incoming) → eski shart: yuborishdayoq raqam beriladi;
    //  - ichki/chiquvchi → raqam faqat tasdiqlanib bo'lganda (done) beriladi,
    //    tasdiqlash bosqichida qoralama raqam saqlanib turadi.
    // Kiruvchi hujjatga yuborishda avtomat raqam beriladi — ammo foydalanuvchi
    // qo'lda raqam kiritgan bo'lsa (DRAFT- bilan boshlanmaydi), uni saqlab qolamiz.
    const number =
      doc.type === 'incoming' && doc.number.startsWith('DRAFT-')
        ? await this.allocateNumber(doc.numberDept.code)
        : doc.number;

    // RANK zanjiri: tasdiqlovchilarni rank bo'yicha guruhlab tartib (order) beramiz.
    // MUHIM: avazbek (rahbar) zanjirga AVTOMAT QO'SHILMAYDI. Barcha quyi xodimlar
    // tasdiqlab bo'lgach hujjat "awaiting_leader" (rahbarga yuborishga tayyor)
    // holatiga o'tadi va "Mening hujjatlarim" dagi "Rahbarga yuborish" tugmasi
    // orqali QO'LDA avazbekka yuboriladi (sendToLeader).
    let rankOrders: Map<string, number> | null = null;
    let firstGroupIds: string[] = [];
    if (useRankChain) {
      const built = await this.buildRankOrders(chain);
      rankOrders = built.orderByUser;
      firstGroupIds = built.firstGroupIds;
    }

    // Birinchi tasdiqlovchi — rank zanjirida birinchi guruhning birinchi a'zosi,
    // aks holda zanjirning birinchisi.
    const firstApproverId = useRankChain
      ? firstGroupIds[0] ?? chain[0]
      : chain[0];

    await this.prisma.$transaction(async (tx) => {
      // Avvalgi (creator) ishtirokchini saqlaymiz, yangilarini qo'shamiz
      let order = 1;
      for (const uid of chain) {
        // Parallel — hammasi tartib 1; rank zanjiri — guruh tartibi; oddiy — ketma-ket.
        const currentOrder = isParallel
          ? 1
          : rankOrders
            ? rankOrders.get(uid) ?? 1
            : order++;
        await tx.documentParticipant.upsert({
          where: {
            documentId_userId_role: {
              documentId: id,
              userId: uid,
              role: ParticipantRole.approver,
            },
          },
          create: {
            documentId: id,
            userId: uid,
            role: ParticipantRole.approver,
            order: currentOrder,
            status: ParticipantStatus.pending,
          },
          update: { order: currentOrder },
        });
      }
      // "ichki_yuristli" — gayratbek ma'lumot uchun (observer) qo'shiladi.
      for (const uid of notifyObservers) {
        await tx.documentParticipant.upsert({
          where: {
            documentId_userId_role: {
              documentId: id,
              userId: uid,
              role: ParticipantRole.observer,
            },
          },
          create: {
            documentId: id,
            userId: uid,
            role: ParticipantRole.observer,
            order: 0,
            status: ParticipantStatus.pending,
          },
          update: {},
        });
      }
      await tx.document.update({
        where: { id },
        data: {
          number,
          status: DocumentStatus.in_review,
          currentHolderId: firstApproverId,
          signatureChainPosition: 1,
        },
      });
      await tx.documentAuditLog.create({
        data: {
          documentId: id,
          actorId: userId,
          action: 'sent',
          payload: { chain, number } as any,
        },
      });
    });

    if (isParallel) {
      // Parallel — tanlangan barcha xodimlarga bir vaqtda xabar yuboramiz.
      for (const uid of chain) {
        await this.notifyApprover(uid, userId, id, number, doc.subject);
      }
    } else if (useRankChain) {
      // RANK zanjiri — faqat BIRINCHI guruhning barcha a'zolariga xabar. Ular
      // hammasi tasdiqlagach keyingi guruhga o'tiladi (approve ichida).
      for (const uid of firstGroupIds) {
        await this.notifyApprover(uid, userId, id, number, doc.subject);
      }
      // 2-punkt: birinchi guruhning o'zi rahbar (avazbek) guruhi bo'lsa —
      // kanselyariyaga darrov ogohlantirish yuboramiz.
      if (
        (doc.type === 'internal' || doc.type === 'outgoing') &&
        (await this.groupHasLeader(firstGroupIds))
      ) {
        await this.notifyChancelleryReadyForLeader(userId, id, number, doc.subject);
      }
    } else {
      // Birinchi rahbarga Pochta orqali xabar yuboramiz
      await this.notifyApprover(firstApproverId, userId, id, number, doc.subject);

      // Majburiy tasdiqlovchilarga ham xabar (birinchi tasdiqlovchidan tashqari)
      for (const uid of mandatoryNotify) {
        if (uid === firstApproverId) continue;
        await this.notifyApprover(uid, userId, id, number, doc.subject);
      }
    }

    // Ma'lumot uchun kuzatuvchilar (masalan, ichki_yuristli → gayratbek).
    for (const uid of notifyObservers) {
      await this.notifyApprover(uid, userId, id, number, doc.subject);
    }

    return this.findOne(userId, id);
  }

  // ── HARAKATLAR ────────────────────────────────────────────────────────

  async approve(userId: string, id: string, dto: ApproveDocumentDto) {
    // Tasdiqlash usulini aniqlaymiz: E-IMZO (elektron kalit) yoki PIN.
    //  - pkcs7Data yuborilgan bo'lsa → E-IMZO (kalit bilan imzolash);
    //  - aks holda → 4 xonali PIN (zaxira usul).
    const useKey = !!dto.pkcs7Data;
    const approverAccount = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { canApproveWithKey: true },
    });
    if (useKey) {
      if (!approverAccount?.canApproveWithKey) {
        throw new ForbiddenException(
          "Sizda elektron kalit (E-IMZO) bilan tasdiqlash huquqi yo'q",
        );
      }
    } else {
      await this.users.verifyApprovalPin(userId, dto.pin ?? '');
    }
    const doc = await this.requireActiveApprover(userId, id, dto.urgent === true);

    // E-IMZO bo'lsa — imzoni tekshiramiz (hujjat hash'i, sertifikat muddati,
    // sozlangan bo'lsa E-IMZO server orqali to'liq kriptografik tekshiruv + TSA).
    let sigResult: SignatureVerifyResult | null = null;
    if (useKey) {
      const payload = this.buildSignablePayload(doc);
      sigResult = await this.eimzoVerify.verify({
        pkcs7Base64: dto.pkcs7Data!,
        payload,
        submittedHash: dto.signatureHash,
        certValidFrom: dto.certValidFrom ?? null,
        certValidTo: dto.certValidTo ?? null,
      });
    }

    // Joriy tasdiqlovchining zanjirdagi pozitsiyasini topamiz
    const me = await this.prisma.documentParticipant.findFirst({
      where: {
        documentId: id,
        userId,
        role: ParticipantRole.approver,
        status: ParticipantStatus.pending,
      },
    });
    if (!me) {
      throw new BadRequestException("Sizga biriktirilgan tasdiqlash topilmadi");
    }

    // Qo'shimcha tasdiqlovchilarni tozalaymiz va validatsiya qilamiz
    const addIds = await this.validateAdditionalApprovers(
      id,
      dto.addApproverIds,
      userId,
    );

    await this.prisma.$transaction(async (tx) => {
      await tx.documentParticipant.updateMany({
        where: {
          documentId: id,
          userId,
          role: ParticipantRole.approver,
          status: ParticipantStatus.pending,
        },
        data: {
          status: ParticipantStatus.approved,
          actedAt: new Date(),
          approvalNotes: dto.approvalNotes || null,
          approvalMethod: useKey ? 'eimzo' : dto.approvalMethod || 'manual',
        },
      });

      // E-IMZO bilan tasdiqlangan bo'lsa — imzoni (PKCS#7) va tekshiruv
      // natijasini saqlaymiz. Imzo blobi bazada qoladi, keyin ham qayta
      // tekshirish mumkin.
      if (useKey && sigResult) {
        await tx.documentSignature.create({
          data: {
            documentId: id,
            signerId: userId,
            pkcs7Data: Buffer.from(dto.pkcs7Data!, 'base64'),
            certSerial: dto.certSerial || '',
            certSubject: dto.certSubject || '',
            certIssuer: dto.certIssuer ?? null,
            certValidFrom: dto.certValidFrom ? new Date(dto.certValidFrom) : null,
            certValidTo: dto.certValidTo ? new Date(dto.certValidTo) : null,
            signatureHash: dto.signatureHash || '',
            verified: sigResult.verified,
            verifiedAt: sigResult.verified ? new Date() : null,
            verifyError: sigResult.error,
            verifyMethod: sigResult.method,
            tsaTime: sigResult.tsaTime,
          },
        });
      }

      if (addIds.length > 0) {
        // Joriy tasdiqlovchidan keyingilarni siljitamiz va yangilarni o'rtaga qistiramiz
        await tx.documentParticipant.updateMany({
          where: {
            documentId: id,
            order: { gt: me.order },
          },
          data: { order: { increment: addIds.length } },
        });
        let nextOrder = me.order + 1;
        for (const uid of addIds) {
          await tx.documentParticipant.upsert({
            where: {
              documentId_userId_role: {
                documentId: id,
                userId: uid,
                role: ParticipantRole.approver,
              },
            },
            create: {
              documentId: id,
              userId: uid,
              role: ParticipantRole.approver,
              order: nextOrder++,
              status: ParticipantStatus.pending,
            },
            update: {
              order: nextOrder++,
              status: ParticipantStatus.pending,
              actedAt: null,
              rejectReason: null,
            },
          });
        }
      }

      await tx.documentAuditLog.create({
        data: {
          documentId: id,
          actorId: userId,
          action: 'approved',
          // Tasdiqlash paytida yozilgan izohni tarixda ko'rsatish uchun saqlaymiz
          payload:
            addIds.length > 0 || dto.approvalNotes
              ? ({
                  ...(addIds.length > 0 ? { addApproverIds: addIds } : {}),
                  ...(dto.approvalNotes ? { note: dto.approvalNotes } : {}),
                } as any)
              : undefined,
        },
      });
    });

    // Qolgan (pending) tasdiqlovchilar — tartib (order) bo'yicha. Bir xil tartibli
    // tasdiqlovchilar bitta RANK guruhi. Guruh to'liq tasdiqlaguncha keyingi
    // guruhga o'tilmaydi.
    const pendingApprovers = await this.prisma.documentParticipant.findMany({
      where: {
        documentId: id,
        role: ParticipantRole.approver,
        status: ParticipantStatus.pending,
      },
      orderBy: { order: 'asc' },
      select: { userId: true, order: true },
    });

    // Bosh direktor (avazbek) "ZUDLIK BILAN TASDIQLASH" tugmasi bilan tasdiqlasa —
    // ichki/chiquvchi hujjat zanjirda boshqa tasdiqlovchilar qolgan bo'lsa ham
    // DARHOL yakunlanadi (raqam beriladi). Oddiy tugma bilan esa avazbek faqat
    // barcha quyi xodimlar tasdiqlagach tasdiqlay oladi (requireActiveApprover
    // ichida tekshiriladi) — bunda zanjir allaqachon tugagan bo'ladi.
    const approverUser = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { login: true },
    });
    const finalizeNow =
      approverUser?.login === 'avazbek' &&
      dto.urgent === true &&
      (doc.type === 'internal' || doc.type === 'outgoing');

    if (pendingApprovers.length > 0 && !finalizeNow) {
      const minOrder = pendingApprovers[0].order;
      const activeGroup = pendingApprovers.filter((p) => p.order === minOrder);
      // Men tasdiqlaganimda eng kichik pending tartib mening tartibimdan oshgan
      // bo'lsa — YANGI guruhga o'tildi. Aks holda (minOrder === me.order) mening
      // guruhimda hali kutayotganlar bor; ularga oldin xabar ketgan — qayta emas.
      const advancedToNewGroup = minOrder > me.order;
      await this.prisma.document.update({
        where: { id },
        data: {
          currentHolderId: activeGroup[0].userId,
          ...(advancedToNewGroup
            ? { signatureChainPosition: { increment: 1 } }
            : {}),
        },
      });
      if (advancedToNewGroup) {
        // Yangi faol guruhning barcha a'zolariga xabar yuboramiz (parallel).
        for (const p of activeGroup) {
          await this.notifyApprover(p.userId, userId, id, doc.number, doc.subject);
        }
        // 2-punkt: yangi faol guruh RAHBAR (avazbek) guruhi bo'lsa —
        // kanselyariyaga "tasdiqlandi, raxbariyatga yuboring" ogohlantirishi.
        if (
          (doc.type === 'internal' || doc.type === 'outgoing') &&
          (await this.groupHasLeader(activeGroup.map((p) => p.userId)))
        ) {
          await this.notifyChancelleryReadyForLeader(
            userId,
            id,
            doc.number,
            doc.subject,
          );
        }
      }
    } else if (
      doc.type === 'incoming' &&
      (await this.prisma.resolutionTarget.count({
        where: { status: EdoTaskStatus.pending, resolution: { documentId: id } },
      })) > 0
    ) {
      // Kiruvchi hujjat: rahbar (avazbek) topshiriqni tasdiqladi. Endi hujjat
      // YAKUNLANMAYDI — ijro bosqichiga (in_progress) o'tadi va oldindan
      // biriktirilgan ijrochilarga topshiriq xabari yuboriladi. Barcha
      // topshiriqlar bajarilgach (completeTarget) hujjat "done" bo'ladi.
      await this.prisma.$transaction(async (tx) => {
        await tx.document.update({
          where: { id },
          data: { status: DocumentStatus.in_progress, currentHolderId: null },
        });
        await tx.documentAuditLog.create({
          data: { documentId: id, actorId: userId, action: 'resolution_approved' },
        });
      });
      await this.notifyDeferredExecutors(userId, id, doc.number, doc.subject);
    } else if (
      (doc.type === 'internal' || doc.type === 'outgoing') &&
      approverUser?.login !== 'avazbek' &&
      (await this.prisma.documentParticipant.count({
        where: {
          documentId: id,
          role: ParticipantRole.approver,
          status: ParticipantStatus.approved,
          user: { login: 'avazbek' },
        },
      })) === 0
    ) {
      // Buyurtmachi talabi: barcha tasdiqlovchilar tasdiqladi, LEKIN bosh direktor
      // (avazbek) hali tasdiqlamagan. Hujjat "Bajarildi" BO'LMAYDI — u "Raxbarga
      // yuborilsin" (awaiting_leader) holatida turadi. Faqat avazbek tasdiqlagach
      // "done" bo'ladi. Kanselyariya/admin "Raxbarga yuborish" tugmasi orqali yuboradi.
      await this.prisma.$transaction(async (tx) => {
        await tx.document.update({
          where: { id },
          data: {
            status: DocumentStatus.awaiting_leader,
            currentHolderId: null,
            closedAt: null,
          },
        });
        await tx.documentAuditLog.create({
          data: { documentId: id, actorId: userId, action: 'awaiting_leader' },
        });
      });
      // Kanselyariyaga "tasdiqlandi, raxbariyatga yuboring" ogohlantirishi.
      await this.notifyChancelleryReadyForLeader(userId, id, doc.number, doc.subject);
    } else {
      // Zanjir tugadi — bajarildi va chop bo'lish uchun tayyorlanadi
      let finalNumber = doc.number;
      await this.prisma.$transaction(async (tx) => {
        await tx.document.update({
          where: { id },
          data: {
            status: DocumentStatus.done,
            currentHolderId: null,
            closedAt: new Date(),
            isSigned: true,
            isPrintable: true, // Yakunlangan hujjat chop bo'lishi mumkin
          },
        });
        // Yakuniy tartib raqamini AYNAN shu yerda beramiz (tasdiqlangach).
        finalNumber = (await this.finalizeNumber(tx, id)) ?? finalNumber;
        await tx.documentAuditLog.create({
          data: { documentId: id, actorId: userId, action: 'completed' },
        });
      });
      // Yaratuvchini xabardor qilamiz
      await this.notifyCreator(doc.createdById, userId, id, finalNumber, doc.subject, 'completed');
      // Kiruvchi hujjat: rahbar (avazbek) tasdiqlagach — oldindan biriktirilgan,
      // lekin xabari kechiktirilgan ijrochilarga endi topshiriq xabari yuboriladi.
      if (doc.type === 'incoming') {
        await this.notifyDeferredExecutors(userId, id, finalNumber, doc.subject);
      }
      // Ichki "xizmat xati" (avtomatik zanjir) tugagach — barcha kanselyariya
      // xodimlariga ijrochi biriktirish uchun xabar yuboriladi.
      const isServiceLetter =
        doc.type === 'internal' && (doc.internalKind ?? 'service_letter') === 'service_letter';
      if (isServiceLetter && (await this.isIchkiDoc(doc))) {
        await this.notifyChancelleryForResolution(userId, id, doc.number, doc.subject);
      }
    }

    return this.findOne(userId, id);
  }

  // Admin/kanselyariya hujjat tasdiqlash zanjiriga qo'shimcha xodim(lar) qo'shadi.
  // Hujjat hali yakunlanmagan (avazbek tasdiqlamagan) bo'lishi kerak. Qo'shilgan
  // xodimlar joriy faol tasdiqlovchilar bilan bir xil tartibda (parallel) yoki
  // zanjir oxiriga (ketma-ket) qo'shiladi va ularga xabar yuboriladi.
  async addApprovers(userId: string, id: string, dto: AddApproversDto) {
    if (!(await this.canSeeAllDocs(userId))) {
      throw new ForbiddenException(
        "Zanjirga tasdiqlovchi qo'shishga faqat admin va kanselyariya haqli",
      );
    }
    const doc = await this.prisma.document.findUnique({ where: { id } });
    if (!doc) throw new NotFoundException('Hujjat topilmadi');
    // "awaiting_leader" — barcha tasdiqlovchilar tasdiqlagan, lekin bosh direktor
    // (avazbek) hali tasdiqlamagan holat. Bu bosqichda ham admin/kanselyariya
    // zanjirga yangi xodim qo'sha oladi — bunda hujjat yana tasdiqlash bosqichiga
    // (in_review) qaytadi va yangi xodimga navbat beriladi (pastda).
    if (
      !['in_review', 'in_progress', 'overdue', 'awaiting_leader'].includes(
        doc.status,
      )
    ) {
      throw new BadRequestException(
        "Faqat tasdiqlash bosqichidagi (yakunlanmagan) hujjatga tasdiqlovchi qo'shiladi",
      );
    }

    const addIds = await this.validateAdditionalApprovers(id, dto.approverIds, userId);
    if (addIds.length === 0) {
      throw new BadRequestException("Kamida bitta xodim tanlang");
    }

    const approvers = await this.prisma.documentParticipant.findMany({
      where: { documentId: id, role: ParticipantRole.approver },
      select: { order: true, status: true },
    });
    const pendingOrders = approvers
      .filter((p) => p.status === ParticipantStatus.pending)
      .map((p) => p.order);
    const maxOrder = approvers.reduce((m, p) => Math.max(m, p.order), 0);
    // Kutayotgan tasdiqlovchilar bitta tartibda bo'lsa — parallel: yangilarni ham
    // shu tartibga qo'shamiz (darhol tasdiqlay olsin). Aks holda zanjir oxiriga.
    const uniquePending = Array.from(new Set(pendingOrders));
    const targetOrder =
      uniquePending.length === 1 ? uniquePending[0] : maxOrder + 1;

    await this.prisma.$transaction(async (tx) => {
      for (const uid of addIds) {
        await tx.documentParticipant.upsert({
          where: {
            documentId_userId_role: {
              documentId: id,
              userId: uid,
              role: ParticipantRole.approver,
            },
          },
          create: {
            documentId: id,
            userId: uid,
            role: ParticipantRole.approver,
            order: targetOrder,
            status: ParticipantStatus.pending,
          },
          update: {
            order: targetOrder,
            status: ParticipantStatus.pending,
            actedAt: null,
            rejectReason: null,
          },
        });
      }
      // Zanjir allaqachon tugagan (awaiting_leader) bo'lsa — yangi xodim
      // qo'shilgach hujjatni qayta tasdiqlash bosqichiga qaytaramiz va yangi
      // xodimni joriy tasdiqlovchi qilamiz (aks holda unga navbat ko'rinmaydi).
      if (doc.status === DocumentStatus.awaiting_leader) {
        await tx.document.update({
          where: { id },
          data: {
            status: DocumentStatus.in_review,
            currentHolderId: addIds[0],
            closedAt: null,
          },
        });
      }
      await tx.documentAuditLog.create({
        data: {
          documentId: id,
          actorId: userId,
          action: 'approvers_added',
          payload: {
            addApproverIds: addIds,
            ...(dto.note ? { note: dto.note } : {}),
          } as any,
        },
      });
    });

    // Qo'shilgan xodimlarga tasdiqlash uchun xabar yuboramiz
    for (const uid of addIds) {
      await this.notifyApprover(uid, userId, id, doc.number, doc.subject);
    }

    return this.findOne(userId, id);
  }

  // "Podpisat" — kiruvchi/chiquvchi hujjatni imzolash uchun bosh direktorga
  // (avazbek) yuboradi: uni tasdiqlovchi qilib qo'shadi, hujjat egasi qiladi,
  // status "podpisana" bo'ladi (kanselyariya/bo'lim oynasida maxsus bo'lim) va
  // avazbekka xabar boradi. Imzolashni avazbek approve/E-IMZO orqali yakunlaydi.
  async sendToSign(userId: string, id: string) {
    const doc = await this.prisma.document.findUnique({ where: { id } });
    if (!doc) throw new NotFoundException('Hujjat topilmadi');
    if (doc.type !== 'incoming' && doc.type !== 'outgoing') {
      throw new BadRequestException(
        "Imzoga yuborish faqat kiruvchi va chiquvchi hujjatlarda mavjud",
      );
    }
    const seeAll = await this.canSeeAllDocs(userId);
    if (!seeAll && doc.createdById !== userId && doc.currentHolderId !== userId) {
      throw new ForbiddenException("Hujjatni imzoga yuborishga haqingiz yo'q");
    }
    if (['draft', 'done', 'rejected'].includes(doc.status)) {
      throw new BadRequestException(
        "Yuborilmagan yoki yakunlangan hujjatni imzoga yuborib bo'lmaydi",
      );
    }

    const signer = await this.prisma.user.findFirst({
      where: { login: 'avazbek' },
      select: { id: true },
    });
    if (!signer) {
      throw new BadRequestException("Imzolovchi (avazbek) foydalanuvchisi topilmadi");
    }
    if (signer.id === doc.createdById) {
      // avazbekning o'zi yaratgan bo'lsa ham imzoga yuborishда ma'no yo'q emas —
      // baribir tasdiqlovchi navbatiga tushadi.
    }

    const approvers = await this.prisma.documentParticipant.findMany({
      where: { documentId: id, role: ParticipantRole.approver },
      select: { order: true },
    });
    const maxOrder = approvers.reduce((m, p) => Math.max(m, p.order), 0);

    await this.prisma.$transaction(async (tx) => {
      await tx.documentParticipant.upsert({
        where: {
          documentId_userId_role: {
            documentId: id,
            userId: signer.id,
            role: ParticipantRole.approver,
          },
        },
        create: {
          documentId: id,
          userId: signer.id,
          role: ParticipantRole.approver,
          order: maxOrder + 1,
          status: ParticipantStatus.pending,
        },
        update: {
          status: ParticipantStatus.pending,
          actedAt: null,
          rejectReason: null,
        },
      });
      await tx.document.update({
        where: { id },
        data: {
          status: DocumentStatus.podpisana,
          currentHolderId: signer.id,
        },
      });
      await tx.documentAuditLog.create({
        data: { documentId: id, actorId: userId, action: 'sign_requested' },
      });
    });

    await this.notifyApprover(signer.id, userId, id, doc.number, doc.subject);
    return this.findOne(userId, id);
  }

  // "Raxbarga yuborish" — tasdiqlash zanjiri tugagach (yoki istalgan paytda)
  // hujjatni bosh direktor (avazbek) tasdig'iga yuboradi: avazbekni zanjir oxiriga
  // qo'shadi, hujjat egasi qiladi, statusni tasdiqlash bosqichiga qaytaradi va
  // avazbekka xabar yuboradi. Yakunlangan (done) hujjat ham qayta jonlantiriladi.
  // Ichki hujjatlar uchun ham ishlaydi (sendToSign faqat kiruvchi/chiquvchi uchun).
  async sendToLeader(userId: string, id: string) {
    const doc = await this.prisma.document.findUnique({ where: { id } });
    if (!doc) throw new NotFoundException('Hujjat topilmadi');

    // Buyurtmachi talabi: hujjatni rahbarga (avazbek) FAQAT admin yoki kanselyariya
    // roli bor foydalanuvchi yubora oladi — yaratuvchi/joriy egasi emas.
    const seeAll = await this.canSeeAllDocs(userId);
    if (!seeAll) {
      throw new ForbiddenException(
        "Hujjatni rahbarga faqat kanselyariya yoki admin yubora oladi",
      );
    }
    if (['draft', 'rejected'].includes(doc.status)) {
      throw new BadRequestException(
        "Qoralama yoki rad etilgan hujjatni rahbarga yuborib bo'lmaydi",
      );
    }

    const leader = await this.prisma.user.findFirst({
      where: { login: 'avazbek' },
      select: { id: true },
    });
    if (!leader) {
      throw new BadRequestException("Rahbar (avazbek) foydalanuvchisi topilmadi");
    }
    if (leader.id === userId) {
      throw new BadRequestException("O'zingizni rahbar sifatida qo'shib bo'lmaydi");
    }

    const approvers = await this.prisma.documentParticipant.findMany({
      where: { documentId: id, role: ParticipantRole.approver },
      select: { userId: true, order: true, status: true },
    });
    const leaderPart = approvers.find((p) => p.userId === leader.id);
    if (leaderPart && leaderPart.status !== ParticipantStatus.rejected) {
      throw new BadRequestException('Rahbar allaqachon tasdiqlash zanjirida mavjud');
    }
    // Buyurtmachi talabi: rahbarga yuborishdan oldin BARCHA tasdiqlovchilar (rahbardan
    // tashqari) tasdiqlagan bo'lishi shart. Aks holda hujjat hali tayyor emas.
    const nonLeaderApprovers = approvers.filter((p) => p.userId !== leader.id);
    if (nonLeaderApprovers.length === 0) {
      throw new BadRequestException('Hujjatda tasdiqlovchilar yo\'q');
    }
    const allApproved = nonLeaderApprovers.every(
      (p) => p.status === ParticipantStatus.approved,
    );
    if (!allApproved) {
      throw new BadRequestException(
        "Avval barcha tasdiqlovchilar hujjatni tasdiqlashi kerak",
      );
    }
    const maxOrder = approvers.reduce((m, p) => Math.max(m, p.order), 0);

    await this.prisma.$transaction(async (tx) => {
      await tx.documentParticipant.upsert({
        where: {
          documentId_userId_role: {
            documentId: id,
            userId: leader.id,
            role: ParticipantRole.approver,
          },
        },
        create: {
          documentId: id,
          userId: leader.id,
          role: ParticipantRole.approver,
          order: maxOrder + 1,
          status: ParticipantStatus.pending,
        },
        update: {
          order: maxOrder + 1,
          status: ParticipantStatus.pending,
          actedAt: null,
          rejectReason: null,
        },
      });
      await tx.document.update({
        where: { id },
        data: {
          status: DocumentStatus.in_review,
          currentHolderId: leader.id,
          closedAt: null,
        },
      });
      await tx.documentAuditLog.create({
        data: { documentId: id, actorId: userId, action: 'leader_requested' },
      });
    });

    await this.notifyApprover(leader.id, userId, id, doc.number, doc.subject);
    return this.findOne(userId, id);
  }

  async reject(userId: string, id: string, dto: RejectDto) {
    await this.users.verifyApprovalPin(userId, dto.pin);
    const doc = await this.requireActiveApprover(userId, id);

    // Rad etish sababi + qo'shimcha izohlar
    const fullReason = dto.notes ? `${dto.reason}\n---\n${dto.notes}` : dto.reason;

    await this.prisma.$transaction(async (tx) => {
      // Tasdiqlovchini rad etilgan deb belgilaymiz
      await tx.documentParticipant.updateMany({
        where: {
          documentId: id,
          userId,
          role: ParticipantRole.approver,
          status: ParticipantStatus.pending,
        },
        data: {
          status: ParticipantStatus.rejected,
          actedAt: new Date(),
          rejectReason: fullReason,
        },
      });

      // Hujjat statusini rad etilgan qilamiz — keyingi qadamga o'tmaydi
      await tx.document.update({
        where: { id },
        data: {
          status: DocumentStatus.rejected,
          currentHolderId: doc.createdById, // Yaratuvchiga qaytarish
          isPrintable: false, // Rad etilgan hujjat chop bo'lmaydi
        },
      });

      // Komment qo'shamiz
      await tx.documentComment.create({
        data: {
          documentId: id,
          authorId: userId,
          text: `[Rad etildi]\n${fullReason}`,
        },
      });

      // Audit logga yozamiz
      await tx.documentAuditLog.create({
        data: {
          documentId: id,
          actorId: userId,
          action: 'rejected',
          payload: { reason: dto.reason, notes: dto.notes } as any,
        },
      });
    });

    await this.notifyCreator(doc.createdById, userId, id, doc.number, doc.subject, 'rejected', dto.reason);

    return this.findOne(userId, id);
  }

  async addComment(userId: string, id: string, dto: CommentDto) {
    const doc = await this.prisma.document.findUnique({ where: { id } });
    if (!doc) throw new NotFoundException('Hujjat topilmadi');
    await this.requireAccess(userId, doc);

    await this.prisma.documentComment.create({
      data: { documentId: id, authorId: userId, text: dto.text },
    });
    await this.prisma.documentAuditLog.create({
      data: { documentId: id, actorId: userId, action: 'commented' },
    });

    // Hujjat ishtirokchilari (yaratuvchi + zanjirdagilar)ni izoh haqida xabardor
    // qilamiz (izoh yozgan o'zidan tashqari).
    await this.notifyComment(userId, id, doc.number, doc.subject, dto.text);

    return this.findOne(userId, id);
  }

  // Hujjatga izoh yozilganda — yaratuvchi va barcha ishtirokchilarni (izoh
  // muallifidan tashqari) ichki pochta orqali xabardor qiladi.
  private async notifyComment(
    actorId: string,
    docId: string,
    number: string,
    subject: string,
    text: string,
  ) {
    try {
      const doc = await this.prisma.document.findUnique({
        where: { id: docId },
        select: {
          createdById: true,
          participants: { select: { userId: true } },
        },
      });
      if (!doc) return;
      const ids = new Set<string>();
      ids.add(doc.createdById);
      for (const p of doc.participants) ids.add(p.userId);
      ids.delete(actorId);
      const recipientIds = [...ids];
      if (recipientIds.length === 0) return;

      const author = await this.prisma.user.findUnique({
        where: { id: actorId },
        select: { fullName: true },
      });
      const preview = text.length > 300 ? `${text.slice(0, 300)}…` : text;
      const link = `/edo/documents/${docId}`;
      const result = await this.messages.send(actorId, {
        recipientIds,
        subject: `[EDO ${number}] Yangi izoh: ${subject}`,
        body:
          `${author?.fullName || 'Xodim'} hujjatga izoh yozdi:\n\n` +
          `"${preview}"\n\n` +
          `Mavzu: ${subject}\nRaqam: ${number}\n\n` +
          `Hujjat sahifasi: ${link}`,
        importance: 'normal',
      });
      this.gateway.notifyNewMessage(recipientIds, result);
    } catch (e) {
      // eslint-disable-next-line no-console
      console.error('[EDO] comment notify failed:', e);
    }
  }

  // Izohni tahrirlash — faqat izoh muallifi yoki admin.
  async editComment(userId: string, id: string, commentId: string, dto: CommentDto) {
    const doc = await this.prisma.document.findUnique({ where: { id } });
    if (!doc) throw new NotFoundException('Hujjat topilmadi');
    await this.requireAccess(userId, doc);

    const comment = await this.prisma.documentComment.findUnique({ where: { id: commentId } });
    if (!comment || comment.documentId !== id) {
      throw new NotFoundException('Izoh topilmadi');
    }
    const admin = await this.isAdmin(userId);
    if (!admin && comment.authorId !== userId) {
      throw new ForbiddenException("Faqat izoh muallifi yoki admin tahrirlay oladi");
    }

    await this.prisma.documentComment.update({
      where: { id: commentId },
      data: { text: dto.text },
    });
    await this.prisma.documentAuditLog.create({
      data: { documentId: id, actorId: userId, action: 'comment_edited' },
    });

    return this.findOne(userId, id);
  }

  // Izohni o'chirish — faqat izoh muallifi yoki admin.
  async deleteComment(userId: string, id: string, commentId: string) {
    const doc = await this.prisma.document.findUnique({ where: { id } });
    if (!doc) throw new NotFoundException('Hujjat topilmadi');
    await this.requireAccess(userId, doc);

    const comment = await this.prisma.documentComment.findUnique({ where: { id: commentId } });
    if (!comment || comment.documentId !== id) {
      throw new NotFoundException('Izoh topilmadi');
    }
    const admin = await this.isAdmin(userId);
    if (!admin && comment.authorId !== userId) {
      throw new ForbiddenException("Faqat izoh muallifi yoki admin o'chira oladi");
    }

    await this.prisma.documentComment.delete({ where: { id: commentId } });
    await this.prisma.documentAuditLog.create({
      data: { documentId: id, actorId: userId, action: 'comment_deleted' },
    });

    return this.findOne(userId, id);
  }

  // Tasdiqlash zanjiridan ishtirokchini olib tashlash — faqat admin.
  // "Bilmasdan qo'shilgan xodimni olib tashlash" uchun. Iloji bo'lsa shu
  // xodim pochtasiga borgan tasdiqlash xabarini ham o'chiradi (bira to'la).
  async removeParticipant(userId: string, id: string, participantId: string) {
    const admin = await this.isAdmin(userId);
    if (!admin) {
      throw new ForbiddenException("Faqat admin ishtirokchini olib tashlashi mumkin");
    }
    const doc = await this.prisma.document.findUnique({ where: { id } });
    if (!doc) throw new NotFoundException('Hujjat topilmadi');

    const part = await this.prisma.documentParticipant.findUnique({
      where: { id: participantId },
      include: { user: { select: { id: true, login: true } } },
    });
    if (!part || part.documentId !== id) {
      throw new NotFoundException('Ishtirokchi topilmadi');
    }
    // Bosh direktor (avazbek) — yakuniy imzolovchi, uni hech qachon olib tashlamaymiz.
    if (part.user.login === 'avazbek') {
      throw new BadRequestException("Bosh direktorni (avazbek) zanjirdan olib tashlab bo'lmaydi");
    }

    const removedUserId = part.user.id;

    await this.prisma.$transaction(async (tx) => {
      // 1) Ishtirokchini o'chiramiz.
      await tx.documentParticipant.delete({ where: { id: participantId } });
      // 2) Audit log.
      await tx.documentAuditLog.create({
        data: { documentId: id, actorId: userId, action: 'participant_removed' },
      });
    });

    // 3) Shu xodim pochtasiga borgan tasdiqlash xabarini o'chiramiz (best-effort).
    //    Tasdiqlash xabari sarlavhasi: "[EDO <raqam>] <mavzu>".
    try {
      await this.prisma.messageRecipient.deleteMany({
        where: {
          userId: removedUserId,
          message: { subject: `[EDO ${doc.number}] ${doc.subject}` },
        },
      });
    } catch (e) {
      // eslint-disable-next-line no-console
      console.error('[EDO] removeParticipant mailbox cleanup failed:', e);
    }

    // 4) Agar olib tashlangan xodim hozir navbatda turgan bo'lsa — zanjirni
    //    keyingi kutilayotgan tasdiqlovchiga o'tkazamiz va unga xabar yuboramiz.
    if (doc.currentHolderId === removedUserId) {
      const next = await this.prisma.documentParticipant.findFirst({
        where: {
          documentId: id,
          role: ParticipantRole.approver,
          status: ParticipantStatus.pending,
        },
        orderBy: { order: 'asc' },
      });
      if (next) {
        await this.prisma.document.update({
          where: { id },
          data: { currentHolderId: next.userId },
        });
        await this.notifyApprover(next.userId, userId, id, doc.number, doc.subject);
      } else {
        // Boshqa kutilayotgan tasdiqlovchi qolmadi — egasini bo'shatamiz.
        await this.prisma.document.update({
          where: { id },
          data: { currentHolderId: null },
        });
      }
    }

    return this.findOne(userId, id);
  }

  async forward(userId: string, id: string, dto: ForwardDto) {
    // Forward — javobgarlikni o'tkazish; PIN talab qilinadi (tasdiqlashga teng harakat)
    await this.users.verifyApprovalPin(userId, dto.pin);
    const doc = await this.requireActiveApprover(userId, id);
    if (dto.toUserId === userId) {
      throw new BadRequestException("O'zingizga yo'naltirib bo'lmaydi");
    }
    const target = await this.prisma.user.findUnique({
      where: { id: dto.toUserId },
      select: { id: true, isActive: true },
    });
    if (!target || !target.isActive) {
      throw new BadRequestException('Belgilangan foydalanuvchi topilmadi yoki bloklangan');
    }

    // Joriy tasdiqlovchining pozitsiyasi
    const me = await this.prisma.documentParticipant.findFirst({
      where: {
        documentId: id,
        userId,
        role: ParticipantRole.approver,
        status: ParticipantStatus.pending,
      },
    });
    if (!me) throw new BadRequestException("Sizga biriktirilgan tasdiqlash yo'q");

    // Qo'shimcha tasdiqlovchilarni tekshiramiz (yangi javobgar + qo'shimchalar dublikat bo'lmasin)
    const extraIds = await this.validateAdditionalApprovers(
      id,
      dto.additionalApproverIds,
      userId,
      [dto.toUserId],
    );

    // Joriy tasdiqlovchini ALMASHTIRAMIZ — javobgarlik o'tkaziladi.
    // Yangi tartib: [..., toUserId (me.order), ...extraIds (me.order+1..), ...keyingilar]
    // Eski "me" yozuvini "forwarded" sifatida belgilab tarixga qoldiramiz, lekin tasdiqlash zanjiridan chiqarib yuboramiz.
    const totalInsert = 1 + extraIds.length; // toUserId + extras
    // Eski "me" yozuvi o'rniga 1 ta yangi yozuv keladi → shift = totalInsert - 1

    await this.prisma.$transaction(async (tx) => {
      // 1) Joriy tasdiqlovchini zanjirdan chiqaramiz — lekin o'chirmaymiz.
      //    Observer rolga o'tkazamiz: ko'rish huquqi saqlanadi, ammo tasdiqlovchi emas.
      //    Shu orqali forward qilgan foydalanuvchi hujjatga kirish huquqini yo'qotmaydi.
      await tx.documentParticipant.update({
        where: { id: me.id },
        data: {
          role: ParticipantRole.observer,
          status: ParticipantStatus.done,
          actedAt: new Date(),
        },
      });

      // 2) me.order'dan keyingilarni siljitamiz
      const shift = totalInsert - 1;
      if (shift > 0) {
        await tx.documentParticipant.updateMany({
          where: { documentId: id, order: { gt: me.order } },
          data: { order: { increment: shift } },
        });
      }

      // 3) toUserId'ni me.order o'rniga qo'yamiz
      await tx.documentParticipant.upsert({
        where: {
          documentId_userId_role: {
            documentId: id,
            userId: dto.toUserId,
            role: ParticipantRole.approver,
          },
        },
        create: {
          documentId: id,
          userId: dto.toUserId,
          role: ParticipantRole.approver,
          order: me.order,
          status: ParticipantStatus.pending,
        },
        update: {
          order: me.order,
          status: ParticipantStatus.pending,
          actedAt: null,
          rejectReason: null,
        },
      });

      // 4) Qo'shimcha tasdiqlovchilarni toUserId'dan keyin joylaymiz
      let nextOrder = me.order + 1;
      for (const uid of extraIds) {
        await tx.documentParticipant.upsert({
          where: {
            documentId_userId_role: {
              documentId: id,
              userId: uid,
              role: ParticipantRole.approver,
            },
          },
          create: {
            documentId: id,
            userId: uid,
            role: ParticipantRole.approver,
            order: nextOrder++,
            status: ParticipantStatus.pending,
          },
          update: {
            order: nextOrder++,
            status: ParticipantStatus.pending,
            actedAt: null,
            rejectReason: null,
          },
        });
      }

      await tx.document.update({
        where: { id },
        data: { currentHolderId: dto.toUserId },
      });
      if (dto.note) {
        await tx.documentComment.create({
          data: {
            documentId: id,
            authorId: userId,
            text: `[Yo'naltirildi] ${dto.note}`,
          },
        });
      }
      await tx.documentAuditLog.create({
        data: {
          documentId: id,
          actorId: userId,
          action: 'forwarded',
          payload: {
            toUserId: dto.toUserId,
            note: dto.note ?? null,
            additionalApproverIds: extraIds,
          } as any,
        },
      });
    });

    await this.notifyApprover(dto.toUserId, userId, id, doc.number, doc.subject);

    return this.findOne(userId, id);
  }

  // ── E-IMZO BILAN IMZOLASH (tashqi hujjatlar uchun) ───────────────────

  async sign(userId: string, id: string, dto: SignDocumentDto) {
    const doc = await this.requireActiveApprover(userId, id);
    if (doc.type !== 'outgoing') {
      throw new BadRequestException(
        "E-IMZO faqat tashqi (chiquvchi) hujjatlarda qo'llaniladi",
      );
    }

    const me = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { canSignExternal: true, fullName: true },
    });
    if (!me?.canSignExternal) {
      throw new ForbiddenException("Sizda tashqi hujjatlarni imzolash huquqi yo'q");
    }

    // PKCS#7 base64 → Buffer
    let pkcs7: Buffer;
    try {
      pkcs7 = Buffer.from(dto.pkcs7Data, 'base64');
    } catch {
      throw new BadRequestException("PKCS#7 imzosi noto'g'ri formatda");
    }
    if (pkcs7.length < 64) {
      throw new BadRequestException("PKCS#7 imzosi juda kichik — noto'g'ri ma'lumot");
    }

    // Imzoni tekshiramiz (hujjat hash'i, sertifikat muddati, sozlangan bo'lsa
    // E-IMZO server orqali to'liq kriptografik tekshiruv + TSA vaqt tamg'asi).
    const sigResult = await this.eimzoVerify.verify({
      pkcs7Base64: dto.pkcs7Data,
      payload: this.buildSignablePayload(doc),
      submittedHash: dto.signatureHash,
      certValidFrom: dto.certValidFrom ?? null,
      certValidTo: dto.certValidTo ?? null,
    });

    await this.prisma.$transaction(async (tx) => {
      await tx.documentSignature.create({
        data: {
          documentId: id,
          signerId: userId,
          pkcs7Data: pkcs7,
          certSerial: dto.certSerial,
          certSubject: dto.certSubject,
          certIssuer: dto.certIssuer ?? null,
          certValidFrom: dto.certValidFrom ? new Date(dto.certValidFrom) : null,
          certValidTo: dto.certValidTo ? new Date(dto.certValidTo) : null,
          signatureHash: dto.signatureHash,
          verified: sigResult.verified,
          verifiedAt: sigResult.verified ? new Date() : null,
          verifyError: sigResult.error,
          verifyMethod: sigResult.method,
          tsaTime: sigResult.tsaTime,
        },
      });
      // Imzo qo'yilganini va tasdiqlashni belgilaymiz
      await tx.documentParticipant.updateMany({
        where: {
          documentId: id,
          userId,
          role: ParticipantRole.approver,
          status: ParticipantStatus.pending,
        },
        data: { status: ParticipantStatus.approved, actedAt: new Date() },
      });
      await tx.documentAuditLog.create({
        data: {
          documentId: id,
          actorId: userId,
          action: 'signed',
          payload: { certSerial: dto.certSerial, certSubject: dto.certSubject } as any,
        },
      });
    });

    // Imzodan keyin zanjirni davom ettiramiz (approve singari)
    const next = await this.prisma.documentParticipant.findFirst({
      where: {
        documentId: id,
        role: ParticipantRole.approver,
        status: ParticipantStatus.pending,
      },
      orderBy: { order: 'asc' },
    });

    if (next) {
      await this.prisma.document.update({
        where: { id },
        data: {
          currentHolderId: next.userId,
          signatureChainPosition: { increment: 1 },
        },
      });
      await this.notifyApprover(next.userId, userId, id, doc.number, doc.subject);
    } else {
      let finalNumber = doc.number;
      await this.prisma.$transaction(async (tx) => {
        await tx.document.update({
          where: { id },
          data: {
            status: DocumentStatus.done,
            currentHolderId: null,
            closedAt: new Date(),
            isSigned: true,
          },
        });
        // Chiquvchi hujjat raqami imzolash to'liq tugagach (done) beriladi.
        finalNumber = (await this.finalizeNumber(tx, id)) ?? finalNumber;
        await tx.documentAuditLog.create({
          data: { documentId: id, actorId: userId, action: 'completed' },
        });
      });
      await this.notifyCreator(doc.createdById, userId, id, finalNumber, doc.subject, 'completed');
    }

    return this.findOne(userId, id);
  }

  // Imzolash uchun kanonik matn — frontend SHA-256 hash'ini shu matn ustida hisoblaydi
  buildSignablePayload(doc: { number: string; subject: string; body: string }): string {
    return `${doc.number}\n${doc.subject}\n${doc.body}`;
  }

  async getSignablePayload(userId: string, id: string) {
    const doc = await this.prisma.document.findUnique({
      where: { id },
      select: { id: true, number: true, subject: true, body: true, type: true, status: true, createdById: true },
    });
    if (!doc) throw new NotFoundException('Hujjat topilmadi');
    await this.requireAccess(userId, doc);
    return { payload: this.buildSignablePayload(doc), number: doc.number };
  }

  // Menga biriktirilgan imzolanadigan tashqi hujjatlar ro'yxati
  async listToSign(userId: string) {
    // Admin/kanselyariya — tizimdagi imzo kutayotgan barcha hujjatlar
    // (imzolash huquqi bor xodim navbatда turgan yoki "Imzoда" holatidagi).
    const seeAll = await this.canSeeAllDocs(userId);
    if (seeAll) {
      const docs = await this.prisma.document.findMany({
        where: {
          status: { in: ['in_review', 'podpisana'] },
          participants: {
            some: {
              role: ParticipantRole.approver,
              status: ParticipantStatus.pending,
              user: { canSignExternal: true },
            },
          },
        },
        include: FULL_INCLUDE,
        orderBy: { updatedAt: 'desc' },
      });
      return docs.map((d) => this.serialize(d));
    }

    const me = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { canSignExternal: true },
    });
    if (!me?.canSignExternal) return [];

    const docs = await this.prisma.document.findMany({
      where: {
        type: 'outgoing',
        status: 'in_review',
        currentHolderId: userId,
        participants: {
          some: {
            userId,
            role: ParticipantRole.approver,
            status: ParticipantStatus.pending,
          },
        },
      },
      include: FULL_INCLUDE,
      orderBy: { updatedAt: 'desc' },
    });
    return docs.map((d) => this.serialize(d));
  }

  // "Tayyor hujjatlar" — bosh direktor (avazbek) TASDIQLAGAN (imzolagan) hujjatlar.
  // Faqat admin/kanselyariya menyusi: tizim bo'yicha barcha shunday hujjatlar.
  // Oddiy foydalanuvchi (agar chaqirsa) — faqat o'zi ishtirokchi bo'lgan hujjatlar.
  async listLeaderApproved(userId: string) {
    const seeAll = await this.canSeeAllDocs(userId);
    const docs = await this.prisma.document.findMany({
      where: {
        AND: [
          {
            participants: {
              some: {
                role: ParticipantRole.approver,
                status: ParticipantStatus.approved,
                user: { login: 'avazbek' },
              },
            },
          },
          // Oddiy foydalanuvchi — faqat o'zi ishtirokchi bo'lgan hujjatlar.
          ...(seeAll ? [] : [{ participants: { some: { userId } } }]),
        ],
      },
      include: FULL_INCLUDE,
      orderBy: { updatedAt: 'desc' },
    });
    return docs.map((d) => this.serialize(d));
  }

  // ── REZOLYUTSIYA / IJROCHI VAZIFALARI ─────────────────────────────────

  async addResolution(
    userId: string,
    id: string,
    dto: CreateResolutionDto,
    role?: string,
  ) {
    const doc = await this.prisma.document.findUnique({
      where: { id },
      include: { participants: true },
    });
    if (!doc) throw new NotFoundException('Hujjat topilmadi');
    // Qoralamada (draft) faqat yaratuvchi «alohida-alohida yuborish» usuli orqali
    // topshiriq bera oladi — bu hujjatni to'g'ridan-to'g'ri ijroga o'tkazadi.
    const isDraftSeparate = doc.status === 'draft' && doc.createdById === userId;
    if (
      !isDraftSeparate &&
      doc.status !== 'in_review' &&
      doc.status !== 'in_progress' &&
      doc.status !== 'done'
    ) {
      throw new BadRequestException(
        "Rezolyutsiya faqat tasdiqlangan yoki ijrodagi hujjatga yoziladi",
      );
    }

    // Topshiriq (rezolyutsiya / poruchenie) BIRIKTIRISHNI faqat kanselyariya yoki
    // admin roli amalga oshiradi. Boshqa xodimlar (yaratuvchi, tasdiqlovchi, ijrochi)
    // faqat o'ziga biriktirilgan topshiriqqa izoh yoza oladi (addTargetNote).
    const isStaff = role === 'admin' || role === 'chancellery' || role === 'buxgalter';
    if (!isStaff) {
      throw new ForbiddenException(
        "Topshiriq biriktirishni faqat kanselyariya yoki admin xodimi amalga oshiradi",
      );
    }

    // Ijrochilar haqiqiy foydalanuvchilar bo'lishi kerak
    const targetIds = Array.from(new Set(dto.targets.map((t) => t.userId)));
    if (targetIds.length === 0) {
      throw new BadRequestException("Kamida bitta ijrochi tanlang");
    }
    const validUsers = await this.prisma.user.findMany({
      where: { id: { in: targetIds }, isActive: true },
      select: { id: true },
    });
    if (validUsers.length !== targetIds.length) {
      throw new BadRequestException('Ba\'zi ijrochilar topilmadi yoki bloklangan');
    }

    const maxOrder = Math.max(0, ...doc.participants.map((p) => p.order));

    // Kiruvchi hujjat: rezolyutsiya rahbari (avazbek login) hali tasdiqlamagan
    // bo'lsa (hujjat "in_review" — rahbar navbatida), topshiriq OLDINDAN
    // biriktiriladi, lekin:
    //   1) ijrochilarga xabar DARHOL yuborilmaydi (quyida),
    //   2) hujjat HALI ijroga (in_progress) o'tmaydi — rahbarning tasdiqlash
    //      navbati (in_review, currentHolderId=rahbar) saqlanadi, aks holda
    //      rahbarning "Tasdiqlash" tugmasi yo'qolib qoladi.
    // Xabar va ijroga o'tish faqat rahbar tasdiqlagach amalga oshadi
    // (approve() → notifyDeferredExecutors + status=in_progress).
    const deferExecutorNotify =
      doc.type === 'incoming' && doc.status === DocumentStatus.in_review;

    const created = await this.prisma.$transaction(async (tx) => {
      const res = await tx.resolution.create({
        data: { documentId: id, authorId: userId, text: dto.text },
      });
      let nextOrder = maxOrder + 1;
      for (const t of dto.targets) {
        await tx.resolutionTarget.create({
          data: {
            resolutionId: res.id,
            userId: t.userId,
            deadline: t.deadline ? new Date(t.deadline) : null,
          },
        });
        // Ijrochi sifatida ham qatnashchi sifatida yozamiz (kirish huquqi uchun)
        await tx.documentParticipant.upsert({
          where: {
            documentId_userId_role: {
              documentId: id,
              userId: t.userId,
              role: ParticipantRole.executor,
            },
          },
          create: {
            documentId: id,
            userId: t.userId,
            role: ParticipantRole.executor,
            order: nextOrder++,
            status: ParticipantStatus.pending,
            deadline: t.deadline ? new Date(t.deadline) : null,
          },
          update: {
            deadline: t.deadline ? new Date(t.deadline) : null,
            status: ParticipantStatus.pending,
            actedAt: null,
          },
        });
      }
      // Deferred (kiruvchi, rahbar hali tasdiqlamagan) holatda status/egasini
      // O'ZGARTIRMAYMIZ — rahbarning tasdiqlash navbati saqlanadi. Aks holda
      // hujjat darhol ijroga o'tadi.
      if (!deferExecutorNotify) {
        await tx.document.update({
          where: { id },
          data: { status: DocumentStatus.in_progress, currentHolderId: null },
        });
      }
      await tx.documentAuditLog.create({
        data: {
          documentId: id,
          actorId: userId,
          action: 'resolution_added',
          payload: { targets: dto.targets } as any,
        },
      });
      return res;
    });

    if (!deferExecutorNotify) {
      // Ijrochilarni xabardor qilamiz
      for (const t of dto.targets) {
        await this.notifyExecutor(t.userId, userId, id, doc.number, doc.subject, dto.text);
      }
    }

    return this.findOne(userId, id);
  }

  // Rahbar (avazbek) kiruvchi hujjatni tasdiqlagach — oldindan (in_review holatida)
  // biriktirilgan, lekin hali xabar yuborilmagan ijrochilarga topshiriq xabarini
  // yuboradi. Faqat pending holatdagi topshiriqlar bo'yicha ishlaydi.
  private async notifyDeferredExecutors(
    actorId: string,
    docId: string,
    number: string,
    subject: string,
  ) {
    const targets = await this.prisma.resolutionTarget.findMany({
      where: {
        status: EdoTaskStatus.pending,
        resolution: { documentId: docId },
      },
      include: { resolution: { select: { text: true } } },
    });
    for (const t of targets) {
      await this.notifyExecutor(
        t.userId,
        actorId,
        docId,
        number,
        subject,
        t.resolution.text,
      );
    }
  }

  // Kiruvchi hujjatni rahbarga ma'ruza qilish: kanselyariya/yaratuvchi rahbarni
  // tanlaydi, hujjat unga ko'rib chiqish uchun boradi (in_review, joriy egasi —
  // rahbar) va rahbar rezolyutsiya (topshiriq) yozadi.
  async presentToLeader(
    userId: string,
    id: string,
    dto: PresentToLeaderDto,
    role?: string,
  ) {
    const doc = await this.prisma.document.findUnique({
      where: { id },
      include: { participants: true },
    });
    if (!doc) throw new NotFoundException('Hujjat topilmadi');

    const isCreator = doc.createdById === userId;
    const isStaff = role === 'admin' || role === 'chancellery' || role === 'buxgalter';
    if (!isCreator && !isStaff) {
      throw new ForbiddenException("Sizda hujjatni rahbarga ma'ruza qilish huquqi yo'q");
    }
    if (doc.status === 'done' || doc.status === 'rejected') {
      throw new BadRequestException("Yakunlangan hujjatni rahbarga ma'ruza qilib bo'lmaydi");
    }

    const leader = await this.prisma.user.findFirst({
      where: { id: dto.leaderId, isActive: true },
      select: { id: true },
    });
    if (!leader) throw new BadRequestException('Rahbar topilmadi yoki bloklangan');

    const maxOrder = Math.max(0, ...doc.participants.map((p) => p.order));

    await this.prisma.$transaction(async (tx) => {
      await tx.documentParticipant.upsert({
        where: {
          documentId_userId_role: {
            documentId: id,
            userId: dto.leaderId,
            role: ParticipantRole.approver,
          },
        },
        create: {
          documentId: id,
          userId: dto.leaderId,
          role: ParticipantRole.approver,
          order: maxOrder + 1,
          status: ParticipantStatus.pending,
        },
        update: { status: ParticipantStatus.pending, actedAt: null },
      });
      await tx.document.update({
        where: { id },
        data: { status: DocumentStatus.in_review, currentHolderId: dto.leaderId },
      });
      await tx.documentAuditLog.create({
        data: {
          documentId: id,
          actorId: userId,
          action: 'presented_to_leader',
          payload: { leaderId: dto.leaderId, note: dto.note ?? null } as any,
        },
      });
    });

    await this.notifyApprover(dto.leaderId, userId, id, doc.number, doc.subject);

    return this.findOne(userId, id);
  }

  // Topshiriqni «bajarildi» deb belgilash — endi buni faqat kanselyariya/admin
  // amalga oshiradi. Ijrochi xodim izoh yozadi (addTargetNote), kanselyariya esa
  // topshiriqni yakunlaydi. Yaratuvchi ham (alohida-alohida yuborishda) yopa oladi.
  async completeTarget(
    userId: string,
    targetId: string,
    dto: CompleteTargetDto,
    role?: string,
  ) {
    const target = await this.prisma.resolutionTarget.findUnique({
      where: { id: targetId },
      include: { resolution: { include: { document: true } } },
    });
    if (!target) throw new NotFoundException('Topshiriq topilmadi');
    const isStaff = role === 'admin' || role === 'chancellery' || role === 'buxgalter';
    const isDocCreator = target.resolution.document.createdById === userId;
    if (!isStaff && !isDocCreator) {
      throw new ForbiddenException(
        "Topshiriqni faqat kanselyariya bajarilgan deb belgilaydi",
      );
    }
    if (target.status === 'done') {
      throw new BadRequestException('Vazifa allaqachon bajarilgan');
    }

    const docId = target.resolution.documentId;

    await this.prisma.$transaction(async (tx) => {
      await tx.resolutionTarget.update({
        where: { id: targetId },
        data: {
          status: 'done',
          doneAt: new Date(),
          // Ijrochi yozgan izohni saqlaymiz; kanselyariya qo'shimcha izoh bersa — yangilaymiz.
          ...(dto.note ? { doneNote: dto.note } : {}),
        },
      });
      await tx.documentParticipant.updateMany({
        where: { documentId: docId, userId: target.userId, role: ParticipantRole.executor },
        data: { status: ParticipantStatus.done, actedAt: new Date() },
      });
      await tx.documentAuditLog.create({
        data: {
          documentId: docId,
          actorId: userId,
          action: 'task_completed',
          payload: { targetId, note: dto.note ?? null } as any,
        },
      });
    });

    // Hamma topshiriqlar bajarilganmi tekshiramiz
    const remaining = await this.prisma.resolutionTarget.count({
      where: { resolution: { documentId: docId }, status: { not: 'done' } },
    });

    if (remaining === 0) {
      await this.prisma.$transaction(async (tx) => {
        await tx.document.update({
          where: { id: docId },
          data: { status: DocumentStatus.done, closedAt: new Date() },
        });
        await tx.documentAuditLog.create({
          data: { documentId: docId, actorId: userId, action: 'all_tasks_done' },
        });
      });
    }

    // Rezolyutsiya muallifi va hujjat yaratuvchisini xabardor qilamiz
    const doc = target.resolution.document;
    await this.notifyTaskDone(
      target.resolution.authorId,
      userId,
      docId,
      doc.number,
      doc.subject,
      dto.note,
    );
    if (doc.createdById !== target.resolution.authorId && doc.createdById !== userId) {
      await this.notifyTaskDone(doc.createdById, userId, docId, doc.number, doc.subject, dto.note);
    }

    return this.findOne(userId, docId);
  }

  // Ijrochi xodim topshiriqqa izoh (javob) yozadi — topshiriqni «bajarildi» deb
  // belgilamaydi (uni kanselyariya yopadi). Izohni istagancha yangilashi mumkin.
  async addTargetNote(userId: string, targetId: string, dto: CompleteTargetDto) {
    const target = await this.prisma.resolutionTarget.findUnique({
      where: { id: targetId },
      include: { resolution: true },
    });
    if (!target) throw new NotFoundException('Topshiriq topilmadi');
    if (target.userId !== userId) {
      throw new ForbiddenException('Bu vazifa sizga tegishli emas');
    }
    if (target.status === 'done') {
      throw new BadRequestException('Vazifa allaqachon bajarilgan');
    }
    const docId = target.resolution.documentId;
    await this.prisma.$transaction(async (tx) => {
      await tx.resolutionTarget.update({
        where: { id: targetId },
        data: { doneNote: dto.note ?? null },
      });
      await tx.documentAuditLog.create({
        data: {
          documentId: docId,
          actorId: userId,
          action: 'task_note_added',
          payload: { targetId, note: dto.note ?? null } as any,
        },
      });
    });
    // Kanselyariya va rezolyutsiya muallifini xabardor qilamiz
    const doc = await this.prisma.document.findUnique({ where: { id: docId } });
    if (doc) {
      await this.notifyTaskDone(
        target.resolution.authorId,
        userId,
        docId,
        doc.number,
        doc.subject,
        dto.note,
      );
    }
    return this.findOne(userId, docId);
  }

  // Topshiriqni "qayta yuklash": muddatni o'zgartirib, ijrochini qayta xabardor
  // qilish. Faqat rezolyutsiya muallifi yoki kanselyariya/admin bajaradi.
  async rescheduleTarget(
    userId: string,
    targetId: string,
    dto: { deadline: string; note?: string },
    role?: string,
  ) {
    const target = await this.prisma.resolutionTarget.findUnique({
      where: { id: targetId },
      include: { resolution: { include: { document: true } } },
    });
    if (!target) throw new NotFoundException('Topshiriq topilmadi');
    const isStaff = role === 'admin' || role === 'chancellery' || role === 'buxgalter';
    const isAuthor = target.resolution.authorId === userId;
    const isDocCreator = target.resolution.document.createdById === userId;
    if (!isStaff && !isAuthor && !isDocCreator) {
      throw new ForbiddenException(
        'Topshiriqni faqat muallif yoki kanselyariya qayta yuklaydi',
      );
    }
    if (target.status === 'done') {
      throw new BadRequestException('Bajarilgan topshiriqni qayta yuklab bo\'lmaydi');
    }

    const newDeadline = new Date(dto.deadline);
    if (Number.isNaN(newDeadline.getTime())) {
      throw new BadRequestException('Muddat noto\'g\'ri');
    }

    const docId = target.resolution.documentId;
    await this.prisma.$transaction(async (tx) => {
      await tx.resolutionTarget.update({
        where: { id: targetId },
        data: { deadline: newDeadline },
      });
      await tx.documentParticipant.updateMany({
        where: {
          documentId: docId,
          userId: target.userId,
          role: ParticipantRole.executor,
        },
        data: { deadline: newDeadline },
      });
      await tx.documentAuditLog.create({
        data: {
          documentId: docId,
          actorId: userId,
          action: 'task_rescheduled',
          payload: { targetId, deadline: dto.deadline, note: dto.note ?? null } as any,
        },
      });
    });

    // Ijrochini yangi muddat bilan qayta xabardor qilamiz.
    const doc = target.resolution.document;
    await this.notifyExecutor(
      target.userId,
      userId,
      docId,
      doc.number,
      doc.subject,
      dto.note ?? target.resolution.text,
    );

    return this.findOne(userId, docId);
  }

  // Rezolyutsiya (topshiriq) tahrirlash — matn va (ixtiyoriy) ijrochilar ro'yxati.
  // Muallif yoki kanselyariya/admin, hamda kiruvchi hujjatda rahbar (joriy egasi).
  async updateResolution(
    userId: string,
    resolutionId: string,
    dto: UpdateResolutionDto,
    role?: string,
  ) {
    const res = await this.prisma.resolution.findUnique({
      where: { id: resolutionId },
      include: { targets: true },
    });
    if (!res) throw new NotFoundException('Rezolyutsiya topilmadi');
    const isStaff = role === 'admin' || role === 'chancellery' || role === 'buxgalter';
    // Kiruvchi hujjatda rahbar (joriy egasi) ham topshiriqni tahrirlay oladi.
    const parentDoc = await this.prisma.document.findUnique({
      where: { id: res.documentId },
      select: { currentHolderId: true, number: true, subject: true, type: true, status: true },
    });
    const isLeaderHolder =
      !!parentDoc?.currentHolderId && parentDoc.currentHolderId === userId;
    if (res.authorId !== userId && !isStaff && !isLeaderHolder) {
      throw new ForbiddenException("Sizda tahrirlash huquqi yo'q");
    }

    const docId = res.documentId;
    const newTargets = dto.targets;

    // Yangi ijrochilar berilgan bo'lsa — ularni tekshiramiz.
    if (newTargets && newTargets.length > 0) {
      const ids = Array.from(new Set(newTargets.map((t) => t.userId)));
      const valid = await this.prisma.user.findMany({
        where: { id: { in: ids }, isActive: true },
        select: { id: true },
      });
      if (valid.length !== ids.length) {
        throw new BadRequestException('Ba\'zi ijrochilar topilmadi yoki bloklangan');
      }
    }

    const prevTargetUserIds = new Set(res.targets.map((t) => t.userId));
    const doneUserIds = new Set(
      res.targets.filter((t) => t.status === EdoTaskStatus.done).map((t) => t.userId),
    );

    await this.prisma.$transaction(async (tx) => {
      await tx.resolution.update({ where: { id: resolutionId }, data: { text: dto.text } });

      if (newTargets && newTargets.length > 0) {
        const doc = await tx.document.findUnique({
          where: { id: docId },
          include: { participants: true },
        });
        const newIds = new Set(newTargets.map((t) => t.userId));
        // Bajarilmagan (pending/overdue) eski topshiriqlarni o'chiramiz — bajarilganlar saqlanadi.
        await tx.resolutionTarget.deleteMany({
          where: { resolutionId, status: { not: EdoTaskStatus.done } },
        });
        // Ro'yxatdan chiqib ketgan ijrochilarning pending qatnashuvini olib tashlaymiz.
        for (const old of res.targets) {
          if (old.status !== EdoTaskStatus.done && !newIds.has(old.userId)) {
            await tx.documentParticipant.deleteMany({
              where: {
                documentId: docId,
                userId: old.userId,
                role: ParticipantRole.executor,
                status: ParticipantStatus.pending,
              },
            });
          }
        }
        let nextOrder = Math.max(0, ...(doc?.participants.map((p) => p.order) ?? [0])) + 1;
        for (const t of newTargets) {
          // Allaqachon bajargan ijrochini qayta yaratmaymiz.
          if (doneUserIds.has(t.userId)) continue;
          await tx.resolutionTarget.create({
            data: {
              resolutionId,
              userId: t.userId,
              deadline: t.deadline ? new Date(t.deadline) : null,
            },
          });
          await tx.documentParticipant.upsert({
            where: {
              documentId_userId_role: {
                documentId: docId,
                userId: t.userId,
                role: ParticipantRole.executor,
              },
            },
            create: {
              documentId: docId,
              userId: t.userId,
              role: ParticipantRole.executor,
              order: nextOrder++,
              status: ParticipantStatus.pending,
              deadline: t.deadline ? new Date(t.deadline) : null,
            },
            update: {
              deadline: t.deadline ? new Date(t.deadline) : null,
            },
          });
        }
      }

      await tx.documentAuditLog.create({
        data: {
          documentId: docId,
          actorId: userId,
          action: 'resolution_updated',
          payload: { resolutionId } as any,
        },
      });
    });

    // Faqat yangi qo'shilgan ijrochilarni xabardor qilamiz (mavjudlariga takror
    // yubormaymiz). Kiruvchi hujjat hali rahbar tasdig'ida (in_review) bo'lsa —
    // xabar kechiktiriladi va faqat rahbar tasdiqlagach yuboriladi.
    const deferExecutorNotify =
      parentDoc?.type === 'incoming' && parentDoc.status === DocumentStatus.in_review;
    if (newTargets && newTargets.length > 0 && parentDoc && !deferExecutorNotify) {
      for (const t of newTargets) {
        if (!prevTargetUserIds.has(t.userId)) {
          await this.notifyExecutor(
            t.userId,
            userId,
            docId,
            parentDoc.number,
            parentDoc.subject,
            dto.text,
          );
        }
      }
    }

    return this.findOne(userId, docId);
  }

  // Rezolyutsiyani o'chirish — muallif yoki kanselyariya/admin. Bog'liq topshiriqlar
  // (ResolutionTarget) kaskad orqali o'chadi.
  async deleteResolution(userId: string, resolutionId: string, role?: string) {
    const res = await this.prisma.resolution.findUnique({
      where: { id: resolutionId },
      include: { targets: true },
    });
    if (!res) throw new NotFoundException('Rezolyutsiya topilmadi');
    const isStaff = role === 'admin' || role === 'chancellery' || role === 'buxgalter';
    if (res.authorId !== userId && !isStaff) {
      throw new ForbiddenException("Sizda o'chirish huquqi yo'q");
    }
    const docId = res.documentId;
    await this.prisma.$transaction(async (tx) => {
      // Shu rezolyutsiya qo'shgan ijrochi qatnashchilarni pending bo'lsa olib tashlaymiz
      for (const tg of res.targets) {
        await tx.documentParticipant.deleteMany({
          where: {
            documentId: docId,
            userId: tg.userId,
            role: ParticipantRole.executor,
            status: ParticipantStatus.pending,
          },
        });
      }
      await tx.resolution.delete({ where: { id: resolutionId } });
      await tx.documentAuditLog.create({
        data: {
          documentId: docId,
          actorId: userId,
          action: 'resolution_deleted',
          payload: { resolutionId } as any,
        },
      });
      // Boshqa rezolyutsiya qolmagan bo'lsa — hujjat qoralamaga qaytadi
      const remaining = await tx.resolution.count({ where: { documentId: docId } });
      if (remaining === 0) {
        await tx.document.update({
          where: { id: docId },
          data: {
            status: DocumentStatus.draft,
            currentHolderId: null,
          },
        });
      }
    });
    return this.findOne(userId, docId);
  }

  // ── SO'ROVLAR ─────────────────────────────────────────────────────────

  async findOne(userId: string, id: string, lang?: string) {
    const doc = await this.prisma.document.findUnique({
      where: { id },
      include: FULL_INCLUDE,
    });
    if (!doc) throw new NotFoundException('Hujjat topilmadi');
    await this.requireAccess(userId, doc);
    await this.attachRenderedBody(doc, lang);
    return this.serialize(doc);
  }

  // "ichki" shabloniga avtomat solingan hujjat uchun to'ldirilgan matnni
  // jonli hisoblaydi (asl matn saqlanadi; sana tokenlari tasdiqlash bo'yicha
  // to'ladi, shu bois o'qishda hisoblaymiz).
  private async attachRenderedBody(doc: any, lang?: string): Promise<void> {
    // Shablon (ichki avto yoki foydalanuvchi blankasi) bo'lsa — to'liq render.
    const rendered = await this.renderTemplateHtml(doc, lang);
    if (rendered != null) {
      doc.renderedBody = rendered;
      return;
    }
    // Shablon TANLANMAGAN ichki hujjat: standart Word-ko'rinishli render.
    // Mavzu + matn to'ldirilgan bo'lsa, hujjat zanjiri (tasdiqlaganlar + QR)
    // bitta faylga jamlanadi — kiruvchi/chiquvchi hujjatlardagidek.
    if (doc.type === 'internal' && !doc.templateId && (doc.body || doc.subject)) {
      let qrDataUrl: string | undefined;
      try {
        const token = await this.ensurePublicToken(doc.id, doc.publicToken);
        qrDataUrl = await QRCode.toDataURL(this.buildScanUrl(token), {
          errorCorrectionLevel: 'M',
          margin: 1,
          width: 160,
        });
      } catch {
        qrDataUrl = undefined;
      }
      const defApprovers = (doc.participants ?? [])
        .filter((p: any) => p.role === ParticipantRole.approver && p.user)
        .sort((a: any, b: any) => (a.order ?? 0) - (b.order ?? 0))
        .map((p: any) => ({
          fullName: p.user.fullName ?? '',
          actedAt: p.actedAt ?? null,
          approved: p.status === ParticipantStatus.approved,
        }));
      const firstRes = (doc.resolutions ?? [])[0];
      const firstTarget = firstRes?.targets?.[0];
      doc.renderedBody = renderInternalDefault({
        ichkiNom: internalKindLabel(doc.internalKind, doc.docName, lang),
        mavzu: doc.subject ?? '',
        body: doc.body ?? '',
        approvers: defApprovers,
        qrDataUrl,
        fioFinal: firstTarget?.user?.fullName ?? '',
        sanaFinal: firstRes?.createdAt ?? doc.closedAt ?? null,
      });
      return;
    }
    // Shablon yo'q — matn ichida embedded {{xujjat_n}} / {{sana_soat}} / kiruvchi
    // tokenlari bo'lsa to'ldiramiz.
    if (doc.body) {
      const firstRes = (doc.resolutions ?? [])[0];
      const firstTarget = firstRes?.targets?.[0];
      const avazbek = (doc.participants ?? []).find(
        (p: any) =>
          p.user?.login?.toLowerCase() === 'avazbek' &&
          p.status === ParticipantStatus.approved,
      );
      const filled = fillCustomPlaceholders(doc.body, {
        number: doc.number ?? '',
        date: this.effectiveDocDate(doc),
        kod1: doc.docUid ?? doc.id,
        xodim: firstTarget?.user?.fullName ?? '',
        xodimTopshiriq: stripTaskTypePrefix(firstRes?.text ?? ''),
        approveDate: avazbek?.actedAt ?? null,
        // Hujjat raqami faqat bosh direktor tasdiqlagach yoziladi.
        xujjatRaqami: avazbek ? doc.number ?? '' : '',
      });
      if (filled !== doc.body) doc.renderedBody = filled;
    }
  }

  // Hujjat "ichki" avto-to'ldirish oqimida bo'lsa true: avtomat solingan
  // (autoFilled) YOKI foydalanuvchi "ichki"/"ichki_yuristli" shablonini tanlagan.
  private async isIchkiDoc(doc: any): Promise<boolean> {
    if (doc?.autoFilled) return true;
    if (!doc?.templateId) return false;
    const tpl = await this.prisma.documentTemplate.findUnique({
      where: { id: doc.templateId },
      select: { name: true },
    });
    const n = (tpl?.name ?? '').trim().toLowerCase();
    return (
      n === 'ichki' ||
      n === 'ichki_yuristli' ||
      n === 'ichki yangi' ||
      n === 'ichki_yangi'
    );
  }

  // "ichki" shabloniga solingan hujjatning to'ldirilgan HTML matnini quradi.
  // FULL_INCLUDE bilan yuklangan doc kutiladi (participants, createdBy, dept...).
  // Shablon yo'q bo'lsa null qaytaradi. Bu metod HTML ko'rinishi, PDF/Word
  // eksporti va ommaviy QR skaneri uchun YAGONA manba — barchasi bir xil holat.
  private async renderTemplateHtml(doc: any, lang?: string): Promise<string | null> {
    if (!doc?.templateId) return null;
    const tpl = await this.prisma.documentTemplate.findUnique({
      where: { id: doc.templateId },
      select: { bodyTemplate: true, name: true },
    });
    if (!tpl?.bodyTemplate) return null;

    // "ichki" avto-to'ldirish (_asaka_* / _sana_* tokenlari) — hujjat avtomat
    // shablonga solingan (autoFilled) YOKI foydalanuvchi "ichki"/"ichki_yuristli"
    // nomli shablonni qo'lda tanlagan bo'lsa ishlaydi. Aks holda oddiy blanka.
    const tplName = (tpl.name ?? '').trim().toLowerCase();
    const isYuristli = tplName === 'ichki_yuristli';
    const isYangi = tplName === 'ichki yangi' || tplName === 'ichki_yangi';
    const isIchki = doc.autoFilled || tplName === 'ichki' || isYuristli;

    // "ichki yangi" — dinamik tasdiqlovchilar shabloni. {{fioN}}/{{sanaN}}/
    // {{qr_kodN}} slotlari faqat TASDIQLAGAN xodimlar bilan ketma-ket to'ladi.
    if (isYangi) {
      let qrDataUrl: string | undefined;
      try {
        const token = await this.ensurePublicToken(doc.id, doc.publicToken);
        qrDataUrl = await QRCode.toDataURL(this.buildScanUrl(token), {
          errorCorrectionLevel: 'M',
          margin: 1,
          width: 160,
        });
      } catch {
        qrDataUrl = undefined;
      }
      const yangiApprovers = (doc.participants ?? [])
        .filter((p: any) => p.role === ParticipantRole.approver && p.user)
        .sort((a: any, b: any) => (a.order ?? 0) - (b.order ?? 0))
        .map((p: any) => ({
          fullName: p.user.fullName ?? '',
          actedAt: p.actedAt ?? null,
          approved: p.status === ParticipantStatus.approved,
        }));
      // "Для исполнения" — kanselyariya kiritgan birinchi topshiriq (resolution)
      // ijrochisi va sanasi. Topshiriq bo'lmasa — bo'sh qoladi.
      const yangiFirstRes = (doc.resolutions ?? [])[0];
      const yangiFirstTarget = yangiFirstRes?.targets?.[0];
      const out = renderIchkiYangi(tpl.bodyTemplate, {
        ichkiNom: internalKindLabel(doc.internalKind, doc.docName, lang),
        mavzu: doc.subject ?? '',
        body: doc.body ?? '',
        approvers: yangiApprovers,
        qrDataUrl,
        fioFinal: yangiFirstTarget?.user?.fullName ?? '',
        sanaFinal: yangiFirstRes?.createdAt ?? doc.closedAt ?? null,
      });
      return `<div class="edo-ichki-doc">${out}</div>`;
    }

    // Foydalanuvchi tanlagan blanka (ichki avto-shablon emas): blanka ramka bo'lib,
    // {{matn}} → hujjat matni, {{xujjat_n}} → raqam, {{sana_soat}} → sana.
    // {{qr_kod}} → hujjat QR kodi, faqat hujjat "bajarildi" (done) bo'lganda.
    if (!isIchki) {
      // {{xujjat_raqami}} va {{qr_kod}} — faqat avazbek (bosh direktor)
      // tasdiqlagach yoziladi; ungacha bo'sh turadi.
      const avazbek = (doc.participants ?? []).find(
        (p: any) =>
          p.user?.login?.toLowerCase() === 'avazbek' &&
          p.status === ParticipantStatus.approved,
      );
      const avazbekApproved = !!avazbek;
      const approveDate: Date | null = avazbek?.actedAt ?? null;

      // QR faqat bosh direktor tasdiqlagach (yoki hujjat "bajarildi" bo'lganda).
      const wantQr =
        doc.status === DocumentStatus.done || avazbekApproved;
      let qrHtml = '';
      if (wantQr) {
        try {
          const token = await this.ensurePublicToken(doc.id, doc.publicToken);
          const qrDataUrl = await QRCode.toDataURL(this.buildScanUrl(token), {
            errorCorrectionLevel: 'M',
            margin: 1,
            width: 160,
          });
          // QR — inline rasm: "Бош директор  {{qr_kod}}  Жалилов.А.А" kabi bir
          // qatorda, matn bilan yonma-yon (vertikal markazda) chiqadi.
          qrHtml =
            `<img src="${qrDataUrl}" alt="QR" title="Hujjatni skanerlab ko'rish" ` +
            `style="width:96px;height:96px;display:inline-block;vertical-align:middle;" />`;
        } catch {
          qrHtml = ''; // QR yaratilmasa — bo'sh qoladi
        }
      }

      // Kiruvchi hujjat blankasi tokenlari: kanselyariya kiritgan topshiriq
      // (poruchenie) — birinchi rezolyutsiya va uning birinchi ijrochisi.
      const firstRes = (doc.resolutions ?? [])[0];
      const firstTarget = firstRes?.targets?.[0];
      const xodim: string = firstTarget?.user?.fullName ?? '';
      // "Ijro uchun: ..." kabi tur prefiksini olib tashlab, faqat topshiriq
      // matnini qoldiramiz (eski yozilgan porucheniyalar uchun ham).
      const xodimTopshiriq: string = stripTaskTypePrefix(firstRes?.text ?? '');

      return fillCustomPlaceholders(tpl.bodyTemplate, {
        matn: doc.body ?? '',
        mavzu: doc.subject ?? '',
        number: doc.number ?? '',
        date: this.effectiveDocDate(doc),
        qr: qrHtml,
        kod1: doc.docUid ?? doc.id,
        xodim,
        xodimTopshiriq,
        approveDate,
        // Hujjat raqami faqat bosh direktor tasdiqlagach yoziladi.
        xujjatRaqami: avazbekApproved ? doc.number ?? '' : '',
      });
    }

    const approvers = (doc.participants ?? [])
      .filter((p: any) => p.role === ParticipantRole.approver && p.user?.login)
      .map((p: any) => ({
        login: p.user.login,
        fullName: p.user.fullName ?? '',
        actedAt: p.actedAt ?? null,
        approved: p.status === ParticipantStatus.approved,
      }));
    // Tasdiqlash katakchalarida "TASDIQLANDI" o'rniga hujjat QR kodi ko'rsatiladi.
    let qrDataUrl: string | undefined;
    try {
      const token = await this.ensurePublicToken(doc.id, doc.publicToken);
      qrDataUrl = await QRCode.toDataURL(this.buildScanUrl(token), {
        errorCorrectionLevel: 'M',
        margin: 1,
        width: 160,
      });
    } catch {
      qrDataUrl = undefined; // QR yaratilmasa — eski matnli belgiga qaytadi
    }
    const { values, raw } = buildIchkiTokens({
      creatorName: doc.createdBy?.fullName ?? '',
      number: doc.number ?? '',
      senderDept: doc.numberDept?.name ?? doc.createdBy?.department?.name ?? '',
      recipientDept: doc.targetDept?.name ?? '',
      subject: doc.subject ?? '',
      body: doc.body ?? '',
      recipientName: '',
      createdAt: doc.createdAt,
      closedAt: doc.closedAt ?? null,
      approvers,
      qrDataUrl,
      yuristli: isYuristli,
    });
    let out = renderIchki(tpl.bodyTemplate, values, raw);
    // "ichki" blankasida _asaka_* bilan bir qatorda {{mavzu}} / {{xujjat_matni}}
    // kabi {{...}} tokenlari ham bo'lishi mumkin — ularni ham to'ldiramiz.
    // {{mavzu}} krillda; {{xujjat_matni}} — hujjat tanasi (xom HTML, o'zgarmaydi).
    out = fillCustomPlaceholders(out, {
      matn: doc.body ?? '',
      mavzu: toCyrillic(doc.subject ?? ''),
      number: doc.number ?? '',
      date: this.effectiveDocDate(doc),
    });
    // Ichki blanka: chap abzatssiz, jadval listni to'liq egallaydi. Konteyner
    // "edo-ichki-doc" klassi bilan o'raladi — barcha frontend kontekstlarida
    // (hujjat ko'rinishi, kanselyariya, QR skaner) bir xil qo'llanadi.
    return `<div class="edo-ichki-doc">${out}</div>`;
  }

  // Mening barcha hujjatlarim (yaratganlarim + ishtirok etganlarim)
  async listMine(userId: string) {
    const seeAll = await this.canSeeAllDocs(userId);
    const docs = await this.prisma.document.findMany({
      where: {
        AND: [
          await this.participantScope(userId),
          // Buyurtmachi talabi: BAJARILGAN (done) hujjatlar "Mening hujjatlarim"da
          // umuman ko'rinmaydi — ular faqat "Arxiv" bo'limida bo'ladi (barcha
          // foydalanuvchilar uchun).
          { status: { not: DocumentStatus.done } },
        ],
      },
      include: FULL_INCLUDE,
      orderBy: { updatedAt: 'desc' },
    });
    // QAT'IY ZANJIR: yuqori navbatdagi tasdiqlovchiga (rais/direktorlar) hujjat
    // quyi xodimlar tasdiqlamaguncha, STATUSIDAN QAT'I NAZAR ko'rinmaydi.
    // Admin/kanselyariya — hammasi.
    const visible = seeAll
      ? docs
      : docs.filter((d) => this.isVisibleInMine(userId, d));
    return visible.map((d) => this.serialize(d));
  }

  // Qidiruv — yagona ID (asaka-...), tartib raqami yoki mavzu bo'yicha.
  // Rol bo'yicha ko'rish doirasi: oddiy user faqat o'zi qatnashgan, admin/konselyariya hammasi.
  async search(userId: string, query: string) {
    const q = (query ?? '').trim();
    if (!q) return [];
    const scope = await this.participantScope(userId);
    const docs = await this.prisma.document.findMany({
      where: {
        AND: [
          scope,
          {
            OR: [
              { docUid: { contains: q, mode: 'insensitive' } },
              { number: { contains: q, mode: 'insensitive' } },
              { subject: { contains: q, mode: 'insensitive' } },
            ],
          },
        ],
      },
      include: FULL_INCLUDE,
      orderBy: { updatedAt: 'desc' },
      take: 50,
    });
    return docs.map((d) => this.serialize(d));
  }

  // Alohida nazorat — faol hujjatlar (oddiy user: o'zi yaratganlar; admin/konselyariya: hammasi)
  async listControl(userId: string) {
    const seeAll = await this.canSeeAllDocs(userId);
    const docs = await this.prisma.document.findMany({
      where: {
        status: { in: ['in_review', 'in_progress', 'overdue', 'podpisana'] },
        ...(seeAll ? {} : { createdById: userId }),
      },
      include: FULL_INCLUDE,
      orderBy: [{ deadline: 'asc' }, { updatedAt: 'desc' }],
    });
    return docs.map((d) => this.serialize(d));
  }

  // Ochiq topshiriqlar (kanselyariya nazorati) — kamida bitta bajarilmagan
  // rezolyutsiya ijrochisi (target) bo'lgan barcha hujjatlar. Kanselyariya
  // topshiriqni "bajarildi" deb belgilagach, hujjat ro'yxatdan chiqib ketadi.
  async listControlOpenTasks() {
    const docs = await this.prisma.document.findMany({
      where: {
        status: { in: ['in_progress', 'overdue'] },
        resolutions: {
          some: { targets: { some: { status: { not: 'done' } } } },
        },
      },
      include: FULL_INCLUDE,
      orderBy: [{ deadline: 'asc' }, { updatedAt: 'desc' }],
    });
    return docs.map((d) => this.serialize(d));
  }

  // Bo'lim hujjatlari — foydalanuvchi bo'limiga tegishli barcha hujjatlar
  async listDepartment(userId: string) {
    const me = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { departmentId: true },
    });
    if (!me?.departmentId) return [];
    const deptId = me.departmentId;
    const docs = await this.prisma.document.findMany({
      where: {
        status: { not: 'draft' },
        OR: [
          { numberDeptId: deptId },
          { targetDeptId: deptId },
          { createdBy: { departmentId: deptId } },
        ],
      },
      include: FULL_INCLUDE,
      orderBy: { updatedAt: 'desc' },
    });
    return docs.map((d) => this.serialize(d));
  }

  // Taqvim — muddati belgilangan, men ishtirok etayotgan hujjatlar
  async getCalendar(userId: string, fromIso?: string, toIso?: string) {
    const deadlineFilter: any = fromIso || toIso ? {} : { not: null };
    if (fromIso) deadlineFilter.gte = new Date(fromIso);
    if (toIso) deadlineFilter.lte = new Date(toIso);
    const docs = await this.prisma.document.findMany({
      where: {
        deadline: deadlineFilter,
        ...(await this.participantScope(userId)),
      },
      include: FULL_INCLUDE,
      orderBy: { deadline: 'asc' },
    });
    return docs.map((d) => this.serialize(d));
  }

  // Qoralamalar
  async listDrafts(userId: string) {
    const docs = await this.prisma.document.findMany({
      where: { createdById: userId, status: 'draft' },
      include: FULL_INCLUDE,
      orderBy: { updatedAt: 'desc' },
    });
    return docs.map((d) => this.serialize(d));
  }

  // Menga biriktirilgan vazifalar (tasdiqlash kutilayotgan)
  async listTasks(userId: string) {
    // Admin/kanselyariya — tizimdagi barcha kutayotgan tasdiqlashlar;
    // boshqalar — faqat o'zi navbatdagi tasdiqlovchi bo'lgan hujjatlar.
    const seeAll = await this.canSeeAllDocs(userId);
    const docs = await this.prisma.document.findMany({
      where: {
        participants: {
          some: {
            ...(seeAll ? {} : { userId }),
            role: ParticipantRole.approver,
            status: ParticipantStatus.pending,
          },
        },
        status: 'in_review',
      },
      include: FULL_INCLUDE,
      orderBy: { updatedAt: 'desc' },
    });
    return docs.map((d) => this.serialize(d));
  }

  // Menga biriktirilgan ijro topshiriqlari (rezolyutsiyalar)
  async listExecutions(userId: string) {
    const docs = await this.prisma.document.findMany({
      where: {
        status: { in: ['in_progress', 'overdue'] },
        resolutions: {
          some: {
            targets: { some: { userId, status: { not: 'done' } } },
          },
        },
      },
      include: FULL_INCLUDE,
      orderBy: { updatedAt: 'desc' },
    });
    return docs.map((d) => this.serialize(d));
  }

  // Kiruvchi hujjatlar — type=incoming, men ishtirokchi yoki yaratuvchiman
  async listIncoming(userId: string) {
    const docs = await this.prisma.document.findMany({
      where: {
        type: 'incoming',
        ...(await this.participantScope(userId)),
      },
      include: FULL_INCLUDE,
      orderBy: { updatedAt: 'desc' },
    });
    return docs.map((d) => this.serialize(d));
  }

  // Chiquvchi hujjatlar — type=outgoing, men ishtirokchi yoki yaratuvchiman
  async listOutgoing(userId: string) {
    const docs = await this.prisma.document.findMany({
      where: {
        type: 'outgoing',
        ...(await this.participantScope(userId)),
      },
      include: FULL_INCLUDE,
      orderBy: { updatedAt: 'desc' },
    });
    return docs.map((d) => this.serialize(d));
  }

  // Ichki hujjatlar — type=internal, men ishtirokchi yoki yaratuvchiman
  async listInternal(userId: string) {
    const docs = await this.prisma.document.findMany({
      where: {
        type: 'internal',
        status: { not: 'draft' },
        ...(await this.participantScope(userId)),
      },
      include: FULL_INCLUDE,
      orderBy: { updatedAt: 'desc' },
    });
    return docs.map((d) => this.serialize(d));
  }

  // Arxiv — yopilgan (done) yoki rad etilgan (rejected)
  async listArchive(userId: string) {
    const docs = await this.prisma.document.findMany({
      where: {
        status: { in: ['done', 'rejected'] },
        ...(await this.participantScope(userId)),
      },
      include: FULL_INCLUDE,
      orderBy: { closedAt: 'desc' },
    });
    return docs.map((d) => this.serialize(d));
  }

  // ── BUXGALTER (to'lov nazorati) ────────────────────────────────────────
  // Buxgalter oynasi: barcha BAJARILGAN (done) hujjatlar + shu buxgalter o'z
  // qo'li bilan "to'landi" deb belgilagan hujjatlar ro'yxati (markedIds).
  // "To'landi" belgisi FAQAT shu foydalanuvchiga tegishli — hujjatning umumiy
  // holatiga va boshqa foydalanuvchilarga mutlaqo ta'sir qilmaydi.
  async listAccountantDone(userId: string) {
    // Har bir foydalanuvchi (buxgalter, admin, mini_bux) O'Z belgilari bilan
    // mustaqil ishlaydi — belgilar FAQAT shu foydalanuvchиники. Yangi foydalanuvchi
    // uchun oyna bo'sh (tartibsiz) boshlanadi. Hujjatlar esa barchaga umumiy.
    const [docs, marks] = await Promise.all([
      this.prisma.document.findMany({
        where: { status: 'done' },
        include: FULL_INCLUDE,
        orderBy: { closedAt: 'desc' },
      }),
      this.prisma.accountantMark.findMany({
        where: { userId },
        select: { documentId: true, kind: true },
      }),
    ]);
    return {
      documents: docs.map((d) => this.serialize(d)),
      // To'langan (o'ng oyna) va boshqa bo'lim (chapdagi yangi oyna) belgilar.
      paidIds: marks.filter((m) => m.kind !== 'other').map((m) => m.documentId),
      otherIds: marks.filter((m) => m.kind === 'other').map((m) => m.documentId),
      // Eski frontend bilan moslik uchun (to'langan = markedIds).
      markedIds: marks.filter((m) => m.kind !== 'other').map((m) => m.documentId),
    };
  }

  // Hujjatni shu buxgalter uchun belgilaydi. kind:
  //   "paid"  — to'landi (o'ng oyna)
  //   "other" — boshqa bo'lim hujjati, buxgalteriyaga aloqasi yo'q (chap oyna)
  // Belgi FAQAT shu foydalanuvchiga tegishli — hujjatning umumiy holatiga
  // (done/paid) mutlaqo ta'sir qilmaydi.
  async markAccountantPaid(
    userId: string,
    documentId: string,
    kind: 'paid' | 'other' = 'paid',
  ) {
    const doc = await this.prisma.document.findUnique({
      where: { id: documentId },
      select: { id: true },
    });
    if (!doc) throw new NotFoundException('Hujjat topilmadi');
    await this.prisma.accountantMark.upsert({
      where: { userId_documentId: { userId, documentId } },
      create: { userId, documentId, kind },
      update: { kind },
    });
    return { ok: true };
  }

  // Belgini olib tashlaydi (hujjatni o'rtadagi "bajarildi" oynasiga qaytaradi).
  async unmarkAccountantPaid(userId: string, documentId: string) {
    await this.prisma.accountantMark.deleteMany({
      where: { userId, documentId },
    });
    return { ok: true };
  }

  // Bir nechta hujjatни BIRDAN belgilash (galichka bilan tanlab ko'chirish).
  //   kind: 'paid' — o'ng oyna, 'other' — chap oyna, 'none' — o'rtaga qaytarish.
  // Belgilar FAQAT shu foydalanuvчиники.
  async markAccountantBulk(
    userId: string,
    documentIds: string[],
    kind: 'paid' | 'other' | 'none',
  ): Promise<{ ok: boolean; count: number }> {
    const ids = Array.from(new Set((documentIds ?? []).filter(Boolean)));
    if (ids.length === 0) return { ok: true, count: 0 };
    if (kind === 'none') {
      const r = await this.prisma.accountantMark.deleteMany({
        where: { userId, documentId: { in: ids } },
      });
      return { ok: true, count: r.count };
    }
    // Eski belgilarni o'chirib, yangisini yozamiz (atomik).
    await this.prisma.$transaction([
      this.prisma.accountantMark.deleteMany({
        where: { userId, documentId: { in: ids } },
      }),
      this.prisma.accountantMark.createMany({
        data: ids.map((documentId) => ({ userId, documentId, kind })),
        skipDuplicates: true,
      }),
    ]);
    return { ok: true, count: ids.length };
  }

  // ── NAZORAT (Kanselyariya) ─────────────────────────────────────────────
  // Nazorat oynalari faqat admin/kanselyariya uchun — barcha hujjatlar (ochiq/yopiq)
  // ko'rinadi (participantScope qo'llanmaydi).

  async listControlByType(type: DocumentType) {
    const docs = await this.prisma.document.findMany({
      where: { type, status: { not: 'draft' } },
      include: FULL_INCLUDE,
      orderBy: { updatedAt: 'desc' },
    });
    return docs.map((d) => this.serialize(d));
  }

  // Tayyor ichki hujjatlar — bajarilgan (done) ichki hujjatlar
  async listControlReadyInternal() {
    const docs = await this.prisma.document.findMany({
      where: { type: 'internal', status: 'done' },
      include: FULL_INCLUDE,
      orderBy: { closedAt: 'desc' },
    });
    return docs.map((d) => this.serialize(d));
  }

  // Topshiriqlar (rezolyutsiya ijrochilari) bo'yicha ijro statistikasi.
  // "Статус выполнения поручений" dashboard'i uchun.
  async getControlStats() {
    const targets = await this.prisma.resolutionTarget.findMany({
      include: {
        resolution: {
          select: {
            authorId: true,
            author: {
              select: {
                id: true,
                fullName: true,
                avatarPath: true,
                position: { select: { name: true } },
                department: { select: { name: true } },
              },
            },
            document: { select: { id: true, type: true } },
          },
        },
      },
    });

    const now = Date.now();
    // Har bir topshiriqni bir "savat"ga ajratamiz
    type Bucket = 'inProgress' | 'notDone' | 'done' | 'doneLate';
    const classify = (t: (typeof targets)[number]): Bucket => {
      const dl = t.deadline ? new Date(t.deadline).getTime() : null;
      if (t.status === 'done') {
        const late = dl && t.doneAt ? new Date(t.doneAt).getTime() > dl : false;
        return late ? 'doneLate' : 'done';
      }
      // Bajarilmagan: muddati o'tgan bo'lsa — "не выполненные", aks holda "выполняются"
      if (t.status === 'overdue' || (dl !== null && now > dl)) return 'notDone';
      return 'inProgress';
    };

    // ── Hujjat turi bo'yicha kesim ──
    const typeAgg = new Map<
      string,
      { docs: Set<string>; orders: number; inProgress: number; notDone: number; done: number; doneLate: number }
    >();
    const ensureType = (ty: string) => {
      let a = typeAgg.get(ty);
      if (!a) {
        a = { docs: new Set(), orders: 0, inProgress: 0, notDone: 0, done: 0, doneLate: 0 };
        typeAgg.set(ty, a);
      }
      return a;
    };

    // ── Rahbarlar (rezolyutsiya mualliflari) bo'yicha kesim ──
    const mgrAgg = new Map<
      string,
      {
        id: string;
        fullName: string;
        avatarPath: string | null;
        position: string | null;
        department: string | null;
        orders: number;
        inProgress: number;
        notDone: number;
        done: number;
        doneLate: number;
      }
    >();

    for (const t of targets) {
      const ty = t.resolution.document.type;
      const a = ensureType(ty);
      a.docs.add(t.resolution.document.id);
      a.orders += 1;
      const b = classify(t);
      a[b] += 1;

      const author = t.resolution.author;
      let m = mgrAgg.get(author.id);
      if (!m) {
        m = {
          id: author.id,
          fullName: author.fullName,
          avatarPath: author.avatarPath ?? null,
          position: author.position?.name ?? null,
          department: author.department?.name ?? null,
          orders: 0,
          inProgress: 0,
          notDone: 0,
          done: 0,
          doneLate: 0,
        };
        mgrAgg.set(author.id, m);
      }
      m.orders += 1;
      m[b] += 1;
    }

    const byType = [...typeAgg.entries()].map(([type, a]) => ({
      type,
      documents: a.docs.size,
      orders: a.orders,
      inProgress: a.inProgress,
      notDone: a.notDone,
      done: a.done,
      doneLate: a.doneLate,
      renewed: 0, // "Возобновленные" — hozircha tushuncha yo'q
    }));

    const total = byType.reduce(
      (acc, r) => {
        acc.documents += r.documents;
        acc.orders += r.orders;
        acc.inProgress += r.inProgress;
        acc.notDone += r.notDone;
        acc.done += r.done;
        acc.doneLate += r.doneLate;
        return acc;
      },
      { documents: 0, orders: 0, inProgress: 0, notDone: 0, done: 0, doneLate: 0, renewed: 0 },
    );

    const managers = [...mgrAgg.values()]
      .map((m) => ({ ...m, onApproval: 0 }))
      .sort((x, y) => y.orders - x.orders);

    return { byType, total, managers };
  }

  // ── OMMAVIY QR / SKANER ────────────────────────────────────────────────
  // Login/parolsiz foydalanuvchi uchun hujjatning qisqacha holati (public_token orqali).
  // 1-etap: faqat holat. Keyingi etapda ichki ma'lumotlar ham qo'shiladi.
  async getPublicSnapshot(token: string) {
    // To'liq yuklaymiz — shablon holatini (renderedHtml) ham hisoblash uchun.
    const doc = await this.prisma.document.findUnique({
      where: { publicToken: token },
      include: FULL_INCLUDE,
    });
    if (!doc) {
      throw new NotFoundException('Hujjat topilmadi yoki QR kod yaroqsiz');
    }
    // Skaner ham HTML ko'rinish bilan bir xil to'ldirilgan shablonni ko'rsatadi.
    const renderedHtml = await this.renderTemplateHtml(doc);

    // Tasdiqlash zanjiri (kim tasdiqladi / kim tasdiqlamadi) — QR sahifasidagi tugma uchun.
    const chain = (doc.participants ?? [])
      .filter((p: any) => p.role === ParticipantRole.approver)
      .sort((a: any, b: any) => (a.order ?? 0) - (b.order ?? 0))
      .map((p: any) => ({
        fullName: p.user?.fullName ?? '—',
        position: p.user?.position?.name ?? null,
        status: p.status,
        order: p.order ?? 0,
        actedAt: p.actedAt ?? null,
        rejectReason: p.rejectReason ?? null,
      }));

    // Hujjat tarixi (kim qanday reaksiya qildi) — QR sahifasidagi tugma uchun.
    const history = (doc.audit ?? []).map((a: any) => ({
      action: a.action,
      actorName: a.actor?.fullName ?? null,
      createdAt: a.createdAt,
    }));

    return {
      number: doc.number.startsWith('DRAFT-') ? null : doc.number,
      docUid: doc.docUid,
      type: doc.type,
      internalKind: doc.internalKind,
      subject: doc.subject,
      status: doc.status,
      isSigned: doc.isSigned,
      deadline: doc.deadline,
      createdAt: doc.createdAt,
      updatedAt: doc.updatedAt,
      closedAt: doc.closedAt,
      createdByName: doc.createdBy?.fullName ?? null,
      createdByDept: doc.createdBy?.department?.name ?? null,
      // Shablon bo'lmasa oddiy matnni ham beramiz (skaner to'g'ridan hujjatni ko'rsatadi).
      body: renderedHtml ? null : (doc.body ?? null),
      renderedHtml,
      chain,
      history,
    };
  }

  // Skaner linkini quradi (ommaviy QR uchun umumiy manzil).
  private buildScanUrl(token: string, baseOverride?: string): string {
    const base = (
      baseOverride ||
      process.env.PUBLIC_BASE_URL ||
      'https://edo.asaka-motors.uz'
    ).replace(/\/+$/, '');
    return `${base}/skaner/${token}`;
  }

  // Hujjatning ommaviy tokenini qaytaradi (yo'q bo'lsa yaratib saqlaydi).
  private async ensurePublicToken(id: string, existing?: string | null): Promise<string> {
    if (existing) return existing;
    const token = randomBytes(16).toString('hex');
    await this.prisma.document.update({
      where: { id },
      data: { publicToken: token },
    });
    return token;
  }

  // Hujjat uchun QR kod (data URL PNG) va ommaviy skaner linkini qaytaradi.
  async generateQr(id: string, baseOverride?: string) {
    const doc = await this.prisma.document.findUnique({
      where: { id },
      select: { publicToken: true },
    });
    if (!doc) throw new NotFoundException('Hujjat topilmadi');
    const token = await this.ensurePublicToken(id, doc.publicToken);
    const url = this.buildScanUrl(token, baseOverride);
    const dataUrl = await QRCode.toDataURL(url, {
      errorCorrectionLevel: 'M',
      margin: 1,
      width: 320,
    });
    return { url, token, dataUrl };
  }

  // Chiquvchi hujjat uchun tasdiqlash zanjirini Word'ga eksport qilish ma'lumoti:
  // har bir tasdiqlovchining F.I.Sh., bo'lim/lavozimi, tasdiqlagan sana/vaqti va
  // (tasdiqlagan bo'lsa) hujjat QR kodi (PNG data URL). QR faqat serverda
  // yaratiladi — shu bois frontend shu metod orqali oladi.
  async getChainExport(userId: string, id: string) {
    const doc = await this.prisma.document.findUnique({
      where: { id },
      include: FULL_INCLUDE,
    });
    if (!doc) throw new NotFoundException('Hujjat topilmadi');
    await this.requireAccess(userId, doc);

    let qrDataUrl = '';
    try {
      const token = await this.ensurePublicToken(doc.id, doc.publicToken);
      qrDataUrl = await QRCode.toDataURL(this.buildScanUrl(token), {
        errorCorrectionLevel: 'M',
        margin: 1,
        width: 160,
      });
    } catch {
      qrDataUrl = '';
    }

    const rows = (doc.participants ?? [])
      .filter((p: any) => p.role === ParticipantRole.approver && p.user)
      .sort((a: any, b: any) => (a.order ?? 0) - (b.order ?? 0))
      .map((p: any) => {
        const dept = p.user.department?.name ?? '';
        const pos = p.user.position?.name ?? '';
        const approved = p.status === ParticipantStatus.approved;
        return {
          fullName: p.user.fullName ?? p.user.login ?? '',
          deptPos: [dept, pos].filter(Boolean).join(', '),
          actedAt: p.actedAt ? new Date(p.actedAt).toISOString() : null,
          approved,
          // Tasdiqlagan bo'lsa — hujjat QR kodi; aks holda bo'sh.
          qrDataUrl: approved ? qrDataUrl : '',
        };
      });

    return { number: doc.number ?? '', subject: doc.subject ?? '', rows };
  }

  // Hujjatni yagona PDF sifatida quradi (PDF-tugma yuklaydi, strelka-tugma
  // yangi oynada ko'rsatadi). Tarkib hujjat turiga qarab:
  //  - shablonli hujjat  → shablonning to'ldirilgan sahifasi
  //  - shablon + fayl     → avval shablon, keyin fayl (bitta PDF)
  //  - tashqi (kiruvchi)  → hujjat kartasi, keyin biriktirilgan fayl(lar)
  //  - faqat fayl         → faylning o'zi hujjat sifatida
  async buildExportPdf(
    userId: string,
    id: string,
  ): Promise<{ buffer: Buffer; filename: string }> {
    const doc = await this.prisma.document.findUnique({
      where: { id },
      include: FULL_INCLUDE,
    });
    if (!doc) throw new NotFoundException('Hujjat topilmadi');
    await this.requireAccess(userId, doc);
    await this.attachRenderedBody(doc);

    const workRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'docexport_'));
    try {
      const hasTemplate = !!doc.templateId;
      const attachments: any[] = (doc as any).attachments ?? [];
      const parts: Buffer[] = [];

      // 1) Hujjat sahifasi (mavzu + matn + tasdiqlash zanjiri) — DOIM birinchi bet.
      // Ilgari shablonsiz + biriktirmali hujjatlarда bu tushib qolardi (faqat
      // fayllar chiqardi). Endi har doim qo'shiladi, keyin biriktirmalar.
      const docHtml = hasTemplate
        ? this.buildPrintHtml(doc)
        : this.buildCardHtml(doc);
      if (docHtml) {
        const p = path.join(workRoot, 'doc.pdf');
        await convertHtmlToPdf(docHtml, p);
        parts.push(await fs.readFile(p));
      }

      // 2) Biriktirilgan fayllar (Office → LibreOffice orqali PDF, keshlanadi)
      for (const att of attachments) {
        try {
          const f = await this.getAttachmentAsPdf(userId, doc.id, att.id);
          parts.push(await fs.readFile(f.fullPath));
        } catch {
          /* arxiv/exe kabi PDF'ga aylanmaydigan fayllarni tashlab ketamiz */
        }
      }

      // 3) Hech narsa chiqmasa — hech bo'lmasa karta
      if (parts.length === 0) {
        const p = path.join(workRoot, 'card.pdf');
        await convertHtmlToPdf(this.buildCardHtml(doc), p);
        parts.push(await fs.readFile(p));
      }

      const merged = await mergePdfBuffers(parts);
      const safeNum = (doc.number || 'hujjat')
        .toString()
        .replace(/[^\w.-]+/g, '_');
      return { buffer: merged, filename: `${safeNum}.pdf` };
    } finally {
      await fs.rm(workRoot, { recursive: true, force: true }).catch(() => {});
    }
  }

  // Hujjatning A4 varaqqa joylangan HTML'i (brauzerdagi chop/preview oynasiga
  // mos). Shablon bo'lsa renderedBody, aks holda oddiy matn. printDoc.ts bilan
  // bir xil ko'rinish beradi.
  private buildPrintHtml(doc: any): string {
    const esc = (s: string) =>
      (s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const content: string = doc.renderedBody ?? doc.body ?? '';
    const isHtml = /^\s*<[a-z]/i.test(content);
    const bodyInner = isHtml
      ? content
      : `<div style="white-space:pre-wrap;font-size:12px;line-height:1.5">${esc(
          content,
        )}</div>`;
    // MUHIM: LibreOffice HTML→PDF importi `width:210mm` kabi qat'iy o'lchamlarni
    // to'g'ri qo'llamaydi — natijada matn tor ustunday chiqadi. Buning o'rniga
    // sahifa geometriyasini `@page { size; margin }` orqali beramiz (LibreOffice
    // buni HTML importda hurmat qiladi). Tarkib esa 100% kenglikда A4 matn
    // maydonini to'liq egallaydi va uzun bo'lsa avtomatik 2,3,4-varaqqa oqadi.
    return `<!DOCTYPE html><html lang="uz"><head><meta charset="UTF-8">
<title>${esc(doc.number ?? '')}</title>
<style>
  @page { size: A4; margin: 18mm 16mm; }
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; width: 100%; }
  body { font-family: "Calibri","Arial",sans-serif; color: #0f172a; font-size: 12px; line-height: 1.5; }
  .doc-body { width: 100%; }
  /* Ekrandagi ko'rinish (.edo-doc-body) bilan bir xil: jadval listни to'liq
     egallaydi va chegara chiziqlari QORA/aниq ko'rinadi (bosma uchun). */
  .doc-body table { border-collapse: collapse; width: 100% !important; max-width: 100% !important; table-layout: fixed; margin: 0 !important; float: none !important; }
  .doc-body table td, .doc-body table th { border: 1px solid #1f2937; padding: 4px 8px; vertical-align: top; word-break: normal; overflow-wrap: break-word; }
  .doc-body figure, .doc-body figure.table, .doc-body .table { width: 100% !important; max-width: 100% !important; margin: 0 !important; float: none !important; text-align: left !important; }
  .doc-body img { max-width: 100%; height: auto; }
  .doc-body p { margin: 0.4em 0; }
</style></head><body><div class="doc-body">${bodyInner}</div></body></html>`;
  }

  // Shablon tanlanmagan (tashqi/kiruvchi yoki oddiy) hujjat uchun sodda karta:
  // raqam, sana, mavzu va matn. Faqat fayl bo'lsa ishlatilmaydi.
  private buildCardHtml(doc: any): string {
    const esc = (s: string) =>
      (s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const body: string = doc.renderedBody ?? doc.body ?? '';
    const isHtml = /^\s*<[a-z]/i.test(body);
    const bodyInner = isHtml
      ? body
      : `<div style="white-space:pre-wrap">${esc(body)}</div>`;
    const dateStr = this.effectiveDocDate(doc)
      ? new Date(this.effectiveDocDate(doc) as any).toLocaleDateString('ru-RU')
      : '';
    const sender = doc.senderOrg?.name ?? doc.externalRecipient ?? '';
    // Sahifa geometriyasi @page orqali (LibreOffice buni hurmat qiladi); tarkib
    // A4 matn maydonini to'liq egallaydi va uzun bo'lsa avtomatik varaqlanadi.
    return `<!DOCTYPE html><html lang="uz"><head><meta charset="UTF-8">
<title>${esc(doc.number ?? '')}</title>
<style>
  @page { size: A4; margin: 18mm 16mm; }
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; width: 100%; }
  body { font-family: "Calibri","Arial",sans-serif; color: #0f172a; font-size: 13px; line-height: 1.5; }
  .hdr { display: flex; justify-content: space-between; font-size: 12px; color: #333; margin-bottom: 14px; }
  h1 { font-size: 16px; text-align: center; margin: 8px 0 16px; }
  .meta { font-size: 12px; color: #444; margin-bottom: 12px; }
  .doc-body { width: 100%; }
  table { border-collapse: collapse; max-width: 100%; }
  img { max-width: 100%; height: auto; }
  p, div, td, th { word-wrap: break-word; overflow-wrap: break-word; }
</style></head><body>
  <div class="hdr"><span>№ ${esc(doc.number ?? '')}</span><span>${esc(
    dateStr,
  )}</span></div>
  ${sender ? `<div class="meta">${esc(sender)}</div>` : ''}
  <h1>${esc(doc.subject ?? '')}</h1>
  <div class="doc-body">${bodyInner}</div>
</body></html>`;
  }

  // ── YORDAMCHILAR ──────────────────────────────────────────────────────

  private async buildManagerChain(userId: string): Promise<string[]> {
    const chain: string[] = [];
    const seen = new Set<string>([userId]);
    let currentId: string | null = userId;
    for (let i = 0; i < MAX_CHAIN_DEPTH; i++) {
      const u: { managerId: string | null } | null = await this.prisma.user.findUnique({
        where: { id: currentId! },
        select: { managerId: true },
      });
      if (!u || !u.managerId) break;
      if (seen.has(u.managerId)) break; // sikldan qochish
      chain.push(u.managerId);
      seen.add(u.managerId);
      currentId = u.managerId;
    }
    return chain;
  }

  // Qo'lda kiritilgan hujjat raqami bandligini tekshiradi. Band bo'lsa —
  // tushunarli xato beradi (number maydoni @unique bo'lgani uchun).
  private async assertNumberAvailable(number: string): Promise<void> {
    const existing = await this.prisma.document.findUnique({
      where: { number },
      select: { id: true },
    });
    if (existing) {
      throw new BadRequestException(
        `"${number}" raqamli hujjat allaqachon mavjud. Boshqa tartib raqami kiriting.`,
      );
    }
  }

  private async allocateNumber(
    deptCode: string,
    client: Prisma.TransactionClient | PrismaService = this.prisma,
  ): Promise<string> {
    const counter = await client.documentCounter.upsert({
      where: { deptCode },
      create: { deptCode, lastNumber: 1 },
      update: { lastNumber: { increment: 1 } },
    });
    const padded = String(counter.lastNumber).padStart(2, '0');
    // Xodimlar uchun tartib raqami: avval tartib, keyin bo'lim kodi (01-05)
    return `${padded}-${deptCode}`;
  }

  // Hujjatning ko'rsatiladigan sanasi:
  //  - kiruvchi (incoming) → yaratilgan (ro'yxatga olingan) sana (eski shart);
  //  - ichki/chiquvchi → TASDIQLANGAN (yakunlangan) sana; hali yakunlanmagan
  //    bo'lsa vaqtincha yaratilgan sana ko'rsatiladi.
  private effectiveDocDate(doc: {
    type: string;
    createdAt: Date;
    closedAt: Date | null;
  }): Date {
    if (doc.type === 'incoming') return doc.createdAt;
    return doc.closedAt ?? doc.createdAt;
  }

  // Ichki/chiquvchi hujjatga YAKUNIY tartib raqamini beradi — faqat hujjat
  // tasdiqlanib (done) bo'lganda, ya'ni raqam hali qoralama (DRAFT-) bo'lsa.
  // Transaksiya ichida chaqiriladi. Yakuniy raqamni qaytaradi.
  private async finalizeNumber(
    tx: Prisma.TransactionClient,
    docId: string,
  ): Promise<string | null> {
    const d = await tx.document.findUnique({
      where: { id: docId },
      select: { number: true, numberDept: { select: { code: true } } },
    });
    if (!d) return null;
    // Allaqachon haqiqiy raqam berilgan bo'lsa — qayta bermaymiz.
    if (d.number && !d.number.startsWith('DRAFT-')) return d.number;
    const code = d.numberDept?.code;
    if (!code) return d.number ?? null; // bo'lim kodi yo'q — raqamsiz qoladi
    const number = await this.allocateNumber(code, tx);
    await tx.document.update({ where: { id: docId }, data: { number } });
    return number;
  }

  // Tizim uchun yagona ID: asaka-YYYYMMDDNN (kunlik tartib bilan). Yaratishda beriladi.
  private async allocateDocUid(tx: Prisma.TransactionClient): Promise<string> {
    const now = new Date();
    const day = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(
      now.getDate(),
    ).padStart(2, '0')}`;
    const counter = await tx.docUidCounter.upsert({
      where: { day },
      create: { day, lastNumber: 1 },
      update: { lastNumber: { increment: 1 } },
    });
    const seq = String(counter.lastNumber).padStart(2, '0');
    return `asaka-${day}${seq}`;
  }

  // Keyingi hujjat raqamini oldindan ko'rsatish — counter'ni OSHIRMAYDI (faqat preview).
  // Xodim hujjat yaratayotganda nechchinchi tartib raqamli hujjat ekanini ko'rishi uchun.
  async previewNextNumber(deptId: string): Promise<{ number: string | null }> {
    const dept = await this.prisma.department.findUnique({
      where: { id: deptId },
      select: { code: true },
    });
    if (!dept?.code) return { number: null };

    const counter = await this.prisma.documentCounter.findUnique({
      where: { deptCode: dept.code },
    });
    // allocateNumber bilan bir xil mantiq: counter yo'q bo'lsa 1, aks holda lastNumber+1
    const next = (counter?.lastNumber ?? 0) + 1;
    const padded = String(next).padStart(2, '0');
    return { number: `${padded}-${dept.code}` };
  }

  // ── PDF eksport ────────────────────────────────────────────────────────
  async exportPdf(
    userId: string,
    id: string,
  ): Promise<{ filename: string; buffer: Buffer }> {
    const doc = await this.findOne(userId, id); // access check ichida
    const buffer = await buildDocumentPdf(doc);
    const safeNumber = doc.number.replace(/[^a-zA-Z0-9_-]/g, '_');
    return { filename: `${safeNumber}.pdf`, buffer };
  }

  // ── STATISTIKA / HISOBOTLAR ────────────────────────────────────────────
  async getStats(userId: string, fromIso?: string, toIso?: string) {
    const from = fromIso ? new Date(fromIso) : new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const to = toIso ? new Date(toIso) : new Date();

    // Admin/kanselyariya uchun — butun tizim kesimi; boshqalar uchun — faqat o'zi.
    const seeAll = await this.canSeeAllDocs(userId);

    // Yaratilgan hujjatlar bo'yicha kesim
    const created = await this.prisma.document.findMany({
      where: {
        ...(seeAll ? {} : { createdById: userId }),
        createdAt: { gte: from, lte: to },
      },
      select: { id: true, status: true, type: true, createdAt: true },
    });

    // Tasdiqlash navbati statistikasi
    const myApprovals = await this.prisma.documentParticipant.findMany({
      where: {
        ...(seeAll ? {} : { userId }),
        role: 'approver',
        document: { createdAt: { gte: from, lte: to } },
      },
      select: { status: true, actedAt: true },
    });

    // Topshiriqlar (ResolutionTarget) bo'yicha kesim
    const myTasks = await this.prisma.resolutionTarget.findMany({
      where: {
        ...(seeAll ? {} : { userId }),
        resolution: { document: { createdAt: { gte: from, lte: to } } },
      },
      select: { status: true, doneAt: true, deadline: true },
    });

    const byStatus = countBy(created, (d) => d.status);
    const byType = countBy(created, (d) => d.type);

    const approvalsByStatus = countBy(myApprovals, (p) => p.status);
    const tasksByStatus = countBy(myTasks, (t) => t.status);

    return {
      from: from.toISOString(),
      to: to.toISOString(),
      created: {
        total: created.length,
        byStatus,
        byType,
      },
      approvals: {
        total: myApprovals.length,
        byStatus: approvalsByStatus,
      },
      tasks: {
        total: myTasks.length,
        byStatus: tasksByStatus,
      },
    };
  }

  async getGlobalStats(fromIso?: string, toIso?: string) {
    const from = fromIso ? new Date(fromIso) : new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const to = toIso ? new Date(toIso) : new Date();

    const docs = await this.prisma.document.findMany({
      where: { createdAt: { gte: from, lte: to } },
      select: {
        id: true,
        status: true,
        type: true,
        createdAt: true,
        closedAt: true,
        createdBy: { select: { id: true, fullName: true } },
      },
    });

    const byStatus = countBy(docs, (d) => d.status);
    const byType = countBy(docs, (d) => d.type);

    // Top yaratuvchilar
    const creatorMap = new Map<string, { name: string; count: number }>();
    for (const d of docs) {
      const k = d.createdBy.id;
      const prev = creatorMap.get(k);
      if (prev) prev.count += 1;
      else creatorMap.set(k, { name: d.createdBy.fullName, count: 1 });
    }
    const topCreators = Array.from(creatorMap.values())
      .sort((a, b) => b.count - a.count)
      .slice(0, 10);

    // O'rtacha yopilish vaqti (soatlarda) — faqat closedAt bor hujjatlar uchun
    const closed = docs.filter((d) => d.closedAt);
    const avgCloseHours = closed.length
      ? closed.reduce(
          (sum, d) =>
            sum +
            (new Date(d.closedAt as any).getTime() - new Date(d.createdAt).getTime()) /
              (1000 * 60 * 60),
          0,
        ) / closed.length
      : 0;

    return {
      from: from.toISOString(),
      to: to.toISOString(),
      total: docs.length,
      closed: closed.length,
      byStatus,
      byType,
      topCreators,
      avgCloseHours: Number(avgCloseHours.toFixed(1)),
    };
  }

  // ── HUJJAT FAYLLARI ──────────────────────────────────────────────────
  async uploadAttachment(userId: string, docId: string, file: Express.Multer.File) {
    if (!file) throw new BadRequestException('Fayl yuborilmagan');
    const doc = await this.prisma.document.findUnique({ where: { id: docId } });
    if (!doc) throw new NotFoundException('Hujjat topilmadi');
    await this.requireAccess(userId, doc);
    // Hujjatda qatnashayotgan xar bir foydalanuvchi fayl briktira oladi
    // (lekin faqat draft, in_review, in_progress statuslarida).
    // Admin esa — har qanday holatda (har ehtimolga qarshi).
    const admin = await this.isAdmin(userId);
    if (!admin && !['draft', 'in_review', 'in_progress'].includes(doc.status)) {
      throw new BadRequestException('Fayllar bajarilgan yoki rad etilgan hujjatlarga yuklanmaydi');
    }
    if (file.size > this.attMaxBytes) {
      throw new BadRequestException(
        `Fayl ${this.attMaxBytes / 1024 / 1024} MB dan katta bo'lmasligi kerak`,
      );
    }

    const originalName = decodeMulterFilename(file.originalname);
    const ext = path.extname(originalName).toLowerCase();
    if (FORBIDDEN_EXTS.includes(ext)) {
      throw new BadRequestException(`'${ext}' kengaytmali fayllar taqiqlangan`);
    }

    const now = new Date();
    const subDir = path.join(
      'edo',
      String(now.getFullYear()),
      String(now.getMonth() + 1).padStart(2, '0'),
    );
    const fullDir = path.join(this.attDir, subDir);
    await fs.mkdir(fullDir, { recursive: true });

    const id = uuid();
    const storedFilename = `${id}${ext}`;
    const relativePath = path.join(subDir, storedFilename);
    await fs.writeFile(path.join(fullDir, storedFilename), file.buffer);

    const created = await this.prisma.documentAttachment.create({
      data: {
        id,
        documentId: docId,
        uploadedById: userId,
        filename: originalName,
        storedPath: relativePath,
        sizeBytes: BigInt(file.size),
        mimeType: file.mimetype,
      },
    });
    return {
      id: created.id,
      filename: created.filename,
      mimeType: created.mimeType,
      sizeBytes: Number(created.sizeBytes),
    };
  }

  // Mavjud biriktirilgan faylni o'rniga qayta yuklash (Word'da tahrirlangandan
  // keyin). Fayl identifikatori (id) va nomi saqlanadi, faqat mazmuni yangilanadi.
  async replaceAttachment(
    userId: string,
    docId: string,
    attId: string,
    file: Express.Multer.File,
  ) {
    if (!file) throw new BadRequestException('Fayl yuborilmagan');
    const att = await this.prisma.documentAttachment.findUnique({
      where: { id: attId },
      include: { document: true },
    });
    if (!att || !att.document || att.documentId !== docId) {
      throw new NotFoundException('Fayl topilmadi');
    }
    const doc = att.document;
    await this.requireAccess(userId, doc);
    const adminReplace = await this.isAdmin(userId);
    if (!adminReplace && !['draft', 'in_review', 'in_progress'].includes(doc.status)) {
      throw new BadRequestException(
        'Fayllar bajarilgan yoki rad etilgan hujjatlarda tahrirlanmaydi',
      );
    }
    if (file.size > this.attMaxBytes) {
      throw new BadRequestException(
        `Fayl ${this.attMaxBytes / 1024 / 1024} MB dan katta bo'lmasligi kerak`,
      );
    }
    const ext = path.extname(decodeMulterFilename(file.originalname)).toLowerCase();
    if (FORBIDDEN_EXTS.includes(ext)) {
      throw new BadRequestException(`'${ext}' kengaytmali fayllar taqiqlangan`);
    }

    const now = new Date();
    const subDir = path.join(
      'edo',
      String(now.getFullYear()),
      String(now.getMonth() + 1).padStart(2, '0'),
    );
    const fullDir = path.join(this.attDir, subDir);
    await fs.mkdir(fullDir, { recursive: true });

    const newId = uuid();
    const storedFilename = `${newId}${ext}`;
    const relativePath = path.join(subDir, storedFilename);
    await fs.writeFile(path.join(fullDir, storedFilename), file.buffer);

    // Eski faylni diskdan o'chiramiz (yozuv id'si saqlanadi)
    const oldPath = att.storedPath;

    const updated = await this.prisma.documentAttachment.update({
      where: { id: attId },
      data: {
        storedPath: relativePath,
        sizeBytes: BigInt(file.size),
        mimeType: file.mimetype || att.mimeType,
        uploadedById: userId,
      },
    });

    try {
      await fs.unlink(path.join(this.attDir, oldPath));
    } catch {}

    try {
      await this.prisma.documentAuditLog.create({
        data: {
          documentId: docId,
          actorId: userId,
          action: 'attachment_replaced',
          payload: { attachmentId: attId, filename: att.filename } as any,
        },
      });
    } catch {}

    return {
      id: updated.id,
      filename: updated.filename,
      mimeType: updated.mimeType,
      sizeBytes: Number(updated.sizeBytes),
    };
  }

  // ── O'zimizning brauzer ichi Word muharririmiz ──────────────────────────
  // Foydalanuvchi Word/ODT/RTF faylни brauzerда ochib tahrirlaydi. Server
  // LibreOffice orqali faylni HTML'ga aylantiradi (tahrirlash uchun), va
  // saqlanganда tahrirlangan HTML yana asl formatga qaytariladi. Bu OnlyOffice,
  // ServiceWorker, HTTPS/sertifikatga muhtoj emas — oddiy HTTP orqali ishlaydi.

  // Faqat matn-hujjat (Word) fayllar HTML tahrir uchun mos.
  private isWordEditableExt(filename: string): boolean {
    const e = path.extname(filename).toLowerCase();
    return ['.doc', '.docx', '.docm', '.rtf', '.odt'].includes(e);
  }

  // Hujjat holati tahrirlashga ruxsat beradimi.
  private isDocEditableStatus(status: string): boolean {
    return ['draft', 'in_review', 'in_progress'].includes(status);
  }

  // Biriktirmani tahrirlash uchun HTML ko'rinishда qaytaradi.
  async getAttachmentAsHtml(userId: string, docId: string, attId: string) {
    const att = await this.prisma.documentAttachment.findUnique({
      where: { id: attId },
      include: {
        document: { select: { id: true, createdById: true, status: true } },
      },
    });
    if (!att || !att.document || att.documentId !== docId) {
      throw new NotFoundException('Fayl topilmadi');
    }
    await this.requireAccess(userId, att.document);
    if (!this.isWordEditableExt(att.filename)) {
      throw new BadRequestException('Bu fayl turini tahrirlab bo‘lmaydi');
    }

    const srcPath = path.join(this.attDir, att.storedPath);
    const html = await convertDocToHtml(srcPath);
    return {
      html,
      filename: att.filename,
      editable: this.isDocEditableStatus(att.document.status),
    };
  }

  // Tahrirlangan HTML'ни yana asl Office formatига aylantirib saqlaydi.
  async saveAttachmentFromHtml(
    userId: string,
    docId: string,
    attId: string,
    html: string,
  ) {
    const att = await this.prisma.documentAttachment.findUnique({
      where: { id: attId },
      include: {
        document: { select: { id: true, createdById: true, status: true } },
      },
    });
    if (!att || !att.document || att.documentId !== docId) {
      throw new NotFoundException('Fayl topilmadi');
    }
    await this.requireAccess(userId, att.document);
    if (!this.isWordEditableExt(att.filename)) {
      throw new BadRequestException('Bu fayl turini tahrirlab bo‘lmaydi');
    }
    const adminHtml = await this.isAdmin(userId);
    if (!adminHtml && !this.isDocEditableStatus(att.document.status)) {
      throw new BadRequestException(
        'Hujjat holati tahrirlashga ruxsat bermaydi',
      );
    }

    // Tahrirlangan HTML → asl kengaytmали Office fayl (vaqtinchalик papkaда),
    // so'ng buferga o'qib, biriktирмани yangilaymiz.
    const ext = path.extname(att.filename).toLowerCase() || '.docx';
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'edo_htmlsave_'));
    const tmpOut = path.join(tmpDir, `out${ext}`);
    try {
      await convertHtmlToDoc(html, tmpOut);
      const buffer = await fs.readFile(tmpOut);
      await this.overwriteAttachmentFromBuffer(attId, buffer, userId);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
    return { ok: true };
  }

  // OnlyOffice callback'idan kelgan yangilangan faylni diskka yozadi va
  // biriktirma yozuvini yangilaydi (id va nom saqlanadi).
  private async overwriteAttachmentFromBuffer(
    attId: string,
    buffer: Buffer,
    actorId?: string,
  ) {
    const att = await this.prisma.documentAttachment.findUnique({
      where: { id: attId },
    });
    if (!att) return;

    const ext = path.extname(att.filename).toLowerCase();
    const now = new Date();
    const subDir = path.join(
      'edo',
      String(now.getFullYear()),
      String(now.getMonth() + 1).padStart(2, '0'),
    );
    const fullDir = path.join(this.attDir, subDir);
    await fs.mkdir(fullDir, { recursive: true });

    const newId = uuid();
    const storedFilename = `${newId}${ext}`;
    const relativePath = path.join(subDir, storedFilename);
    await fs.writeFile(path.join(fullDir, storedFilename), buffer);

    const oldPath = att.storedPath;
    await this.prisma.documentAttachment.update({
      where: { id: attId },
      data: {
        storedPath: relativePath,
        sizeBytes: BigInt(buffer.length),
        ...(actorId ? { uploadedById: actorId } : {}),
      },
    });

    try {
      await fs.unlink(path.join(this.attDir, oldPath));
    } catch {}

    try {
      if (att.documentId) {
        await this.prisma.documentAuditLog.create({
          data: {
            documentId: att.documentId,
            actorId: actorId || att.uploadedById,
            action: 'attachment_online_edited',
            payload: { attachmentId: attId, filename: att.filename } as any,
          },
        });
      }
    } catch {}
  }

  // ── OnlyOffice integratsiyasi uchun yordamchilar ────────────────────────
  // Biriktirmani tahrirlash uchun yechadi: ruxsat + Word-moslik tekshiruvi.
  // versionKey fayl har o'zgarganda o'zgaradi — OnlyOffice shu "document.key"
  // orqali yangi versiyani qayta yuklaydi.
  async resolveAttachmentForOnlyOffice(
    userId: string,
    docId: string,
    attId: string,
  ) {
    const att = await this.prisma.documentAttachment.findUnique({
      where: { id: attId },
      include: {
        document: { select: { id: true, createdById: true, status: true } },
      },
    });
    if (!att || !att.document || att.documentId !== docId) {
      throw new NotFoundException('Fayl topilmadi');
    }
    await this.requireAccess(userId, att.document);
    if (!this.isWordEditableExt(att.filename)) {
      throw new BadRequestException('Bu fayl turini tahrirlab bo‘lmaydi');
    }
    const fullPath = path.join(this.attDir, att.storedPath);
    let versionKey = att.id;
    try {
      const st = await fs.stat(fullPath);
      versionKey = `${att.id}_${Math.round(st.mtimeMs)}_${st.size}`;
    } catch {}
    return {
      fullPath,
      filename: att.filename,
      mimeType: att.mimeType,
      editable: this.isDocEditableStatus(att.document.status),
      versionKey,
    };
  }

  // Token bilan himoyalangan ochiq endpoint uchun (Document Server faylni
  // yuklab oladi): foydalanuvchi tekshiruvisiz faqat fayl yo'lini beradi —
  // ruxsatni imzolangan token kafolatlaydi.
  async resolveAttachmentPath(docId: string, attId: string) {
    const att = await this.prisma.documentAttachment.findUnique({
      where: { id: attId },
      select: {
        documentId: true,
        storedPath: true,
        filename: true,
        mimeType: true,
      },
    });
    if (!att || att.documentId !== docId) {
      throw new NotFoundException('Fayl topilmadi');
    }
    return {
      fullPath: path.join(this.attDir, att.storedPath),
      filename: att.filename,
      mimeType: att.mimeType,
    };
  }

  // OnlyOffice callback'idan kelgan tahrirlangan faylni saqlaydi.
  async saveOnlyOfficeEdit(docId: string, attId: string, buffer: Buffer) {
    const att = await this.prisma.documentAttachment.findUnique({
      where: { id: attId },
      select: {
        documentId: true,
        document: { select: { status: true } },
      },
    });
    if (!att || att.documentId !== docId) {
      throw new NotFoundException('Fayl topilmadi');
    }
    if (att.document && !this.isDocEditableStatus(att.document.status)) {
      throw new BadRequestException('Hujjat holati tahrirlashga ruxsat bermaydi');
    }
    await this.overwriteAttachmentFromBuffer(attId, buffer);
  }

  async downloadAttachment(userId: string, docId: string, attId: string) {
    const att = await this.prisma.documentAttachment.findUnique({
      where: { id: attId },
      include: { document: { select: { id: true, createdById: true } } },
    });
    if (!att || !att.document || att.documentId !== docId) {
      throw new NotFoundException('Fayl topilmadi');
    }
    await this.requireAccess(userId, att.document);
    return {
      fullPath: path.join(this.attDir, att.storedPath),
      filename: att.filename,
      mimeType: att.mimeType,
      sizeBytes: Number(att.sizeBytes),
    };
  }

  // Biriktirmani PDF ko'rinishida qaytaradi (online ko'rish uchun).
  // Agar fayl allaqachon PDF bo'lsa — o'zini beradi. Office (Word/Excel/
  // PowerPoint) bo'lsa — LibreOffice orqali PDF'ga aylantiradi va keshlaydi.
  async getAttachmentAsPdf(userId: string, docId: string, attId: string) {
    const att = await this.prisma.documentAttachment.findUnique({
      where: { id: attId },
      include: { document: { select: { id: true, createdById: true } } },
    });
    if (!att || !att.document || att.documentId !== docId) {
      throw new NotFoundException('Fayl topilmadi');
    }
    await this.requireAccess(userId, att.document);

    const srcPath = path.join(this.attDir, att.storedPath);
    const ext = path.extname(att.filename).toLowerCase();
    const pdfName = att.filename.replace(/\.[^.]+$/, '') + '.pdf';

    // Allaqachon PDF — to'g'ridan-to'g'ri beramiz.
    if (ext === '.pdf') {
      return { fullPath: srcPath, filename: att.filename };
    }

    // Kesh: <attId>.pdf. Manba fayldan eski bo'lsa — qayta yasaymiz.
    await fs.mkdir(this.pdfCacheDir, { recursive: true });
    const cachePath = path.join(this.pdfCacheDir, `${attId}.pdf`);
    try {
      const [cacheStat, srcStat] = await Promise.all([
        fs.stat(cachePath),
        fs.stat(srcPath),
      ]);
      if (cacheStat.mtimeMs >= srcStat.mtimeMs) {
        return { fullPath: cachePath, filename: pdfName };
      }
    } catch {
      /* kesh yo'q — quyida yasaymiz */
    }

    // LibreOffice orqali PDF yasab, to'g'ridan-to'g'ri kesh yo'liga yozamiz.
    await convertOfficeToPdf(srcPath, cachePath);
    return { fullPath: cachePath, filename: pdfName };
  }

  async deleteAttachment(userId: string, docId: string, attId: string) {
    const att = await this.prisma.documentAttachment.findUnique({
      where: { id: attId },
      include: { document: true },
    });
    if (!att || !att.document || att.documentId !== docId) {
      throw new NotFoundException('Fayl topilmadi');
    }
    // Faylni o'chirish: yaratuvchi yoki fayl yuklaydigan foydalanuvchi.
    // Admin esa — istalgan fayl va istalgan holatda (har ehtimolga qarshi).
    const adminDelete = await this.isAdmin(userId);
    if (!adminDelete && att.document.createdById !== userId && att.uploadedById !== userId) {
      throw new ForbiddenException("Fayl faqat yaratuvchi yoki fayl yuklaydigan foydalanuvchi tomonidan o'chirilib oladi");
    }
    if (!adminDelete && att.document.status !== 'draft') {
      throw new BadRequestException("Faqat qoralamadan o'chirish mumkin");
    }
    try {
      await fs.unlink(path.join(this.attDir, att.storedPath));
    } catch {}
    await this.prisma.documentAttachment.delete({ where: { id: attId } });
    return { ok: true };
  }

  // Qoralama holatida tasdiqlash zanjirini saqlash/yangilash.
  // - Faqat pending statusdagi approver-larni o'chiramiz (allaqachon harakat qilinganlarni saqlaymiz).
  // - Yangi ro'yxat tartibida 1, 2, 3, ... order bilan kiritamiz.
  // - Yaratuvchi ro'yxatga kira olmaydi.
  private async saveApproverChain(
    tx: Prisma.TransactionClient,
    docId: string,
    approverIds: string[],
    creatorId: string,
  ) {
    const cleanIds = Array.from(
      new Set((approverIds || []).filter((x) => x && x !== creatorId)),
    );
    if (cleanIds.length > 20) {
      throw new BadRequestException(
        "Tasdiqlash zanjirida 20 dan ortiq foydalanuvchi bo'lmasligi kerak",
      );
    }
    if (cleanIds.length > 0) {
      const users = await tx.user.findMany({
        where: { id: { in: cleanIds }, isActive: true },
        select: { id: true },
      });
      if (users.length !== cleanIds.length) {
        throw new BadRequestException(
          "Ba'zi tasdiqlovchilar topilmadi yoki bloklangan",
        );
      }
    }
    // Eski pending approver-larni o'chiramiz
    await tx.documentParticipant.deleteMany({
      where: {
        documentId: docId,
        role: ParticipantRole.approver,
        status: ParticipantStatus.pending,
      },
    });
    // Yangi zanjirni 1-tartibdan boshlab kiritamiz
    let order = 1;
    for (const uid of cleanIds) {
      const currentOrder = order++;
      await tx.documentParticipant.upsert({
        where: {
          documentId_userId_role: {
            documentId: docId,
            userId: uid,
            role: ParticipantRole.approver,
          },
        },
        create: {
          documentId: docId,
          userId: uid,
          role: ParticipantRole.approver,
          order: currentOrder,
          status: ParticipantStatus.pending,
        },
        update: {
          order: currentOrder,
          status: ParticipantStatus.pending,
          actedAt: null,
          rejectReason: null,
        },
      });
    }
  }

  // Approve/forward paytida qo'shimcha tasdiqlovchilarni tekshirib, toza ro'yxat qaytaradi.
  // - Bo'sh/null → []
  // - Yaratuvchi va requesterId ishtirok eta olmaydi
  // - Allaqachon zanjirda tasdiqlangan/rad etgan foydalanuvchilar takrorlanmasligi kerak
  // - excludeIds — qo'shimcha bilan birga keladigan foydalanuvchilar (forward'da toUserId)
  private async validateAdditionalApprovers(
    docId: string,
    rawIds: string[] | undefined,
    requesterId: string,
    excludeIds: string[] = [],
  ): Promise<string[]> {
    const ids = Array.from(
      new Set((rawIds || []).filter((x) => x && x !== requesterId)),
    );
    if (ids.length === 0) return [];
    if (ids.length > 20) {
      throw new BadRequestException(
        "20 dan ortiq qo'shimcha tasdiqlovchi qo'sha olmaysiz",
      );
    }
    // Hujjat yaratuvchisi va boshqa exclude qilinishi kerak bo'lganlar bilan dublikat bo'lmasin
    const doc = await this.prisma.document.findUnique({
      where: { id: docId },
      select: { createdById: true },
    });
    const exclude = new Set<string>([
      ...(doc ? [doc.createdById] : []),
      ...excludeIds.filter(Boolean),
    ]);
    for (const id of ids) {
      if (exclude.has(id)) {
        throw new BadRequestException(
          "Yaratuvchi yoki yo'naltirilayotgan shaxs qo'shimcha tasdiqlovchi sifatida kiritilmaydi",
        );
      }
    }
    // Foydalanuvchilarni tekshiramiz
    const users = await this.prisma.user.findMany({
      where: { id: { in: ids }, isActive: true },
      select: { id: true },
    });
    if (users.length !== ids.length) {
      throw new BadRequestException(
        "Ba'zi tasdiqlovchilar topilmadi yoki bloklangan",
      );
    }
    // Zanjirda allaqachon approved/rejected bo'lganlar — qaytadan kiritishga ruxsat bermaymiz
    const acted = await this.prisma.documentParticipant.findMany({
      where: {
        documentId: docId,
        userId: { in: ids },
        role: ParticipantRole.approver,
        status: { in: [ParticipantStatus.approved, ParticipantStatus.rejected] },
      },
      select: { userId: true },
    });
    if (acted.length > 0) {
      throw new BadRequestException(
        "Allaqachon zanjirda harakat qilgan foydalanuvchini qayta tasdiqlovchi sifatida qo'sha olmaysiz",
      );
    }
    return ids;
  }

  // Hujjatga kirish huquqi (yaratuvchi yoki ishtirokchi)
  private async requireAccess(userId: string, doc: { id: string; createdById: string }) {
    if (doc.createdById === userId) return;
    // Admin va konselyariya har qanday hujjatni ko'ra oladi
    if (await this.canSeeAllDocs(userId)) return;
    const p = await this.prisma.documentParticipant.findFirst({
      where: { documentId: doc.id, userId },
      select: { id: true },
    });
    if (!p) throw new ForbiddenException("Sizda hujjatni ko'rish huquqi yo'q");
  }

  // Admin/konselyariya barcha hujjatlarni ko'radi; oddiy foydalanuvchi — faqat o'ziniki
  private async canSeeAllDocs(userId: string): Promise<boolean> {
    const u = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { role: true },
    });
    return u?.role === 'admin' || u?.role === 'chancellery' || u?.role === 'buxgalter';
  }

  // Faqat admin — har qanday hujjat holatida fayllarni boshqarish (qo'shish,
  // o'chirish, almashtirish) huquqiga ega. "Har ehtimolga qarshi" imkon.
  private async isAdmin(userId: string): Promise<boolean> {
    const u = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { role: true },
    });
    return u?.role === 'admin';
  }

  // Ro'lga qarab ro'yxat filtri: admin/konselyariya — hammasi, oddiy user — o'zi ishtirok etganlari
  private async participantScope(userId: string): Promise<Prisma.DocumentWhereInput> {
    if (await this.canSeeAllDocs(userId)) return {};
    return {
      OR: [{ createdById: userId }, { participants: { some: { userId } } }],
    };
  }

  // QAT'IY ZANJIR KO'RINISHI (buyurtmachi talabi): zanjirda yuqoriroq navbatda
  // turgan tasdiqlovchiga (rais/direktorlar) hujjat quyi navbatdagilar
  // tasdiqlamaguncha KO'RINMAYDI. Hujjat foydalanuvchiga ko'rinadi, agar:
  //  - uni O'ZI yaratgan bo'lsa;
  //  - tasdiqlovchidan BOSHQA rol (ijrochi/target/kuzatuvchi) bilan ishtirok etsa;
  //  - tasdiqlovchi sifatida allaqachon QAROR qilgan (approved/rejected) bo'lsa;
  //  - yoki hozir aynan UNING navbati bo'lsa (eng kichik tartibli kutuvchi guruh).
  private isVisibleInMine(userId: string, doc: any): boolean {
    if (doc.createdById === userId) return true;
    const myParts = (doc.participants ?? []).filter(
      (p: any) => p.userId === userId,
    );
    if (myParts.length === 0) return false;
    // Tasdiqlovchidan boshqa ishtirok (ijrochi/target/kuzatuvchi) — doim ko'rinadi
    if (myParts.some((p: any) => p.role !== ParticipantRole.approver)) return true;
    const mine = myParts.find((p: any) => p.role === ParticipantRole.approver);
    if (!mine) return true;
    // Allaqachon qaror qilgan (tasdiqlagan/rad etgan) — tarix uchun ko'rinadi
    if (mine.status !== ParticipantStatus.pending) return true;
    // Kutayotgan tasdiqlovchi — endi o'z navbatini kutmasdan ko'rinadi.
    // (Rank ustuvorligidagi taqiq olib tashlandi: zanjirdagi istalgan kutayotgan
    // tasdiqlovchi hujjatni o'z ro'yxatida ko'radi va tasdiqlay oladi.)
    return true;
  }

  // Faqat hozir tasdiqlash navbatida turgan (eng kichik tartibli guruhdagi)
  // foydalanuvchi tasdiqlay oladi. QAT'IY RANK TARTIBI — navbatsiz tasdiqlash yo'q.
  private async requireActiveApprover(
    userId: string,
    id: string,
    urgent = false,
  ) {
    const doc = await this.prisma.document.findUnique({ where: { id } });
    if (!doc) throw new NotFoundException('Hujjat topilmadi');
    // Tasdiqlash STATUSGA bog'liq emas, lekin QAT'IY tartib (rink) bo'yicha boradi:
    // faqat navbatdagi (eng kichik tartibli) guruh yoki majburiy tasdiqlovchi amal
    // qiladi. Faqat yakunlangan (done/rejected) yoki yuborilmagan (draft) hujjatni to'smaymiz.
    //  - "in_review"   — tasdiqlash bosqichi;
    //  - "in_progress" — kanselyariya topshiriq kiritib Ijroga o'tkazgan, lekin
    //    tasdiqlovchilar hali kutayotgan bo'lishi mumkin — ular tasdiqlay olsin;
    //  - "overdue"     — muddati o'tган, lekin zanjir hali faol.
    //  - "podpisana"   — bosh direktorga imzoga yuborilgan, u imzolaydi.
    if (
      !['in_review', 'in_progress', 'overdue', 'podpisana'].includes(doc.status)
    ) {
      throw new BadRequestException("Hujjat tasdiqlash bosqichida emas");
    }
    const actor = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { login: true },
    });
    const isLeader = actor?.login === 'avazbek';

    // ── RAHBAR (avazbek) uchun qoida ─────────────────────────────────────
    if (isLeader) {
      // Rank ustuvorligidagi taqiq olib tashlandi: rahbar (avazbek) istalgan
      // vaqtda tasdiqlay oladi — quyi xodimlar tasdiqlashini kutishi SHART emas.
      // "Zudlik bilan tasdiqlash" (urgent) tugmasi esa qolgan tasdiqlovchilarni
      // umuman kutmasdan hujjatni darhol YAKUNLAYDI (approve ichidagi finalizeNow).
      return doc;
    }

    // Rahbar bo'lmaganlar "urgent" ni ishlata olmaydi.
    if (urgent) {
      throw new ForbiddenException(
        "Zudlik bilan tasdiqlash faqat rahbar (bosh direktor) uchun ruxsat etilgan",
      );
    }

    // RANK USTUVORLIGIDAGI NAVBAT TAQIQI OLIB TASHLANDI (buyurtmachi talabi):
    // zanjirdagi istalgan kutayotgan (pending) tasdiqlovchi o'z navbatini
    // kutmasdan tasdiqlay oladi. Darajasi baland xodim darajasi past xodimni
    // kutishi shart emas.
    if (doc.currentHolderId === userId) return doc;
    if (await this.isPendingApprover(userId, id)) return doc;
    throw new ForbiddenException(
      "Siz bu hujjatning kutayotgan tasdiqlovchisi emassiz (yoki allaqachon tasdiqlagansiz)",
    );
  }

  // Foydalanuvchi shu hujjatda hali kutayotgan (pending) tasdiqlovchimi?
  // Rank/navbat tartibidan qat'i nazar — istalgan kutayotgan tasdiqlovchi
  // tasdiqlay oladi.
  private async isPendingApprover(
    userId: string,
    docId: string,
  ): Promise<boolean> {
    const count = await this.prisma.documentParticipant.count({
      where: {
        documentId: docId,
        userId,
        role: ParticipantRole.approver,
        status: ParticipantStatus.pending,
      },
    });
    return count > 0;
  }

  private async shouldNotify(userId: string): Promise<boolean> {
    const u = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { notifyEdo: true, isActive: true },
    });
    return !!u && u.isActive && u.notifyEdo;
  }

  private async notifyApprover(
    approverId: string,
    actorId: string,
    docId: string,
    number: string,
    subject: string,
  ) {
    if (!(await this.shouldNotify(approverId))) return;
    try {
      const link = `/edo/documents/${docId}`;
      const result = await this.messages.send(actorId, {
        recipientIds: [approverId],
        subject: `[EDO ${number}] ${subject}`,
        body: `Sizga tasdiqlash uchun hujjat keldi.\n\nMavzu: ${subject}\nRaqam: ${number}\n\nHujjat sahifasi: ${link}`,
        importance: 'important',
      });
      this.gateway.notifyNewMessage([approverId], result);

      // Tashqi kanallar: Telegram bot + SMS (ulangan/yoqilgan bo'lsa)
      const serverUrl = this.config.get<string>('SERVER_URL') || 'https://edo.asaka-motors.uz';
      const fullLink = `${serverUrl}${link}`;
      await this.notifications.notifyUser(approverId, {
        telegram:
          `\ud83d\udcc4 <b>Yangi hujjat — tasdiqlash</b>\n\n` +
          `Mavzu: ${subject}\nRaqam: ${number}\n\n` +
          `<a href="${fullLink}">Hujjatni ochish</a>`,
        sms: `EDO: yangi hujjat tasdiqlash uchun keldi. Raqam ${number}. ${serverUrl}`,
      });
    } catch (e) {
      // Pochta yuborilmasa ham hujjat oqimi davom etadi
      // eslint-disable-next-line no-console
      console.error('[EDO] approver notify failed:', e);
    }
  }

  private async notifyCreator(
    creatorId: string,
    actorId: string,
    docId: string,
    number: string,
    subject: string,
    action: 'rejected' | 'completed',
    reason?: string,
  ) {
    if (!(await this.shouldNotify(creatorId))) return;
    try {
      const link = `/edo/documents/${docId}`;
      const verb = action === 'rejected' ? 'rad etildi' : 'imzo zanjiri tugadi';
      const body =
        `Hujjatingiz holati: ${verb}\n\n` +
        `Mavzu: ${subject}\nRaqam: ${number}\n` +
        (reason ? `\nSabab: ${reason}\n` : '') +
        `\nHujjat sahifasi: ${link}`;
      const result = await this.messages.send(actorId, {
        recipientIds: [creatorId],
        subject: `[EDO ${number}] ${subject}`,
        body,
        importance: action === 'rejected' ? 'important' : 'normal',
      });
      this.gateway.notifyNewMessage([creatorId], result);
    } catch (e) {
      // eslint-disable-next-line no-console
      console.error('[EDO] creator notify failed:', e);
    }
  }

  /**
   * Ichki "xizmat xati" avtomatik zanjiri (mirzaxid) tugagach, barcha
   * kanselyariya rolidagi xodimlarni xabardor qiladi. Ular ijrochi
   * biriktirib, rezolyutsiya yozib xabar yubora oladi.
   */
  private async notifyChancelleryForResolution(
    actorId: string,
    docId: string,
    number: string,
    subject: string,
  ) {
    try {
      const staff = await this.prisma.user.findMany({
        where: { role: 'chancellery', isActive: true },
        select: { id: true },
      });
      const recipientIds = staff.map((u) => u.id).filter((rid) => rid !== actorId);
      if (recipientIds.length === 0) return;
      const link = `/edo/documents/${docId}`;
      const result = await this.messages.send(actorId, {
        recipientIds,
        subject: `[EDO ${number}] Ijro uchun: ${subject}`,
        body:
          `Xizmat xati imzo zanjiri yakunlandi. Ijrochi biriktiring.\n\n` +
          `Mavzu: ${subject}\nRaqam: ${number}\n\n` +
          `Hujjat sahifasi: ${link}`,
        importance: 'important',
      });
      this.gateway.notifyNewMessage(recipientIds, result);
    } catch (e) {
      // eslint-disable-next-line no-console
      console.error('[EDO] chancellery notify failed:', e);
    }
  }

  /**
   * RANK zanjiri uchun tartib (order) hisoblaydi. Tasdiqlovchilar lavozim
   * rankiga qarab guruhlanadi: KATTA rank soni (kichik vakolat) — birinchi guruh
   * (order 1), keyin kamayib boradi. Bir xil rankdagilar bitta guruhda (parallel).
   * Rahbar (avazbek) — doim eng oxirgi ALOHIDA guruh. Ranki belgilanmagan
   * xodimlar 100 deb qaraladi.
   */
  private async buildRankOrders(chain: string[]): Promise<{
    orderByUser: Map<string, number>;
    firstGroupIds: string[];
    leaderId: string | null;
  }> {
    const users = await this.prisma.user.findMany({
      where: { id: { in: chain } },
      select: { id: true, login: true, position: { select: { rank: true } } },
    });
    const rankById = new Map<string, number>();
    let leaderId: string | null = null;
    for (const u of users) {
      if (u.login === 'avazbek') leaderId = u.id;
      rankById.set(u.id, u.position?.rank ?? 100);
    }
    // Rahbar (avazbek) — boshqalardan ajratamiz, oxirgi guruhга qo'yamiz.
    const others = chain.filter((id) => id !== leaderId);
    // Rank bo'yicha kamayuvchi tartib: katta son (kichik vakolat) birinchi.
    const distinctRanks = [
      ...new Set(others.map((id) => rankById.get(id) ?? 100)),
    ].sort((a, b) => b - a);

    const orderByUser = new Map<string, number>();
    distinctRanks.forEach((rank, idx) => {
      const ord = idx + 1;
      for (const id of others) {
        if ((rankById.get(id) ?? 100) === rank) orderByUser.set(id, ord);
      }
    });
    if (leaderId) {
      orderByUser.set(leaderId, distinctRanks.length + 1); // eng oxirgi guruh
    }

    const minOrder =
      orderByUser.size > 0 ? Math.min(...orderByUser.values()) : 1;
    const firstGroupIds = [...orderByUser.entries()]
      .filter(([, o]) => o === minOrder)
      .map(([id]) => id);
    return { orderByUser, firstGroupIds, leaderId };
  }

  // Berilgan foydalanuvchilar guruhida rahbar (avazbek) bormi?
  private async groupHasLeader(userIds: string[]): Promise<boolean> {
    if (userIds.length === 0) return false;
    const leader = await this.prisma.user.findFirst({
      where: { id: { in: userIds }, login: 'avazbek' },
      select: { id: true },
    });
    return !!leader;
  }

  /**
   * 2-punkt (zaxira): barcha oddiy tasdiqlovchilar tasdiqlab, navbat RAHBARGA
   * (avazbek) yetganda — kanselyariya xodimlarini "hujjat tasdiqlandi,
   * raxbariyatga yuboring" deb hujjat linki bilan ogohlantiradi.
   */
  private async notifyChancelleryReadyForLeader(
    actorId: string,
    docId: string,
    number: string,
    subject: string,
  ) {
    try {
      const staff = await this.prisma.user.findMany({
        where: { role: 'chancellery', isActive: true },
        select: { id: true },
      });
      const recipientIds = staff.map((u) => u.id).filter((rid) => rid !== actorId);
      if (recipientIds.length === 0) return;
      const link = `/edo/documents/${docId}`;
      const result = await this.messages.send(actorId, {
        recipientIds,
        subject: `[EDO ${number}] Tasdiqlandi — raxbariyatga yuboring: ${subject}`,
        body:
          `Barcha tasdiqlovchilar hujjatni tasdiqladi. Endi raxbariyatga (imzoga) yuborilishi kerak.\n\n` +
          `Mavzu: ${subject}\nRaqam: ${number}\n\n` +
          `Hujjat sahifasi: ${link}`,
        importance: 'important',
      });
      this.gateway.notifyNewMessage(recipientIds, result);
    } catch (e) {
      // eslint-disable-next-line no-console
      console.error('[EDO] chancellery ready-for-leader notify failed:', e);
    }
  }

  private async notifyExecutor(
    executorId: string,
    actorId: string,
    docId: string,
    number: string,
    subject: string,
    resolutionText: string,
  ) {
    if (executorId === actorId) return;
    if (!(await this.shouldNotify(executorId))) return;
    try {
      const link = `/edo/documents/${docId}`;
      const result = await this.messages.send(actorId, {
        recipientIds: [executorId],
        subject: `[EDO ${number}] Topshiriq: ${subject}`,
        body:
          `Sizga yangi topshiriq biriktirildi.\n\n` +
          `Mavzu: ${subject}\nRaqam: ${number}\n\n` +
          `Rezolyutsiya:\n${resolutionText}\n\n` +
          `Hujjat sahifasi: ${link}`,
        importance: 'important',
      });
      this.gateway.notifyNewMessage([executorId], result);
    } catch (e) {
      // eslint-disable-next-line no-console
      console.error('[EDO] executor notify failed:', e);
    }
  }

  private async notifyTaskDone(
    recipientId: string,
    actorId: string,
    docId: string,
    number: string,
    subject: string,
    note?: string,
  ) {
    if (recipientId === actorId) return;
    if (!(await this.shouldNotify(recipientId))) return;
    try {
      const link = `/edo/documents/${docId}`;
      const result = await this.messages.send(actorId, {
        recipientIds: [recipientId],
        subject: `[EDO ${number}] Topshiriq bajarildi: ${subject}`,
        body:
          `Topshiriq bajarildi.\n\n` +
          `Mavzu: ${subject}\nRaqam: ${number}\n` +
          (note ? `\nIzoh: ${note}\n` : '') +
          `\nHujjat sahifasi: ${link}`,
        importance: 'normal',
      });
      this.gateway.notifyNewMessage([recipientId], result);
    } catch (e) {
      // eslint-disable-next-line no-console
      console.error('[EDO] task-done notify failed:', e);
    }
  }

  /**
   * Hujjat muddatini uzaytirish
   * - Overdue statusni o'chirish (agar overdue bo'lsa)
   * - Deadline yangilash
   * - Approval chain davom etish
   * - Audit log yozish
   */
  async extendDeadline(userId: string, id: string, dto: { newDeadline: string; reason?: string }) {
    const doc = await this.prisma.document.findUnique({
      where: { id },
      select: {
        id: true,
        deadline: true,
        status: true,
        createdById: true,
        currentHolderId: true,
      },
    });

    if (!doc) throw new NotFoundException('Hujjat topilmadi');

    // Muddatni uzaytirish imkoni: yaratuvchi yoki rahbar
    const isCreator = doc.createdById === userId;
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { role: true },
    });
    const canManageAll = user?.role === 'admin' || user?.role === 'chancellery' || user?.role === 'buxgalter';

    if (!isCreator && !canManageAll) {
      throw new ForbiddenException('Faqat yaratuvchi yoki rahbar muddatni uzayta oladi');
    }

    const newDeadline = new Date(dto.newDeadline);
    const now = new Date();

    if (newDeadline < now) {
      throw new BadRequestException('Yangi muddati hozirgi vaqtdan keyin bo\'lishi shart');
    }

    // Muddatni yangilash va overdue statusini o'chirish
    await this.prisma.$transaction(async (tx) => {
      // Status overdue bo'lsa → in_review ga qaytarish
      const newStatus = doc.status === 'overdue' ? DocumentStatus.in_review : doc.status;

      await tx.document.update({
        where: { id },
        data: {
          deadline: newDeadline,
          status: newStatus,
          isOverdueApprovalRequired: false,
        },
      });

      // Komment qo'shamiz
      await tx.documentComment.create({
        data: {
          documentId: id,
          authorId: userId,
          text: `[Muddat uzaytirildi]\nYangi muddat: ${newDeadline.toLocaleString('uz-UZ')}\n${dto.reason ? `Sabab: ${dto.reason}` : ''}`,
        },
      });

      // Audit log
      await tx.documentAuditLog.create({
        data: {
          documentId: id,
          actorId: userId,
          action: 'extended_deadline',
          payload: { newDeadline, reason: dto.reason } as any,
        },
      });
    });

    return this.findOne(userId, id);
  }

  /**
   * Muddati o'tgan hujjatni director tasdiq berish
   * - Hujjat status: overdue → in_review
   * - Director ruxsatini qayd etish
   * - Normal tasdiqlash zanjirini davom ettirish
   */
  async approveOverdueDocument(userId: string, id: string, dto: { pin: string; notes?: string }) {
    await this.users.verifyApprovalPin(userId, dto.pin);

    const doc = await this.prisma.document.findUnique({
      where: { id },
      select: {
        id: true,
        status: true,
        deadline: true,
        isOverdueApprovalRequired: true,
        createdById: true,
      },
    });

    if (!doc) throw new NotFoundException('Hujjat topilmadi');
    if (!doc.isOverdueApprovalRequired) {
      throw new BadRequestException('Bu hujjat muddati o\'tgan emas yoki allaqachon tasdiqlanib ketgan');
    }

    // Director tasdiqini qayd etib, status'ni in_review ga qaytaramiz
    await this.prisma.$transaction(async (tx) => {
      await tx.document.update({
        where: { id },
        data: {
          status: DocumentStatus.in_review,
          isOverdueApprovalRequired: false,
          overdueApprovedById: userId,
          overdueApprovedAt: new Date(),
        },
      });

      // Komment qo'shamiz
      await tx.documentComment.create({
        data: {
          documentId: id,
          authorId: userId,
          text: `[Director tasdiq - Muddati o'tgan] ${dto.notes || 'Ruxsat berildi'}`,
        },
      });

      // Audit log
      await tx.documentAuditLog.create({
        data: {
          documentId: id,
          actorId: userId,
          action: 'approved_overdue',
          payload: { notes: dto.notes } as any,
        },
      });
    });

    // Kommentda director qabuli qayd bo'lgan, alohida xabar jo'natmiz
    // (Overdue tasdiq — normal notifikatsiya emas, ko'rib chiquvchilar davom ettirsa o'zini biladi)

    return this.findOne(userId, id);
  }

  private serialize(d: any) {
    return d;
  }

  // ── QR TASDIQQA ──────────────────────────────────────────────────

  async approveDocumentWithQr(
    userId: string,
    documentId: string,
    participantId: string,
    qrCode: string,
  ) {
    // Ishtirok etayotgan participant tekshiring
    const participant = await this.prisma.documentParticipant.findUnique({
      where: { id: participantId },
    });

    if (!participant || participant.userId !== userId) {
      throw new ForbiddenException('Sizga bu hujjatni tasdiqlash huquqi yo\'q');
    }

    if (participant.documentId !== documentId) {
      throw new BadRequestException('Hujjat topilmadi');
    }

    return this.qrApproval.approveDocumentWithQr(documentId, participantId, qrCode);
  }

  async rejectDocumentWithQr(
    userId: string,
    documentId: string,
    participantId: string,
    qrCode: string,
    reason: string,
  ) {
    // Ishtirok etayotgan participant tekshiring
    const participant = await this.prisma.documentParticipant.findUnique({
      where: { id: participantId },
    });

    if (!participant || participant.userId !== userId) {
      throw new ForbiddenException('Sizga bu hujjatni rad etish huquqi yo\'q');
    }

    if (participant.documentId !== documentId) {
      throw new BadRequestException('Hujjat topilmadi');
    }

    return this.qrApproval.rejectDocumentWithQr(documentId, participantId, qrCode, reason);
  }
}

import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional
} from '@nestjs/common';
import { Prisma } from '@green-community/database';
import type { AuthUser } from '@green-community/types';
import { NotificationsService } from '../notifications/notifications.service';
import { notifyPengurusAdminChange, withAdminMark } from '../common/admin-ubah-data';
import { PrismaService } from '../prisma/prisma.service';
import type { CorrectProcessingRecordDto } from './dto/correct-processing-record.dto';
import type { CreateProcessingRecordDto } from './dto/create-processing-record.dto';
import type { CreateProcessingTypeDto } from './dto/create-processing-type.dto';
import type { QueryProcessingRecordsDto } from './dto/query-processing.dto';
import type { UpdateProcessingTypeDto } from './dto/update-processing-type.dto';
import { ilikeEquals } from '../common/teks-like';

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MONTH_RE = /^(\d{4})-(0[1-9]|1[0-2])$/;
const DUPLICATE_TYPE_MESSAGE = 'Jenis ini sudah ada';

export function wibDateKey(date: Date): string {
  return date.toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' });
}

function parseDateStr(raw: string, label: string): string {
  const m = DATE_RE.exec((raw ?? '').trim());
  if (!m) throw new BadRequestException(`${label} harus berformat YYYY-MM-DD`);
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const check = new Date(Date.UTC(y, mo - 1, d));
  if (check.getUTCFullYear() !== y || check.getUTCMonth() + 1 !== mo || check.getUTCDate() !== d) {
    throw new BadRequestException(`${label} bukan tanggal kalender yang sah`);
  }
  return `${m[1]}-${m[2]}-${m[3]}`;
}

function dateOnlyUtc(dateStr: string): Date {
  return new Date(`${dateStr}T00:00:00.000Z`);
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/** Tanggal kalender satu tahun sebelum `dateStr` (YYYY-MM-DD), dihitung dengan aritmetika UTC murni. */
function oneYearBefore(dateStr: string): string {
  const d = dateOnlyUtc(dateStr);
  d.setUTCFullYear(d.getUTCFullYear() - 1);
  return d.toISOString().slice(0, 10);
}

type RecordRow = Prisma.ProcessingRecordGetPayload<{
  include: {
    type: { select: { name: true; unit: true } };
    recordedByMembership: { select: { id: true; memberCode: true; user: { select: { name: true } } } };
    productLinks: { select: { productId: true; usedKg: true } };
  };
}>;

const RECORD_INCLUDE = {
  type: { select: { name: true, unit: true } },
  recordedByMembership: { select: { id: true, memberCode: true, user: { select: { name: true } } } },
  // Terbaru dulu: `productId` respons = produk terakhir yang memakai catatan.
  productLinks: { select: { productId: true, usedKg: true }, orderBy: { createdAt: 'desc' } }
} satisfies Prisma.ProcessingRecordInclude;

/** Petugas hanya boleh mengoreksi catatan sendiri paling lama 1 hari sejak dibuat (keputusan pemilik 12 Des No. 9). */
export const PETUGAS_CORRECTION_WINDOW_MS = 24 * 3_600_000;
const DAY_MS = 24 * 3_600_000;

/**
 * Catat hasil olahan (HANDOFF 09 bagian 12). Jenis olahan dikelola Pengurus; Petugas dan Pengurus mencatat hasil produksi.
 * Rute bertenant: akses peran dijaga `KomunitasRoleGuard`; service menegakkan kepemilikan komunitas dan batas "milik sendiri".
 */
@Injectable()
export class ProcessingService {
  private readonly logger = new Logger(ProcessingService.name);

  constructor(
    private readonly prisma: PrismaService,
    // Pengurus tahap 6: notifikasi ke Petugas pencatat bila catatannya dikoreksi/dihapus orang lain. Opsional untuk pemakai lama.
    @Optional() @Inject(NotificationsService) private readonly notifications?: Pick<NotificationsService, 'notify'>
  ) {}

  /** Setelah commit; kegagalan notifikasi hanya dicatat. */
  private async notifyRecorder(userId: string, actorId: string, title: string, body: string, metadata: Record<string, unknown>) {
    if (!this.notifications || userId === actorId) return;
    try {
      await this.notifications.notify(userId, 'SYSTEM', title, body, metadata);
    } catch (err) {
      this.logger.error(`Gagal mengirim notifikasi olahan: ${(err as Error).message}`);
    }
  }

  private async assertKomunitas(komunitasId: string) {
    const k = await this.prisma.komunitas.findUnique({ where: { id: komunitasId }, select: { id: true, deletedAt: true } });
    if (!k || k.deletedAt) throw new NotFoundException('Komunitas tidak ditemukan');
  }

  private isPengurusHere(user: AuthUser, komunitasId: string): boolean {
    return !!user.globalRole || user.memberships.some((m) => m.komunitasId === komunitasId && m.role === 'PENGURUS');
  }

  private presentRecord(r: RecordRow) {
    const usedCents = r.productLinks.reduce((sum, l) => sum + Math.round(Number(l.usedKg) * 100), 0);
    const quantityCents = Math.round(Number(r.quantityKg) * 100);
    return {
      id: r.id,
      typeId: r.typeId,
      typeName: r.type.name,
      unit: r.type.unit,
      quantityKg: Number(r.quantityKg),
      recordedOn: r.recordedOn.toISOString().slice(0, 10),
      note: r.note,
      createdAt: r.createdAt.toISOString(),
      // Pengurus tahap 6-7: waktu koreksi terakhir (null = belum pernah dikoreksi) dan produk Pasar yang memakai catatan ini (null = belum).
      correctedAt: r.correctedAt ? r.correctedAt.toISOString() : null,
      productId: r.productLinks[0]?.productId ?? null,
      // Sisa kg (tahap 6-7): usedKg = total yang dipakai produk Pasar; sisaKg = quantityKg - usedKg.
      usedKg: usedCents / 100,
      sisaKg: Math.max(0, quantityCents - usedCents) / 100,
      createdBy: {
        membershipId: r.recordedByMembership.id,
        name: r.recordedByMembership.user.name,
        memberCode: r.recordedByMembership.memberCode
      }
    };
  }

  // ---------- Jenis olahan ----------

  async listTypes(komunitasId: string, query: { active?: boolean }) {
    await this.assertKomunitas(komunitasId);
    const rows = await this.prisma.processingType.findMany({
      where: { komunitasId, ...(query.active === undefined ? {} : { active: query.active }) },
      orderBy: { name: 'asc' },
      select: { id: true, name: true, unit: true, active: true }
    });
    return rows;
  }

  private async assertNameFree(komunitasId: string, name: string, exceptId?: string) {
    const dup = await this.prisma.processingType.findFirst({
      where: { komunitasId, name: ilikeEquals(name), ...(exceptId ? { id: { not: exceptId } } : {}) },
      select: { id: true }
    });
    if (dup) throw new ConflictException(DUPLICATE_TYPE_MESSAGE);
  }

  async createType(komunitasId: string, dto: CreateProcessingTypeDto, actor: AuthUser) {
    await this.assertKomunitas(komunitasId);
    const name = (dto.name ?? '').trim();
    if (!name) throw new BadRequestException('Nama jenis wajib diisi');
    await this.assertNameFree(komunitasId, name);
    try {
      return await this.prisma.$transaction(async (tx) => {
        const row = await tx.processingType.create({
          data: { komunitasId, name },
          select: { id: true, name: true, unit: true, active: true }
        });
        await tx.auditLog.create({
          data: {
            actorId: actor.id,
            action: 'PROCESSING_TYPE_CREATED',
            entityType: 'ProcessingType',
            entityId: row.id,
            komunitasId,
            diff: { name: row.name, unit: row.unit }
          }
        });
        return row;
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new ConflictException(DUPLICATE_TYPE_MESSAGE);
      }
      throw error;
    }
  }

  async updateType(komunitasId: string, id: string, dto: UpdateProcessingTypeDto, actor: AuthUser) {
    const existing = await this.prisma.processingType.findFirst({ where: { id, komunitasId } });
    if (!existing) throw new NotFoundException('Jenis olahan tidak ditemukan');
    const name = dto.name === undefined ? undefined : dto.name.trim();
    if (name !== undefined && !name) throw new BadRequestException('Nama jenis wajib diisi');
    const nameChanged = name !== undefined && name !== existing.name;
    const activeChanged = dto.active !== undefined && dto.active !== existing.active;
    if (nameChanged) await this.assertNameFree(komunitasId, name as string, id);
    if (!nameChanged && !activeChanged) {
      return { id: existing.id, name: existing.name, unit: existing.unit, active: existing.active };
    }
    try {
      return await this.prisma.$transaction(async (tx) => {
        const row = await tx.processingType.update({
          where: { id },
          data: { ...(nameChanged ? { name } : {}), ...(activeChanged ? { active: dto.active } : {}) },
          select: { id: true, name: true, unit: true, active: true }
        });
        await tx.auditLog.create({
          data: {
            actorId: actor.id,
            action: 'PROCESSING_TYPE_UPDATED',
            entityType: 'ProcessingType',
            entityId: id,
            komunitasId,
            diff: {
              ...(nameChanged ? { name: { from: existing.name, to: row.name } } : {}),
              ...(activeChanged ? { active: { from: existing.active, to: row.active } } : {})
            }
          }
        });
        return row;
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new ConflictException(DUPLICATE_TYPE_MESSAGE);
      }
      throw error;
    }
  }

  // ---------- Catatan hasil olahan ----------

  async createRecord(komunitasId: string, dto: CreateProcessingRecordDto, actor: AuthUser) {
    // Pencatat = keanggotaan Petugas/Pengurus milik pemanggil di komunitas ini (Petugas didahulukan, pola setoran).
    const staff = actor.memberships.filter((m) => m.komunitasId === komunitasId && (m.role === 'PETUGAS' || m.role === 'PENGURUS'));
    const recorder = staff.find((m) => m.role === 'PETUGAS') ?? staff.find((m) => m.role === 'PENGURUS');
    if (!recorder) {
      throw new ForbiddenException('Hanya Petugas atau Pengurus komunitas ini yang dapat mencatat hasil olahan');
    }

    if (dto.clientRequestId) {
      const replay = await this.findByClientRequestId(komunitasId, dto.clientRequestId);
      if (replay) return replay;
    }

    const quantity = Number(dto.quantityKg);
    if (!Number.isFinite(quantity) || quantity <= 0) throw new BadRequestException('Jumlah harus lebih dari 0');
    if (Math.abs(quantity * 100 - Math.round(quantity * 100)) > 1e-6) {
      throw new BadRequestException('Jumlah maksimal 2 angka desimal');
    }
    if (quantity > 100000) throw new BadRequestException('Jumlah melebihi batas wajar (maksimal 100.000 kg)');

    const recordedOn = parseDateStr(dto.recordedOn, 'Tanggal produksi');
    const today = wibDateKey(new Date());
    if (recordedOn > today) throw new BadRequestException('Tanggal produksi tidak boleh di masa depan');
    if (recordedOn < oneYearBefore(today)) throw new BadRequestException('Tanggal produksi tidak boleh lebih dari 1 tahun ke belakang');

    const type = await this.prisma.processingType.findFirst({ where: { id: dto.typeId, komunitasId } });
    if (!type) throw new BadRequestException('Jenis olahan tidak ditemukan di komunitas ini');
    if (!type.active) throw new BadRequestException('Jenis olahan ini sudah tidak aktif');

    try {
      const created = await this.prisma.processingRecord.create({
        data: {
          komunitasId,
          typeId: type.id,
          quantityKg: quantity,
          recordedOn: dateOnlyUtc(recordedOn),
          note: dto.note?.trim() ? dto.note.trim() : null,
          recordedByMembershipId: recorder.membershipId,
          createdById: actor.id,
          clientRequestId: dto.clientRequestId ?? null
        },
        include: RECORD_INCLUDE
      });
      return this.presentRecord(created);
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002' && dto.clientRequestId) {
        const replay = await this.findByClientRequestId(komunitasId, dto.clientRequestId);
        if (replay) return replay;
      }
      throw error;
    }
  }

  private async findByClientRequestId(komunitasId: string, clientRequestId: string) {
    const row = await this.prisma.processingRecord.findUnique({
      where: { komunitasId_clientRequestId: { komunitasId, clientRequestId } },
      include: RECORD_INCLUDE
    });
    return row ? this.presentRecord(row) : null;
  }

  async listRecords(komunitasId: string, query: QueryProcessingRecordsDto, actor: AuthUser) {
    await this.assertKomunitas(komunitasId);
    const from = query.from ? parseDateStr(query.from, 'Tanggal awal') : null;
    const to = query.to ? parseDateStr(query.to, 'Tanggal akhir') : null;
    if (from && to && from > to) throw new BadRequestException('Tanggal awal tidak boleh melewati tanggal akhir');
    const page = query.page && query.page > 0 ? query.page : 1;
    const pageSize = query.pageSize && query.pageSize > 0 ? Math.min(query.pageSize, 100) : 20;

    const where: Prisma.ProcessingRecordWhereInput = {
      komunitasId,
      deletedAt: null,
      ...(query.typeId ? { typeId: query.typeId } : {}),
      ...(from || to ? { recordedOn: { ...(from ? { gte: dateOnlyUtc(from) } : {}), ...(to ? { lte: dateOnlyUtc(to) } : {}) } } : {}),
      // Petugas (bukan Pengurus/admin) hanya melihat catatan miliknya sendiri.
      ...(this.isPengurusHere(actor, komunitasId) ? {} : { createdById: actor.id })
    };
    const [total, rows] = await Promise.all([
      this.prisma.processingRecord.count({ where }),
      this.prisma.processingRecord.findMany({
        where,
        include: RECORD_INCLUDE,
        orderBy: [{ recordedOn: 'desc' }, { createdAt: 'desc' }],
        skip: (page - 1) * pageSize,
        take: pageSize
      })
    ]);
    return { items: rows.map((r) => this.presentRecord(r)), total, page, pageSize };
  }

  async summary(komunitasId: string, query: { month?: string; granularity?: 'hari' | 'minggu' | 'bulan' }) {
    await this.assertKomunitas(komunitasId);
    const month = query.month ?? wibDateKey(new Date()).slice(0, 7);
    const m = MONTH_RE.exec(month);
    if (!m) throw new BadRequestException('Bulan harus berformat YYYY-MM');
    const granularity = query.granularity ?? 'hari';
    if (!['hari', 'minggu', 'bulan'].includes(granularity)) throw new BadRequestException('Rincian harus hari, minggu, atau bulan');
    const year = Number(m[1]);
    const mon = Number(m[2]);
    const start = new Date(Date.UTC(year, mon - 1, 1));
    const end = new Date(Date.UTC(year, mon, 0));

    const [types, groups] = await Promise.all([
      this.prisma.processingType.findMany({
        where: { komunitasId },
        orderBy: { name: 'asc' },
        select: { id: true, name: true, active: true }
      }),
      this.prisma.processingRecord.groupBy({
        by: ['typeId'],
        where: { komunitasId, deletedAt: null, recordedOn: { gte: start, lte: end } },
        _sum: { quantityKg: true },
        _count: { _all: true }
      })
    ]);
    const byType = new Map(groups.map((g) => [g.typeId, g]));
    // Semua jenis aktif tampil (0 bila belum ada hasil); jenis nonaktif hanya bila punya catatan di bulan itu.
    const perType = types
      .filter((t) => t.active || byType.has(t.id))
      .map((t) => {
        const g = byType.get(t.id);
        return { typeId: t.id, name: t.name, totalKg: round2(Number(g?._sum.quantityKg ?? 0)), count: g?._count._all ?? 0 };
      });
    return {
      month,
      activeTypeCount: types.filter((t) => t.active).length,
      totalKg: round2(perType.reduce((sum, t) => sum + t.totalKg, 0)),
      perType,
      granularity,
      series: await this.buildSeries(komunitasId, granularity, year, mon)
    };
  }

  /**
   * Deret grafik per rincian. `hari`: satu titik per tanggal bulan itu. `minggu`: minggu Senin-Minggu yang menyentuh bulan itu, dipotong
   * batas bulan (jumlah deret = total bulan). `bulan`: 12 bulan berakhir di bulan yang diminta (jumlah deret bukan total bulan). Titik
   * kosong tetap ada (0) supaya grafik tidak bolong.
   */
  private async buildSeries(komunitasId: string, granularity: 'hari' | 'minggu' | 'bulan', year: number, mon: number) {
    const key = (d: Date) => d.toISOString().slice(0, 10);
    const monthStart = new Date(Date.UTC(year, mon - 1, 1));
    const monthEnd = new Date(Date.UTC(year, mon, 0));
    const buckets: { start: Date; end: Date }[] = [];
    if (granularity === 'hari') {
      for (let d = new Date(monthStart); d <= monthEnd; d = new Date(d.getTime() + DAY_MS)) buckets.push({ start: d, end: d });
    } else if (granularity === 'minggu') {
      // Senin sebelum/pada tanggal 1 sebagai awal minggu pertama.
      const dow = (monthStart.getUTCDay() + 6) % 7;
      for (let ws = new Date(monthStart.getTime() - dow * DAY_MS); ws <= monthEnd; ws = new Date(ws.getTime() + 7 * DAY_MS)) {
        const we = new Date(ws.getTime() + 6 * DAY_MS);
        buckets.push({ start: ws < monthStart ? monthStart : ws, end: we > monthEnd ? monthEnd : we });
      }
    } else {
      for (let i = 11; i >= 0; i -= 1) {
        buckets.push({ start: new Date(Date.UTC(year, mon - 1 - i, 1)), end: new Date(Date.UTC(year, mon - i, 0)) });
      }
    }
    const rangeStart = buckets[0].start;
    const rangeEnd = buckets[buckets.length - 1].end;
    const rows = await this.prisma.processingRecord.findMany({
      where: { komunitasId, deletedAt: null, recordedOn: { gte: rangeStart, lte: rangeEnd } },
      select: { recordedOn: true, typeId: true, quantityKg: true }
    });
    return buckets.map((b) => {
      const inBucket = rows.filter((r) => r.recordedOn >= b.start && r.recordedOn <= b.end);
      const per = new Map<string, number>();
      for (const r of inBucket) per.set(r.typeId, (per.get(r.typeId) ?? 0) + Number(r.quantityKg));
      return {
        start: key(b.start),
        end: key(b.end),
        totalKg: round2([...per.values()].reduce((a, v) => a + v, 0)),
        perType: [...per.entries()].map(([typeId, kg]) => ({ typeId, totalKg: round2(kg) }))
      };
    });
  }

  // ---------- Koreksi, riwayat, dan hapus (Pengurus tahap 6) ----------

  private snapshot(r: {
    typeId: string;
    type?: { name: string } | null;
    quantityKg: Prisma.Decimal | number;
    recordedOn: Date;
    note: string | null;
  }) {
    return {
      typeId: r.typeId,
      typeName: r.type?.name ?? null,
      quantityKg: Number(r.quantityKg),
      recordedOn: r.recordedOn.toISOString().slice(0, 10),
      note: r.note
    };
  }

  private cleanReason(reason: string | undefined): string {
    const why = (reason ?? '').trim();
    if (why.length < 5) throw new BadRequestException('Alasan wajib diisi (minimal 5 karakter)');
    if (why.length > 300) throw new BadRequestException('Alasan maksimal 300 karakter');
    return why;
  }

  /**
   * Siapa boleh mengubah/menghapus catatan. Admin global: tanpa batas hari. Pengurus komunitas itu: catatan siapa pun, paling lama
   * `pengurusCorrectionLimitDays` (bawaan 365) sejak dibuat. Petugas: hanya catatan sendiri, paling lama 1 hari sejak dibuat.
   */
  private async assertCanChange(
    record: { createdById: string; createdAt: Date; komunitasId: string },
    actor: AuthUser,
    verb: 'mengoreksi' | 'menghapus'
  ) {
    if (actor.globalRole) return;
    const isPengurus = actor.memberships.some((m) => m.komunitasId === record.komunitasId && m.role === 'PENGURUS');
    const ageMs = Date.now() - record.createdAt.getTime();
    if (isPengurus) {
      const k = await this.prisma.komunitas.findUnique({
        where: { id: record.komunitasId },
        select: { pengurusCorrectionLimitDays: true }
      });
      const limit = k?.pengurusCorrectionLimitDays ?? 365;
      if (ageMs > limit * DAY_MS) {
        throw new ForbiddenException(`Catatan ini lebih dari ${limit} hari sejak dibuat, sehingga tidak dapat lagi dikoreksi atau dihapus`);
      }
      return;
    }
    if (verb === 'menghapus') throw new ForbiddenException('Hanya Pengurus yang dapat menghapus catatan hasil olahan');
    if (!actor.memberships.some((m) => m.komunitasId === record.komunitasId && m.role === 'PETUGAS')) {
      throw new ForbiddenException('Hanya Petugas atau Pengurus komunitas ini yang dapat mengoreksi catatan hasil olahan');
    }
    if (record.createdById !== actor.id) {
      throw new ForbiddenException('Petugas hanya dapat mengoreksi catatan miliknya sendiri. Minta Pengurus untuk catatan orang lain');
    }
    if (ageMs > PETUGAS_CORRECTION_WINDOW_MS) {
      throw new ForbiddenException(
        'Petugas hanya dapat mengoreksi catatan dalam 1 hari sejak dibuat. Minta Pengurus untuk koreksi selanjutnya'
      );
    }
  }

  /** Total kg catatan yang sudah dipakai produk Pasar (dibaca dalam transaksi). */
  private async usedKgOf(tx: Prisma.TransactionClient, recordId: string): Promise<number> {
    const agg = await tx.marketProductProcessingRecord.aggregate({ where: { recordId }, _sum: { usedKg: true } });
    return Number(agg._sum.usedKg ?? 0);
  }

  /** PATCH koreksi: qty, jenis, tanggal, catatan. Alasan wajib. Menyimpan before/after ke riwayat koreksi + audit + notifikasi pencatat. */
  async correctRecord(komunitasId: string, id: string, dto: CorrectProcessingRecordDto, actor: AuthUser) {
    const record = await this.prisma.processingRecord.findFirst({
      where: { id, komunitasId, deletedAt: null },
      include: { type: { select: { id: true, name: true, unit: true } } }
    });
    if (!record) throw new NotFoundException('Catatan hasil olahan tidak ditemukan');
    await this.assertCanChange(record, actor, 'mengoreksi');
    const reason = this.cleanReason(dto.reason);

    const data: Prisma.ProcessingRecordUncheckedUpdateInput = {};
    let newType: { id: string; name: string } = record.type;
    if (dto.quantityKg !== undefined) {
      const q = Number(dto.quantityKg);
      if (!Number.isFinite(q) || q <= 0) throw new BadRequestException('Jumlah harus lebih dari 0');
      if (Math.abs(q * 100 - Math.round(q * 100)) > 1e-6) throw new BadRequestException('Jumlah maksimal 2 angka desimal');
      if (q > 100000) throw new BadRequestException('Jumlah melebihi batas wajar (maksimal 100.000 kg)');
      if (q !== Number(record.quantityKg)) data.quantityKg = q;
    }
    if (dto.recordedOn !== undefined) {
      const d = parseDateStr(dto.recordedOn, 'Tanggal produksi');
      const today = wibDateKey(new Date());
      if (d > today) throw new BadRequestException('Tanggal produksi tidak boleh di masa depan');
      if (d < oneYearBefore(today)) throw new BadRequestException('Tanggal produksi tidak boleh lebih dari 1 tahun ke belakang');
      if (d !== record.recordedOn.toISOString().slice(0, 10)) data.recordedOn = dateOnlyUtc(d);
    }
    if (dto.note !== undefined) {
      const note = dto.note === null || !dto.note.trim() ? null : dto.note.trim();
      if (note !== record.note) data.note = note;
    }
    if (dto.typeId !== undefined && dto.typeId !== record.typeId) {
      const type = await this.prisma.processingType.findFirst({ where: { id: dto.typeId, komunitasId } });
      if (!type) throw new BadRequestException('Jenis olahan tidak ditemukan di komunitas ini');
      if (!type.active) throw new BadRequestException('Jenis olahan ini sudah tidak aktif');
      data.typeId = type.id;
      newType = type;
    }
    if (Object.keys(data).length === 0) throw new BadRequestException('Tidak ada perubahan yang dikoreksi');

    const before = this.snapshot(record);
    const correctedAt = new Date();
    const updated = await this.prisma.$transaction(async (tx) => {
      // Kunci per komunitas (sama dengan pembuatan produk dari olahan) supaya pemakaian sisa tidak berpacu dengan koreksi.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'olahan-sisa:' + komunitasId})::bigint)`;
      const used = await this.usedKgOf(tx, id);
      if (used > 0 && data.typeId !== undefined) {
        throw new ConflictException('Catatan ini sudah dipakai untuk produk Pasar, jadi jenisnya tidak dapat diubah');
      }
      if (used > 0 && data.quantityKg !== undefined && Math.round(Number(data.quantityKg) * 100) < Math.round(used * 100)) {
        throw new ConflictException(`Jumlah tidak boleh di bawah ${used} kg yang sudah dipakai untuk produk Pasar`);
      }
      // Klaim atomik: catatan yang baru saja dihapus orang lain tidak ikut dikoreksi.
      const claimed = await tx.processingRecord.updateMany({ where: { id, deletedAt: null }, data: { ...data, correctedAt } });
      if (claimed.count !== 1) throw new NotFoundException('Catatan hasil olahan tidak ditemukan');
      const row = await tx.processingRecord.findUniqueOrThrow({ where: { id }, include: RECORD_INCLUDE });
      const after = this.snapshot({ ...row, type: newType });
      await tx.processingRecordCorrection.create({
        data: { recordId: id, before, after, reason, correctedById: actor.id }
      });
      await tx.auditLog.create({
        data: {
          actorId: actor.id,
          action: 'PROCESSING_RECORD_CORRECTED',
          entityType: 'ProcessingRecord',
          entityId: id,
          komunitasId,
          diff: withAdminMark(actor, { before, after, reason, recordedById: record.createdById })
        }
      });
      return row;
    });
    await notifyPengurusAdminChange(this.prisma, actor, komunitasId, `koreksi catatan olahan ${record.type.name}`, reason, {
      action: 'PROCESSING_RECORD_CORRECTED',
      recordId: id
    });
    await this.notifyRecorder(
      record.createdById,
      actor.id,
      'Catatan olahan Anda dikoreksi',
      `Catatan ${record.type.name} (${record.recordedOn.toISOString().slice(0, 10)}) dikoreksi. Alasan: ${reason}`,
      { kind: 'PROCESSING_RECORD_CORRECTED', recordId: id, komunitasId }
    );
    return this.presentRecord(updated);
  }

  /** Riwayat koreksi satu catatan (terbaru dulu). Petugas hanya untuk catatan sendiri; Pengurus untuk semua catatan komunitas. */
  async listCorrections(komunitasId: string, id: string, actor: AuthUser) {
    const record = await this.prisma.processingRecord.findFirst({ where: { id, komunitasId }, select: { id: true, createdById: true } });
    if (!record) throw new NotFoundException('Catatan hasil olahan tidak ditemukan');
    if (!this.isPengurusHere(actor, komunitasId) && record.createdById !== actor.id) {
      throw new ForbiddenException('Petugas hanya dapat melihat riwayat koreksi catatan miliknya sendiri');
    }
    const rows = await this.prisma.processingRecordCorrection.findMany({ where: { recordId: id }, orderBy: { createdAt: 'desc' } });
    const users = await this.prisma.user.findMany({
      where: { id: { in: [...new Set(rows.map((r) => r.correctedById))] } },
      select: { id: true, name: true }
    });
    const names = new Map(users.map((u) => [u.id, u.name]));
    return {
      items: rows.map((r) => ({
        id: r.id,
        before: r.before,
        after: r.after,
        reason: r.reason,
        correctedBy: { id: r.correctedById, name: names.get(r.correctedById) ?? null },
        createdAt: r.createdAt.toISOString()
      }))
    };
  }

  /** Hapus catatan (hanya Pengurus; dijaga KomunitasRoleGuard). Alasan wajib; catatan yang sudah dipakai produk Pasar tidak dapat dihapus. */
  async removeRecord(komunitasId: string, id: string, actor: AuthUser, reason?: string) {
    const record = await this.prisma.processingRecord.findFirst({
      where: { id, komunitasId, deletedAt: null },
      include: { type: { select: { name: true } } }
    });
    if (!record) throw new NotFoundException('Catatan hasil olahan tidak ditemukan');
    await this.assertCanChange(record, actor, 'menghapus');
    const why = this.cleanReason(reason);
    await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'olahan-sisa:' + komunitasId})::bigint)`;
      if ((await this.usedKgOf(tx, id)) > 0) {
        throw new ConflictException('Catatan ini sudah dipakai untuk produk Pasar, jadi tidak dapat dihapus');
      }
      const claimed = await tx.processingRecord.updateMany({
        where: { id, deletedAt: null },
        data: { deletedAt: new Date(), deletedReason: why, deletedById: actor.id }
      });
      if (claimed.count !== 1) throw new NotFoundException('Catatan hasil olahan tidak ditemukan');
      await tx.auditLog.create({
        data: {
          actorId: actor.id,
          action: 'PROCESSING_RECORD_DELETED',
          entityType: 'ProcessingRecord',
          entityId: id,
          komunitasId,
          diff: withAdminMark(actor, {
            typeId: record.typeId,
            quantityKg: Number(record.quantityKg),
            recordedOn: record.recordedOn.toISOString().slice(0, 10),
            createdById: record.createdById,
            reason: why
          })
        }
      });
    });
    await notifyPengurusAdminChange(this.prisma, actor, komunitasId, `penghapusan catatan olahan ${record.type.name}`, why, {
      action: 'PROCESSING_RECORD_DELETED',
      recordId: id
    });
    await this.notifyRecorder(
      record.createdById,
      actor.id,
      'Catatan olahan Anda dihapus',
      `Catatan ${record.type.name} (${record.recordedOn.toISOString().slice(0, 10)}) dihapus Pengurus. Alasan: ${why}`,
      { kind: 'PROCESSING_RECORD_DELETED', recordId: id, komunitasId }
    );
    return { id, deleted: true };
  }
}

import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@green-community/database';
import type { AuthUser } from '@green-community/types';
import { EXPORT_FORMATS } from '../common/export-file';
import { regionScopeForActor } from '../common/admin-wilayah';
import { REPORT_EXPORT_BAGIAN } from '../reports/reports-export.service';
import { PrismaService } from '../prisma/prisma.service';
import { pagingOf } from './admin-range';

export const SAVED_REPORT_MAX_PER_OWNER = 50;
/** Kunci filter yang boleh disimpan (parameter /reports/export dan filter daftar). Nilai teks <= 120 karakter. */
export const SAVED_REPORT_FILTER_KEYS = ['dateFrom', 'dateTo', 'komunitasId', 'rincian', 'status', 'typeId', 'search'] as const;

export interface SavedReportInput {
  nama?: unknown;
  bagian?: unknown;
  filter?: unknown;
  format?: unknown;
}

function cleanFilter(raw: unknown): Record<string, string> {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new BadRequestException('filter harus berupa objek');
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!(SAVED_REPORT_FILTER_KEYS as readonly string[]).includes(k)) {
      throw new BadRequestException(`Kunci filter tidak dikenal: ${k}. Yang boleh: ${SAVED_REPORT_FILTER_KEYS.join(', ')}`);
    }
    if (v === undefined || v === null || v === '') continue;
    if (typeof v !== 'string' || v.length > 120) throw new BadRequestException(`Nilai filter ${k} harus teks maksimal 120 karakter`);
    out[k] = v;
  }
  return out;
}

function cleanNama(raw: unknown): string {
  const v = typeof raw === 'string' ? raw.trim() : '';
  if (v.length < 1 || v.length > 80) throw new BadRequestException('Nama laporan wajib diisi (1 sampai 80 karakter)');
  return v;
}
function cleanBagian(raw: unknown): string {
  if (typeof raw !== 'string' || !(REPORT_EXPORT_BAGIAN as readonly string[]).includes(raw)) {
    throw new BadRequestException(`bagian harus salah satu dari: ${REPORT_EXPORT_BAGIAN.join(', ')}`);
  }
  return raw;
}
function cleanFormat(raw: unknown): string {
  if (typeof raw !== 'string' || !(EXPORT_FORMATS as readonly string[]).includes(raw)) {
    throw new BadRequestException(`format harus salah satu dari: ${EXPORT_FORMATS.join(', ')}`);
  }
  return raw;
}

type Row = { id: string; nama: string; bagian: string; filter: Prisma.JsonValue; format: string; createdAt: Date; updatedAt: Date };
const present = (r: Row) => ({
  id: r.id,
  nama: r.nama,
  bagian: r.bagian,
  filter: r.filter,
  format: r.format,
  createdAt: r.createdAt.toISOString(),
  updatedAt: r.updatedAt.toISOString()
});

/**
 * Laporan tersimpan (A5-D3): preset milik SENDIRI (Super Admin pun tidak melihat milik admin lain). Dijalankan FE lewat /reports/export
 * dengan filter tersimpan; tidak ada jadwal email. Hak ekspor tetap diperiksa saat dijalankan (pagar wilayah di /reports/export).
 */
@Injectable()
export class AdminSavedReportsService {
  constructor(private readonly prisma: PrismaService) {}

  private async mine(actor: AuthUser, id: string) {
    const row = await this.prisma.savedReport.findFirst({ where: { id, ownerId: actor.id } });
    if (!row) throw new NotFoundException('Laporan tersimpan tidak ditemukan');
    return row;
  }

  async list(actor: AuthUser, query: { page?: unknown; pageSize?: unknown }) {
    await regionScopeForActor(this.prisma, actor.id);
    const { page, pageSize } = pagingOf(query.page, query.pageSize);
    const where = { ownerId: actor.id };
    const [total, rows] = await Promise.all([
      this.prisma.savedReport.count({ where }),
      this.prisma.savedReport.findMany({
        where,
        orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }],
        skip: (page - 1) * pageSize,
        take: pageSize
      })
    ]);
    return { items: rows.map(present), total, page, pageSize };
  }

  async get(actor: AuthUser, id: string) {
    await regionScopeForActor(this.prisma, actor.id);
    return present(await this.mine(actor, id));
  }

  async create(actor: AuthUser, body: SavedReportInput) {
    await regionScopeForActor(this.prisma, actor.id);
    const data = {
      nama: cleanNama(body?.nama),
      bagian: cleanBagian(body?.bagian),
      filter: cleanFilter(body?.filter) as Prisma.InputJsonValue,
      format: cleanFormat(body?.format ?? 'xlsx')
    };
    const count = await this.prisma.savedReport.count({ where: { ownerId: actor.id } });
    if (count >= SAVED_REPORT_MAX_PER_OWNER) {
      throw new ConflictException(`Maksimal ${SAVED_REPORT_MAX_PER_OWNER} laporan tersimpan. Hapus yang tidak dipakai`);
    }
    return present(await this.prisma.savedReport.create({ data: { ownerId: actor.id, ...data } }));
  }

  async update(actor: AuthUser, id: string, body: SavedReportInput) {
    await regionScopeForActor(this.prisma, actor.id);
    await this.mine(actor, id);
    const data: Prisma.SavedReportUpdateInput = {};
    if (body?.nama !== undefined) data.nama = cleanNama(body.nama);
    if (body?.bagian !== undefined) data.bagian = cleanBagian(body.bagian);
    if (body?.filter !== undefined) data.filter = cleanFilter(body.filter) as Prisma.InputJsonValue;
    if (body?.format !== undefined) data.format = cleanFormat(body.format);
    if (Object.keys(data).length === 0) throw new BadRequestException('Tidak ada yang diubah');
    return present(await this.prisma.savedReport.update({ where: { id }, data }));
  }

  async remove(actor: AuthUser, id: string) {
    await regionScopeForActor(this.prisma, actor.id);
    await this.mine(actor, id);
    await this.prisma.savedReport.delete({ where: { id } });
    return { id, deleted: true };
  }
}

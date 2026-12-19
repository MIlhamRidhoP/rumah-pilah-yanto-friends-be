import { ForbiddenException, Injectable } from '@nestjs/common';
import { Prisma } from '@green-community/database';
import type { AuthUser } from '@green-community/types';
import { adminRegionScopeFilter, assertAdminRegionForKomunitas } from '../common/super-admin';
import { PrismaService } from '../prisma/prisma.service';
import { QueryWasteTransactionsDto } from './dto/query-waste-transactions.dto';
import {
  EXPORT_MIME,
  exportFilename,
  renderExport,
  type ExportColumn,
  type ExportFileResult,
  type ExportFormat
} from '../common/export-file';
import { wasteTypeText } from './waste-type-label';
import { ilikeContains, ilikeEquals } from '../common/teks-like';
import { assertKomunitasAdaUntukJejak } from '../common/admin-wilayah';

/** Ambang "menunggu lama": setoran SUBMITTED yang dicatat lebih dari 2 hari (48 jam) lalu, dihitung dari createdAt. */
export const PENDING_OLDER_THAN_DAYS = 2;
/** Maksimal komunitas pada daftar `pendingByKomunitas`. */
export const PENDING_BY_KOMUNITAS_LIMIT = 50;
/** Maksimal baris ekspor CSV. */
export const EXPORT_MAX_ROWS = 10000;

const STATUSES = ['SUBMITTED', 'VERIFIED', 'REJECTED', 'DRAFT'] as const;

export interface WasteTransactionsSummary {
  total: number;
  byStatus: { SUBMITTED: number; VERIFIED: number; REJECTED: number; DRAFT: number };
  /** Jumlah totalWeightKg setoran berstatus VERIFIED dan SUBMITTED dalam filter (DRAFT dan REJECTED tidak dihitung). */
  totalWeightKg: number;
  komunitasCount: number;
  pendingOlderThan: { days: number; count: number };
  pendingByKomunitas: { komunitasId: string; komunitasName: string; pending: number; pendingOlderThan2Days: number }[];
}

export interface WasteTransactionsCsvExport {
  csv: string;
  filename: string;
  count: number;
  truncated: boolean;
}

/** Sel CSV aman: angka apa adanya; teks yang diawali = + - @ (atau tab/CR) diberi awalan ' (cegah injeksi formula), lalu dikutip bila perlu. */
export function csvCell(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return '';
  let text = typeof value === 'number' ? String(value) : value;
  if (typeof value === 'string' && /^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** Admin A3: filter umur menunggu (ageMinDays, dari createdAt) dan Lapor mandiri (selfReported). Dipakai daftar, ringkasan, dan ekspor. */
export function extraFilters(
  query: Pick<QueryWasteTransactionsDto, 'ageMinDays' | 'selfReported'>,
  now = new Date()
): Prisma.WasteTransactionWhereInput {
  const parts: Prisma.WasteTransactionWhereInput[] = [];
  if (query.ageMinDays !== undefined && query.ageMinDays > 0)
    parts.push({ createdAt: { lte: new Date(now.getTime() - query.ageMinDays * 24 * 60 * 60 * 1000) } });
  if (query.selfReported) parts.push({ selfReported: query.selfReported === 'true' });
  // AND (bukan sebar) supaya createdAt tidak menimpa filter tanggal.
  return parts.length ? { AND: parts } : {};
}

@Injectable()
export class WasteTransactionsRingkasanService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Filter dasar yang sama dengan daftar `GET /waste-transactions` (komunitasId, wasteType, search, dateFrom, dateTo, anggotaMembershipId),
   * TANPA status. Aturan akses mengikuti findMany, ditambah: anggota biasa ditolak (ringkasan/ekspor bukan untuk anggota).
   * - komunitasId diberikan: admin global (Admin Wilayah dipagari wilayah) atau PENGURUS/PETUGAS komunitas itu.
   * - tanpa komunitasId: hanya admin global (Admin Wilayah: hanya komunitas sewilayah).
   */
  private async baseWhere(
    query: QueryWasteTransactionsDto,
    user: AuthUser,
    opts: { adminOnly: boolean }
  ): Promise<Prisma.WasteTransactionWhereInput> {
    if (opts.adminOnly && !user.globalRole) throw new ForbiddenException('Hanya admin yang dapat mengekspor setoran');

    const dateFilter: Prisma.WasteTransactionWhereInput =
      query.dateFrom || query.dateTo
        ? {
            createdAt: {
              ...(query.dateFrom ? { gte: new Date(query.dateFrom) } : {}),
              ...(query.dateTo ? { lte: new Date(query.dateTo) } : {})
            }
          }
        : {};
    const searchFilter: Prisma.WasteTransactionWhereInput = query.search
      ? {
          OR: [
            { petugasMembership: { user: { name: ilikeContains(query.search) } } },
            { anggotaMembership: { user: { name: ilikeContains(query.search) } } },
            { komunitas: { name: ilikeContains(query.search) } }
          ]
        }
      : {};
    const common: Prisma.WasteTransactionWhereInput = {
      deletedAt: null,
      ...extraFilters(query),
      ...(query.anggotaMembershipId ? { anggotaMembershipId: query.anggotaMembershipId } : {}),
      ...(query.wasteType ? { lines: { some: { wasteType: query.wasteType, direction: 'OUTPUT' } } } : {}),
      ...dateFilter,
      ...searchFilter
    };

    if (query.komunitasId) {
      const isStaffHere = user.memberships.some(
        (m) => m.komunitasId === query.komunitasId && (m.role === 'PENGURUS' || m.role === 'PETUGAS')
      );
      if (!user.globalRole && !isStaffHere) throw new ForbiddenException('Anda tidak memiliki akses ke ringkasan setoran komunitas ini');
      await assertAdminRegionForKomunitas(this.prisma, user, query.komunitasId);
      return { ...common, komunitasId: query.komunitasId };
    }

    if (!user.globalRole) throw new ForbiddenException('komunitasId wajib diisi');
    const regionScope = await adminRegionScopeFilter(this.prisma, user);
    return {
      ...common,
      ...(regionScope ? { komunitas: { kecamatan: ilikeEquals(regionScope) } } : {})
    };
  }

  async summary(query: QueryWasteTransactionsDto, user: AuthUser, now = new Date()): Promise<WasteTransactionsSummary> {
    const base = await this.baseWhere(query, user, { adminOnly: false });
    const cutoff = new Date(now.getTime() - PENDING_OLDER_THAN_DAYS * 24 * 60 * 60 * 1000);
    const pendingWhere: Prisma.WasteTransactionWhereInput = { AND: [base, { status: 'SUBMITTED' }] };
    const oldPendingWhere: Prisma.WasteTransactionWhereInput = { AND: [base, { status: 'SUBMITTED', createdAt: { lt: cutoff } }] };

    const [statusGroups, weight, komunitasGroups, oldCount, pendingGroups] = await Promise.all([
      this.prisma.wasteTransaction.groupBy({ by: ['status'], where: base, _count: { _all: true } }),
      this.prisma.wasteTransaction.aggregate({
        where: { AND: [base, { status: { in: ['VERIFIED', 'SUBMITTED'] } }] },
        _sum: { totalWeightKg: true }
      }),
      this.prisma.wasteTransaction.groupBy({ by: ['komunitasId'], where: base }),
      this.prisma.wasteTransaction.count({ where: oldPendingWhere }),
      this.prisma.wasteTransaction.groupBy({
        by: ['komunitasId'],
        where: pendingWhere,
        _count: { _all: true },
        orderBy: [{ _count: { komunitasId: 'desc' } }, { komunitasId: 'asc' }],
        take: PENDING_BY_KOMUNITAS_LIMIT
      })
    ]);

    const byStatus = { SUBMITTED: 0, VERIFIED: 0, REJECTED: 0, DRAFT: 0 };
    for (const g of statusGroups)
      if ((STATUSES as readonly string[]).includes(g.status)) byStatus[g.status as keyof typeof byStatus] = g._count._all;

    const ids = pendingGroups.map((g) => g.komunitasId);
    const [oldGroups, komunitasRows] = ids.length
      ? await Promise.all([
          this.prisma.wasteTransaction.groupBy({
            by: ['komunitasId'],
            where: { AND: [oldPendingWhere, { komunitasId: { in: ids } }] },
            _count: { _all: true }
          }),
          this.prisma.komunitas.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } })
        ])
      : [[], []];
    const oldBy = new Map(oldGroups.map((g) => [g.komunitasId, g._count._all]));
    const names = new Map(komunitasRows.map((k) => [k.id, k.name]));

    return {
      total: STATUSES.reduce((sum, s) => sum + byStatus[s], 0),
      byStatus,
      totalWeightKg: Number(weight._sum.totalWeightKg ?? 0),
      komunitasCount: komunitasGroups.length,
      pendingOlderThan: { days: PENDING_OLDER_THAN_DAYS, count: oldCount },
      pendingByKomunitas: pendingGroups.map((g) => ({
        komunitasId: g.komunitasId,
        komunitasName: names.get(g.komunitasId) ?? '',
        pending: g._count._all,
        pendingOlderThan2Days: oldBy.get(g.komunitasId) ?? 0
      }))
    };
  }

  /** Ekspor CSV setoran (admin global saja). Filter sama dengan daftar, termasuk status. Maks 10.000 baris; sisanya terpotong (truncated). */
  async exportCsv(query: QueryWasteTransactionsDto, user: AuthUser, now = new Date()): Promise<WasteTransactionsCsvExport> {
    const base = await this.baseWhere(query, user, { adminOnly: true });
    // Jejak ekspor menulis komunitasId (FK): 404 bila komunitas tidak ada, sebelum menulis apa pun (pagar peran/wilayah sudah lewat).
    await assertKomunitasAdaUntukJejak(this.prisma, query.komunitasId);
    const where: Prisma.WasteTransactionWhereInput = query.status ? { AND: [base, { status: query.status }] } : base;

    const rows = await this.prisma.wasteTransaction.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      take: EXPORT_MAX_ROWS + 1,
      select: {
        id: true,
        createdAt: true,
        weighedAt: true,
        status: true,
        wasteType: true,
        selfReported: true,
        totalWeightKg: true,
        totalValue: true,
        metadata: true,
        rejectionReason: true,
        komunitas: { select: { name: true, kecamatan: true } },
        petugasMembership: { select: { user: { select: { name: true } } } },
        recordedByMembership: { select: { user: { select: { name: true } } } },
        anggotaMembership: { select: { memberCode: true, user: { select: { name: true } } } }
      }
    });
    const truncated = rows.length > EXPORT_MAX_ROWS;
    const items = truncated ? rows.slice(0, EXPORT_MAX_ROWS) : rows;

    const header = [
      'id',
      'tanggal_catat',
      'tanggal_timbang',
      'status',
      'komunitas',
      'kecamatan',
      'nama_anggota',
      'kode_anggota',
      'dicatat_oleh',
      'jenis',
      'berat_kg',
      'nilai',
      'alasan_tolak'
    ];
    const lines = [header.join(',')];
    for (const t of items) {
      const reason = t.rejectionReason ?? (t.metadata as { rejection?: { reason?: unknown } } | null)?.rejection?.reason;
      lines.push(
        [
          t.id,
          t.createdAt.toISOString(),
          (t.weighedAt ?? t.createdAt).toISOString(),
          t.status,
          t.komunitas.name,
          t.komunitas.kecamatan,
          t.anggotaMembership?.user.name ?? '',
          t.anggotaMembership?.memberCode ?? '',
          t.selfReported ? 'Lapor mandiri' : (t.recordedByMembership?.user.name ?? t.petugasMembership.user.name),
          wasteTypeText(t.wasteType),
          Number(t.totalWeightKg),
          Number(t.totalValue),
          typeof reason === 'string' ? reason : ''
        ]
          .map(csvCell)
          .join(',')
      );
    }

    // Tanpa data pribadi: kata kunci pencarian hanya dicatat sebagai ada/tidak.
    await this.prisma.auditLog.create({
      data: {
        actorId: user.id,
        action: 'WASTE_TRANSACTIONS_EXPORTED',
        entityType: 'WasteTransaction',
        entityId: user.id,
        komunitasId: query.komunitasId ?? null,
        diff: {
          komunitasId: query.komunitasId ?? null,
          wasteType: query.wasteType ?? null,
          status: query.status ?? null,
          dateFrom: query.dateFrom ?? null,
          dateTo: query.dateTo ?? null,
          hasSearch: !!query.search,
          count: items.length,
          truncated
        }
      }
    });

    const day = now.toISOString().slice(0, 10);
    return { csv: `﻿${lines.join('\r\n')}\r\n`, filename: `setoran-${day}.csv`, count: items.length, truncated };
  }

  /**
   * Admin A3 (butir 1): ekspor setoran csv|xlsx|pdf lewat renderExport (batas 10.000 baris; header X-Export-*). Filter, akses, dan pagar
   * wilayah sama dengan exportCsv. Tercatat di AuditLog (tanpa data pribadi).
   */
  async exportFile(query: QueryWasteTransactionsDto, user: AuthUser, format: ExportFormat, now = new Date()): Promise<ExportFileResult> {
    const base = await this.baseWhere(query, user, { adminOnly: true });
    // Jejak ekspor menulis komunitasId (FK): 404 bila komunitas tidak ada, sebelum menulis apa pun (pagar peran/wilayah sudah lewat).
    await assertKomunitasAdaUntukJejak(this.prisma, query.komunitasId);
    const where: Prisma.WasteTransactionWhereInput = query.status ? { AND: [base, { status: query.status }] } : base;
    const rows = await this.prisma.wasteTransaction.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      take: EXPORT_MAX_ROWS + 1,
      select: {
        createdAt: true,
        weighedAt: true,
        status: true,
        wasteType: true,
        selfReported: true,
        totalWeightKg: true,
        totalValue: true,
        metadata: true,
        rejectionReason: true,
        komunitas: { select: { name: true, kecamatan: true } },
        petugasMembership: { select: { user: { select: { name: true } } } },
        recordedByMembership: { select: { user: { select: { name: true } } } },
        anggotaMembership: { select: { memberCode: true, user: { select: { name: true } } } }
      }
    });
    const truncated = rows.length > EXPORT_MAX_ROWS;
    const items = truncated ? rows.slice(0, EXPORT_MAX_ROWS) : rows;
    const WIB = { timeZone: 'Asia/Jakarta' } as const;
    const tgl = (d: Date) => d.toLocaleString('id-ID', { ...WIB, dateStyle: 'medium', timeStyle: 'short' });
    const statusLabel: Record<string, string> = { SUBMITTED: 'Menunggu', VERIFIED: 'Terverifikasi', REJECTED: 'Ditolak', DRAFT: 'Draf' };
    const columns: ExportColumn[] = [
      { key: 'catat', header: 'Tanggal catat', width: 18 },
      { key: 'timbang', header: 'Tanggal timbang', width: 18 },
      { key: 'status', header: 'Status', width: 14 },
      { key: 'komunitas', header: 'Komunitas', width: 24 },
      { key: 'kecamatan', header: 'Kecamatan', width: 16 },
      { key: 'anggota', header: 'Anggota', width: 20 },
      { key: 'kode', header: 'Kode anggota', width: 12 },
      { key: 'pencatat', header: 'Dicatat oleh', width: 20 },
      { key: 'jenis', header: 'Jenis', width: 16 },
      { key: 'berat', header: 'Berat (kg)', type: 'kg', width: 10 },
      { key: 'nilai', header: 'Nilai', type: 'rp', width: 14 },
      { key: 'alasan', header: 'Alasan tolak', width: 24 }
    ];
    const tableRows = items.map((t) => {
      const reason = t.rejectionReason ?? (t.metadata as { rejection?: { reason?: unknown } } | null)?.rejection?.reason;
      return {
        catat: tgl(t.createdAt),
        timbang: tgl(t.weighedAt ?? t.createdAt),
        status: statusLabel[t.status] ?? t.status,
        komunitas: t.komunitas.name,
        kecamatan: t.komunitas.kecamatan ?? '',
        anggota: t.anggotaMembership?.user.name ?? '',
        kode: t.anggotaMembership?.memberCode ?? '',
        pencatat: t.selfReported ? 'Lapor mandiri' : (t.recordedByMembership?.user.name ?? t.petugasMembership.user.name),
        jenis: wasteTypeText(t.wasteType),
        berat: Number(t.totalWeightKg),
        nilai: Number(t.totalValue),
        alasan: typeof reason === 'string' ? reason : ''
      };
    });
    const subtitle = [
      `Dibuat ${now.toLocaleString('id-ID', { ...WIB, dateStyle: 'medium', timeStyle: 'short' })} WIB`,
      ...(query.status ? [`Status: ${statusLabel[query.status] ?? query.status}`] : []),
      ...(query.dateFrom || query.dateTo
        ? [`Periode ${query.dateFrom?.slice(0, 10) ?? '...'} sampai ${query.dateTo?.slice(0, 10) ?? '...'}`]
        : [])
    ];
    const buffer = await renderExport(format, { title: 'Setoran', subtitle, columns, rows: tableRows });
    await this.prisma.auditLog.create({
      data: {
        actorId: user.id,
        action: 'WASTE_TRANSACTIONS_EXPORTED',
        entityType: 'WasteTransaction',
        entityId: user.id,
        komunitasId: query.komunitasId ?? null,
        diff: {
          format,
          komunitasId: query.komunitasId ?? null,
          wasteType: query.wasteType ?? null,
          status: query.status ?? null,
          dateFrom: query.dateFrom ?? null,
          dateTo: query.dateTo ?? null,
          hasSearch: !!query.search,
          count: items.length,
          truncated
        }
      }
    });
    const day = now.toISOString().slice(0, 10);
    return {
      buffer,
      filename: exportFilename('setoran', day, null, format),
      contentType: EXPORT_MIME[format],
      count: items.length,
      truncated
    };
  }
}

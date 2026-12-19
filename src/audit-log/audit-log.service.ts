import { ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@green-community/database';
import { SUPER_ADMIN_EMAIL, type AuthUser } from '@green-community/types';
import { assertRegionalAdminHasScope, getAdminScope } from '../common/super-admin';
import { csvCell } from '../waste-transactions/waste-transactions-ringkasan.service';
import { EXPORT_MIME, exportFilename, renderExport, type ExportTable } from '../common/export-file';
import { PrismaService } from '../prisma/prisma.service';
import { QueryAuditLogsDto } from './dto/query-audit-logs.dto';
import { escapeLike, ilikeContains, ilikeEquals } from '../common/teks-like';
import { assertKomunitasAdaUntukJejak } from '../common/admin-wilayah';

export const AUDIT_EXPORT_MAX_ROWS = 10000;
export const AUDIT_DIFF_CSV_MAX_CHARS = 2000;
export const AUDIT_DEFAULT_PAGE_SIZE = 25;
export const AUDIT_MAX_PAGE_SIZE = 100;
export const AUDIT_KOMUNITAS_MAX_PAGE_SIZE = 50;
export const AUDIT_REDACTED = '[DISEMBUNYIKAN]';

/** Pembaca yang bukan admin global, atau entri lintas komunitas (komunitasId NULL) yang hanya boleh dibuka Super Admin. */
export const AUDIT_SUPER_ADMIN_ONLY_MESSAGE = 'Jejak audit hanya dapat dibuka Super Admin atau Admin Wilayah.';
export const AUDIT_LINTAS_KOMUNITAS_MESSAGE = 'Catatan audit lintas komunitas hanya dapat dibuka Super Admin.';
export const AUDIT_LUAR_WILAYAH_MESSAGE = 'Catatan audit ini berada di luar wilayah tugas Anda.';

/** Kunci yang nilainya tidak boleh keluar lewat API (sandi, token, rahasia, hash, kode sekali pakai). */
const SENSITIVE_KEY = /(pass(word|wd)?|sandi|token|secret|hash|otp|authorization|api[_-]?key|credential)/i;

/** Salinan `value` dengan nilai kunci sensitif diganti penanda; berlaku rekursif pada objek dan larik. */
export function redactDiff(value: unknown, depth = 0): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (depth > 8) return AUDIT_REDACTED;
  if (Array.isArray(value)) return value.map((v) => redactDiff(v, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = SENSITIVE_KEY.test(k) ? AUDIT_REDACTED : redactDiff(v, depth + 1);
  }
  return out;
}

const ROW_SELECT = {
  id: true,
  createdAt: true,
  action: true,
  entityType: true,
  entityId: true,
  diff: true,
  komunitasId: true,
  komunitas: { select: { id: true, name: true } },
  actor: { select: { id: true, name: true, email: true } }
} satisfies Prisma.AuditLogSelect;

type AuditRow = Prisma.AuditLogGetPayload<{ select: typeof ROW_SELECT }>;

export interface AuditLogItem {
  id: string;
  createdAt: Date;
  action: string;
  entityType: string;
  entityId: string;
  actor: { id: string; name: string; email: string } | null;
  komunitas: { id: string; name: string } | null;
  diff: unknown;
}

export interface AuditLogsCsvExport {
  csv: string;
  filename: string;
  count: number;
  truncated: boolean;
}

function toItem(r: AuditRow): AuditLogItem {
  return {
    id: r.id,
    createdAt: r.createdAt,
    action: r.action,
    entityType: r.entityType,
    entityId: r.entityId,
    actor: r.actor,
    komunitas: r.komunitas,
    diff: redactDiff(r.diff)
  };
}

/** Filter yang dipakai bersama oleh jejak audit Admin dan jejak audit Pengurus komunitas. */
export type AuditFilter = Omit<QueryAuditLogsDto, 'komunitasId'> & { komunitasId?: string };

/** Nama yang tampil di jejak Pengurus untuk pelaku admin global/wilayah yang bukan anggota aktif komunitas (keputusan pemilik 11 Des No. 18). */
export const AUDIT_ADMIN_PUSAT_NAME = 'Admin pusat';

/** `ADMIN` = admin global/wilayah di luar komunitas; selain itu peran keanggotaan aktif tertinggi pelaku; null bila tidak diketahui (mis. mantan anggota). */
export type AuditActorRole = 'ADMIN' | 'PENGURUS' | 'PETUGAS' | 'ANGGOTA' | null;

/** Pembaca Pengurus: tanpa email pelaku; admin pusat tanpa id dan nama asli. */
export interface AuditLogKomunitasItem extends Omit<AuditLogItem, 'actor'> {
  actor: { id: string | null; name: string } | null;
  actorRole: AuditActorRole;
}

const ROLE_RANK = { PENGURUS: 3, PETUGAS: 2, ANGGOTA: 1 } as const;

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

@Injectable()
export class AuditLogService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Super Admin: semua entri. Admin Wilayah (REGIONAL_ADMIN dengan wilayah): hanya entri yang komunitasId-nya sewilayah (kecamatan sama,
   * tanpa membedakan huruf besar/kecil); entri NULL/lintas komunitas tidak terlihat. REGIONAL_ADMIN tanpa wilayah dan bukan admin: 403.
   * Mengembalikan kecamatan pembatas, atau null bila tanpa batas.
   */
  private async readerRegion(user: AuthUser): Promise<string | null> {
    const scope = await getAdminScope(this.prisma, user.id);
    if (scope.isSuperAdmin) return null;
    if (!scope.isRegionalAdmin) throw new ForbiddenException(AUDIT_SUPER_ADMIN_ONLY_MESSAGE);
    assertRegionalAdminHasScope(scope);
    return scope.regionScope;
  }

  private regionWhere(region: string): Prisma.AuditLogWhereInput {
    return { komunitas: { is: { kecamatan: ilikeEquals(region) } } };
  }

  /** Filter komunitasId di luar wilayah Admin Wilayah: 403 (bukan daftar kosong). */
  private async assertKomunitasInRegion(region: string | null, komunitasId: string | undefined): Promise<void> {
    if (!region || !komunitasId) return;
    const k = await this.prisma.komunitas.findUnique({ where: { id: komunitasId }, select: { kecamatan: true } });
    if (!k || k.kecamatan.trim().toLowerCase() !== region.toLowerCase()) throw new ForbiddenException(AUDIT_LUAR_WILAYAH_MESSAGE);
  }

  private async scopedWhere(query: QueryAuditLogsDto, user: AuthUser): Promise<Prisma.AuditLogWhereInput> {
    const region = await this.readerRegion(user);
    await this.assertKomunitasInRegion(region, query.komunitasId);
    const where = this.buildWhere(query);
    return region ? { AND: [where, this.regionWhere(region)] } : where;
  }

  private buildWhere(query: AuditFilter, nameOnly = false): Prisma.AuditLogWhereInput {
    const createdAt: Prisma.DateTimeFilter = {};
    if (query.dateFrom) createdAt.gte = new Date(query.dateFrom);
    if (query.dateTo) createdAt.lte = new Date(DATE_ONLY.test(query.dateTo) ? `${query.dateTo}T23:59:59.999Z` : query.dateTo);
    const search = query.search?.trim();
    return {
      ...(query.action?.length ? { action: { in: query.action } } : {}),
      ...(query.entityType ? { entityType: query.entityType } : {}),
      ...(query.entityId ? { entityId: query.entityId } : {}),
      ...(query.actorId ? { actorId: query.actorId } : {}),
      ...(query.komunitasId ? { komunitasId: query.komunitasId } : {}),
      ...(query.dateFrom || query.dateTo ? { createdAt } : {}),
      ...(search
        ? {
            actor: {
              OR: [{ name: ilikeContains(search) }, ...(nameOnly ? [] : [{ email: ilikeContains(search) }])]
            }
          }
        : {})
    };
  }

  /**
   * Indeks: (entityType, entityId), (komunitasId, createdAt), (createdAt). Filter action/actorId/search tanpa filter lain masih memindai
   * (butuh indeks tambahan bila tabel besar).
   */
  async list(query: QueryAuditLogsDto, user: AuthUser) {
    const page = query.page ?? 1;
    const pageSize = Math.min(query.pageSize ?? AUDIT_DEFAULT_PAGE_SIZE, AUDIT_MAX_PAGE_SIZE);
    const where = await this.scopedWhere(query, user);
    const [rows, total] = await Promise.all([
      this.prisma.auditLog.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * pageSize,
        take: pageSize,
        select: ROW_SELECT
      }),
      this.prisma.auditLog.count({ where })
    ]);
    return { items: rows.map(toItem), total, page, pageSize };
  }

  /**
   * Jejak audit satu komunitas untuk Pengurus. Hak akses (peran PENGURUS di komunitas itu, atau Admin Wilayah sewilayah) sudah
   * ditegakkan KomunitasRoleGuard. Hanya entri ber-komunitasId = komunitasId; entri lama (NULL) tidak tampil. Tanpa email pelaku;
   * pencarian hanya pada nama pelaku.
   */
  async listForKomunitas(komunitasId: string, query: AuditFilter) {
    const page = query.page ?? 1;
    const pageSize = Math.min(query.pageSize ?? AUDIT_DEFAULT_PAGE_SIZE, AUDIT_KOMUNITAS_MAX_PAGE_SIZE);
    const where = this.buildWhere({ ...query, komunitasId }, true);
    // Pencarian nama tidak boleh dipakai menebak nama asli admin pusat: admin global hanya cocok bila juga anggota aktif komunitas ini.
    if (query.search?.trim()) {
      where.AND = [
        {
          actor: {
            is: {
              OR: [
                { globalRoles: { none: {} }, email: { not: escapeLike(SUPER_ADMIN_EMAIL), mode: 'insensitive' } },
                { memberships: { some: { komunitasId, status: 'ACTIVE' } } }
              ]
            }
          }
        }
      ];
    }
    const [rows, total] = await Promise.all([
      this.prisma.auditLog.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * pageSize,
        take: pageSize,
        select: ROW_SELECT
      }),
      this.prisma.auditLog.count({ where })
    ]);
    return { items: await this.toKomunitasItems(komunitasId, rows), total, page, pageSize };
  }

  /**
   * Pelaku yang bukan anggota aktif komunitas tetapi memegang peran admin global (atau akun Super Admin) tampil "Admin pusat", actorRole 'ADMIN',
   * tanpa id/nama asli. Dua kueri agregat untuk satu halaman (tanpa N+1). Diff lama->baru tetap ikut (sudah terredaksi oleh toItem).
   */
  private async toKomunitasItems(komunitasId: string, rows: AuditRow[]): Promise<AuditLogKomunitasItem[]> {
    const actorIds = [...new Set(rows.map((r) => r.actor?.id).filter((v): v is string => !!v))];
    const roleByUser = new Map<string, AuditActorRole>();
    const adminIds = new Set<string>();
    if (actorIds.length > 0) {
      const [members, admins] = await Promise.all([
        this.prisma.komunitasMembership.findMany({
          where: { komunitasId, userId: { in: actorIds }, status: 'ACTIVE' },
          select: { userId: true, role: true }
        }),
        this.prisma.user.findMany({
          where: {
            id: { in: actorIds },
            OR: [{ globalRoles: { some: {} } }, { email: ilikeEquals(SUPER_ADMIN_EMAIL) }]
          },
          select: { id: true }
        })
      ]);
      for (const m of members) {
        const cur = roleByUser.get(m.userId);
        if (!cur || cur === 'ADMIN' || ROLE_RANK[m.role] > ROLE_RANK[cur]) roleByUser.set(m.userId, m.role);
      }
      for (const a of admins) if (!roleByUser.has(a.id)) adminIds.add(a.id);
    }
    return rows.map((r) => {
      const { actor, ...rest } = toItem(r);
      if (!actor) return { ...rest, actor: null, actorRole: null };
      if (adminIds.has(actor.id)) return { ...rest, actor: { id: null, name: AUDIT_ADMIN_PUSAT_NAME }, actorRole: 'ADMIN' };
      return { ...rest, actor: { id: actor.id, name: actor.name }, actorRole: roleByUser.get(actor.id) ?? null };
    });
  }

  async actionsForKomunitas(komunitasId: string): Promise<{ items: string[] }> {
    const rows = await this.prisma.auditLog.findMany({
      where: { komunitasId },
      distinct: ['action'],
      select: { action: true },
      orderBy: { action: 'asc' }
    });
    return { items: rows.map((r) => r.action) };
  }

  async actions(user: AuthUser): Promise<{ items: string[] }> {
    const region = await this.readerRegion(user);
    const rows = await this.prisma.auditLog.findMany({
      ...(region ? { where: this.regionWhere(region) } : {}),
      distinct: ['action'],
      select: { action: true },
      orderBy: { action: 'asc' }
    });
    return { items: rows.map((r) => r.action) };
  }

  async findOne(id: string, user: AuthUser): Promise<AuditLogItem> {
    const region = await this.readerRegion(user);
    const row = await this.prisma.auditLog.findUnique({ where: { id }, select: ROW_SELECT });
    if (!row) throw new NotFoundException('Catatan audit tidak ditemukan');
    if (region) {
      if (!row.komunitasId) throw new ForbiddenException(AUDIT_LINTAS_KOMUNITAS_MESSAGE);
      await this.assertKomunitasInRegion(region, row.komunitasId);
    }
    return toItem(row);
  }

  /** Baris ekspor (maks AUDIT_EXPORT_MAX_ROWS) sesuai filter dan pagar wilayah pembaca. */
  private async loadExportRows(query: QueryAuditLogsDto, user: AuthUser) {
    const where = await this.scopedWhere(query, user);
    // Jejak ekspor menulis komunitasId (FK): komunitas dari query harus ada dulu (404), sesudah pagar wilayah (403).
    await assertKomunitasAdaUntukJejak(this.prisma, query.komunitasId);
    const rows = await this.prisma.auditLog.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: AUDIT_EXPORT_MAX_ROWS + 1,
      select: ROW_SELECT
    });
    const truncated = rows.length > AUDIT_EXPORT_MAX_ROWS;
    return { items: truncated ? rows.slice(0, AUDIT_EXPORT_MAX_ROWS) : rows, truncated };
  }

  /** Tanpa data pribadi: kata kunci pencarian hanya dicatat sebagai ada/tidak. `format` dicatat hanya untuk xlsx/pdf. */
  private async writeExportAudit(query: QueryAuditLogsDto, user: AuthUser, count: number, truncated: boolean, format?: 'xlsx' | 'pdf') {
    await this.prisma.auditLog.create({
      data: {
        actorId: user.id,
        action: 'AUDIT_LOGS_EXPORTED',
        entityType: 'AuditLog',
        entityId: user.id,
        komunitasId: query.komunitasId ?? null,
        diff: {
          action: query.action ?? null,
          entityType: query.entityType ?? null,
          entityId: query.entityId ?? null,
          actorId: query.actorId ?? null,
          komunitasId: query.komunitasId ?? null,
          dateFrom: query.dateFrom ?? null,
          dateTo: query.dateTo ?? null,
          hasSearch: !!query.search?.trim(),
          count,
          truncated,
          ...(format ? { format } : {})
        }
      }
    });
  }

  async exportCsv(query: QueryAuditLogsDto, user: AuthUser, now = new Date()): Promise<AuditLogsCsvExport> {
    const { items, truncated } = await this.loadExportRows(query, user);

    const lines = [['id', 'waktu', 'aksi', 'jenis_entitas', 'id_entitas', 'nama_pelaku', 'email_pelaku', 'ringkasan_diff'].join(',')];
    for (const r of items) {
      const diffText = r.diff === null ? '' : (JSON.stringify(redactDiff(r.diff)) ?? '').slice(0, AUDIT_DIFF_CSV_MAX_CHARS);
      lines.push(
        [r.id, r.createdAt.toISOString(), r.action, r.entityType, r.entityId, r.actor?.name ?? '', r.actor?.email ?? '', diffText]
          .map(csvCell)
          .join(',')
      );
    }

    await this.writeExportAudit(query, user, items.length, truncated);

    const day = now.toISOString().slice(0, 10);
    return { csv: `\ufeff${lines.join('\r\n')}\r\n`, filename: `jejak-audit-${day}.csv`, count: items.length, truncated };
  }

  /** Admin A1 (D6): ekspor Excel/PDF dengan isi yang sama dengan CSV. Batas 10.000 baris; `truncated` bila terpotong. */
  async exportFile(query: QueryAuditLogsDto, user: AuthUser, format: 'xlsx' | 'pdf', now = new Date()) {
    const { items, truncated } = await this.loadExportRows(query, user);
    const day = now.toISOString().slice(0, 10);
    const subtitle = [`Dibuat ${day}`];
    if (query.dateFrom || query.dateTo) subtitle.unshift(`Periode ${query.dateFrom ?? '...'} sampai ${query.dateTo ?? '...'}`);
    if (truncated) subtitle.push(`Dibatasi ${AUDIT_EXPORT_MAX_ROWS.toLocaleString('id-ID')} baris pertama.`);
    const table: ExportTable = {
      title: 'Jejak Audit',
      subtitle,
      kpis: [{ label: 'Jumlah catatan', value: String(items.length) }],
      columns: [
        { key: 'waktu', header: 'Waktu', width: 22 },
        { key: 'aksi', header: 'Aksi', width: 28 },
        { key: 'entitas', header: 'Entitas', width: 22 },
        { key: 'pelaku', header: 'Pelaku', width: 22 },
        { key: 'komunitas', header: 'Komunitas', width: 24 },
        { key: 'diff', header: 'Ringkasan perubahan', width: 50 }
      ],
      rows: items.map((r) => ({
        waktu: r.createdAt.toISOString().replace('T', ' ').slice(0, 19),
        aksi: r.action,
        entitas: `${r.entityType} ${r.entityId}`,
        pelaku: r.actor?.name ?? '',
        komunitas: r.komunitas?.name ?? '',
        diff: r.diff === null ? '' : (JSON.stringify(redactDiff(r.diff)) ?? '').slice(0, AUDIT_DIFF_CSV_MAX_CHARS)
      }))
    };
    const buffer = await renderExport(format, table);
    await this.writeExportAudit(query, user, items.length, truncated, format);
    return {
      buffer,
      filename: exportFilename('jejak-audit', day, null, format),
      contentType: EXPORT_MIME[format],
      count: items.length,
      truncated
    };
  }
}

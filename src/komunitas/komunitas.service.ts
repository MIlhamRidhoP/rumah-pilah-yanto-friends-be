import { loadKomunitasDefaults } from './komunitas-defaults';
import { ANOMALY_OVERRIDE_COLUMNS, ANOMALY_OVERRIDE_KEYS, effectiveAnomalyRules, loadGlobalAnomalyRules } from './anomali-rules';
import { buatSandiSementara } from '../common/sandi';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
  UnauthorizedException
} from '@nestjs/common';
import {
  hashPassword,
  KomunitasRole,
  NotificationType,
  Prisma,
  RewardDisplay,
  VerificationStatus,
  verifyPassword,
  WasteFacility
} from '@green-community/database';
import { createHash } from 'node:crypto';
import type { AuthUser } from '@green-community/types';
import { bolehBacaKomunitas } from '../common/guards/komunitas-baca.guard';
import { AuthService } from '../auth/auth.service';
import { NotificationsService } from '../notifications/notifications.service';
import { changedFields } from '../audit-log/audit-diff';
import { PrismaService } from '../prisma/prisma.service';
import { AddMemberDto } from './dto/add-member.dto';
import { assertStaffQuota, isStaffRole, staffCounts } from './kuota-staf';
import { lockStaffChange as lockStaffChangeShared } from './staf-terakhir';
import { ADMIN_MEMORY_SORTS, loadAdminMetrics, needsAttention, resolveAdminPeriod } from './komunitas-admin-metrics';
import { activePengurusUserIds, adminReason, isAdminActor, notifyPengurusAdminChange, withAdminMark } from '../common/admin-ubah-data';
import { depositDateWhere, round2, startOfMonthWib } from '../common/report-metrics';
import {
  EXPORT_MAX_ROWS,
  EXPORT_MIME,
  exportFilename,
  limitRows,
  renderExport,
  type ExportFormat,
  type ExportTable
} from '../common/export-file';
import { CreateLinkDto } from './dto/create-link.dto';
import { DeleteKomunitasDto } from './dto/delete-komunitas.dto';
import { RegisterKomunitasDto } from './dto/register-komunitas.dto';
import { ResubmitKomunitasDto, ResubmitKomunitasPreviewDto } from './dto/resubmit-komunitas.dto';
import { PESAN_ALASAN_TOLAK, ResolveJoinRequestDto } from './dto/resolve-join-request.dto';
import { PESAN_ALASAN_KELUARKAN } from './dto/remove-member.dto';
import { UpdateMemberRoleDto } from './dto/update-member-role.dto';
import { RespondInvitationDto } from './dto/respond-invitation.dto';
import { SuspendKomunitasDto } from './dto/suspend-komunitas.dto';
import { UpdateKomunitasDto } from './dto/update-komunitas.dto';
import { UpdateLinkDto } from './dto/update-link.dto';
import { UpdateWithdrawRuleDto } from './dto/update-withdraw-rule.dto';
import { UpdateMemberWithdrawExemptDto } from './dto/update-member-withdraw-exempt.dto';
import { PESAN_ALASAN_NONAKTIF, UpdateMemberStatusDto } from './dto/update-member-status.dto';
import { VerifyKomunitasDto } from './dto/verify-komunitas.dto';
import { WasteCatalogService } from '../waste-catalog/waste-catalog.service';
import { emailInsensitive, findUserIdByEmail, normalizeEmail } from '../common/email';
import {
  assertAdminRegionForKomunitas,
  assertAdminRegionScope,
  assertRegionalAdminHasScope,
  getAdminScope,
  isSuperAdmin
} from '../common/super-admin';
import { komunitasInRegion, regionScopeForActor } from '../common/admin-wilayah';
import { PENDING_OLDER_THAN_DAYS } from '../waste-transactions/waste-transactions-ringkasan.service';
import { isSelfReportEnabledForKomunitas } from '../waste-transactions/self-report.flag';
import { PointsWalletService } from '../points-wallet/points-wallet.service';
import { SavingsService } from '../savings/savings.service';
import { AUTH_ERROR_CODE, coded } from '../auth/auth-error-code';
import { ulangBilaBentrokUnik } from '../common/retry-unik';
import { ilikeContains, ilikeEquals } from '../common/teks-like';

interface ListKomunitasQuery {
  /** UA02: true untuk pemanggil non-admin; hanya komunitas APPROVED (filter verificationStatus kiriman diabaikan). */
  publicOnly?: boolean;
  /** Keputusan tim No. 23: id admin pemanggil agar Admin Wilayah dengan regionScope hanya melihat wilayah tugasnya. */
  adminActorId?: string;
  search?: string;
  verificationStatus?: VerificationStatus;
  kecamatan?: string;
  /** Tambahan (admin saja): 'true' = hanya yang disuspend, 'false' = hanya yang tidak. Lainnya/kosong = semua (bawaan). */
  suspended?: string;
  /** Admin A2 (admin saja): mode tampilan hadiah komunitas. */
  rewardDisplay?: string;
  /** Admin A2 (admin saja): 'true' = hanya yang perlu perhatian (logika `attention()`), 'false' = hanya yang tidak. */
  attention?: string;
  /** Admin A2: periode agregat berat/setoran, tanggal WIB YYYY-MM-DD; bawaan bulan ini (A2-D7). */
  dateFrom?: string;
  dateTo?: string;
  sortBy?: string;
  sortOrder?: string;
  page?: number;
  pageSize?: number;
}

const KOMUNITAS_RESTORE_WINDOW_DAYS = 30;
const KOMUNITAS_RESTORE_WINDOW_MS = KOMUNITAS_RESTORE_WINDOW_DAYS * 24 * 60 * 60 * 1000;
const KOMUNITAS_SORT_FIELDS = ['name', 'verificationStatus', 'createdAt'] as const;
const DELETED_KOMUNITAS_SORT_FIELDS = ['name', 'verificationStatus', 'deletedAt'] as const;

function resolveSort<F extends string>(allowed: readonly F[], sortBy: string | undefined, sortOrder: string | undefined, fallback: F) {
  const field = allowed.find((f) => f === sortBy) ?? fallback;
  const order: 'asc' | 'desc' = sortOrder === 'asc' ? 'asc' : 'desc';
  return { [field]: order } as Record<F, 'asc' | 'desc'>;
}

const ROLE_PREFIX: Record<KomunitasRole, string> = {
  PENGURUS: 'PGR',
  PETUGAS: 'PTG',
  ANGGOTA: 'AGT'
};

/**
 * Bagian slug pada kode anggota. Slug sampai 12 karakter dipakai utuh (slug unik, jadi awalan unik). Slug lebih panjang dipotong 8
 * karakter + hash 4 heksa dari slug LENGKAP, supaya dua komunitas dengan awalan slug yang sama tidak berbagi awalan dan urutan.
 * Kode yang sudah ada tidak diubah (hanya kode baru memakai aturan ini).
 */
export function awalanKodeKomunitas(slug: string): string {
  const up = slug.toUpperCase();
  if (up.length <= 12) return up;
  return `${up.slice(0, 8)}${createHash('sha1').update(slug).digest('hex').slice(0, 4).toUpperCase()}`;
}

function countDistinctMembers(memberships: { userId: string }[]): number {
  return new Set(memberships.map((m) => m.userId)).size;
}

function toSlug(name: string): string {
  return name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '');
}

@Injectable()
export class KomunitasService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly authService: AuthService,
    private readonly notifications: NotificationsService,
    private readonly wasteCatalog: WasteCatalogService,
    @Optional() private readonly savings?: SavingsService,
    @Optional() private readonly pointsWallet?: PointsWalletService
  ) {}

  /** Cakupan dan filter daftar komunitas (dipakai daftar dan ekspor Admin): pagar wilayah, filter publik/admin. */
  private async resolveListWhere(query: ListKomunitasQuery): Promise<Prisma.KomunitasWhereInput> {
    // Keputusan tim No. 23: bila pemanggil adalah Admin Wilayah dengan regionScope, batasi daftar ke kecamatannya.
    let scopedKecamatan: string | null = null;
    if (!query.publicOnly && query.adminActorId) {
      const scope = await getAdminScope(this.prisma, query.adminActorId);
      assertRegionalAdminHasScope(scope); // butir 2: REGIONAL_ADMIN tanpa regionScope ditolak 403
      if (!scope.isSuperAdmin && scope.regionScope) scopedKecamatan = scope.regionScope;
    }

    if (!query.publicOnly && query.rewardDisplay && !['POINTS', 'RUPIAH', 'BOTH'].includes(query.rewardDisplay)) {
      throw new BadRequestException('rewardDisplay harus POINTS, RUPIAH, atau BOTH');
    }
    const where: Prisma.KomunitasWhereInput = {
      deletedAt: null,
      ...(query.search ? { OR: [{ name: ilikeContains(query.search) }, { address: ilikeContains(query.search) }] } : {}),
      ...(query.publicOnly
        ? { verificationStatus: 'APPROVED' as const }
        : query.verificationStatus
          ? { verificationStatus: query.verificationStatus }
          : {}),
      ...(scopedKecamatan ? { kecamatan: ilikeEquals(scopedKecamatan) } : query.kecamatan ? { kecamatan: query.kecamatan } : {}),
      ...(!query.publicOnly && query.suspended === 'true' ? { suspendedAt: { not: null } } : {}),
      ...(!query.publicOnly && query.suspended === 'false' ? { suspendedAt: null } : {}),
      ...(!query.publicOnly && query.rewardDisplay ? { rewardDisplay: query.rewardDisplay as RewardDisplay } : {})
    };
    return where;
  }

  async list(query: ListKomunitasQuery) {
    const page = query.page && query.page > 0 ? query.page : 1;
    const pageSize = query.pageSize && query.pageSize > 0 ? query.pageSize : 20;

    const where = await this.resolveListWhere(query);

    // Versi Admin (Admin A2): setiap baris diperkaya agregat periode + penanda perhatian; filter attention dan sort agregat dihitung batch.
    if (!query.publicOnly) return this.listAdminRows(where, query, page, pageSize);

    const [items, total] = await Promise.all([
      this.prisma.komunitas.findMany({
        where,
        skip: (page - 1) * pageSize,
        take: pageSize,
        orderBy: resolveSort(KOMUNITAS_SORT_FIELDS, query.sortBy, query.sortOrder, 'createdAt'),
        // B-8: daftar publik hanya memuat kolom profil publik (allowlist); kolom internal (contactPhone, documents, verifiedById,
        // suspendedById, anomaly*, maxPetugas/maxPengurus, batas koreksi, dst.) hanya lewat konsol Admin atau detail untuk staf.
        select: {
          id: true,
          name: true,
          slug: true,
          description: true,
          photoUrl: true,
          kecamatan: true,
          kelurahan: true,
          address: true,
          lat: true,
          lng: true,
          facilities: true,
          verificationStatus: true,
          rewardDisplay: true,
          contactName: true,
          suspendedAt: true,
          createdAt: true,
          updatedAt: true,
          memberships: { where: { status: 'ACTIVE' }, select: { userId: true } }
        }
      }),
      this.prisma.komunitas.count({ where })
    ]);

    return {
      items: items.map((k) => ({ ...k, memberCount: countDistinctMembers(k.memberships), memberships: undefined })),
      total,
      page,
      pageSize
    };
  }

  /** Semua baris komunitas (versi Admin) yang cocok dengan `where`, sudah diperkaya agregat dan tersaring/terurut. Lima kueri agregat batch. */
  private async adminRows(where: Prisma.KomunitasWhereInput, query: ListKomunitasQuery, dbPage?: { skip: number; take: number }) {
    const period = resolveAdminPeriod(query.dateFrom, query.dateTo);
    const order: 'asc' | 'desc' = query.sortOrder === 'asc' ? 'asc' : 'desc';
    const memorySort = ADMIN_MEMORY_SORTS.find((f) => f === query.sortBy);
    const attentionFilter = query.attention === 'true' ? true : query.attention === 'false' ? false : null;
    // Halaman dipotong di DB hanya bila tidak ada filter/sort agregat; selain itu seluruh himpunan diperkaya lalu dipotong di memori.
    const paged = !!dbPage && !memorySort && attentionFilter === null;
    const komunitas = await this.prisma.komunitas.findMany({
      where,
      ...(paged ? { skip: dbPage!.skip, take: dbPage!.take } : {}),
      orderBy: [resolveSort(KOMUNITAS_SORT_FIELDS, query.sortBy, query.sortOrder, 'createdAt'), { id: 'asc' as const }],
      include: { memberships: { where: { status: 'ACTIVE' }, select: { userId: true } } }
    });
    const metrics = await loadAdminMetrics(
      this.prisma,
      komunitas.map((k) => k.id),
      period
    );
    let rows = komunitas.map((k) => {
      const m = metrics.get(k.id)!;
      const suspended = k.suspendedAt !== null;
      return {
        ...k,
        memberships: undefined,
        memberCount: countDistinctMembers(k.memberships),
        weightKg: m.weightKg,
        depositCount: m.depositCount,
        pendingCount: m.pendingCount,
        pendingOlderThan48h: m.pendingOlderThan48h,
        noActiveStaff: m.noActiveStaff,
        attention: needsAttention({
          verificationStatus: k.verificationStatus,
          pendingOlderThan48h: m.pendingOlderThan48h,
          noActiveStaff: m.noActiveStaff,
          suspended
        })
      };
    });
    if (attentionFilter !== null) rows = rows.filter((r) => r.attention === attentionFilter);
    if (memorySort) {
      rows.sort((a, b) => (order === 'asc' ? 1 : -1) * ((a[memorySort] as number) - (b[memorySort] as number)) || a.id.localeCompare(b.id));
    }
    return { rows, period, paged };
  }

  private async listAdminRows(where: Prisma.KomunitasWhereInput, query: ListKomunitasQuery, page: number, pageSize: number) {
    const skip = (page - 1) * pageSize;
    const { rows, period, paged } = await this.adminRows(where, query, { skip, take: pageSize });
    const total = paged ? await this.prisma.komunitas.count({ where }) : rows.length;
    return {
      items: paged ? rows : rows.slice(skip, skip + pageSize),
      total,
      page,
      pageSize,
      period: { dateFrom: period.dateFrom, dateTo: period.dateTo }
    };
  }

  /**
   * Jelajah Komunitas (PWA Anggota, Linkage): komunitas lain yang bisa dilihat/diikuti. Hanya yang disetujui, tidak dihapus, tidak
   * disuspend; komunitas tempat pemanggil sudah menjadi anggota aktif dikecualikan. Hanya kolom profil publik: tanpa dokumen, narahubung,
   * nomor, alamat lengkap, atau koordinat. `totalPoints` = poin EARN sepanjang waktu (angka yang sama dengan papan peringkat komunitas).
   * `joinRequestPending` = pemanggil sudah punya permintaan bergabung yang menunggu. Urut nama; `search` mencocokkan nama/kelurahan/kecamatan.
   */
  async jelajah(user: AuthUser, query: { search?: string; kecamatan?: string; page?: number; pageSize?: number }) {
    const page = query.page && query.page > 0 ? query.page : 1;
    const pageSize = query.pageSize && query.pageSize > 0 ? Math.min(query.pageSize, 50) : 20;
    const mine = [...new Set(user.memberships.map((m) => m.komunitasId))];
    const search = query.search?.trim();
    const where: Prisma.KomunitasWhereInput = {
      deletedAt: null,
      suspendedAt: null,
      verificationStatus: 'APPROVED',
      ...(mine.length ? { id: { notIn: mine } } : {}),
      ...(query.kecamatan ? { kecamatan: ilikeEquals(query.kecamatan) } : {}),
      ...(search
        ? {
            OR: [{ name: ilikeContains(search) }, { kelurahan: ilikeContains(search) }, { kecamatan: ilikeContains(search) }]
          }
        : {})
    };
    const [rows, total] = await Promise.all([
      this.prisma.komunitas.findMany({
        where,
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
        skip: (page - 1) * pageSize,
        take: pageSize,
        select: {
          id: true,
          name: true,
          photoUrl: true,
          kecamatan: true,
          kelurahan: true,
          memberships: { select: { id: true, userId: true, status: true } }
        }
      }),
      this.prisma.komunitas.count({ where })
    ]);
    const ids = rows.map((r) => r.id);
    const membershipIds = rows.flatMap((r) => r.memberships.map((m) => m.id));
    const [points, pending] = await Promise.all([
      membershipIds.length
        ? this.prisma.pointsLedgerEntry.groupBy({
            by: ['membershipId'],
            where: { type: 'EARN', membershipId: { in: membershipIds } },
            _sum: { points: true }
          })
        : Promise.resolve([]),
      ids.length
        ? this.prisma.komunitasJoinRequest.findMany({
            where: { userId: user.id, status: 'PENDING', komunitasId: { in: ids } },
            select: { komunitasId: true }
          })
        : Promise.resolve([])
    ]);
    const pointsByMembership = new Map(points.map((p) => [p.membershipId, Number(p._sum.points ?? 0)]));
    const pendingIds = new Set(pending.map((p) => p.komunitasId));
    return {
      items: rows.map((r) => ({
        id: r.id,
        name: r.name,
        photoUrl: r.photoUrl,
        kecamatan: r.kecamatan,
        kelurahan: r.kelurahan,
        memberCount: countDistinctMembers(r.memberships.filter((m) => m.status === 'ACTIVE')),
        totalPoints: r.memberships.reduce((sum, m) => sum + (pointsByMembership.get(m.id) ?? 0), 0),
        joinRequestPending: pendingIds.has(r.id)
      })),
      total,
      page,
      pageSize
    };
  }

  /**
   * Komunitas yang perlu perhatian admin (hanya baca). Kriteria memakai aturan yang sudah ada: setoran SUBMITTED belum dihapus,
   * "lama" = createdAt lebih dari 48 jam (PENDING_OLDER_THAN_DAYS), staf = keanggotaan PETUGAS/PENGURUS ACTIVE, suspend = suspendedAt.
   * Hanya komunitas APPROVED yang belum dihapus. Admin Wilayah: sewilayah; REGIONAL_ADMIN tanpa regionScope 403. Empat kueri, tanpa N+1.
   */
  async attention(actorId: string, now = new Date()) {
    const region = await regionScopeForActor(this.prisma, actorId);
    const cutoff = new Date(now.getTime() - PENDING_OLDER_THAN_DAYS * 24 * 60 * 60 * 1000);
    const base: Prisma.KomunitasWhereInput = {
      deletedAt: null,
      verificationStatus: 'APPROVED',
      ...(region ? komunitasInRegion(region) : {})
    };
    const pendingWhere: Prisma.WasteTransactionWhereInput = { status: 'SUBMITTED', deletedAt: null, komunitas: base };
    const [komunitas, pending, older, staff] = await Promise.all([
      this.prisma.komunitas.findMany({
        where: base,
        select: { id: true, name: true, kecamatan: true, suspendedAt: true },
        orderBy: { name: 'asc' }
      }),
      this.prisma.wasteTransaction.groupBy({ by: ['komunitasId'], where: pendingWhere, _count: { _all: true } }),
      this.prisma.wasteTransaction.groupBy({
        by: ['komunitasId'],
        where: { ...pendingWhere, createdAt: { lt: cutoff } },
        _count: { _all: true }
      }),
      this.prisma.komunitasMembership.groupBy({
        by: ['komunitasId'],
        where: { status: 'ACTIVE', role: { in: ['PETUGAS', 'PENGURUS'] }, komunitas: base },
        _count: { _all: true }
      })
    ]);
    const pendingBy = new Map(pending.map((r) => [r.komunitasId, r._count._all]));
    const olderBy = new Map(older.map((r) => [r.komunitasId, r._count._all]));
    const withStaff = new Set(staff.map((r) => r.komunitasId));
    const items = komunitas
      .map((k) => ({
        komunitasId: k.id,
        name: k.name,
        kecamatan: k.kecamatan,
        pendingCount: pendingBy.get(k.id) ?? 0,
        pendingOlderThan48h: olderBy.get(k.id) ?? 0,
        noActiveStaff: !withStaff.has(k.id),
        suspended: k.suspendedAt !== null
      }))
      // Predikat bersama dengan daftar admin (komunitas-admin-metrics.needsAttention); himpunan dasar sudah APPROVED.
      .filter((i) => needsAttention({ verificationStatus: 'APPROVED', ...i }));
    return { items, total: items.length };
  }

  /** Hitungan komunitas untuk konsol admin. Semua tidak termasuk yang terhapus; `deleted` hanya Super Admin (null untuk Admin Wilayah). */
  async statsAdmin(actorId: string) {
    const region = await regionScopeForActor(this.prisma, actorId);
    const scoped: Prisma.KomunitasWhereInput = region ? komunitasInRegion(region) : {};
    const live: Prisma.KomunitasWhereInput = { ...scoped, deletedAt: null };
    const [total, approved, pending, rejected, suspended, deleted] = await Promise.all([
      this.prisma.komunitas.count({ where: live }),
      this.prisma.komunitas.count({ where: { ...live, verificationStatus: 'APPROVED' } }),
      this.prisma.komunitas.count({ where: { ...live, verificationStatus: { in: ['PENDING', 'REVIEW'] } } }),
      this.prisma.komunitas.count({ where: { ...live, verificationStatus: 'REJECTED' } }),
      this.prisma.komunitas.count({ where: { ...live, suspendedAt: { not: null } } }),
      region ? Promise.resolve(null) : this.prisma.komunitas.count({ where: { deletedAt: { not: null } } })
    ]);
    return { total, approved, pending, rejected, suspended, deleted };
  }

  /**
   * Narahubung komunitas (nama dan nomor) untuk tombol WhatsApp Pasar, dengan turunan yang SAMA seperti profil komunitas: override teks, lalu anggota
   * narahubung AKTIF (nomor hanya bila `phonePublic`). Dipakai oleh pembeli; tidak ada endpoint publik yang mengembalikannya.
   */
  async getNarahubung(komunitasId: string): Promise<{ name: string | null; phone: string | null }> {
    const k = await this.prisma.komunitas.findUnique({
      where: { id: komunitasId },
      select: {
        contactName: true,
        contactPhone: true,
        contactMembership: { select: { status: true, user: { select: { name: true, phone: true, phonePublic: true } } } }
      }
    });
    if (!k) return { name: null, phone: null };
    const cm = k.contactMembership && k.contactMembership.status === 'ACTIVE' ? k.contactMembership : null;
    return {
      name: k.contactName?.trim() || cm?.user.name || null,
      phone: k.contactPhone?.trim() || (cm?.user.phonePublic ? cm.user.phone : null) || null
    };
  }

  async findOne(id: string) {
    const komunitas = await this.prisma.komunitas.findUnique({
      where: { id },
      include: {
        memberships: { where: { status: 'ACTIVE' }, select: { userId: true } },
        contactMembership: {
          select: {
            id: true,
            role: true,
            status: true,
            user: { select: { id: true, name: true, avatarUrl: true, phone: true, phonePublic: true } }
          }
        }
      }
    });
    if (!komunitas || komunitas.deletedAt) throw new NotFoundException('Komunitas tidak ditemukan');

    let suspensionReason: string | null = null;
    let suspendedByName: string | null = null;
    if (komunitas.suspendedAt) {
      const log = await this.prisma.auditLog.findFirst({
        where: { entityType: 'Komunitas', entityId: id, action: 'KOMUNITAS_SUSPEND' },
        orderBy: { createdAt: 'desc' },
        include: { actor: { select: { name: true } } }
      });
      const diff = (log?.diff ?? null) as unknown as { reason?: string | null } | null;
      suspensionReason = diff?.reason ?? null;
      suspendedByName = log?.actor?.name ?? null;
    }

    const cm = komunitas.contactMembership;
    const contactMember = cm
      ? {
          membershipId: cm.id,
          userId: cm.user.id,
          name: cm.user.name,
          avatarUrl: cm.user.avatarUrl,
          role: cm.role,
          isActive: cm.status === 'ACTIVE'
        }
      : null;

    // A deactivated narahubung must not keep leaking its name/phone publicly — only the
    // pengurus edit form still sees `contactMember` (with isActive: false) so it can prompt
    // for a replacement.
    const activeCm = cm && cm.status === 'ACTIVE' ? cm : null;

    // The free-text columns are an optional override; fall back to the linked member,
    // and only expose that member's phone when they opted in.
    const derivedName = komunitas.contactName?.trim() || activeCm?.user.name || null;
    const derivedPhone = komunitas.contactPhone?.trim() || (activeCm?.user.phonePublic ? activeCm.user.phone : null) || null;

    return {
      ...komunitas,
      contactMembership: undefined,
      // Raw override the pengurus edit form binds to (distinct from the derived value below).
      contactPhoneOverride: komunitas.contactPhone,
      // UY07: nama narahubung bebas (override) mentah untuk form Profil Komunitas; null = memakai nama anggota narahubung.
      contactNameOverride: komunitas.contactName?.trim() || null,
      contactName: derivedName,
      contactPhone: derivedPhone,
      contactMember,
      memberCount: countDistinctMembers(komunitas.memberships),
      memberships: undefined,
      suspensionReason,
      suspendedByName
    };
  }

  /**
   * B06: GET /komunitas/:id per pemanggil (allowlist, pola P6). Admin global mendapat bentuk lengkap `findOne` (konsol admin memakai
   * `suspensionReason`, `suspendedByName`, dst.). Pengurus aktif komunitas itu juga mendapat kolom yang diikat form Profil Komunitas
   * (`contactPhoneOverride`, `contactMembershipId`, narahubung nonaktif). Pengguna login lain hanya mendapat kolom profil publik:
   * tanpa `documents`, `verifiedAt`, `verifiedById`, `suspendedById`, `suspendedByName`, `suspensionReason`, `deletedAt`.
   */
  /** Perubahan harga katalog terakhir milik komunitas (riwayat harga item katalog komunitas ini); null bila belum pernah berubah. */
  private async lastPriceChangeAt(komunitasId: string): Promise<string | null> {
    const agg = await this.prisma.wasteCatalogPriceHistory.aggregate({
      where: { item: { komunitasId } },
      _max: { effectiveDate: true }
    });
    return agg._max.effectiveDate?.toISOString() ?? null;
  }

  private async adminInRegion(viewer: AuthUser, komunitasId: string): Promise<boolean> {
    try {
      await assertAdminRegionForKomunitas(this.prisma, viewer, komunitasId);
      return true;
    } catch (e) {
      if (e instanceof ForbiddenException) return false;
      throw e;
    }
  }

  /**
   * Admin A2 (butir 11): tambahan detail untuk tab Ringkasan (agregat bulan ini WIB + penanda perhatian) dan Pengaturan (ambang anomali
   * EFEKTIF, bukan hanya kolom mentah). Tab Anggota memakai GET :id/members; tab Riwayat memakai name-history, facility-history, dan
   * GET /audit-logs?komunitasId= (tanpa menggandakan jejak di sini).
   */
  private async adminDetailExtras(k: Awaited<ReturnType<KomunitasService['findOne']>>) {
    const period = resolveAdminPeriod();
    const m = (await loadAdminMetrics(this.prisma, [k.id], period)).get(k.id)!;
    const anomalyEff = effectiveAnomalyRules(await loadGlobalAnomalyRules(this.prisma), k);
    return {
      ringkasan: {
        period: { dateFrom: period.dateFrom, dateTo: period.dateTo },
        ...m,
        memberCount: k.memberCount,
        attention: needsAttention({
          verificationStatus: k.verificationStatus,
          pendingOlderThan48h: m.pendingOlderThan48h,
          noActiveStaff: m.noActiveStaff,
          suspended: k.suspendedAt !== null
        })
      },
      anomalyEffective: {
        unusualWeightKg: anomalyEff.unusualWeightKg,
        pendingDays: anomalyEff.pendingDays,
        correctionsPerDeposit: anomalyEff.correctionsPerDeposit,
        correctionsPerRecorder: anomalyEff.correctionsPerRecorder,
        paperDiffTolerance: anomalyEff.paperDiffTolerance,
        overridden: anomalyEff.overridden
      }
    };
  }

  async findOneForViewer(id: string, viewer: AuthUser) {
    const k = await this.findOne(id);
    // Butir 8: Admin Wilayah (regionScope) hanya mendapat bentuk lengkap untuk komunitas sewilayah. Di luar wilayah ia diperlakukan seperti
    // pengguna login biasa (hanya profil publik tanpa dokumen/alasan suspend), bukan 403, karena profil publik memang terbuka.
    if (viewer.globalRole && (await this.adminInRegion(viewer, id))) {
      return {
        ...k,
        diLuarWilayah: false,
        lastPriceChangeAt: await this.lastPriceChangeAt(id),
        ...(await staffCounts(this.prisma, id)),
        ...(await this.adminDetailExtras(k))
      };
    }

    const isPengurus = viewer.memberships.some((m) => m.komunitasId === id && m.role === 'PENGURUS');
    const base = {
      id: k.id,
      name: k.name,
      slug: k.slug,
      description: k.description,
      photoUrl: k.photoUrl,
      kecamatan: k.kecamatan,
      kelurahan: k.kelurahan,
      address: k.address,
      lat: k.lat,
      lng: k.lng,
      facilities: k.facilities,
      verificationStatus: k.verificationStatus,
      rewardDisplay: k.rewardDisplay,
      withdrawMinDeposits: k.withdrawMinDeposits,
      // Pengurus tahap 2: batas nominal pencairan (null = tanpa batas); anggota perlu tahu sebelum mengajukan.
      withdrawMinAmount: k.withdrawMinAmount,
      withdrawMaxAmount: k.withdrawMaxAmount,
      selfReportEnabled: isSelfReportEnabledForKomunitas(k.selfReportEnabled),
      backdateLimitDays: k.backdateLimitDays,
      correctionLimitDays: k.correctionLimitDays,
      pengurusCorrectionLimitDays: k.pengurusCorrectionLimitDays,
      pengurusCorrectionNeedsApproval: k.pengurusCorrectionNeedsApproval,
      pengurusCanDeleteDeposits: k.pengurusCanDeleteDeposits,
      contactName: k.contactName,
      contactPhone: k.contactPhone,
      // Narahubung yang sudah nonaktif hanya ditampilkan ke pengurus (form meminta penggantinya).
      contactMember: isPengurus || k.contactMember?.isActive ? k.contactMember : null,
      memberCount: k.memberCount,
      suspendedAt: k.suspendedAt,
      createdAt: k.createdAt,
      updatedAt: k.updatedAt
    };
    // B-8: yang bukan anggota komunitas ini (aktif maupun nonaktif) hanya mendapat profil publik, tanpa aturan internal
    // (batas hari, kebijakan Pengurus, batas pencairan, sakelar).
    const isMember =
      viewer.memberships.some((m) => m.komunitasId === id) || (viewer.inactiveMemberships ?? []).some((m) => m.komunitasId === id);
    if (!isMember) {
      return {
        id: base.id,
        name: base.name,
        slug: base.slug,
        description: base.description,
        photoUrl: base.photoUrl,
        kecamatan: base.kecamatan,
        kelurahan: base.kelurahan,
        address: base.address,
        lat: base.lat,
        lng: base.lng,
        facilities: base.facilities,
        verificationStatus: base.verificationStatus,
        rewardDisplay: base.rewardDisplay,
        contactName: base.contactName,
        contactPhone: base.contactPhone,
        contactMember: base.contactMember,
        memberCount: base.memberCount,
        suspendedAt: base.suspendedAt,
        createdAt: base.createdAt,
        updatedAt: base.updatedAt,
        // Admin Wilayah di luar wilayahnya hanya mendapat profil publik; penanda ini agar FE menampilkan pesannya.
        ...(viewer.globalRole ? { diLuarWilayah: true } : {})
      };
    }
    const isStaff = isPengurus || viewer.memberships.some((m) => m.komunitasId === id && m.role === 'PETUGAS');
    // Admin A1 (D4): ambang anomali yang ditampilkan = nilai efektif (timpaan komunitas atau bawaan global Admin).
    const anomalyEff = effectiveAnomalyRules(await loadGlobalAnomalyRules(this.prisma), k);
    // Izin Petugas mencatat Setoran Bank terlihat staf (Petugas perlu tahu mengapa tombolnya terkunci).
    const withStaff = isStaff
      ? {
          ...base,
          petugasCanRecordCashSettlement: k.petugasCanRecordCashSettlement,
          cashSettlementReminderDays: k.cashSettlementReminderDays,
          // Pengurus tahap 4: ambang berat tidak lazim (kg), terlihat semua staf.
          unusualWeightKg: anomalyEff.unusualWeightKg
        }
      : base;
    if (!isPengurus) return withStaff;
    return {
      ...withStaff,
      cashSettlementRounding: k.cashSettlementRounding,
      pengurusCanResetPassword: k.pengurusCanResetPassword,
      // Pengurus tahap 5: notifikasi harga + ambang anomali (hanya Pengurus).
      priceChangeNotify: k.priceChangeNotify,
      anomalyPendingDays: anomalyEff.pendingDays,
      anomalyCorrectionsPerDeposit: anomalyEff.correctionsPerDeposit,
      anomalyCorrectionsPerRecorder: anomalyEff.correctionsPerRecorder,
      anomalyPaperDiffTolerance: anomalyEff.paperDiffTolerance,
      anomalyOverrideKeys: anomalyEff.overridden,
      lastPriceChangeAt: await this.lastPriceChangeAt(id),
      // Kuota akun staf: hanya Pengurus komunitas ini dan admin global (bukan profil publik).
      maxPetugas: k.maxPetugas,
      maxPengurus: k.maxPengurus,
      // Pengurus tahap 6: batas atas poin per event yang boleh ditentukan Pengurus (diatur Admin).
      eventPointsMax: k.eventPointsMax,
      ...(await staffCounts(this.prisma, id)),
      contactPhoneOverride: k.contactPhoneOverride,
      contactNameOverride: k.contactNameOverride,
      contactMembershipId: k.contactMembershipId
    };
  }

  /**
   * Pendaftaran komunitas (publik). Admin A2 (butir 6): bila pemanggil membawa token Admin Wilayah (jalur Tambah komunitas di konsol Admin),
   * kecamatan wajib di dalam wilayah tugasnya (403 bila di luar atau Admin Wilayah tanpa wilayah). Pendaftar publik/Pengurus tidak terkena.
   */
  async register(dto: RegisterKomunitasDto, actor?: AuthUser | null) {
    if (actor?.globalRole) await assertAdminRegionScope(this.prisma, actor.id, dto.kecamatan);
    // A06: email disimpan huruf kecil; duplikat dicek tanpa peduli huruf besar-kecil.
    const email = normalizeEmail(dto.email);
    const existingUser = await this.prisma.user.findFirst({
      where: { OR: [{ email: emailInsensitive(email) }, { phone: dto.contactPhone }] }
    });
    if (existingUser) {
      const emailTaken = existingUser.email.toLowerCase() === email;
      throw coded(
        BadRequestException,
        emailTaken ? 'Email sudah terdaftar' : 'Nomor telepon sudah terdaftar',
        emailTaken ? AUTH_ERROR_CODE.EMAIL_TAKEN : AUTH_ERROR_CODE.PHONE_TAKEN
      );
    }

    // Admin A5 (A5-D4): bawaan platform berlaku hanya untuk komunitas BARU; komunitas lama tidak berubah.
    const platformDefaults = await loadKomunitasDefaults(this.prisma);
    const passwordHash = hashPassword(dto.password);
    let komunitas;
    const maxAttempts = 8;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      let slug = toSlug(dto.komunitasName);
      let suffix = 1;
      // eslint-disable-next-line no-constant-condition
      while (true) {
        const existing = await this.prisma.komunitas.findUnique({ where: { slug } });
        if (!existing) break;
        suffix += 1;
        slug = `${toSlug(dto.komunitasName)}-${suffix}`;
      }

      let memberCode = `${ROLE_PREFIX.PENGURUS}-${awalanKodeKomunitas(slug)}-001`;
      let memberCodeSuffix = 1;
      // eslint-disable-next-line no-constant-condition
      while (true) {
        const existingCode = await this.prisma.komunitasMembership.findUnique({ where: { memberCode } });
        if (!existingCode) break;
        memberCodeSuffix += 1;
        memberCode = `${ROLE_PREFIX.PENGURUS}-${awalanKodeKomunitas(slug)}-${String(memberCodeSuffix).padStart(3, '0')}`;
      }

      try {
        komunitas = await this.prisma.komunitas.create({
          data: {
            ...platformDefaults,
            name: dto.komunitasName,
            slug,
            // No free-text override: the narahubung name/phone derive from the pengurus below.
            description: dto.description,
            kecamatan: dto.kecamatan,
            kelurahan: dto.kelurahan,
            address: dto.address,
            facilities: dto.facilities as WasteFacility[],
            verificationStatus: 'PENDING',
            memberships: {
              create: {
                role: 'PENGURUS',
                memberCode,
                user: {
                  create: {
                    email,
                    name: dto.contactName,
                    phone: dto.contactPhone,
                    // The registrant supplied this number as the komunitas contact, so surface it.
                    phonePublic: true,
                    passwordHash
                  }
                }
              }
            }
          },
          include: { memberships: true }
        });
        break;
      } catch (err) {
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
          const dupeUser = await this.prisma.user.findFirst({
            where: { OR: [{ email: emailInsensitive(email) }, { phone: dto.contactPhone }] },
            select: { email: true }
          });
          if (dupeUser) {
            const emailTaken = dupeUser.email.toLowerCase() === email;
            throw coded(
              BadRequestException,
              emailTaken ? 'Email sudah terdaftar' : 'Nomor telepon sudah terdaftar',
              emailTaken ? AUTH_ERROR_CODE.EMAIL_TAKEN : AUTH_ERROR_CODE.PHONE_TAKEN
            );
          }
          if (attempt < maxAttempts - 1) continue;
        }
        throw err;
      }
    }
    if (!komunitas) {
      throw new ConflictException('Pendaftaran komunitas bentrok, silakan coba lagi');
    }

    // The registering pengurus is the komunitas's default narahubung.
    await this.prisma.komunitas.update({
      where: { id: komunitas.id },
      data: { contactMembershipId: komunitas.memberships[0].id }
    });

    // A pengurus is also a regular member of their own komunitas, so they can switch
    // the app to act as Anggota (e.g. to make their own setoran) via the role switcher.
    await this.ensureAnggotaMembership(komunitas.memberships[0].userId, komunitas.id);

    // Outside the transaction on purpose: the komunitas is already registered, so a mail
    // outage must not roll that back. The pengurus can always request a new code.
    await this.authService.issueEmailVerificationOtp(komunitas.memberships[0].userId, email);

    // Give the new komunitas a starting catalog for every facility it registered with.
    // Best-effort for the same reason as the mail step above.
    await this.wasteCatalog
      .syncCatalogWithFacilities(komunitas.id, dto.facilities as WasteFacility[])
      .catch((error) => console.error('Gagal menyiapkan katalog awal komunitas:', error));

    // A07: hanya pendaftar yang menerima token ini, jadi hanya dia yang bisa mengunggah foto pendaftaran (tambahan field).
    const photoUploadToken = this.authService.issueKomunitasPhotoUploadToken(komunitas.id, komunitas.memberships[0].userId);
    return { ...komunitas, photoUploadToken };
  }

  /** Keputusan tim No. 62 & 77: verifikasi akun pengurus dan cari komunitas REJECTED miliknya. */
  private async findRejectedKomunitasForPengurus(emailInput: string, password: string) {
    const email = normalizeEmail(emailInput);
    const userId = await findUserIdByEmail(this.prisma, email);
    const user = userId
      ? await this.prisma.user.findUnique({
          where: { id: userId },
          include: {
            memberships: {
              where: { role: 'PENGURUS', status: 'ACTIVE' },
              include: { komunitas: true }
            }
          }
        })
      : null;
    if (!user || user.status === 'DELETED' || !verifyPassword(password, user.passwordHash)) {
      throw new UnauthorizedException('Email atau kata sandi salah');
    }
    if (user.status !== 'ACTIVE') {
      throw new UnauthorizedException('Akun Anda sedang tidak aktif atau ditangguhkan');
    }
    const rejected = user.memberships.find((m) => !m.komunitas.deletedAt && m.komunitas.verificationStatus === 'REJECTED');
    if (!rejected) {
      throw new BadRequestException('Tidak ada pendaftaran komunitas berstatus ditolak untuk akun ini');
    }
    const docs = rejected.komunitas.documents;
    const rejectionReason =
      docs && typeof docs === 'object' && !Array.isArray(docs) && typeof (docs as { note?: unknown }).note === 'string'
        ? (docs as { note: string }).note.trim() || null
        : null;
    return { user, komunitas: rejected.komunitas, rejectionReason };
  }

  /** Keputusan tim No. 62 & 77: muat data komunitas ditolak untuk diperbaiki oleh pengurus dengan akun yang sama. */
  async resubmitPreview(dto: ResubmitKomunitasPreviewDto) {
    const { user, komunitas, rejectionReason } = await this.findRejectedKomunitasForPengurus(dto.email, dto.password);
    return {
      komunitasId: komunitas.id,
      komunitasName: komunitas.name,
      kecamatan: komunitas.kecamatan,
      kelurahan: komunitas.kelurahan,
      address: komunitas.address,
      description: komunitas.description ?? '',
      facilities: komunitas.facilities,
      contactName: user.name,
      contactPhone: user.phone ?? '',
      rejectionReason
    };
  }

  /** Keputusan tim No. 62 & 77: simpan perbaikan komunitas REJECTED dan ajukan ulang ke PENDING memakai akun yang sama. */
  async resubmit(dto: ResubmitKomunitasDto) {
    const { user, komunitas, rejectionReason } = await this.findRejectedKomunitasForPengurus(dto.email, dto.password);
    const phone = dto.contactPhone.trim();
    if (phone && phone !== user.phone) {
      const taken = await this.prisma.user.findFirst({ where: { phone, id: { not: user.id } }, select: { id: true } });
      if (taken) throw new BadRequestException('Nomor telepon sudah digunakan akun lain');
    }

    const existingDocs =
      komunitas.documents && typeof komunitas.documents === 'object' && !Array.isArray(komunitas.documents)
        ? { ...(komunitas.documents as Prisma.JsonObject) }
        : {};
    delete existingDocs.note;

    const updated = await this.prisma.$transaction(async (tx) => {
      await tx.user.update({
        where: { id: user.id },
        data: { name: dto.contactName.trim(), phone: phone || null, phonePublic: true }
      });
      const next = await tx.komunitas.update({
        where: { id: komunitas.id },
        data: {
          name: dto.komunitasName.trim(),
          kecamatan: dto.kecamatan.trim(),
          kelurahan: dto.kelurahan.trim(),
          address: dto.address.trim(),
          description: dto.description?.trim() || null,
          facilities: dto.facilities as WasteFacility[],
          verificationStatus: 'PENDING',
          documents: existingDocs
        }
      });
      await tx.auditLog.create({
        data: {
          actorId: user.id,
          action: 'KOMUNITAS_RESUBMITTED',
          entityType: 'Komunitas',
          entityId: komunitas.id,
          komunitasId: komunitas.id,
          diff: { from: 'REJECTED', to: 'PENDING', previousRejectionReason: rejectionReason }
        }
      });
      return next;
    });

    if (this.wasteCatalog) {
      await this.wasteCatalog
        .syncCatalogWithFacilities(komunitas.id, dto.facilities as WasteFacility[])
        .catch((error) => console.error('Gagal menyelaraskan katalog saat ajukan ulang:', error));
    }

    return { komunitasId: updated.id, name: updated.name, verificationStatus: updated.verificationStatus };
  }

  /** A07: dipanggil SEBELUM berkas disimpan, supaya permintaan tanpa token pendaftar tidak menulis apa pun ke penyimpanan. */
  async assertRegistrationPhotoAllowed(komunitasId: string, uploadToken: string | null): Promise<void> {
    this.authService.verifyKomunitasPhotoUploadToken(uploadToken, komunitasId);
    const komunitas = await this.prisma.komunitas.findUnique({ where: { id: komunitasId }, select: { verificationStatus: true } });
    if (!komunitas) throw new NotFoundException('Komunitas tidak ditemukan');
    if (komunitas.verificationStatus !== 'PENDING') {
      throw new BadRequestException('Foto tidak dapat diunggah untuk komunitas ini');
    }
  }

  // Called from the unauthenticated POST /komunitas/register/:komunitasId/upload-photo
  // step right after register() creates the komunitas. Only allowed while the komunitas is
  // still PENDING verification, so this public, ID-scoped endpoint can't be used to
  // overwrite the photo of an already-verified komunitas later.
  async attachRegistrationPhoto(komunitasId: string, photoUrl: string) {
    const komunitas = await this.prisma.komunitas.findUnique({ where: { id: komunitasId } });
    if (!komunitas) throw new NotFoundException('Komunitas tidak ditemukan');

    if (komunitas.verificationStatus !== 'PENDING') {
      throw new BadRequestException('Foto tidak dapat diunggah untuk komunitas ini');
    }

    await this.prisma.komunitas.update({ where: { id: komunitasId }, data: { photoUrl } });

    return { photoUrl };
  }

  /**
   * Keputusan tim No. 8: pratinjau konversi saldo tabungan rupiah warga ke poin
   * sebelum pengurus mengganti mode komunitas menjadi POINTS.
   */
  async previewRewardConversion(komunitasId: string) {
    const komunitas = await this.findOne(komunitasId);
    const [latestRate, pendingWithdrawals, positiveBalances] = await Promise.all([
      this.prisma.exchangeRate.findFirst({ where: { komunitasId }, orderBy: { month: 'desc' } }),
      this.prisma.savingsWithdrawalRequest.count({ where: { komunitasId, status: 'PENDING' } }),
      this.prisma.$queryRaw<{ membershipId: string; userId: string; userName: string; balance: string }[]>`
        SELECT DISTINCT ON (s."membershipId")
          s."membershipId",
          m."userId",
          u.name AS "userName",
          s."balanceAfter"::text AS balance
        FROM savings_ledger_entries s
        JOIN komunitas_memberships m ON m.id = s."membershipId"
        JOIN users u ON u.id = m."userId"
        WHERE m."komunitasId" = ${komunitasId}
        ORDER BY s."membershipId", s.seq DESC
      `
    ]);

    const rupiahPerPoint = latestRate ? Number(latestRate.rupiahPerPoint) : null;
    const affected = positiveBalances
      .map((row) => ({
        membershipId: row.membershipId,
        userId: row.userId,
        userName: row.userName,
        balance: Number(row.balance)
      }))
      .filter((row) => row.balance > 0)
      .map((row) => ({
        ...row,
        points: rupiahPerPoint && rupiahPerPoint > 0 ? Math.round(row.balance / rupiahPerPoint) : 0
      }));

    const ledgerWriteEnabled = Boolean(this.savings?.isWriteEnabled() && this.pointsWallet);
    let blockedReason: string | null = null;
    if (pendingWithdrawals > 0) {
      blockedReason =
        'Masih ada pengajuan pencairan tabungan yang menunggu. Selesaikan atau tolak pengajuan tersebut sebelum beralih ke mode Poin.';
    } else if (affected.length > 0 && !ledgerWriteEnabled) {
      blockedReason = 'Konversi saldo tabungan ke poin tidak dapat dilakukan karena pencatatan buku tabungan belum diaktifkan.';
    } else if (affected.length > 0 && (!rupiahPerPoint || rupiahPerPoint <= 0)) {
      blockedReason =
        'Atur kurs rupiah ke poin komunitas terlebih dahulu sebelum beralih ke mode Poin karena masih ada saldo tabungan warga.';
    }

    return {
      currentMode: komunitas.rewardDisplay,
      ledgerWriteEnabled,
      canConvert: blockedReason === null,
      blockedReason,
      pendingWithdrawalRequests: pendingWithdrawals,
      rate: latestRate ? { month: latestRate.month, rupiahPerPoint: Number(latestRate.rupiahPerPoint) } : null,
      affectedMemberCount: affected.length,
      totalRupiah: affected.reduce((sum, a) => sum + a.balance, 0),
      totalPoints: affected.reduce((sum, a) => sum + a.points, 0),
      members: affected
    };
  }

  /**
   * Ubah komunitas. Admin A2 (D1/D2): bila `actor` admin global, alasan (`dto.reason`, 5..300) WAJIB, setiap entri audit ditandai `byAdmin`
   * + alasan (diff lama→baru tetap di entri yang sama), dan Pengurus diberi notifikasi. Pengurus: perilaku lama tidak berubah.
   * `eventPointsMax` hanya Admin: ditolak 403 untuk non-Admin di controller (A2-D8) dan sekali lagi di sini bila pemanggil membawa `actor`.
   */
  async update(id: string, dto: UpdateKomunitasDto, actorId?: string, actor?: AuthUser) {
    const existing = await this.findOne(id);
    if (actor && dto.eventPointsMax !== undefined && !isAdminActor(actor)) {
      throw new ForbiddenException('Batas poin event hanya dapat diubah Admin');
    }
    const adminWhy = actor && isAdminActor(actor) ? adminReason(actor, dto.reason) : null;
    const mark = <T extends Record<string, unknown>>(diff: T): T | (T & { byAdmin: true; reason: string | null }) =>
      actor && adminWhy !== null ? { ...withAdminMark(actor, diff), reason: adminWhy } : diff;
    const changedKeys: string[] = [];

    const renaming = dto.name !== undefined && dto.name.trim() !== '' && dto.name !== existing.name;
    const anomalyTouched = ANOMALY_OVERRIDE_KEYS.filter((key) => dto[ANOMALY_OVERRIDE_COLUMNS[key]] !== undefined);
    const anomalyOverrideNext = anomalyTouched.length ? [...new Set([...(existing.anomalyOverrideKeys ?? []), ...anomalyTouched])] : null;
    // Pengurus tahap 2: minimal pencairan tidak boleh melebihi maksimal (nilai gabungan dengan yang tersimpan).
    {
      const minA = dto.withdrawMinAmount !== undefined ? dto.withdrawMinAmount : existing.withdrawMinAmount;
      const maxA = dto.withdrawMaxAmount !== undefined ? dto.withdrawMaxAmount : existing.withdrawMaxAmount;
      if (minA != null && maxA != null && minA > maxA) {
        throw new BadRequestException('Minimal pencairan tidak boleh lebih besar dari maksimal pencairan');
      }
    }
    // S6 (Pengurus tahap 5): kuota staf tidak boleh diturunkan di bawah jumlah akun aktif yang terpakai.
    if (dto.maxPetugas != null || dto.maxPengurus != null) {
      const used = await staffCounts(this.prisma, id);
      if (dto.maxPetugas != null && dto.maxPetugas < used.petugasCount) {
        throw new BadRequestException(
          `Kuota Petugas tidak boleh kurang dari jumlah Petugas aktif (${used.petugasCount}). Nonaktifkan Petugas terlebih dahulu atau pilih kuota yang lebih besar.`
        );
      }
      if (dto.maxPengurus != null && dto.maxPengurus < used.pengurusCount) {
        throw new BadRequestException(
          `Kuota Pengurus tidak boleh kurang dari jumlah Pengurus aktif (${used.pengurusCount}). Nonaktifkan Pengurus terlebih dahulu atau pilih kuota yang lebih besar.`
        );
      }
    }
    const switchingToPointsOnly = dto.rewardDisplay === 'POINTS' && existing.rewardDisplay !== 'POINTS';

    // Keputusan tim No. 8: saat mengganti mode dari RUPIAH/BOTH ke POINTS, konversi saldo rupiah warga ke poin
    // memakai kurs komunitas (ExchangeRate) lewat SavingsService + PointsWalletService dalam SATU transaksi database + AuditLog.
    let conversionPlan: {
      rupiahPerPoint: number;
      rateMonth: string;
      targets: { membershipId: string; userId: string; balance: number }[];
    } | null = null;
    if (switchingToPointsOnly) {
      const preview = await this.previewRewardConversion(id);
      if (preview.pendingWithdrawalRequests > 0) {
        throw new BadRequestException(
          'Masih ada pengajuan pencairan tabungan yang menunggu. Selesaikan atau tolak pengajuan tersebut sebelum beralih ke mode Poin.'
        );
      }
      if (preview.affectedMemberCount > 0) {
        if (!preview.ledgerWriteEnabled || !this.savings || !this.pointsWallet) {
          throw new BadRequestException(
            'Konversi saldo tabungan ke poin tidak dapat dilakukan karena pencatatan buku tabungan belum diaktifkan.'
          );
        }
        if (!preview.rate || preview.rate.rupiahPerPoint <= 0) {
          throw new BadRequestException(
            'Atur kurs rupiah ke poin komunitas terlebih dahulu sebelum beralih ke mode Poin karena masih ada saldo tabungan warga.'
          );
        }
        if (!dto.confirmConvertSavings) {
          throw new BadRequestException('Konfirmasi konversi saldo tabungan warga ke poin diperlukan sebelum beralih ke mode Poin.');
        }
        conversionPlan = {
          rupiahPerPoint: preview.rate.rupiahPerPoint,
          rateMonth: preview.rate.month,
          targets: preview.members
            .map((m) => ({ membershipId: m.membershipId, userId: m.userId, balance: m.balance }))
            .sort((a, b) => a.membershipId.localeCompare(b.membershipId))
        };
      }
    }

    // Diff against the current snapshot so each facility toggled on/off gets its own
    // history row — the `facilities` column only ever holds the latest state.
    const oldFacilities = new Set(existing.facilities as WasteFacility[]);
    const newFacilities = dto.facilities !== undefined ? new Set(dto.facilities as WasteFacility[]) : null;
    const activatedFacilities = newFacilities ? [...newFacilities].filter((f) => !oldFacilities.has(f)) : [];
    const deactivatedFacilities = newFacilities ? [...oldFacilities].filter((f) => !newFacilities.has(f)) : [];

    // Resolve the narahubung link: null/'' unlinks; otherwise it must be an active
    // pengurus/petugas membership of this komunitas.
    let contactMembershipData: { contactMembershipId?: string | null } = {};
    if (dto.contactMembershipId !== undefined && dto.contactMembershipId !== existing.contactMembershipId) {
      if (!dto.contactMembershipId) {
        contactMembershipData = { contactMembershipId: null };
      } else {
        const membership = await this.prisma.komunitasMembership.findUnique({ where: { id: dto.contactMembershipId } });
        if (
          !membership ||
          membership.komunitasId !== id ||
          membership.status !== 'ACTIVE' ||
          (membership.role !== 'PENGURUS' && membership.role !== 'PETUGAS')
        ) {
          throw new BadRequestException('Narahubung harus petugas atau pencatat komunitas aktif komunitas ini');
        }
        contactMembershipData = { contactMembershipId: dto.contactMembershipId };
      }
    }

    const convertedNotices: { userId: string; rupiah: number; points: number }[] = [];
    const komunitas = await this.prisma.$transaction(async (tx) => {
      // Serialisasi perubahan mode & konversi saldo pada komunitas ini agar dua permintaan bersamaan tidak menggandakan.
      let alreadyPointsMode = false;
      if (conversionPlan) {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'komunitas-mode:' + id})::bigint)`;
        const current = await tx.komunitas.findUniqueOrThrow({ where: { id }, select: { rewardDisplay: true } });
        alreadyPointsMode = current.rewardDisplay === 'POINTS';
      }

      const updated = await tx.komunitas.update({
        where: { id },
        data: {
          ...(dto.name ? { name: dto.name } : {}),
          ...(dto.contactName !== undefined ? { contactName: dto.contactName.trim() || null } : {}),
          ...(dto.contactPhone !== undefined ? { contactPhone: dto.contactPhone.trim() || null } : {}),
          ...contactMembershipData,
          ...(dto.description !== undefined ? { description: dto.description } : {}),
          ...(dto.rewardDisplay !== undefined ? { rewardDisplay: dto.rewardDisplay } : {}),
          ...(dto.selfReportEnabled !== undefined ? { selfReportEnabled: dto.selfReportEnabled } : {}),
          ...(dto.backdateLimitDays !== undefined ? { backdateLimitDays: dto.backdateLimitDays } : {}),
          ...(dto.correctionLimitDays !== undefined ? { correctionLimitDays: dto.correctionLimitDays } : {}),
          ...(dto.pengurusCorrectionLimitDays !== undefined ? { pengurusCorrectionLimitDays: dto.pengurusCorrectionLimitDays } : {}),
          ...(dto.pengurusCorrectionNeedsApproval !== undefined
            ? { pengurusCorrectionNeedsApproval: dto.pengurusCorrectionNeedsApproval }
            : {}),
          ...(dto.pengurusCanDeleteDeposits !== undefined ? { pengurusCanDeleteDeposits: dto.pengurusCanDeleteDeposits } : {}),
          ...(dto.maxPetugas !== undefined ? { maxPetugas: dto.maxPetugas } : {}),
          ...(dto.maxPengurus !== undefined ? { maxPengurus: dto.maxPengurus } : {}),
          ...(dto.eventPointsMax !== undefined ? { eventPointsMax: dto.eventPointsMax } : {}),
          ...(dto.withdrawMinAmount !== undefined ? { withdrawMinAmount: dto.withdrawMinAmount } : {}),
          ...(dto.withdrawMaxAmount !== undefined ? { withdrawMaxAmount: dto.withdrawMaxAmount } : {}),
          ...(dto.petugasCanRecordCashSettlement !== undefined
            ? { petugasCanRecordCashSettlement: dto.petugasCanRecordCashSettlement }
            : {}),
          ...(dto.cashSettlementRounding !== undefined ? { cashSettlementRounding: dto.cashSettlementRounding } : {}),
          ...(dto.cashSettlementReminderDays !== undefined ? { cashSettlementReminderDays: dto.cashSettlementReminderDays } : {}),
          ...(dto.pengurusCanResetPassword !== undefined ? { pengurusCanResetPassword: dto.pengurusCanResetPassword } : {}),
          ...(dto.unusualWeightKg !== undefined ? { unusualWeightKg: dto.unusualWeightKg } : {}),
          ...(dto.priceChangeNotify !== undefined ? { priceChangeNotify: dto.priceChangeNotify } : {}),
          ...(dto.anomalyPendingDays !== undefined ? { anomalyPendingDays: dto.anomalyPendingDays } : {}),
          ...(dto.anomalyCorrectionsPerDeposit !== undefined ? { anomalyCorrectionsPerDeposit: dto.anomalyCorrectionsPerDeposit } : {}),
          ...(dto.anomalyCorrectionsPerRecorder !== undefined ? { anomalyCorrectionsPerRecorder: dto.anomalyCorrectionsPerRecorder } : {}),
          ...(dto.anomalyPaperDiffTolerance !== undefined ? { anomalyPaperDiffTolerance: dto.anomalyPaperDiffTolerance } : {}),
          // Admin A1 (D4): kolom ambang yang diisi Pengurus menandai kuncinya sebagai timpaan atas bawaan global.
          ...(anomalyOverrideNext ? { anomalyOverrideKeys: anomalyOverrideNext } : {}),
          ...(dto.photoUrl !== undefined ? { photoUrl: dto.photoUrl } : {}),
          ...(dto.address !== undefined ? { address: dto.address } : {}),
          ...(dto.lat !== undefined ? { lat: dto.lat } : {}),
          ...(dto.lng !== undefined ? { lng: dto.lng } : {}),
          ...(dto.facilities !== undefined ? { facilities: dto.facilities as WasteFacility[] } : {})
        }
      });

      if (renaming) {
        await tx.komunitasNameHistory.create({
          data: { komunitasId: id, oldName: existing.name, newName: dto.name!, changedById: actorId }
        });
      }
      for (const facility of activatedFacilities) {
        await tx.komunitasFacilityHistory.create({
          data: { komunitasId: id, facility, action: 'ACTIVATED', changedById: actorId }
        });
      }
      for (const facility of deactivatedFacilities) {
        await tx.komunitasFacilityHistory.create({
          data: { komunitasId: id, facility, action: 'DEACTIVATED', changedById: actorId }
        });
      }
      if (dto.selfReportEnabled !== undefined && dto.selfReportEnabled !== existing.selfReportEnabled && actorId) {
        await tx.auditLog.create({
          data: {
            actorId,
            action: 'KOMUNITAS_SELF_REPORT_CHANGED',
            entityType: 'Komunitas',
            entityId: id,
            komunitasId: id,
            diff: mark({ from: existing.selfReportEnabled, to: dto.selfReportEnabled })
          }
        });
        changedKeys.push('selfReportEnabled');
      }

      // Batas staf (hari mundur setoran, hari koreksi): dicatat bila berubah.
      const limitsDiff: Record<string, { from: number | boolean | null; to: number | boolean | null }> = {};
      if (dto.backdateLimitDays !== undefined && dto.backdateLimitDays !== existing.backdateLimitDays) {
        limitsDiff.backdateLimitDays = { from: existing.backdateLimitDays, to: dto.backdateLimitDays };
      }
      if (dto.correctionLimitDays !== undefined && dto.correctionLimitDays !== existing.correctionLimitDays) {
        limitsDiff.correctionLimitDays = { from: existing.correctionLimitDays, to: dto.correctionLimitDays };
      }
      for (const key of ['pengurusCorrectionLimitDays', 'pengurusCorrectionNeedsApproval', 'pengurusCanDeleteDeposits'] as const) {
        if (dto[key] !== undefined && dto[key] !== existing[key]) limitsDiff[key] = { from: existing[key], to: dto[key]! };
      }
      for (const key of ['withdrawMinAmount', 'withdrawMaxAmount'] as const) {
        if (dto[key] !== undefined && dto[key] !== existing[key]) limitsDiff[key] = { from: existing[key] ?? null, to: dto[key] ?? null };
      }
      for (const key of [
        'petugasCanRecordCashSettlement',
        'cashSettlementRounding',
        'cashSettlementReminderDays',
        'pengurusCanResetPassword',
        'unusualWeightKg',
        'priceChangeNotify',
        'anomalyPendingDays',
        'anomalyCorrectionsPerDeposit',
        'anomalyCorrectionsPerRecorder',
        'anomalyPaperDiffTolerance'
      ] as const) {
        if (dto[key] !== undefined && dto[key] !== existing[key]) limitsDiff[key] = { from: existing[key], to: dto[key]! };
      }
      for (const key of ['maxPetugas', 'maxPengurus'] as const) {
        if (dto[key] !== undefined && dto[key] !== existing[key]) limitsDiff[key] = { from: existing[key] ?? null, to: dto[key] ?? null };
      }
      if (dto.eventPointsMax !== undefined && dto.eventPointsMax !== existing.eventPointsMax) {
        limitsDiff.eventPointsMax = { from: existing.eventPointsMax, to: dto.eventPointsMax };
      }
      if (Object.keys(limitsDiff).length > 0 && actorId) {
        await tx.auditLog.create({
          data: {
            actorId,
            action: 'KOMUNITAS_STAFF_LIMITS_CHANGED',
            entityType: 'Komunitas',
            entityId: id,
            komunitasId: id,
            diff: mark(limitsDiff) as unknown as Prisma.InputJsonValue
          }
        });
        changedKeys.push(...Object.keys(limitsDiff));
      }

      const profileDiff: Record<string, unknown> = changedFields(
        existing,
        {
          name: dto.name ? updated.name : undefined,
          contactName: dto.contactName !== undefined ? updated.contactName : undefined,
          contactMembershipId: contactMembershipData.contactMembershipId !== undefined ? updated.contactMembershipId : undefined,
          description: dto.description !== undefined ? updated.description : undefined,
          photoUrl: dto.photoUrl !== undefined ? updated.photoUrl : undefined,
          address: dto.address !== undefined ? updated.address : undefined,
          lat: dto.lat !== undefined ? updated.lat : undefined,
          lng: dto.lng !== undefined ? updated.lng : undefined
        },
        ['name', 'contactName', 'contactMembershipId', 'description', 'photoUrl', 'address', 'lat', 'lng']
      );
      // Nomor telepon narahubung: hanya ditandai berubah, nilainya tidak disalin ke jejak.
      if (dto.contactPhone !== undefined && updated.contactPhone !== existing.contactPhone) profileDiff.contactPhone = { changed: true };
      if (Object.keys(profileDiff).length > 0) {
        await tx.auditLog.create({
          data: {
            actorId: actorId ?? null,
            action: 'KOMUNITAS_PROFILE_UPDATED',
            entityType: 'Komunitas',
            entityId: id,
            komunitasId: id,
            diff: mark(profileDiff) as Prisma.InputJsonValue
          }
        });
        changedKeys.push(...Object.keys(profileDiff));
      }
      if (activatedFacilities.length > 0 || deactivatedFacilities.length > 0) {
        await tx.auditLog.create({
          data: {
            actorId: actorId ?? null,
            action: 'KOMUNITAS_FACILITIES_CHANGED',
            entityType: 'Komunitas',
            entityId: id,
            komunitasId: id,
            diff: mark({ activated: activatedFacilities, deactivated: deactivatedFacilities })
          }
        });
        changedKeys.push('facilities');
      }
      if (dto.rewardDisplay !== undefined && dto.rewardDisplay !== existing.rewardDisplay) {
        await tx.auditLog.create({
          data: {
            actorId: actorId ?? null,
            action: 'KOMUNITAS_REWARD_MODE_CHANGED',
            entityType: 'Komunitas',
            entityId: id,
            komunitasId: id,
            diff: mark({ rewardDisplay: { from: existing.rewardDisplay, to: dto.rewardDisplay } })
          }
        });
        changedKeys.push('rewardDisplay');
      }

      if (conversionPlan && !alreadyPointsMode) {
        let totalRupiah = 0;
        let totalPoints = 0;
        let convertedCount = 0;
        const rpRateText = `Rp ${conversionPlan.rupiahPerPoint.toLocaleString('id-ID')}/poin`;

        for (const target of conversionPlan.targets) {
          // Penulisan buku tabungan hanya lewat SavingsService.lockBook + insertLocked; penulisan poin lewat PointsWalletService.adjustPoints.
          await this.savings!.lockBook(tx, target.membershipId);
          const latestSavings = await tx.savingsLedgerEntry.findFirst({
            where: { membershipId: target.membershipId },
            orderBy: { seq: 'desc' }
          });
          const balance = latestSavings ? Number(latestSavings.balanceAfter) : 0;
          if (balance <= 0) continue;

          const pointsToAdd = Math.round(balance / conversionPlan.rupiahPerPoint);
          await this.savings!.insertLocked(tx, {
            membershipId: target.membershipId,
            type: 'KOREKSI',
            amount: -balance,
            performedByUserId: actorId ?? null,
            note: `Konversi saldo ke poin saat ganti mode Poin (kurs ${rpRateText})`
          });

          if (pointsToAdd > 0) {
            await this.pointsWallet!.adjustPoints(
              target.membershipId,
              pointsToAdd,
              `Konversi saldo tabungan Rp ${balance.toLocaleString('id-ID')} ke poin (kurs ${rpRateText})`,
              tx
            );
          }

          totalRupiah += balance;
          totalPoints += pointsToAdd;
          convertedCount += 1;
          convertedNotices.push({ userId: target.userId, rupiah: balance, points: pointsToAdd });
        }

        if (convertedCount > 0) {
          await tx.auditLog.create({
            data: {
              actorId: actorId ?? null,
              action: 'KOMUNITAS_SAVINGS_CONVERTED_TO_POINTS',
              entityType: 'Komunitas',
              entityId: id,
              komunitasId: id,
              diff: mark({
                from: existing.rewardDisplay,
                to: 'POINTS',
                rateMonth: conversionPlan.rateMonth,
                rupiahPerPoint: conversionPlan.rupiahPerPoint,
                convertedCount,
                totalRupiah,
                totalPoints
              })
            }
          });
        }
      }

      return updated;
    });

    // Admin A2: Pengurus diberi tahu apa yang diubah beserta alasan (kegagalan notifikasi tidak menggagalkan aksi).
    if (actor && adminWhy !== null && changedKeys.length > 0) {
      const uniqueKeys = [...new Set(changedKeys)];
      await notifyPengurusAdminChange(this.prisma, actor, id, `pengaturan komunitas (${uniqueKeys.join(', ')})`, adminWhy, {
        aksi: 'UPDATE',
        fields: uniqueKeys
      });
    }

    if (this.notifications && convertedNotices.length > 0) {
      for (const n of convertedNotices) {
        await this.notifications
          .notify(
            n.userId,
            'POINTS',
            'Saldo tabungan dikonversi ke poin',
            `Komunitas ${existing.name} beralih ke mode Poin. Saldo tabungan Rp ${n.rupiah.toLocaleString('id-ID')} Anda dikonversi menjadi +${n.points.toLocaleString('id-ID')} poin dan tidak dapat dicairkan tunai lagi.`,
            { komunitasId: id }
          )
          .catch(() => undefined);
      }
    }

    // Facilities changed → seed catalog sections for newly-enabled facilities and archive
    // the ones for facilities that were switched off. Best-effort, outside the transaction:
    // the facilities edit is already committed.
    if (dto.facilities !== undefined) {
      await this.wasteCatalog
        .syncCatalogWithFacilities(id, dto.facilities as WasteFacility[])
        .catch((error) => console.error('Gagal menyinkronkan katalog dengan fasilitas:', error));
    }

    return komunitas;
  }

  /** Admin moves a komunitas through the verification workflow (PENDING → REVIEW → APPROVED / REJECTED). */
  async verify(id: string, dto: VerifyKomunitasDto, actor: AuthUser) {
    // Sensitive, hard-to-reverse action — re-check the actor's admin role against the DB
    // on top of RolesGuard (defence in depth).
    await this.authService.assertStillGlobalAdmin(actor.id);
    const existing = await this.findOne(id);
    // Keputusan tim No. 23: Admin Wilayah dibatasi ke wilayah tugasnya (regionScope).
    await assertAdminRegionScope(this.prisma, actor.id, existing.kecamatan);
    // Keputusan tim No. 77: state machine eksplisit — komunitas yang sudah APPROVED tidak boleh kembali ke PENDING/REVIEW/REJECTED.
    if (existing.verificationStatus === 'APPROVED' && dto.status !== 'APPROVED') {
      throw new BadRequestException(
        'Komunitas yang sudah disetujui tidak dapat dikembalikan ke status menunggu atau ditolak. Gunakan fitur Tangguhkan bila perlu menghentikan sementara.'
      );
    }
    const note = dto.note?.trim() || null;
    // C07: alasan tolak wajib di BE juga (dulu hanya di FE), karena terlihat oleh pengurus.
    if (dto.status === 'REJECTED' && !note) throw new BadRequestException('Alasan penolakan wajib diisi');
    // Admin A2 (D2): alasan tolak 5..300 untuk Admin (catatan menjadi alasan); jejak ditandai byAdmin.
    if (dto.status === 'REJECTED') adminReason(actor, note);
    // C07: catatan baru hanya mengganti `note`; isi `documents` lain tetap. Riwayat catatan ada di AuditLog.
    const documents =
      existing.documents && typeof existing.documents === 'object' && !Array.isArray(existing.documents)
        ? (existing.documents as Prisma.JsonObject)
        : {};
    const updated = await this.prisma.$transaction(async (tx) => {
      const result = await tx.komunitas.update({
        where: { id },
        data: {
          verificationStatus: dto.status,
          ...(dto.status === 'APPROVED' ? { verifiedAt: new Date(), verifiedById: actor.id } : {}),
          ...(note ? { documents: { ...documents, note } } : {})
        }
      });
      // C07: jejak verifikasi (status lama, baru, catatan, pelaku). Aturan transisi status tidak diubah (keputusan tim).
      await tx.auditLog.create({
        data: {
          actorId: actor.id,
          action: 'KOMUNITAS_VERIFICATION_CHANGED',
          entityType: 'Komunitas',
          entityId: id,
          komunitasId: id,
          diff: withAdminMark(actor, { from: existing.verificationStatus, to: dto.status, note })
        }
      });
      return result;
    });
    // C19: komunitas yang ditolak atau dikembalikan ke PENDING/REVIEW tidak boleh dioperasikan dengan token lama. JwtStrategy sudah
    // menyaring keanggotaannya; sesi semua anggota aktif (semua peran) juga dicabut supaya FE langsung meminta masuk ulang. Admin global
    // yang kebetulan anggota tidak ikut dikeluarkan (akses admin tidak bergantung pada keanggotaan). Suspend (D14) tidak lewat sini.
    if (dto.status !== 'APPROVED' && dto.status !== existing.verificationStatus) {
      await this.authService.invalidateSessionsOfKomunitasMembers(id);
    }
    // Admin A2 (D2): penolakan diberitahukan ke Pengurus/pendaftar beserta alasannya (kegagalan notifikasi tidak menggagalkan aksi).
    if (dto.status === 'REJECTED' && existing.verificationStatus !== 'REJECTED') {
      try {
        const pengurus = await this.prisma.komunitasMembership.findMany({
          where: { komunitasId: id, role: 'PENGURUS', status: 'ACTIVE', userId: { not: actor.id } },
          select: { userId: true },
          distinct: ['userId']
        });
        for (const p of pengurus) {
          await this.notifications.notify(
            p.userId,
            'VERIFICATION',
            'Pendaftaran komunitas ditolak',
            `Pendaftaran ${existing.name} ditolak admin. Alasan: ${note}. Perbaiki data lalu ajukan ulang.`,
            { komunitasId: id, kind: 'KOMUNITAS_REJECTED' }
          );
        }
      } catch {
        // Notifikasi bersifat tambahan.
      }
    }
    // UX04 + Keputusan tim No. 80: salin daftar harga acuan otomatis saat komunitas disetujui (idempoten), lalu beri notifikasi pengurus.
    if (dto.status === 'APPROVED' && existing.verificationStatus !== 'APPROVED') {
      if (this.wasteCatalog) {
        await this.wasteCatalog
          .seedDefaultFromReference(id, existing.facilities)
          .catch((error) => console.error('Gagal menyalin katalog acuan saat verifikasi komunitas:', error));
      }
      await this.notifyStaff(
        id,
        ['PENGURUS'],
        'Komunitas disetujui',
        `${existing.name} sudah disetujui admin. Anda kini bisa mengelola komunitas dan mencatat setoran.`
      );
    }
    return updated;
  }

  /**
   * UX04/UX06: notifikasi status komunitas ke staf aktifnya, setelah commit. Teks tanpa alasan bebas admin (aturan PR 4); alasan suspend
   * tetap hanya untuk admin global (B06). Kegagalan notifikasi tidak menggagalkan aksi admin.
   */
  private async notifyStaff(komunitasId: string, roles: ('PENGURUS' | 'PETUGAS')[], title: string, body: string): Promise<void> {
    if (!this.notifications) return;
    try {
      const staff = await this.prisma.komunitasMembership.findMany({
        where: { komunitasId, role: { in: roles }, status: 'ACTIVE' },
        select: { userId: true }
      });
      for (const userId of new Set(staff.map((m) => m.userId))) {
        await this.notifications.notify(userId, 'SYSTEM', title, body, { komunitasId });
      }
    } catch {
      // Notifikasi bersifat tambahan.
    }
  }

  /** Syarat hapus komunitas (keputusan tim No. 24 + hak Super Admin), dipakai bersama `deleteCheck` dan `softDelete`. */
  private async deleteRequirements(id: string, actor: AuthUser) {
    const savings = await this.prisma.$queryRaw<{ count: bigint; total: Prisma.Decimal | null }[]>`
      SELECT COUNT(*)::bigint AS count, COALESCE(SUM(bal), 0) AS total FROM (
        SELECT SUM(s.amount) AS bal
        FROM savings_ledger_entries s
        JOIN komunitas_memberships m ON m.id = s."membershipId"
        WHERE m."komunitasId" = ${id}
        GROUP BY s."membershipId"
        HAVING COALESCE(SUM(s.amount), 0) > 0
      ) sub
    `;
    const points = await this.prisma.$queryRaw<{ count: bigint; total: Prisma.Decimal | null }[]>`
      SELECT COUNT(*)::bigint AS count, COALESCE(SUM(bal), 0) AS total FROM (
        SELECT SUM(CASE WHEN p.type = 'REDEEM' THEN -p.points ELSE p.points END) AS bal
        FROM points_ledger_entries p
        JOIN komunitas_memberships m ON m.id = p."membershipId"
        WHERE m."komunitasId" = ${id}
        GROUP BY p."membershipId"
        HAVING COALESCE(SUM(CASE WHEN p.type = 'REDEEM' THEN -p.points ELSE p.points END), 0) > 0
      ) sub
    `;
    const activeOrders = await this.prisma.marketOrder.count({ where: { komunitasId: id, status: { in: ['PENDING', 'CONFIRMED'] } } });
    const superAdmin = actor.globalRole === 'SUPER_ADMIN' || (await isSuperAdmin(this.prisma, actor.id));
    const savingsCount = Number(savings[0]?.count ?? 0);
    const pointsCount = Number(points[0]?.count ?? 0);
    return {
      superAdmin,
      saldoTabungan: {
        kode: 'SALDO_TABUNGAN',
        label: 'Tidak ada anggota dengan saldo tabungan',
        nilai: savingsCount,
        total: Number(savings[0]?.total ?? 0),
        ok: savingsCount === 0,
        pesan:
          'Komunitas tidak dapat dinonaktifkan selama masih ada anggota dengan saldo tabungan. Selesaikan penarikan saldo anggota terlebih dahulu.'
      },
      saldoPoin: {
        kode: 'SALDO_POIN',
        label: 'Tidak ada anggota dengan saldo poin',
        nilai: pointsCount,
        total: Number(points[0]?.total ?? 0),
        ok: pointsCount === 0,
        pesan:
          'Komunitas tidak dapat dinonaktifkan selama masih ada anggota dengan saldo poin. Selesaikan atau sesuaikan saldo poin anggota terlebih dahulu.'
      },
      pesananAktif: {
        kode: 'PESANAN_AKTIF',
        label: 'Tidak ada pesanan Pasar yang berjalan',
        nilai: activeOrders,
        ok: activeOrders === 0,
        pesan:
          'Komunitas tidak dapat dinonaktifkan selama masih ada pesanan Pasar yang berjalan. Selesaikan atau batalkan pesanan terlebih dahulu.'
      }
    };
  }

  /**
   * Admin A2 (butir 4): prasyarat hapus komunitas sebelum tombol Hapus ditekan. Pagar wilayah Admin Wilayah berlaku; `HAK_SUPER_ADMIN`
   * ikut dihitung karena hanya Super Admin yang boleh menghapus (keputusan tim No. 23), jadi Admin Wilayah selalu melihat `bisaDihapus: false`.
   */
  async deleteCheck(id: string, actor: AuthUser) {
    const k = await this.prisma.komunitas.findUnique({ where: { id }, select: { id: true, kecamatan: true, deletedAt: true } });
    if (!k || k.deletedAt) throw new NotFoundException('Komunitas tidak ditemukan');
    await assertAdminRegionScope(this.prisma, actor.id, k.kecamatan);
    const r = await this.deleteRequirements(id, actor);
    const syarat = [
      {
        kode: 'HAK_SUPER_ADMIN',
        label: 'Anda adalah Super Admin (hanya Super Admin yang dapat menonaktifkan komunitas)',
        nilai: r.superAdmin,
        ok: r.superAdmin
      },
      ...[r.saldoTabungan, r.saldoPoin, r.pesananAktif].map(({ kode, label, nilai, ok, ...rest }) => ({
        kode,
        label,
        nilai,
        ...('total' in rest ? { total: rest.total } : {}),
        ok
      }))
    ];
    return { bisaDihapus: syarat.every((s) => s.ok), syarat };
  }

  /**
   * Admin "hapus komunitas" — soft delete. The row and everything that FK's to it
   * (setoran, points ledger, posts, audit logs) are kept; `deletedAt` is stamped so it
   * drops out of listings, KPIs and leaderboards. Active memberships are deactivated so
   * rosters and derived stats stop counting them, and still-pending join requests are
   * cleared. Pulih lewat `restore` (Super Admin, 30 hari): id keanggotaan yang dinonaktifkan dicatat di jejak audit.
   * Admin A2: alasan wajib 5..300, Pengurus diberi notifikasi beserta alasan.
   */
  async softDelete(id: string, dto: DeleteKomunitasDto, actor: AuthUser) {
    // Sensitive, hard-to-reverse action — re-check the actor's admin role against the DB
    // on top of RolesGuard (defence in depth).
    await this.authService.assertStillGlobalAdmin(actor.id);
    // Keputusan tim No. 23: menonaktifkan komunitas adalah aksi tingkat aplikasi — khusus Super Admin.
    if (actor.globalRole !== 'SUPER_ADMIN' && !(await isSuperAdmin(this.prisma, actor.id))) {
      throw new ForbiddenException('Hanya Super Admin yang dapat menonaktifkan komunitas');
    }

    const komunitas = await this.prisma.komunitas.findUnique({ where: { id } });
    if (!komunitas || komunitas.deletedAt) throw new NotFoundException('Komunitas tidak ditemukan');
    const why = adminReason(actor, dto.reason);

    // Keputusan tim No. 24: tolak hapus komunitas bila masih ada saldo tabungan, saldo poin, atau pesanan Pasar berjalan.
    const req = await this.deleteRequirements(id, actor);
    for (const syarat of [req.saldoTabungan, req.saldoPoin, req.pesananAktif]) {
      if (!syarat.ok) throw new BadRequestException(syarat.pesan);
    }

    const activeMembers = await this.prisma.komunitasMembership.findMany({
      where: { komunitasId: id, status: 'ACTIVE' },
      select: { id: true, userId: true, role: true }
    });
    const memberUserIds = [...new Set(activeMembers.map((m) => m.userId))];
    // Pengurus dicatat SEBELUM keanggotaan dinonaktifkan: merekalah penerima pemberitahuan Admin (dengan alasan).
    const pengurusIds = await activePengurusUserIds(this.prisma, id);

    await this.prisma.$transaction(async (tx) => {
      await tx.komunitas.update({ where: { id }, data: { deletedAt: new Date() } });
      await tx.komunitasMembership.updateMany({ where: { komunitasId: id, status: 'ACTIVE' }, data: { status: 'INACTIVE' } });
      await tx.komunitasJoinRequest.deleteMany({ where: { komunitasId: id, status: 'PENDING' } });
      await tx.auditLog.create({
        data: {
          actorId: actor.id,
          action: 'KOMUNITAS_SOFT_DELETE',
          entityType: 'Komunitas',
          entityId: id,
          komunitasId: id,
          diff: withAdminMark(actor, { name: komunitas.name, reason: why, membershipIds: activeMembers.map((m) => m.id) })
        }
      });
    });

    if (this.notifications && memberUserIds.length > 0) {
      const pengurusSet = new Set(pengurusIds.filter((p) => p !== actor.id));
      for (const userId of memberUserIds) {
        // Pengurus menerima pemberitahuan Admin berisi alasan (di bawah); anggota lain tetap menerima teks umum tanpa alasan bebas.
        if (pengurusSet.has(userId)) continue;
        try {
          await this.notifications.notify(
            userId,
            'SYSTEM',
            'Komunitas dinonaktifkan',
            `${komunitas.name} telah dinonaktifkan oleh admin. Hubungi petugas atau admin bila Anda memerlukan informasi lebih lanjut.`,
            { komunitasId: id }
          );
        } catch {
          // Notifikasi bersifat tambahan: penghapusan komunitas sudah tersimpan.
        }
      }
    }
    await notifyPengurusAdminChange(
      this.prisma,
      actor,
      id,
      `status komunitas ${komunitas.name} (dinonaktifkan/dihapus)`,
      why ?? '',
      { aksi: 'DELETE' },
      pengurusIds
    );

    return { deleted: true };
  }

  /**
   * Admin A2 (butir 5, A2-D3): pulihkan komunitas terhapus. Khusus Super Admin (peran atau SUPER_ADMIN_EMAIL), paling lama 30 hari sejak
   * dihapus. Keanggotaan yang dinonaktifkan oleh penghapusan itu (id tercatat di jejak audit) diaktifkan kembali; penghapusan lama yang tidak
   * mencatat id-nya memulihkan komunitas saja (`membershipsRestored: 0`, anggota diaktifkan manual). Alasan opsional (5..300 bila diisi).
   */
  async restore(id: string, actor: AuthUser, reasonInput?: string) {
    await this.authService.assertStillGlobalAdmin(actor.id);
    if (actor.globalRole !== 'SUPER_ADMIN' && !(await isSuperAdmin(this.prisma, actor.id))) {
      throw new ForbiddenException('Hanya Super Admin yang dapat memulihkan komunitas terhapus');
    }
    const komunitas = await this.prisma.komunitas.findUnique({ where: { id } });
    if (!komunitas || !komunitas.deletedAt) throw new NotFoundException('Komunitas terhapus tidak ditemukan');
    if (Date.now() - komunitas.deletedAt.getTime() > KOMUNITAS_RESTORE_WINDOW_MS) {
      throw new BadRequestException(
        `Masa pemulihan ${KOMUNITAS_RESTORE_WINDOW_DAYS} hari sudah berakhir; komunitas ini tidak dapat dipulihkan.`
      );
    }
    const why = reasonInput?.trim() ? adminReason(actor, reasonInput) : null;
    const log = await this.prisma.auditLog.findFirst({
      where: { entityType: 'Komunitas', entityId: id, action: 'KOMUNITAS_SOFT_DELETE' },
      orderBy: { createdAt: 'desc' }
    });
    const diff = (log?.diff ?? null) as { membershipIds?: unknown } | null;
    const membershipIds = Array.isArray(diff?.membershipIds)
      ? (diff!.membershipIds as unknown[]).filter((v): v is string => typeof v === 'string')
      : [];

    const restored = await this.prisma.$transaction(async (tx) => {
      await tx.komunitas.update({ where: { id }, data: { deletedAt: null } });
      const res = membershipIds.length
        ? await tx.komunitasMembership.updateMany({
            where: { id: { in: membershipIds }, komunitasId: id, status: 'INACTIVE' },
            data: { status: 'ACTIVE', deactivatedReason: null, deactivatedAt: null, deactivatedById: null }
          })
        : { count: 0 };
      await tx.auditLog.create({
        data: {
          actorId: actor.id,
          action: 'KOMUNITAS_RESTORE',
          entityType: 'Komunitas',
          entityId: id,
          komunitasId: id,
          diff: withAdminMark(actor, {
            name: komunitas.name,
            deletedAt: komunitas.deletedAt!.toISOString(),
            membershipsRestored: res.count,
            reason: why
          })
        }
      });
      return res.count;
    });
    await notifyPengurusAdminChange(
      this.prisma,
      actor,
      id,
      `status komunitas ${komunitas.name} (dipulihkan)`,
      why ?? 'Komunitas dipulihkan',
      { aksi: 'RESTORE' }
    );
    return { restored: true, membershipsRestored: restored };
  }

  /**
   * Mengubah syarat minimal jumlah setoran terverifikasi untuk penarikan tabungan (0 = tanpa syarat).
   * Hanya PENGURUS komunitas itu (admin global tidak). Berlaku untuk penarikan berikutnya.
   * Perubahan dicatat di AuditLog; nilai yang sama tidak menulis apa pun.
   */
  async updateWithdrawRule(komunitasId: string, dto: UpdateWithdrawRuleDto, actor: AuthUser) {
    // Admin A2: Admin global (dalam wilayahnya; dipagari KomunitasRoleGuard) boleh mengubah dengan alasan wajib; selain itu hanya Pengurus komunitas ini.
    const adminCtx = isAdminActor(actor);
    const isPengurus = actor.memberships.some((m) => m.komunitasId === komunitasId && m.role === 'PENGURUS');
    if (!isPengurus && !adminCtx) throw new ForbiddenException('Hanya petugas komunitas ini yang dapat mengubah syarat setor penarikan');
    const why = adminCtx ? adminReason(actor, dto.reason) : null;

    const komunitas = await this.prisma.komunitas.findUnique({ where: { id: komunitasId } });
    if (!komunitas || komunitas.deletedAt) throw new NotFoundException('Komunitas tidak ditemukan');

    const from = komunitas.withdrawMinDeposits;
    const to = dto.withdrawMinDeposits;
    if (from === to) return { komunitasId, withdrawMinDeposits: to, changed: false };

    await this.prisma.$transaction(async (tx) => {
      await tx.komunitas.update({ where: { id: komunitasId }, data: { withdrawMinDeposits: to } });
      await tx.auditLog.create({
        data: {
          actorId: actor.id,
          action: 'KOMUNITAS_WITHDRAW_RULE_CHANGED',
          entityType: 'Komunitas',
          entityId: komunitasId,
          komunitasId: komunitasId,
          diff: adminCtx ? withAdminMark(actor, { from, to, reason: why }) : { from, to }
        }
      });
    });
    if (adminCtx) {
      await notifyPengurusAdminChange(this.prisma, actor, komunitasId, 'syarat setoran penarikan tabungan', why!, {
        aksi: 'WITHDRAW_RULE',
        from,
        to
      });
    }
    return { komunitasId, withdrawMinDeposits: to, changed: true };
  }

  /**
   * Admin "suspend komunitas" — reversible alternative to soft delete for an already-verified
   * komunitas. Stamps `suspendedAt` so it drops out of leaderboard/dashboard/report
   * calculations, but unlike softDelete does NOT touch memberships or join requests: the
   * komunitas keeps operating for its own members, it just stops counting platform-wide.
   */
  async suspend(id: string, dto: SuspendKomunitasDto, actor: AuthUser) {
    // Sensitive, hard-to-reverse-by-accident action — re-check the actor's admin role against
    // the DB on top of RolesGuard (defence in depth), same as verify/softDelete.
    await this.authService.assertStillGlobalAdmin(actor.id);

    const komunitas = await this.prisma.komunitas.findUnique({ where: { id } });
    if (!komunitas || komunitas.deletedAt) throw new NotFoundException('Komunitas tidak ditemukan');
    await assertAdminRegionScope(this.prisma, actor.id, komunitas.kecamatan);
    const why = adminReason(actor, dto.reason); // Admin A2 (D2): alasan wajib 5..300
    if (komunitas.verificationStatus !== 'APPROVED') {
      throw new BadRequestException('Hanya komunitas yang sudah disetujui yang bisa disuspend');
    }
    if (komunitas.suspendedAt) throw new BadRequestException('Komunitas sudah disuspend');

    await this.prisma.$transaction(async (tx) => {
      await tx.komunitas.update({ where: { id }, data: { suspendedAt: new Date(), suspendedById: actor.id } });
      await tx.auditLog.create({
        data: {
          actorId: actor.id,
          action: 'KOMUNITAS_SUSPEND',
          entityType: 'Komunitas',
          entityId: id,
          komunitasId: id,
          diff: withAdminMark(actor, { name: komunitas.name, reason: why })
        }
      });
    });
    // Pengurus menerima pemberitahuan Admin berisi alasan; Petugas menerima teks umum tanpa alasan bebas (aturan PR 4).
    await notifyPengurusAdminChange(this.prisma, actor, id, `status komunitas ${komunitas.name} (disuspend)`, why ?? '', {
      aksi: 'SUSPEND'
    });
    await this.notifyStaff(
      id,
      ['PETUGAS'],
      'Komunitas disuspend',
      `${komunitas.name} disuspend oleh admin: komunitas tidak dihitung di peringkat, dashboard, dan laporan kota. Hubungi admin untuk penjelasan.`
    );

    return { suspended: true };
  }

  /** Admin lifts a suspension — the komunitas resumes counting toward calculations immediately. */
  async unsuspend(id: string, actor: AuthUser, reason?: string) {
    await this.authService.assertStillGlobalAdmin(actor.id);

    const komunitas = await this.prisma.komunitas.findUnique({ where: { id } });
    if (!komunitas || komunitas.deletedAt) throw new NotFoundException('Komunitas tidak ditemukan');
    await assertAdminRegionScope(this.prisma, actor.id, komunitas.kecamatan);
    const why = adminReason(actor, reason); // Admin A2 (D2): alasan wajib 5..300
    if (!komunitas.suspendedAt) throw new BadRequestException('Komunitas tidak sedang disuspend');

    await this.prisma.$transaction(async (tx) => {
      await tx.komunitas.update({ where: { id }, data: { suspendedAt: null, suspendedById: null } });
      await tx.auditLog.create({
        data: {
          actorId: actor.id,
          action: 'KOMUNITAS_UNSUSPEND',
          entityType: 'Komunitas',
          entityId: id,
          komunitasId: id,
          diff: withAdminMark(actor, { name: komunitas.name, reason: why })
        }
      });
    });
    await notifyPengurusAdminChange(this.prisma, actor, id, `status komunitas ${komunitas.name} (suspend dicabut)`, why ?? '', {
      aksi: 'UNSUSPEND'
    });
    await this.notifyStaff(
      id,
      ['PETUGAS'],
      'Komunitas aktif kembali',
      `Suspend ${komunitas.name} sudah dicabut admin. Komunitas kembali dihitung di peringkat, dashboard, dan laporan kota.`
    );

    return { suspended: false };
  }

  /**
   * Admin history of soft-deleted komunitas. `deletedAt` lives on the row, but who removed
   * it and why is only in the audit log — join the two. `memberCount` is every membership
   * still attached (all INACTIVE after softDelete), i.e. the roster size at removal.
   */
  async listDeleted(actor: AuthUser, query: { search?: string; sortBy?: string; sortOrder?: string; page?: number; pageSize?: number }) {
    // Daftar Terhapus khusus Super Admin (peran atau SUPER_ADMIN_EMAIL); Admin Wilayah 403.
    if (actor.globalRole !== 'SUPER_ADMIN' && !(await isSuperAdmin(this.prisma, actor.id))) {
      throw new ForbiddenException('Hanya Super Admin yang dapat melihat komunitas terhapus');
    }
    const page = query.page && query.page > 0 ? query.page : 1;
    const pageSize = query.pageSize && query.pageSize > 0 ? query.pageSize : 20;

    const where: Prisma.KomunitasWhereInput = {
      deletedAt: { not: null },
      ...(query.search ? { OR: [{ name: ilikeContains(query.search) }, { address: ilikeContains(query.search) }] } : {})
    };

    const [items, total] = await Promise.all([
      this.prisma.komunitas.findMany({
        where,
        skip: (page - 1) * pageSize,
        take: pageSize,
        orderBy: resolveSort(DELETED_KOMUNITAS_SORT_FIELDS, query.sortBy, query.sortOrder, 'deletedAt'),
        include: { memberships: { select: { userId: true } } }
      }),
      this.prisma.komunitas.count({ where })
    ]);

    const logs = await this.prisma.auditLog.findMany({
      where: { entityType: 'Komunitas', action: 'KOMUNITAS_SOFT_DELETE', entityId: { in: items.map((k) => k.id) } },
      orderBy: { createdAt: 'desc' },
      include: { actor: { select: { id: true, name: true } } }
    });
    const logByKomunitas = new Map<string, (typeof logs)[number]>();
    for (const log of logs) {
      // findMany is newest-first, so the first entry seen per komunitas is the latest removal.
      if (!logByKomunitas.has(log.entityId)) logByKomunitas.set(log.entityId, log);
    }

    return {
      items: items.map((k) => {
        const log = logByKomunitas.get(k.id);
        const diff = (log?.diff ?? null) as unknown as { reason?: string | null } | null;
        return {
          id: k.id,
          name: k.name,
          slug: k.slug,
          kecamatan: k.kecamatan,
          kelurahan: k.kelurahan,
          verificationStatus: k.verificationStatus,
          createdAt: k.createdAt,
          deletedAt: k.deletedAt,
          memberCount: countDistinctMembers(k.memberships),
          removedAt: log?.createdAt ?? k.deletedAt,
          removedReason: diff?.reason ?? null,
          removedById: log?.actorId ?? null,
          removedByName: log?.actor?.name ?? null
        };
      }),
      total,
      page,
      pageSize
    };
  }

  async listNameHistory(komunitasId: string) {
    await this.findOne(komunitasId);
    return this.prisma.komunitasNameHistory.findMany({
      where: { komunitasId },
      orderBy: { changedAt: 'desc' },
      include: { changedBy: { select: { id: true, name: true } } }
    });
  }

  async listFacilityHistory(komunitasId: string) {
    await this.findOne(komunitasId);
    return this.prisma.komunitasFacilityHistory.findMany({
      where: { komunitasId },
      orderBy: { changedAt: 'desc' },
      include: { changedBy: { select: { id: true, name: true } } }
    });
  }

  async monthlySummary(id: string) {
    await this.findOne(id);
    // Keputusan tim No. 55: batas bulan memakai WIB agar konsisten dengan dashboard admin.
    const monthStart = startOfMonthWib();
    // E05/UA27 (K6): bulan menurut tanggal timbang (cadangan createdAt untuk data lama), tanpa ditolak.
    // Pengurus tahap 4 (keputusan pemilik No. 8): angka utama (totalWeightKg, transactionCount) kini hanya VERIFIED; yang menunggu
    // verifikasi (SUBMITTED) dipisah di `pending`. Berat memakai aturan seragam: baris OUTPUT+KG, cadangan totalWeightKg bila tanpa baris.
    const sumForStatus = async (status: 'VERIFIED' | 'SUBMITTED') => {
      const where: Prisma.WasteTransactionWhereInput = {
        komunitasId: id,
        deletedAt: null,
        status,
        ...depositDateWhere({ from: monthStart })
      };
      const [agg, lineAgg, linelessAgg] = await Promise.all([
        this.prisma.wasteTransaction.aggregate({ where, _sum: { totalValue: true }, _count: true }),
        this.prisma.wasteTransactionLine.aggregate({
          where: { direction: 'OUTPUT', uom: 'KG', transaction: where },
          _sum: { qty: true }
        }),
        this.prisma.wasteTransaction.aggregate({
          where: { ...where, lines: { none: {} } },
          _sum: { totalWeightKg: true }
        })
      ]);
      return {
        weightKg: round2(Number(lineAgg._sum.qty ?? 0) + Number(linelessAgg._sum.totalWeightKg ?? 0)),
        count: agg._count,
        value: Number(agg._sum.totalValue ?? 0)
      };
    };
    const [verified, pending] = await Promise.all([sumForStatus('VERIFIED'), sumForStatus('SUBMITTED')]);
    return {
      totalWeightKg: verified.weightKg,
      transactionCount: verified.count,
      totalValue: verified.value,
      pending: {
        count: pending.count,
        weightKg: pending.weightKg,
        value: pending.value
      }
    };
  }

  /**
   * N-6: angka agregat (berat, jumlah setoran, poin kolektif; dasar lambang di Jelajah) tetap terbuka bagi pengguna masuk, tetapi
   * `activityLog` (nama petugas/anggota per setoran) hanya untuk anggota komunitas itu, stafnya, dan Admin sewilayah.
   */
  async achievements(id: string, viewer?: AuthUser) {
    await this.findOne(id);
    const bolehRincian = viewer ? await bolehBacaKomunitas(this.prisma, viewer, id) : false;
    const where: Prisma.WasteTransactionWhereInput = { komunitasId: id, deletedAt: null, status: { in: ['SUBMITTED', 'VERIFIED'] } };

    const [aggregate, pointsAgg, recent] = await Promise.all([
      this.prisma.wasteTransaction.aggregate({ where, _sum: { totalWeightKg: true }, _count: true }),
      // E02: poin kolektif (dasar lambang komunitas) = jumlah EARN semua keanggotaan komunitas ini, rumus yang sama dengan Peringkat.
      this.prisma.pointsLedgerEntry.aggregate({ where: { type: 'EARN', membership: { komunitasId: id } }, _sum: { points: true } }),
      this.prisma.wasteTransaction.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take: 15,
        select: {
          id: true,
          wasteType: true,
          totalWeightKg: true,
          createdAt: true,
          selfReported: true,
          petugasMembership: { select: { user: { select: { name: true } } } },
          anggotaMembership: { select: { user: { select: { name: true } } } }
        }
      })
    ]);

    return {
      komunitasId: id,
      totalWeightKgAllTime: Number(aggregate._sum.totalWeightKg ?? 0),
      totalTransactions: aggregate._count,
      totalPointsAllTime: pointsAgg._sum.points ?? 0,
      activityLog: (bolehRincian ? recent : []).map((t) => ({
        id: t.id,
        wasteType: t.wasteType,
        totalWeightKg: Number(t.totalWeightKg),
        createdAt: t.createdAt,
        // A self-report has no petugas — petugasMembershipId is only a schema-required
        // placeholder (an arbitrary komunitas petugas), so don't surface it as "the petugas".
        petugasName: t.selfReported ? null : t.petugasMembership.user.name,
        anggotaName: t.anggotaMembership?.user.name ?? null
      }))
    };
  }

  /**
   * Keputusan tim No. 21: daftar nama dan peran anggota hanya untuk anggota komunitas itu
   * atau admin global. Orang yang belum bergabung hanya melihat jumlah anggota (memberCount)
   * dari profil komunitas.
   */
  async listPublicMembers(komunitasId: string, viewer: AuthUser) {
    const isMember = viewer.memberships.some((m) => m.komunitasId === komunitasId);
    // Butir 8: Admin Wilayah hanya boleh melihat daftar nama anggota komunitas sewilayah (403 di luar wilayah).
    if (viewer.globalRole) await assertAdminRegionForKomunitas(this.prisma, viewer, komunitasId);
    if (!viewer.globalRole && !isMember) {
      throw new ForbiddenException('Daftar nama anggota hanya dapat dilihat setelah Anda bergabung di komunitas ini');
    }
    const memberships = await this.prisma.komunitasMembership.findMany({
      where: { komunitasId, status: 'ACTIVE' },
      orderBy: { joinedAt: 'asc' },
      select: { role: true, joinedAt: true, user: { select: { id: true, name: true, avatarUrl: true } } }
    });

    const byUser = new Map<string, { id: string; name: string; avatarUrl: string | null; roles: KomunitasRole[]; joinedAt: Date }>();
    for (const m of memberships) {
      const existing = byUser.get(m.user.id);
      if (existing) {
        existing.roles.push(m.role);
      } else {
        byUser.set(m.user.id, { id: m.user.id, name: m.user.name, avatarUrl: m.user.avatarUrl, roles: [m.role], joinedAt: m.joinedAt });
      }
    }
    return Array.from(byUser.values());
  }

  async listMembers(komunitasId: string, role?: KomunitasRole, page = 1, pageSize = 20) {
    const where: Prisma.KomunitasMembershipWhereInput = { komunitasId, ...(role ? { role } : {}) };
    const [items, total, komunitas] = await Promise.all([
      this.prisma.komunitasMembership.findMany({
        where,
        skip: (page - 1) * pageSize,
        take: pageSize,
        orderBy: { joinedAt: 'desc' },
        include: { user: { select: { id: true, name: true, email: true, avatarUrl: true, status: true } } }
      }),
      this.prisma.komunitasMembership.count({ where }),
      this.prisma.komunitas.findUnique({ where: { id: komunitasId }, select: { withdrawMinDeposits: true } })
    ]);
    // Chip "Baru": logika sama dengan SavingsService.assertNewMemberRule (anggota baru = withdrawExempt false dan syarat > 0). Satu groupBy, tanpa saldo.
    const minDeposits = komunitas?.withdrawMinDeposits ?? 0;
    const counts = new Map<string, number>();
    // Satu groupBy untuk seluruh halaman (tanpa N+1); jumlah ditampilkan juga untuk anggota lama ("n dari N" di profil).
    const needCount = items.filter((m) => m.role === 'ANGGOTA').map((m) => m.id);
    if (needCount.length > 0) {
      const grouped = await this.prisma.wasteTransaction.groupBy({
        by: ['anggotaMembershipId'],
        where: { anggotaMembershipId: { in: needCount }, status: 'VERIFIED', deletedAt: null },
        _count: { _all: true }
      });
      for (const g of grouped) if (g.anggotaMembershipId) counts.set(g.anggotaMembershipId, g._count._all);
    }
    // Pengurus tahap 5: saldo tabungan (entri buku terakhir) dan poin (entri poin terakhir) per ANGGOTA halaman ini, dua kueri agregat tanpa N+1.
    // Endpoint hanya untuk PENGURUS/PETUGAS (KomunitasRoleGuard).
    const balances = new Map<string, number>();
    const points = new Map<string, number>();
    if (needCount.length > 0) {
      const [balRows, ptRows] = await Promise.all([
        this.prisma.$queryRaw<{ membershipId: string; balanceAfter: Prisma.Decimal }[]>`
          SELECT DISTINCT ON ("membershipId") "membershipId", "balanceAfter"
          FROM savings_ledger_entries WHERE "membershipId" IN (${Prisma.join(needCount)})
          ORDER BY "membershipId", seq DESC`,
        this.prisma.$queryRaw<{ membershipId: string; balanceAfter: number }[]>`
          SELECT DISTINCT ON ("membershipId") "membershipId", "balanceAfter"
          FROM points_ledger_entries WHERE "membershipId" IN (${Prisma.join(needCount)})
          ORDER BY "membershipId", "createdAt" DESC, id DESC`
      ]);
      for (const r of balRows) balances.set(r.membershipId, Number(r.balanceAfter));
      for (const r of ptRows) points.set(r.membershipId, Number(r.balanceAfter));
    }
    const withRule = items.map((m) => {
      const verifiedDeposits = counts.get(m.id) ?? 0;
      const isNewMember = !m.withdrawExempt && minDeposits > 0 && verifiedDeposits < minDeposits;
      return {
        ...m,
        verifiedDepositCount: verifiedDeposits,
        withdrawMinDeposits: minDeposits,
        balance: m.role === 'ANGGOTA' ? (balances.get(m.id) ?? 0) : null,
        points: m.role === 'ANGGOTA' ? (points.get(m.id) ?? 0) : null,
        withdrawRule: { isNewMember, verifiedDeposits, minDeposits }
      };
    });
    return { items: withRule, total, page, pageSize };
  }

  async addMember(komunitasId: string, dto: AddMemberDto, actorId?: string) {
    const komunitasMeta = await this.findOne(komunitasId);
    // Kuota akun staf: ditolak lebih awal (sebelum akun baru dibuat atau undangan dikirim); dicek ulang terkunci saat membuat keanggotaan.
    if (isStaffRole(dto.role)) await assertStaffQuota(this.prisma, komunitasId, dto.role);

    // A06: akun yang sudah ada (termasuk akun lama berhuruf besar) dicek tanpa peduli huruf besar-kecil.
    const email = normalizeEmail(dto.email);
    const existingUserId = await findUserIdByEmail(this.prisma, email);
    let user = existingUserId ? await this.prisma.user.findUnique({ where: { id: existingUserId } }) : null;
    let tempPassword: string | undefined;

    if (user) {
      const existingMembership = await this.prisma.komunitasMembership.findUnique({
        where: { userId_komunitasId_role: { userId: user.id, komunitasId, role: dto.role } }
      });
      if (existingMembership) {
        throw new BadRequestException('Pengguna sudah menjadi anggota dengan role ini di komunitas ini');
      }

      // Keputusan tim No. 16: bila akun sudah terdaftar dan BELUM menjadi anggota aktif komunitas ini,
      // kirim undangan yang harus diterima lebih dulu (tidak langsung menambah keanggotaan & tidak membocorkan nama akun).
      const alreadyActiveMemberHere = await this.prisma.komunitasMembership.findFirst({
        where: { userId: user.id, komunitasId, status: 'ACTIVE' },
        select: { id: true }
      });
      if (!alreadyActiveMemberHere) {
        const now = new Date();
        const existingPending = await this.prisma.komunitasInvitation.findFirst({
          where: { komunitasId, email, role: dto.role, status: 'PENDING', expiresAt: { gt: now } }
        });
        if (existingPending) {
          throw new ConflictException('Undangan untuk email dan peran ini masih menunggu tanggapan');
        }
        const expiresAt = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
        const invitation = await this.prisma.komunitasInvitation.create({
          data: {
            komunitasId,
            invitedById: actorId ?? null,
            userId: user.id,
            email,
            role: dto.role,
            rtRw: dto.rtRw?.trim() || null,
            status: 'PENDING',
            expiresAt
          }
        });
        await this.prisma.auditLog.create({
          data: {
            actorId: actorId ?? null,
            action: 'KOMUNITAS_INVITATION_SENT',
            entityType: 'KomunitasInvitation',
            entityId: invitation.id,
            komunitasId,
            diff: { role: invitation.role, expiresAt: invitation.expiresAt.toISOString() }
          }
        });
        if (this.notifications) {
          const roleText = dto.role === 'PENGURUS' ? 'Pengurus' : dto.role === 'PETUGAS' ? 'Petugas' : 'Anggota';
          this.notifications
            .notify(
              user.id,
              'VERIFICATION',
              'Undangan bergabung komunitas',
              `Anda diundang bergabung ke ${komunitasMeta.name} sebagai ${roleText}. Buka halaman Gabung Komunitas untuk menerima atau menolak.`,
              { komunitasId, invitationId: invitation.id }
            )
            .catch(() => undefined);
        }
        // D17 + No. 16: jangan kembalikan nama asli pemilik email di respons undangan.
        return {
          invited: true,
          invitation: {
            id: invitation.id,
            email: invitation.email,
            role: invitation.role,
            status: invitation.status,
            expiresAt: invitation.expiresAt
          }
        };
      }
    } else {
      // Keputusan tim No. 32: pengurus membuatkan akun baru untuk warganya dengan sandi yang ditentukan pengurus (atau sandi otomatis).
      const phone = dto.phone?.trim() || null;
      if (phone) {
        const phoneTaken = await this.prisma.user.findUnique({ where: { phone } });
        if (phoneTaken) throw new BadRequestException('Nomor telepon sudah terdaftar');
      }
      const initialPassword = dto.password?.trim() || buatSandiSementara();
      if (!dto.password?.trim()) tempPassword = initialPassword;
      try {
        user = await this.prisma.user.create({
          data: {
            email,
            name: dto.name,
            phone,
            passwordHash: hashPassword(initialPassword),
            // Sandi dibuat Pengurus (ditentukan atau acak), bukan pemilik akun: wajib diganti pada masuk pertama.
            mustChangePassword: true,
            emailVerifiedAt: new Date()
          }
        });
      } catch (err) {
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
          const target = (err.meta?.target as string[] | undefined)?.join(', ') ?? 'data';
          throw new BadRequestException(target.includes('phone') ? 'Nomor telepon sudah terdaftar' : 'Email sudah terdaftar');
        }
        throw err;
      }
    }

    const komunitas = await this.prisma.komunitas.findUniqueOrThrow({ where: { id: komunitasId } });
    const memberCode = await this.generateMemberCode(komunitas.slug, komunitasId, dto.role);

    const membership = await this.prisma.$transaction(async (tx) => {
      if (isStaffRole(dto.role)) await assertStaffQuota(tx, komunitasId, dto.role, true);
      return tx.komunitasMembership.create({
        data: {
          userId: user!.id,
          komunitasId,
          role: dto.role,
          memberCode,
          rtRw: dto.rtRw
        },
        include: { user: { select: { id: true, name: true, email: true } } }
      });
    });

    if (dto.role === 'PETUGAS' || dto.role === 'PENGURUS') {
      await this.ensureAnggotaMembership(user.id, komunitasId);
    }

    // Tanpa sandi: hanya penanda bahwa akun baru dibuat (sandi awal / sandi sementara tidak pernah masuk jejak).
    await this.prisma.auditLog.create({
      data: {
        actorId: actorId ?? null,
        action: 'KOMUNITAS_MEMBER_ADDED',
        entityType: 'KomunitasMembership',
        entityId: membership.id,
        komunitasId,
        diff: {
          userId: user.id,
          role: membership.role,
          rtRw: membership.rtRw ?? null,
          accountCreated: tempPassword !== undefined || !existingUserId
        }
      }
    });

    return { invited: false, membership, tempPassword };
  }

  /** Keputusan tim No. 16: daftar undangan komunitas PENDING yang belum kedaluwarsa milik pengguna login. */
  async listMyInvitations(user: AuthUser) {
    const now = new Date();
    const email = normalizeEmail(user.email);
    return this.prisma.komunitasInvitation.findMany({
      where: {
        status: 'PENDING',
        expiresAt: { gt: now },
        OR: [{ userId: user.id }, { email }]
      },
      orderBy: { createdAt: 'desc' },
      include: {
        komunitas: { select: { id: true, name: true, kecamatan: true, photoUrl: true } },
        invitedBy: { select: { id: true, name: true } }
      }
    });
  }

  /** Keputusan tim No. 16: pengguna menerima atau menolak undangan masuk komunitas. */
  async respondInvitation(invitationId: string, dto: RespondInvitationDto, user: AuthUser) {
    const inv = await this.prisma.komunitasInvitation.findUnique({
      where: { id: invitationId },
      include: { komunitas: { select: { id: true, name: true, slug: true, deletedAt: true } } }
    });
    if (!inv) throw new NotFoundException('Undangan tidak ditemukan');
    const isOwner = inv.userId === user.id || inv.email === normalizeEmail(user.email);
    if (!isOwner) throw new ForbiddenException('Anda tidak berhak menanggapi undangan ini');
    if (inv.status !== 'PENDING') throw new BadRequestException('Undangan ini sudah tidak berlaku');
    if (inv.expiresAt <= new Date()) {
      await this.prisma.komunitasInvitation.update({ where: { id: inv.id }, data: { status: 'EXPIRED' } });
      throw new BadRequestException('Undangan sudah kedaluwarsa');
    }
    if (inv.komunitas.deletedAt) throw new BadRequestException('Komunitas sudah tidak aktif');

    if (dto.action === 'DECLINE') {
      // N4: penolakan tercatat di jejak audit komunitas (pelaku = pengguna yang diundang).
      const declined = await this.prisma.$transaction(async (tx) => {
        const row = await tx.komunitasInvitation.update({
          where: { id: inv.id },
          data: { status: 'DECLINED', respondedAt: new Date() }
        });
        await tx.auditLog.create({
          data: {
            actorId: user.id,
            action: 'KOMUNITAS_INVITATION_DECLINED',
            entityType: 'KomunitasInvitation',
            entityId: inv.id,
            komunitasId: inv.komunitasId,
            diff: { role: inv.role, status: { from: inv.status, to: 'DECLINED' } }
          }
        });
        return row;
      });
      if (this.notifications && inv.invitedById) {
        this.notifications
          .notify(
            inv.invitedById,
            'VERIFICATION',
            'Undangan ditolak',
            `${user.name} menolak undangan bergabung ke ${inv.komunitas.name}.`,
            {
              komunitasId: inv.komunitasId,
              invitationId: inv.id
            }
          )
          .catch(() => undefined);
      }
      return { status: declined.status, invitationId: declined.id };
    }

    const existingMembership = await this.prisma.komunitasMembership.findUnique({
      where: { userId_komunitasId_role: { userId: user.id, komunitasId: inv.komunitasId, role: inv.role } }
    });
    const memberCode = existingMembership ? null : await this.generateMemberCode(inv.komunitas.slug, inv.komunitasId, inv.role);

    const accepted = await this.prisma.$transaction(async (tx) => {
      if (isStaffRole(inv.role) && existingMembership?.status !== 'ACTIVE') await assertStaffQuota(tx, inv.komunitasId, inv.role, true);
      if (existingMembership) {
        await tx.komunitasMembership.update({ where: { id: existingMembership.id }, data: { status: 'ACTIVE' } });
      } else {
        await tx.komunitasMembership.create({
          data: {
            userId: user.id,
            komunitasId: inv.komunitasId,
            role: inv.role,
            memberCode: memberCode!,
            rtRw: inv.rtRw
          }
        });
      }
      const row = await tx.komunitasInvitation.update({
        where: { id: inv.id },
        data: { status: 'ACCEPTED', userId: user.id, respondedAt: new Date() }
      });
      // N4: penerimaan tercatat di jejak audit komunitas.
      await tx.auditLog.create({
        data: {
          actorId: user.id,
          action: 'KOMUNITAS_INVITATION_ACCEPTED',
          entityType: 'KomunitasInvitation',
          entityId: inv.id,
          komunitasId: inv.komunitasId,
          diff: { role: inv.role, status: { from: inv.status, to: 'ACCEPTED' } }
        }
      });
      return row;
    });

    if (inv.role === 'PENGURUS' || inv.role === 'PETUGAS') {
      await this.ensureAnggotaMembership(user.id, inv.komunitasId);
    }

    if (this.notifications && inv.invitedById) {
      this.notifications
        .notify(
          inv.invitedById,
          'VERIFICATION',
          'Undangan diterima',
          `${user.name} menerima undangan bergabung ke ${inv.komunitas.name}.`,
          {
            komunitasId: inv.komunitasId,
            invitationId: inv.id
          }
        )
        .catch(() => undefined);
    }

    return { status: accepted.status, invitationId: accepted.id, komunitasId: inv.komunitasId };
  }

  /** Keputusan tim No. 16: daftar undangan milik komunitas untuk dilihat pengurus (tanpa membocorkan nama akun tujuan). */
  async listKomunitasInvitations(komunitasId: string) {
    return this.prisma.komunitasInvitation.findMany({
      where: { komunitasId },
      orderBy: { createdAt: 'desc' },
      select: { id: true, email: true, role: true, status: true, expiresAt: true, respondedAt: true, createdAt: true }
    });
  }

  /** Keputusan tim No. 16: pengurus membatalkan undangan yang masih PENDING. */
  async cancelInvitation(komunitasId: string, invitationId: string, actorId?: string) {
    const inv = await this.prisma.komunitasInvitation.findUnique({ where: { id: invitationId } });
    if (!inv || inv.komunitasId !== komunitasId) throw new NotFoundException('Undangan tidak ditemukan di komunitas ini');
    if (inv.status !== 'PENDING') throw new BadRequestException('Hanya undangan yang masih menunggu yang dapat dibatalkan');
    await this.prisma.$transaction(async (tx) => {
      await tx.komunitasInvitation.update({
        where: { id: invitationId },
        data: { status: 'CANCELLED', respondedAt: new Date() }
      });
      await tx.auditLog.create({
        data: {
          actorId: actorId ?? null,
          action: 'KOMUNITAS_INVITATION_CANCELLED',
          entityType: 'KomunitasInvitation',
          entityId: invitationId,
          komunitasId,
          diff: { role: inv.role, status: { from: inv.status, to: 'CANCELLED' } }
        }
      });
    });
    return { cancelled: true };
  }

  /**
   * Pengurus tahap 4: jumlah Pengurus aktif komunitas (pencatat pengganti bila tidak ada Petugas). `excludeUserId` + `targetRole`
   * dipakai saat ubah peran: orang yang sedang diubah dihitung sebagai Pengurus hanya bila tujuannya tetap PENGURUS.
   */
  private async countActivePengurus(
    komunitasId: string,
    excludeUserId?: string,
    targetRole?: string,
    db: Prisma.TransactionClient | PrismaService = this.prisma
  ): Promise<number> {
    const count = await db.komunitasMembership.count({
      where: { komunitasId, role: 'PENGURUS', status: 'ACTIVE', ...(excludeUserId ? { userId: { not: excludeUserId } } : {}) }
    });
    return count + (excludeUserId && targetRole === 'PENGURUS' ? 1 : 0);
  }

  /** Kunci per komunitas supaya hitung "Pengurus/Petugas aktif terakhir" + tulis tidak balapan (dilepas saat transaksi selesai). */
  private async lockStaffChange(tx: Prisma.TransactionClient, komunitasId: string): Promise<void> {
    await lockStaffChangeShared(tx, komunitasId);
  }

  async updateMemberStatus(komunitasId: string, membershipId: string, dto: UpdateMemberStatusDto, actor?: AuthUser) {
    const membership = await this.prisma.komunitasMembership.findUnique({ where: { id: membershipId } });
    if (!membership || membership.komunitasId !== komunitasId) {
      throw new NotFoundException('Keanggotaan tidak ditemukan di komunitas ini');
    }

    // Keputusan tim No. 17: cegah pengurus menonaktifkan peran Pengurus miliknya sendiri.
    if (actor && !actor.globalRole && dto.status === 'INACTIVE' && membership.role === 'PENGURUS' && membership.userId === actor.id) {
      throw new BadRequestException('Anda tidak dapat menonaktifkan peran Petugas milik Anda sendiri.');
    }

    // Pengurus tahap 3 (keputusan pemilik 11 Des): alasan wajib, dan pengajuan pencairan yang menunggu harus diselesaikan dulu.
    // Saldo boleh masih ada (tetap tersimpan). Hanya berlaku saat benar-benar berpindah dari aktif ke nonaktif.
    const deactivating = dto.status === 'INACTIVE' && membership.status === 'ACTIVE';
    // Admin A2 (D2): bila pelakunya Admin, alasan 5..300 wajib untuk setiap perubahan status (aktif maupun nonaktif).
    const adminWhy = actor && isAdminActor(actor) && membership.status !== dto.status ? adminReason(actor, dto.reason) : null;
    const reason = adminWhy ?? dto.reason?.trim() ?? '';
    if (dto.status === 'INACTIVE') {
      if (reason.length < 1 || reason.length > 300) throw new BadRequestException(PESAN_ALASAN_NONAKTIF);
    }
    if (deactivating) {
      const pendingWithdrawals = await this.prisma.savingsWithdrawalRequest.count({ where: { membershipId, status: 'PENDING' } });
      if (pendingWithdrawals > 0) {
        throw new BadRequestException(
          `Masih ada ${pendingWithdrawals} pengajuan pencairan yang menunggu. Selesaikan (setujui atau tolak) dulu sebelum menonaktifkan anggota.`
        );
      }
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      await this.lockStaffChange(tx, komunitasId);
      if (dto.status === 'INACTIVE' && membership.role === 'PETUGAS') {
        const otherActivePetugas = await tx.komunitasMembership.count({
          where: { komunitasId, role: 'PETUGAS', status: 'ACTIVE', id: { not: membershipId } }
        });
        // Pengurus tahap 4: Pengurus dihitung pencatat, jadi Petugas terakhir boleh dinonaktifkan selama masih ada Pengurus aktif.
        const activePengurus = otherActivePetugas === 0 ? await this.countActivePengurus(komunitasId, undefined, undefined, tx) : 1;
        if (otherActivePetugas === 0 && activePengurus === 0) {
          throw new BadRequestException(
            'Tidak bisa menonaktifkan pencatat komunitas terakhir. Tambahkan atau aktifkan pencatat komunitas baru terlebih dahulu.'
          );
        }
      }

      if (dto.status === 'INACTIVE' && membership.role === 'PENGURUS') {
        const otherActivePengurus = await tx.komunitasMembership.count({
          where: { komunitasId, role: 'PENGURUS', status: 'ACTIVE', id: { not: membershipId } }
        });
        if (otherActivePengurus === 0) {
          throw new BadRequestException(
            'Tidak bisa menonaktifkan Pengurus terakhir. Tambahkan atau aktifkan Pengurus baru terlebih dahulu.'
          );
        }
      }

      if (dto.status === 'ACTIVE' && membership.status !== 'ACTIVE' && isStaffRole(membership.role)) {
        await assertStaffQuota(tx, komunitasId, membership.role, true);
      }
      const row = await tx.komunitasMembership.update({
        where: { id: membershipId },
        data: {
          status: dto.status,
          ...(deactivating
            ? { deactivatedReason: reason, deactivatedAt: new Date(), deactivatedById: actor?.id ?? null }
            : dto.status === 'ACTIVE'
              ? { deactivatedReason: null, deactivatedAt: null, deactivatedById: null }
              : {})
        },
        include: { user: { select: { id: true, name: true, email: true } } }
      });
      if (membership.status !== dto.status) {
        await tx.auditLog.create({
          data: {
            actorId: actor?.id ?? null,
            action: 'KOMUNITAS_MEMBER_STATUS_CHANGED',
            entityType: 'KomunitasMembership',
            entityId: membershipId,
            komunitasId,
            diff: withAdminMark(actor ?? { globalRole: null }, {
              userId: membership.userId,
              role: membership.role,
              status: { from: membership.status, to: dto.status },
              ...(deactivating || adminWhy !== null ? { reason } : {})
            })
          }
        });
      }
      return row;
    });

    if (deactivating) {
      try {
        await this.notifications.notify(
          membership.userId,
          NotificationType.SYSTEM,
          'Keanggotaan dinonaktifkan',
          `Keanggotaan Anda di komunitas ini dinonaktifkan oleh Pengurus. Alasan: ${reason}. Saldo tabungan Anda tetap tersimpan.`,
          { komunitasId, membershipId, kind: 'MEMBER_DEACTIVATED' }
        );
      } catch {
        // Notifikasi gagal tidak boleh menggagalkan perubahan status yang sudah tercatat.
      }
    }

    if (actor && adminWhy !== null) {
      await notifyPengurusAdminChange(
        this.prisma,
        actor,
        komunitasId,
        `status keanggotaan (${membership.status} menjadi ${dto.status})`,
        adminWhy,
        {
          aksi: 'MEMBER_STATUS',
          membershipId
        }
      );
    }

    // Menonaktifkan keanggotaan tidak memaksa keluar: JwtStrategy membaca ulang keanggotaan AKTIF di setiap request, jadi akses yang
    // dicabut langsung hilang; FE memperbarui sesi dan memberi tahu pengguna. Paksa keluar hanya untuk urusan akun (suspend, sandi).
    return updated;
  }

  /**
   * Menonaktifkan/mengaktifkan SEMUA baris keanggotaan satu orang di satu komunitas sekaligus (satu transaksi, semua atau tidak sama sekali).
   * Pengganti PATCH berurutan per baris dari FE: orang yang punya beberapa peran (mis. Petugas + Anggota) tidak lagi bisa berakhir setengah
   * nonaktif bila satu langkah gagal. Aturan, audit, dan notifikasi sama dengan `updateMemberStatus`:
   * alasan wajib saat menonaktifkan (Admin: 5..300 untuk setiap perubahan), pengajuan pencairan menunggu harus diselesaikan dulu,
   * Pengurus/pencatat terakhir tidak boleh hilang, kuota staf berlaku saat mengaktifkan, dan Pengurus tidak boleh mengubah dirinya sendiri.
   * Satu audit per baris yang berubah; SATU notifikasi ke orangnya. Bila tidak ada baris yang perlu berubah, hasilnya `changedCount: 0` (idempoten).
   */
  async updateMemberStatusByUser(komunitasId: string, userId: string, dto: UpdateMemberStatusDto, actor?: AuthUser) {
    const semua = await this.prisma.komunitasMembership.findMany({ where: { komunitasId, userId }, orderBy: { joinedAt: 'asc' } });
    if (semua.length === 0) throw new NotFoundException('Orang ini tidak punya keanggotaan di komunitas ini');

    // Pengurus tidak boleh menonaktifkan/mengaktifkan dirinya sendiri lewat jalur ini (admin global tetap boleh, sama dengan jalur per baris).
    if (actor && !actor.globalRole && actor.id === userId) {
      throw new BadRequestException('Anda tidak dapat mengubah status keanggotaan Anda sendiri.');
    }

    const deactivating = dto.status === 'INACTIVE';
    const target = semua.filter((m) => m.status !== dto.status);
    const adminWhy = actor && isAdminActor(actor) && target.length > 0 ? adminReason(actor, dto.reason) : null;
    const reason = adminWhy ?? dto.reason?.trim() ?? '';
    if (deactivating && (reason.length < 1 || reason.length > 300)) throw new BadRequestException(PESAN_ALASAN_NONAKTIF);

    if (target.length === 0) {
      return { userId, komunitasId, status: dto.status, changedCount: 0, items: semua };
    }

    if (deactivating) {
      const pendingWithdrawals = await this.prisma.savingsWithdrawalRequest.count({
        where: { membershipId: { in: target.map((m) => m.id) }, status: 'PENDING' }
      });
      if (pendingWithdrawals > 0) {
        throw new BadRequestException(
          `Masih ada ${pendingWithdrawals} pengajuan pencairan yang menunggu. Selesaikan (setujui atau tolak) dulu sebelum menonaktifkan anggota.`
        );
      }
    }

    const items = await this.prisma.$transaction(async (tx) => {
      await this.lockStaffChange(tx, komunitasId);
      // Baca ulang di dalam kunci: baris yang berubah di antara pembacaan pertama dan kunci tidak boleh ikut ditimpa.
      const terkini = await tx.komunitasMembership.findMany({ where: { komunitasId, userId }, orderBy: { joinedAt: 'asc' } });
      const ubah = terkini.filter((m) => m.status !== dto.status);

      if (deactivating) {
        // Hitung staf LAIN (orang lain): semua baris orang ini ikut nonaktif, jadi baris aktif miliknya tidak boleh dianggap penopang.
        if (ubah.some((m) => m.role === 'PENGURUS')) {
          const lain = await tx.komunitasMembership.count({
            where: { komunitasId, role: 'PENGURUS', status: 'ACTIVE', userId: { not: userId } }
          });
          if (lain === 0) {
            throw new BadRequestException(
              'Tidak bisa menonaktifkan Pengurus terakhir. Tambahkan atau aktifkan Pengurus baru terlebih dahulu.'
            );
          }
        }
        if (ubah.some((m) => m.role === 'PETUGAS')) {
          const petugasLain = await tx.komunitasMembership.count({
            where: { komunitasId, role: 'PETUGAS', status: 'ACTIVE', userId: { not: userId } }
          });
          // Pengurus dihitung pencatat (Pengurus tahap 4): Petugas terakhir boleh dinonaktifkan selama masih ada Pengurus aktif lain.
          const pengurusLain =
            petugasLain === 0
              ? await tx.komunitasMembership.count({ where: { komunitasId, role: 'PENGURUS', status: 'ACTIVE', userId: { not: userId } } })
              : 1;
          if (petugasLain === 0 && pengurusLain === 0) {
            throw new BadRequestException(
              'Tidak bisa menonaktifkan pencatat komunitas terakhir. Tambahkan atau aktifkan pencatat komunitas baru terlebih dahulu.'
            );
          }
        }
      }

      const hasil: typeof terkini = [];
      for (const m of ubah) {
        if (!deactivating && isStaffRole(m.role)) await assertStaffQuota(tx, komunitasId, m.role, true);
        const row = await tx.komunitasMembership.update({
          where: { id: m.id },
          data: {
            status: dto.status,
            ...(deactivating
              ? { deactivatedReason: reason, deactivatedAt: new Date(), deactivatedById: actor?.id ?? null }
              : { deactivatedReason: null, deactivatedAt: null, deactivatedById: null })
          }
        });
        await tx.auditLog.create({
          data: {
            actorId: actor?.id ?? null,
            action: 'KOMUNITAS_MEMBER_STATUS_CHANGED',
            entityType: 'KomunitasMembership',
            entityId: m.id,
            komunitasId,
            diff: withAdminMark(actor ?? { globalRole: null }, {
              userId,
              role: m.role,
              status: { from: m.status, to: dto.status },
              ...(deactivating || adminWhy !== null ? { reason } : {})
            })
          }
        });
        hasil.push(row);
      }
      return { semua: terkini.map((m) => hasil.find((h) => h.id === m.id) ?? m), ubahan: hasil };
    });

    if (deactivating && items.ubahan.length > 0) {
      try {
        await this.notifications.notify(
          userId,
          NotificationType.SYSTEM,
          'Keanggotaan dinonaktifkan',
          `Keanggotaan Anda di komunitas ini dinonaktifkan oleh Pengurus. Alasan: ${reason}. Saldo tabungan Anda tetap tersimpan.`,
          { komunitasId, membershipId: items.ubahan[0].id, membershipIds: items.ubahan.map((m) => m.id), kind: 'MEMBER_DEACTIVATED' }
        );
      } catch {
        // Notifikasi gagal tidak boleh menggagalkan perubahan status yang sudah tercatat.
      }
    }

    if (actor && adminWhy !== null && items.ubahan.length > 0) {
      await notifyPengurusAdminChange(
        this.prisma,
        actor,
        komunitasId,
        `status keanggotaan (${items.ubahan.length} peran menjadi ${dto.status})`,
        adminWhy,
        { aksi: 'MEMBER_STATUS', membershipIds: items.ubahan.map((m) => m.id) }
      );
    }

    return { userId, komunitasId, status: dto.status, changedCount: items.ubahan.length, items: items.semua };
  }

  /**
   * Menandai satu keanggotaan sebagai anggota lama (exempt=true, bebas syarat setoran tarik tabungan) atau baru (false).
   * Pelaku: PENGURUS komunitas itu atau admin global (guard sudah memagari wilayah). Pengurus tidak boleh mengubah keanggotaan miliknya
   * sendiri. Perubahan dicatat di AuditLog; nilai yang sama tidak menulis apa pun.
   */
  async updateMemberWithdrawExempt(komunitasId: string, membershipId: string, dto: UpdateMemberWithdrawExemptDto, actor: AuthUser) {
    const isPengurus = actor.memberships.some((m) => m.komunitasId === komunitasId && m.role === 'PENGURUS');
    if (!actor.globalRole && !isPengurus)
      throw new ForbiddenException('Hanya Pengurus komunitas ini yang dapat mengubah status anggota lama atau baru');

    const membership = await this.prisma.komunitasMembership.findUnique({ where: { id: membershipId } });
    if (!membership || membership.komunitasId !== komunitasId) {
      throw new NotFoundException('Keanggotaan tidak ditemukan di komunitas ini');
    }
    if (!actor.globalRole && membership.userId === actor.id) {
      throw new ForbiddenException('Anda tidak dapat mengubah status anggota lama atau baru milik Anda sendiri');
    }
    if (membership.withdrawExempt === dto.exempt) return { membershipId, withdrawExempt: dto.exempt, changed: false };

    await this.prisma.$transaction(async (tx) => {
      await tx.komunitasMembership.update({ where: { id: membershipId }, data: { withdrawExempt: dto.exempt } });
      await tx.auditLog.create({
        data: {
          actorId: actor.id,
          action: 'KOMUNITAS_MEMBER_WITHDRAW_EXEMPT_CHANGED',
          entityType: 'KomunitasMembership',
          entityId: membershipId,
          komunitasId,
          diff: { userId: membership.userId, role: membership.role, withdrawExempt: { from: membership.withdrawExempt, to: dto.exempt } }
        }
      });
    });
    return { membershipId, withdrawExempt: dto.exempt, changed: true };
  }

  /**
   * Ubah peran oleh Pengurus (Pengurus tahap 3). Satu keanggotaan per peran; hierarki berjenjang (Pengurus otomatis juga Petugas dan
   * Anggota). Naik = membuat/mengaktifkan ulang keanggotaan peran tujuan (kuota staf berlaku). Turun = menonaktifkan keanggotaan peran
   * di atas tujuan (minimal satu Pengurus dan satu Petugas aktif tetap dijaga). Keanggotaan ANGGOTA (pemilik saldo) tidak disentuh.
   * `membershipId` boleh keanggotaan peran mana pun milik orang itu di komunitas ini. Respons: peran tertinggi baru.
   */
  async changeMemberRole(komunitasId: string, membershipId: string, dto: UpdateMemberRoleDto, actor: AuthUser) {
    const isPengurus = actor.memberships.some((m) => m.komunitasId === komunitasId && m.role === 'PENGURUS');
    if (!actor.globalRole && !isPengurus) throw new ForbiddenException('Hanya Pengurus komunitas ini yang dapat mengubah peran anggota');

    const ref = await this.prisma.komunitasMembership.findUnique({ where: { id: membershipId } });
    if (!ref || ref.komunitasId !== komunitasId) throw new NotFoundException('Keanggotaan tidak ditemukan di komunitas ini');
    if (ref.userId === actor.id) throw new BadRequestException('Anda tidak dapat mengubah peran Anda sendiri.');

    // Admin A2 (D2): alasan wajib 5..300 bila pelakunya Admin; Pengurus tetap opsional 1..300.
    const adminWhy = isAdminActor(actor) ? adminReason(actor, dto.reason) : null;
    const reason = adminWhy ?? (dto.reason?.trim() || undefined);
    if (reason && reason.length > 300) throw new BadRequestException('Alasan maksimal 300 karakter');

    const rank = { ANGGOTA: 1, PETUGAS: 2, PENGURUS: 3 } as const;
    const rows = await this.prisma.komunitasMembership.findMany({ where: { userId: ref.userId, komunitasId } });
    const active = rows.filter((r) => r.status === 'ACTIVE');
    if (active.length === 0) throw new BadRequestException('Anggota ini sedang nonaktif. Aktifkan dulu sebelum mengubah peran.');
    const current = active.reduce((a, b) => (rank[b.role] > rank[a.role] ? b : a)).role;
    const target = dto.role;
    if (current === target) throw new BadRequestException('Anggota ini sudah berperan sebagai itu.');

    const toDeactivate = active.filter((r) => rank[r.role] > rank[target]);

    const existingTarget = rows.find((r) => r.role === target);
    let newCode: string | null = null;
    if (!existingTarget) {
      const k = await this.prisma.komunitas.findUniqueOrThrow({ where: { id: komunitasId }, select: { slug: true } });
      newCode = await this.generateMemberCode(k.slug, komunitasId, target);
    }

    const result = await this.prisma.$transaction(async (tx) => {
      await this.lockStaffChange(tx, komunitasId);
      for (const row of toDeactivate) {
        if (row.role !== 'PETUGAS' && row.role !== 'PENGURUS') continue;
        const others = await tx.komunitasMembership.count({
          where: { komunitasId, role: row.role, status: 'ACTIVE', userId: { not: ref.userId } }
        });
        // Pengurus tahap 4: Petugas terakhir boleh turun selama masih ada Pengurus aktif lain (Pengurus dihitung pencatat).
        const othersOk =
          others > 0 || (row.role === 'PETUGAS' && (await this.countActivePengurus(komunitasId, ref.userId, target, tx)) > 0);
        if (!othersOk) {
          throw new BadRequestException(
            row.role === 'PENGURUS'
              ? 'Tidak bisa menurunkan Pengurus terakhir. Tambahkan atau aktifkan Pengurus baru terlebih dahulu.'
              : 'Tidak bisa menurunkan Petugas terakhir. Tambahkan atau aktifkan Petugas baru terlebih dahulu.'
          );
        }
      }
      if (isStaffRole(target) && !(existingTarget && existingTarget.status === 'ACTIVE'))
        await assertStaffQuota(tx, komunitasId, target, true);
      let targetRow = existingTarget;
      if (!targetRow) {
        targetRow = await tx.komunitasMembership.create({
          data: { userId: ref.userId, komunitasId, role: target, memberCode: newCode, rtRw: ref.rtRw }
        });
      } else if (targetRow.status !== 'ACTIVE') {
        targetRow = await tx.komunitasMembership.update({
          where: { id: targetRow.id },
          data: { status: 'ACTIVE', deactivatedReason: null, deactivatedAt: null, deactivatedById: null }
        });
      }
      for (const row of toDeactivate) {
        await tx.komunitasMembership.update({
          where: { id: row.id },
          data: { status: 'INACTIVE', deactivatedReason: reason ?? null, deactivatedAt: new Date(), deactivatedById: actor.id }
        });
      }
      await tx.auditLog.create({
        data: {
          actorId: actor.id,
          action: 'KOMUNITAS_MEMBER_ROLE_CHANGED',
          entityType: 'KomunitasMembership',
          entityId: targetRow.id,
          komunitasId,
          diff: withAdminMark(actor, { userId: ref.userId, role: { from: current, to: target }, ...(reason ? { reason } : {}) })
        }
      });
      return targetRow;
    });

    const label = { ANGGOTA: 'Anggota', PETUGAS: 'Petugas', PENGURUS: 'Pengurus' } as const;
    try {
      await this.notifications.notify(
        ref.userId,
        NotificationType.SYSTEM,
        'Peran Anda diubah',
        `Peran Anda di komunitas diubah dari ${label[current]} menjadi ${label[target]}.${reason ? ` Alasan: ${reason}` : ''}`,
        { komunitasId, kind: 'MEMBER_ROLE_CHANGED', role: target }
      );
    } catch {
      // Notifikasi gagal tidak boleh menggagalkan perubahan peran yang sudah tercatat.
    }
    if (adminWhy !== null) {
      await notifyPengurusAdminChange(
        this.prisma,
        actor,
        komunitasId,
        `peran anggota (${label[current]} menjadi ${label[target]})`,
        adminWhy,
        {
          aksi: 'MEMBER_ROLE',
          membershipId: result.id
        }
      );
    }
    return { membershipId: result.id, userId: ref.userId, role: target, previousRole: current };
  }

  private async membershipBalance(membershipId: string): Promise<number> {
    const latest = await this.prisma.savingsLedgerEntry.findFirst({ where: { membershipId }, orderBy: { seq: 'desc' } });
    return latest ? Number(latest.balanceAfter) : 0;
  }

  private formatRupiah(amount: number): string {
    return `Rp ${Math.round(amount).toLocaleString('id-ID')}`;
  }

  /**
   * Pratinjau dampak menonaktifkan satu keanggotaan (Pengurus tahap 3): saldo yang tetap tersimpan, setoran menunggu (SUBMITTED), dan
   * pengajuan pencairan menunggu (PENDING). canDeactivate=false bila masih ada pengajuan pencairan menunggu (harus diselesaikan dulu).
   */
  async deactivationImpact(komunitasId: string, membershipId: string) {
    const membership = await this.prisma.komunitasMembership.findUnique({ where: { id: membershipId } });
    if (!membership || membership.komunitasId !== komunitasId) {
      throw new NotFoundException('Keanggotaan tidak ditemukan di komunitas ini');
    }
    const [balance, pendingDeposits, pendingWithdrawals] = await Promise.all([
      this.membershipBalance(membershipId),
      this.prisma.wasteTransaction.count({
        where: { anggotaMembershipId: membershipId, status: 'SUBMITTED', deletedAt: null }
      }),
      this.prisma.savingsWithdrawalRequest.count({ where: { membershipId, status: 'PENDING' } })
    ]);
    let canDeactivate = true;
    let reason: string | undefined;
    if (membership.status !== 'ACTIVE') {
      canDeactivate = false;
      reason = 'Keanggotaan ini sudah nonaktif.';
    } else if (pendingWithdrawals > 0) {
      canDeactivate = false;
      reason = `Masih ada ${pendingWithdrawals} pengajuan pencairan yang menunggu. Selesaikan (setujui atau tolak) dulu sebelum menonaktifkan anggota.`;
    }
    return { membershipId, balance, pendingDeposits, pendingWithdrawals, canDeactivate, ...(reason ? { reason } : {}) };
  }

  /**
   * Pengurus mengatur ulang sandi Anggota/Petugas komunitasnya (Pengurus tahap 3, keputusan pemilik 11 Des). Menghasilkan sandi
   * sementara acak yang dikembalikan SEKALI di respons, menandai wajib ganti sandi, mencabut semua sesi target, dan mencatat AuditLog
   * (tanpa sandi). Hanya Pengurus komunitas itu (tanpa jalur admin global); target bukan Pengurus, bukan diri sendiri, dan akunnya aktif.
   */
  async resetMemberPassword(komunitasId: string, membershipId: string, actor: AuthUser) {
    const isPengurus = actor.memberships.some((m) => m.komunitasId === komunitasId && m.role === 'PENGURUS');
    if (!isPengurus) throw new ForbiddenException('Hanya Pengurus komunitas ini yang dapat mengatur ulang kata sandi anggota');

    const komunitas = await this.prisma.komunitas.findUnique({ where: { id: komunitasId }, select: { pengurusCanResetPassword: true } });
    if (!komunitas) throw new NotFoundException('Komunitas tidak ditemukan');
    if (!komunitas.pengurusCanResetPassword) {
      throw new ForbiddenException(
        'Atur ulang kata sandi oleh Pengurus sedang dimatikan di pengaturan komunitas ini. Nyalakan dulu di Pengaturan atau hubungi Admin.'
      );
    }

    const membership = await this.prisma.komunitasMembership.findUnique({
      where: { id: membershipId },
      include: { user: { select: { id: true, status: true, globalRoles: { select: { id: true } } } } }
    });
    if (!membership || membership.komunitasId !== komunitasId) {
      throw new NotFoundException('Keanggotaan tidak ditemukan di komunitas ini');
    }
    if (membership.userId === actor.id) {
      throw new BadRequestException('Anda tidak dapat mengatur ulang kata sandi milik Anda sendiri. Gunakan menu Ganti kata sandi.');
    }
    if (membership.role === 'PENGURUS') {
      throw new ForbiddenException('Kata sandi sesama Pengurus tidak dapat diatur ulang oleh Pengurus');
    }
    // Akun yang juga Pengurus (di komunitas mana pun) atau admin global tidak boleh diambil alih lewat keanggotaan lain.
    const targetIsPengurus = await this.prisma.komunitasMembership.count({
      where: { userId: membership.userId, role: 'PENGURUS', status: 'ACTIVE' }
    });
    if (targetIsPengurus > 0 || membership.user.globalRoles.length > 0) {
      throw new ForbiddenException(
        'Akun ini juga berperan sebagai Pengurus atau admin, jadi kata sandinya tidak dapat diatur ulang oleh Pengurus'
      );
    }
    if (membership.user.status !== 'ACTIVE') {
      throw new BadRequestException('Akun ini sudah nonaktif atau dihapus, jadi kata sandinya tidak dapat diatur ulang');
    }

    const temporaryPassword = buatSandiSementara();
    await this.prisma.$transaction(async (tx) => {
      await tx.user.update({
        where: { id: membership.userId },
        data: { passwordHash: hashPassword(temporaryPassword), mustChangePassword: true }
      });
      await tx.auditLog.create({
        data: {
          actorId: actor.id,
          action: 'KOMUNITAS_MEMBER_PASSWORD_RESET',
          entityType: 'KomunitasMembership',
          entityId: membershipId,
          komunitasId,
          diff: { userId: membership.userId, role: membership.role }
        }
      });
    });
    // Cabut semua sesi target: ia harus masuk dengan sandi sementara lalu mengganti sandi.
    await this.authService.invalidateSessions(membership.userId);
    try {
      await this.notifications.notify(
        membership.userId,
        NotificationType.SYSTEM,
        'Kata sandi Anda diatur ulang',
        'Pengurus mengatur ulang kata sandi Anda. Masuk dengan sandi sementara dari Pengurus, lalu segera ganti kata sandi.',
        { komunitasId, membershipId, kind: 'PASSWORD_RESET_BY_PENGURUS' }
      );
    } catch {
      // Notifikasi gagal tidak boleh menggagalkan atur ulang yang sudah tercatat.
    }
    return { membershipId, userId: membership.userId, temporaryPassword, mustChangePassword: true as const };
  }

  /** Keluarkan satu ORANG dari komunitas: semua baris perannya di komunitas ini dihapus sekaligus (satu baris per peran, jadi
   * menghapus baris Petugas saja menyisakan orang itu sebagai Anggota aktif). Ditolak bila ia Pengurus/Petugas aktif terakhir, atau
   * bila salah satu barisnya punya saldo, riwayat setoran, atau pesanan Pasar (datanya harus utuh; nonaktifkan saja). */
  async removeMember(komunitasId: string, membershipId: string, actor?: AuthUser, reasonInput?: string) {
    const reason = reasonInput?.trim();
    if (reasonInput !== undefined && (!reason || reason.length > 300)) throw new BadRequestException(PESAN_ALASAN_KELUARKAN);
    const membership = await this.prisma.komunitasMembership.findUnique({ where: { id: membershipId } });
    if (!membership || membership.komunitasId !== komunitasId) {
      throw new NotFoundException('Keanggotaan tidak ditemukan di komunitas ini');
    }

    const rows = await this.prisma.komunitasMembership.findMany({ where: { komunitasId, userId: membership.userId } });
    const ids = rows.map((r) => r.id);

    // Keputusan tim No. 17: cegah pengurus mengeluarkan peran Pengurus miliknya sendiri.
    if (actor && !actor.globalRole && membership.userId === actor.id && rows.some((r) => r.role === 'PENGURUS')) {
      throw new BadRequestException('Anda tidak dapat mengeluarkan peran Petugas milik Anda sendiri.');
    }

    // Pengurus tahap 3: keluarkan ditolak selama saldo tabungan masih ada (nonaktifkan saja; saldo tetap tersimpan).
    const saldo = (await Promise.all(ids.map((id) => this.membershipBalance(id)))).reduce((n, s) => n + s, 0);
    if (saldo > 0) {
      throw new BadRequestException(
        `Anggota masih memiliki saldo tabungan ${this.formatRupiah(saldo)}, jadi tidak bisa dikeluarkan. Nonaktifkan saja agar saldo tetap tersimpan.`
      );
    }

    const txCount = await this.prisma.wasteTransaction.count({
      where: {
        OR: [{ petugasMembershipId: { in: ids } }, { anggotaMembershipId: { in: ids } }, { recordedByMembershipId: { in: ids } }]
      }
    });
    if (txCount > 0) {
      throw new BadRequestException(
        'Keanggotaan ini memiliki riwayat setoran, jadi tidak bisa dihapus. Nonaktifkan saja agar data historis tetap aman.'
      );
    }
    // Pesanan Pasar merujuk keanggotaan pembeli (FK Restrict): tanpa pemeriksaan ini penghapusan gagal dengan galat 500.
    const orderCount = await this.prisma.marketOrder.count({ where: { buyerMembershipId: { in: ids } } });
    if (orderCount > 0) {
      throw new BadRequestException(
        'Keanggotaan ini memiliki riwayat pesanan Pasar, jadi tidak bisa dihapus. Nonaktifkan saja agar data historis tetap aman.'
      );
    }

    await this.prisma.$transaction(async (tx) => {
      await this.lockStaffChange(tx, komunitasId);
      for (const role of ['PENGURUS', 'PETUGAS'] as const) {
        if (rows.some((r) => r.role === role && r.status === 'ACTIVE')) {
          const others = await tx.komunitasMembership.count({
            where: { komunitasId, role, status: 'ACTIVE', userId: { not: membership.userId } }
          });
          // Pengurus tahap 4: Petugas terakhir boleh dikeluarkan selama masih ada Pengurus aktif lain (Pengurus dihitung pencatat).
          if (
            others === 0 &&
            !(role === 'PETUGAS' && (await this.countActivePengurus(komunitasId, membership.userId, undefined, tx)) > 0)
          ) {
            throw new BadRequestException(
              `Tidak bisa mengeluarkan ${role === 'PENGURUS' ? 'petugas' : 'pencatat komunitas'} terakhir. Tambahkan penggantinya terlebih dahulu.`
            );
          }
        }
      }
      await tx.komunitasMembership.deleteMany({ where: { id: { in: ids } } });
      await tx.auditLog.create({
        data: {
          actorId: actor?.id ?? null,
          action: 'KOMUNITAS_MEMBER_REMOVED',
          entityType: 'KomunitasMembership',
          entityId: membershipId,
          komunitasId,
          diff: {
            userId: membership.userId,
            role: membership.role,
            status: membership.status,
            ...(rows.length > 1 ? { roles: rows.map((r) => r.role) } : {}),
            ...(reason ? { reason } : {})
          }
        }
      });
    });
    if (reason) {
      try {
        await this.notifications.notify(
          membership.userId,
          NotificationType.SYSTEM,
          'Anda dikeluarkan dari komunitas',
          `Pengurus mengeluarkan Anda dari komunitas. Alasan: ${reason}`,
          { komunitasId, kind: 'MEMBER_REMOVED' }
        );
      } catch {
        // Notifikasi gagal tidak boleh menggagalkan pengeluaran yang sudah tercatat.
      }
    }
    // Tidak memaksa keluar: akses ke komunitas ini hilang di request berikutnya (JwtStrategy), dan FE menyesuaikan tampilan.
    return { removed: true };
  }

  /**
   * Admin-only, driven from the users console: reconcile a user's komunitas memberships
   * to exactly one primary komunitas + role (plus the auto-Anggota shadow for a
   * pengurus/petugas), or to no komunitas at all when `komunitasId` is null. There is no
   * in-place "change role" on a membership row — the memberCode is role-derived — so a
   * role or komunitas change is a delete-and-recreate, done here in one transaction.
   * Memberships that carry setoran history are deactivated instead of deleted so the FKs
   * stay intact; the same "don't strand the last active pengurus/petugas" guard as
   * removeMember applies to every komunitas the user is leaving.
   */
  async setUserMembership(
    userId: string,
    komunitasId: string | null,
    role: 'PENGURUS' | 'PETUGAS' | 'ANGGOTA' | null,
    actorId: string,
    /** Admin A2 (D2): alasan 5..300 untuk jejak audit dan notifikasi Pengurus; diwajibkan oleh controller. Tanpa alasan = perilaku lama. */
    reason?: string
  ): Promise<{ updated: true }> {
    // C18: pembatas setara deleteUser/updateStatus. Pelaku harus masih admin global, tidak bisa mengubah keanggotaan dirinya sendiri,
    // dan keanggotaan akun admin hanya bisa diubah Super Admin.
    await this.authService.assertStillGlobalAdmin(actorId);
    if (userId === actorId) {
      throw new BadRequestException('Anda tidak dapat mengubah keanggotaan komunitas akun Anda sendiri.');
    }

    const user = await this.prisma.user.findUnique({ where: { id: userId }, include: { memberships: true, globalRoles: true } });
    if (!user || user.status === 'DELETED') throw new NotFoundException('Pengguna tidak ditemukan');
    if (user.globalRoles.length > 0 && !(await isSuperAdmin(this.prisma, actorId))) {
      throw new ForbiddenException('Hanya Super Admin yang dapat mengubah keanggotaan komunitas akun admin.');
    }

    if (komunitasId) {
      if (!role) throw new BadRequestException('Peran wajib dipilih saat menetapkan komunitas');
    } else {
      komunitasId = null;
      role = null;
    }

    const target = komunitasId
      ? await this.prisma.komunitas.findFirst({ where: { id: komunitasId, deletedAt: null, suspendedAt: null } })
      : null;
    if (komunitasId && !target) throw new NotFoundException('Komunitas tidak ditemukan');
    if (target) await assertAdminRegionScope(this.prisma, actorId, target.kecamatan);

    // A membership left untouched: the exact target, plus the auto-Anggota shadow in the
    // same komunitas when the target role is pengurus/petugas.
    const isKept = (m: { komunitasId: string; role: string }) =>
      !!komunitasId &&
      m.komunitasId === komunitasId &&
      (m.role === role || (m.role === 'ANGGOTA' && (role === 'PENGURUS' || role === 'PETUGAS')));

    // Guard: never strand a komunitas without its last active pengurus/petugas.
    for (const m of user.memberships) {
      if (m.status !== 'ACTIVE' || isKept(m)) continue;
      if (m.role !== 'PENGURUS' && m.role !== 'PETUGAS') continue;
      const others = await this.prisma.komunitasMembership.count({
        where: { komunitasId: m.komunitasId, role: m.role, status: 'ACTIVE', id: { not: m.id } }
      });
      if (others === 0) {
        const label = m.role === 'PENGURUS' ? 'petugas' : 'pencatat komunitas';
        throw new BadRequestException(
          `Pengguna ini ${label} terakhir yang aktif di salah satu komunitas. Tunjuk penggantinya lebih dulu sebelum memindahkannya.`
        );
      }
    }

    // Keputusan tim No. 15: admin hanya menonaktifkan keanggotaan (status INACTIVE), tidak pernah menghapus permanen,
    // agar riwayat poin, tabungan (append-only FK Restrict), penukaran hadiah, event, dan pesanan tetap utuh.

    // Member codes are role-derived and generated with their own queries — mint them up front.
    let primaryCode: string | undefined;
    let anggotaCode: string | undefined;
    if (komunitasId && role && target) {
      if (!user.memberships.some((m) => m.komunitasId === komunitasId && m.role === role)) {
        primaryCode = await this.generateMemberCode(target.slug, komunitasId, role);
      }
      if (
        (role === 'PENGURUS' || role === 'PETUGAS') &&
        !user.memberships.some((m) => m.komunitasId === komunitasId && m.role === 'ANGGOTA')
      ) {
        anggotaCode = await this.generateMemberCode(target.slug, komunitasId, 'ANGGOTA');
      }
    }

    const needsWork =
      user.memberships.some((m) => (isKept(m) ? m.status !== 'ACTIVE' : m.status === 'ACTIVE')) || !!primaryCode || !!anggotaCode;
    if (!needsWork) return { updated: true };

    const initialSnapshot = user.memberships
      .map((m) => `${m.id}:${m.status}`)
      .sort()
      .join('|');
    const conflictMessage = 'Keanggotaan pengguna sedang diubah oleh permintaan lain. Muat ulang data lalu coba lagi.';

    try {
      await this.prisma.$transaction(async (tx) => {
        // RGD02: kunci baris user agar dua permintaan bersamaan terserialisasi, lalu cek snapshot keanggotaan.
        await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;
        const currentMemberships = await tx.komunitasMembership.findMany({
          where: { userId },
          select: { id: true, status: true }
        });
        const currentSnapshot = currentMemberships
          .map((m) => `${m.id}:${m.status}`)
          .sort()
          .join('|');
        if (currentSnapshot !== initialSnapshot) {
          throw new ConflictException(conflictMessage);
        }

        // Kuota akun staf: hanya bila peran staf target benar-benar bertambah aktif (dibuat baru atau diaktifkan kembali).
        if (komunitasId && role && isStaffRole(role)) {
          const primary = user.memberships.find((m) => m.komunitasId === komunitasId && m.role === role);
          if (!primary || primary.status !== 'ACTIVE') await assertStaffQuota(tx, komunitasId, role, true);
        }

        for (const m of user.memberships) {
          if (isKept(m)) {
            if (m.status !== 'ACTIVE') await tx.komunitasMembership.update({ where: { id: m.id }, data: { status: 'ACTIVE' } });
            continue;
          }
          // Lepas tautan narahubung dan nonaktifkan keanggotaan (tidak pernah delete permanen).
          if (m.status !== 'INACTIVE') {
            await tx.komunitas.updateMany({ where: { contactMembershipId: m.id }, data: { contactMembershipId: null } });
            await tx.komunitasMembership.update({ where: { id: m.id }, data: { status: 'INACTIVE' } });
          }
        }

        if (komunitasId && role) {
          if (primaryCode) {
            await tx.komunitasMembership.create({ data: { userId, komunitasId, role, memberCode: primaryCode, status: 'ACTIVE' } });
          }
          if (anggotaCode) {
            await tx.komunitasMembership.create({
              data: { userId, komunitasId, role: 'ANGGOTA', memberCode: anggotaCode, status: 'ACTIVE' }
            });
          }
        }

        await tx.auditLog.create({
          data: {
            actorId,
            action: 'ADMIN_USER_MEMBERSHIP_SET',
            entityType: 'User',
            entityId: userId,
            komunitasId: komunitasId ?? null,
            diff: {
              to: komunitasId ? { komunitasId, role } : null,
              from: user.memberships.map((m) => `${m.komunitasId}:${m.role}:${m.status}`),
              ...(reason ? { reason, byAdmin: true } : {})
            }
          }
        });
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && (err.code === 'P2002' || err.code === 'P2025' || err.code === 'P2034')) {
        throw new ConflictException(conflictMessage);
      }
      throw err;
    }

    // Admin A2: Pengurus komunitas tujuan DAN komunitas asal (keanggotaan aktif sebelumnya) diberi tahu beserta alasan.
    if (reason) {
      const adminActor = { id: actorId, globalRole: 'REGIONAL_ADMIN' } as unknown as Pick<AuthUser, 'id' | 'globalRole'>;
      const affected = new Set<string>(user.memberships.filter((m) => m.status === 'ACTIVE').map((m) => m.komunitasId));
      if (komunitasId) affected.add(komunitasId);
      for (const kid of affected) {
        await notifyPengurusAdminChange(this.prisma, adminActor, kid, `keanggotaan ${user.name}`, reason, {
          aksi: 'MEMBERSHIP_SET',
          userId
        });
      }
    }
    // Peran/komunitas dipindah tanpa memaksa keluar: JwtStrategy memakai keanggotaan terbaru di request berikutnya, FE menyesuaikan.
    return { updated: true };
  }

  /**
   * Keputusan tim No. 73: warga boleh keluar sendiri dari komunitas bila saldo tabungannya nol
   * (dan tidak ada pesanan Pasar berjalan serta tidak memegang peran staf aktif). Keanggotaan
   * dinonaktifkan (status INACTIVE), tidak dihapus, agar riwayat tetap utuh.
   */
  async leaveKomunitas(komunitasId: string, user: AuthUser): Promise<{ left: true; komunitasId: string }> {
    const activeMemberships = await this.prisma.komunitasMembership.findMany({
      where: { userId: user.id, komunitasId, status: 'ACTIVE' }
    });
    if (activeMemberships.length === 0) {
      throw new NotFoundException('Anda tidak terdaftar sebagai anggota aktif di komunitas ini.');
    }
    if (activeMemberships.some((m) => m.role === 'PENGURUS' || m.role === 'PETUGAS')) {
      throw new BadRequestException(
        'Staf komunitas tidak dapat keluar sendiri. Minta petugas lain menonaktifkan peran staf Anda terlebih dahulu.'
      );
    }
    const anggota = activeMemberships.find((m) => m.role === 'ANGGOTA');
    if (!anggota) {
      throw new NotFoundException('Keanggotaan Anggota tidak ditemukan di komunitas ini.');
    }

    const savingsAgg = await this.prisma.savingsLedgerEntry.aggregate({
      where: { membershipId: anggota.id },
      _sum: { amount: true }
    });
    const balance = Number(savingsAgg._sum.amount ?? 0);
    if (balance > 0) {
      throw new BadRequestException(
        `Anda masih memiliki saldo tabungan Rp ${balance.toLocaleString('id-ID')} di komunitas ini. Cairkan saldo tabungan Anda terlebih dahulu sebelum keluar.`
      );
    }
    if (balance < 0) {
      throw new BadRequestException(
        'Saldo tabungan Anda di komunitas ini masih minus. Selesaikan penyesuaian saldo bersama petugas sebelum keluar.'
      );
    }

    const activeOrders = await this.prisma.marketOrder.count({
      where: { buyerMembershipId: anggota.id, status: { in: ['PENDING', 'CONFIRMED'] } }
    });
    if (activeOrders > 0) {
      throw new BadRequestException(
        'Anda masih memiliki pesanan Pasar yang sedang berjalan di komunitas ini. Selesaikan atau batalkan pesanan terlebih dahulu.'
      );
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.komunitasMembership.update({ where: { id: anggota.id }, data: { status: 'INACTIVE' } });
      await tx.auditLog.create({
        data: {
          actorId: user.id,
          action: 'KOMUNITAS_MEMBER_LEFT',
          entityType: 'KomunitasMembership',
          entityId: anggota.id,
          komunitasId: komunitasId,
          diff: { komunitasId, role: anggota.role }
        }
      });
    });

    return { left: true, komunitasId };
  }

  /** Requester withdraws their own still-pending join request. */
  async withdrawJoinRequest(komunitasId: string, userId: string) {
    const request = await this.prisma.komunitasJoinRequest.findUnique({
      where: { userId_komunitasId: { userId, komunitasId } }
    });
    if (!request) throw new NotFoundException('Permintaan bergabung tidak ditemukan');
    if (request.status !== 'PENDING') {
      throw new BadRequestException('Hanya permintaan yang masih menunggu yang bisa dibatalkan');
    }
    await this.prisma.komunitasJoinRequest.delete({ where: { id: request.id } });
    return { withdrawn: true };
  }

  async requestJoin(komunitasId: string, userId: string, rtRwInput?: string) {
    const rtRw = rtRwInput?.trim() || null;
    const target = await this.findOne(komunitasId);
    // UA02: komunitas yang belum disetujui admin belum beroperasi (C19), jadi belum menerima anggota baru.
    if (target.verificationStatus !== 'APPROVED') {
      throw new BadRequestException('Komunitas ini belum terverifikasi, jadi belum bisa menerima anggota baru.');
    }

    const activeMembership = await this.prisma.komunitasMembership.findUnique({
      where: { userId_komunitasId_role: { userId, komunitasId, role: 'ANGGOTA' } }
    });
    if (activeMembership?.status === 'ACTIVE') {
      throw new BadRequestException('Anda sudah menjadi anggota komunitas ini');
    }

    const existing = await this.prisma.komunitasJoinRequest.findUnique({
      where: { userId_komunitasId: { userId, komunitasId } }
    });
    if (existing?.status === 'PENDING') {
      throw new BadRequestException('Permintaan bergabung Anda masih menunggu persetujuan petugas');
    }

    const joinRequest = await ulangBilaBentrokUnik(() =>
      this.prisma.komunitasJoinRequest.upsert({
        where: { userId_komunitasId: { userId, komunitasId } },
        update: { status: 'PENDING', resolvedAt: null, resolvedById: null, rejectionReason: null, requestedAt: new Date(), rtRw },
        create: { userId, komunitasId, status: 'PENDING', rtRw }
      })
    );

    const [komunitas, requester, pengurus] = await Promise.all([
      this.prisma.komunitas.findUnique({ where: { id: komunitasId }, select: { name: true } }),
      this.prisma.user.findUnique({ where: { id: userId }, select: { name: true } }),
      this.prisma.komunitasMembership.findMany({ where: { komunitasId, role: 'PENGURUS', status: 'ACTIVE' }, select: { userId: true } })
    ]);
    await Promise.all(
      pengurus.map((p) =>
        this.notifications.notify(
          p.userId,
          'VERIFICATION',
          'Permintaan bergabung baru',
          `${requester?.name ?? 'Seseorang'} ingin bergabung dengan ${komunitas?.name ?? 'komunitas Anda'}.`,
          { komunitasId, joinRequestId: joinRequest.id }
        )
      )
    ).catch(() => undefined);

    return joinRequest;
  }

  async listJoinRequests(komunitasId: string, status?: 'PENDING' | 'APPROVED' | 'REJECTED') {
    return this.prisma.komunitasJoinRequest.findMany({
      where: { komunitasId, status: status ?? 'PENDING' },
      orderBy: { requestedAt: 'desc' },
      include: { user: { select: { id: true, name: true, email: true, avatarUrl: true } } }
    });
  }

  async listMyJoinRequests(userId: string) {
    return this.prisma.komunitasJoinRequest.findMany({
      where: { userId },
      orderBy: { requestedAt: 'desc' },
      include: { komunitas: { select: { id: true, name: true, photoUrl: true } } }
    });
  }

  async resolveJoinRequest(komunitasId: string, requestId: string, dto: ResolveJoinRequestDto, actorId: string) {
    const request = await this.prisma.komunitasJoinRequest.findUnique({ where: { id: requestId } });
    if (!request || request.komunitasId !== komunitasId) {
      throw new NotFoundException('Permintaan bergabung tidak ditemukan di komunitas ini');
    }
    if (request.status !== 'PENDING') {
      throw new ConflictException('Permintaan ini sudah diproses.');
    }

    const komunitasName =
      (await this.prisma.komunitas.findUnique({ where: { id: komunitasId }, select: { name: true } }))?.name ?? 'komunitas';

    if (dto.status === 'REJECTED') {
      const rejectionReason = dto.reason?.trim() || null;
      if (!rejectionReason || rejectionReason.length > 300) throw new BadRequestException(PESAN_ALASAN_TOLAK);
      const rejected = await this.prisma.$transaction(async (tx) => {
        const claimed = await tx.komunitasJoinRequest.updateMany({
          where: { id: requestId, komunitasId, status: 'PENDING' },
          data: { status: 'REJECTED', resolvedAt: new Date(), resolvedById: actorId, rejectionReason }
        });
        if (claimed.count === 0) {
          throw new ConflictException('Permintaan ini sudah diproses.');
        }
        const row = await tx.komunitasJoinRequest.findUniqueOrThrow({ where: { id: requestId } });
        await tx.auditLog.create({
          data: {
            actorId,
            action: 'KOMUNITAS_JOIN_REQUEST_REJECTED',
            entityType: 'KomunitasJoinRequest',
            entityId: requestId,
            komunitasId,
            diff: { userId: request.userId, status: { from: 'PENDING', to: 'REJECTED' }, reason: rejectionReason }
          }
        });
        return row;
      });
      const body = rejectionReason
        ? `Permintaan bergabung Anda ke ${komunitasName} ditolak. Alasan: ${rejectionReason}`
        : `Permintaan bergabung Anda ke ${komunitasName} ditolak.`;
      if (this.notifications) {
        this.notifications
          .notify(request.userId, 'VERIFICATION', 'Permintaan bergabung ditolak', body, { komunitasId })
          .catch(() => undefined);
      }
      return rejected;
    }

    const komunitas = await this.prisma.komunitas.findUniqueOrThrow({ where: { id: komunitasId } });

    const approved = await ulangBilaBentrokUnik(() =>
      this.prisma.$transaction(async (tx) => {
        const claimed = await tx.komunitasJoinRequest.updateMany({
          where: { id: requestId, komunitasId, status: 'PENDING' },
          data: { status: 'APPROVED', resolvedAt: new Date(), resolvedById: actorId }
        });
        if (claimed.count === 0) {
          throw new ConflictException('Permintaan ini sudah diproses.');
        }
        const existingMembership = await tx.komunitasMembership.findUnique({
          where: { userId_komunitasId_role: { userId: request.userId, komunitasId, role: 'ANGGOTA' } }
        });
        if (existingMembership) {
          // RT/RW dari permintaan disalin hanya bila keanggotaan belum punya.
          await tx.komunitasMembership.update({
            where: { id: existingMembership.id },
            data: { status: 'ACTIVE', ...(request.rtRw && !existingMembership.rtRw ? { rtRw: request.rtRw } : {}) }
          });
        } else {
          const memberCode = await this.generateMemberCode(komunitas.slug, komunitasId, 'ANGGOTA');
          await tx.komunitasMembership.create({
            data: { userId: request.userId, komunitasId, role: 'ANGGOTA', memberCode, rtRw: request.rtRw }
          });
        }
        const row = await tx.komunitasJoinRequest.findUniqueOrThrow({ where: { id: requestId } });
        await tx.auditLog.create({
          data: {
            actorId,
            action: 'KOMUNITAS_JOIN_REQUEST_APPROVED',
            entityType: 'KomunitasJoinRequest',
            entityId: requestId,
            komunitasId,
            diff: { userId: request.userId, status: { from: 'PENDING', to: 'APPROVED' } }
          }
        });
        return row;
      })
    );

    this.notifications
      .notify(request.userId, 'VERIFICATION', 'Permintaan bergabung diterima', `Anda kini anggota ${komunitasName}. Selamat datang!`, {
        komunitasId
      })
      .catch(() => undefined);

    return approved;
  }

  /**
   * Admin A2 (butir 7, A2-D5): Admin membuat akun komunitas dengan sandi awal. Akun diberi `mustChangePassword` (wajib ganti sandi saat masuk
   * pertama, sama dengan sandi sementara Pengurus), kuota staf komunitas dihormati (409), PENGURUS/PETUGAS otomatis juga ANGGOTA (hierarki
   * berjenjang seperti `addMember`), dan semuanya tercatat di AuditLog (tanpa sandi). Admin Wilayah hanya untuk komunitas sewilayah.
   */
  async createCommunityAccount(
    dto: {
      name: string;
      email: string;
      phone?: string | null;
      komunitasId: string;
      role: 'ANGGOTA' | 'PETUGAS' | 'PENGURUS';
      initialPassword: string;
    },
    actor: AuthUser
  ) {
    await this.authService.assertStillGlobalAdmin(actor.id);
    const komunitas = await this.prisma.komunitas.findFirst({ where: { id: dto.komunitasId, deletedAt: null } });
    if (!komunitas) throw new NotFoundException('Komunitas tidak ditemukan');
    await assertAdminRegionScope(this.prisma, actor.id, komunitas.kecamatan);

    const email = normalizeEmail(dto.email);
    if (await findUserIdByEmail(this.prisma, email)) {
      throw coded(BadRequestException, 'Email sudah terdaftar', AUTH_ERROR_CODE.EMAIL_TAKEN);
    }
    const phone = dto.phone?.trim() || null;
    if (phone && (await this.prisma.user.findUnique({ where: { phone }, select: { id: true } }))) {
      throw coded(BadRequestException, 'Nomor telepon sudah terdaftar', AUTH_ERROR_CODE.PHONE_TAKEN);
    }
    // Ditolak lebih awal (sebelum akun dibuat); dicek ulang terkunci di dalam transaksi.
    if (isStaffRole(dto.role)) await assertStaffQuota(this.prisma, komunitas.id, dto.role);

    const primaryCode = await this.generateMemberCode(komunitas.slug, komunitas.id, dto.role);
    const anggotaCode = dto.role === 'ANGGOTA' ? null : await this.generateMemberCode(komunitas.slug, komunitas.id, 'ANGGOTA');

    try {
      return await this.prisma.$transaction(async (tx) => {
        if (isStaffRole(dto.role)) await assertStaffQuota(tx, komunitas.id, dto.role, true);
        const user = await tx.user.create({
          data: {
            email,
            name: dto.name.trim(),
            phone,
            passwordHash: hashPassword(dto.initialPassword),
            mustChangePassword: true,
            emailVerifiedAt: new Date()
          }
        });
        const membership = await tx.komunitasMembership.create({
          data: { userId: user.id, komunitasId: komunitas.id, role: dto.role, memberCode: primaryCode }
        });
        if (anggotaCode) {
          await tx.komunitasMembership.create({
            data: { userId: user.id, komunitasId: komunitas.id, role: 'ANGGOTA', memberCode: anggotaCode }
          });
        }
        await tx.auditLog.create({
          data: {
            actorId: actor.id,
            action: 'ADMIN_COMMUNITY_ACCOUNT_CREATED',
            entityType: 'User',
            entityId: user.id,
            komunitasId: komunitas.id,
            diff: { name: user.name, email: user.email, role: dto.role, komunitasId: komunitas.id, mustChangePassword: true, byAdmin: true }
          }
        });
        return {
          userId: user.id,
          name: user.name,
          email: user.email,
          phone: user.phone,
          komunitasId: komunitas.id,
          komunitasName: komunitas.name,
          role: dto.role,
          membershipId: membership.id,
          memberCode: membership.memberCode,
          mustChangePassword: true
        };
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        const target = (err.meta?.target as string[] | undefined)?.join(', ') ?? '';
        throw new BadRequestException(target.includes('phone') ? 'Nomor telepon sudah terdaftar' : 'Email sudah terdaftar');
      }
      throw err;
    }
  }

  /**
   * Admin A2-D6: tangguhkan/pulihkan banyak komunitas sekaligus. Alasan wajib 5..300 (400 untuk seluruh permintaan). Tiap komunitas diproses
   * lewat jalur tunggal `suspend`/`unsuspend` (pagar wilayah, audit, notifikasi), kegagalan satu komunitas (di luar wilayah, belum disetujui,
   * sudah disuspend, tidak ada) menjadi `DILEWATI` dengan alasannya dan tidak menghentikan yang lain.
   */
  async bulkSuspend(ids: string[], reason: string | undefined, actor: AuthUser) {
    return this.bulkKomunitas(ids, reason, actor, 'suspend');
  }

  async bulkUnsuspend(ids: string[], reason: string | undefined, actor: AuthUser) {
    return this.bulkKomunitas(ids, reason, actor, 'unsuspend');
  }

  private async bulkKomunitas(ids: string[], reason: string | undefined, actor: AuthUser, action: 'suspend' | 'unsuspend') {
    await this.authService.assertStillGlobalAdmin(actor.id);
    await regionScopeForActor(this.prisma, actor.id); // Admin Wilayah tanpa wilayah: 403 untuk seluruh permintaan (bukan dilewati satu per satu)
    const why = adminReason(actor, reason) ?? '';
    const unique = [...new Set(ids)];
    const names = new Map(
      (await this.prisma.komunitas.findMany({ where: { id: { in: unique } }, select: { id: true, name: true } })).map((k) => [k.id, k.name])
    );
    const hasil: { id: string; name: string | null; status: 'BERHASIL' | 'DILEWATI'; alasan: string | null }[] = [];
    for (const id of unique) {
      const name = names.get(id) ?? null;
      try {
        if (action === 'suspend') await this.suspend(id, { reason: why }, actor);
        else await this.unsuspend(id, actor, why);
        hasil.push({ id, name, status: 'BERHASIL', alasan: null });
      } catch (err) {
        if (!(err instanceof BadRequestException || err instanceof ForbiddenException || err instanceof NotFoundException)) throw err;
        hasil.push({ id, name, status: 'DILEWATI', alasan: err.message });
      }
    }
    const berhasil = hasil.filter((h) => h.status === 'BERHASIL').length;
    return { total: hasil.length, berhasil, dilewati: hasil.length - berhasil, hasil };
  }

  /**
   * Admin A2 (butir 9): ekspor daftar komunitas (csv|xlsx|pdf) dengan filter, periode, dan pagar wilayah yang sama dengan daftar. Maksimal
   * 10.000 baris (X-Export-Truncated). Tercatat di AuditLog.
   */
  async exportFile(query: ListKomunitasQuery, actor: AuthUser, format: ExportFormat) {
    const where = await this.resolveListWhere({ ...query, publicOnly: false, adminActorId: actor.id });
    const { rows, period } = await this.adminRows(where, query);
    const { rows: kept, truncated } = limitRows(rows, EXPORT_MAX_ROWS);
    const day = new Date().toISOString().slice(0, 10);
    const subtitle = [`Periode berat dan setoran ${period.dateFrom} sampai ${period.dateTo}`, `Dibuat ${day}`];
    if (truncated) subtitle.push(`Dibatasi ${EXPORT_MAX_ROWS.toLocaleString('id-ID')} baris pertama.`);
    const table: ExportTable = {
      title: 'Daftar Komunitas',
      subtitle,
      kpis: [{ label: 'Jumlah komunitas', value: String(kept.length) }],
      columns: [
        { key: 'nama', header: 'Nama', width: 28 },
        { key: 'kecamatan', header: 'Kecamatan', width: 18 },
        { key: 'kelurahan', header: 'Kelurahan', width: 18 },
        { key: 'verifikasi', header: 'Verifikasi', width: 14 },
        { key: 'suspend', header: 'Disuspend', width: 12 },
        { key: 'hadiah', header: 'Mode hadiah', width: 12 },
        { key: 'anggota', header: 'Anggota', type: 'int', width: 10 },
        { key: 'berat', header: 'Berat (kg)', type: 'kg', width: 12 },
        { key: 'setoran', header: 'Setoran', type: 'int', width: 10 },
        { key: 'menunggu48', header: 'Menunggu > 48 jam', type: 'int', width: 14 },
        { key: 'tanpaStaf', header: 'Tanpa staf aktif', width: 14 },
        { key: 'perhatian', header: 'Perlu perhatian', width: 14 }
      ],
      rows: kept.map((r) => ({
        nama: r.name,
        kecamatan: r.kecamatan,
        kelurahan: r.kelurahan,
        verifikasi: r.verificationStatus,
        suspend: r.suspendedAt ? 'Ya' : 'Tidak',
        hadiah: r.rewardDisplay,
        anggota: r.memberCount,
        berat: r.weightKg,
        setoran: r.depositCount,
        menunggu48: r.pendingOlderThan48h,
        tanpaStaf: r.noActiveStaff ? 'Ya' : 'Tidak',
        perhatian: r.attention ? 'Ya' : 'Tidak'
      }))
    };
    const buffer = await renderExport(format, table);
    await this.prisma.auditLog.create({
      data: {
        actorId: actor.id,
        action: 'KOMUNITAS_EXPORTED',
        entityType: 'Komunitas',
        entityId: actor.id,
        diff: {
          format,
          count: kept.length,
          truncated,
          search: query.search ?? null,
          verificationStatus: query.verificationStatus ?? null,
          kecamatan: query.kecamatan ?? null,
          suspended: query.suspended ?? null,
          rewardDisplay: query.rewardDisplay ?? null,
          attention: query.attention ?? null,
          dateFrom: period.dateFrom,
          dateTo: period.dateTo
        }
      }
    });
    return {
      buffer,
      filename: exportFilename('daftar-komunitas', day, null, format),
      contentType: EXPORT_MIME[format],
      count: kept.length,
      truncated
    };
  }

  /** Idempotently gives a user an ANGGOTA membership in a komunitas, alongside whatever staff role they already hold there. */
  private async ensureAnggotaMembership(userId: string, komunitasId: string) {
    const existing = await this.prisma.komunitasMembership.findUnique({
      where: { userId_komunitasId_role: { userId, komunitasId, role: 'ANGGOTA' } }
    });
    if (existing) return existing;

    const komunitas = await this.prisma.komunitas.findUniqueOrThrow({ where: { id: komunitasId } });
    const memberCode = await this.generateMemberCode(komunitas.slug, komunitasId, 'ANGGOTA');

    return this.prisma.komunitasMembership.create({
      data: { userId, komunitasId, role: 'ANGGOTA', memberCode }
    });
  }

  /**
   * Generates a unique member code for a role in a komunitas. memberCode is unique across the
   * whole table but only keyed on a 12-char slug prefix, so komunitas with similar
   * names/slugs can collide on the same prefix+seq — probe forward past any collision.
   */
  private async generateMemberCode(komunitasSlug: string, komunitasId: string, role: KomunitasRole): Promise<string> {
    const prefix = `${ROLE_PREFIX[role]}-${awalanKodeKomunitas(komunitasSlug)}`;
    let seq = (await this.prisma.komunitasMembership.count({ where: { komunitasId, role } })) + 1;
    let memberCode = `${prefix}-${String(seq).padStart(3, '0')}`;
    while (await this.prisma.komunitasMembership.findUnique({ where: { memberCode } })) {
      seq += 1;
      memberCode = `${prefix}-${String(seq).padStart(3, '0')}`;
    }
    return memberCode;
  }

  async listLinks(komunitasId: string) {
    const links = await this.prisma.communityLink.findMany({
      where: { OR: [{ komunitasId }, { linkedKomunitasId: komunitasId }] },
      include: {
        komunitas: { select: { id: true, name: true } },
        linkedKomunitas: { select: { id: true, name: true } }
      },
      orderBy: { createdAt: 'desc' }
    });

    return links.map((link) => {
      const isOwner = link.komunitasId === komunitasId;
      const other = isOwner ? link.linkedKomunitas : link.komunitas;
      return {
        id: link.id,
        komunitasId,
        linkedKomunitasId: other.id,
        linkedKomunitasName: other.name,
        status: link.status,
        specialization: link.specialization,
        distanceKm: link.distanceKm,
        createdAt: link.createdAt
      };
    });
  }

  async createLink(komunitasId: string, dto: CreateLinkDto, actorId?: string) {
    if (komunitasId === dto.linkedKomunitasId) {
      throw new BadRequestException('Tidak bisa menghubungkan komunitas dengan dirinya sendiri');
    }
    await this.findOne(dto.linkedKomunitasId);

    const reverse = await this.prisma.communityLink.findUnique({
      where: { komunitasId_linkedKomunitasId: { komunitasId: dto.linkedKomunitasId, linkedKomunitasId: komunitasId } }
    });

    if (reverse && reverse.status === 'PENDING') {
      return this.prisma.$transaction(async (tx) => {
        const created = await tx.communityLink.create({
          data: { komunitasId, linkedKomunitasId: dto.linkedKomunitasId, specialization: dto.specialization, status: 'CONNECTED' }
        });
        const updatedReverse = await tx.communityLink.update({ where: { id: reverse.id }, data: { status: 'CONNECTED' } });
        await tx.auditLog.create({
          data: {
            actorId: actorId ?? null,
            action: 'KOMUNITAS_LINK_CREATED',
            entityType: 'CommunityLink',
            entityId: created.id,
            komunitasId,
            diff: { linkedKomunitasId: dto.linkedKomunitasId, specialization: dto.specialization ?? null, status: 'CONNECTED' }
          }
        });
        return updatedReverse;
      });
    }

    return ulangBilaBentrokUnik(() =>
      this.prisma.$transaction(async (tx) => {
        const link = await tx.communityLink.upsert({
          where: { komunitasId_linkedKomunitasId: { komunitasId, linkedKomunitasId: dto.linkedKomunitasId } },
          update: { specialization: dto.specialization },
          create: { komunitasId, linkedKomunitasId: dto.linkedKomunitasId, specialization: dto.specialization, status: 'PENDING' }
        });
        await tx.auditLog.create({
          data: {
            actorId: actorId ?? null,
            action: 'KOMUNITAS_LINK_CREATED',
            entityType: 'CommunityLink',
            entityId: link.id,
            komunitasId,
            diff: { linkedKomunitasId: dto.linkedKomunitasId, specialization: dto.specialization ?? null, status: link.status }
          }
        });
        return link;
      })
    );
  }

  async updateLink(komunitasId: string, linkId: string, dto: UpdateLinkDto, actorId?: string) {
    const link = await this.prisma.communityLink.findUnique({ where: { id: linkId } });
    if (!link || (link.komunitasId !== komunitasId && link.linkedKomunitasId !== komunitasId)) {
      throw new NotFoundException('Link tidak ditemukan');
    }
    // D13: hanya komunitas penerima (linkedKomunitasId) yang boleh menyetujui; pengaju tidak bisa menyetujui permintaannya sendiri.
    if (link.linkedKomunitasId !== komunitasId) {
      throw new ForbiddenException('Hanya komunitas penerima yang dapat menyetujui tautan ini');
    }
    return this.prisma.$transaction(async (tx) => {
      const row = await tx.communityLink.update({ where: { id: linkId }, data: { status: dto.status } });
      await tx.auditLog.create({
        data: {
          actorId: actorId ?? null,
          action: 'KOMUNITAS_LINK_UPDATED',
          entityType: 'CommunityLink',
          entityId: linkId,
          komunitasId,
          diff: { linkedKomunitasId: link.linkedKomunitasId, status: { from: link.status, to: row.status } }
        }
      });
      return row;
    });
  }
}

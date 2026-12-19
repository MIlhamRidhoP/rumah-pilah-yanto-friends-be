import { ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import type {
  AnggotaPublicProfile,
  AuthUser,
  LeaderboardAnggotaEntry,
  LeaderboardKomunitasEntry,
  LeaderboardPeriod,
  LeaderboardResult,
  WasteFacility
} from '@green-community/types';
import { adminRegionScopeFilter, assertAdminRegionForKomunitas } from '../common/super-admin';
import { komunitasInRegion } from '../common/admin-wilayah';
import { startOfMonthWib, WIB_OFFSET_MS } from '../common/report-metrics';
import { PrismaService } from '../prisma/prisma.service';

function toNumber(value: unknown): number {
  return value === null || value === undefined ? 0 : Number(value);
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * UA02/UX17: satu aturan "komunitas yang ikut peringkat": tidak dihapus, tidak disuspend, dan sudah disetujui admin. Dipakai papan
 * komunitas dan papan anggota supaya keduanya menyaring hal yang sama.
 */
const RANKED_KOMUNITAS = { deletedAt: null, suspendedAt: null, verificationStatus: 'APPROVED' as const };

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;

export type AnggotaBoardScope = 'global' | 'komunitas';

/** Dasar urutan papan komunitas: `berat` (bawaan, kg terverifikasi) atau `poin` (poin EARN sepanjang waktu; dipakai PWA Anggota 1.0). */
export type KomunitasBoardSort = 'berat' | 'poin';

/** Papan komunitas + penanda dasar urutan (ADITIF; FE lama mengabaikan). */
export type KomunitasBoardResult = LeaderboardResult<LeaderboardKomunitasEntry> & { urut: KomunitasBoardSort };

/** Admin A3: opsi papan anggota. `period` bulan/tahun menurut kalender WIB; `urut=poin` mengecualikan komunitas ber-rewardDisplay RUPIAH. */
export interface AnggotaBoardOptions {
  period?: LeaderboardPeriod;
  search?: string;
  urut?: 'berat' | 'poin';
}

export type AnggotaBoardResult = LeaderboardResult<LeaderboardAnggotaEntry> & {
  urut: 'berat' | 'poin';
  /** Hanya urut=poin: komunitas (dan anggota aktifnya) yang tidak ikut karena imbalannya Rupiah saja. */
  dikecualikan: { komunitas: number; anggota: number };
};

/** Awal periode (WIB) untuk `bulan`/`tahun`; null untuk all_time. */
export function periodStart(period: LeaderboardPeriod, now = new Date()): Date | null {
  if (period === 'bulan') return startOfMonthWib(now, 0);
  if (period === 'tahun') {
    const wib = new Date(now.getTime() + WIB_OFFSET_MS);
    return new Date(Date.UTC(wib.getUTCFullYear(), 0, 1) - WIB_OFFSET_MS);
  }
  return null;
}

@Injectable()
export class LeaderboardService {
  constructor(private readonly prisma: PrismaService) {}

  /** Global ranking of every komunitas by verified deposit weight (tiebreak: lifetime points, then name). Weight, not points, because members may take their payout as cash. */
  async getKomunitasBoard(
    user: AuthUser,
    limitRaw?: number,
    pageRaw?: number,
    urut: KomunitasBoardSort = 'berat'
  ): Promise<KomunitasBoardResult> {
    const limit = clamp(limitRaw ?? DEFAULT_LIMIT, 1, MAX_LIMIT);
    const page = Math.max(1, pageRaw ?? 1);
    // Keputusan pemilik butir 8: Admin Wilayah hanya melihat komunitas sekecamatan; tanpa wilayah 403; Super Admin dan pengguna biasa tidak terbatas.
    const region = await adminRegionScopeFilter(this.prisma, user);

    const [komunitasList, memberships, pointsByMembership, weightByKomunitas, memberCounts] = await Promise.all([
      this.prisma.komunitas.findMany({
        where: { ...RANKED_KOMUNITAS, ...(region ? komunitasInRegion(region) : {}) },
        select: { id: true, name: true, photoUrl: true }
      }),
      this.prisma.komunitasMembership.findMany({ select: { id: true, komunitasId: true } }),
      this.prisma.pointsLedgerEntry.groupBy({ by: ['membershipId'], where: { type: 'EARN' }, _sum: { points: true } }),
      // Points are only paid out on VERIFIED transactions, so weight is scoped the same way to keep both metrics comparable.
      this.prisma.wasteTransaction.groupBy({
        by: ['komunitasId'],
        where: { status: 'VERIFIED', deletedAt: null },
        _sum: { totalWeightKg: true }
      }),
      // A16/UD02: "anggota" komunitas = orang unik berkeanggotaan ACTIVE (semua peran), sama dengan memberCount daftar/profil komunitas.
      this.prisma.komunitasMembership.groupBy({ by: ['komunitasId', 'userId'], where: { status: 'ACTIVE' } })
    ]);

    const komunitasIdByMembership = new Map(memberships.map((m) => [m.id, m.komunitasId]));
    const pointsByKomunitas = new Map<string, number>();
    for (const row of pointsByMembership) {
      const komunitasId = komunitasIdByMembership.get(row.membershipId);
      if (!komunitasId) continue;
      pointsByKomunitas.set(komunitasId, (pointsByKomunitas.get(komunitasId) ?? 0) + toNumber(row._sum.points));
    }
    const weightByKomunitasId = new Map(weightByKomunitas.map((r) => [r.komunitasId, toNumber(r._sum.totalWeightKg)]));
    const memberCountByKomunitasId = new Map<string, number>();
    for (const r of memberCounts) memberCountByKomunitasId.set(r.komunitasId, (memberCountByKomunitasId.get(r.komunitasId) ?? 0) + 1);

    const ranked: LeaderboardKomunitasEntry[] = komunitasList
      .map((k) => ({
        komunitasId: k.id,
        name: k.name,
        photoUrl: k.photoUrl,
        totalPoints: pointsByKomunitas.get(k.id) ?? 0,
        totalWeightKg: Math.round((weightByKomunitasId.get(k.id) ?? 0) * 100) / 100,
        memberCount: memberCountByKomunitasId.get(k.id) ?? 0
      }))
      .sort((a, b) =>
        urut === 'poin'
          ? b.totalPoints - a.totalPoints || b.totalWeightKg - a.totalWeightKg || a.name.localeCompare(b.name)
          : b.totalWeightKg - a.totalWeightKg || b.totalPoints - a.totalPoints || a.name.localeCompare(b.name)
      )
      .map((entry, idx) => ({ rank: idx + 1, ...entry }));

    const myKomunitasIds = new Set(user.memberships.map((m) => m.komunitasId));
    const me = ranked.find((entry) => myKomunitasIds.has(entry.komunitasId)) ?? null;

    const start = (page - 1) * limit;
    return { items: ranked.slice(start, start + limit), me, total: ranked.length, period: 'all_time', urut };
  }

  /** Ranking of ANGGOTA members by verified deposit weight (kg), not points — cash payouts earn no points. `scope=komunitas` narrows it to one komunitas. */
  async getAnggotaBoard(
    user: AuthUser,
    scope: AnggotaBoardScope,
    komunitasIdArg?: string,
    limitRaw?: number,
    pageRaw?: number,
    opts: AnggotaBoardOptions = {}
  ): Promise<AnggotaBoardResult> {
    const period: LeaderboardPeriod = opts.period === 'bulan' || opts.period === 'tahun' ? opts.period : 'all_time';
    const urut = opts.urut === 'poin' ? 'poin' : 'berat';
    const since = periodStart(period);
    const limit = clamp(limitRaw ?? DEFAULT_LIMIT, 1, MAX_LIMIT);
    const page = Math.max(1, pageRaw ?? 1);
    const scopedKomunitasId = scope === 'komunitas' ? (komunitasIdArg ?? user.memberships[0]?.komunitasId) : undefined;
    // Butir 8: komunitasId luar wilayah 403; hasil admin wilayah dibatasi ke komunitas sekecamatan. Tanpa wilayah 403.
    const region = await adminRegionScopeFilter(this.prisma, user);
    if (scopedKomunitasId && region) await assertAdminRegionForKomunitas(this.prisma, user, scopedKomunitasId);

    // B-7 (keputusan 7a): pengguna non-admin hanya melihat peringkat komunitas yang ia ikuti (keanggotaan aktif); komunitasId milik
    // komunitas lain ditolak 403, dan tanpa keanggotaan aktif hasilnya kosong. Admin mengikuti cakupan wilayahnya (di atas).
    const ownKomunitasIds = [...new Set(user.memberships.map((m) => m.komunitasId))];
    if (!user.globalRole && komunitasIdArg && !ownKomunitasIds.includes(komunitasIdArg)) {
      throw new ForbiddenException('Anda hanya dapat melihat peringkat anggota komunitas Anda sendiri');
    }
    const baseKomunitas = { ...RANKED_KOMUNITAS, ...(region ? komunitasInRegion(region) : {}) };
    const membershipWhere = {
      role: 'ANGGOTA' as const,
      status: 'ACTIVE' as const,
      ...(scopedKomunitasId ? { komunitasId: scopedKomunitasId } : user.globalRole ? {} : { komunitasId: { in: ownKomunitasIds } })
    };
    // Urut poin: komunitas yang imbalannya Rupiah saja tidak punya poin berarti, jadi tidak ikut (jumlahnya dikembalikan).
    let dikecualikan = { komunitas: 0, anggota: 0 };
    if (urut === 'poin') {
      const excluded = await this.prisma.komunitasMembership.findMany({
        where: { ...membershipWhere, komunitas: { ...baseKomunitas, rewardDisplay: 'RUPIAH' } },
        select: { komunitasId: true }
      });
      dikecualikan = { komunitas: new Set(excluded.map((m) => m.komunitasId)).size, anggota: excluded.length };
    }
    const memberships = await this.prisma.komunitasMembership.findMany({
      where: {
        ...membershipWhere,
        komunitas: { ...baseKomunitas, ...(urut === 'poin' ? { rewardDisplay: { not: 'RUPIAH' as const } } : {}) }
      },
      select: { id: true, komunitasId: true, user: { select: { name: true } }, komunitas: { select: { name: true } } }
    });

    const pointsByMembership = memberships.length
      ? await this.prisma.pointsLedgerEntry.groupBy({
          by: ['membershipId'],
          where: { type: 'EARN', membershipId: { in: memberships.map((m) => m.id) }, ...(since ? { createdAt: { gte: since } } : {}) },
          _sum: { points: true }
        })
      : [];
    const pointsByMembershipId = new Map(pointsByMembership.map((r) => [r.membershipId, toNumber(r._sum.points)]));
    const weightByMembershipId = await this.weightByMembership(
      memberships.map((m) => m.id),
      since
    );

    const ranked: LeaderboardAnggotaEntry[] = memberships
      .map((m) => ({
        membershipId: m.id,
        name: m.user.name,
        komunitasId: m.komunitasId,
        komunitasName: m.komunitas.name,
        totalWeightKg: weightByMembershipId.get(m.id) ?? 0,
        lifetimePoints: pointsByMembershipId.get(m.id) ?? 0
      }))
      .sort((a, b) =>
        urut === 'poin'
          ? b.lifetimePoints - a.lifetimePoints ||
            b.totalWeightKg - a.totalWeightKg ||
            a.name.localeCompare(b.name) ||
            a.membershipId.localeCompare(b.membershipId)
          : b.totalWeightKg - a.totalWeightKg ||
            b.lifetimePoints - a.lifetimePoints ||
            a.name.localeCompare(b.name) ||
            a.membershipId.localeCompare(b.membershipId)
      )
      .map((entry, idx) => ({ rank: idx + 1, ...entry }));

    const myMembershipIds = new Set(user.memberships.filter((m) => m.role === 'ANGGOTA').map((m) => m.membershipId));
    const me = ranked.find((entry) => myMembershipIds.has(entry.membershipId)) ?? null;

    // Pencarian menyaring tampilan saja: peringkat tetap dihitung atas seluruh anggota (rank asli dipertahankan).
    const q = opts.search?.trim().toLowerCase();
    const shown = q ? ranked.filter((e) => e.name.toLowerCase().includes(q) || e.komunitasName.toLowerCase().includes(q)) : ranked;
    const start = (page - 1) * limit;
    return { items: shown.slice(start, start + limit), me, total: shown.length, period, urut, dikecualikan };
  }

  /** Public profile for a single ANGGOTA membership, opened from a leaderboard row. */
  async getAnggotaProfile(user: AuthUser, membershipId: string): Promise<AnggotaPublicProfile> {
    const membership = await this.prisma.komunitasMembership.findUnique({
      where: { id: membershipId },
      select: {
        id: true,
        komunitasId: true,
        joinedAt: true,
        user: { select: { name: true, avatarUrl: true } },
        komunitas: { select: { name: true } }
      }
    });
    if (!membership) throw new NotFoundException('Anggota tidak ditemukan');
    // Admin global: REGIONAL_ADMIN luar wilayah 403, tanpa wilayah 403, Super Admin lolos.
    // Keputusan pemilik 17 Des (7a, S1): pengguna biasa hanya melihat profil anggota komunitas yang SAMA (anggota aktif atau staf
    // komunitas itu) atau profilnya sendiri; lintas komunitas 403.
    if (user.globalRole) {
      await assertAdminRegionForKomunitas(this.prisma, user, membership.komunitasId);
    } else if (
      !user.memberships.some((m) => m.komunitasId === membership.komunitasId) &&
      !(user.inactiveMemberships ?? []).some((m) => m.membershipId === membershipId)
    ) {
      throw new ForbiddenException('Profil ini hanya dapat dilihat sesama anggota komunitasnya');
    }

    const [pointsAgg, txAgg, recent, globalRank, komunitasRank] = await Promise.all([
      this.prisma.pointsLedgerEntry.aggregate({ where: { type: 'EARN', membershipId }, _sum: { points: true } }),
      this.prisma.wasteTransaction.aggregate({
        where: { status: 'VERIFIED', deletedAt: null, anggotaMembershipId: membershipId },
        _sum: { totalWeightKg: true },
        _count: { _all: true }
      }),
      this.prisma.wasteTransaction.findMany({
        where: { status: 'VERIFIED', deletedAt: null, anggotaMembershipId: membershipId },
        orderBy: { createdAt: 'desc' },
        take: 5,
        select: { id: true, wasteType: true, totalWeightKg: true, createdAt: true, weighedAt: true }
      }),
      this.rankAnggotaWithin(membershipId, undefined),
      this.rankAnggotaWithin(membershipId, membership.komunitasId)
    ]);

    return {
      membershipId: membership.id,
      name: membership.user.name,
      avatarUrl: membership.user.avatarUrl,
      komunitasId: membership.komunitasId,
      komunitasName: membership.komunitas.name,
      joinedAt: membership.joinedAt.toISOString(),
      lifetimePoints: toNumber(pointsAgg._sum.points),
      globalRank,
      komunitasRank,
      totalWeightKg: Math.round(toNumber(txAgg._sum.totalWeightKg) * 100) / 100,
      transactionCount: txAgg._count._all,
      recentActivity: recent.map((t) => ({
        id: t.id,
        // Prisma's WasteFacility is a superset (retired CAMPUR/BIJIH_PLASTIK); real rows only carry live values.
        wasteType: t.wasteType as WasteFacility,
        totalWeightKg: Number(t.totalWeightKg),
        createdAt: t.createdAt.toISOString(),
        // RGS12: tanggal timbang supaya profil anggota menampilkan tanggal yang sama dengan Riwayat.
        weighedAt: t.weighedAt?.toISOString() ?? null
      }))
    };
  }

  /**
   * 1-based rank of one ANGGOTA membership among all active ANGGOTA (optionally scoped to a
   * komunitas), using the same ordering as the boards: verified weight, then EARN points, then name asc.
   * Returns null when the membership isn't an active ANGGOTA in that scope.
   */
  private async rankAnggotaWithin(membershipId: string, komunitasId: string | undefined): Promise<number | null> {
    const memberships = await this.prisma.komunitasMembership.findMany({
      where: { role: 'ANGGOTA', status: 'ACTIVE', ...(komunitasId ? { komunitasId } : {}) },
      select: { id: true, user: { select: { name: true } } }
    });
    if (!memberships.some((m) => m.id === membershipId)) return null;
    const weightByMembershipId = await this.weightByMembership(memberships.map((m) => m.id));

    const points = memberships.length
      ? await this.prisma.pointsLedgerEntry.groupBy({
          by: ['membershipId'],
          where: { type: 'EARN', membershipId: { in: memberships.map((m) => m.id) } },
          _sum: { points: true }
        })
      : [];
    const pointsByMembershipId = new Map(points.map((r) => [r.membershipId, toNumber(r._sum.points)]));

    const ranked = memberships
      .map((m) => ({
        id: m.id,
        name: m.user.name,
        points: pointsByMembershipId.get(m.id) ?? 0,
        weightKg: weightByMembershipId.get(m.id) ?? 0
      }))
      .sort((a, b) => b.weightKg - a.weightKg || b.points - a.points || a.name.localeCompare(b.name));
    return ranked.findIndex((r) => r.id === membershipId) + 1;
  }

  /** Verified deposit weight (kg) per membership — the ranking metric, independent of cash-vs-points payout. */
  private async weightByMembership(membershipIds: string[], since: Date | null = null): Promise<Map<string, number>> {
    if (membershipIds.length === 0) return new Map();
    const rows = await this.prisma.wasteTransaction.groupBy({
      by: ['anggotaMembershipId'],
      where: {
        status: 'VERIFIED',
        deletedAt: null,
        anggotaMembershipId: { in: membershipIds },
        // Periode memakai tanggal timbang (cadangan: tanggal catat).
        ...(since ? { OR: [{ weighedAt: { gte: since } }, { weighedAt: null, createdAt: { gte: since } }] } : {})
      },
      _sum: { totalWeightKg: true }
    });
    return new Map(rows.map((r) => [r.anggotaMembershipId as string, Math.round(toNumber(r._sum.totalWeightKg) * 100) / 100]));
  }
}

import { BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
import type { AuthUser } from '@green-community/types';
import { assertAdminRegionForKomunitas } from '../common/super-admin';
import { PrismaService } from '../prisma/prisma.service';
import { depositPoints } from '../point-rules/point-rules.service';
import { bolehVerifikasi, labelVerifikasiOleh, setoranMilikPengurus, setoranPribadiPetugas } from '../waste-transactions/pemisahan-tugas';
import { wasteTypeText } from '../waste-transactions/waste-type-label';

export const ANTREAN_KINDS = ['SETORAN', 'PENCAIRAN', 'BERGABUNG', 'KOREKSI'] as const;
export type AntreanKind = (typeof ANTREAN_KINDS)[number];

export interface AntreanItem {
  kind: AntreanKind;
  id: string;
  title: string;
  subtitle: string;
  amount?: number;
  /** SETORAN: perkiraan poin bila diverifikasi (berat x poin/kg + keaktifan, aturan platform); tidak diisi tanpa anggota atau aturan. */
  points?: number;
  /** SETORAN dan PENCAIRAN: kode anggota (null bila belum punya). */
  memberCode?: string | null;
  /** PENCAIRAN: saldo tabungan rupiah anggota saat ini (balanceAfter baris ledger terakhir; 0 bila belum ada). */
  balance?: number;
  /** BERGABUNG: RT/RW pemohon (null bila tidak diisi). */
  rtRw?: string | null;
  /** PENCAIRAN: aturan anggota baru (logika sama dengan GET savings/:id/balance); eligible=false berarti belum bisa disetujui. */
  withdrawRule?: { isNewMember: boolean; verifiedDeposits: number; minDeposits: number; eligible: boolean };
  /** SETORAN: kode (sku) katalog tiap baris OUTPUT, urut baris, unik. */
  lineCodes?: string[];
  /** KOREKSI: pemilik setoran, berat sebelum dan sesudah (dari pengajuan), serta pengaju. */
  anggotaName?: string | null;
  beforeKg?: number;
  afterKg?: number | null;
  requestedByName?: string;
  requestedById?: string;
  createdAt: string;
  ageHours: number;
  flags: { atasNamaPengurus?: boolean; atasNamaPetugas?: boolean; berubahSetelahDicek?: boolean };
  /**
   * SETORAN: pemisahan tugas. PETUGAS_SAJA = setoran milik Pengurus (hanya Petugas yang memproses); PENGURUS_SAJA = setoran pribadi Petugas
   * (hanya Pengurus); null = keduanya boleh. Sama dengan aturan `assertCanVerify`.
   */
  verifikasiOleh?: 'PETUGAS_SAJA' | 'PENGURUS_SAJA' | null;
  /** SETORAN: true bila peminta boleh memverifikasi/menolak setoran ini (hasil aturan di atas untuk peran peminta). */
  bisaSayaVerifikasi?: boolean;
}

export interface AntreanResponse {
  counts: { setoran: number; pencairan: number; bergabung: number; koreksi: number; total: number };
  items: AntreanItem[];
  oldestCreatedAt: string | null;
  /** False bila komunitas bermode Poin saja: pengajuan pencairan rupiah tidak relevan (hitungan 0). */
  pencairanAktif: boolean;
}

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
const HOUR_MS = 3_600_000;

/** Berat sesudah koreksi: totalWeightKg pengajuan (wajib di DTO); null bila payload tidak terbaca. */
const payloadKg = (payload: unknown): number | null => {
  const v = (payload as { totalWeightKg?: unknown } | null)?.totalWeightKg;
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
};

const kgText = (n: number) => `${(Math.round(n * 100) / 100).toLocaleString('id-ID')} kg`;
const rupiahText = (n: number) => `Rp ${Math.round(n).toLocaleString('id-ID')}`;
const dayKey = (d: Date) => d.toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' });

/**
 * Antrean gabungan Pengurus (hanya membaca): setoran menunggu verifikasi, pengajuan pencairan, permintaan bergabung, dan pengajuan
 * koreksi. Pengurus (dan admin global dalam wilayahnya) melihat semuanya; Petugas hanya bagian setoran (jenis lain dihitung 0).
 * Tanpa N+1: tiap jenis satu aggregate + satu findMany, lalu satu kueri keanggotaan dan satu kueri penanda cek untuk bendera setoran.
 */
@Injectable()
export class AntreanService {
  constructor(private readonly prisma: PrismaService) {}

  async get(komunitasId: string, query: { kind?: string; limit?: number }, user: AuthUser, now = new Date()): Promise<AntreanResponse> {
    await assertAdminRegionForKomunitas(this.prisma, user, komunitasId);
    const mine = user.memberships.filter((m) => m.komunitasId === komunitasId);
    const fullAccess = !!user.globalRole || mine.some((m) => m.role === 'PENGURUS');
    if (!fullAccess && !mine.some((m) => m.role === 'PETUGAS')) {
      throw new ForbiddenException('Tidak punya akses ke antrean komunitas ini');
    }
    const kind = ANTREAN_KINDS.find((k) => k === query.kind);
    if (query.kind && !kind)
      throw new BadRequestException('Jenis antrean tidak dikenal. Pilih SETORAN, PENCAIRAN, BERGABUNG, atau KOREKSI.');
    const limit = Math.min(Math.max(Math.trunc(query.limit ?? DEFAULT_LIMIT) || DEFAULT_LIMIT, 1), MAX_LIMIT);

    const komunitas = await this.prisma.komunitas.findUnique({ where: { id: komunitasId }, select: { rewardDisplay: true } });
    const pencairanAktif = komunitas?.rewardDisplay !== 'POINTS';
    const want = (k: AntreanKind) => !kind || kind === k;

    const whereSetoran = { komunitasId, status: 'SUBMITTED' as const, deletedAt: null };
    const wherePencairan = { komunitasId, status: 'PENDING' as const };
    const whereBergabung = { komunitasId, status: 'PENDING' as const };
    const whereKoreksi = { komunitasId, status: 'PENDING' as const };

    const [aggSetoran, aggPencairan, aggBergabung, aggKoreksi] = await Promise.all([
      this.prisma.wasteTransaction.aggregate({ where: whereSetoran, _count: { _all: true }, _min: { createdAt: true } }),
      fullAccess && pencairanAktif
        ? this.prisma.savingsWithdrawalRequest.aggregate({ where: wherePencairan, _count: { _all: true }, _min: { createdAt: true } })
        : null,
      fullAccess
        ? this.prisma.komunitasJoinRequest.aggregate({ where: whereBergabung, _count: { _all: true }, _min: { requestedAt: true } })
        : null,
      fullAccess
        ? this.prisma.wasteTransactionCorrectionRequest.aggregate({
            where: whereKoreksi,
            _count: { _all: true },
            _min: { createdAt: true }
          })
        : null
    ]);
    const counts = {
      setoran: aggSetoran._count._all,
      pencairan: aggPencairan?._count._all ?? 0,
      bergabung: aggBergabung?._count._all ?? 0,
      koreksi: aggKoreksi?._count._all ?? 0,
      total: 0
    };
    counts.total = counts.setoran + counts.pencairan + counts.bergabung + counts.koreksi;
    const oldests = [aggSetoran._min.createdAt, aggPencairan?._min.createdAt, aggBergabung?._min.requestedAt, aggKoreksi?._min.createdAt]
      .filter((d): d is Date => !!d)
      .sort((a, b) => a.getTime() - b.getTime());

    const [setoran, pencairan, bergabung, koreksi] = await Promise.all([
      want('SETORAN') && counts.setoran > 0 ? this.setoran(whereSetoran, limit, komunitasId, komunitas?.rewardDisplay, user) : [],
      want('PENCAIRAN') && counts.pencairan > 0 ? this.pencairan(wherePencairan, limit) : [],
      want('BERGABUNG') && counts.bergabung > 0 ? this.bergabung(whereBergabung, limit) : [],
      want('KOREKSI') && counts.koreksi > 0 ? this.koreksi(whereKoreksi, limit) : []
    ]);
    const items = [...setoran, ...pencairan, ...bergabung, ...koreksi]
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id))
      .slice(0, limit)
      .map(({ createdAt, ...rest }) => ({
        ...rest,
        createdAt: createdAt.toISOString(),
        ageHours: Math.max(0, Math.floor((now.getTime() - createdAt.getTime()) / HOUR_MS))
      }));
    return { counts, items, oldestCreatedAt: oldests[0]?.toISOString() ?? null, pencairanAktif };
  }

  private async setoran(
    where: { komunitasId: string; status: 'SUBMITTED'; deletedAt: null },
    limit: number,
    komunitasId: string,
    rewardDisplay: string | undefined,
    user: AuthUser
  ): Promise<(Omit<AntreanItem, 'createdAt' | 'ageHours'> & { createdAt: Date })[]> {
    const rows = await this.prisma.wasteTransaction.findMany({
      where,
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: limit,
      select: {
        lines: { orderBy: { id: 'asc' }, select: { direction: true, catalogItem: { select: { sku: true } } } },
        id: true,
        createdAt: true,
        updatedAt: true,
        weighedAt: true,
        selfReported: true,
        metadata: true,
        wasteType: true,
        totalWeightKg: true,
        totalValue: true,
        anggotaMembership: { select: { userId: true, memberCode: true, user: { select: { name: true } } } },
        petugasMembership: { select: { user: { select: { name: true } } } }
      }
    });
    const ownerIds = [...new Set(rows.map((r) => r.anggotaMembership?.userId).filter((u): u is string => !!u))];
    const dates = [...new Set(rows.map((r) => dayKey(r.weighedAt ?? r.createdAt)))];
    const rules = rows.some((r) => r.anggotaMembership)
      ? await this.prisma.pointRule.findUnique({ where: { id: 'default' }, select: { pointsPerKg: true, keaktifanPoints: true } })
      : null;
    const [roles, checks] = await Promise.all([
      ownerIds.length
        ? this.prisma.komunitasMembership.findMany({
            where: { komunitasId, userId: { in: ownerIds }, role: { in: ['PENGURUS', 'PETUGAS'] }, status: 'ACTIVE' },
            select: { userId: true, role: true }
          })
        : [],
      dates.length
        ? this.prisma.weighSessionCheck.findMany({
            where: { komunitasId, sessionDate: { in: dates.map((d) => new Date(`${d}T00:00:00.000Z`)) } },
            select: { sessionDate: true, checkedAt: true }
          })
        : []
    ]);
    const pengurusIds = new Set(roles.filter((r) => r.role === 'PENGURUS').map((r) => r.userId));
    const petugasIds = new Set(roles.filter((r) => r.role === 'PETUGAS').map((r) => r.userId));
    const checkedAt = new Map(checks.map((c) => [c.sessionDate.toISOString().slice(0, 10), c.checkedAt]));
    return rows.map((r) => {
      const chk = checkedAt.get(dayKey(r.weighedAt ?? r.createdAt));
      const owner = r.anggotaMembership?.userId;
      const flags: AntreanItem['flags'] = {};
      if (owner && pengurusIds.has(owner)) flags.atasNamaPengurus = true;
      if (owner && petugasIds.has(owner)) flags.atasNamaPetugas = true;
      // Pemisahan tugas memakai peran pemilik yang sudah dimuat di atas (tanpa kueri tambahan); aturan sama dengan assertCanVerify.
      const pemilik = { ownerUserId: owner ?? null, selfReported: r.selfReported, metadata: r.metadata };
      const petugasOnly = setoranMilikPengurus(pemilik, !!owner && pengurusIds.has(owner));
      const pengurusOnly = setoranPribadiPetugas(pemilik, !!owner && petugasIds.has(owner));
      if (chk && Math.max(r.createdAt.getTime(), r.updatedAt.getTime()) > chk.getTime()) flags.berubahSetelahDicek = true;
      return {
        kind: 'SETORAN' as const,
        id: r.id,
        title: r.anggotaMembership?.user.name ?? r.petugasMembership.user.name,
        subtitle: `${wasteTypeText(r.wasteType)} ${kgText(Number(r.totalWeightKg))}`,
        ...(rewardDisplay === 'POINTS' ? {} : { amount: Number(r.totalValue) }),
        ...(r.anggotaMembership && rules ? { points: depositPoints(Number(r.totalWeightKg), rules) } : {}),
        memberCode: r.anggotaMembership?.memberCode ?? null,
        lineCodes: [
          ...new Set(r.lines.filter((l) => l.direction === 'OUTPUT').flatMap((l) => (l.catalogItem?.sku ? [l.catalogItem.sku] : [])))
        ],
        createdAt: r.createdAt,
        flags,
        verifikasiOleh: labelVerifikasiOleh(petugasOnly, pengurusOnly),
        bisaSayaVerifikasi: bolehVerifikasi(user, komunitasId, petugasOnly, pengurusOnly)
      };
    });
  }

  private async pencairan(where: { komunitasId: string; status: 'PENDING' }, limit: number) {
    const rows = await this.prisma.savingsWithdrawalRequest.findMany({
      where,
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: limit,
      select: {
        id: true,
        createdAt: true,
        amount: true,
        note: true,
        membership: { select: { id: true, memberCode: true, withdrawExempt: true, user: { select: { name: true } } } }
      }
    });
    // Aturan anggota baru untuk semua item sekaligus (tanpa N+1): satu kueri komunitas, satu groupBy setoran terverifikasi.
    const [komunitas, grouped] = await Promise.all([
      this.prisma.komunitas.findUnique({ where: { id: where.komunitasId }, select: { withdrawMinDeposits: true } }),
      this.prisma.wasteTransaction.groupBy({
        by: ['anggotaMembershipId'],
        where: {
          anggotaMembershipId: { in: rows.filter((r) => !r.membership.withdrawExempt).map((r) => r.membership.id) },
          status: 'VERIFIED',
          deletedAt: null
        },
        _count: { _all: true }
      })
    ]);
    const minDeposits = komunitas?.withdrawMinDeposits ?? 0;
    const counts = new Map(grouped.map((g) => [g.anggotaMembershipId, g._count._all]));
    // Saldo tabungan rupiah terkini (baris ledger terakhir per seq) semua anggota sekaligus: satu kueri.
    const membershipIds = rows.map((r) => r.membership.id);
    const latest = membershipIds.length
      ? await this.prisma.savingsLedgerEntry.findMany({
          where: { membershipId: { in: membershipIds } },
          orderBy: [{ membershipId: 'asc' }, { seq: 'desc' }],
          distinct: ['membershipId'],
          select: { membershipId: true, balanceAfter: true }
        })
      : [];
    const balanceOf = new Map(latest.map((l) => [l.membershipId, Number(l.balanceAfter)]));
    return rows.map((r) => {
      const verifiedDeposits = counts.get(r.membership.id) ?? 0;
      const isNewMember = !r.membership.withdrawExempt && verifiedDeposits < minDeposits;
      return {
        kind: 'PENCAIRAN' as const,
        id: r.id,
        title: r.membership.user.name,
        subtitle: `Pencairan ${rupiahText(Number(r.amount))}`,
        amount: Number(r.amount),
        balance: balanceOf.get(r.membership.id) ?? 0,
        memberCode: r.membership.memberCode ?? null,
        withdrawRule: { isNewMember, verifiedDeposits, minDeposits, eligible: !isNewMember },
        createdAt: r.createdAt,
        flags: {} as AntreanItem['flags']
      };
    });
  }

  private async bergabung(where: { komunitasId: string; status: 'PENDING' }, limit: number) {
    const rows = await this.prisma.komunitasJoinRequest.findMany({
      where,
      orderBy: [{ requestedAt: 'asc' }, { id: 'asc' }],
      take: limit,
      select: { id: true, requestedAt: true, rtRw: true, user: { select: { name: true } } }
    });
    return rows.map((r) => ({
      kind: 'BERGABUNG' as const,
      id: r.id,
      title: r.user.name,
      subtitle: 'Meminta bergabung sebagai Anggota',
      rtRw: r.rtRw ?? null,
      createdAt: r.requestedAt,
      flags: {} as AntreanItem['flags']
    }));
  }

  private async koreksi(where: { komunitasId: string; status: 'PENDING' }, limit: number) {
    const rows = await this.prisma.wasteTransactionCorrectionRequest.findMany({
      where,
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: limit,
      select: {
        id: true,
        createdAt: true,
        reason: true,
        payload: true,
        requestedBy: { select: { id: true, name: true } },
        wasteTransaction: {
          select: { totalWeightKg: true, anggotaMembership: { select: { user: { select: { name: true } } } } }
        }
      }
    });
    return rows.map((r) => ({
      kind: 'KOREKSI' as const,
      id: r.id,
      title: r.requestedBy.name,
      subtitle: r.reason.length > 100 ? `${r.reason.slice(0, 99)}…` : r.reason,
      anggotaName: r.wasteTransaction.anggotaMembership?.user.name ?? null,
      beforeKg: Number(r.wasteTransaction.totalWeightKg),
      afterKg: payloadKg(r.payload),
      requestedByName: r.requestedBy.name,
      requestedById: r.requestedBy.id,
      createdAt: r.createdAt,
      flags: {} as AntreanItem['flags']
    }));
  }
}

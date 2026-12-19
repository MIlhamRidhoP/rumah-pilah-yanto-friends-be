import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@green-community/database';
import type { AuthUser } from '@green-community/types';
import { assertAdminRegionScope } from '../common/super-admin';
import { PrismaService } from '../prisma/prisma.service';
import { ulangBilaBentrokUnik } from '../common/retry-unik';

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function wibDateKey(date: Date): string {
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

/**
 * PDF Ilham 6.5 (F1): Rekap sesi timbang per komunitas dikelompokkan berdasarkan tanggal timbang (WIB).
 * Tidak ada tabel sesi; hanya `weigh_session_checks` untuk mencatat tanda "sudah dicek" oleh Pengurus.
 */
@Injectable()
export class WeighSessionsService {
  constructor(private readonly prisma: PrismaService) {}

  private async assertKomunitasAndAccess(komunitasId: string, actor: AuthUser, requireWrite: boolean) {
    const komunitas = await this.prisma.komunitas.findUnique({
      where: { id: komunitasId },
      select: { id: true, name: true, kecamatan: true, deletedAt: true }
    });
    if (!komunitas || komunitas.deletedAt) {
      throw new NotFoundException('Komunitas tidak ditemukan');
    }
    if (actor.globalRole) {
      if (actor.globalRole !== 'SUPER_ADMIN') {
        await assertAdminRegionScope(this.prisma, actor.id, komunitas.kecamatan);
      }
      return komunitas;
    }
    // Keputusan pemilik 9 Des 2026: Petugas juga boleh menandai "sudah dicek" (aturan empat-mata ada di markChecked/unmarkChecked).
    const ok = actor.memberships.some((m) => m.komunitasId === komunitasId && ['PENGURUS', 'PETUGAS'].includes(m.role));
    if (!ok) {
      throw new ForbiddenException(
        requireWrite
          ? 'Hanya Pengurus atau Petugas komunitas ini yang dapat menandai pengecekan sesi'
          : 'Akses rekap sesi khusus Pengurus dan Petugas'
      );
    }
    return komunitas;
  }

  /** True bila aktor harus tunduk aturan empat-mata: bukan admin global dan tidak memegang peran PENGURUS di komunitas ini. */
  private isPetugasOnly(komunitasId: string, actor: AuthUser): boolean {
    if (actor.globalRole) return false;
    return !actor.memberships.some((m) => m.komunitasId === komunitasId && m.role === 'PENGURUS');
  }

  private effectiveDate(tx: { weighedAt: Date | null; createdAt: Date }): Date {
    return tx.weighedAt ?? tx.createdAt;
  }

  private lineWeightsAndValues(
    lines: Array<{ direction: string; uom: string; qty: Prisma.Decimal; subtotal: Prisma.Decimal }>,
    fallbackKg?: Prisma.Decimal | number,
    fallbackValue?: Prisma.Decimal | number
  ) {
    if (lines.length === 0) {
      return { kg: round2(Number(fallbackKg ?? 0)), pcs: 0, value: round2(Number(fallbackValue ?? 0)) };
    }
    let kg = 0;
    let pcs = 0;
    let value = 0;
    for (const l of lines) {
      if (l.direction !== 'OUTPUT') continue;
      const q = Number(l.qty);
      if (l.uom === 'KG') kg += q;
      else pcs += q;
      value += Number(l.subtotal);
    }
    return { kg: round2(kg), pcs: round2(pcs), value: round2(value) };
  }

  /** Bawaan "Dihitung oleh": pencatat sesi = keanggotaan dengan setoran tercatat terbanyak pada sesi itu (seri: yang pertama ditemui, urutan setoran terbaru dulu). */
  private defaultRecorderId(counts: Map<string, number>): string | null {
    let best: string | null = null;
    let bestN = 0;
    for (const [id, n] of counts) {
      if (n > bestN) {
        best = id;
        bestN = n;
      }
    }
    return best;
  }

  private async loadCountedByViews(ids: string[]): Promise<Map<string, { membershipId: string; name: string; role: string }>> {
    const out = new Map<string, { membershipId: string; name: string; role: string }>();
    if (ids.length === 0) return out;
    const rows = await this.prisma.komunitasMembership.findMany({
      where: { id: { in: ids } },
      select: { id: true, role: true, user: { select: { name: true } } }
    });
    for (const r of rows) out.set(r.id, { membershipId: r.id, name: r.user.name, role: r.role });
    return out;
  }

  /**
   * Pengurus tahap 4 (keputusan pemilik No. 7): Pengurus menunjuk "Dihitung oleh" untuk satu sesi. membershipId harus keanggotaan
   * PETUGAS/PENGURUS AKTIF komunitas itu; null mengembalikan ke bawaan (pencatat sesi). Dicatat di AuditLog.
   */
  async setCountedBy(komunitasId: string, dateStr: string, membershipId: string | null, actor: AuthUser) {
    await this.assertKomunitasAndAccess(komunitasId, actor, true);
    if (!actor.globalRole && !actor.memberships.some((m) => m.komunitasId === komunitasId && m.role === 'PENGURUS')) {
      throw new ForbiddenException('Hanya Pengurus komunitas ini yang dapat menentukan "Dihitung oleh"');
    }
    const date = parseDateStr(dateStr, 'Tanggal sesi');
    const sessionDate = dateOnlyUtc(date);

    if (membershipId !== null) {
      const target = await this.prisma.komunitasMembership.findUnique({ where: { id: membershipId } });
      if (!target || target.komunitasId !== komunitasId) {
        throw new BadRequestException('Orang yang dipilih bukan anggota komunitas ini');
      }
      if ((target.role !== 'PETUGAS' && target.role !== 'PENGURUS') || target.status !== 'ACTIVE') {
        throw new BadRequestException('"Dihitung oleh" harus Petugas atau Pengurus yang masih aktif di komunitas ini');
      }
    }

    await ulangBilaBentrokUnik(() =>
      this.prisma.$transaction(async (tx) => {
        const existing = await tx.weighSessionCounter.findUnique({ where: { komunitasId_sessionDate: { komunitasId, sessionDate } } });
        if (membershipId === null) {
          if (!existing) return;
          await tx.weighSessionCounter.delete({ where: { id: existing.id } });
          await tx.auditLog.create({
            data: {
              actorId: actor.id,
              action: 'WEIGH_SESSION_COUNTED_BY_CLEARED',
              entityType: 'WeighSessionCounter',
              entityId: existing.id,
              komunitasId,
              diff: { sessionDate: date, from: existing.countedByMembershipId, to: null }
            }
          });
          return;
        }
        if (existing?.countedByMembershipId === membershipId) return;
        const saved = await tx.weighSessionCounter.upsert({
          where: { komunitasId_sessionDate: { komunitasId, sessionDate } },
          create: { komunitasId, sessionDate, countedByMembershipId: membershipId, updatedById: actor.id },
          update: { countedByMembershipId: membershipId, updatedById: actor.id }
        });
        await tx.auditLog.create({
          data: {
            actorId: actor.id,
            action: 'WEIGH_SESSION_COUNTED_BY_SET',
            entityType: 'WeighSessionCounter',
            entityId: saved.id,
            komunitasId,
            diff: { sessionDate: date, from: existing?.countedByMembershipId ?? null, to: membershipId }
          }
        });
      })
    );

    const detail = await this.getSessionDetail(komunitasId, date, actor);
    return { date, countedBy: detail.countedBy, countedByIsDefault: detail.countedByIsDefault };
  }

  async listSessions(komunitasId: string, query: { from?: string; to?: string }, actor: AuthUser) {
    const komunitas = await this.assertKomunitasAndAccess(komunitasId, actor, false);
    const from = query.from ? parseDateStr(query.from, 'Tanggal awal') : null;
    const to = query.to ? parseDateStr(query.to, 'Tanggal akhir') : null;
    if (from && to && from > to) {
      throw new BadRequestException('Tanggal awal tidak boleh melewati tanggal akhir');
    }

    const [transactions, checks, counters] = await Promise.all([
      this.prisma.wasteTransaction.findMany({
        where: {
          komunitasId,
          deletedAt: null,
          status: { in: ['SUBMITTED', 'VERIFIED'] }
        },
        select: {
          id: true,
          anggotaMembershipId: true,
          petugasMembershipId: true,
          recordedByMembershipId: true,
          status: true,
          weighedAt: true,
          createdAt: true,
          updatedAt: true,
          totalWeightKg: true,
          totalValue: true,
          lines: { select: { direction: true, uom: true, qty: true, subtotal: true } },
          // Sumber poin sama dengan detail sesi: jumlah entri EARN di buku poin setoran.
          pointsLedger: { select: { points: true, type: true } }
        },
        orderBy: [{ weighedAt: 'desc' }, { createdAt: 'desc' }]
      }),
      this.prisma.weighSessionCheck.findMany({
        where: { komunitasId },
        include: { checkedBy: { select: { name: true } } }
      }),
      this.prisma.weighSessionCounter.findMany({ where: { komunitasId }, select: { sessionDate: true, countedByMembershipId: true } })
    ]);

    const checkByDate = new Map(checks.map((c) => [c.sessionDate.toISOString().slice(0, 10), c]));

    type Bucket = {
      date: string;
      memberKeys: Set<string>;
      transactionCount: number;
      submittedCount: number;
      verifiedCount: number;
      totalWeightKg: number;
      totalPcs: number;
      totalValue: number;
      totalPoints: number;
      pendingWeightKg: number;
      pendingPcs: number;
      pendingValue: number;
      pendingPoints: number;
      recorderCounts: Map<string, number>;
      latestMutationMs: number;
    };
    const buckets = new Map<string, Bucket>();

    for (const tx of transactions) {
      const key = wibDateKey(this.effectiveDate(tx));
      if (from && key < from) continue;
      if (to && key > to) continue;

      let b = buckets.get(key);
      if (!b) {
        b = {
          date: key,
          memberKeys: new Set(),
          transactionCount: 0,
          submittedCount: 0,
          verifiedCount: 0,
          totalWeightKg: 0,
          totalPcs: 0,
          totalValue: 0,
          totalPoints: 0,
          pendingWeightKg: 0,
          pendingPcs: 0,
          pendingValue: 0,
          pendingPoints: 0,
          recorderCounts: new Map(),
          latestMutationMs: 0
        };
        buckets.set(key, b);
      }
      b.memberKeys.add(tx.anggotaMembershipId ?? '__internal__');
      b.transactionCount += 1;
      if (tx.status === 'SUBMITTED') b.submittedCount += 1;
      if (tx.status === 'VERIFIED') b.verifiedCount += 1;
      const agg = this.lineWeightsAndValues(tx.lines, tx.totalWeightKg, tx.totalValue);
      // Pengurus tahap 4 (keputusan pemilik No. 8): angka utama hanya VERIFIED; yang SUBMITTED dihitung terpisah di pending*.
      if (tx.status === 'VERIFIED') {
        b.totalWeightKg = round2(b.totalWeightKg + agg.kg);
        b.totalPcs = round2(b.totalPcs + agg.pcs);
        b.totalValue = round2(b.totalValue + Number(tx.totalValue));
        b.totalPoints += tx.pointsLedger.reduce((sum, e) => sum + (e.type === 'EARN' ? e.points : 0), 0);
      } else {
        b.pendingWeightKg = round2(b.pendingWeightKg + agg.kg);
        b.pendingPcs = round2(b.pendingPcs + agg.pcs);
        b.pendingValue = round2(b.pendingValue + Number(tx.totalValue));
        b.pendingPoints += tx.pointsLedger.reduce((sum, e) => sum + (e.type === 'EARN' ? e.points : 0), 0);
      }
      const recId = tx.recordedByMembershipId ?? tx.petugasMembershipId;
      b.recorderCounts.set(recId, (b.recorderCounts.get(recId) ?? 0) + 1);
      const mutMs = Math.max(tx.createdAt.getTime(), tx.updatedAt.getTime());
      if (mutMs > b.latestMutationMs) b.latestMutationMs = mutMs;
    }

    const counterByDate = new Map(counters.map((c) => [c.sessionDate.toISOString().slice(0, 10), c.countedByMembershipId]));
    const countedByIds = new Set<string>();
    const countedByChoice = new Map<string, { membershipId: string; isDefault: boolean }>();
    for (const b of buckets.values()) {
      const chosen = counterByDate.get(b.date);
      const defaultId = this.defaultRecorderId(b.recorderCounts);
      const id = chosen ?? defaultId;
      if (id) {
        countedByIds.add(id);
        countedByChoice.set(b.date, { membershipId: id, isDefault: !chosen });
      }
    }
    const countedByViews = await this.loadCountedByViews([...countedByIds]);

    const items = [...buckets.values()]
      .sort((a, b) => (a.date < b.date ? 1 : -1))
      .map((b) => {
        const chk = checkByDate.get(b.date);
        const cb = countedByChoice.get(b.date);
        const changedAfterCheck = !!chk && b.latestMutationMs > chk.checkedAt.getTime();
        return {
          date: b.date,
          memberCount: b.memberKeys.size,
          transactionCount: b.transactionCount,
          submittedCount: b.submittedCount,
          verifiedCount: b.verifiedCount,
          totalWeightKg: b.totalWeightKg,
          totalPcs: b.totalPcs,
          totalValue: b.totalValue,
          totalPoints: b.totalPoints,
          // Poin: angka utama hanya VERIFIED (sama dengan totalPoints); pendingPoints = poin setoran yang masih menunggu (entri EARN yang sudah ada).
          points: b.totalPoints,
          pendingPoints: b.pendingPoints,
          pendingCount: b.submittedCount,
          pendingWeightKg: b.pendingWeightKg,
          pendingPcs: b.pendingPcs,
          pendingValue: b.pendingValue,
          countedBy: cb ? (countedByViews.get(cb.membershipId) ?? null) : null,
          countedByIsDefault: cb ? cb.isDefault : true,
          checked: !!chk,
          checkedAt: chk ? chk.checkedAt.toISOString() : null,
          checkedByName: chk?.checkedBy.name ?? null,
          checkedById: chk?.checkedById ?? null,
          changedAfterCheck
        };
      });

    const summary = items.reduce(
      (acc, it) => ({
        sessionCount: acc.sessionCount + 1,
        transactionCount: acc.transactionCount + it.transactionCount,
        totalWeightKg: round2(acc.totalWeightKg + it.totalWeightKg),
        totalPcs: round2(acc.totalPcs + it.totalPcs),
        totalValue: round2(acc.totalValue + it.totalValue),
        points: acc.points + it.points,
        pendingPoints: acc.pendingPoints + it.pendingPoints,
        pendingCount: acc.pendingCount + it.pendingCount,
        pendingWeightKg: round2(acc.pendingWeightKg + it.pendingWeightKg),
        pendingValue: round2(acc.pendingValue + it.pendingValue)
      }),
      {
        sessionCount: 0,
        transactionCount: 0,
        totalWeightKg: 0,
        totalPcs: 0,
        totalValue: 0,
        points: 0,
        pendingPoints: 0,
        pendingCount: 0,
        pendingWeightKg: 0,
        pendingValue: 0
      }
    );

    return {
      komunitasId: komunitas.id,
      komunitasName: komunitas.name,
      from,
      to,
      summary,
      items
    };
  }

  /**
   * Jumlah sesi timbang komunitas pada rentang tanggal WIB (inklusif) dan berapa yang sudah dicek Pengurus.
   * Aturan sesi sama dengan `listSessions`: satu sesi = satu tanggal timbang (WIB) yang punya setoran SUBMITTED/VERIFIED tak terhapus.
   * Tanpa pemeriksaan akses: pemanggil (rute petugas-stats) sudah menjaga peran lewat KomunitasRoleGuard.
   */
  async sessionProgress(komunitasId: string, from: string, to: string): Promise<{ total: number; dicek: number }> {
    const startUtc = new Date(`${from}T00:00:00.000+07:00`);
    const endUtc = new Date(`${to}T23:59:59.999+07:00`);
    const [transactions, checks] = await Promise.all([
      this.prisma.wasteTransaction.findMany({
        where: {
          komunitasId,
          deletedAt: null,
          status: { in: ['SUBMITTED', 'VERIFIED'] },
          OR: [{ weighedAt: { gte: startUtc, lte: endUtc } }, { weighedAt: null, createdAt: { gte: startUtc, lte: endUtc } }]
        },
        select: { weighedAt: true, createdAt: true }
      }),
      this.prisma.weighSessionCheck.findMany({
        where: { komunitasId, sessionDate: { gte: dateOnlyUtc(from), lte: dateOnlyUtc(to) } },
        select: { sessionDate: true }
      })
    ]);
    const dates = new Set(transactions.map((tx) => wibDateKey(this.effectiveDate(tx))));
    const checked = new Set(checks.map((c) => c.sessionDate.toISOString().slice(0, 10)));
    let dicek = 0;
    for (const d of dates) if (checked.has(d)) dicek += 1;
    return { total: dates.size, dicek };
  }

  async getSessionDetail(komunitasId: string, dateStr: string, actor: AuthUser) {
    const komunitas = await this.assertKomunitasAndAccess(komunitasId, actor, false);
    const date = parseDateStr(dateStr, 'Tanggal sesi');
    const startUtc = new Date(`${date}T00:00:00.000+07:00`);
    const endUtc = new Date(`${date}T23:59:59.999+07:00`);

    const [candidates, check, note, counter] = await Promise.all([
      this.prisma.wasteTransaction.findMany({
        where: {
          komunitasId,
          deletedAt: null,
          status: { in: ['SUBMITTED', 'VERIFIED'] },
          OR: [{ weighedAt: { gte: startUtc, lte: endUtc } }, { weighedAt: null, createdAt: { gte: startUtc, lte: endUtc } }]
        },
        include: {
          anggotaMembership: { select: { id: true, memberCode: true, rtRw: true, user: { select: { name: true } } } },
          recordedByMembership: { select: { user: { select: { name: true } } } },
          petugasMembership: { select: { user: { select: { name: true } } } },
          lines: {
            include: { catalogItem: { select: { sku: true } } },
            orderBy: { material: 'asc' }
          },
          // Sumber poin sama dengan WasteTransactionSummary.pointsAwarded: jumlah entri EARN di buku poin setoran.
          pointsLedger: { select: { points: true, type: true } }
        },
        orderBy: [{ createdAt: 'asc' }]
      }),
      this.prisma.weighSessionCheck.findUnique({
        where: { komunitasId_sessionDate: { komunitasId, sessionDate: dateOnlyUtc(date) } },
        include: { checkedBy: { select: { name: true } } }
      }),
      this.prisma.weighSessionNote.findUnique({
        where: { komunitasId_sessionDate: { komunitasId, sessionDate: dateOnlyUtc(date) } },
        include: { updatedBy: { select: { name: true } } }
      }),
      this.prisma.weighSessionCounter.findUnique({ where: { komunitasId_sessionDate: { komunitasId, sessionDate: dateOnlyUtc(date) } } })
    ]);

    const txs = candidates.filter((tx) => wibDateKey(this.effectiveDate(tx)) === date);
    const txIds = txs.map((t) => t.id);

    // Cari verifikator dan pencatat sebenarnya (sama dengan pola waste-transactions.service.ts).
    const verifierIdByTx = new Map<string, string>();
    if (txIds.length > 0) {
      const verifyLogs = await this.prisma.auditLog.findMany({
        where: { entityType: 'WasteTransaction', action: 'WASTE_TRANSACTION_STATUS_CHANGED', entityId: { in: txIds } },
        orderBy: { createdAt: 'desc' },
        select: { entityId: true, actorId: true, diff: true }
      });
      for (const log of verifyLogs) {
        if (verifierIdByTx.has(log.entityId) || !log.actorId) continue;
        const to = (log.diff as { to?: unknown } | null)?.to;
        if (to === 'VERIFIED') verifierIdByTx.set(log.entityId, log.actorId);
      }
    }
    const recorderIds = txs
      .map((t) => (t.metadata as { recordedByUserId?: unknown } | null)?.recordedByUserId)
      .filter((v): v is string => typeof v === 'string');
    const lookupIds = [...new Set([...recorderIds, ...verifierIdByTx.values()])];
    const userNames = new Map<string, string>();
    if (lookupIds.length > 0) {
      const users = await this.prisma.user.findMany({ where: { id: { in: lookupIds } }, select: { id: true, name: true } });
      for (const u of users) userNames.set(u.id, u.name);
    }

    const recorderSet = new Set<string>();
    const verifierSet = new Set<string>();
    const byCodeMap = new Map<string, { sku: string; material: string; uom: string; qty: number; value: number }>();

    type MemberBucket = {
      anggotaMembershipId: string | null;
      anggotaName: string;
      memberCode: string | null;
      rtRw: string | null;
      transactionCount: number;
      statuses: Set<string>;
      totalWeightKg: number;
      totalPcs: number;
      totalValue: number;
      totalPoints: number;
      pendingCount: number;
      pendingWeightKg: number;
      pendingValue: number;
      pendingPoints: number;
      pointsEstimated: boolean;
      itemMap: Map<string, { sku: string; material: string; uom: string; qty: number; value: number }>;
      transactions: Array<{
        id: string;
        status: string;
        weighedAt: string;
        totalWeightKg: number;
        totalValue: number;
        recordedByName: string | null;
        verifiedByName: string | null;
        lines: Array<{ sku: string; material: string; qty: number; uom: string; unitPrice: number; subtotal: number }>;
      }>;
    };
    const memberMap = new Map<string, MemberBucket>();
    const csvRows: Array<{
      date: string;
      anggotaName: string;
      memberCode: string;
      status: string;
      sku: string;
      material: string;
      qty: number;
      uom: string;
      value: number;
      recordedByName: string;
      verifiedByName: string;
    }> = [];

    let totalWeightKg = 0;
    let totalPcs = 0;
    let totalValue = 0;
    let pendingWeightKg = 0;
    let pendingPcs = 0;
    let pendingValue = 0;
    let totalPointsSession = 0;
    let pendingPointsSession = 0;
    const recorderCounts = new Map<string, number>();
    let submittedCount = 0;
    let verifiedCount = 0;
    let latestMutationMs = 0;

    for (const tx of txs) {
      if (tx.status === 'SUBMITTED') submittedCount += 1;
      if (tx.status === 'VERIFIED') verifiedCount += 1;
      const mutMs = Math.max(tx.createdAt.getTime(), tx.updatedAt.getTime());
      if (mutMs > latestMutationMs) latestMutationMs = mutMs;

      const metaRecId = (tx.metadata as { recordedByUserId?: unknown } | null)?.recordedByUserId;
      const recordedByName =
        (typeof metaRecId === 'string' ? userNames.get(metaRecId) : undefined) ??
        tx.recordedByMembership?.user.name ??
        tx.petugasMembership.user.name ??
        null;
      const verifierUserId = verifierIdByTx.get(tx.id);
      const verifiedByName = verifierUserId ? (userNames.get(verifierUserId) ?? null) : null;

      if (recordedByName) recorderSet.add(recordedByName);
      if (verifiedByName) verifierSet.add(verifiedByName);

      const mKey = tx.anggotaMembershipId ?? '__internal__';
      const anggotaName = tx.anggotaMembership?.user.name ?? 'Setoran internal';
      const memberCode = tx.anggotaMembership?.memberCode ?? null;
      const rtRw = tx.anggotaMembership?.rtRw ?? null;

      let mb = memberMap.get(mKey);
      if (!mb) {
        mb = {
          anggotaMembershipId: tx.anggotaMembershipId,
          anggotaName,
          memberCode,
          rtRw,
          transactionCount: 0,
          statuses: new Set(),
          totalWeightKg: 0,
          totalPcs: 0,
          totalValue: 0,
          totalPoints: 0,
          pendingCount: 0,
          pendingWeightKg: 0,
          pendingValue: 0,
          pendingPoints: 0,
          pointsEstimated: false,
          itemMap: new Map(),
          transactions: []
        };
        memberMap.set(mKey, mb);
      }

      const outputLines = tx.lines.filter((l) => l.direction === 'OUTPUT');
      const agg = this.lineWeightsAndValues(tx.lines, tx.totalWeightKg, tx.totalValue);
      const txVal = round2(Number(tx.totalValue));

      const isVerified = tx.status === 'VERIFIED';
      const recId = tx.recordedByMembershipId ?? tx.petugasMembershipId;
      recorderCounts.set(recId, (recorderCounts.get(recId) ?? 0) + 1);

      mb.transactionCount += 1;
      mb.statuses.add(tx.status);
      // Pengurus tahap 4 (keputusan pemilik No. 8): angka utama hanya VERIFIED; SUBMITTED masuk pending*.
      if (isVerified) {
        mb.totalWeightKg = round2(mb.totalWeightKg + agg.kg);
        mb.totalPcs = round2(mb.totalPcs + agg.pcs);
        mb.totalValue = round2(mb.totalValue + txVal);
        // Poin ditulis saat setoran diverifikasi.
        mb.totalPoints += tx.pointsLedger.reduce((sum, e) => sum + (e.type === 'EARN' ? e.points : 0), 0);
        totalPointsSession += tx.pointsLedger.reduce((sum, e) => sum + (e.type === 'EARN' ? e.points : 0), 0);
        totalWeightKg = round2(totalWeightKg + agg.kg);
        totalPcs = round2(totalPcs + agg.pcs);
        totalValue = round2(totalValue + txVal);
      } else {
        mb.pendingCount += 1;
        mb.pendingWeightKg = round2(mb.pendingWeightKg + agg.kg);
        mb.pendingValue = round2(mb.pendingValue + txVal);
        pendingWeightKg = round2(pendingWeightKg + agg.kg);
        pendingPcs = round2(pendingPcs + agg.pcs);
        pendingValue = round2(pendingValue + txVal);
        const pp = tx.pointsLedger.reduce((sum, e) => sum + (e.type === 'EARN' ? e.points : 0), 0);
        mb.pendingPoints += pp;
        pendingPointsSession += pp;
        mb.pointsEstimated = true;
      }

      const txLineViews = outputLines.map((l) => {
        const sku = l.catalogItem?.sku ?? '-';
        const qty = round2(Number(l.qty));
        const unitPrice = round2(Number(l.unitPrice));
        const subtotal = round2(Number(l.subtotal));
        const codeKey = `${sku}::${l.material}::${l.uom}`;

        // Rekap per kode/jenis ikut angka utama: hanya setoran VERIFIED (baris rincian per setoran di bawah tetap memuat semua status).
        if (isVerified) {
          const prevGlobal = byCodeMap.get(codeKey);
          if (prevGlobal) {
            prevGlobal.qty = round2(prevGlobal.qty + qty);
            prevGlobal.value = round2(prevGlobal.value + subtotal);
          } else {
            byCodeMap.set(codeKey, { sku, material: l.material, uom: l.uom, qty, value: subtotal });
          }

          const prevMember = mb.itemMap.get(codeKey);
          if (prevMember) {
            prevMember.qty = round2(prevMember.qty + qty);
            prevMember.value = round2(prevMember.value + subtotal);
          } else {
            mb.itemMap.set(codeKey, { sku, material: l.material, uom: l.uom, qty, value: subtotal });
          }
        }

        csvRows.push({
          date,
          anggotaName,
          memberCode: memberCode ?? '',
          status: tx.status,
          sku,
          material: l.material,
          qty,
          uom: l.uom,
          value: subtotal,
          recordedByName: recordedByName ?? '',
          verifiedByName: verifiedByName ?? ''
        });

        return { sku, material: l.material, qty, uom: l.uom, unitPrice, subtotal };
      });

      mb.transactions.push({
        id: tx.id,
        status: tx.status,
        weighedAt: this.effectiveDate(tx).toISOString(),
        totalWeightKg: agg.kg,
        totalValue: txVal,
        recordedByName,
        verifiedByName,
        lines: txLineViews
      });
    }

    const members = [...memberMap.values()]
      .sort((a, b) => a.anggotaName.localeCompare(b.anggotaName, 'id'))
      .map((mb) => ({
        anggotaMembershipId: mb.anggotaMembershipId,
        anggotaName: mb.anggotaName,
        memberCode: mb.memberCode,
        rtRw: mb.rtRw,
        transactionCount: mb.transactionCount,
        statuses: [...mb.statuses],
        totalWeightKg: mb.totalWeightKg,
        totalPcs: mb.totalPcs,
        totalValue: mb.totalValue,
        totalPoints: mb.totalPoints,
        points: mb.totalPoints,
        pendingPoints: mb.pendingPoints,
        pendingCount: mb.pendingCount,
        pendingWeightKg: mb.pendingWeightKg,
        pendingValue: mb.pendingValue,
        pointsEstimated: mb.pointsEstimated,
        items: [...mb.itemMap.values()].sort((a, b) => a.sku.localeCompare(b.sku, 'id')),
        transactions: mb.transactions
      }));

    const byCode = [...byCodeMap.values()].sort((a, b) => a.sku.localeCompare(b.sku, 'id'));
    const changedAfterCheck = !!check && latestMutationMs > check.checkedAt.getTime();

    const countedById = counter?.countedByMembershipId ?? this.defaultRecorderId(recorderCounts);
    const countedByView = countedById ? ((await this.loadCountedByViews([countedById])).get(countedById) ?? null) : null;

    return {
      komunitasId: komunitas.id,
      komunitasName: komunitas.name,
      date,
      memberCount: members.length,
      transactionCount: txs.length,
      submittedCount,
      verifiedCount,
      totalWeightKg,
      totalPcs,
      totalValue,
      points: totalPointsSession,
      pendingPoints: pendingPointsSession,
      // Menunggu verifikasi (SUBMITTED), terpisah dari angka utama di atas yang hanya VERIFIED.
      pending: { count: submittedCount, weightKg: pendingWeightKg, pcs: pendingPcs, value: pendingValue, points: pendingPointsSession },
      countedBy: countedByView,
      countedByIsDefault: !counter,
      check: {
        checked: !!check,
        checkedAt: check ? check.checkedAt.toISOString() : null,
        checkedByName: check?.checkedBy.name ?? null,
        // Id pengguna penanda "sudah dicek" (bagi FE membandingkan dengan pengguna aktif: Petugas hanya boleh membatalkan tandanya sendiri).
        checkedById: check?.checkedById ?? null,
        changedAfterCheck
      },
      // Total rupiah "di kertas" untuk sesi ini (diisi Petugas/Pengurus); null bila belum diisi.
      paperTotal: note ? { amount: note.paperTotal, updatedByName: note.updatedBy.name, updatedAt: note.updatedAt.toISOString() } : null,
      recorders: [...recorderSet].sort((a, b) => a.localeCompare(b, 'id')),
      verifiers: [...verifierSet].sort((a, b) => a.localeCompare(b, 'id')),
      byCode,
      members,
      csvRows
    };
  }

  /** Empat-mata: tolak bila sesi punya setoran dan SEMUANYA dicatat aktor sendiri. */
  private async assertNotAllSelfRecorded(komunitasId: string, date: string, actorId: string) {
    const startUtc = new Date(`${date}T00:00:00.000+07:00`);
    const endUtc = new Date(`${date}T23:59:59.999+07:00`);
    const candidates = await this.prisma.wasteTransaction.findMany({
      where: {
        komunitasId,
        deletedAt: null,
        status: { in: ['SUBMITTED', 'VERIFIED'] },
        OR: [{ weighedAt: { gte: startUtc, lte: endUtc } }, { weighedAt: null, createdAt: { gte: startUtc, lte: endUtc } }]
      },
      select: {
        weighedAt: true,
        createdAt: true,
        metadata: true,
        recordedByMembership: { select: { userId: true } },
        petugasMembership: { select: { userId: true } }
      }
    });
    const txs = candidates.filter((tx) => wibDateKey(this.effectiveDate(tx)) === date);
    if (txs.length === 0) return;
    const allSelf = txs.every((tx) => {
      const metaRecId = (tx.metadata as { recordedByUserId?: unknown } | null)?.recordedByUserId;
      const recorderId =
        (typeof metaRecId === 'string' ? metaRecId : undefined) ?? tx.recordedByMembership?.userId ?? tx.petugasMembership.userId;
      return recorderId === actorId;
    });
    if (allSelf) {
      throw new ForbiddenException(
        'Sesi ini seluruhnya Anda catat sendiri, jadi tidak bisa Anda tandai sudah dicek. Minta Petugas atau Pengurus lain yang memeriksanya.'
      );
    }
  }

  async markChecked(komunitasId: string, dateStr: string, actor: AuthUser) {
    await this.assertKomunitasAndAccess(komunitasId, actor, true);
    const date = parseDateStr(dateStr, 'Tanggal sesi');
    const sessionDate = dateOnlyUtc(date);
    const now = new Date();

    if (this.isPetugasOnly(komunitasId, actor)) {
      await this.assertNotAllSelfRecorded(komunitasId, date, actor.id);
    }

    const check = await ulangBilaBentrokUnik(() =>
      this.prisma.$transaction(async (tx) => {
        const saved = await tx.weighSessionCheck.upsert({
          where: { komunitasId_sessionDate: { komunitasId, sessionDate } },
          create: { komunitasId, sessionDate, checkedById: actor.id, checkedAt: now },
          update: { checkedById: actor.id, checkedAt: now },
          include: { checkedBy: { select: { name: true } } }
        });
        await tx.auditLog.create({
          data: {
            actorId: actor.id,
            action: 'WEIGH_SESSION_CHECKED',
            entityType: 'WeighSessionCheck',
            entityId: saved.id,
            komunitasId: komunitasId,
            diff: { komunitasId, sessionDate: date }
          }
        });
        return saved;
      })
    );

    return {
      date,
      checked: true,
      checkedAt: check.checkedAt.toISOString(),
      checkedByName: check.checkedBy.name,
      checkedById: check.checkedById,
      changedAfterCheck: false
    };
  }

  /**
   * Menyimpan (amount >= 0) atau menghapus (amount null) total rupiah "di kertas" untuk satu sesi (komunitas + tanggal).
   * Akses sama dengan menandai dicek: Pengurus/Petugas komunitas (admin global dalam wilayahnya). Dicatat di AuditLog.
   */
  async setPaperTotal(komunitasId: string, dateStr: string, amount: number | null, actor: AuthUser) {
    await this.assertKomunitasAndAccess(komunitasId, actor, true);
    const date = parseDateStr(dateStr, 'Tanggal sesi');
    const sessionDate = dateOnlyUtc(date);

    return ulangBilaBentrokUnik(() =>
      this.prisma.$transaction(async (tx) => {
        const existing = await tx.weighSessionNote.findUnique({ where: { komunitasId_sessionDate: { komunitasId, sessionDate } } });
        if (amount === null) {
          if (existing) {
            await tx.weighSessionNote.delete({ where: { id: existing.id } });
            await tx.auditLog.create({
              data: {
                actorId: actor.id,
                action: 'WEIGH_SESSION_PAPER_TOTAL_CLEARED',
                entityType: 'WeighSessionNote',
                entityId: existing.id,
                komunitasId,
                diff: { sessionDate: date, from: existing.paperTotal, to: null }
              }
            });
          }
          return { date, paperTotal: null };
        }
        const saved = await tx.weighSessionNote.upsert({
          where: { komunitasId_sessionDate: { komunitasId, sessionDate } },
          create: { komunitasId, sessionDate, paperTotal: amount, updatedById: actor.id },
          update: { paperTotal: amount, updatedById: actor.id },
          include: { updatedBy: { select: { name: true } } }
        });
        if (!existing || existing.paperTotal !== amount) {
          await tx.auditLog.create({
            data: {
              actorId: actor.id,
              action: 'WEIGH_SESSION_PAPER_TOTAL_SET',
              entityType: 'WeighSessionNote',
              entityId: saved.id,
              komunitasId,
              diff: { sessionDate: date, from: existing?.paperTotal ?? null, to: amount }
            }
          });
        }
        return {
          date,
          paperTotal: { amount: saved.paperTotal, updatedByName: saved.updatedBy.name, updatedAt: saved.updatedAt.toISOString() }
        };
      })
    );
  }

  async unmarkChecked(komunitasId: string, dateStr: string, actor: AuthUser) {
    await this.assertKomunitasAndAccess(komunitasId, actor, true);
    const date = parseDateStr(dateStr, 'Tanggal sesi');
    const sessionDate = dateOnlyUtc(date);

    await this.prisma.$transaction(async (tx) => {
      const existing = await tx.weighSessionCheck.findUnique({
        where: { komunitasId_sessionDate: { komunitasId, sessionDate } }
      });
      if (!existing) return;
      if (this.isPetugasOnly(komunitasId, actor) && existing.checkedById !== actor.id) {
        throw new ForbiddenException('Tanda "sudah dicek" ini dibuat orang lain. Petugas hanya dapat membatalkan tanda buatannya sendiri.');
      }
      await tx.weighSessionCheck.delete({ where: { id: existing.id } });
      await tx.auditLog.create({
        data: {
          actorId: actor.id,
          action: 'WEIGH_SESSION_UNCHECKED',
          entityType: 'WeighSessionCheck',
          entityId: existing.id,
          komunitasId: komunitasId,
          diff: { komunitasId, sessionDate: date }
        }
      });
    });

    return {
      date,
      checked: false,
      checkedAt: null,
      checkedByName: null,
      changedAfterCheck: false
    };
  }
}

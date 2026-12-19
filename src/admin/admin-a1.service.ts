import { BadRequestException, Injectable } from '@nestjs/common';
import type { Prisma } from '@green-community/database';
import type { AuthUser } from '@green-community/types';
import { komunitasInRegion, regionScopeForActor, assertNotAdminWilayah } from '../common/admin-wilayah';
import { assertAdminRegionForKomunitas } from '../common/super-admin';
import { parseTanggalQuery } from '../common/query-validasi';
import {
  ANOMALY_RULES_BOUNDS,
  ANOMALY_RULES_DEFAULT,
  ANOMALY_RULES_SETTING_KEY,
  loadGlobalAnomalyRules,
  parseAnomalyRuleValue,
  type AnomalyRules
} from '../komunitas/anomali-rules';
import { AnomaliService } from '../komunitas/anomali.service';
import { PENDING_OLDER_THAN_DAYS } from '../waste-transactions/waste-transactions-ringkasan.service';
import { PrismaService } from '../prisma/prisma.service';
import { countedLinelessDepositWhere, countedWeightLineWhere, round2, startOfMonthWib, WIB_OFFSET_MS } from '../common/report-metrics';
import type { CancelReviewBulkDto, ReviewBulkDto } from './dto/admin-a1.dto';
import { parseRangeOrMonth } from './admin-range';
import { ulangBilaBentrokUnik } from '../common/retry-unik';

export const MAP_TIERS = ['NOL', 'RENDAH', 'SEDANG', 'TINGGI'] as const;
const DAY_MS = 86_400_000;

export interface BulkResultItem {
  komunitasId: string;
  kind: string;
  refId: string;
  ok: boolean;
  error?: string;
}

/**
 * Admin A1 (13 Des 2026): tinjau anomali massal, ambang anomali global, peta komunitas, dan ringkasan Pasar/Olahan untuk Dasbor.
 * Semua dipagari wilayah (Admin Wilayah hanya komunitas sewilayah; REGIONAL_ADMIN tanpa wilayah 403).
 */
@Injectable()
export class AdminA1Service {
  private readonly anomali: AnomaliService;

  constructor(private readonly prisma: PrismaService) {
    this.anomali = new AnomaliService(prisma);
  }

  // ---------- C2: tinjau anomali massal ----------
  private async eachItem(
    actor: AuthUser,
    items: { komunitasId: string; kind: string; refId: string }[],
    run: (it: { komunitasId: string; kind: string; refId: string }) => Promise<unknown>
  ) {
    const results: BulkResultItem[] = [];
    const seen = new Set<string>();
    for (const it of items) {
      const key = `${it.komunitasId}|${it.kind}|${it.refId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      try {
        await assertAdminRegionForKomunitas(this.prisma, actor, it.komunitasId);
        await run(it);
        results.push({ komunitasId: it.komunitasId, kind: it.kind, refId: it.refId, ok: true });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        results.push({ komunitasId: it.komunitasId, kind: it.kind, refId: it.refId, ok: false, error: msg });
      }
    }
    const berhasil = results.filter((r) => r.ok).length;
    return { total: results.length, berhasil, gagal: results.length - berhasil, hasil: results };
  }

  /** Tandai banyak anomali sekaligus. Satu audit per butir (ANOMALY_REVIEWED/ANOMALY_DISMISSED, byAdmin) ditulis oleh AnomaliService. */
  async reviewBulk(dto: ReviewBulkDto, actor: AuthUser) {
    const dismiss = dto.action === 'DIABAIKAN';
    if (dismiss && !dto.reason) throw new BadRequestException('Pilih alasan.');
    return this.eachItem(actor, dto.items, (it) =>
      this.anomali.markReviewed(
        it.komunitasId,
        actor.id,
        dismiss
          ? { kind: it.kind, refId: it.refId, action: 'DISMISSED', reason: dto.reason, reasonText: dto.reasonText }
          : { kind: it.kind, refId: it.refId, action: 'REVIEWED', note: dto.reasonText ?? null },
        true
      )
    );
  }

  /** Batalkan tanda tinjau banyak anomali sekaligus (audit ANOMALY_REVIEW_CLEARED per butir, byAdmin). */
  async cancelReviewBulk(dto: CancelReviewBulkDto, actor: AuthUser) {
    return this.eachItem(actor, dto.items, (it) =>
      this.anomali.unmarkReviewed(it.komunitasId, actor.id, { kind: it.kind, refId: it.refId }, true)
    );
  }

  // ---------- C3: ambang anomali global ----------
  async getRules(actor: AuthUser) {
    await regionScopeForActor(this.prisma, actor.id); // 403 untuk Admin Wilayah tanpa wilayah
    const [rules, row] = await Promise.all([
      loadGlobalAnomalyRules(this.prisma),
      this.prisma.appSetting.findUnique({ where: { key: ANOMALY_RULES_SETTING_KEY } })
    ]);
    const overrides = await this.prisma.komunitas.count({ where: { deletedAt: null, anomalyOverrideKeys: { isEmpty: false } } });
    return {
      rules,
      defaults: ANOMALY_RULES_DEFAULT,
      bounds: ANOMALY_RULES_BOUNDS,
      updatedAt: row?.updatedAt ?? null,
      komunitasMenimpa: overrides
    };
  }

  /** Ubah sebagian bawaan global (hanya Super Admin). Pengurus yang sudah menimpa sebuah kunci tidak terpengaruh untuk kunci itu. */
  async putRules(body: Partial<Record<keyof AnomalyRules, unknown>>, actor: AuthUser) {
    await assertNotAdminWilayah(this.prisma, actor.id, 'Bawaan ambang anomali hanya dapat diubah Super Admin.');
    const keys = Object.keys(ANOMALY_RULES_DEFAULT) as (keyof AnomalyRules)[];
    const unknown = Object.keys(body ?? {}).filter((k) => !(keys as string[]).includes(k));
    if (unknown.length) throw new BadRequestException(`Kunci tidak dikenal: ${unknown.join(', ')}`);
    const given = keys.filter((k) => body[k] !== undefined);
    if (given.length === 0) throw new BadRequestException('Tidak ada ambang yang diubah');
    const before = await loadGlobalAnomalyRules(this.prisma);
    const next: AnomalyRules = { ...before };
    for (const k of given) (next as unknown as Record<string, number | null>)[k] = parseAnomalyRuleValue(k, body[k]);
    const changed = given.filter((k) => before[k] !== next[k]);
    await ulangBilaBentrokUnik(() =>
      this.prisma.$transaction(async (tx) => {
        await tx.appSetting.upsert({
          where: { key: ANOMALY_RULES_SETTING_KEY },
          create: { key: ANOMALY_RULES_SETTING_KEY, value: next as unknown as Prisma.InputJsonValue, updatedById: actor.id },
          update: { value: next as unknown as Prisma.InputJsonValue, updatedById: actor.id }
        });
        if (changed.length) {
          await tx.auditLog.create({
            data: {
              actorId: actor.id,
              action: 'ANOMALY_RULES_UPDATED',
              entityType: 'AppSetting',
              entityId: ANOMALY_RULES_SETTING_KEY,
              diff: Object.fromEntries(changed.map((k) => [k, { from: before[k], to: next[k] }])) as Prisma.InputJsonValue
            }
          });
        }
      })
    );
    return this.getRules(actor);
  }

  // ---------- C7: peta komunitas ----------
  /**
   * Titik komunitas untuk peta. `tier` (NOL/RENDAH/SEDANG/TINGGI) diturunkan dari kgPeriode: NOL bila 0, selain itu tersil
   * (sepertiga terbawah/tengah/teratas) di antara komunitas yang punya setoran pada periode. `status` = SUSPENDED bila ditangguhkan, selain itu
   * status verifikasi. `perluPerhatian` = kriteria GET /komunitas/attention (setoran menunggu > 48 jam, tanpa staf aktif, atau ditangguhkan).
   */
  async komunitasMap(actor: AuthUser, query: { dateFrom?: string; dateTo?: string } = {}, now = new Date()) {
    const region = await regionScopeForActor(this.prisma, actor.id);
    const from = query.dateFrom ? parseTanggalQuery(query.dateFrom, 'dateFrom') : new Date(now.getTime() - 30 * DAY_MS);
    const to = query.dateTo ? parseTanggalQuery(query.dateTo, 'dateTo') : now;
    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) throw new BadRequestException('Tanggal tidak valid');
    const base: Prisma.KomunitasWhereInput = { deletedAt: null, ...(region ? komunitasInRegion(region) : {}) };
    const cutoff = new Date(now.getTime() - PENDING_OLDER_THAN_DAYS * DAY_MS);
    const [komunitas, lines, lineless, members, older, staff] = await Promise.all([
      this.prisma.komunitas.findMany({
        where: base,
        select: { id: true, name: true, kecamatan: true, lat: true, lng: true, verificationStatus: true, suspendedAt: true },
        orderBy: { name: 'asc' }
      }),
      this.prisma.wasteTransactionLine.findMany({
        where: countedWeightLineWhere({ from, to }, region),
        select: { qty: true, transaction: { select: { komunitasId: true } } }
      }),
      this.prisma.wasteTransaction.findMany({
        where: countedLinelessDepositWhere({ from, to }, region),
        select: { komunitasId: true, totalWeightKg: true }
      }),
      this.prisma.komunitasMembership.groupBy({
        by: ['komunitasId'],
        where: { role: 'ANGGOTA', status: 'ACTIVE', komunitas: base },
        _count: { _all: true }
      }),
      this.prisma.wasteTransaction.groupBy({
        by: ['komunitasId'],
        where: { status: 'SUBMITTED', deletedAt: null, createdAt: { lt: cutoff }, komunitas: base },
        _count: { _all: true }
      }),
      this.prisma.komunitasMembership.groupBy({
        by: ['komunitasId'],
        where: { status: 'ACTIVE', role: { in: ['PETUGAS', 'PENGURUS'] }, komunitas: base },
        _count: { _all: true }
      })
    ]);
    const kg = new Map<string, number>();
    for (const l of lines) kg.set(l.transaction.komunitasId, (kg.get(l.transaction.komunitasId) ?? 0) + Number(l.qty));
    for (const t of lineless) kg.set(t.komunitasId, (kg.get(t.komunitasId) ?? 0) + Number(t.totalWeightKg));
    const anggota = new Map(members.map((m) => [m.komunitasId, m._count._all]));
    const olderBy = new Map(older.map((m) => [m.komunitasId, m._count._all]));
    const withStaff = new Set(staff.map((s) => s.komunitasId));
    const positives = [...kg.values()].filter((v) => v > 0).sort((a, b) => a - b);
    const cut = (p: number) => (positives.length ? positives[Math.min(positives.length - 1, Math.floor(positives.length * p))] : 0);
    const t1 = cut(1 / 3);
    const t2 = cut(2 / 3);
    const tierOf = (v: number): (typeof MAP_TIERS)[number] => (v <= 0 ? 'NOL' : v < t1 ? 'RENDAH' : v < t2 ? 'SEDANG' : 'TINGGI');
    const rows = komunitas.map((k) => {
      const kgPeriode = round2(kg.get(k.id) ?? 0);
      return {
        id: k.id,
        name: k.name,
        kecamatan: k.kecamatan,
        lat: k.lat,
        lng: k.lng,
        status: k.suspendedAt ? 'SUSPENDED' : k.verificationStatus,
        tier: tierOf(kgPeriode),
        kgPeriode,
        anggota: anggota.get(k.id) ?? 0,
        perluPerhatian: (olderBy.get(k.id) ?? 0) > 0 || !withStaff.has(k.id) || k.suspendedAt !== null
      };
    });
    const hasCoord = (r: (typeof rows)[number]) => r.lat !== null && r.lng !== null;
    return {
      dateFrom: from.toISOString(),
      dateTo: to.toISOString(),
      items: rows.filter(hasCoord),
      tanpaKoordinat: rows.filter((r) => !hasCoord(r)).map((r) => ({ id: r.id, name: r.name, kecamatan: r.kecamatan, status: r.status }))
    };
  }

  // ---------- C9 + A5: ringkasan Pasar ----------
  /**
   * Ringkasan Pasar lintas komunitas (dipagari wilayah). Tanpa dateFrom/dateTo = bulan berjalan WIB (perilaku A1).
   * Pesanan terbuka (PENDING, CONFIRMED) adalah potret saat ini tanpa filter tanggal. Selesai dihitung dari `completedAt`,
   * ditolak dari `rejectedAt`, dibatalkan dari `cancelledAt` (semuanya dalam periode). Nama kunci lama dipertahankan:
   * `pesananSelesaiBulanIni` dan `pendapatanBulanIni` = selesai/nilai dalam PERIODE yang dipilih.
   */
  async marketSummary(actor: AuthUser, query: { dateFrom?: string; dateTo?: string } = {}, now = new Date()) {
    const region = await regionScopeForActor(this.prisma, actor.id);
    const { from, to } = parseRangeOrMonth(query.dateFrom, query.dateTo, now);
    const k: Prisma.MarketOrderWhereInput = region ? { komunitas: komunitasInRegion(region) } : {};
    const inRange = (f: 'completedAt' | 'rejectedAt' | 'cancelledAt') => ({ [f]: { gte: from, lte: to } }) as Prisma.MarketOrderWhereInput;
    const group = (where: Prisma.MarketOrderWhereInput) =>
      this.prisma.marketOrder.groupBy({
        by: ['komunitasId', 'status'],
        where: { ...k, ...where },
        _count: { _all: true },
        _sum: { totalAmount: true }
      });
    const [open, selesai, ditolak, dibatalkan, produkAktif, oldest] = await Promise.all([
      group({ status: { in: ['PENDING', 'CONFIRMED'] } }),
      group({ status: 'COMPLETED', ...inRange('completedAt') }),
      group({ status: 'REJECTED', ...inRange('rejectedAt') }),
      group({ status: 'CANCELLED', ...inRange('cancelledAt') }),
      this.prisma.marketProduct.count({ where: { status: 'ACTIVE', ...(region ? { komunitas: komunitasInRegion(region) } : {}) } }),
      this.prisma.marketOrder.findFirst({
        where: { ...k, status: 'PENDING' },
        orderBy: { createdAt: 'asc' },
        select: { id: true, orderNumber: true, komunitasId: true, createdAt: true, komunitas: { select: { name: true } } }
      })
    ]);
    const all = [...open, ...selesai, ...ditolak, ...dibatalkan];
    const statuses = ['PENDING', 'CONFIRMED', 'COMPLETED', 'REJECTED', 'CANCELLED'] as const;
    const perStatus = Object.fromEntries(
      statuses.map((st) => {
        const rows = all.filter((r) => r.status === st);
        return [
          st,
          { jumlah: rows.reduce((a, r) => a + r._count._all, 0), nilai: rows.reduce((a, r) => a + Number(r._sum.totalAmount ?? 0), 0) }
        ];
      })
    ) as Record<(typeof statuses)[number], { jumlah: number; nilai: number }>;
    const ids = [...new Set(all.map((r) => r.komunitasId))];
    const names = new Map(
      (await this.prisma.komunitas.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } })).map((x) => [x.id, x.name])
    );
    const perKomunitas = ids
      .map((id) => {
        const of = (st: (typeof statuses)[number]) => all.find((r) => r.komunitasId === id && r.status === st);
        return {
          komunitasId: id,
          komunitasName: names.get(id) ?? id,
          menunggu: of('PENDING')?._count._all ?? 0,
          diproses: of('CONFIRMED')?._count._all ?? 0,
          selesai: of('COMPLETED')?._count._all ?? 0,
          nilaiSelesai: Number(of('COMPLETED')?._sum.totalAmount ?? 0),
          ditolak: of('REJECTED')?._count._all ?? 0,
          dibatalkan: of('CANCELLED')?._count._all ?? 0
        };
      })
      .sort((a, b) => b.nilaiSelesai - a.nilaiSelesai || a.komunitasName.localeCompare(b.komunitasName, 'id'));
    return {
      bulan: new Date(startOfMonthWib(now, 0).getTime() + WIB_OFFSET_MS).toISOString().slice(0, 7),
      dateFrom: from.toISOString(),
      dateTo: to.toISOString(),
      pesananMenunggu: perStatus.PENDING.jumlah,
      pesananDiproses: perStatus.CONFIRMED.jumlah,
      pesananSelesaiBulanIni: perStatus.COMPLETED.jumlah,
      pendapatanBulanIni: perStatus.COMPLETED.nilai,
      produkAktif,
      perStatus,
      perKomunitas,
      menungguTerlama: oldest
        ? {
            orderId: oldest.id,
            orderNumber: oldest.orderNumber,
            komunitasId: oldest.komunitasId,
            komunitasName: oldest.komunitas.name,
            createdAt: oldest.createdAt.toISOString(),
            ageHours: Math.round(((now.getTime() - oldest.createdAt.getTime()) / 3_600_000) * 10) / 10
          }
        : null
    };
  }

  async processingSummary(actor: AuthUser, now = new Date()) {
    const region = await regionScopeForActor(this.prisma, actor.id);
    const monthStart = startOfMonthWib(now, 0);
    const wibMonthStart = new Date(monthStart.getTime() + WIB_OFFSET_MS);
    const first = new Date(Date.UTC(wibMonthStart.getUTCFullYear(), wibMonthStart.getUTCMonth(), 1));
    const rows = await this.prisma.processingRecord.findMany({
      where: { deletedAt: null, recordedOn: { gte: first }, ...(region ? { komunitas: komunitasInRegion(region) } : {}) },
      select: { quantityKg: true, type: { select: { name: true } } }
    });
    const per = new Map<string, number>();
    for (const r of rows) per.set(r.type.name, (per.get(r.type.name) ?? 0) + Number(r.quantityKg));
    const perJenis = [...per.entries()]
      .map(([name, kg]) => ({ name, kg: round2(kg) }))
      .sort((a, b) => b.kg - a.kg || a.name.localeCompare(b.name, 'id'));
    return {
      bulan: first.toISOString().slice(0, 7),
      totalKg: round2(perJenis.reduce((sum, p) => sum + p.kg, 0)),
      jumlahCatatan: rows.length,
      perJenis
    };
  }
}

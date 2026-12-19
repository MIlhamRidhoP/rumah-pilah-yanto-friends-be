import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@green-community/database';
import { depositDate, round2 } from '../common/report-metrics';
import { FLAG_THRESHOLD, ROUNDING_RP } from '../cash-settlements/cash-settlements.service';
import { PrismaService } from '../prisma/prisma.service';
import { effectiveAnomalyRules, loadGlobalAnomalyRules } from './anomali-rules';
import { dayIndexToKey, endOfWibDay, parseWibDay, REKAP_MAKS_HARI, startOfWibDay, wibDayIndex } from './rekap.service';
import { ulangBilaBentrokUnik } from '../common/retry-unik';

/**
 * Aturan anomali (keputusan pemilik 11 Des No. 16; tahap 5b menambah SELISIH_PENYELESAIAN dan KODE_TIDAK_DI_KATALOG).
 * Semuanya dihitung langsung dari data; yang disimpan hanya penanda "sudah ditinjau"/"diabaikan".
 */
export const ANOMALY_KINDS = [
  'BERAT_TIDAK_LAZIM',
  'SETORAN_GANDA',
  'MENUNGGU_LAMA',
  'KOREKSI_BERULANG',
  'SELISIH_KERTAS',
  'PENARIKAN_DITOLAK',
  'SELISIH_PENYELESAIAN',
  'KODE_TIDAK_DI_KATALOG'
] as const;
export type AnomalyKind = (typeof ANOMALY_KINDS)[number];
export type AnomalyTingkat = 'TINGGI' | 'SEDANG' | 'RENDAH';
export const ANOMALY_TINGKAT_LIST: readonly AnomalyTingkat[] = ['TINGGI', 'SEDANG', 'RENDAH'];
/** Tingkat per jenis, ditentukan BE (FE tidak memetakan sendiri). */
export const ANOMALY_TINGKAT: Record<AnomalyKind, AnomalyTingkat> = {
  BERAT_TIDAK_LAZIM: 'TINGGI',
  SETORAN_GANDA: 'TINGGI',
  SELISIH_KERTAS: 'SEDANG',
  MENUNGGU_LAMA: 'SEDANG',
  PENARIKAN_DITOLAK: 'SEDANG',
  SELISIH_PENYELESAIAN: 'SEDANG',
  KOREKSI_BERULANG: 'RENDAH',
  KODE_TIDAK_DI_KATALOG: 'RENDAH'
};
export const ANOMALY_ACTIONS = ['REVIEWED', 'DISMISSED'] as const;
export type AnomalyAction = (typeof ANOMALY_ACTIONS)[number];
export const ANOMALY_REASONS = ['DATA_BENAR', 'SUDAH_DITANGANI', 'SALAH_DETEKSI', 'LAINNYA'] as const;
export type AnomalyReason = (typeof ANOMALY_REASONS)[number];
export const ANOMALY_REASON_TEXT_MAX = 200;
export const ANOMALY_REASON_REQUIRED_MESSAGE = 'Pilih alasan.';
export const ANOMALY_REASON_TEXT_REQUIRED_MESSAGE = 'Tulis alasannya.';
/** Jendela rata-rata berat anggota untuk "berat tidak lazim" (hari sebelum tanggal timbang). */
export const ANOMALY_AVG_WINDOW_DAYS = 90;
export type AnomalyStatusFilter = 'open' | 'reviewed' | 'all';

/** Jendela hari untuk aturan "koreksi berulang per pencatat". */
export const ANOMALY_RECORDER_WINDOW_DAYS = 30;
/** Batas item dikembalikan dalam satu respons (ringkasan tetap menghitung semuanya). */
export const ANOMALY_MAX_ITEMS = 1000;
const DAY_MS = 86400000;

export interface AnomalyItem {
  /** Stabil: `${kind}:${refId}`. */
  id: string;
  kind: AnomalyKind;
  refType: 'WASTE_TRANSACTION' | 'WEIGH_SESSION' | 'USER' | 'AUDIT_LOG' | 'CASH_SETTLEMENT';
  refId: string;
  /** Ditentukan BE dari jenis (lihat ANOMALY_TINGKAT). */
  tingkat: AnomalyTingkat;
  occurredAt: string;
  /** Data mentah untuk disusun FE menjadi kalimat (nama anggota, kg, nilai, dst.); isi berbeda per kind. */
  title: Record<string, unknown>;
  reviewed: {
    byName: string;
    byId: string;
    at: string;
    note: string | null;
    action: AnomalyAction;
    reason: AnomalyReason | null;
    reasonText: string | null;
    /** Admin A1 (D9): true bila yang meninjau admin global; FE Pengurus menampilkan label "Ditinjau Admin". */
    reviewedByAdmin: boolean;
  } | null;
}

/** Aturan yang dijalankan pada `list`; tiap aturan dibungkus try/catch sendiri. */
type Found = Omit<AnomalyItem, 'reviewed' | 'tingkat'>;
export type AnomalyRule = { name: AnomalyKind; run: () => Promise<Found[]> };

type TxLite = {
  id: string;
  totalWeightKg: Prisma.Decimal;
  totalValue: Prisma.Decimal;
  status: string;
  weighedAt: Date | null;
  createdAt: Date;
  anggotaMembership: { user: { name: string } } | null;
  recordedByMembership: { role: string; user: { name: string } } | null;
  petugasMembership: { role: string; user: { name: string } } | null;
};

const TX_SELECT = {
  id: true,
  totalWeightKg: true,
  totalValue: true,
  status: true,
  weighedAt: true,
  createdAt: true,
  anggotaMembership: { select: { user: { select: { name: true } } } },
  recordedByMembership: { select: { role: true, user: { select: { name: true } } } },
  petugasMembership: { select: { role: true, user: { select: { name: true } } } }
} satisfies Prisma.WasteTransactionSelect;

type ReviewRow = {
  reviewedBy: { name: string };
  reviewedById: string;
  reviewedAt: Date;
  note: string | null;
  action: string;
  reason: string | null;
  reasonText: string | null;
  reviewedByAdmin: boolean;
};
const reviewedShape = (r: ReviewRow): NonNullable<AnomalyItem['reviewed']> => ({
  byName: r.reviewedBy.name,
  byId: r.reviewedById,
  at: r.reviewedAt.toISOString(),
  note: r.note,
  action: r.action === 'DISMISSED' ? 'DISMISSED' : 'REVIEWED',
  reason: (ANOMALY_REASONS as readonly string[]).includes(r.reason ?? '') ? (r.reason as AnomalyReason) : null,
  reasonText: r.reasonText,
  reviewedByAdmin: r.reviewedByAdmin
});

/** Persentil (interpolasi linear) dari deret terurut naik. */
const percentile = (sorted: number[], p: number): number => {
  const idx = (sorted.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
};

/** Skor minimum kemiripan nama untuk `jenisTerdekat`. */
const JENIS_TERDEKAT_MIN_SKOR = 0.4;
const normalisasi = (v: string): string =>
  v
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
const tokenize = (v: string): string[] => normalisasi(v).split(' ').filter(Boolean);
/** Skor 0..1: rata-rata Jaccard token dan Jaccard trigram huruf; tanpa tanda baca, huruf kecil. */
const similarity = (a: string[], b: string[], rawA: string, rawB: string): number => {
  if (a.length === 0 || b.length === 0) return 0;
  const jac = (x: Set<string>, y: Set<string>) => {
    let inter = 0;
    for (const v of x) if (y.has(v)) inter++;
    const uni = x.size + y.size - inter;
    return uni === 0 ? 0 : inter / uni;
  };
  const tri = (v: string) => {
    const t = `  ${normalisasi(v)} `;
    const out = new Set<string>();
    for (let i = 0; i + 3 <= t.length; i++) out.add(t.slice(i, i + 3));
    return out;
  };
  return (jac(new Set(a), new Set(b)) + jac(tri(rawA), tri(rawB))) / 2;
};

const isKind = (v: unknown): v is AnomalyKind => typeof v === 'string' && (ANOMALY_KINDS as readonly string[]).includes(v);

@Injectable()
export class AnomaliService {
  constructor(private readonly prisma: PrismaService) {}

  private async loadKomunitas(komunitasId: string) {
    const k = await this.prisma.komunitas.findUnique({
      where: { id: komunitasId },
      select: {
        id: true,
        deletedAt: true,
        unusualWeightKg: true,
        anomalyPendingDays: true,
        anomalyCorrectionsPerDeposit: true,
        anomalyCorrectionsPerRecorder: true,
        anomalyPaperDiffTolerance: true,
        anomalyOverrideKeys: true
      }
    });
    if (!k || k.deletedAt) throw new NotFoundException('Komunitas tidak ditemukan');
    // Admin A1 (D4): ambang efektif = timpaan komunitas bila ada, selain itu bawaan global (AppSetting).
    const eff = effectiveAnomalyRules(await loadGlobalAnomalyRules(this.prisma), k);
    return { ...k, eff };
  }

  private txBase(tx: TxLite) {
    const rec = tx.recordedByMembership ?? tx.petugasMembership;
    return {
      memberName: tx.anggotaMembership?.user.name ?? null,
      recorderName: rec?.user.name ?? null,
      /** Pencatat setoran (nama + peran di komunitas ini). */
      pencatat: rec ? { name: rec.user.name, role: rec.role } : null,
      weightKg: round2(Number(tx.totalWeightKg)),
      value: Number(tx.totalValue),
      status: tx.status,
      weighedAt: depositDate(tx).toISOString()
    };
  }

  /**
   * Daftar anomali satu komunitas dalam rentang tanggal WIB (maks 12 bulan). `from`/`to` YYYY-MM-DD; bawaan 30 hari terakhir.
   * `summary` selalu menghitung semua jenis (tidak terpengaruh `kind`/`status`) agar tab bisa menampilkan angka.
   */
  async list(komunitasId: string, query: { from?: string; to?: string; kind?: string; status?: string }) {
    const k = await this.loadKomunitas(komunitasId);

    if (query.kind !== undefined && query.kind !== '' && !isKind(query.kind)) {
      throw new BadRequestException(`kind harus salah satu dari: ${ANOMALY_KINDS.join(', ')}`);
    }
    const statusFilter = (query.status || 'open') as AnomalyStatusFilter;
    if (!['open', 'reviewed', 'all'].includes(statusFilter)) throw new BadRequestException('status harus open, reviewed, atau all');

    const now = new Date();
    const today = wibDayIndex(now);
    const toDay = query.to ? parseWibDay(query.to, 'Tanggal akhir') : today;
    const fromDay = query.from ? parseWibDay(query.from, 'Tanggal awal') : toDay - 29;
    if (fromDay > toDay) throw new BadRequestException('Tanggal awal tidak boleh melewati tanggal akhir');
    if (toDay - fromDay + 1 > REKAP_MAKS_HARI) throw new BadRequestException('Rentang anomali maksimal 12 bulan');
    const start = startOfWibDay(fromDay);
    const end = endOfWibDay(toDay);

    // Tiap aturan punya try/catch sendiri: satu aturan gagal tidak menjatuhkan yang lain (aturanGagal memuat jenis yang gagal).
    const rules: AnomalyRule[] = [
      { name: 'BERAT_TIDAK_LAZIM', run: () => this.beratTidakLazim(komunitasId, k.eff.unusualWeightKg, start, end) },
      { name: 'SETORAN_GANDA', run: () => this.setoranGanda(komunitasId, fromDay, toDay, k.eff.duplicateWindowMinutes) },
      { name: 'MENUNGGU_LAMA', run: () => this.menungguLama(komunitasId, k.eff.pendingDays, start, end, now) },
      {
        name: 'KOREKSI_BERULANG',
        run: () => this.koreksiBerulang(komunitasId, k.eff.correctionsPerDeposit, k.eff.correctionsPerRecorder, start, end, now)
      },
      { name: 'SELISIH_KERTAS', run: () => this.selisihKertas(komunitasId, fromDay, toDay, k.eff.paperDiffTolerance) },
      { name: 'PENARIKAN_DITOLAK', run: () => this.penarikanDitolak(komunitasId, start, end) },
      { name: 'SELISIH_PENYELESAIAN', run: () => this.selisihPenyelesaian(komunitasId, start, end) },
      { name: 'KODE_TIDAK_DI_KATALOG', run: () => this.kodeTidakDiKatalog(komunitasId, start, end) }
    ];
    const aturanGagal: AnomalyKind[] = [];
    const found = (
      await Promise.all(
        rules.map(async (r) => {
          try {
            return await r.run();
          } catch (err) {
            aturanGagal.push(r.name);
            console.error(`[anomali] aturan ${r.name} gagal: ${err instanceof Error ? err.message : String(err)}`);
            return [] as Found[];
          }
        })
      )
    ).flat();

    // Penanda tinjauan: satu kueri untuk semua pasangan (kind, refId) yang ditemukan.
    const reviews = found.length
      ? await this.prisma.anomalyReview.findMany({
          where: {
            komunitasId,
            OR: ANOMALY_KINDS.filter((kind) => found.some((f) => f.kind === kind)).map((kind) => ({
              kind,
              refId: { in: found.filter((f) => f.kind === kind).map((f) => f.refId) }
            }))
          },
          include: { reviewedBy: { select: { name: true } } }
        })
      : [];
    const reviewBy = new Map(reviews.map((r) => [`${r.kind}:${r.refId}`, r]));

    const all: AnomalyItem[] = found.map((f) => {
      const r = reviewBy.get(f.id);
      return { ...f, tingkat: ANOMALY_TINGKAT[f.kind], reviewed: r ? reviewedShape(r) : null };
    });
    all.sort((a, b) => (a.occurredAt < b.occurredAt ? 1 : a.occurredAt > b.occurredAt ? -1 : a.id.localeCompare(b.id)));

    const summary = Object.fromEntries(ANOMALY_KINDS.map((kind) => [kind, { total: 0, open: 0, reviewed: 0 }])) as Record<
      AnomalyKind,
      { total: number; open: number; reviewed: number }
    >;
    for (const it of all) {
      const s = summary[it.kind];
      s.total++;
      if (it.reviewed) s.reviewed++;
      else s.open++;
    }

    const summaryTingkat = Object.fromEntries(ANOMALY_TINGKAT_LIST.map((t) => [t, { total: 0, open: 0, reviewed: 0 }])) as Record<
      AnomalyTingkat,
      { total: number; open: number; reviewed: number }
    >;
    for (const it of all) {
      const s = summaryTingkat[it.tingkat];
      s.total++;
      if (it.reviewed) s.reviewed++;
      else s.open++;
    }

    const filtered = all.filter(
      (it) =>
        (!query.kind || it.kind === query.kind) && (statusFilter === 'all' || (statusFilter === 'open' ? !it.reviewed : !!it.reviewed))
    );
    return {
      komunitasId,
      dari: dayIndexToKey(fromDay),
      sampai: dayIndexToKey(toDay),
      thresholds: {
        unusualWeightKg: k.eff.unusualWeightKg,
        pendingDays: k.eff.pendingDays,
        correctionsPerDeposit: k.eff.correctionsPerDeposit,
        correctionsPerRecorder: k.eff.correctionsPerRecorder,
        recorderWindowDays: ANOMALY_RECORDER_WINDOW_DAYS,
        paperDiffTolerance: k.eff.paperDiffTolerance,
        duplicateWindowMinutes: k.eff.duplicateWindowMinutes,
        /** Kunci ambang yang ditimpa Pengurus komunitas ini (selain itu memakai bawaan global Admin). */
        overridden: k.eff.overridden
      },
      summary,
      summaryTingkat,
      diperiksaPada: now.toISOString(),
      aturanGagal: ANOMALY_KINDS.filter((kd) => aturanGagal.includes(kd)),
      totalOpen: all.filter((i) => !i.reviewed).length,
      truncated: filtered.length > ANOMALY_MAX_ITEMS,
      items: filtered.slice(0, ANOMALY_MAX_ITEMS)
    };
  }

  /** Setoran (tidak dihapus, tidak ditolak) di rentang `start..end` menurut tanggal timbang. */
  private depositWhere(komunitasId: string, start: Date, end: Date): Prisma.WasteTransactionWhereInput {
    const window = { gte: start, lte: end };
    return {
      komunitasId,
      deletedAt: null,
      status: { not: 'REJECTED' },
      OR: [{ weighedAt: window }, { weighedAt: null, createdAt: window }]
    };
  }

  /** Peran (di komunitas ini) per userId, satu kueri; dipakai untuk "pencatat {name, role}" pada jejak audit/catatan. */
  private async rolesOf(komunitasId: string, userIds: string[]): Promise<Map<string, string>> {
    const ids = [...new Set(userIds)];
    if (ids.length === 0) return new Map();
    const rows = await this.prisma.komunitasMembership.findMany({
      where: { komunitasId, userId: { in: ids } },
      select: { userId: true, role: true }
    });
    // Peran tertinggi bila ada lebih dari satu baris (PENGURUS > PETUGAS > ANGGOTA).
    const rank: Record<string, number> = { PENGURUS: 3, PETUGAS: 2, ANGGOTA: 1 };
    const out = new Map<string, string>();
    for (const r of rows) if ((rank[r.role] ?? 0) > (rank[out.get(r.userId) ?? ''] ?? 0)) out.set(r.userId, r.role);
    return out;
  }

  private async beratTidakLazim(komunitasId: string, thresholdKg: number, start: Date, end: Date): Promise<Found[]> {
    const txs = await this.prisma.wasteTransaction.findMany({
      where: { ...this.depositWhere(komunitasId, start, end), totalWeightKg: { gt: thresholdKg } },
      select: {
        ...TX_SELECT,
        anggotaMembershipId: true,
        // Baris terberat (kolom `jenis`): nama + sku katalog bila ada.
        lines: {
          select: { qty: true, material: true, catalogItem: { select: { sku: true, name: true } } },
          orderBy: { qty: 'desc' },
          take: 1
        }
      },
      take: ANOMALY_MAX_ITEMS + 1
    });
    // Rata-rata berat setoran VERIFIED per anggota dalam 90 hari sebelum tanggal timbang, tanpa setoran ini. Satu kueri untuk semua.
    const memberIds = [...new Set(txs.map((t) => t.anggotaMembershipId).filter((v): v is string => !!v))];
    let history: {
      id: string;
      anggotaMembershipId: string | null;
      totalWeightKg: Prisma.Decimal;
      weighedAt: Date | null;
      createdAt: Date;
    }[] = [];
    if (memberIds.length > 0) {
      const earliest = Math.min(...txs.map((t) => depositDate(t).getTime())) - ANOMALY_AVG_WINDOW_DAYS * DAY_MS;
      const latest = Math.max(...txs.map((t) => depositDate(t).getTime()));
      history = await this.prisma.wasteTransaction.findMany({
        where: {
          komunitasId,
          deletedAt: null,
          status: 'VERIFIED',
          anggotaMembershipId: { in: memberIds },
          OR: [
            { weighedAt: { gte: new Date(earliest), lte: new Date(latest) } },
            { weighedAt: null, createdAt: { gte: new Date(earliest), lte: new Date(latest) } }
          ]
        },
        select: { id: true, anggotaMembershipId: true, totalWeightKg: true, weighedAt: true, createdAt: true }
      });
    }
    return txs.map((t) => {
      const at = depositDate(t).getTime();
      const acuan = history.filter(
        (h) =>
          h.anggotaMembershipId === t.anggotaMembershipId &&
          h.id !== t.id &&
          depositDate(h).getTime() <= at &&
          depositDate(h).getTime() >= at - ANOMALY_AVG_WINDOW_DAYS * DAY_MS
      );
      const bobot = acuan.map((h) => Number(h.totalWeightKg)).sort((a, b) => a - b);
      /** Persentil 25 dan 75 (interpolasi linear) berat setoran acuan; null bila acuan < 3 setoran. */
      const rentangBiasaKg = bobot.length >= 3 ? { bawah: round2(percentile(bobot, 0.25)), atas: round2(percentile(bobot, 0.75)) } : null;
      const avg = acuan.length > 0 ? round2(acuan.reduce((sum, h) => sum + Number(h.totalWeightKg), 0) / acuan.length) : null;
      const heavy = t.lines[0];
      return {
        id: `BERAT_TIDAK_LAZIM:${t.id}`,
        kind: 'BERAT_TIDAK_LAZIM' as const,
        refType: 'WASTE_TRANSACTION' as const,
        refId: t.id,
        occurredAt: depositDate(t).toISOString(),
        title: {
          ...this.txBase(t),
          thresholdKg,
          rataRataAnggotaKg: avg,
          jumlahSetoranAcuan: acuan.length,
          rentangBiasaKg,
          kelipatan: avg && avg > 0 ? round2(Number(t.totalWeightKg) / avg) : null,
          jenis: heavy ? { sku: heavy.catalogItem?.sku ?? null, name: heavy.catalogItem?.name ?? heavy.material } : null
        }
      };
    });
  }

  /** Anggota sama, hari timbang (WIB) sama, berat dan nilai sama: setoran kedua dst. ditandai (yang pertama dianggap asli). */
  private async setoranGanda(komunitasId: string, fromDay: number, toDay: number, windowMinutes: number | null = null): Promise<Found[]> {
    const txs = await this.prisma.wasteTransaction.findMany({
      where: { ...this.depositWhere(komunitasId, startOfWibDay(fromDay), endOfWibDay(toDay)), anggotaMembershipId: { not: null } },
      select: {
        ...TX_SELECT,
        anggotaMembershipId: true,
        // Baris terberat (kolom `jenis`).
        lines: {
          select: { qty: true, material: true, catalogItem: { select: { sku: true, name: true } } },
          orderBy: { qty: 'desc' },
          take: 1
        }
      },
      orderBy: { createdAt: 'asc' }
    });
    const groups = new Map<string, typeof txs>();
    for (const t of txs) {
      const key = [t.anggotaMembershipId, wibDayIndex(depositDate(t)), t.totalWeightKg.toString(), t.totalValue.toString()].join('|');
      const g = groups.get(key);
      if (g) g.push(t);
      else groups.set(key, [t]);
    }
    const out: Found[] = [];
    for (const g of groups.values()) {
      if (g.length < 2) continue;
      for (const t of g.slice(1)) {
        // Admin A1 (D4): jendela menit opsional dari bawaan global; null = perilaku lama (satu hari WIB).
        if (windowMinutes !== null && t.createdAt.getTime() - g[0].createdAt.getTime() > windowMinutes * 60000) continue;
        out.push({
          id: `SETORAN_GANDA:${t.id}`,
          kind: 'SETORAN_GANDA',
          refType: 'WASTE_TRANSACTION',
          refId: t.id,
          occurredAt: depositDate(t).toISOString(),
          title: {
            ...this.txBase(t),
            duplicateOfId: g[0].id,
            copies: g.length,
            pertama: { id: g[0].id, weighedAt: depositDate(g[0]).toISOString(), createdAt: g[0].createdAt.toISOString() },
            kedua: { id: t.id, weighedAt: depositDate(t).toISOString(), createdAt: t.createdAt.toISOString() },
            jenis: t.lines[0]
              ? { sku: t.lines[0].catalogItem?.sku ?? null, name: t.lines[0].catalogItem?.name ?? t.lines[0].material }
              : null
          }
        });
      }
    }
    return out;
  }

  /** Setoran yang masih menunggu verifikasi lebih dari N hari sejak dicatat (createdAt). */
  private async menungguLama(komunitasId: string, pendingDays: number, start: Date, end: Date, now: Date): Promise<Found[]> {
    const cutoff = new Date(now.getTime() - pendingDays * DAY_MS);
    const txs = await this.prisma.wasteTransaction.findMany({
      where: { komunitasId, deletedAt: null, status: 'SUBMITTED', createdAt: { gte: start, lte: end < cutoff ? end : cutoff } },
      select: TX_SELECT,
      take: ANOMALY_MAX_ITEMS + 1
    });
    return txs.map((t) => ({
      id: `MENUNGGU_LAMA:${t.id}`,
      kind: 'MENUNGGU_LAMA' as const,
      refType: 'WASTE_TRANSACTION' as const,
      refId: t.id,
      occurredAt: t.createdAt.toISOString(),
      title: { ...this.txBase(t), waitingDays: Math.floor((now.getTime() - t.createdAt.getTime()) / DAY_MS), thresholdDays: pendingDays }
    }));
  }

  /**
   * (a) Satu setoran dikoreksi >= N kali dalam rentang (jejak WASTE_TRANSACTION_CORRECTED per setoran).
   * (b) Satu pencatat melakukan >= M koreksi dalam 30 hari yang berakhir di akhir rentang (atau sekarang bila lebih awal);
   *     id stabil per pencatat per bulan jendela berakhir: `recorder:<userId>:<YYYY-MM>`.
   */
  private async koreksiBerulang(
    komunitasId: string,
    perDeposit: number,
    perRecorder: number,
    start: Date,
    end: Date,
    now: Date
  ): Promise<Found[]> {
    const windowEnd = end < now ? end : now;
    const windowStart = new Date(windowEnd.getTime() - ANOMALY_RECORDER_WINDOW_DAYS * DAY_MS);
    const logs = await this.prisma.auditLog.findMany({
      where: {
        komunitasId,
        action: 'WASTE_TRANSACTION_CORRECTED',
        createdAt: { gte: windowStart < start ? windowStart : start, lte: end }
      },
      select: { entityId: true, actorId: true, createdAt: true, actor: { select: { name: true } } },
      orderBy: { createdAt: 'asc' }
    });
    const actorRoles = await this.rolesOf(
      komunitasId,
      logs.map((l) => l.actorId).filter((v): v is string => !!v)
    );

    const out: Found[] = [];

    const byTx = new Map<string, { count: number; last: Date }>();
    for (const l of logs) {
      if (l.createdAt < start) continue;
      const cur = byTx.get(l.entityId);
      byTx.set(l.entityId, { count: (cur?.count ?? 0) + 1, last: l.createdAt });
    }
    const repeatedTx = [...byTx.entries()].filter(([, v]) => v.count >= perDeposit);
    if (repeatedTx.length > 0) {
      const txs = await this.prisma.wasteTransaction.findMany({
        where: { komunitasId, id: { in: repeatedTx.map(([id]) => id) } },
        select: TX_SELECT
      });
      const txById = new Map(txs.map((t) => [t.id, t]));
      for (const [id, v] of repeatedTx) {
        const t = txById.get(id);
        out.push({
          id: `KOREKSI_BERULANG:${id}`,
          kind: 'KOREKSI_BERULANG',
          refType: 'WASTE_TRANSACTION',
          refId: id,
          occurredAt: v.last.toISOString(),
          title: { scope: 'SETORAN', corrections: v.count, threshold: perDeposit, ...(t ? this.txBase(t) : {}) }
        });
      }
    }

    const byActor = new Map<string, { name: string | null; count: number; last: Date }>();
    for (const l of logs) {
      if (!l.actorId || l.createdAt < windowStart || l.createdAt > windowEnd) continue;
      const cur = byActor.get(l.actorId);
      byActor.set(l.actorId, { name: l.actor?.name ?? null, count: (cur?.count ?? 0) + 1, last: l.createdAt });
    }
    const monthKey = windowEnd.toISOString().slice(0, 7);
    for (const [actorId, v] of byActor) {
      if (v.count < perRecorder || v.last < start) continue;
      const refId = `recorder:${actorId}:${monthKey}`;
      out.push({
        id: `KOREKSI_BERULANG:${refId}`,
        kind: 'KOREKSI_BERULANG',
        refType: 'USER',
        refId,
        occurredAt: v.last.toISOString(),
        title: {
          scope: 'PENCATAT',
          recorderName: v.name,
          memberName: null,
          pencatat: { name: v.name, role: actorRoles.get(actorId) ?? null },
          userId: actorId,
          corrections: v.count,
          threshold: perRecorder,
          windowDays: ANOMALY_RECORDER_WINDOW_DAYS
        }
      });
    }
    return out;
  }

  /** Total kertas sesi (diisi staf) berbeda dari total sistem (setoran terverifikasi hari itu) lebih dari toleransi (Rp). */
  private async selisihKertas(komunitasId: string, fromDay: number, toDay: number, tolerance: number): Promise<Found[]> {
    const notes = await this.prisma.weighSessionNote.findMany({
      where: {
        komunitasId,
        sessionDate: { gte: new Date(`${dayIndexToKey(fromDay)}T00:00:00.000Z`), lte: new Date(`${dayIndexToKey(toDay)}T00:00:00.000Z`) }
      },
      include: { updatedBy: { select: { name: true } } }
    });
    if (notes.length === 0) return [];
    const txs = await this.prisma.wasteTransaction.findMany({
      where: {
        komunitasId,
        deletedAt: null,
        status: 'VERIFIED',
        OR: [
          { weighedAt: { gte: startOfWibDay(fromDay), lte: endOfWibDay(toDay) } },
          { weighedAt: null, createdAt: { gte: startOfWibDay(fromDay), lte: endOfWibDay(toDay) } }
        ]
      },
      select: { totalValue: true, weighedAt: true, createdAt: true }
    });
    const systemByDay = new Map<string, number>();
    for (const t of txs) {
      const key = dayIndexToKey(wibDayIndex(depositDate(t)));
      systemByDay.set(key, (systemByDay.get(key) ?? 0) + Number(t.totalValue));
    }
    const noteRoles = await this.rolesOf(
      komunitasId,
      notes.map((n) => n.updatedById)
    );
    const out: Found[] = [];
    for (const n of notes) {
      const date = n.sessionDate.toISOString().slice(0, 10);
      const systemTotal = Math.round(systemByDay.get(date) ?? 0);
      const diff = n.paperTotal - systemTotal;
      if (Math.abs(diff) <= tolerance) continue;
      out.push({
        id: `SELISIH_KERTAS:${date}`,
        kind: 'SELISIH_KERTAS',
        refType: 'WEIGH_SESSION',
        refId: date,
        occurredAt: startOfWibDay(parseWibDay(date, 'Tanggal')).toISOString(),
        title: {
          date,
          weighedAt: startOfWibDay(parseWibDay(date, 'Tanggal')).toISOString(),
          memberName: null,
          paperTotal: n.paperTotal,
          systemTotal,
          difference: diff,
          tolerance,
          updatedByName: n.updatedBy.name,
          pencatat: { name: n.updatedBy.name, role: noteRoles.get(n.updatedById) ?? null }
        }
      });
    }
    return out;
  }

  /** Penarikan/pengajuan pencairan ditolak karena saldo tidak cukup (jejak WITHDRAWAL_INSUFFICIENT_BALANCE dari SavingsService). */
  private async penarikanDitolak(komunitasId: string, start: Date, end: Date): Promise<Found[]> {
    const logs = await this.prisma.auditLog.findMany({
      where: { komunitasId, action: 'WITHDRAWAL_INSUFFICIENT_BALANCE', createdAt: { gte: start, lte: end } },
      select: { id: true, createdAt: true, diff: true, actorId: true, actor: { select: { name: true } } },
      orderBy: { createdAt: 'desc' },
      take: ANOMALY_MAX_ITEMS + 1
    });
    const actorRoles = await this.rolesOf(
      komunitasId,
      logs.map((l) => l.actorId).filter((v): v is string => !!v)
    );
    const diffOf = (d: Prisma.JsonValue): Record<string, unknown> =>
      d && typeof d === 'object' && !Array.isArray(d) ? (d as Record<string, unknown>) : {};
    const membershipIds = [...new Set(logs.map((l) => diffOf(l.diff).membershipId).filter((v): v is string => typeof v === 'string'))];
    const members = membershipIds.length
      ? await this.prisma.komunitasMembership.findMany({
          where: { id: { in: membershipIds } },
          select: { id: true, user: { select: { name: true } } }
        })
      : [];
    const nameById = new Map(members.map((m) => [m.id, m.user.name]));
    return logs.map((l) => {
      const d = diffOf(l.diff);
      return {
        id: `PENARIKAN_DITOLAK:${l.id}`,
        kind: 'PENARIKAN_DITOLAK' as const,
        refType: 'AUDIT_LOG' as const,
        refId: l.id,
        occurredAt: l.createdAt.toISOString(),
        title: {
          memberName: typeof d.membershipId === 'string' ? (nameById.get(d.membershipId) ?? null) : null,
          membershipId: d.membershipId ?? null,
          amount: d.amount ?? null,
          balance: d.balance ?? null,
          source: d.source ?? null,
          weighedAt: l.createdAt.toISOString(),
          // Yang mengajukan/mencatat penarikan (anggota sendiri atau staf).
          pencatat: l.actorId ? { name: l.actor?.name ?? null, role: actorRoles.get(l.actorId) ?? null } : null
        }
      };
    });
  }

  /**
   * Penyelesaian Setoran Bank (CONFIRMED) yang memuat setoran bertanda `flagged`: nominal akhir melenceng dari saran sistem lebih dari
   * FLAG_THRESHOLD (aturan sama dengan cash-settlements.service). Satu item per penyelesaian; refId = id penyelesaian.
   */
  private async selisihPenyelesaian(komunitasId: string, start: Date, end: Date): Promise<Found[]> {
    const rows = await this.prisma.cashSettlement.findMany({
      where: { komunitasId, status: 'CONFIRMED', confirmedAt: { gte: start, lte: end } },
      select: {
        id: true,
        confirmedAt: true,
        createdById: true,
        totalReceived: true,
        destinationName: true,
        items: {
          select: {
            transactionId: true,
            suggestedAmount: true,
            finalAmount: true,
            transaction: {
              select: {
                totalWeightKg: true,
                weighedAt: true,
                createdAt: true,
                anggotaMembership: { select: { user: { select: { name: true } } } }
              }
            }
          }
        }
      },
      orderBy: { confirmedAt: 'desc' },
      take: ANOMALY_MAX_ITEMS + 1
    });
    const creators = await this.prisma.user.findMany({
      where: { id: { in: [...new Set(rows.map((r) => r.createdById))] } },
      select: { id: true, name: true }
    });
    const nameById = new Map(creators.map((u) => [u.id, u.name]));
    const roleById = await this.rolesOf(
      komunitasId,
      rows.map((r) => r.createdById)
    );
    const out: Found[] = [];
    for (const r of rows) {
      const flagged = r.items
        .map((i) => {
          const suggested = Number(i.suggestedAmount);
          const final = Number(i.finalAmount);
          return { i, suggested, final, flagged: Math.abs(final - suggested) > Math.max(suggested, ROUNDING_RP) * FLAG_THRESHOLD };
        })
        .filter((x) => x.flagged);
      if (flagged.length === 0) continue;
      out.push({
        id: `SELISIH_PENYELESAIAN:${r.id}`,
        kind: 'SELISIH_PENYELESAIAN',
        refType: 'CASH_SETTLEMENT',
        refId: r.id,
        occurredAt: r.confirmedAt.toISOString(),
        title: {
          settlementId: r.id,
          memberName: flagged.length === 1 ? (flagged[0].i.transaction.anggotaMembership?.user.name ?? null) : null,
          weighedAt: r.confirmedAt.toISOString(),
          pencatat: { name: nameById.get(r.createdById) ?? null, role: roleById.get(r.createdById) ?? null },
          destinationName: r.destinationName,
          totalReceived: Number(r.totalReceived),
          thresholdPercent: Math.round(FLAG_THRESHOLD * 100),
          flaggedCount: flagged.length,
          itemCount: r.items.length,
          items: flagged.map((x) => ({
            transactionId: x.i.transactionId,
            memberName: x.i.transaction.anggotaMembership?.user.name ?? null,
            weightKg: round2(Number(x.i.transaction.totalWeightKg)),
            weighedAt: depositDate(x.i.transaction).toISOString(),
            suggestedAmount: x.suggested,
            finalAmount: x.final,
            difference: x.final - x.suggested
          }))
        }
      });
    }
    return out;
  }

  /** Setoran (tidak dihapus/ditolak) yang punya baris tanpa catalogItemId (jenis tidak ada di katalog); kolom itu nullable di skema. */
  private async kodeTidakDiKatalog(komunitasId: string, start: Date, end: Date): Promise<Found[]> {
    const txs = await this.prisma.wasteTransaction.findMany({
      where: { ...this.depositWhere(komunitasId, start, end), lines: { some: { catalogItemId: null } } },
      select: { ...TX_SELECT, lines: { where: { catalogItemId: null }, select: { material: true, qty: true, uom: true } } },
      take: ANOMALY_MAX_ITEMS + 1
    });
    // Katalog aktif (komunitas ini + global) diambil sekali untuk mencari jenis terdekat; tanpa N+1.
    const katalog =
      txs.length > 0
        ? await this.prisma.wasteCatalogItem.findMany({
            where: { status: 'ACTIVE', OR: [{ komunitasId }, { komunitasId: null }] },
            select: { id: true, sku: true, name: true }
          })
        : [];
    const katalogToken = katalog.map((c) => ({ c, tokens: tokenize(c.name) }));
    const terdekat = (material: string) => {
      const tokens = tokenize(material);
      let best: { id: string; sku: string; name: string } | null = null;
      let bestScore = 0;
      for (const k of katalogToken) {
        const sc = similarity(tokens, k.tokens, material, k.c.name);
        if (sc > bestScore) {
          bestScore = sc;
          best = k.c;
        }
      }
      return bestScore >= JENIS_TERDEKAT_MIN_SKOR ? best : null;
    };
    return txs.map((t) => ({
      id: `KODE_TIDAK_DI_KATALOG:${t.id}`,
      kind: 'KODE_TIDAK_DI_KATALOG' as const,
      refType: 'WASTE_TRANSACTION' as const,
      refId: t.id,
      occurredAt: depositDate(t).toISOString(),
      title: {
        ...this.txBase(t),
        lines: t.lines.map((l) => ({ material: l.material, qty: Number(l.qty), uom: l.uom, jenisTerdekat: terdekat(l.material) }))
      }
    }));
  }

  /** 404 bila refId bukan milik komunitas ini (setoran, tanggal timbang, audit, penyelesaian, atau pencatat anggota komunitas). */
  private async assertRefInKomunitas(komunitasId: string, kind: AnomalyKind, refId: string): Promise<void> {
    const tidakAda = () => new NotFoundException('Anomali tidak ditemukan di komunitas ini');
    let ok = false;
    if (kind === 'KOREKSI_BERULANG' && refId.startsWith('recorder:')) {
      const userId = refId.split(':')[1];
      ok = !!userId && !!(await this.prisma.komunitasMembership.findFirst({ where: { komunitasId, userId }, select: { id: true } }));
    } else if (kind === 'SELISIH_KERTAS') {
      if (/^\d{4}-\d{2}-\d{2}$/.test(refId)) {
        const d = new Date(`${refId}T00:00:00.000Z`);
        ok =
          !Number.isNaN(d.getTime()) &&
          !!(await this.prisma.weighSessionNote.findFirst({ where: { komunitasId, sessionDate: d }, select: { id: true } }));
      }
    } else if (kind === 'PENARIKAN_DITOLAK') {
      ok = !!(await this.prisma.auditLog.findFirst({
        where: { id: refId, komunitasId, action: 'WITHDRAWAL_INSUFFICIENT_BALANCE' },
        select: { id: true }
      }));
    } else if (kind === 'SELISIH_PENYELESAIAN') {
      ok = !!(await this.prisma.cashSettlement.findFirst({ where: { id: refId, komunitasId }, select: { id: true } }));
    } else {
      ok = !!(await this.prisma.wasteTransaction.findFirst({ where: { id: refId, komunitasId }, select: { id: true } }));
    }
    if (!ok) throw tidakAda();
  }

  /** Tandai satu anomali "sudah ditinjau" atau "diabaikan dengan alasan" (idempoten: menimpa catatan/alasan). */
  async markReviewed(
    komunitasId: string,
    actorId: string,
    input: {
      kind: string;
      refId: string;
      note?: string | null;
      action?: string | null;
      reason?: string | null;
      reasonText?: string | null;
    },
    byAdmin = false
  ) {
    await this.loadKomunitas(komunitasId);
    if (!isKind(input.kind)) throw new BadRequestException(`kind harus salah satu dari: ${ANOMALY_KINDS.join(', ')}`);
    const refId = (input.refId ?? '').trim();
    if (!refId || refId.length > 120) throw new BadRequestException('refId wajib diisi (maksimal 120 karakter)');
    const note = input.note?.trim() || null;
    if (note && note.length > 300) throw new BadRequestException('Catatan maksimal 300 karakter');
    const action = (input.action || 'REVIEWED') as AnomalyAction;
    if (!(ANOMALY_ACTIONS as readonly string[]).includes(action))
      throw new BadRequestException(`action harus salah satu dari: ${ANOMALY_ACTIONS.join(', ')}`);
    let reason: AnomalyReason | null = null;
    let reasonText: string | null = null;
    if (action === 'DISMISSED') {
      if (!input.reason) throw new BadRequestException(ANOMALY_REASON_REQUIRED_MESSAGE);
      if (!(ANOMALY_REASONS as readonly string[]).includes(input.reason)) {
        throw new BadRequestException(`reason harus salah satu dari: ${ANOMALY_REASONS.join(', ')}`);
      }
      reason = input.reason as AnomalyReason;
      if (reason === 'LAINNYA') {
        reasonText = input.reasonText?.trim() || null;
        if (!reasonText) throw new BadRequestException(ANOMALY_REASON_TEXT_REQUIRED_MESSAGE);
        if (reasonText.length > ANOMALY_REASON_TEXT_MAX)
          throw new BadRequestException(`Alasan maksimal ${ANOMALY_REASON_TEXT_MAX} karakter`);
      }
    }
    await this.assertRefInKomunitas(komunitasId, input.kind, refId);
    const saved = await ulangBilaBentrokUnik(() =>
      this.prisma.$transaction(async (tx) => {
        const row = await tx.anomalyReview.upsert({
          where: { komunitasId_kind_refId: { komunitasId, kind: input.kind, refId } },
          create: {
            komunitasId,
            kind: input.kind,
            refId,
            reviewedById: actorId,
            note,
            action,
            reason,
            reasonText,
            reviewedByAdmin: byAdmin
          },
          update: { reviewedById: actorId, reviewedAt: new Date(), note, action, reason, reasonText, reviewedByAdmin: byAdmin },
          include: { reviewedBy: { select: { name: true } } }
        });
        await tx.auditLog.create({
          data: {
            actorId,
            action: action === 'DISMISSED' ? 'ANOMALY_DISMISSED' : 'ANOMALY_REVIEWED',
            entityType: 'AnomalyReview',
            entityId: row.id,
            komunitasId,
            diff: {
              ...(action === 'DISMISSED' ? { kind: input.kind, refId, note, reason, reasonText } : { kind: input.kind, refId, note }),
              ...(byAdmin ? { byAdmin: true } : {})
            }
          }
        });
        return row;
      })
    );
    return {
      id: `${saved.kind}:${saved.refId}`,
      kind: saved.kind,
      refId: saved.refId,
      reviewed: reviewedShape(saved)
    };
  }

  /** Batalkan tanda "sudah ditinjau". 404 bila belum ditandai. */
  async unmarkReviewed(komunitasId: string, actorId: string, input: { kind?: string; refId?: string }, byAdmin = false) {
    if (!isKind(input.kind)) throw new BadRequestException(`kind harus salah satu dari: ${ANOMALY_KINDS.join(', ')}`);
    const refId = (input.refId ?? '').trim();
    if (!refId) throw new BadRequestException('refId wajib diisi');
    const kind = input.kind;
    await this.prisma.$transaction(async (tx) => {
      const existing = await tx.anomalyReview.findUnique({ where: { komunitasId_kind_refId: { komunitasId, kind, refId } } });
      if (!existing) throw new NotFoundException('Anomali ini belum ditandai sudah ditinjau');
      await tx.anomalyReview.delete({ where: { id: existing.id } });
      await tx.auditLog.create({
        data: {
          actorId,
          action: 'ANOMALY_REVIEW_CLEARED',
          entityType: 'AnomalyReview',
          entityId: existing.id,
          komunitasId,
          diff: { kind, refId, ...(byAdmin ? { byAdmin: true } : {}) }
        }
      });
    });
    return { id: `${kind}:${refId}`, reviewed: null };
  }
}

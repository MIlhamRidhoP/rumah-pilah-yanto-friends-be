import { BadRequestException, ConflictException, ForbiddenException, HttpException, Injectable, NotFoundException } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Prisma, WasteFacility as DbWasteFacility } from '@green-community/database';
import type {
  AuthUser,
  KomunitasRole,
  PaginatedData,
  RewardDisplay,
  TransactionStatus,
  WasteFacility,
  WasteTransactionSummary
} from '@green-community/types';
import { PrismaService } from '../prisma/prisma.service';
import { PointsWalletService } from '../points-wallet/points-wallet.service';
import { NotificationsService } from '../notifications/notifications.service';
import { PointRulesService, depositPoints } from '../point-rules/point-rules.service';
import { SavingsService } from '../savings/savings.service';
import { adminReason, isAdminActor, notifyPengurusAdminChange } from '../common/admin-ubah-data';
import { adminRegionScopeFilter, assertAdminRegionForKomunitas } from '../common/super-admin';
import { WasteCatalogService } from '../waste-catalog/waste-catalog.service';
import { buildCatalogValue, VALUE_TOLERANCE_RP, type CatalogValue, type ValueLineInput } from './catalog-value';
import { CreateWasteTransactionDto } from './dto/create-waste-transaction.dto';
import { CreateWasteTransactionLineDto } from './dto/create-waste-transaction-line.dto';
import type { DuplicateCheckDto, DuplicateEntry } from './dto/duplicate-check.dto';
import { QueryWasteTransactionsDto } from './dto/query-waste-transactions.dto';
import { UpdateSelfReportDto } from './dto/update-self-report.dto';
import {
  MSG_HAPUS_POIN_MINUS,
  MSG_HAPUS_SALDO_MINUS,
  MSG_KOREKSI_POIN_MINUS,
  MSG_KOREKSI_SALDO_MINUS,
  MSG_SUDAH_DIBAYAR_HAPUS,
  MSG_SUDAH_DIBAYAR_KOREKSI,
  MSG_SUDAH_DISELESAIKAN
} from './koreksi-pesan';
import { isSelfReportEnabledForKomunitas, SELF_REPORT_DISABLED_MESSAGE } from './self-report.flag';
import { membershipsUntukBaca } from '../common/membership-baca';
import { bolehVerifikasi, hitungPemisahanTugas, labelVerifikasiOleh } from './pemisahan-tugas';
import { wasteTypeText } from './waste-type-label';
import { extraFilters } from './waste-transactions-ringkasan.service';
import { ilikeContains, ilikeEquals } from '../common/teks-like';
import { bandingTeks } from '../common/banding-teks';

/** Selisih jam perangkat yang masih dianggap "sekarang" saat memeriksa tanggal timbang. */
const WEIGHED_AT_FUTURE_TOLERANCE_MS = 10 * 60 * 1000;

/** Batas mundur tanggal timbang: tidak boleh lebih dari 1 tahun ke belakang. */
const WEIGHED_AT_MAX_PAST_YEARS = 1;

/** Default points for a deposit: the komunitas' points share (10% unless set, i.e. 1 poin per Rp 10) of its catalog value. A verifier may override. */

export type PreviewRejection = { reason: 'SALDO_MINUS' | 'POIN_MINUS'; message: string };
export type DeleteBlocker = { code: 'SUDAH_DIBAYAR' | 'SUDAH_DISELESAIKAN'; message: string };
type PreviewSavings = { enabled: boolean; balanceBefore: number | null; balanceAfter: number | null };
type PreviewPointsBalance = { before: number | null; after: number | null };
export type CorrectionPreview = {
  before: { totalWeightKg: number; totalValue: number; points: number };
  after: { totalWeightKg: number; totalValue: number; points: number };
  delta: { totalValue: number; points: number };
  savings: PreviewSavings;
  pointsBalance: PreviewPointsBalance;
  wouldBeRejected: PreviewRejection | null;
  rewardDisplay: RewardDisplay | null;
  /** True bila koreksi sama persis dengan isi setoran saat ini (berat, baris, jenis, tanggal timbang, catatan). */
  tanpaPerubahan: boolean;
};
export type DeletePreview = {
  status: string;
  totalValue: number;
  points: number;
  savings: PreviewSavings;
  pointsBalance: PreviewPointsBalance;
  wouldBeRejected: PreviewRejection | null;
  blockers: DeleteBlocker[];
  rewardDisplay: RewardDisplay | null;
};

type TransactionOwnership = {
  komunitasId: string;
  anggotaMembershipId: string | null;
  selfReported: boolean;
  metadata: Prisma.JsonValue;
};

type TransactionWithNames = {
  id: string;
  komunitasId: string;
  wasteType: string;
  rewardDisplay?: string | null;
  status: string;
  selfReported: boolean;
  totalWeightKg: Prisma.Decimal;
  totalValue: Prisma.Decimal;
  cashPaidAt: Date | null;
  cashPaidAmount: Prisma.Decimal | null;
  weighedAt: Date | null;
  createdAt: Date;
  metadata: Prisma.JsonValue;
  rejectionReason?: string | null;
  deleteReason?: string | null;
  komunitas: { name: string; rewardDisplay: string };
  petugasMembership: { user: { name: string } };
  recordedByMembership?: { role: string; user: { name: string } } | null;
  anggotaMembership: { memberCode?: string | null; user: { id: string; name: string } } | null;
  pointsLedger: { points: number; type: string }[];
  lines: {
    wasteType: string;
    qty: Prisma.Decimal;
    uom: string;
    unitPrice: Prisma.Decimal;
    subtotal: Prisma.Decimal;
    direction: string;
    catalogItem?: { sku: string } | null;
  }[];
};

const TRANSACTION_INCLUDE = {
  komunitas: { select: { name: true as const, rewardDisplay: true as const } },
  petugasMembership: { include: { user: { select: { name: true as const } } } },
  recordedByMembership: { select: { role: true as const, user: { select: { name: true as const } } } },
  anggotaMembership: { include: { user: { select: { id: true as const, name: true as const } } } },
  pointsLedger: { select: { points: true as const, type: true as const } },
  lines: {
    orderBy: { id: 'asc' as const },
    select: {
      wasteType: true as const,
      qty: true as const,
      uom: true as const,
      unitPrice: true as const,
      subtotal: true as const,
      direction: true as const,
      catalogItem: { select: { sku: true as const } }
    }
  }
} satisfies Prisma.WasteTransactionInclude;

/** Admin A3-D3: jendela koreksi setoran oleh Admin global (hari). */
export const ADMIN_CORRECTION_WINDOW_DAYS = 365;

/** B-3: batas keras berat per setoran (kg) dan toleransi selisih total klien vs jumlah baris (kg). */
export const BATAS_BERAT_SETORAN_KG = 5000;
const TOLERANSI_BERAT_KG = 0.01;

/** Bagian isi setoran yang dibandingkan saat kunci idempoten dipakai lagi. */
type KirimanBerkunci = Pick<CreateWasteTransactionDto, 'komunitasId' | 'clientRequestId' | 'lines' | 'notes' | 'weighedAt'> & {
  anggotaMembershipId?: string;
};

const tanggalWib = (d: Date) => d.toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' });

/**
 * Kiriman ulang isinya sama dengan setoran yang tersimpan? Harga tidak dibandingkan (selalu dihitung server) dan tanggal dibandingkan per hari WIB,
 * karena setoran "hari ini" dikirim tanpa tanggal.
 */
function isiKirimanSama(
  existing: {
    anggotaMembershipId: string | null;
    notes: string | null;
    weighedAt: Date | null;
    createdAt: Date;
    lines: { catalogItemId: string | null; material: string; direction: string; qty: Prisma.Decimal | number }[];
  },
  dto: KirimanBerkunci
): boolean {
  if ((dto.anggotaMembershipId ?? null) !== existing.anggotaMembershipId) return false;
  if ((dto.notes ?? '').trim() !== (existing.notes ?? '').trim()) return false;
  if (existing.weighedAt && tanggalWib(existing.weighedAt) !== tanggalWib(dto.weighedAt ? new Date(dto.weighedAt) : existing.createdAt))
    return false;
  const jumlah = (lines: { catalogItemId?: string | null; material: string; direction?: string; qty: Prisma.Decimal | number }[]) => {
    const m = new Map<string, number>();
    for (const l of lines) {
      const k = `${l.catalogItemId ?? l.material}|${l.direction ?? 'OUTPUT'}`;
      m.set(k, (m.get(k) ?? 0) + Number(l.qty));
    }
    return m;
  };
  const lama = jumlah(existing.lines);
  const baru = jumlah(dto.lines);
  return lama.size === baru.size && [...baru].every(([k, v]) => Math.abs((lama.get(k) ?? Number.NaN) - v) < 0.005);
}

@Injectable()
export class WasteTransactionsService {
  constructor(
    private readonly prisma: PrismaService,
    // Dipertahankan untuk kompatibilitas tanda tangan constructor; poin kini ditulis langsung lewat PointsWalletService (No. 91).
    _eventEmitter: EventEmitter2,
    private readonly pointsWallet: PointsWalletService,
    private readonly notifications: NotificationsService,
    private readonly pointRules: PointRulesService,
    // SEMENTARA (K1/K10): penulisan ledger rupiah atomik di $transaction milik service ini, di balik SAVINGS_LEDGER_WRITE.
    private readonly savings: SavingsService,
    private readonly catalog: WasteCatalogService
  ) {}

  // ===================== Ledger rupiah (PR 2, K1/K10; SEMENTARA, di balik SAVINGS_LEDGER_WRITE) =====================

  /** Nilai setoran menurut harga katalog pada waktu `at` (T = weighedAt ?? createdAt). Hanya baris OUTPUT. */
  async computeCatalogValue(lines: ValueLineInput[], at: Date, komunitasId?: string): Promise<CatalogValue> {
    const output = lines.filter((l) => (l.direction ?? 'OUTPUT') === 'OUTPUT');
    const ids = output.map((l) => l.catalogItemId).filter((id): id is string => !!id);
    return buildCatalogValue(output, await this.catalog.priceAtDetailed(ids, at, komunitasId));
  }

  /** 409 berisi rincian per baris bila nilai katalog berbeda (Rp 1 atau lebih) dari nilai tercatat, atau ada baris yang tidak dapat dinilai. */
  private valueConflict(recorded: number, cv: CatalogValue): ConflictException | null {
    const lines = cv.lines;
    const noPrice = lines.filter((l) => l.catalogUnitPrice === null);
    const data = { nilaiTercatat: recorded, nilaiKatalog: cv.total, selisih: cv.total - recorded, baris: lines, barisTanpaHarga: noPrice };
    if (noPrice.length > 0) {
      // Keputusan tim No. 5: beri pesan jelas dalam bahasa Indonesia untuk setiap penyebab agar pengurus tahu langkah perbaikannya.
      const reasonLabels = new Set<string>();
      for (const l of noPrice) {
        if (l.reason === 'TANPA_KATALOG') {
          reasonLabels.add('ada barang yang belum terhubung ke Daftar Harga (perbaiki lewat Koreksi Setoran)');
        } else if (l.reason === 'TANGGAL_SEBELUM_RIWAYAT_HARGA') {
          reasonLabels.add(
            'tanggal timbang lebih lama daripada riwayat harga katalog (perbaiki lewat Koreksi Setoran atau lengkapi harga katalog)'
          );
        } else if (l.reason === 'HARGA_KOSONG') {
          reasonLabels.add('harga barang di Daftar Harga belum ditetapkan (tetapkan harga di menu Harga & Poin dulu)');
        } else if (l.reason === 'SATUAN_BEDA') {
          reasonLabels.add('satuan barang berbeda dengan Daftar Harga (perbaiki lewat Koreksi Setoran)');
        } else {
          reasonLabels.add('barang tidak ditemukan di katalog komunitas ini (perbaiki lewat Koreksi Setoran)');
        }
      }
      return new ConflictException({
        message: `Nilai setoran tidak dapat dihitung dari katalog (${noPrice.length} baris): ${[...reasonLabels].join('; ')}.`,
        data: { kode: 'NILAI_TIDAK_DAPAT_DINILAI', ...data }
      });
    }
    if (Math.abs(cv.total - recorded) >= VALUE_TOLERANCE_RP) {
      return new ConflictException({
        message: `Nilai katalog Rp ${cv.total.toLocaleString('id-ID')} berbeda dari nilai tercatat Rp ${recorded.toLocaleString('id-ID')} (selisih Rp ${(cv.total - recorded).toLocaleString('id-ID')}). Kirim ulang dengan keputusanNilai PAKAI_KATALOG untuk memakai nilai katalog, atau koreksi baris dulu.`,
        data: { kode: 'NILAI_BERBEDA', ...data }
      });
    }
    return null;
  }

  /**
   * Mengunci baris setoran (FOR UPDATE) dan membaca status TERKINI di dalam transaksi. Dipakai verifikasi, koreksi, dan hapus supaya
   * keputusan tidak memakai status basi dari bacaan di luar transaksi (balapan: SETORAN tertinggal pada setoran ditolak/dihapus).
   * Urutan kunci: baris setoran dulu, baru kunci buku tabungan (konsisten di semua pemanggil).
   */
  /** Menulis KOREKSI ledger rupiah; 'Saldo tidak cukup' dari insertLocked diganti pesan khusus (transaksi pemanggil ikut rollback). */
  private async insertKoreksiNoMinus(
    tx: Prisma.TransactionClient,
    input: Parameters<SavingsService['insertLocked']>[1],
    message: string
  ): Promise<void> {
    try {
      await this.savings.insertLocked(tx, input);
    } catch (e) {
      if (e instanceof BadRequestException && e.message === 'Saldo tidak cukup') throw new BadRequestException(message);
      throw e;
    }
  }

  /** Dipanggil di dalam tx setelah poin diturunkan (lock advisory sudah dipegang tx): saldo poin terbaru < 0 membatalkan seluruh transaksi. */
  private async assertPointsNotNegative(tx: Prisma.TransactionClient, membershipId: string, message: string): Promise<void> {
    const latest = await tx.pointsLedgerEntry.findFirst({ where: { membershipId }, orderBy: { createdAt: 'desc' } });
    if (latest && latest.balanceAfter < 0) throw new BadRequestException(message);
  }

  private async lockDepositStatus(tx: Prisma.TransactionClient, id: string): Promise<string | null> {
    const rows = await tx.$queryRaw<
      { status: string }[]
    >`SELECT status::text AS status FROM waste_transactions WHERE id = ${id} AND "deletedAt" IS NULL FOR UPDATE`;
    return rows[0]?.status ?? null;
  }

  /** Keanggotaan yang boleh punya buku tabungan: ANGGOTA yang ACTIVE. Selain itu verifikasi tetap jalan, ledger dilewati dan dicatat di AuditLog. */
  private async ledgerEligibility(membershipId: string): Promise<{ ok: true } | { ok: false; reason: string }> {
    const m = await this.prisma.komunitasMembership.findUnique({ where: { id: membershipId }, select: { role: true, status: true } });
    if (!m) return { ok: false, reason: 'KEANGGOTAAN_TIDAK_ADA' };
    if (m.role !== 'ANGGOTA') return { ok: false, reason: 'BUKAN_ANGGOTA' };
    if (m.status !== 'ACTIVE') return { ok: false, reason: 'TIDAK_AKTIF' };
    return { ok: true };
  }

  /**
   * D06/UP01: berat total setoran (dasar poin dan statistik kg) diturunkan server dari baris: jumlah qty baris OUTPUT bersatuan KG.
   * Baris PCS dan baris INPUT (bahan baku jenis neraca/produksi) tidak dihitung. `totalWeightKg` kiriman klien tidak dipakai.
   * Dibulatkan ke 2 desimal, sama dengan kolom `total_weight_kg`.
   */
  private weightKgOf(lines: { qty: number; uom: string; direction?: string }[]): number {
    const sum = lines.reduce((s, l) => ((l.direction ?? 'OUTPUT') === 'OUTPUT' && l.uom === 'KG' ? s + l.qty : s), 0);
    return Math.round(sum * 100) / 100;
  }

  /**
   * B-3: berat setoran. Jumlah qty baris OUTPUT bersatuan KG harus sama dengan `totalWeightKg` kiriman klien (toleransi 0,01 kg), tidak
   * boleh 0 (tidak ada setoran kosong, dan tanpa bonus keaktifan), dan maksimal BATAS_BERAT_SETORAN_KG per setoran. Berlaku untuk catat
   * langsung, sesi kertas (sumber KERTAS), lapor mandiri (buat dan ubah), dan koreksi.
   */
  private assertBeratSetoran(lines: { qty: number; uom: string; direction?: string }[], clientKg?: number): void {
    // Berat yang disimpan tetap hanya OUTPUT bersatuan KG.
    // Klien boleh mengirim jumlah semua baris atau hanya berat KG-nya; keduanya diterima, selain itu 400.
    const jumlahBaris = Math.round(lines.reduce((sum, l) => sum + l.qty, 0) * 100) / 100;
    const jumlahKg = this.weightKgOf(lines);
    if (
      clientKg !== undefined &&
      Math.abs(clientKg - jumlahBaris) > TOLERANSI_BERAT_KG + 1e-9 &&
      Math.abs(clientKg - jumlahKg) > TOLERANSI_BERAT_KG + 1e-9
    ) {
      throw new BadRequestException(
        `Total berat (${clientKg} kg) tidak sama dengan jumlah berat semua baris (${jumlahBaris} kg). Periksa kembali timbangan.`
      );
    }
    this.assertBatasBerat(this.weightKgOf(lines));
  }

  private assertBatasBerat(kg: number): void {
    if (!(kg > 0)) throw new BadRequestException('Total berat setoran harus lebih dari 0 kg');
    if (kg > BATAS_BERAT_SETORAN_KG) {
      throw new BadRequestException(`Berat setoran maksimal ${BATAS_BERAT_SETORAN_KG.toLocaleString('id-ID')} kg per setoran`);
    }
  }

  /**
   * UY01 (K10a): harga satuan baris OUTPUT yang menunjuk item katalog = harga katalog pada waktu `at` (tanggal timbang), bukan harga kiriman
   * klien. Baris yang tidak dapat dinilai (tanpa katalog, item komunitas lain, satuan beda, harga kosong, sebelum riwayat harga) tetap memakai
   * nilai tercatat seperti sebelumnya; bila ledger rupiah menyala, verifikasi tetap memblokirnya (K10b/K10e).
   */
  private async priceLinesAt<L extends { catalogItemId?: string | null; uom: string; unitPrice: number; direction?: string }>(
    lines: L[],
    at: Date,
    komunitasId: string
  ): Promise<L[]> {
    const ids = lines.filter((l) => (l.direction ?? 'OUTPUT') === 'OUTPUT' && l.catalogItemId).map((l) => l.catalogItemId as string);
    if (ids.length === 0) return lines;
    const prices = await this.catalog.priceAtDetailed(ids, at, komunitasId);
    return lines.map((l) => {
      if ((l.direction ?? 'OUTPUT') !== 'OUTPUT' || !l.catalogItemId) return l;
      const found = prices.get(l.catalogItemId);
      if (!found || found.price === null || (found.uom && found.uom !== l.uom)) return l;
      return { ...l, unitPrice: found.price };
    });
  }

  /** D20 + keputusan tim No. 18: penerima setoran harus keanggotaan ANGGOTA yang ACTIVE di komunitas yang sama. */
  private async assertDepositRecipient(membershipId: string, komunitasId: string): Promise<void> {
    const m = await this.prisma.komunitasMembership.findUnique({
      where: { id: membershipId },
      select: { komunitasId: true, role: true, status: true }
    });
    if (!m) throw new BadRequestException('Anggota penerima setoran tidak ditemukan');
    if (m.komunitasId !== komunitasId) {
      throw new BadRequestException(
        'Anggota ini bukan anggota komunitas ini. Setoran hanya dapat dicatat untuk anggota komunitas sendiri.'
      );
    }
    if (m.role !== 'ANGGOTA') throw new BadRequestException('Setoran hanya bisa dicatat atas nama keanggotaan Anggota');
    if (m.status !== 'ACTIVE') throw new BadRequestException('Keanggotaan anggota ini tidak aktif, setoran tidak bisa dicatat');
  }

  /** Keputusan tim No. 22: komunitas yang dibekukan tidak boleh menerima, memverifikasi, mengoreksi, atau menghapus setoran. */
  private async assertKomunitasNotSuspended(
    komunitasId: string
  ): Promise<{ rewardDisplay: Prisma.WasteTransactionUncheckedCreateInput['rewardDisplay'] }> {
    const k = await this.prisma.komunitas.findUnique({ where: { id: komunitasId }, select: { suspendedAt: true, rewardDisplay: true } });
    if (k?.suspendedAt) {
      throw new ForbiddenException(
        'Komunitas ini sedang ditangguhkan sehingga penerimaan, verifikasi, koreksi, dan penghapusan setoran sementara dihentikan.'
      );
    }
    return { rewardDisplay: k?.rewardDisplay ?? null };
  }

  /** Hari kalender Jakarta (WIB) sebagai bilangan hari sejak epoch, untuk selisih hari yang tidak terpengaruh jam. */
  private jakartaDayNumber(d: Date): number {
    const key = d.toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' });
    const [y, m, day] = key.split('-').map(Number);
    return Math.floor(Date.UTC(y, m - 1, day) / 86_400_000);
  }

  /** Batas staf per komunitas (keputusan pemilik 10 Des 2026). Bawaan kolom: 14 hari mundur, 7 hari koreksi. */
  async staffLimits(komunitasId: string): Promise<{ backdateLimitDays: number; correctionLimitDays: number }> {
    const k = await this.prisma.komunitas.findUnique({
      where: { id: komunitasId },
      select: { backdateLimitDays: true, correctionLimitDays: true }
    });
    return { backdateLimitDays: k?.backdateLimitDays ?? 14, correctionLimitDays: k?.correctionLimitDays ?? 7 };
  }

  /**
   * Aturan Pengurus per komunitas (Pengurus tahap 1, 10 Des 2026). `approvalRequired` hanya benar bila setelan menyala DAN ada >= 2
   * Pengurus aktif (orang berbeda); dengan 1 Pengurus setelan diabaikan supaya komunitas tidak buntu.
   */
  async pengurusRules(komunitasId: string): Promise<{
    limitDays: number;
    needsApproval: boolean;
    canDelete: boolean;
    activePengurusCount: number;
    approvalRequired: boolean;
  }> {
    const k = await this.prisma.komunitas.findUnique({
      where: { id: komunitasId },
      select: { pengurusCorrectionLimitDays: true, pengurusCorrectionNeedsApproval: true, pengurusCanDeleteDeposits: true }
    });
    const needsApproval = k?.pengurusCorrectionNeedsApproval ?? false;
    let activePengurusCount = 0;
    if (needsApproval) {
      const rows = await this.prisma.komunitasMembership.findMany({
        where: { komunitasId, role: 'PENGURUS', status: 'ACTIVE' },
        select: { userId: true },
        distinct: ['userId']
      });
      activePengurusCount = rows.length;
    }
    return {
      limitDays: k?.pengurusCorrectionLimitDays ?? 365,
      needsApproval,
      canDelete: k?.pengurusCanDeleteDeposits ?? true,
      activePengurusCount,
      approvalRequired: needsApproval && activePengurusCount >= 2
    };
  }

  /**
   * Setoran baru (atau tanggal timbang baru lewat koreksi) oleh staf tidak boleh bertanggal timbang lebih lama dari N hari ke belakang
   * (hari kalender Jakarta). Admin A3-D3: Admin global KINI mengikuti batas ini juga (sebelumnya dibebaskan).
   */
  private async assertBackdateLimit(komunitasId: string, weighedAt: Date, user: AuthUser): Promise<void> {
    const { backdateLimitDays } = await this.staffLimits(komunitasId);
    if (this.jakartaDayNumber(new Date()) - this.jakartaDayNumber(weighedAt) > backdateLimitDays) {
      throw new BadRequestException(
        `Tanggal timbang lebih dari ${backdateLimitDays} hari yang lalu. Batas diatur ${user.globalRole ? 'komunitas (Pengaturan)' : 'Pengurus'}.`
      );
    }
  }

  /**
   * Jendela koreksi bagi Petugas: koreksi langsung setoran SUBMITTED dihitung dari tanggal timbang; pengajuan koreksi setoran VERIFIED
   * dihitung dari waktu verifikasi (log status VERIFIED terakhir; cadangan: tanggal timbang). Pengurus dan admin global tidak dibatasi.
   */
  private async assertCorrectionWindow(
    tx: { id: string; komunitasId: string; status: string; weighedAt: Date | null; createdAt: Date },
    user: AuthUser,
    isPengurus: boolean
  ): Promise<void> {
    if (isPengurus && !user.globalRole) return;
    // Admin A3-D3: jendela koreksi Admin global = 365 hari (sama dengan bawaan batas Pengurus); Petugas memakai batas komunitas.
    const correctionLimitDays = user.globalRole
      ? ADMIN_CORRECTION_WINDOW_DAYS
      : (await this.staffLimits(tx.komunitasId)).correctionLimitDays;
    let since = tx.weighedAt ?? tx.createdAt;
    let label = 'tanggal timbang';
    if (tx.status === 'VERIFIED') {
      const logs = await this.prisma.auditLog.findMany({
        where: { entityType: 'WasteTransaction', action: 'WASTE_TRANSACTION_STATUS_CHANGED', entityId: tx.id },
        orderBy: { createdAt: 'desc' },
        select: { createdAt: true, diff: true }
      });
      const verifyLog = logs.find((l) => (l.diff as { to?: unknown } | null)?.to === 'VERIFIED');
      if (verifyLog) {
        since = verifyLog.createdAt;
        label = 'tanggal verifikasi';
      }
    }
    if (this.jakartaDayNumber(new Date()) - this.jakartaDayNumber(since) > correctionLimitDays) {
      throw new BadRequestException(
        `Koreksi hanya dapat dilakukan dalam ${correctionLimitDays} hari sejak ${label}.${user.globalRole ? '' : ' Batas diatur Pengurus.'}`
      );
    }
  }

  /**
   * Deteksi duplikat (peringatan, bukan penolakan): setoran lain atas anggota yang sama, tanggal timbang sama (hari Jakarta),
   * berat total sama (selisih <= 0,01 kg), baris sama (katalog/bahan, satuan, jumlah), dan dicatat dalam 24 jam terakhir.
   * Setoran terhapus dan DITOLAK tidak dihitung. Hanya membaca.
   */
  async duplicateCheck(dto: DuplicateCheckDto, user: AuthUser): Promise<{ duplicates: DuplicateEntry[] }> {
    if (!user.globalRole) {
      const canRecord = user.memberships.some((m) => m.komunitasId === dto.komunitasId && (m.role === 'PETUGAS' || m.role === 'PENGURUS'));
      if (!canRecord) throw new ForbiddenException('Anda bukan petugas atau pencatat komunitas terdaftar di komunitas ini');
    }
    await assertAdminRegionForKomunitas(this.prisma, user, dto.komunitasId);
    if (!dto.anggotaMembershipId) return { duplicates: [] };
    const weighedAt = this.resolveWeighedAt(dto.weighedAt) ?? new Date();
    const dayStart = new Date(`${weighedAt.toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' })}T00:00:00.000+07:00`);
    const dayEnd = new Date(dayStart.getTime() + 86_400_000);
    const since = new Date(Date.now() - 24 * 3_600_000);
    const candidates = await this.prisma.wasteTransaction.findMany({
      where: {
        komunitasId: dto.komunitasId,
        anggotaMembershipId: dto.anggotaMembershipId,
        deletedAt: null,
        status: { in: ['DRAFT', 'SUBMITTED', 'VERIFIED'] },
        createdAt: { gte: since },
        OR: [{ weighedAt: { gte: dayStart, lt: dayEnd } }, { weighedAt: null, createdAt: { gte: dayStart, lt: dayEnd } }]
      },
      include: {
        recordedByMembership: { select: { user: { select: { name: true } } } },
        petugasMembership: { select: { user: { select: { name: true } } } },
        lines: { select: { catalogItemId: true, material: true, uom: true, qty: true, direction: true } }
      },
      orderBy: { createdAt: 'desc' },
      take: 50
    });
    const key = (l: { catalogItemId?: string | null; material: string; uom: string; qty: unknown; direction?: string | null }) =>
      `${l.catalogItemId ?? `m:${l.material.trim().toLowerCase()}`}|${l.uom}|${(Math.round(Number(l.qty) * 1000) / 1000).toFixed(3)}`;
    const outgoing = (dto.lines ?? [])
      .filter((l) => (l.direction ?? 'OUTPUT') === 'OUTPUT')
      .map(key)
      .sort(bandingTeks)
      .join('\n');
    const duplicates = candidates
      .filter((c) => {
        if (Math.abs(Number(c.totalWeightKg) - dto.totalWeightKg) > 0.0100001) return false;
        const existing = c.lines
          .filter((l) => l.direction === 'OUTPUT')
          .map(key)
          .sort()
          .join('\n');
        return existing === outgoing;
      })
      .map((c) => ({
        id: c.id,
        createdAt: c.createdAt.toISOString(),
        // Tanggal timbang untuk teks layar Duplikat terdeteksi (frame 35320: "sudah tercatat tanggal 18 Nov").
        weighedAt: (c.weighedAt ?? c.createdAt).toISOString(),
        status: c.status,
        recordedByName: c.recordedByMembership?.user.name ?? c.petugasMembership.user.name ?? null,
        totalWeightKg: Number(c.totalWeightKg),
        totalValue: Number(c.totalValue)
      }));
    return { duplicates };
  }

  /** Mencatat bahwa staf `user` membuka rincian setoran (untuk chip "Baru"). Gagal tidak mengganggu pembacaan. */
  private async recordView(transactionId: string, userId: string): Promise<void> {
    try {
      await this.prisma.wasteTransactionView.upsert({
        where: { userId_wasteTransactionId: { userId, wasteTransactionId: transactionId } },
        create: { userId, wasteTransactionId: transactionId },
        update: {}
      });
    } catch {
      // Penanda hanya tambahan tampilan.
    }
  }

  async create(dto: CreateWasteTransactionDto, user: AuthUser) {
    if (!user.globalRole) {
      const canRecord = user.memberships.some((m) => m.komunitasId === dto.komunitasId && (m.role === 'PETUGAS' || m.role === 'PENGURUS'));
      if (!canRecord) {
        throw new ForbiddenException('Anda bukan petugas atau pencatat komunitas terdaftar di komunitas ini');
      }
    }
    const replay = await this.replayByClientRequestId(dto);
    if (replay) return replay;
    const { rewardDisplay } = await this.assertKomunitasNotSuspended(dto.komunitasId);
    if (dto.anggotaMembershipId) await this.assertDepositRecipient(dto.anggotaMembershipId, dto.komunitasId);

    // Keputusan tim No. 43: catat keanggotaan pencatat sesuai orang dan peran aktifnya (PENGURUS tetap tercatat
    // sebagai PENGURUS, PETUGAS sebagai PETUGAS), tanpa meminjam identitas petugas pengganti.
    const staffMembershipsHere = user.memberships.filter(
      (m) => m.komunitasId === dto.komunitasId && (m.role === 'PENGURUS' || m.role === 'PETUGAS')
    );
    const preferredRecorder = dto.recordedByMembershipId
      ? staffMembershipsHere.find((m) => m.membershipId === dto.recordedByMembershipId)
      : undefined;
    const recordedByMembershipId =
      preferredRecorder?.membershipId ??
      staffMembershipsHere.find((m) => m.role === 'PETUGAS')?.membershipId ??
      staffMembershipsHere.find((m) => m.role === 'PENGURUS')?.membershipId ??
      null;

    // Pengurus tahap 4 (keputusan pemilik 11 Des No. 6): Pengurus dihitung pencatat. Urutan lama dipertahankan (Petugas pencatat sendiri,
    // lalu Petugas aktif komunitas); bila tidak ada Petugas sama sekali, memakai keanggotaan Pengurus (milik pencatat, atau Pengurus aktif
    // komunitas bila pencatatnya admin). Galat "belum memiliki pencatat" dihapus.
    let petugasMembershipId = user.memberships.find((m) => m.komunitasId === dto.komunitasId && m.role === 'PETUGAS')?.membershipId;
    if (!petugasMembershipId) {
      const anyPetugas = await this.prisma.komunitasMembership.findFirst({
        where: { komunitasId: dto.komunitasId, role: 'PETUGAS', status: 'ACTIVE' },
        orderBy: { joinedAt: 'asc' }
      });
      petugasMembershipId = anyPetugas?.id;
    }
    if (!petugasMembershipId) {
      petugasMembershipId = user.memberships.find((m) => m.komunitasId === dto.komunitasId && m.role === 'PENGURUS')?.membershipId;
    }
    if (!petugasMembershipId) {
      const anyPengurus = await this.prisma.komunitasMembership.findFirst({
        where: { komunitasId: dto.komunitasId, role: 'PENGURUS', status: 'ACTIVE' },
        orderBy: { joinedAt: 'asc' }
      });
      petugasMembershipId = anyPengurus?.id;
    }
    if (!petugasMembershipId) {
      // Komunitas tanpa staf aktif sama sekali (jarang): tetap pakai anggota staf mana pun agar kolom wajib terisi.
      const anyStaff = await this.prisma.komunitasMembership.findFirst({
        where: { komunitasId: dto.komunitasId, role: { in: ['PETUGAS', 'PENGURUS'] } },
        orderBy: { joinedAt: 'asc' }
      });
      if (!anyStaff) {
        throw new BadRequestException('Komunitas ini belum memiliki Pengurus atau Petugas');
      }
      petugasMembershipId = anyStaff.id;
    }

    const weighedAt = this.resolveWeighedAt(dto.weighedAt) ?? new Date();
    await this.assertBackdateLimit(dto.komunitasId, weighedAt, user);
    const {
      lines: resolvedLines,
      primaryWasteType,
      lineWeighings
    } = this.resolveLines({
      ...dto,
      lines: await this.priceLinesAt(dto.lines, weighedAt, dto.komunitasId)
    });
    this.assertBeratSetoran(resolvedLines, dto.totalWeightKg);
    const outputLines = resolvedLines.filter((line) => (line.direction ?? 'OUTPUT') === 'OUTPUT');
    const totalValue = outputLines.reduce((sum, line) => sum + line.qty * line.unitPrice, 0);

    const safeMeta = this.sanitizeUserMetadata(dto.metadata) ?? {};
    let transaction;
    try {
      transaction = await this.prisma.wasteTransaction.create({
        data: {
          komunitasId: dto.komunitasId,
          clientRequestId: dto.clientRequestId ?? null,
          petugasMembershipId,
          recordedByMembershipId,
          anggotaMembershipId: dto.anggotaMembershipId ?? null,
          weighedAt,
          wasteType: primaryWasteType,
          rewardDisplay,
          notes: dto.notes,
          photoUrl: dto.photoUrl,
          totalWeightKg: this.weightKgOf(resolvedLines),
          totalValue,
          // recordedByUserId = who actually keyed this in (petugasMembershipId can be a stand-in when a pengurus/admin records), used to flag self-recorded deposits.
          metadata: {
            ...safeMeta,
            ...(dto.sumber ? { sumber: dto.sumber } : {}),
            recordedByUserId: user.id,
            ...(lineWeighings.length > 0 ? { lineWeighings } : {})
          } as Prisma.InputJsonValue,
          lines: {
            create: resolvedLines.map((line) => ({
              catalogItemId: line.catalogItemId ?? null,
              material: line.material,
              wasteType: line.wasteType,
              direction: line.direction ?? 'OUTPUT',
              qty: line.qty,
              uom: line.uom,
              unitPrice: line.unitPrice,
              subtotal: line.qty * line.unitPrice
            }))
          }
        },
        include: { ...TRANSACTION_INCLUDE, lines: true }
      });
    } catch (error) {
      // Balapan dua permintaan dengan kunci sama: yang kalah membaca dan mengembalikan setoran pemenang.
      const replayAfterRace = await this.replayAfterKeyConflict(error, dto);
      if (replayAfterRace) return replayAfterRace;
      throw error;
    }

    // Staff-recorded deposits skip the queue when the recorder is allowed to verify them (see
    // assertCanVerify): the person who weighed and keyed it in is already the checker. Anything
    // the recorder couldn't verify — a petugas depositing for themselves, a pengurus for
    // themselves — stays SUBMITTED for the other role. Goes through updateStatus so points,
    // notifications and the audit trail are identical to a manual verification.
    if (await this.recorderMayVerify(transaction, user)) {
      try {
        const verified = await this.updateStatus(transaction.id, 'VERIFIED', user);
        return { ...verified, lines: transaction.lines };
      } catch (error) {
        // K10 (SEMENTARA, hanya bila SAVINGS_LEDGER_WRITE menyala): nilai katalog berbeda atau tidak dapat dinilai. Setoran SUDAH tersimpan
        // (menunggu verifikasi): jangan jawab 409 supaya pencatatan tidak diulang dan menggandakan; verifikator memutuskan lewat updateStatus.
        if (error instanceof ConflictException) {
          const nilaiKonflik = (error.getResponse() as { data?: unknown }).data ?? null;
          await this.notifyPendingVerifiers(transaction, user);
          return { ...(await this.pricedSummary(transaction)), pointsAwarded: 0, lines: transaction.lines, nilaiKonflik };
        }
        throw error;
      }
    }
    await this.notifyPendingVerifiers(transaction, user);
    return { ...(await this.pricedSummary(transaction)), pointsAwarded: 0, lines: transaction.lines };
  }

  /**
   * UP15: setoran yang tertinggal SUBMITTED (pencatat tidak boleh memverifikasinya) diberitahukan ke peran yang boleh memverifikasi
   * (aturan sama dengan assertCanVerify): setoran petugas untuk dirinya sendiri -> Pengurus; atas nama Pengurus -> Petugas; lainnya keduanya.
   * Dipanggil setelah setoran tersimpan; kegagalan notifikasi tidak menggagalkan pencatatan.
   */
  private async notifyPendingVerifiers(
    transaction: {
      id: string;
      komunitasId: string;
      anggotaMembershipId: string | null;
      selfReported: boolean;
      metadata: Prisma.JsonValue;
      totalWeightKg: Prisma.Decimal;
      komunitas: { name: string };
      lines: { qty: Prisma.Decimal; uom: string; direction: string }[];
      anggotaMembership: { user: { name: string } } | null;
    },
    user: AuthUser
  ): Promise<void> {
    try {
      const roles: ('PETUGAS' | 'PENGURUS')[] = (await this.isPengurusOnly(transaction))
        ? ['PENGURUS']
        : (await this.isPetugasOnly(transaction))
          ? ['PETUGAS']
          : ['PETUGAS', 'PENGURUS'];
      const verifiers = await this.prisma.komunitasMembership.findMany({
        where: { komunitasId: transaction.komunitasId, role: { in: roles }, status: 'ACTIVE', userId: { not: user.id } },
        select: { userId: true }
      });
      const who = transaction.anggotaMembership?.user.name;
      const body = `${this.depositNoticeLabel(transaction)}${who ? ` atas nama ${who}` : ''} menunggu verifikasi Anda.`;
      for (const userId of new Set(verifiers.map((v) => v.userId))) {
        await this.notifications.notify(userId, 'VERIFICATION', 'Setoran menunggu verifikasi', body, {
          transactionId: transaction.id,
          komunitasId: transaction.komunitasId
        });
      }
    } catch {
      // Notifikasi bersifat tambahan: setoran sudah tersimpan.
    }
  }

  private async recorderMayVerify(
    transaction: { id: string; komunitasId: string; anggotaMembershipId: string | null },
    user: AuthUser
  ): Promise<boolean> {
    try {
      await this.assertCanVerify(
        {
          komunitasId: transaction.komunitasId,
          anggotaMembershipId: transaction.anggotaMembershipId,
          selfReported: false,
          metadata: { recordedByUserId: user.id }
        },
        user,
        'memverifikasi transaksi ini'
      );
      return true;
    } catch (error) {
      if (error instanceof ForbiddenException) return false;
      throw error;
    }
  }

  /**
   * S1 kunci idempoten: bila setoran dengan komunitasId + clientRequestId yang sama sudah ada, kembalikan yang ada (bentuk respons sama
   * dengan create) tanpa menulis apa pun (tanpa poin, ledger, notifikasi). Dipanggil setelah pemeriksaan hak akses pemanggil.
   * Setoran yang sudah dihapus (soft-delete) tetap memakai kunci itu (indeks unik mencakup baris terhapus), jadi dijawab 409
   * agar klien membuat kunci baru, bukan menghidupkan kembali setoran yang sengaja dihapus.
   */
  private async replayByClientRequestId(dto: KirimanBerkunci) {
    if (!dto.clientRequestId) return null;
    const existing = await this.prisma.wasteTransaction.findUnique({
      where: { komunitasId_clientRequestId: { komunitasId: dto.komunitasId, clientRequestId: dto.clientRequestId } },
      include: { ...TRANSACTION_INCLUDE, lines: true }
    });
    if (!existing) return null;
    if (existing.deletedAt) {
      throw new ConflictException(
        'Setoran dengan kunci permintaan ini sudah dihapus. Buat setoran baru dengan kunci permintaan yang baru.'
      );
    }
    if (!isiKirimanSama(existing, dto)) {
      // Isian diubah setelah kiriman pertama ternyata sampai: jangan dijawab "berhasil" karena perubahan itu tidak tersimpan.
      const kg = Number(existing.totalWeightKg);
      throw new ConflictException({
        message: `Setoran ini sudah tercatat sebelumnya: ${kg.toLocaleString('id-ID', { maximumFractionDigits: 2 })} kg. Perubahan isian belum disimpan.`,
        data: { code: 'SETORAN_SUDAH_TERCATAT', transactionId: existing.id, totalWeightKg: kg }
      });
    }
    return { ...(await this.pricedSummary(existing)), lines: existing.lines };
  }

  private async replayAfterKeyConflict(error: unknown, dto: KirimanBerkunci) {
    if (!dto.clientRequestId) return null;
    if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') return null;
    return this.replayByClientRequestId(dto);
  }

  async createSelfReport(dto: CreateWasteTransactionDto, user: AuthUser) {
    // Keputusan tim No. 33 & 58: sakelar Lapor Mandiri diatur per komunitas oleh pengurus (dengan kill-switch env opsional).
    const komunitasFlag = await this.prisma.komunitas.findUnique({
      where: { id: dto.komunitasId },
      select: { selfReportEnabled: true, rewardDisplay: true }
    });
    if (!isSelfReportEnabledForKomunitas(komunitasFlag?.selfReportEnabled ?? true)) {
      throw new ForbiddenException(SELF_REPORT_DISABLED_MESSAGE);
    }
    // Keputusan tim No. 18: setoran mandiri hanya untuk komunitas tempat pengguna terdaftar sebagai ANGGOTA.
    const anggotaMembership = user.memberships.find((m) => m.komunitasId === dto.komunitasId && m.role === 'ANGGOTA');
    if (!anggotaMembership) {
      throw new ForbiddenException(
        'Anda bukan anggota terdaftar di komunitas ini. Setoran mandiri hanya dapat dikirim ke komunitas sendiri.'
      );
    }
    const berkunci = { ...dto, anggotaMembershipId: anggotaMembership.membershipId };
    const replay = await this.replayByClientRequestId(berkunci);
    if (replay) return replay;
    await this.assertKomunitasNotSuspended(dto.komunitasId);

    // Pengurus tahap 4: Pengurus juga pemverifikasi; Petugas didahulukan, Pengurus aktif dipakai bila tidak ada Petugas.
    const anyPetugas =
      (await this.prisma.komunitasMembership.findFirst({ where: { komunitasId: dto.komunitasId, role: 'PETUGAS' } })) ??
      (await this.prisma.komunitasMembership.findFirst({ where: { komunitasId: dto.komunitasId, role: 'PENGURUS', status: 'ACTIVE' } }));
    if (!anyPetugas) {
      throw new BadRequestException('Komunitas ini belum memiliki Pengurus atau Petugas untuk memverifikasi setoran mandiri');
    }

    // Lapor mandiri tidak membawa tanggal timbang: T = createdAt (sekarang).
    const { lines: resolvedLines, primaryWasteType } = this.resolveLines({
      ...dto,
      lines: await this.priceLinesAt(dto.lines, new Date(), dto.komunitasId)
    });
    this.assertBeratSetoran(resolvedLines, dto.totalWeightKg);
    const outputLines = resolvedLines.filter((line) => (line.direction ?? 'OUTPUT') === 'OUTPUT');
    const totalValue = outputLines.reduce((sum, line) => sum + line.qty * line.unitPrice, 0);

    let transaction;
    try {
      transaction = await this.prisma.wasteTransaction.create({
        data: {
          komunitasId: dto.komunitasId,
          clientRequestId: dto.clientRequestId ?? null,
          petugasMembershipId: anyPetugas.id,
          anggotaMembershipId: anggotaMembership.membershipId,
          wasteType: primaryWasteType,
          rewardDisplay: komunitasFlag?.rewardDisplay ?? null,
          selfReported: true,
          notes: dto.notes,
          photoUrl: dto.photoUrl,
          totalWeightKg: this.weightKgOf(resolvedLines),
          totalValue,
          metadata: dto.metadata as Prisma.InputJsonValue,
          lines: {
            create: resolvedLines.map((line) => ({
              catalogItemId: line.catalogItemId ?? null,
              material: line.material,
              wasteType: line.wasteType,
              direction: line.direction ?? 'OUTPUT',
              qty: line.qty,
              uom: line.uom,
              unitPrice: line.unitPrice,
              subtotal: line.qty * line.unitPrice
            }))
          }
        },
        include: { ...TRANSACTION_INCLUDE, lines: true }
      });
    } catch (error) {
      const replayAfterRace = await this.replayAfterKeyConflict(error, berkunci);
      if (replayAfterRace) return replayAfterRace;
      throw error;
    }

    return { ...(await this.pricedSummary(transaction)), pointsAwarded: 0, lines: transaction.lines };
  }

  // Anggota can still edit their own self-report while it awaits verification (status SUBMITTED).
  // Once a pengurus acts on it (VERIFIED/REJECTED), it's locked.
  async updateSelfReport(id: string, dto: UpdateSelfReportDto, user: AuthUser) {
    const transaction = await this.prisma.wasteTransaction.findUnique({ where: { id } });
    if (!transaction || transaction.deletedAt) throw new NotFoundException('Transaksi tidak ditemukan');

    // Keputusan tim No. 33 & 58: saat lapor mandiri mati di komunitasnya, laporan menunggu tidak bisa diedit (batal lewat remove tetap boleh).
    const komunitasFlag = await this.prisma.komunitas.findUnique({
      where: { id: transaction.komunitasId },
      select: { selfReportEnabled: true }
    });
    if (!isSelfReportEnabledForKomunitas(komunitasFlag?.selfReportEnabled ?? true)) {
      throw new ForbiddenException(SELF_REPORT_DISABLED_MESSAGE);
    }

    this.assertOwnPendingSelfReport(transaction, user, 'diedit');
    await this.assertKomunitasNotSuspended(transaction.komunitasId);
    if (!dto.lines || dto.lines.length === 0) {
      throw new BadRequestException('Minimal satu baris sampah wajib diisi');
    }

    const { lines: resolvedLines, primaryWasteType } = this.resolveLines({
      lines: await this.priceLinesAt(dto.lines, transaction.weighedAt ?? transaction.createdAt, transaction.komunitasId)
    });
    this.assertBeratSetoran(resolvedLines, dto.totalWeightKg);
    const outputLines = resolvedLines.filter((line) => (line.direction ?? 'OUTPUT') === 'OUTPUT');
    const totalValue = outputLines.reduce((sum, line) => sum + line.qty * line.unitPrice, 0);

    const updated = await this.prisma.$transaction(async (tx) => {
      await tx.wasteTransactionLine.deleteMany({ where: { transactionId: id } });
      const existingMeta = (transaction.metadata as Prisma.JsonObject | null) ?? {};
      const incomingMeta = this.sanitizeUserMetadata(dto.metadata);
      return tx.wasteTransaction.update({
        where: { id },
        data: {
          notes: dto.notes,
          totalWeightKg: this.weightKgOf(resolvedLines),
          totalValue,
          wasteType: primaryWasteType,
          ...(incomingMeta !== undefined ? { metadata: { ...existingMeta, ...incomingMeta } as Prisma.InputJsonValue } : {}),
          lines: {
            create: resolvedLines.map((line) => ({
              catalogItemId: line.catalogItemId ?? null,
              material: line.material,
              wasteType: line.wasteType,
              direction: line.direction ?? 'OUTPUT',
              qty: line.qty,
              uom: line.uom,
              unitPrice: line.unitPrice,
              subtotal: line.qty * line.unitPrice
            }))
          }
        },
        include: { ...TRANSACTION_INCLUDE, lines: true }
      });
    });

    return { ...(await this.pricedSummary(updated)), pointsAwarded: 0, lines: updated.lines };
  }

  /** Staff corrects a deposit's lines/weight/notes without the delete-and-re-enter dance,
   * keeping an audit trail:
   *  - SUBMITTED: any PENGURUS/PETUGAS of the komunitas (or a global admin), no points involved
   *    yet — same as before.
   *  - VERIFIED: PENGURUS (or global admin) only. The deposit already paid out points on its
   *    old value, so the edit reverses those and re-awards on the corrected value.
   *  - REJECTED/DRAFT: never editable here.
   */
  async correctByStaff(id: string, dto: UpdateSelfReportDto, user: AuthUser, opts: { approved?: boolean; reason?: string } = {}) {
    const prep = await this.prepareCorrection(id, dto, user, opts);
    // Admin A1 (C8): admin global wajib beralasan (5..300), diperiksa SETELAH hak akses/pagar wilayah; non-Admin tidak berubah.
    const adminWhy = adminReason(user, dto.reason ?? opts.reason);
    const {
      transaction,
      wasVerified,
      nextWeighedAt,
      simpleLegacy,
      resolvedLines,
      primaryWasteType,
      totalValue,
      totalWeightKg,
      ledgerValue,
      ledgerOnlyIfExisting
    } = prep;
    const existingMeta = (transaction.metadata as Prisma.JsonObject | null) ?? {};
    const rules = wasVerified && transaction.anggotaMembershipId ? await this.pointRules.get() : null;
    const outputTypes = new Set(resolvedLines.filter((l) => (l.direction ?? 'OUTPUT') === 'OUTPUT').map((l) => l.wasteType));
    // UK09: nama jenis yang ramah di Riwayat Poin (Setoran Plastik), bukan enum mentah.
    const typeLabel = outputTypes.size > 1 ? 'campuran' : wasteTypeText(primaryWasteType);
    const earnDescription = transaction.selfReported ? `Setoran mandiri ${typeLabel} (dikoreksi)` : `Setoran ${typeLabel} (dikoreksi)`;
    const lineKey = (l: {
      catalogItemId?: string | null;
      material: string;
      wasteType: string;
      direction?: string | null;
      qty: unknown;
      uom: string;
      unitPrice: unknown;
    }) => [l.catalogItemId ?? '', l.material, l.wasteType, l.direction ?? 'OUTPUT', Number(l.qty), l.uom, Number(l.unitPrice)].join('|');
    const outcome = await this.prisma.$transaction(async (tx) => {
      if ((await this.lockDepositStatus(tx, id)) !== transaction.status) {
        throw new BadRequestException('Status setoran berubah saat diproses. Muat ulang lalu coba lagi.');
      }
      // Captured before the rewrite below so the audit log can show what changed —
      // correction deletes and recreates every line, so the old rows are otherwise gone.
      const beforeLines = await tx.wasteTransactionLine.findMany({ where: { transactionId: id } });

      // UG01: koreksi yang sama persis dengan isi setoran saat ini (mis. klik ganda "Simpan Koreksi") tidak menulis apa pun. Dibaca
      // SESUDAH kunci baris setoran, jadi permintaan kedua melihat hasil permintaan pertama.
      const current = await tx.wasteTransaction.findUniqueOrThrow({ where: { id }, include: { ...TRANSACTION_INCLUDE, lines: true } });
      const sameLines =
        beforeLines.length === resolvedLines.length &&
        beforeLines.map(lineKey).sort(bandingTeks).join('\n') === resolvedLines.map(lineKey).sort(bandingTeks).join('\n');
      const sameWeighedAt = !nextWeighedAt || (current.weighedAt?.getTime() ?? current.createdAt.getTime()) === nextWeighedAt.getTime();
      if (
        sameLines &&
        sameWeighedAt &&
        current.wasteType === primaryWasteType &&
        Number(current.totalWeightKg) === totalWeightKg &&
        (dto.notes === undefined || dto.notes === current.notes) &&
        dto.metadata === undefined
      ) {
        return { result: current, noop: true };
      }

      // Setoran terverifikasi: poin lama diganti poin baru DI DALAM transaksi yang sama dengan penulisan ulang baris (ADJUST negatif
      // untuk EARN lama, lalu satu EARN baru). Dulu EARN baru ditulis lewat event sesudah commit, sehingga koreksi kedua yang
      // berjalan bersamaan tidak melihatnya dan poin tertulis dua kali (UG01).
      if (wasVerified && transaction.anggotaMembershipId && rules) {
        const replaced = await this.pointsWallet.replaceEarnedPoints(
          id,
          transaction.anggotaMembershipId,
          depositPoints(totalWeightKg, rules),
          earnDescription,
          tx
        );
        // Saldo poin tidak boleh minus: koreksi yang menurunkan poin ditolak (rollback seluruh transaksi) bila saldo jadi < 0.
        if (replaced.pointsAfter < replaced.pointsBefore) {
          await this.assertPointsNotNegative(tx, transaction.anggotaMembershipId, MSG_KOREKSI_POIN_MINUS);
        }
      }
      if (!simpleLegacy) {
        await tx.wasteTransactionLine.deleteMany({ where: { transactionId: id } });
      }
      const incomingMeta = this.sanitizeUserMetadata(dto.metadata) ?? {};
      const result = await tx.wasteTransaction.update({
        where: { id },
        data: {
          notes: dto.notes,
          totalWeightKg,
          totalValue,
          wasteType: primaryWasteType,
          ...(nextWeighedAt ? { weighedAt: nextWeighedAt } : {}),
          metadata: {
            ...existingMeta,
            ...incomingMeta,
            correction: { byUserId: user.id, at: new Date().toISOString() }
          } as Prisma.InputJsonValue,
          ...(!simpleLegacy
            ? {
                lines: {
                  create: resolvedLines.map((line) => ({
                    catalogItemId: line.catalogItemId ?? null,
                    material: line.material,
                    wasteType: line.wasteType,
                    direction: line.direction ?? 'OUTPUT',
                    qty: line.qty,
                    uom: line.uom,
                    unitPrice: line.unitPrice,
                    subtotal: line.qty * line.unitPrice
                  }))
                }
              }
            : {})
        },
        include: { ...TRANSACTION_INCLUDE, lines: true }
      });

      if (ledgerValue !== null && transaction.anggotaMembershipId) {
        // KOREKSI = nilai katalog baru dikurangi jumlah ledger setoran ini (dari ledger, BUKAN dari totalValue lama). Bila SETORAN
        // belum ada (belum di-backfill), tulis SETORAN senilai nilai baru. Saldo tidak boleh menjadi minus akibat koreksi yang menurunkan
        // nilai; koreksi yang menaikkan nilai tetap boleh walau saldo lama sudah minus (data lama dari masa K2).
        await this.savings.lockBook(tx, transaction.anggotaMembershipId);
        const existing = await this.savings.sourceSummary(tx, transaction.anggotaMembershipId, id);
        if (!existing.hasSetoran) {
          if (ledgerValue > 0 && !ledgerOnlyIfExisting) {
            await this.savings.insertLocked(tx, {
              membershipId: transaction.anggotaMembershipId,
              type: 'SETORAN',
              amount: ledgerValue,
              sourceTransactionId: id,
              performedByUserId: user.id,
              occurredAt: transaction.weighedAt ?? transaction.createdAt
            });
          }
        } else if (Math.round((ledgerValue - existing.sum) * 100) !== 0) {
          const koreksiAmount = Math.round((ledgerValue - existing.sum) * 100) / 100;
          await this.insertKoreksiNoMinus(
            tx,
            {
              membershipId: transaction.anggotaMembershipId,
              type: 'KOREKSI',
              amount: koreksiAmount,
              sourceTransactionId: id,
              performedByUserId: user.id,
              // UL07: ringkasan setoran sumber supaya anggota bisa menelusuri baris ini walau setorannya kelak dihapus.
              note: `Koreksi nilai setoran (${this.depositSourceLabel(transaction)}, ${this.formatKg(Number(transaction.totalWeightKg))} menjadi ${this.formatKg(totalWeightKg)})`,
              allowNegativeResult: koreksiAmount >= 0
            },
            MSG_KOREKSI_SALDO_MINUS
          );
        }
      }

      await tx.auditLog.create({
        data: {
          actorId: user.id,
          action: 'WASTE_TRANSACTION_CORRECTED',
          entityType: 'WasteTransaction',
          entityId: id,
          komunitasId: transaction.komunitasId,
          diff: {
            before: {
              totalWeightKg: Number(transaction.totalWeightKg),
              totalValue: Number(transaction.totalValue),
              wasteType: transaction.wasteType,
              notes: transaction.notes,
              weighedAt: (transaction.weighedAt ?? transaction.createdAt).toISOString(),
              lines: beforeLines.map((l) => ({ wasteType: l.wasteType, qty: Number(l.qty) }))
            },
            after: {
              totalWeightKg: Number(result.totalWeightKg),
              totalValue: Number(result.totalValue),
              wasteType: result.wasteType,
              notes: result.notes,
              weighedAt: (result.weighedAt ?? result.createdAt).toISOString(),
              lines: resolvedLines.map((l) => ({ wasteType: l.wasteType, qty: l.qty }))
            },
            ...(isAdminActor(user) ? { reason: adminWhy, byAdmin: true } : {})
          } as Prisma.InputJsonValue
        }
      });

      return { result, noop: false };
    });
    const updated = outcome.result;

    // Koreksi identik (UG01): tidak ada perubahan, tidak ada notifikasi; poin = EARN yang sudah tercatat.
    if (outcome.noop) {
      // Koreksi tanpa perubahan apa pun ditolak 400 (kecuali persetujuan pengajuan, yang tetap idempoten bila diputuskan bersamaan).
      if (!opts.approved) throw new BadRequestException('Tidak ada perubahan pada koreksi ini. Ubah berat atau baris dulu.');
      const summary = await this.pricedSummary(updated);
      return { ...summary, pointsAwarded: wasVerified ? summary.pointsAwarded : 0, lines: updated.lines };
    }

    if (adminWhy) {
      await notifyPengurusAdminChange(
        this.prisma,
        user,
        transaction.komunitasId,
        `koreksi setoran ${this.depositNoticeLabel(updated)}`,
        adminWhy,
        {
          action: 'WASTE_TRANSACTION_CORRECTED',
          transactionId: id
        }
      );
    }
    // Poin setoran terverifikasi sudah diganti di dalam transaksi di atas; di sini hanya notifikasi.
    let pointsAwarded = 0;
    const summary = await this.pricedSummary(updated);
    if (wasVerified && updated.anggotaMembershipId) {
      pointsAwarded = rules ? depositPoints(totalWeightKg, rules) : 0;

      const membership = await this.prisma.komunitasMembership.findUnique({
        where: { id: updated.anggotaMembershipId },
        select: { userId: true }
      });
      if (membership) {
        // UQ07/UZ09/No. 36: yang disesuaikan mengikuti mode setoran itu (cadangan mode komunitas).
        const mode = updated.rewardDisplay ?? updated.komunitas.rewardDisplay;
        const parts: string[] = [];
        if (mode !== 'RUPIAH') parts.push(`poin disesuaikan menjadi ${pointsAwarded.toLocaleString('id-ID')}`);
        if (mode !== 'POINTS') parts.push(`nilai disesuaikan menjadi ${this.formatRupiah(summary.rupiahValue ?? 0)}`);
        if (membership.userId !== user.id)
          void this.notifications
            .notify(
              membership.userId,
              'POINTS',
              'Setoran dikoreksi',
              `${this.depositNoticeLabel(updated)} dikoreksi — ${parts.join(', ')}.`,
              { transactionId: updated.id, komunitasId: updated.komunitasId }
            )
            .catch(() => undefined);
      }
    }

    // Setoran yang masih menunggu (SUBMITTED) juga diberitahukan ke anggota pemilik bila dikoreksi orang lain; tanpa poin/nilai (belum ada).
    if (!wasVerified && updated.anggotaMembershipId) {
      const owner = await this.prisma.komunitasMembership.findUnique({
        where: { id: updated.anggotaMembershipId },
        select: { userId: true }
      });
      if (owner && owner.userId !== user.id) {
        void this.notifications
          .notify(
            owner.userId,
            'TRANSACTION',
            'Setoran dikoreksi',
            `${this.depositNoticeLabel(updated)} dikoreksi oleh petugas/pencatat komunitas sebelum diverifikasi.`,
            { transactionId: updated.id, komunitasId: updated.komunitasId }
          )
          .catch(() => undefined);
      }
    }

    return { ...summary, pointsAwarded, lines: updated.lines };
  }

  /**
   * Bagian murni koreksi (tanpa menulis): hak akses, validasi, penilaian baris, nilai ledger. Dipakai BERSAMA oleh correctByStaff dan
   * pratinjau dampak (previewCorrection) supaya hasil hitung keduanya tidak pernah berbeda.
   */
  private async prepareCorrection(
    id: string,
    dto: UpdateSelfReportDto,
    user: AuthUser,
    opts: { proposal?: boolean; approved?: boolean } = {}
  ) {
    const transaction = await this.prisma.wasteTransaction.findUnique({ where: { id } });
    if (!transaction || transaction.deletedAt) throw new NotFoundException('Transaksi tidak ditemukan');

    const isPengurus = user.memberships.some((m) => m.komunitasId === transaction.komunitasId && m.role === 'PENGURUS');
    const isStaff = isPengurus || user.memberships.some((m) => m.komunitasId === transaction.komunitasId && m.role === 'PETUGAS');
    if (!user.globalRole && !isStaff) {
      throw new ForbiddenException('Hanya petugas atau pencatat komunitas yang dapat mengoreksi transaksi ini');
    }
    await assertAdminRegionForKomunitas(this.prisma, user, transaction.komunitasId);
    const { rewardDisplay: komunitasRewardDisplay } = await this.assertKomunitasNotSuspended(transaction.komunitasId);
    if (!user.globalRole && (await this.isOwnDeposit(transaction, user))) {
      throw new ForbiddenException('Staf tidak dapat mengoreksi setoran atas nama dirinya sendiri');
    }
    if (transaction.status !== 'SUBMITTED' && transaction.status !== 'VERIFIED') {
      throw new BadRequestException('Hanya transaksi yang menunggu atau sudah diverifikasi yang bisa dikoreksi');
    }
    const wasVerified = transaction.status === 'VERIFIED';
    // Koreksi bertingkat (keputusan pemilik 9 Des): setoran VERIFIED hanya langsung oleh Pengurus/admin; Petugas mengajukan koreksi.
    // `proposal` (hanya dari pratinjau pengajuan) melewati syarat Pengurus ini; syarat staf, kepemilikan, dan lainnya tetap berlaku.
    if (wasVerified && !user.globalRole && !isPengurus && !opts.proposal) {
      throw new ForbiddenException(
        'Hanya Pengurus yang dapat mengoreksi langsung setoran yang sudah diverifikasi. Petugas dapat mengajukan koreksi.'
      );
    }

    // Aturan Pengurus per komunitas (Pengurus tahap 1). Admin global tidak dikenai.
    if (isPengurus && !user.globalRole) {
      const rules = await this.pengurusRules(transaction.komunitasId);
      const since = transaction.weighedAt ?? transaction.createdAt;
      if (this.jakartaDayNumber(new Date()) - this.jakartaDayNumber(since) > rules.limitDays) {
        throw new BadRequestException(
          `Koreksi hanya dapat dilakukan dalam ${rules.limitDays} hari sejak tanggal timbang. Batas diatur Pengurus.`
        );
      }
      if (wasVerified && rules.approvalRequired && !opts.proposal && !opts.approved) {
        throw new ForbiddenException(
          'Komunitas ini mewajibkan persetujuan Pengurus lain untuk mengoreksi setoran yang sudah diverifikasi. Ajukan koreksi agar disetujui Pengurus lain.'
        );
      }
    }

    // Keputusan tim No. 27: tanggal timbang boleh dikoreksi selama setoran belum diverifikasi (SUBMITTED).
    let nextWeighedAt: Date | null = null;
    if (dto.weighedAt !== undefined) {
      if (wasVerified) {
        throw new BadRequestException('Tanggal timbang hanya dapat dikoreksi selama setoran belum diverifikasi.');
      }
      nextWeighedAt = this.resolveWeighedAt(dto.weighedAt);
      // Batas hari mundur juga berlaku bagi staf yang memundurkan tanggal timbang lewat koreksi (hanya bila tanggalnya benar-benar berubah).
      if (nextWeighedAt && nextWeighedAt.getTime() !== (transaction.weighedAt ?? transaction.createdAt).getTime()) {
        await this.assertBackdateLimit(transaction.komunitasId, nextWeighedAt, user);
      }
    }
    // Jendela koreksi Petugas (bukan Pengurus/admin): koreksi langsung SUBMITTED dan pengajuan koreksi VERIFIED. Lihat assertCorrectionWindow.
    await this.assertCorrectionWindow(transaction, user, isPengurus);
    const effectiveWeighedAt = nextWeighedAt ?? transaction.weighedAt ?? transaction.createdAt;

    // Keputusan tim No. 85: koreksi sederhana (jenis, berat, tanggal) diizinkan khusus untuk setoran lama tanpa rincian barang.
    const existingLineCount = await this.prisma.wasteTransactionLine.count({ where: { transactionId: id } });
    const hasIncomingLines = Array.isArray(dto.lines) && dto.lines.length > 0;
    if (!hasIncomingLines && existingLineCount > 0) {
      throw new BadRequestException('Setoran dengan rincian barang wajib menyertakan minimal satu baris barang.');
    }
    const simpleLegacy = !hasIncomingLines && existingLineCount === 0;

    let resolvedLines: (CreateWasteTransactionLineDto & { wasteType: DbWasteFacility })[] = [];
    let primaryWasteType: DbWasteFacility = dto.wasteType ?? transaction.wasteType;
    let totalValue = Number(transaction.totalValue);
    if (!simpleLegacy) {
      // UY01 + No. 27: koreksi dinilai dengan harga katalog pada tanggal timbang efektif (tanggal baru bila diubah saat SUBMITTED, atau asli).
      const resolved = this.resolveLines({
        lines: await this.priceLinesAt(dto.lines!, effectiveWeighedAt, transaction.komunitasId)
      });
      resolvedLines = resolved.lines;
      primaryWasteType = resolved.primaryWasteType;
      this.assertBeratSetoran(resolvedLines, dto.totalWeightKg);
      const outputLines = resolvedLines.filter((line) => (line.direction ?? 'OUTPUT') === 'OUTPUT');
      totalValue = outputLines.reduce((sum, line) => sum + line.qty * line.unitPrice, 0);
    }
    if (transaction.cashPaidAt) {
      throw new BadRequestException(MSG_SUDAH_DIBAYAR_KOREKSI);
    }
    await this.assertNotSettled(id);

    // Ledger rupiah (K10, SEMENTARA): koreksi setoran VERIFIED memakai nilai katalog pada T ASLI setoran (bukan waktu koreksi).
    // Konflik 409 sama dengan verifikasi; PAKAI_KATALOG menyelaraskan harga satuan dan totalValue baris baru.
    let ledgerValue: number | null = null;
    // Keanggotaan yang tidak lagi memenuhi syarat (mis. INACTIVE) tetap mendapat KOREKSI bila SETORAN-nya sudah ada di ledger,
    // tetapi tidak dibuatkan SETORAN baru dan tidak diblokir konflik 409.
    let ledgerOnlyIfExisting = false;
    if (!simpleLegacy && wasVerified && this.savings.isWriteEnabled() && transaction.anggotaMembershipId) {
      const eligibility = await this.ledgerEligibility(transaction.anggotaMembershipId);
      const at = transaction.weighedAt ?? transaction.createdAt;
      const cv = await this.computeCatalogValue(
        resolvedLines.map((l) => ({
          catalogItemId: l.catalogItemId ?? null,
          material: l.material,
          direction: l.direction ?? 'OUTPUT',
          qty: l.qty,
          uom: l.uom,
          unitPrice: l.unitPrice
        })),
        at,
        transaction.komunitasId
      );
      if (eligibility.ok) {
        const conflict = this.valueConflict(totalValue, cv);
        if (conflict && !(dto.keputusanNilai === 'PAKAI_KATALOG' && cv.unresolvedCount === 0)) throw conflict;
        if (conflict) {
          // cv.lines mengikuti urutan baris OUTPUT di resolvedLines.
          let outputIndex = 0;
          resolvedLines = resolvedLines.map((l) => {
            if ((l.direction ?? 'OUTPUT') !== 'OUTPUT') return l;
            const catalogPrice = cv.lines[outputIndex++]?.catalogUnitPrice;
            return catalogPrice != null ? { ...l, unitPrice: catalogPrice } : l;
          });
          totalValue = cv.total;
        }
        ledgerValue = cv.total;
      } else if (cv.unresolvedCount === 0) {
        ledgerValue = cv.total;
        ledgerOnlyIfExisting = true;
      }
    }

    if (simpleLegacy) this.assertBatasBerat(dto.totalWeightKg);
    const totalWeightKg = simpleLegacy ? Math.round(dto.totalWeightKg * 100) / 100 : this.weightKgOf(resolvedLines);

    return {
      transaction,
      isPengurus,
      wasVerified,
      nextWeighedAt,
      simpleLegacy,
      resolvedLines,
      primaryWasteType,
      totalValue,
      totalWeightKg,
      ledgerValue,
      ledgerOnlyIfExisting,
      komunitasRewardDisplay
    };
  }

  /**
   * Two very different actors share this route:
   *  - an anggota withdrawing their own self-report by mistake, before it's been verified/rejected
   *    (no points involved yet, so a plain delete is safe); or
   *  - a pengurus/petugas/global admin hard-deleting a transaction after the fact — including an
   *    already VERIFIED one that already paid out points, which must be reversed first (see
   *    PointsWalletService.reverseEarnedPoints) so the anggota's balance stays correct.
   */
  async remove(id: string, user: AuthUser, rawReason?: string) {
    let deleteReason = rawReason?.trim() ? rawReason.trim().slice(0, 300) : null;
    const transaction = await this.prisma.wasteTransaction.findUnique({ where: { id }, include: TRANSACTION_INCLUDE });
    if (!transaction || transaction.deletedAt) throw new NotFoundException('Transaksi tidak ditemukan');

    const ownsReport = user.memberships.some((m) => m.membershipId === transaction.anggotaMembershipId);
    if (transaction.selfReported && transaction.status === 'SUBMITTED' && ownsReport) {
      // Syarat status diperiksa ATOMIK di penghapusan lunak (No. 39): verifikasi bersamaan tidak boleh kehilangan baris yang sudah bernilai.
      const { count } = await this.prisma.wasteTransaction.updateMany({
        where: { id, status: 'SUBMITTED', selfReported: true, deletedAt: null },
        data: { deletedAt: new Date(), deleteReason }
      });
      if (count === 0) throw new BadRequestException('Status setoran berubah saat diproses. Muat ulang lalu coba lagi.');
      return { id };
    }

    await this.assertStaffCanRemove(transaction, user);
    // Admin A1 (C8): admin global wajib beralasan (5..300), diperiksa setelah hak akses/pagar wilayah; non-Admin tidak berubah.
    if (isAdminActor(user)) deleteReason = adminReason(user, rawReason);
    if (transaction.cashPaidAt) {
      throw new BadRequestException(MSG_SUDAH_DIBAYAR_HAPUS);
    }
    await this.assertNotSettled(id);

    await this.prisma.$transaction(async (tx) => {
      const currentStatus = await this.lockDepositStatus(tx, id);
      if (currentStatus === null) throw new NotFoundException('Transaksi tidak ditemukan');
      if (currentStatus !== transaction.status) {
        throw new BadRequestException('Status setoran berubah saat diproses. Muat ulang lalu coba lagi.');
      }
      if (transaction.anggotaMembershipId) {
        const reversed = await this.pointsWallet.reverseEarnedPoints(
          id,
          transaction.anggotaMembershipId,
          // UK09: tanpa ID mentah dan tanpa menyebut pengurus bila yang menghapus Petugas.
          `Koreksi: setoran ${wasteTypeText(transaction.wasteType)} dihapus oleh ${user.globalRole ? 'admin' : 'petugas/pencatat komunitas'}`,
          tx
        );
        // Saldo poin tidak boleh minus: penghapusan ditolak (rollback seluruh transaksi) bila pembalikan poin membuat saldo < 0.
        if (reversed.pointsReversed > 0) {
          await this.assertPointsNotNegative(tx, transaction.anggotaMembershipId, MSG_HAPUS_POIN_MINUS);
        }
      }
      if (transaction.status === 'VERIFIED' && transaction.anggotaMembershipId && this.savings.isWriteEnabled()) {
        // Membalik nilai di ledger dengan KOREKSI senilai minus jumlah baris setoran ini; riwayat tidak dihapus. Saldo tidak boleh menjadi minus.
        await this.savings.lockBook(tx, transaction.anggotaMembershipId);
        const existing = await this.savings.sourceSummary(tx, transaction.anggotaMembershipId, id);
        if (existing.hasSetoran && existing.sum !== 0) {
          await this.insertKoreksiNoMinus(
            tx,
            {
              membershipId: transaction.anggotaMembershipId,
              type: 'KOREKSI',
              amount: -existing.sum,
              sourceTransactionId: id,
              performedByUserId: user.id,
              // UL07: baris setoran dihapus fisik, jadi tanggal timbang dan berat disimpan di catatan KOREKSI (ledger tetap append-only).
              note: `Setoran dihapus (${this.depositSourceLabel(transaction)}, ${this.formatKg(Number(transaction.totalWeightKg))})`,
              allowNegativeResult: -existing.sum >= 0
            },
            MSG_HAPUS_SALDO_MINUS
          );
        }
      }
      await tx.auditLog.create({
        data: {
          actorId: user.id,
          action: 'WASTE_TRANSACTION_DELETED',
          entityType: 'WasteTransaction',
          entityId: id,
          komunitasId: transaction.komunitasId,
          diff: {
            status: transaction.status,
            totalWeightKg: Number(transaction.totalWeightKg),
            totalValue: Number(transaction.totalValue),
            wasteType: transaction.wasteType,
            selfReported: transaction.selfReported,
            reason: deleteReason,
            ...(isAdminActor(user) ? { byAdmin: true } : {})
          } as Prisma.InputJsonValue
        }
      });
      // Keputusan tim No. 39: simpan setoran dengan tanda dihapus (soft-delete), tidak dihapus permanen.
      await tx.wasteTransaction.update({ where: { id }, data: { deletedAt: new Date(), deleteReason } });
    });

    if (isAdminActor(user) && deleteReason) {
      await notifyPengurusAdminChange(
        this.prisma,
        user,
        transaction.komunitasId,
        `penghapusan setoran ${this.depositNoticeLabel(transaction)}`,
        deleteReason,
        {
          action: 'WASTE_TRANSACTION_DELETED',
          transactionId: id
        }
      );
    }
    // UQ07/UZ09: penghapusan oleh staf/admin diberitahukan ke anggota (setelah commit), supaya notifikasi "diverifikasi" lama tidak menyesatkan.
    if (transaction.anggotaMembershipId) {
      const membership = await this.prisma.komunitasMembership.findUnique({
        where: { id: transaction.anggotaMembershipId },
        select: { userId: true }
      });
      if (membership && membership.userId !== user.id) {
        const mode = transaction.rewardDisplay ?? transaction.komunitas.rewardDisplay;
        const cancelled = mode === 'RUPIAH' ? 'Nilai setoran ini' : mode === 'POINTS' ? 'Poin setoran ini' : 'Poin dan nilai setoran ini';
        void this.notifications
          .notify(
            membership.userId,
            'TRANSACTION',
            'Setoran dihapus',
            (transaction.status === 'VERIFIED'
              ? `${this.depositNoticeLabel(transaction)} (${this.depositSourceLabel(transaction)}) dihapus oleh petugas/pencatat komunitas. ${cancelled} dibatalkan.`
              : `${this.depositNoticeLabel(transaction)} (${this.depositSourceLabel(transaction)}) dihapus oleh petugas/pencatat komunitas sebelum diverifikasi.`) +
              (deleteReason ? ` Alasan: ${deleteReason}` : ''),
            { transactionId: transaction.id, komunitasId: transaction.komunitasId }
          )
          .catch(() => undefined);
      }
    }

    return { id };
  }

  // ===================== Pratinjau dampak koreksi/hapus (HANYA MEMBACA) =====================

  /** Saldo poin terkini keanggotaan (baris terakhir buku poin), tanpa lock dan tanpa menulis. */
  private async readPointsBalance(membershipId: string): Promise<number> {
    const latest = await this.prisma.pointsLedgerEntry.findFirst({ where: { membershipId }, orderBy: { createdAt: 'desc' } });
    return latest?.balanceAfter ?? 0;
  }

  private async earnedPointsOf(transactionId: string): Promise<number> {
    const rows = await this.prisma.pointsLedgerEntry.findMany({ where: { transactionId, type: 'EARN' }, select: { points: true } });
    return rows.reduce((sum, e) => sum + e.points, 0);
  }

  /**
   * Pratinjau koreksi: hak akses, validasi, dan nilai baru memakai prepareCorrection yang SAMA dengan correctByStaff, tanpa menulis apa pun.
   * Dampak ledger/poin hanya ada untuk setoran VERIFIED yang punya anggota; untuk SUBMITTED poin = 0 dan saldo = null (belum ada ledger).
   */
  async previewCorrection(
    id: string,
    dto: UpdateSelfReportDto,
    user: AuthUser,
    opts: { proposal?: boolean } = {}
  ): Promise<CorrectionPreview> {
    const prep = await this.prepareCorrection(id, dto, user, opts);
    const { transaction, wasVerified, totalValue, totalWeightKg, ledgerValue, ledgerOnlyIfExisting, komunitasRewardDisplay } = prep;
    const barisSaatIni = await this.prisma.wasteTransactionLine.findMany({ where: { transactionId: id } });
    const kunciBaris = (l: {
      catalogItemId?: string | null;
      material: string;
      wasteType: string;
      direction?: string | null;
      qty: unknown;
      uom: string;
      unitPrice: unknown;
    }) => [l.catalogItemId ?? '', l.material, l.wasteType, l.direction ?? 'OUTPUT', Number(l.qty), l.uom, Number(l.unitPrice)].join('|');
    const tanpaPerubahan =
      barisSaatIni.length === prep.resolvedLines.length &&
      barisSaatIni.map(kunciBaris).sort(bandingTeks).join('\n') === prep.resolvedLines.map(kunciBaris).sort(bandingTeks).join('\n') &&
      (!prep.nextWeighedAt || (transaction.weighedAt ?? transaction.createdAt).getTime() === prep.nextWeighedAt.getTime()) &&
      transaction.wasteType === prep.primaryWasteType &&
      Number(transaction.totalWeightKg) === totalWeightKg &&
      (dto.notes === undefined || dto.notes === transaction.notes) &&
      dto.metadata === undefined;
    const membershipId = transaction.anggotaMembershipId;
    const savingsEnabled = this.savings.isWriteEnabled();
    const impact = wasVerified && !!membershipId;

    let pointsBefore = 0;
    let pointsAfter = 0;
    let pointsBalance: CorrectionPreview['pointsBalance'] = { before: null, after: null };
    let rejected: PreviewRejection | null = null;
    if (impact && membershipId) {
      const rules = await this.pointRules.get();
      pointsBefore = await this.earnedPointsOf(id);
      pointsAfter = depositPoints(totalWeightKg, rules);
      const balance = await this.readPointsBalance(membershipId);
      const balanceAfter = pointsBefore === pointsAfter ? balance : balance - pointsBefore + pointsAfter;
      pointsBalance = { before: balance, after: balanceAfter };
      if (pointsAfter < pointsBefore && balanceAfter < 0) rejected = { reason: 'POIN_MINUS', message: MSG_KOREKSI_POIN_MINUS };
    }

    let savings: CorrectionPreview['savings'] = { enabled: savingsEnabled, balanceBefore: null, balanceAfter: null };
    if (impact && membershipId && savingsEnabled) {
      const balance = (await this.savings.getBalance(membershipId)).balance;
      let delta = 0;
      if (ledgerValue !== null) {
        const existing = await this.savings.sourceSummary(this.prisma, membershipId, id);
        if (!existing.hasSetoran) {
          if (ledgerValue > 0 && !ledgerOnlyIfExisting) delta = ledgerValue;
        } else if (Math.round((ledgerValue - existing.sum) * 100) !== 0) {
          delta = Math.round((ledgerValue - existing.sum) * 100) / 100;
        }
      }
      const balanceAfter = Math.round((balance + delta) * 100) / 100;
      savings = { enabled: true, balanceBefore: balance, balanceAfter };
      // Sama dengan insertKoreksiNoMinus: hanya koreksi yang menurunkan nilai (delta < 0) yang ditolak bila saldo jadi minus.
      if (!rejected && delta < 0 && balanceAfter < 0) rejected = { reason: 'SALDO_MINUS', message: MSG_KOREKSI_SALDO_MINUS };
    }

    const beforeValue = Number(transaction.totalValue);
    return {
      before: { totalWeightKg: Number(transaction.totalWeightKg), totalValue: beforeValue, points: pointsBefore },
      after: { totalWeightKg, totalValue, points: pointsAfter },
      delta: { totalValue: Math.round((totalValue - beforeValue) * 100) / 100, points: pointsAfter - pointsBefore },
      savings,
      pointsBalance,
      wouldBeRejected: rejected,
      rewardDisplay: (transaction.rewardDisplay ?? komunitasRewardDisplay ?? null) as RewardDisplay | null,
      tanpaPerubahan
    };
  }

  /** Pratinjau hapus: hak akses sama dengan remove (staf/admin, atau anggota membatalkan laporan sendiri), tanpa menulis. */
  async previewDelete(id: string, user: AuthUser): Promise<DeletePreview> {
    const transaction = await this.prisma.wasteTransaction.findUnique({ where: { id }, include: TRANSACTION_INCLUDE });
    if (!transaction || transaction.deletedAt) throw new NotFoundException('Transaksi tidak ditemukan');
    const totalValue = Number(transaction.totalValue);
    const rewardDisplay = (transaction.rewardDisplay ?? transaction.komunitas.rewardDisplay ?? null) as RewardDisplay | null;
    const empty = { enabled: this.savings.isWriteEnabled(), balanceBefore: null, balanceAfter: null };

    const ownsReport = user.memberships.some((m) => m.membershipId === transaction.anggotaMembershipId);
    if (transaction.selfReported && transaction.status === 'SUBMITTED' && ownsReport) {
      return {
        status: transaction.status,
        totalValue,
        points: 0,
        savings: empty,
        pointsBalance: { before: null, after: null },
        wouldBeRejected: null,
        blockers: [],
        rewardDisplay
      };
    }

    await this.assertStaffCanRemove(transaction, user);
    const blockers: DeleteBlocker[] = [];
    if (transaction.cashPaidAt) blockers.push({ code: 'SUDAH_DIBAYAR', message: MSG_SUDAH_DIBAYAR_HAPUS });
    const settled = await this.prisma.cashSettlementItem.findFirst({
      where: { transactionId: id, settlement: { status: 'CONFIRMED' } },
      select: { id: true }
    });
    if (settled) blockers.push({ code: 'SUDAH_DISELESAIKAN', message: MSG_SUDAH_DISELESAIKAN });

    const membershipId = transaction.anggotaMembershipId;
    let points = 0;
    let pointsBalance: DeletePreview['pointsBalance'] = { before: null, after: null };
    let savings: DeletePreview['savings'] = empty;
    let rejected: PreviewRejection | null = null;
    if (membershipId) {
      points = await this.earnedPointsOf(id);
      const balance = await this.readPointsBalance(membershipId);
      const balanceAfter = points > 0 ? balance - points : balance;
      pointsBalance = { before: balance, after: balanceAfter };
      if (points > 0 && balanceAfter < 0) rejected = { reason: 'POIN_MINUS', message: MSG_HAPUS_POIN_MINUS };

      if (transaction.status === 'VERIFIED' && this.savings.isWriteEnabled()) {
        const saldo = (await this.savings.getBalance(membershipId)).balance;
        const existing = await this.savings.sourceSummary(this.prisma, membershipId, id);
        const delta = existing.hasSetoran && existing.sum !== 0 ? -existing.sum : 0;
        const after = Math.round((saldo + delta) * 100) / 100;
        savings = { enabled: true, balanceBefore: saldo, balanceAfter: after };
        if (!rejected && delta < 0 && after < 0) rejected = { reason: 'SALDO_MINUS', message: MSG_HAPUS_SALDO_MINUS };
      }
    }
    return { status: transaction.status, totalValue, points, savings, pointsBalance, wouldBeRejected: rejected, blockers, rewardDisplay };
  }

  /** Hak akses hapus oleh staf/admin (jalur selain anggota membatalkan laporan sendiri). Dipakai remove dan pratinjau hapus. */
  private async assertStaffCanRemove(
    transaction: { komunitasId: string; status: string; anggotaMembershipId: string | null },
    user: AuthUser
  ): Promise<void> {
    const isPengurus = user.memberships.some((m) => m.komunitasId === transaction.komunitasId && m.role === 'PENGURUS');
    const isPengurusOrPetugas =
      isPengurus || user.memberships.some((m) => m.komunitasId === transaction.komunitasId && m.role === 'PETUGAS');
    if (!user.globalRole && !isPengurusOrPetugas) {
      throw new ForbiddenException('Hanya petugas, pencatat komunitas, atau admin yang dapat menghapus transaksi ini');
    }
    await assertAdminRegionForKomunitas(this.prisma, user, transaction.komunitasId);
    await this.assertKomunitasNotSuspended(transaction.komunitasId);
    if (!user.globalRole && (await this.isOwnDeposit(transaction, user))) {
      throw new ForbiddenException('Staf tidak dapat menghapus setoran atas nama dirinya sendiri');
    }
    if (transaction.status === 'VERIFIED' && !user.globalRole && !isPengurus) {
      throw new ForbiddenException('Hanya pengurus komunitas atau admin yang dapat menghapus setoran yang sudah diverifikasi');
    }
    if (isPengurus && !user.globalRole && !(await this.pengurusRules(transaction.komunitasId)).canDelete) {
      throw new ForbiddenException('Komunitas ini tidak mengizinkan Pengurus menghapus setoran. Aturan ini diatur di setelan komunitas.');
    }
  }

  private assertOwnPendingSelfReport(
    transaction: { komunitasId: string; anggotaMembershipId: string | null; selfReported: boolean; status: string },
    user: AuthUser,
    action: string
  ) {
    if (!transaction.selfReported) {
      throw new ForbiddenException('Transaksi ini bukan laporan setoran mandiri');
    }
    // The anggota's membership lives at their home komunitas, which can differ from
    // transaction.komunitasId (the komunitas where the deposit was physically made).
    const ownsReport = user.memberships.some((m) => m.membershipId === transaction.anggotaMembershipId);
    if (!ownsReport) {
      throw new ForbiddenException('Anda hanya bisa mengubah laporan setoran mandiri milik sendiri');
    }
    if (transaction.status !== 'SUBMITTED') {
      throw new BadRequestException(`Laporan ini sudah diverifikasi/ditolak dan tidak bisa ${action}`);
    }
  }

  async findMany(query: QueryWasteTransactionsDto, user: AuthUser): Promise<PaginatedData<WasteTransactionSummary>> {
    const page = query.page ?? 1;
    const pageSize = query.pageSize ?? query.limit ?? 20;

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

    let where: Prisma.WasteTransactionWhereInput;

    if (query.komunitasId) {
      const bacaMemberships = membershipsUntukBaca(user);
      const hasAccess = !!user.globalRole || bacaMemberships.some((m) => m.komunitasId === query.komunitasId);
      if (!hasAccess) {
        throw new ForbiddenException('Anda tidak memiliki akses ke komunitas ini');
      }
      await assertAdminRegionForKomunitas(this.prisma, user, query.komunitasId);

      const membershipsHere = bacaMemberships.filter((m) => m.komunitasId === query.komunitasId);
      const isAnggotaOnly = !user.globalRole && membershipsHere.length > 0 && membershipsHere.every((m) => m.role === 'ANGGOTA');
      const ownMembershipId = membershipsHere[0]?.membershipId;

      where = {
        deletedAt: null,
        komunitasId: query.komunitasId,
        ...(query.wasteType ? { lines: { some: { wasteType: query.wasteType, direction: 'OUTPUT' } } } : {}),
        ...(query.status ? { status: query.status } : {}),
        anggotaMembershipId: isAnggotaOnly ? ownMembershipId : query.anggotaMembershipId,
        ...dateFilter,
        ...searchFilter,
        ...extraFilters(query)
      };
    } else {
      // No komunitasId: only allowed when looking up one's own deposit history across every
      // komunitas (e.g. after depositing at a komunitas other than home) — a member can deposit
      // at any komunitas, so their history isn't confined to a single komunitasId anymore.
      const isOwnMembership =
        !!query.anggotaMembershipId && membershipsUntukBaca(user).some((m) => m.membershipId === query.anggotaMembershipId);
      if (!user.globalRole && !isOwnMembership) {
        throw new ForbiddenException('anggotaMembershipId wajib berupa keanggotaan milik sendiri saat komunitasId tidak diisi');
      }

      // Admin Wilayah (dengan regionScope) hanya melihat setoran komunitas di wilayahnya.
      const regionScope = await adminRegionScopeFilter(this.prisma, user);
      where = {
        deletedAt: null,
        ...(regionScope ? { komunitas: { kecamatan: ilikeEquals(regionScope) } } : {}),
        ...(query.anggotaMembershipId ? { anggotaMembershipId: query.anggotaMembershipId } : {}),
        ...(query.wasteType ? { lines: { some: { wasteType: query.wasteType, direction: 'OUTPUT' } } } : {}),
        ...(query.status ? { status: query.status } : {}),
        ...dateFilter,
        ...searchFilter,
        ...extraFilters(query)
      };
    }

    const sortOrder = query.sortOrder ?? 'desc';
    const orderBy: Prisma.WasteTransactionOrderByWithRelationInput =
      query.sortBy === 'komunitasName'
        ? { komunitas: { name: sortOrder } }
        : query.sortBy
          ? { [query.sortBy]: sortOrder }
          : { createdAt: 'desc' };

    const [rows, total] = await Promise.all([
      this.prisma.wasteTransaction.findMany({
        where,
        orderBy,
        skip: (page - 1) * pageSize,
        take: pageSize,
        include: TRANSACTION_INCLUDE
      }),
      this.prisma.wasteTransaction.count({ where })
    ]);

    const items = await this.priced(rows.map((r) => this.toSummary(r)));

    // isNew: hanya setoran SUBMITTED di komunitas tempat peminta berstatus staf, dan belum pernah dibuka olehnya. Satu query untuk halaman ini.
    const staffKomunitas = new Set(user.memberships.filter((m) => m.role === 'PENGURUS' || m.role === 'PETUGAS').map((m) => m.komunitasId));
    const candidateIds = items.filter((it) => it.status === 'SUBMITTED' && staffKomunitas.has(it.komunitasId)).map((it) => it.id);
    let seen = new Set<string>();
    if (candidateIds.length > 0) {
      const views = await this.prisma.wasteTransactionView.findMany({
        where: { userId: user.id, wasteTransactionId: { in: candidateIds } },
        select: { wasteTransactionId: true }
      });
      seen = new Set(views.map((v) => v.wasteTransactionId));
    }
    const candidateSet = new Set(candidateIds);
    // locked: sama dengan assertNotSettled (item penyelesaian bank sampah CONFIRMED). Satu query untuk halaman ini.
    const settledRows = items.length
      ? await this.prisma.cashSettlementItem.findMany({
          where: { transactionId: { in: items.map((it) => it.id) }, settlement: { status: 'CONFIRMED' } },
          select: { transactionId: true, settlement: { select: { id: true, confirmedAt: true } } }
        })
      : [];
    const settledBy = new Map(
      settledRows.map((r) => [r.transactionId, { id: r.settlement.id, confirmedAt: r.settlement.confirmedAt.toISOString() }])
    );
    // Pemisahan tugas per baris untuk peminta (verifikasiOleh, bisaSayaVerifikasi): satu query keanggotaan untuk seluruh halaman.
    const separation = await hitungPemisahanTugas(
      this.prisma,
      rows.map((r) => ({
        id: r.id,
        komunitasId: r.komunitasId,
        ownerUserId: r.anggotaMembership?.user.id ?? null,
        selfReported: r.selfReported,
        metadata: r.metadata
      })),
      user
    );
    return {
      items: items.map((it) => ({
        ...it,
        isNew: candidateSet.has(it.id) && !seen.has(it.id),
        locked: settledBy.has(it.id),
        settlement: settledBy.get(it.id) ?? null,
        ...(separation.get(it.id) ?? { verifikasiOleh: null, bisaSayaVerifikasi: false })
      })),
      total,
      page,
      pageSize
    };
  }

  async findOne(id: string, user: AuthUser) {
    const transaction = await this.prisma.wasteTransaction.findUnique({
      where: { id },
      include: {
        ...TRANSACTION_INCLUDE,
        lines: { include: { catalogItem: { select: { id: true, name: true, sku: true, category: true, uom: true } } } }
      }
    });
    if (!transaction || transaction.deletedAt) throw new NotFoundException('Transaksi tidak ditemukan');

    const hasAccess = !!user.globalRole || this.canReadTransaction(transaction, user);
    if (!hasAccess) throw new ForbiddenException('Anda tidak memiliki akses ke transaksi ini');
    await assertAdminRegionForKomunitas(this.prisma, user, transaction.komunitasId);

    // Chip "Baru" di Verifikasi: staf komunitas ini yang membuka rincian dicatat sebagai sudah melihat (tidak pernah menggagalkan pembacaan).
    if (user.memberships.some((m) => m.komunitasId === transaction.komunitasId && (m.role === 'PENGURUS' || m.role === 'PETUGAS'))) {
      await this.recordView(transaction.id, user.id);
    }

    const lockItem = await this.prisma.cashSettlementItem.findFirst({
      where: { transactionId: transaction.id, settlement: { status: 'CONFIRMED' } },
      select: { settlement: { select: { id: true, confirmedAt: true } } }
    });
    const petugasOnly = await this.isPetugasOnly(transaction);
    const pengurusOnly = await this.isPengurusOnly(transaction);
    return {
      ...(await this.pricedSummary(transaction)),
      verifikasiOleh: labelVerifikasiOleh(petugasOnly, pengurusOnly),
      bisaSayaVerifikasi: bolehVerifikasi(user, transaction.komunitasId, petugasOnly, pengurusOnly),
      locked: !!lockItem,
      settlement: lockItem ? { id: lockItem.settlement.id, confirmedAt: lockItem.settlement.confirmedAt.toISOString() } : null,
      notes: transaction.notes,
      anggotaUserId: transaction.anggotaMembership?.user.id ?? null,
      /** True when a petugas made this deposit for themselves — only a pengurus may verify it. */
      pengurusOnly,
      /** True when the credited anggota is a pengurus — only a petugas may verify it. */
      petugasOnly,
      photoUrl: transaction.photoUrl,
      lines: transaction.lines
    };
  }

  /** Audit trail of corrections/status changes/deletion for a transaction — same access rule as findOne. */
  async getLogs(id: string, user: AuthUser) {
    const transaction = await this.prisma.wasteTransaction.findUnique({
      where: { id },
      select: { komunitasId: true, anggotaMembershipId: true }
    });
    if (!transaction) throw new NotFoundException('Transaksi tidak ditemukan');

    const hasAccess = !!user.globalRole || this.canReadTransaction(transaction, user);
    if (!hasAccess) throw new ForbiddenException('Anda tidak memiliki akses ke transaksi ini');
    await assertAdminRegionForKomunitas(this.prisma, user, transaction.komunitasId);

    const logs = await this.prisma.auditLog.findMany({
      where: { entityType: 'WasteTransaction', entityId: id },
      orderBy: { createdAt: 'desc' },
      include: { actor: { select: { id: true, name: true } } }
    });

    return logs.map((log) => ({
      id: log.id,
      action: log.action,
      actorId: log.actorId,
      actorName: log.actor?.name ?? null,
      diff: (log.diff as Record<string, unknown> | null) ?? null,
      createdAt: log.createdAt.toISOString()
    }));
  }

  /**
   * Verifikasi massal: berurutan, tiap setoran lewat updateStatus (satu transaksi per setoran), kegagalan satu tidak membatalkan yang lain.
   * Tidak ada logika verifikasi di sini; pesan galat sama persis dengan PATCH :id/status.
   */
  async bulkVerify(ids: string[], user: AuthUser) {
    type Hasil =
      | { id: string; ok: true }
      | { id: string; ok: false; skipped: true; code: 'PEMISAHAN_TUGAS'; status: 409; message: string }
      | { id: string; ok: false; skipped?: false; status: number; message: string };
    const results: Hasil[] = [];
    const admin = isAdminActor(user);
    // Admin A3-D1: setoran yang terkena pemisahan tugas (verifikasiOleh terisi) DILEWATI pada verifikasi massal Admin; diverifikasi
    // satu per satu dengan alasan. Notifikasi Pengurus diringkas satu kali per komunitas.
    const skipIds = new Map<string, string>();
    const komunitasOf = new Map<string, string>();
    if (admin) {
      const rows = await this.prisma.wasteTransaction.findMany({
        where: { id: { in: ids }, deletedAt: null },
        select: { id: true, komunitasId: true, selfReported: true, metadata: true, anggotaMembership: { select: { userId: true } } }
      });
      const sep = await hitungPemisahanTugas(
        this.prisma,
        rows.map((r) => ({
          id: r.id,
          komunitasId: r.komunitasId,
          ownerUserId: r.anggotaMembership?.userId ?? null,
          selfReported: r.selfReported,
          metadata: r.metadata
        })),
        user
      );
      for (const r of rows) {
        komunitasOf.set(r.id, r.komunitasId);
        const label = sep.get(r.id)?.verifikasiOleh;
        if (label === 'PETUGAS_SAJA')
          skipIds.set(r.id, 'Setoran milik Pengurus komunitas: pemisahan tugas. Verifikasi satu per satu dengan alasan.');
        else if (label === 'PENGURUS_SAJA')
          skipIds.set(r.id, 'Setoran pribadi Petugas: pemisahan tugas. Verifikasi satu per satu dengan alasan.');
      }
    }
    const okByKomunitas = new Map<string, number>();
    for (const id of ids) {
      const skip = skipIds.get(id);
      if (skip) {
        results.push({ id, ok: false, skipped: true, code: 'PEMISAHAN_TUGAS', status: 409, message: skip });
        continue;
      }
      try {
        await this.updateStatus(id, 'VERIFIED', user, undefined, undefined, { suppressAdminNotify: true });
        results.push({ id, ok: true });
        const k = komunitasOf.get(id);
        if (k) okByKomunitas.set(k, (okByKomunitas.get(k) ?? 0) + 1);
      } catch (error) {
        if (error instanceof HttpException) {
          const body = error.getResponse();
          const raw = typeof body === 'string' ? body : (body as { message?: string | string[] }).message;
          const message = Array.isArray(raw) ? raw.join('; ') : (raw ?? error.message);
          results.push({ id, ok: false, status: error.getStatus(), message });
        } else {
          results.push({ id, ok: false, status: 500, message: 'Terjadi kesalahan pada server' });
        }
      }
    }
    for (const [komunitasId, n] of okByKomunitas) {
      await notifyPengurusAdminChange(
        this.prisma,
        user,
        komunitasId,
        `verifikasi massal setoran (${n} setoran)`,
        'diverifikasi oleh Admin',
        {
          action: 'WASTE_TRANSACTION_BULK_VERIFIED_BY_ADMIN',
          count: n
        }
      );
    }
    const verified = results.filter((r) => r.ok).length;
    const dilewati = results.filter((r) => !r.ok && r.skipped).length;
    return {
      results,
      verified,
      failed: results.length - verified - dilewati,
      /** Admin A3-D1: jumlah yang dilewati karena pemisahan tugas (bukan galat). */
      skipped: dilewati,
      ringkasan: {
        berhasil: verified,
        dilewati: results.filter((r) => !r.ok && r.skipped).map((r) => ({ id: r.id, alasan: (r as { message: string }).message })),
        gagal: results.filter((r) => !r.ok && !r.skipped).map((r) => ({ id: r.id, alasan: (r as { message: string }).message }))
      }
    };
  }

  async updateStatus(
    id: string,
    status: 'VERIFIED' | 'REJECTED',
    user: AuthUser,
    reason?: string,
    keputusanNilai?: 'PAKAI_KATALOG',
    /** Admin A3: verifikasi massal meringkas notifikasi Pengurus per komunitas sendiri, jadi notifikasi per setoran ditahan. */
    opts: { suppressAdminNotify?: boolean } = {}
  ) {
    const transaction = await this.prisma.wasteTransaction.findUnique({ where: { id } });
    if (!transaction || transaction.deletedAt) throw new NotFoundException('Transaksi tidak ditemukan');

    await this.assertCanVerify(transaction, user, 'memverifikasi transaksi ini');
    // Pagar wilayah diletakkan di pemanggil (bukan assertCanVerify) supaya alur setoran bank tidak berubah.
    await assertAdminRegionForKomunitas(this.prisma, user, transaction.komunitasId);
    await this.assertKomunitasNotSuspended(transaction.komunitasId);

    // Penjaga status (K9, PR 2): hanya setoran SUBMITTED yang boleh diverifikasi atau ditolak. Tanpa ini, verifikasi ulang
    // menggandakan poin dan VERIFIED ke REJECTED mengubah status tanpa membalik poin. Mengoreksi atau menghapus setoran
    // terverifikasi lewat correctByStaff/remove, yang membalik poin dengan benar.
    if (transaction.status === 'VERIFIED') {
      throw new BadRequestException(
        status === 'VERIFIED'
          ? 'Setoran ini sudah diverifikasi.'
          : 'Setoran yang sudah diverifikasi tidak bisa ditolak: gunakan koreksi atau hapus setoran.'
      );
    }
    if (transaction.status !== 'SUBMITTED') {
      throw new BadRequestException('Hanya setoran yang menunggu verifikasi yang bisa diverifikasi atau ditolak.');
    }

    if (status === 'REJECTED' && (!reason || reason.trim().length === 0)) {
      throw new BadRequestException('Alasan penolakan wajib diisi');
    }
    // Admin A1 (C8): penolakan oleh admin global beralasan 5..300 dan memberi tahu Pengurus.
    const adminRejectWhy = status === 'REJECTED' && isAdminActor(user) ? adminReason(user, reason) : null;
    // Admin A3-D2: verifikasi oleh Admin selalu byAdmin + notifikasi Pengurus; alasan (5..300) WAJIB hanya bila setoran terkena pemisahan
    // tugas (verifikasiOleh terisi, mis. setoran milik Pengurus/pribadi Petugas). Selain itu alasan opsional.
    let adminVerifyWhy: string | null = null;
    let adminSeparation: string | null = null;
    if (status === 'VERIFIED' && isAdminActor(user)) {
      adminSeparation = labelVerifikasiOleh(await this.isPetugasOnly(transaction), await this.isPengurusOnly(transaction));
      const given = (reason ?? '').trim();
      if (adminSeparation) {
        adminVerifyWhy = adminReason(user, reason);
      } else if (given) {
        if (given.length > 300) throw new BadRequestException('Alasan maksimal 300 karakter');
        adminVerifyWhy = given;
      }
    }
    if (transaction.cashPaidAt) {
      throw new BadRequestException('Uang setoran ini sudah dibayarkan, statusnya tidak bisa diubah lagi.');
    }
    await this.assertNotSettled(id);

    // Audit trail for a rejection lives in `metadata.rejection` (no dedicated columns) so
    // pengurus/petugas and admin can always see who rejected a deposit and why.
    const existingMeta = (transaction.metadata as Prisma.JsonObject | null) ?? {};
    const metadata: Prisma.InputJsonValue =
      status === 'REJECTED'
        ? {
            ...existingMeta,
            rejection: {
              reason: reason!.trim(),
              byUserId: user.id,
              byMembershipId:
                user.memberships.find((m) => m.komunitasId === transaction.komunitasId && (m.role === 'PENGURUS' || m.role === 'PETUGAS'))
                  ?.membershipId ?? null,
              at: new Date().toISOString()
            }
          }
        : status === 'VERIFIED'
          ? {
              ...existingMeta,
              verification: {
                byUserId: user.id,
                at: new Date().toISOString()
              }
            }
          : (existingMeta as Prisma.InputJsonValue);

    // Ledger rupiah (K10, SEMENTARA): hanya bila sakelar menyala, status VERIFIED, dan setoran punya anggota. Nilai dihitung SERVER dari
    // harga katalog pada waktu T = weighedAt ?? createdAt. Bila berbeda atau tidak dapat dinilai: 409 tanpa menulis apa pun.
    let plan: { value: number; occurredAt: Date; align: CatalogValue | null } | null = null;
    let skipReason: string | null = null;
    if (status === 'VERIFIED' && this.savings.isWriteEnabled() && transaction.anggotaMembershipId) {
      const eligibility = await this.ledgerEligibility(transaction.anggotaMembershipId);
      if (!eligibility.ok) {
        skipReason = eligibility.reason;
      } else {
        const lines = await this.prisma.wasteTransactionLine.findMany({ where: { transactionId: id } });
        const at = transaction.weighedAt ?? transaction.createdAt;
        const cv = await this.computeCatalogValue(
          lines.map((l) => ({
            id: l.id,
            catalogItemId: l.catalogItemId,
            material: l.material,
            direction: l.direction,
            qty: Number(l.qty),
            uom: l.uom,
            unitPrice: Number(l.unitPrice)
          })),
          at,
          transaction.komunitasId
        );
        const conflict = this.valueConflict(Number(transaction.totalValue), cv);
        if (conflict && !(keputusanNilai === 'PAKAI_KATALOG' && cv.unresolvedCount === 0)) {
          // Admin A3 (butir 6): dialog Admin butuh nilai lama dan nilai katalog dalam rupiah DAN poin. Poin dihitung dari berat, jadi
          // tidak berubah oleh PAKAI_KATALOG; tetap dikirim agar dialog menampilkan keduanya.
          const rule = transaction.anggotaMembershipId ? await this.pointRules.get() : null;
          const poin = rule ? depositPoints(Number(transaction.totalWeightKg), rule) : 0;
          const resp = conflict.getResponse() as { message: string; data: Record<string, unknown> };
          throw new ConflictException({
            message: resp.message,
            data: {
              ...resp.data,
              rupiah: { lama: Number(transaction.totalValue), katalog: cv.total },
              poin: { lama: poin, katalog: poin, berubah: false }
            }
          });
        }
        plan = { value: cv.total, occurredAt: at, align: conflict ? cv : null };
      }
    }

    // Keputusan tim No. 10 & No. 91: poin dihitung otomatis server dari berat sesuai aturan poin dan ditulis
    // secara atomik di dalam `$transaction` verifikasi yang sama lewat PointsWalletService.
    const pointRule = status === 'VERIFIED' && transaction.anggotaMembershipId ? await this.pointRules.get() : null;

    const { updated, pointsAwarded } = await this.prisma.$transaction(async (tx) => {
      if ((await this.lockDepositStatus(tx, id)) !== 'SUBMITTED') {
        throw new BadRequestException('Status setoran berubah saat diproses. Muat ulang lalu coba lagi.');
      }
      if (plan?.align) {
        // PAKAI_KATALOG eksplisit: selaraskan harga satuan, subtotal baris, dan totalValue ke nilai katalog (tercatat di AuditLog).
        for (const l of plan.align.lines) {
          if (l.lineId && l.catalogUnitPrice !== null) {
            await tx.wasteTransactionLine.update({
              where: { id: l.lineId },
              data: { unitPrice: l.catalogUnitPrice, subtotal: l.qty * l.catalogUnitPrice }
            });
          }
        }
        await tx.auditLog.create({
          data: {
            actorId: user.id,
            action: 'WASTE_TRANSACTION_VALUE_ALIGNED',
            entityType: 'WasteTransaction',
            entityId: id,
            komunitasId: transaction.komunitasId,
            diff: { sebelum: Number(transaction.totalValue), sesudah: plan.value, keputusan: 'PAKAI_KATALOG' } as Prisma.InputJsonValue
          }
        });
      }
      const result = await tx.wasteTransaction.update({
        where: { id },
        data: {
          status,
          metadata,
          ...(status === 'REJECTED' ? { rejectionReason: reason!.trim().slice(0, 300) } : {}),
          ...(plan?.align ? { totalValue: plan.value } : {})
        },
        include: TRANSACTION_INCLUDE
      });
      await tx.auditLog.create({
        data: {
          actorId: user.id,
          action: 'WASTE_TRANSACTION_STATUS_CHANGED',
          entityType: 'WasteTransaction',
          entityId: id,
          komunitasId: transaction.komunitasId,
          diff: {
            from: transaction.status,
            to: status,
            reason: status === 'REJECTED' ? (reason?.trim() ?? null) : adminVerifyWhy,
            ...(isAdminActor(user) && (status === 'REJECTED' || status === 'VERIFIED') ? { byAdmin: true } : {}),
            ...(adminSeparation ? { pemisahanTugas: adminSeparation } : {})
          } as Prisma.InputJsonValue
        }
      });
      let earnedPoints = 0;
      if (status === 'VERIFIED' && result.anggotaMembershipId && pointRule) {
        earnedPoints = depositPoints(Number(result.totalWeightKg), pointRule);
        if (earnedPoints > 0) {
          const isMixed = this.computeWasteTypeBreakdown(result.lines).length > 1;
          const typeLabel = isMixed ? 'campuran' : wasteTypeText(result.wasteType);
          await this.pointsWallet.awardPoints(
            result.anggotaMembershipId,
            earnedPoints,
            transaction.selfReported ? `Setoran mandiri ${typeLabel} (diverifikasi)` : `Setoran ${typeLabel} (diverifikasi)`,
            result.id,
            tx
          );
        }
      }
      if (plan && plan.value > 0 && transaction.anggotaMembershipId) {
        await this.savings.appendEntry(tx, {
          membershipId: transaction.anggotaMembershipId,
          type: 'SETORAN',
          amount: plan.value,
          sourceTransactionId: id,
          performedByUserId: user.id,
          occurredAt: plan.occurredAt
        });
      }
      if (skipReason) {
        await tx.auditLog.create({
          data: {
            actorId: user.id,
            action: 'SAVINGS_LEDGER_SKIPPED',
            entityType: 'WasteTransaction',
            entityId: id,
            komunitasId: transaction.komunitasId,
            diff: { alasan: skipReason, membershipId: transaction.anggotaMembershipId } as Prisma.InputJsonValue
          }
        });
      }
      return { updated: result, pointsAwarded: earnedPoints };
    });

    const summary = await this.pricedSummary(updated);
    if (adminRejectWhy) {
      await notifyPengurusAdminChange(
        this.prisma,
        user,
        updated.komunitasId,
        `penolakan setoran ${this.depositNoticeLabel(updated)}`,
        adminRejectWhy,
        {
          action: 'WASTE_TRANSACTION_REJECTED',
          transactionId: id
        }
      );
    }
    if (status === 'VERIFIED' && isAdminActor(user) && !opts.suppressAdminNotify) {
      await notifyPengurusAdminChange(
        this.prisma,
        user,
        updated.komunitasId,
        `verifikasi setoran ${this.depositNoticeLabel(updated)}`,
        adminVerifyWhy ?? 'diverifikasi oleh Admin',
        { action: 'WASTE_TRANSACTION_VERIFIED_BY_ADMIN', transactionId: id }
      );
    }
    if (updated.anggotaMembershipId) {
      const membership = await this.prisma.komunitasMembership.findUnique({
        where: { id: updated.anggotaMembershipId },
        select: { userId: true }
      });
      if (membership) {
        // UQ07/UX16: imbalan mengikuti mode tampilan komunitas, satuan dari baris, dan nama komunitas disebut.
        const label = this.depositNoticeLabel(updated);
        const reward = this.rewardPhrase(updated.rewardDisplay ?? updated.komunitas.rewardDisplay, pointsAwarded, summary.rupiahValue);
        void this.notifications
          .notify(
            membership.userId,
            status === 'VERIFIED' ? 'POINTS' : 'TRANSACTION',
            status === 'VERIFIED' ? 'Setoran diverifikasi' : 'Setoran ditolak',
            status === 'VERIFIED'
              ? `${label} diverifikasi${reward ? ` — ${reward}.` : '.'}`
              : `${label} ditolak${reason ? `: ${reason.trim()}` : '.'}`,
            { transactionId: updated.id, komunitasId: updated.komunitasId }
          )
          .catch(() => undefined);
      }
    }

    return { ...summary, pointsAwarded };
  }

  /**
   * A verifier marks the rupiah value of a VERIFIED deposit as handed over to the anggota (or undoes
   * the mark). The amount is the deposit's value at catalog prices; it
   * is frozen into cashPaidAmount at that moment. Paid deposits are locked against correction/deletion/
   * re-status, so undoing is the only way to change them afterwards — audit-logged like the payment itself.
   */
  async setCashPaid(id: string, paid: boolean, user: AuthUser) {
    const transaction = await this.prisma.wasteTransaction.findUnique({ where: { id }, include: TRANSACTION_INCLUDE });
    if (!transaction || transaction.deletedAt) throw new NotFoundException('Transaksi tidak ditemukan');

    await this.assertCanVerify(transaction, user, 'menandai pembayaran uang');
    await assertAdminRegionForKomunitas(this.prisma, user, transaction.komunitasId);
    if (transaction.status !== 'VERIFIED') {
      throw new BadRequestException('Uang hanya bisa dibayarkan untuk setoran yang sudah diverifikasi');
    }
    if (paid === !!transaction.cashPaidAt) {
      throw new BadRequestException(paid ? 'Uang setoran ini sudah ditandai dibayar' : 'Uang setoran ini belum ditandai dibayar');
    }
    // Keputusan tim No. 3: setoran yang sudah masuk penyelesaian bank sampah CONFIRMED tidak boleh dibatalkan penanda bayarnya.
    if (!paid) {
      await this.assertNotSettled(id);
    }

    // A deposit settled with the bank sampah already carries its final amount — no rate needed, and
    // undoing "paid" must fall back to that amount rather than clearing it.
    const settledItem = await this.prisma.cashSettlementItem.findFirst({
      where: { transactionId: id, settlement: { status: 'CONFIRMED' } },
      select: { finalAmount: true }
    });
    const settledAmount = settledItem ? Number(settledItem.finalAmount) : null;

    let amount = 0;
    if (paid) {
      if (settledAmount !== null) {
        amount = settledAmount;
      } else {
        amount = (await this.pricedSummary(transaction)).rupiahValue ?? 0;
      }
      if (amount <= 0) throw new BadRequestException('Setoran ini tidak memiliki nilai rupiah untuk dibayarkan');
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      const result = await tx.wasteTransaction.update({
        where: { id },
        data: paid
          ? { cashPaidAt: new Date(), cashPaidById: user.id, cashPaidAmount: amount }
          : { cashPaidAt: null, cashPaidById: null, cashPaidAmount: settledAmount },
        include: TRANSACTION_INCLUDE
      });
      await tx.auditLog.create({
        data: {
          actorId: user.id,
          action: paid ? 'WASTE_TRANSACTION_CASH_PAID' : 'WASTE_TRANSACTION_CASH_UNPAID',
          entityType: 'WasteTransaction',
          entityId: id,
          komunitasId: transaction.komunitasId,
          diff: { cashAmount: paid ? amount : Number(transaction.cashPaidAmount ?? 0) } as Prisma.InputJsonValue
        }
      });
      return result;
    });

    if (updated.anggotaMembershipId) {
      const membership = await this.prisma.komunitasMembership.findUnique({
        where: { id: updated.anggotaMembershipId },
        select: { userId: true }
      });
      const label = this.depositNoticeLabel(updated).replace(/^Setoran /, 'setoran ');
      // UK03: pencabutan penanda juga diberitahukan, supaya notifikasi "sudah dibayarkan" yang lama tidak terbaca sebagai pembayaran.
      const cancelledAmount = Number(transaction.cashPaidAmount ?? 0);
      if (membership) {
        void this.notifications
          .notify(
            membership.userId,
            'TRANSACTION',
            paid ? 'Uang setoran diterima' : 'Pembayaran uang setoran dibatalkan',
            paid
              ? `Uang ${this.formatRupiah(amount)} untuk ${label} sudah dibayarkan.`
              : `Pembayaran ${this.formatRupiah(cancelledAmount)} untuk ${label} dibatalkan oleh petugas. Uang setoran ini belum tercatat dibayarkan.`,
            { transactionId: updated.id }
          )
          .catch(() => undefined);
      }
    }

    return this.pricedSummary(updated);
  }

  /**
   * Who may verify/reject, mark cash paid, or edit a VERIFIED deposit:
   *  - a deposit a PETUGAS made for themselves (recorded on their own anggota membership, or a self-report) → PENGURUS only;
   *  - a deposit credited to a PENGURUS of this komunitas → PETUGAS only (no pengurus, not even another one);
   *  - every other deposit, including one a petugas recorded for someone else → the komunitas's PETUGAS, or its PENGURUS
   *    as a fallback so a komunitas without an active petugas isn't stuck;
   *  - a global admin can always do it.
   * Deliberately no "not your own deposit" rule beyond the above — a petugas/pengurus who deposits does so as an anggota.
   */
  /** Throws when the deposit is part of a confirmed bank-sampah settlement: its final amount was frozen against the current value. */
  private async assertNotSettled(transactionId: string): Promise<void> {
    const item = await this.prisma.cashSettlementItem.findFirst({
      where: { transactionId, settlement: { status: 'CONFIRMED' } },
      select: { id: true }
    });
    if (item) {
      throw new BadRequestException(MSG_SUDAH_DISELESAIKAN);
    }
  }

  async assertCanVerify(transaction: TransactionOwnership, user: AuthUser, action: string): Promise<void> {
    if (user.globalRole) return;
    const isPengurus = user.memberships.some((m) => m.komunitasId === transaction.komunitasId && m.role === 'PENGURUS');
    const isPetugas = user.memberships.some((m) => m.komunitasId === transaction.komunitasId && m.role === 'PETUGAS');
    if (!isPengurus && !isPetugas) {
      throw new ForbiddenException(`Hanya Petugas atau Pengurus komunitas yang dapat ${action}`);
    }
    // Nama helper tertukar terhadap artinya: isPetugasOnly = pemilik setoran adalah Pengurus -> hanya Petugas yang boleh memproses.
    if (isPengurus && !(await this.isPetugasOnly(transaction))) return;
    if (!isPetugas) {
      throw new ForbiddenException(`Setoran ini milik Pengurus komunitas, jadi hanya Petugas yang dapat ${action}.`);
    }
    // isPengurusOnly = setoran pribadi Petugas (ia pencatat atau lapor mandiri) -> hanya Pengurus yang boleh memproses.
    if (await this.isPengurusOnly(transaction)) {
      throw new ForbiddenException(`Setoran pribadi Petugas hanya dapat diproses Pengurus — Anda tidak dapat ${action}.`);
    }
  }

  /**
   * Keputusan tim No. 11: pastikan klien tidak bisa menimpa field internal audit/pemisahan tugas
   * (`recordedByUserId`, `correction`, `rejection`) lewat body `metadata`.
   */
  private sanitizeUserMetadata(meta: Record<string, unknown> | undefined): Prisma.JsonObject | undefined {
    if (!meta) return undefined;
    const copy = { ...(meta as Prisma.JsonObject) };
    delete copy.recordedByUserId;
    delete copy.correction;
    delete copy.rejection;
    delete copy.lineWeighings;
    return copy;
  }

  /**
   * M3: pratinjau poin satu setoran dengan rumus BE yang sama (`depositPoints`): `round(weightKg * pointsPerKg) + keaktifanPoints`.
   * Mengembalikan aturan lengkap supaya FE bisa menampilkan rincian; FE sebaiknya memakai `points` dari sini, bukan rumus sendiri.
   */
  async previewPoints(rawWeightKg: unknown) {
    // Query mentah bisa berupa array/objek (?weightKg=1&weightKg=2): tolak 400, jangan 500 di .trim().
    if (typeof rawWeightKg !== 'string') throw new BadRequestException('weightKg harus angka 0 sampai 100000');
    const weightKg = Number(rawWeightKg);
    if (rawWeightKg.trim() === '' || !Number.isFinite(weightKg) || weightKg < 0 || weightKg > 100000) {
      throw new BadRequestException('weightKg harus angka 0 sampai 100000');
    }
    const rules = await this.pointRules.get();
    return {
      weightKg,
      points: depositPoints(weightKg, rules),
      pointsPerKg: rules.pointsPerKg,
      keaktifanPoints: rules.keaktifanPoints,
      beratPoints: Math.round(weightKg * rules.pointsPerKg),
      rumus: 'round(weightKg * pointsPerKg) + keaktifanPoints',
      catatan:
        'Pembulatan Math.round pada berat x poin per kg; bonus keaktifan sekali per setoran (per nasabah); berat = total KG semua baris setoran.'
    };
  }

  /** True bila setoran dikreditkan atas nama keanggotaan milik user yang sedang bertindak. */
  private async isOwnDeposit(transaction: { anggotaMembershipId: string | null }, user: AuthUser): Promise<boolean> {
    if (!transaction.anggotaMembershipId) return false;
    if (user.memberships.some((m) => m.membershipId === transaction.anggotaMembershipId)) return true;
    const owner = await this.prisma.komunitasMembership.findUnique({
      where: { id: transaction.anggotaMembershipId },
      select: { userId: true }
    });
    return owner?.userId === user.id;
  }

  /** Admin A3: akses publik ke penentuan pemisahan tugas untuk layanan Admin (pengingat). */
  isPetugasOnlyPublic(t: TransactionOwnership): Promise<boolean> {
    return this.isPetugasOnly(t);
  }
  isPengurusOnlyPublic(t: TransactionOwnership): Promise<boolean> {
    return this.isPengurusOnly(t);
  }

  /** True when the anggota this deposit is credited to is an active PENGURUS of the komunitas it was made at. */
  private async isPetugasOnly(transaction: TransactionOwnership): Promise<boolean> {
    if (!transaction.anggotaMembershipId) return false;
    const owner = await this.prisma.komunitasMembership.findUnique({
      where: { id: transaction.anggotaMembershipId },
      select: { userId: true }
    });
    if (!owner) return false;
    const pengurus = await this.prisma.komunitasMembership.findFirst({
      where: { userId: owner.userId, komunitasId: transaction.komunitasId, role: 'PENGURUS', status: 'ACTIVE' },
      select: { id: true }
    });
    return !!pengurus;
  }

  /**
   * True when the deposit was made by a PETUGAS for themselves: the credited anggota is an active PETUGAS of the komunitas
   * AND they are also who submitted it (a self-report, or recordedByUserId equals the anggota's user). Older rows without
   * recordedByUserId count as "recorded for someone else".
   */
  private async isPengurusOnly(transaction: TransactionOwnership): Promise<boolean> {
    if (!transaction.anggotaMembershipId) return false;
    const owner = await this.prisma.komunitasMembership.findUnique({
      where: { id: transaction.anggotaMembershipId },
      select: { userId: true }
    });
    if (!owner) return false;
    const recordedBy = (transaction.metadata as { recordedByUserId?: string } | null)?.recordedByUserId;
    if (!transaction.selfReported && recordedBy !== owner.userId) return false;
    const petugas = await this.prisma.komunitasMembership.findFirst({
      where: { userId: owner.userId, komunitasId: transaction.komunitasId, role: 'PETUGAS', status: 'ACTIVE' },
      select: { id: true }
    });
    return !!petugas;
  }

  /** UL07: "ditimbang 18 Nov 2026" (WIB) dari tanggal timbang, cadangan createdAt untuk data lama. */
  private depositSourceLabel(t: { weighedAt: Date | null; createdAt: Date }): string {
    const date = new Intl.DateTimeFormat('id-ID', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Jakarta' }).format(
      t.weighedAt ?? t.createdAt
    );
    return `ditimbang ${date}`;
  }

  private formatKg(kg: number): string {
    return `${kg.toLocaleString('id-ID', { maximumFractionDigits: 2 })} kg`;
  }

  /** UQ07/UX16: "Setoran 2 kg di <komunitas>"; satuan diambil dari baris (setoran pcs tidak ditulis kg). */
  private depositNoticeLabel(t: {
    totalWeightKg: Prisma.Decimal;
    komunitas: { name: string };
    lines: { qty: Prisma.Decimal; uom: string; direction: string }[];
  }): string {
    const pcs = t.lines.filter((l) => l.direction === 'OUTPUT' && l.uom === 'PCS').reduce((sum, l) => sum + Number(l.qty), 0);
    const kg = Number(t.totalWeightKg);
    const parts: string[] = [];
    if (kg > 0 || pcs === 0) parts.push(this.formatKg(kg));
    if (pcs > 0) parts.push(`${pcs.toLocaleString('id-ID', { maximumFractionDigits: 2 })} pcs`);
    return `Setoran ${parts.join(' + ')} di ${t.komunitas.name}`;
  }

  /** UQ07: imbalan menurut mode tampilan komunitas (POINTS: poin, RUPIAH: rupiah, BOTH: keduanya). Kosong bila tidak ada yang disebut. */
  private rewardPhrase(rewardDisplay: string, points: number, rupiah: number | null): string {
    const parts: string[] = [];
    if (rewardDisplay !== 'RUPIAH' && points > 0) parts.push(`+${points.toLocaleString('id-ID')} poin`);
    if (rewardDisplay !== 'POINTS' && rupiah && rupiah > 0) parts.push(`senilai ${this.formatRupiah(rupiah)}`);
    return parts.join(', ');
  }

  private formatRupiah(amount: number): string {
    return `Rp ${amount.toLocaleString('id-ID')}`;
  }

  /**
   * A single transaction can hold lines across several waste types (e.g. one self-report
   * covering Plastik + Organik). Each line either carries its own wasteType or falls back to
   * the request's top-level wasteType; at least one of the two must be present per line.
   * Also derives the transaction-level "primary" type — the type contributing the most OUTPUT
   * value — used only for single-badge display (list icons, filters as a fallback).
   */
  /** PDF Ilham 6.1 (F5): validasi rincian beberapa kali timbang per baris tanpa pembulatan diam-diam. */
  private validateLineWeighings(line: CreateWasteTransactionLineDto): number[] | null {
    if (line.weighings === undefined) return null;
    if (!Array.isArray(line.weighings) || line.weighings.length === 0 || line.weighings.length > 50) {
      throw new BadRequestException('Rincian timbangan harus berisi 1 sampai 50 angka');
    }
    for (const w of line.weighings) {
      if (typeof w !== 'number' || !Number.isFinite(w) || w <= 0 || w > 100000) {
        throw new BadRequestException('Setiap angka timbangan harus lebih dari 0 dan maksimal 100.000');
      }
      if (line.uom === 'PCS') {
        if (!Number.isInteger(w)) {
          throw new BadRequestException('Rincian timbangan untuk satuan PCS harus berupa bilangan bulat lebih dari 0');
        }
      } else if (Math.abs(Math.round(w * 100) - w * 100) > 1e-6) {
        throw new BadRequestException('Rincian timbangan untuk satuan KG maksimal 2 angka di belakang koma');
      }
    }
    const sum = Math.round(line.weighings.reduce((acc, w) => acc + w, 0) * 100) / 100;
    if (Math.abs(sum - line.qty) > 0.005) {
      throw new BadRequestException(`Jumlah rincian timbangan (${sum}) tidak sama dengan jumlah baris (${line.qty})`);
    }
    return [...line.weighings];
  }

  private resolveLines(dto: { wasteType?: DbWasteFacility; lines: CreateWasteTransactionLineDto[] }): {
    lines: (CreateWasteTransactionLineDto & { wasteType: DbWasteFacility })[];
    primaryWasteType: DbWasteFacility;
    lineWeighings: Array<{ index: number; catalogItemId: string | null; material: string; uom: string; weighings: number[] }>;
  } {
    const lineWeighings: Array<{ index: number; catalogItemId: string | null; material: string; uom: string; weighings: number[] }> = [];
    const resolvedLines = dto.lines.map((line, index) => {
      const wasteType = line.wasteType ?? dto.wasteType;
      if (!wasteType) {
        throw new BadRequestException('Setiap baris harus punya jenis sampah (wasteType)');
      }
      const checked = this.validateLineWeighings(line);
      if (checked) {
        lineWeighings.push({
          index,
          catalogItemId: line.catalogItemId ?? null,
          material: line.material,
          uom: line.uom,
          weighings: checked
        });
      }
      return { ...line, wasteType };
    });

    const valueByType = new Map<DbWasteFacility, number>();
    for (const line of resolvedLines) {
      if ((line.direction ?? 'OUTPUT') !== 'OUTPUT') continue;
      valueByType.set(line.wasteType, (valueByType.get(line.wasteType) ?? 0) + line.qty * line.unitPrice);
    }

    let primaryWasteType = dto.wasteType ?? resolvedLines[0].wasteType;
    let maxValue = -1;
    for (const [wasteType, value] of valueByType) {
      if (value > maxValue) {
        maxValue = value;
        primaryWasteType = wasteType;
      }
    }

    return { lines: resolvedLines, primaryWasteType, lineWeighings };
  }

  /** Sums OUTPUT lines' weight (KG lines only)/value per waste type — the actual per-type distribution behind a (possibly mixed) transaction. */
  private computeWasteTypeBreakdown(
    lines: { wasteType: string; qty: Prisma.Decimal | number; uom?: string; subtotal: Prisma.Decimal | number; direction: string }[]
  ): { wasteType: WasteFacility; weightKg: number; value: number }[] {
    const byType = new Map<string, { weightKg: number; value: number }>();
    for (const line of lines) {
      if (line.direction !== 'OUTPUT') continue;
      const entry = byType.get(line.wasteType) ?? { weightKg: 0, value: 0 };
      // UP01: baris PCS (galon, biji) bukan kilogram; nilainya tetap dihitung.
      if (line.uom === undefined || line.uom === 'KG') entry.weightKg += Number(line.qty);
      entry.value += Number(line.subtotal);
      byType.set(line.wasteType, entry);
    }
    return Array.from(byType.entries()).map(([wasteType, sums]) => ({ wasteType: wasteType as WasteFacility, ...sums }));
  }

  /**
   * Fills in the rupiah value of VERIFIED deposits: the deposit's totalValue (weight x the catalog price of each item at
   * recording time), rounded to Rp 100. `rupiahPerPoint` is the deposit's effective rate (value / points). Once cash is
   * marked paid the frozen cashPaidAmount wins, so a later price change never rewrites what was handed over.
   */
  private async priced<T extends WasteTransactionSummary>(items: T[]): Promise<T[]> {
    // Penanda "Dikoreksi": metadata.correction (sudah di toSummary) ditambah cadangan dari AuditLog untuk koreksi lama yang
    // belum menulis metadata.correction. Satu query terindeks ([entityType, entityId]) untuk seluruh halaman.
    const unflagged = items.filter((item) => !item.isCorrected).map((item) => item.id);
    const correctedIds = new Set<string>();
    if (unflagged.length > 0) {
      const logs = await this.prisma.auditLog.findMany({
        where: { entityType: 'WasteTransaction', action: 'WASTE_TRANSACTION_CORRECTED', entityId: { in: unflagged } },
        select: { entityId: true },
        distinct: ['entityId']
      });
      for (const log of logs) correctedIds.add(log.entityId);
    }

    // UG05: pencatat sebenarnya. petugasMembershipId bisa petugas pengganti saat pengurus/admin mencatat, jadi nama pencatat diambil dari
    // metadata.recordedByUserId (null untuk data lama tanpa field itu). Tambahan field, petugasName tidak berubah.
    // Keputusan tim No. 38: pemverifikasi setoran diambil dari metadata.verification.byUserId, dengan cadangan AuditLog untuk data lama.
    const verifierIdByTx = new Map<string, string>();
    const needVerifierLookup: string[] = [];
    for (const item of items) {
      if (item.status !== 'VERIFIED') continue;
      const byUserId = (item.metadata as { verification?: { byUserId?: unknown } } | undefined)?.verification?.byUserId;
      if (typeof byUserId === 'string') {
        verifierIdByTx.set(item.id, byUserId);
      } else {
        needVerifierLookup.push(item.id);
      }
    }
    if (needVerifierLookup.length > 0) {
      const verifyLogs = await this.prisma.auditLog.findMany({
        where: { entityType: 'WasteTransaction', action: 'WASTE_TRANSACTION_STATUS_CHANGED', entityId: { in: needVerifierLookup } },
        orderBy: { createdAt: 'desc' },
        select: { entityId: true, actorId: true, diff: true }
      });
      for (const log of verifyLogs) {
        if (verifierIdByTx.has(log.entityId) || !log.actorId) continue;
        const to = (log.diff as { to?: unknown } | null)?.to;
        if (to === 'VERIFIED') verifierIdByTx.set(log.entityId, log.actorId);
      }
    }

    const recorderIds = items
      .map((item) => (item.metadata as { recordedByUserId?: unknown } | undefined)?.recordedByUserId)
      .filter((v): v is string => typeof v === 'string');
    const userIds = [...new Set([...recorderIds, ...verifierIdByTx.values()])];
    const userNames = new Map<string, string>();
    if (userIds.length > 0) {
      const users = await this.prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true } });
      for (const u of users) userNames.set(u.id, u.name);
    }

    return items.map((withoutRecorder) => {
      const recorderId = (withoutRecorder.metadata as { recordedByUserId?: unknown } | undefined)?.recordedByUserId;
      const verifierId = verifierIdByTx.get(withoutRecorder.id);
      const raw = {
        ...withoutRecorder,
        recordedByName: withoutRecorder.recordedByName ?? (typeof recorderId === 'string' ? (userNames.get(recorderId) ?? null) : null),
        verifiedByName: verifierId ? (userNames.get(verifierId) ?? null) : null
      };
      const item = correctedIds.has(raw.id) ? { ...raw, isCorrected: true } : raw;
      if (item.status !== 'VERIFIED') return item;
      // Keputusan tim No. 7: tidak ada pembulatan Rp 100; nilai dipakai persis seperti hasil hitungan.
      // Keputusan tim No. 101: bila seluruh baris belum punya harga (totalValue = 0 & hasUnpricedLines) dan belum dibayar,
      // biarkan rupiahValue = null agar tidak tampil sebagai Rp 0 ("Belum bisa dinilai").
      const computed = Math.round(item.totalValue * 100) / 100;
      const rupiahValue = item.cashPaidAmount ?? (item.hasUnpricedLines && computed === 0 ? null : computed);
      const rupiahPerPoint = item.pointsAwarded > 0 && item.totalValue > 0 ? item.totalValue / item.pointsAwarded : null;
      return { ...item, rupiahPerPoint, rupiahValue };
    });
  }

  /**
   * Keputusan tim No. 19: boleh membaca satu setoran hanya petugas/pengurus komunitas pemilik setoran,
   * atau anggota yang setoran itu dikreditkan kepadanya (admin global sudah diperiksa sebelum memanggil fungsi ini).
   */
  private canReadTransaction(transaction: { komunitasId: string; anggotaMembershipId: string | null }, user: AuthUser): boolean {
    if (user.memberships.some((m) => m.komunitasId === transaction.komunitasId && (m.role === 'PETUGAS' || m.role === 'PENGURUS'))) {
      return true;
    }
    return !!transaction.anggotaMembershipId && membershipsUntukBaca(user).some((m) => m.membershipId === transaction.anggotaMembershipId);
  }

  /** Tanggal timbang dari klien: boleh mundur, tidak boleh di masa depan. Mengembalikan null bila tidak diisi. */
  private resolveWeighedAt(value?: string): Date | null {
    if (!value) return null;
    const date = new Date(value);
    const dateParts = /^([0-9]{4})-([0-9]{2})-([0-9]{2})/.exec(value);
    if (!dateParts || Number.isNaN(date.getTime())) {
      throw new BadRequestException('Tanggal timbang tidak valid');
    }
    // JavaScript diam-diam menggeser tanggal yang tidak ada (2026-02-30 menjadi 2 Maret). Cocokkan kembali bagian tanggalnya
    // supaya tanggal kalender yang tidak nyata ditolak, bukan disimpan sebagai tanggal lain.
    const [year, month, day] = [Number(dateParts[1]), Number(dateParts[2]), Number(dateParts[3])];
    const calendar = new Date(Date.UTC(year, month - 1, day));
    if (calendar.getUTCFullYear() !== year || calendar.getUTCMonth() !== month - 1 || calendar.getUTCDate() !== day) {
      throw new BadRequestException('Tanggal timbang tidak valid: tanggal itu tidak ada di kalender');
    }
    if (date.getTime() > Date.now() + WEIGHED_AT_FUTURE_TOLERANCE_MS) {
      throw new BadRequestException('Tanggal timbang tidak boleh di masa depan');
    }
    const earliest = new Date();
    earliest.setUTCFullYear(earliest.getUTCFullYear() - WEIGHED_AT_MAX_PAST_YEARS);
    if (date.getTime() < earliest.getTime()) {
      throw new BadRequestException('Tanggal timbang tidak boleh lebih dari 1 tahun ke belakang');
    }
    return date;
  }

  private async pricedSummary(t: TransactionWithNames): Promise<WasteTransactionSummary> {
    return (await this.priced([this.toSummary(t)]))[0];
  }

  private toSummary(t: TransactionWithNames): WasteTransactionSummary {
    return {
      id: t.id,
      komunitasId: t.komunitasId,
      komunitasName: t.komunitas.name,
      rewardDisplay: (t.rewardDisplay ?? t.komunitas.rewardDisplay) as RewardDisplay,
      depositRewardDisplay: (t.rewardDisplay as RewardDisplay | null | undefined) ?? null,
      // A self-report has no petugas — petugasMembershipId is only a schema-required
      // placeholder (an arbitrary komunitas petugas), so don't surface it as "the petugas".
      petugasName: t.selfReported ? null : t.petugasMembership.user.name,
      recordedByName: t.selfReported ? null : (t.recordedByMembership?.user.name ?? null),
      recordedByRole: t.selfReported ? null : ((t.recordedByMembership?.role as KomunitasRole | undefined) ?? null),
      anggotaName: t.anggotaMembership?.user.name ?? null,
      memberCode: t.anggotaMembership?.memberCode ?? null,
      wasteType: t.wasteType as WasteFacility,
      status: t.status as TransactionStatus,
      selfReported: t.selfReported,
      selfRecorded:
        !t.selfReported &&
        !!t.anggotaMembership &&
        (t.metadata as { recordedByUserId?: string } | null)?.recordedByUserId === t.anggotaMembership.user.id,
      totalWeightKg: Number(t.totalWeightKg),
      totalValue: Number(t.totalValue),
      pointsAwarded: t.pointsLedger.reduce((sum, entry) => sum + (entry.type === 'EARN' ? entry.points : 0), 0),
      cashPaidAt: t.cashPaidAt?.toISOString() ?? null,
      cashPaidAmount: t.cashPaidAmount ? Number(t.cashPaidAmount) : null,
      rupiahValue: null,
      rupiahPerPoint: null,
      hasUnpricedLines: t.lines.some((l) => l.direction === 'OUTPUT' && Number(l.unitPrice) <= 0),
      // Data lama belum punya weighedAt: pakai createdAt sebagai cadangan.
      weighedAt: (t.weighedAt ?? t.createdAt).toISOString(),
      // Pernah dikoreksi petugas/pengurus (correctByStaff menulis metadata.correction).
      isCorrected: !!(t.metadata as { correction?: unknown } | null)?.correction,
      createdAt: t.createdAt.toISOString(),
      rejectionReason: t.rejectionReason ?? null,
      deleteReason: t.deleteReason ?? null,
      metadata: (t.metadata as Record<string, unknown> | null) ?? undefined,
      wasteTypeBreakdown: this.computeWasteTypeBreakdown(t.lines),
      // Kode (sku) katalog tiap baris OUTPUT, urut baris, unik.
      lineCodes: [
        ...new Set(t.lines.filter((l) => l.direction === 'OUTPUT').flatMap((l) => (l.catalogItem?.sku ? [l.catalogItem.sku] : [])))
      ]
    };
  }
}

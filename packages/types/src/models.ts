import type {
  CatalogItemStatus,
  CommunityLinkStatus,
  GlobalRole,
  KomunitasJoinRequestStatus,
  KomunitasRole,
  LineDirection,
  ModerationStatus,
  ModerationTargetType,
  PointsLedgerType,
  RedemptionStatus,
  RewardCategory,
  RewardDisplay,
  RewardFulfillmentMethod,
  TransactionStatus,
  UnitOfMeasure,
  UserStatus,
  VerificationStatus,
  WasteCatalogCategory,
  WasteFacility,
  WasteType
} from './enums';

export interface AuthUser {
  id: string;
  email: string;
  name: string;
  avatarUrl: string | null;
  globalRole: GlobalRole | null;
  memberships: MembershipSummary[];
  /**
   * Keanggotaan yang dinonaktifkan Pengurus (status INACTIVE). `memberships` tetap hanya yang aktif. Pemilik tetap bisa login dan
   * MEMBACA datanya sendiri (saldo, buku tabungan, poin, riwayat setoran, pengajuan tarik); semua aksi tulis ditolak 403.
   */
  inactiveMemberships?: InactiveMembershipSummary[];
  /** Hanya GET /auth/me untuk admin global: wilayah tugas Admin Wilayah (null = Super Admin atau belum ada wilayah). Tidak ada di JWT. */
  regionScope?: string | null;
  /** Hanya GET /auth/me untuk admin global: Super Admin lewat peran SUPER_ADMIN atau SUPER_ADMIN_EMAIL. */
  isSuperAdmin?: boolean;
  /** Sandi sementara dari Pengurus/admin: sampai true diganti lewat PATCH /auth/change-password, BE menolak (403, data.code MUST_CHANGE_PASSWORD) semua endpoint selain GET /auth/me, PATCH /auth/change-password, POST /auth/logout, POST /auth/refresh. */
  mustChangePassword?: boolean;
}

/** POST /komunitas/:id/members/:membershipId/reset-password. Sandi sementara hanya muncul sekali di respons ini. */
export interface MemberPasswordResetResult {
  membershipId: string;
  userId: string;
  temporaryPassword: string;
  mustChangePassword: true;
}

/** GET /komunitas/:id/members/:membershipId/deactivation-impact. canDeactivate=false bila ada pengajuan pencairan menunggu; reason menjelaskan. */
export interface MemberDeactivationImpact {
  membershipId: string;
  balance: number;
  pendingDeposits: number;
  pendingWithdrawals: number;
  canDeactivate: boolean;
  reason?: string;
}

/** PATCH /komunitas/:id/members/:membershipId/role. Respons memuat peran tertinggi baru. */
export interface MemberRoleChangeResult {
  membershipId: string;
  userId: string;
  role: KomunitasRole;
  previousRole: KomunitasRole;
}

/** Tambahan baris GET /komunitas/:id/members (setoran VERIFIED anggota; ambang komunitas untuk "n dari N"). */
export interface MemberListWithdrawInfo {
  withdrawExempt: boolean;
  verifiedDepositCount: number;
  withdrawMinDeposits: number;
  deactivatedReason?: string | null;
  deactivatedAt?: string | null;
}

/** Tambahan baris ANGGOTA di GET /komunitas/:id/members (hanya untuk PENGURUS/PETUGAS); null untuk baris non-ANGGOTA. */
export interface MemberListBalanceInfo {
  /** Saldo tabungan rupiah terkini. */
  balance: number | null;
  /** Saldo poin terkini. */
  points: number | null;
}

/** Harga katalog terjadwal (PATCH /waste-catalog/:id/price dengan effectiveFrom masa depan). Satu jadwal aktif per item. */
export interface CatalogScheduledPrice {
  id: string;
  price: number;
  priceTiers: { minQty: number; price: number }[] | null;
  /** ISO. */
  effectiveFrom: string;
  createdById: string;
  createdByName: string | null;
  createdAt: string;
}

export type AnomalyKind =
  | 'BERAT_TIDAK_LAZIM'
  | 'SETORAN_GANDA'
  | 'MENUNGGU_LAMA'
  | 'KOREKSI_BERULANG'
  | 'SELISIH_KERTAS'
  | 'PENARIKAN_DITOLAK'
  | 'SELISIH_PENYELESAIAN'
  | 'KODE_TIDAK_DI_KATALOG';
export type AnomalyTingkat = 'TINGGI' | 'SEDANG' | 'RENDAH';
export type AnomalyAction = 'REVIEWED' | 'DISMISSED';
export type AnomalyReason = 'DATA_BENAR' | 'SUDAH_DITANGANI' | 'SALAH_DETEKSI' | 'LAINNYA';

/** GET /komunitas/:komunitasId/anomalies (PENGURUS). `title` berisi data mentah (isi berbeda per kind), FE menyusun kalimatnya. */
export interface AnomalyItem {
  /** Stabil: `${kind}:${refId}`. */
  id: string;
  kind: AnomalyKind;
  refType: 'WASTE_TRANSACTION' | 'WEIGH_SESSION' | 'USER' | 'AUDIT_LOG' | 'CASH_SETTLEMENT';
  refId: string;
  /** Ditentukan BE dari jenis. */
  tingkat: AnomalyTingkat;
  occurredAt: string;
  /**
   * Tambahan data desain: BERAT_TIDAK_LAZIM.rentangBiasaKg {bawah, atas}|null (persentil 25/75 berat setoran VERIFIED anggota, 90 hari sebelumnya, null bila < 3 acuan);
   * KODE_TIDAK_DI_KATALOG.lines[].jenisTerdekat {id, sku, name}|null; SETORAN_GANDA.pertama/kedua {id, weighedAt, createdAt} dan jenis {sku, name}|null.
   */
  title: Record<string, unknown>;
  reviewed: {
    byName: string;
    byId: string;
    at: string;
    note: string | null;
    action: AnomalyAction;
    /** Hanya untuk DISMISSED. */
    reason: AnomalyReason | null;
    /** Hanya untuk reason LAINNYA (maks 200). */
    reasonText: string | null;
    /** Admin A1 (D9): true bila ditinjau admin global; FE Pengurus menampilkan label "Ditinjau Admin". */
    reviewedByAdmin: boolean;
  } | null;
}

/** Body POST /komunitas/:komunitasId/anomalies/review. DISMISSED wajib `reason` (400 "Pilih alasan."); LAINNYA wajib `reasonText`. */
export interface ReviewAnomalyInput {
  kind: AnomalyKind;
  refId: string;
  note?: string;
  action?: AnomalyAction;
  reason?: AnomalyReason;
  reasonText?: string;
}

export interface AnomalyList {
  komunitasId: string;
  dari: string;
  sampai: string;
  thresholds: {
    unusualWeightKg: number;
    pendingDays: number;
    correctionsPerDeposit: number;
    correctionsPerRecorder: number;
    recorderWindowDays: number;
    paperDiffTolerance: number;
    /** Admin A1 (D4): jendela menit setoran ganda (null = satu hari WIB, aturan lama). */
    duplicateWindowMinutes: number | null;
    /** Kunci ambang yang ditimpa Pengurus komunitas ini; selain itu bawaan global Admin. */
    overridden: ('unusualWeightKg' | 'pendingDays' | 'correctionsPerDeposit' | 'correctionsPerRecorder' | 'paperDiffTolerance')[];
  };
  summary: Record<AnomalyKind, { total: number; open: number; reviewed: number }>;
  summaryTingkat: Record<AnomalyTingkat, { total: number; open: number; reviewed: number }>;
  /** Waktu pemeriksaan (ISO). */
  diperiksaPada: string;
  /** Jenis aturan yang gagal dijalankan (item aturan lain tetap dikirim). */
  aturanGagal: AnomalyKind[];
  totalOpen: number;
  truncated: boolean;
  items: AnomalyItem[];
}

/** GET /komunitas/:komunitasId/monitoring (PENGURUS). */
export interface MonitoringData {
  komunitasId: string;
  dari: string;
  sampai: string;
  diperbaruiPada: string;
  /** Hanya setoran VERIFIED. */
  pembanding: {
    mingguLalu: { mulai: string; akhir: string; kg: number; nilai: number };
    mingguBerjalan: { mulai: string; sampai: string; kg: number; nilai: number; hariBerjalan: number };
    bulanLalu: { bulan: string; kg: number; nilai: number } | null;
    bulanIni: { bulan: string; kg: number; nilai: number; sampai: string };
    periodeSebelumnya: { dari: string; sampai: string; kg: number; nilai: number };
  };
  menunggu: {
    setoran: { jumlah: number; kg: number; nilai: number; poin: number };
    pencairan: { jumlah: number; nilai: number; tertuaHari: number | null };
    sesiBelumDicek: { jumlah: number; terlama: string | null } | null;
    anomali: { belumDitinjau: number; tinggi: number };
  };
  tabunganBeredar: { jumlah: number; anggotaBersaldo: number; anggotaAktif: number };
  perBulan: {
    bulan: string;
    mulai: string;
    akhir: string;
    penuh: boolean;
    setoran: { nilai: number; kg: number; jumlah: number };
    penarikan: { nilai: number; jumlah: number };
    /** Jumlah saldo ANGGOTA aktif di akhir bulan; null bila buku tabungan belum punya data. */
    saldoAkhir: number | null;
    poinDibagikan: number;
  }[];
  komposisi: { catalogItemId: string | null; sku: string | null; nama: string; kg: number; pcs: number; nilai: number; porsiBerat: number }[];
  total: { setoranNilai: number; setoranKg: number; penarikanNilai: number };
}

export interface InactiveMembershipSummary {
  membershipId: string;
  komunitasId: string;
  komunitasName: string;
  role: KomunitasRole;
  memberCode: string | null;
  /** ISO 8601; null bila data lama tanpa jejak. */
  deactivatedAt: string | null;
  deactivatedReason: string | null;
}

export interface MembershipSummary {
  membershipId: string;
  komunitasId: string;
  komunitasName: string;
  role: KomunitasRole;
  memberCode: string | null;
  /** UD04: hanya diisi ringkasan pengguna admin (GET /users); sesi tidak membawanya. */
  status?: 'ACTIVE' | 'INACTIVE';
}

// ===================== Two-factor auth (TOTP) =====================

/** Returned by `POST /auth/login` when the password was right but a second factor is owed. */
export interface MfaChallenge {
  mfa: 'REQUIRED' | 'ENROLL_REQUIRED';
  /** Short-lived bridge token to present to the `/auth/mfa/*` endpoints. */
  mfaToken: string;
}

/** Provisioning data from `POST /auth/mfa/enroll/start`. */
export interface MfaEnrollStart {
  /** Base32 seed, for manual entry into an authenticator app. */
  secret: string;
  /** `otpauth://` URI to render as a QR code. */
  otpauthUri: string;
}

/** `GET /auth/mfa/status` — drives the account-settings 2FA panel. */
export interface MfaStatus {
  enabled: boolean;
  enabledAt: string | null;
  /** True for admin accounts — 2FA is mandatory and can't be self-disabled. */
  mandatory: boolean;
  recoveryCodesRemaining: number;
}

// The community group and its single physical drop-off location. Address, coordinates,
// enabled facilities and the admin verification workflow all live on the komunitas itself.
export interface KomunitasSummary {
  id: string;
  name: string;
  slug: string;
  memberCount: number;
  kecamatan: string;
  verificationStatus: VerificationStatus;
  createdAt: string;
  /** Set when an admin has suspended this (already-approved) komunitas — reversible, excludes it from leaderboard/dashboard/report calculations without ejecting members. */
  suspendedAt: string | null;
}

/** The pengurus/petugas membership a komunitas has designated as its public narahubung. */
export interface KomunitasContactMember {
  membershipId: string;
  userId: string;
  name: string;
  avatarUrl: string | null;
  role: KomunitasRole;
  isActive: boolean;
}

/** Platform-wide point-earning rules — how many points a deposit's weight, a transaction, or an event is worth. Admin-editable. */
export interface PointRules {
  /** Points per kg of waste deposited, regardless of material or price. */
  pointsPerKg: number;
  /** Flat "keaktifan" bonus credited once per verified transaction. */
  keaktifanPoints: number;
  /** Flat bonus credited for participating in an event. */
  eventPoints: number;
  updatedAt: string;
}

/** One month's rupiah-per-point rate for a komunitas. */
export interface ExchangeRateEntry {
  /** "YYYY-MM" (WIB) of the deposits it prices. */
  month: string;
  rupiahPerPoint: number;
  /** Share of a deposit's value paid out as points (10 = 1 poin per Rp 10). */
  pointRatePercent: number;
  updatedAt: string;
}

/** Usulan kurs otomatis dari rata-rata setoran terverifikasi; rupiahPerPoint null bila belum ada data. */
export interface ExchangeRateSuggestion {
  rupiahPerPoint: number | null;
  basis: {
    setoran: number;
    dariTanggal: string | null;
    sampaiTanggal: string | null;
    periode: '3_BULAN' | 'SEMUA';
  };
}

export interface KomunitasDetail extends KomunitasSummary {
  /** What the komunitas shows its members: points, rupiah, or both. */
  rewardDisplay: RewardDisplay;
  /** Syarat minimal setoran terverifikasi sebelum anggota boleh menarik tabungan; 0 = tanpa syarat. */
  withdrawMinDeposits?: number;
  /** Keputusan tim No. 33 & 58: sakelar Lapor Mandiri per komunitas (diatur pengurus). */
  selfReportEnabled?: boolean;
  /** Batas hari mundur tanggal timbang setoran baru oleh staf (bawaan 14); diatur Pengurus. */
  backdateLimitDays?: number;
  /** Batas hari untuk koreksi langsung Petugas dan pengajuan koreksi (bawaan 7); diatur Pengurus. */
  correctionLimitDays?: number;
  /** Batas hari koreksi langsung Pengurus sejak tanggal timbang (bawaan 365, 1..365); admin global tidak dikenai. */
  pengurusCorrectionLimitDays?: number;
  /** Koreksi setoran terverifikasi oleh Pengurus wajib lewat pengajuan yang disetujui Pengurus lain (hanya berlaku bila >= 2 Pengurus aktif). */
  pengurusCorrectionNeedsApproval?: boolean;
  /** Pengurus boleh menghapus setoran (bawaan true). */
  pengurusCanDeleteDeposits?: boolean;
  /** Ambang berat setoran tidak lazim (kg, 1..1000, bawaan 50). Terlihat Petugas, Pengurus, dan admin global; diatur Pengurus. */
  unusualWeightKg?: number;
  /** Kuota akun Petugas aktif (1..50; null = tanpa batas, bawaan 3). Hanya admin global dan Pengurus komunitas itu. */
  maxPetugas?: number | null;
  /** Kuota akun Pengurus aktif (1..50; null = tanpa batas, bawaan 2). Hanya admin global dan Pengurus komunitas itu. */
  maxPengurus?: number | null;
  /** Batas atas poin per event yang boleh ditentukan Pengurus (bawaan 100). Hanya Admin yang boleh mengubah. Terlihat Pengurus dan Admin. */
  eventPointsMax?: number;
  /** Minimal nominal per pengajuan/penarikan pencairan (rupiah); null = tanpa batas. Terlihat semua pengguna login (anggota perlu tahu sebelum mengajukan). */
  withdrawMinAmount?: number | null;
  /** Maksimal nominal per pengajuan/penarikan pencairan (rupiah); null = tanpa batas. */
  withdrawMaxAmount?: number | null;
  /** Petugas boleh mencatat Setoran Bank (bawaan true). Terlihat Petugas, Pengurus, dan admin global. */
  petugasCanRecordCashSettlement?: boolean;
  /** Pembulatan pembagian uang Setoran Bank ke anggota: 0 = tanpa, 100 (bawaan), 500. Hanya admin global dan Pengurus komunitas itu. */
  cashSettlementRounding?: number;
  /** Pengingat Setoran Bank: setoran tertua belum dijual lebih dari N hari (1..90, bawaan 14) ditandai mendesak di beranda Pengurus. Terlihat Petugas, Pengurus, dan admin global. */
  cashSettlementReminderDays?: number;
  /** Pengurus boleh mengatur ulang sandi Anggota/Petugas komunitasnya (bawaan true). Hanya admin global dan Pengurus komunitas itu. */
  pengurusCanResetPassword?: boolean;
  /** Kirim notifikasi ke Anggota saat harga katalog berubah (bawaan false). Hanya admin global dan Pengurus komunitas itu. */
  priceChangeNotify?: boolean;
  /** Anomali "menunggu lama": setoran SUBMITTED lebih dari N hari (1..60, bawaan 3). */
  anomalyPendingDays?: number;
  /** Anomali "koreksi berulang": >= N koreksi pada satu setoran (1..20, bawaan 2). */
  anomalyCorrectionsPerDeposit?: number;
  /** Anomali "koreksi berulang": >= N koreksi oleh satu pencatat dalam 30 hari (1..100, bawaan 3). */
  anomalyCorrectionsPerRecorder?: number;
  /** Anomali "selisih kertas": toleransi selisih total kertas vs sistem (Rp, 0..10.000.000, bawaan 0). */
  anomalyPaperDiffTolerance?: number;
  /** Admin A1 (D4): kunci ambang anomali yang ditimpa komunitas ini (nilai di atas = nilai efektif: timpaan atau bawaan global). */
  anomalyOverrideKeys?: string[];
  /** Jumlah akun Petugas aktif saat ini. Hanya admin global dan Pengurus komunitas itu. */
  petugasCount?: number;
  /** Jumlah akun Pengurus aktif saat ini. Hanya admin global dan Pengurus komunitas itu. */
  pengurusCount?: number;
  /** Waktu perubahan harga katalog terakhir di komunitas (ISO); null bila belum pernah berubah. Hanya admin global dan Pengurus komunitas itu. */
  lastPriceChangeAt?: string | null;
  /** Display name of the narahubung — the free-text override, or the linked member's name. */
  contactName: string | null;
  /** Display phone of the narahubung — the override, or the linked member's phone if opted in. */
  contactPhone: string | null;
  /** Raw free-text phone override as stored (null when the phone derives from the member). B06: hanya admin global dan Pengurus aktif komunitas itu. */
  contactPhoneOverride?: string | null;
  /** Raw free-text narahubung name override (null when the name derives from the linked member). Hanya admin global dan Pengurus aktif komunitas itu (sama dengan contactPhoneOverride). */
  contactNameOverride?: string | null;
  /** B06: hanya untuk admin global dan Pengurus aktif komunitas itu (form Profil Komunitas). */
  contactMembershipId?: string | null;
  contactMember?: KomunitasContactMember | null;
  description: string | null;
  photoUrl: string | null;
  address: string;
  kelurahan: string;
  lat: number | null;
  lng: number | null;
  facilities: WasteFacility[];
  /** B06: hanya untuk admin global. */
  suspendedById?: string | null;
  /** B06: hanya untuk admin global. */
  suspendedByName?: string | null;
  /** B06: hanya untuk admin global. */
  suspensionReason?: string | null;
}

/** The current user's own contact details (GET /auth/me/contact). */
export interface MyContactInfo {
  phone: string | null;
  phonePublic: boolean;
}

export interface WasteCatalogItemSummary {
  id: string;
  /** null = the platform-wide reference catalog; otherwise the owning komunitas's own catalog. */
  komunitasId: string | null;
  sku: string;
  name: string;
  category: WasteCatalogCategory;
  uom: UnitOfMeasure;
  exampleHints: string | null;
  currentPrice: number | null;
  status: CatalogItemStatus;
  priceTiers: { minQty: number; price: number }[] | null;
  updatedAt: string;
}

export interface WasteTransactionLineInput {
  catalogItemId?: string | null;
  material: string;
  /** Defaults to the transaction's top-level wasteType when omitted. Set per-line to let one transaction span several waste types (e.g. a self-report covering Plastik + Organik). */
  wasteType?: WasteType;
  qty: number;
  uom: UnitOfMeasure;
  unitPrice: number;
  direction?: LineDirection;
  /** PDF Ilham 6.1 (F5): rincian beberapa kali timbang per jenis; jumlahnya harus sama dengan `qty`. */
  weighings?: number[];
}

export interface CreateWasteTransactionInput {
  komunitasId: string;
  anggotaMembershipId?: string | null;
  /** Keputusan tim No. 43: keanggotaan staf (PENGURUS/PETUGAS) yang sedang aktif mencatat. */
  recordedByMembershipId?: string;
  /** Optional when every line specifies its own wasteType; otherwise required as the default applied to lines without one. */
  wasteType?: WasteType;
  notes?: string;
  photoUrl?: string;
  totalWeightKg: number;
  /** Tanggal timbang (ISO 8601). Kosong = sekarang. Boleh mundur sampai 1 tahun, tidak boleh di masa depan. */
  weighedAt?: string;
  metadata?: Record<string, unknown>;
  /** Asal pencatatan untuk statistik Petugas (disimpan BE di metadata.sumber): Input dari kertas = 'KERTAS'; Catat langsung tidak mengirim (dianggap 'LANGSUNG'). */
  sumber?: 'LANGSUNG' | 'KERTAS';
  /** Kunci idempoten (8-64 karakter, [A-Za-z0-9_-], unik per komunitas): kirim ulang dengan kunci sama mengembalikan setoran yang sama. */
  clientRequestId?: string;
  lines: WasteTransactionLineInput[];
}

export interface WasteTypeBreakdownEntry {
  wasteType: WasteFacility;
  weightKg: number;
  value: number;
}

/** Setoran yang diduga kembar (hasil POST /waste-transactions/duplicate-check). */
export interface WasteTransactionDuplicate {
  id: string;
  createdAt: string;
  /** Tanggal timbang setoran yang mirip (ISO). */
  weighedAt?: string;
  status?: string;
  recordedByName: string | null;
  totalWeightKg: number;
  totalValue: number;
}

export interface WasteTransactionDuplicateCheck {
  duplicates: WasteTransactionDuplicate[];
}

export interface WasteTransactionSummary {
  id: string;
  komunitasId: string;
  komunitasName: string;
  /** Mode imbalan efektif setoran (No. 36: mode yang tersimpan di setoran saat dicatat, atau fallback mode komunitas). */
  rewardDisplay: RewardDisplay;
  /** Keputusan tim No. 36: mode imbalan yang tersimpan langsung pada setoran; null untuk data lama sebelum migrasi. */
  depositRewardDisplay?: RewardDisplay | null;
  /** null for self-reported deposits — those have no petugas. */
  petugasName: string | null;
  /** UG05/No. 43: nama yang benar-benar mencatat setoran; null untuk data lama tanpa catatan pencatat. */
  recordedByName?: string | null;
  /** Keputusan tim No. 43: peran aktif pencatat (PENGURUS atau PETUGAS); null untuk lapor mandiri atau data lama. */
  recordedByRole?: KomunitasRole | null;
  /** Keputusan tim No. 38: nama pemverifikasi setoran (metadata.verification atau AuditLog verifikasi). */
  verifiedByName?: string | null;
  anggotaName: string | null;
  /** Kode anggota (KomunitasMembership.memberCode) bila ada; null bila setoran tanpa anggota atau belum berkode. */
  memberCode?: string | null;
  /** Primary/display type only (highest-value line's type) when a transaction spans multiple waste types — use wasteTypeBreakdown for accurate per-type stats. */
  wasteType: WasteFacility;
  status: TransactionStatus;
  selfReported: boolean;
  /** True when the person who keyed the deposit in is the anggota it is credited to — the verifying pengurus should double-check it. */
  selfRecorded: boolean;
  totalWeightKg: number;
  totalValue: number;
  pointsAwarded: number;
  /** When a verifier marked the rupiah as handed over to the anggota; null while still owed. */
  cashPaidAt: string | null;
  /** The rupiah actually handed over, frozen when it was marked paid. */
  cashPaidAmount: number | null;
  /** The deposit's value at catalog prices (rounded to Rp 100) for a VERIFIED deposit; null for other statuses. */
  rupiahValue: number | null;
  /** Effective rupiah per point of this deposit (value / points); null without points. */
  rupiahPerPoint: number | null;
  /** Keputusan tim No. 101: true bila ada baris OUTPUT tanpa harga katalog (belum bisa dinilai). */
  hasUnpricedLines?: boolean;
  /** Tanggal timbang (petugas boleh mengisi mundur). Memakai createdAt bila kosong (data lama). */
  weighedAt: string;
  /** True bila pernah dikoreksi petugas/pengurus setelah dicatat (dari metadata.correction). */
  isCorrected: boolean;
  /** Hanya bermakna untuk setoran SUBMITTED dan peminta staf komunitas itu: true bila peminta belum pernah membuka rinciannya. Selain itu false. */
  isNew?: boolean;
  /** Hanya di daftar: true bila setoran sudah masuk penyelesaian Setoran Bank (CONFIRMED) sehingga tidak bisa dikoreksi/dihapus. */
  locked?: boolean;
  /** Penyelesaian CONFIRMED yang mengunci setoran (daftar dan detail); null bila tidak terkunci. */
  settlement?: { id: string; confirmedAt: string } | null;
  createdAt: string;
  /** Alasan tolak (kolom khusus); null pada data lama (alasan lama ada di metadata.rejection.reason). */
  rejectionReason?: string | null;
  /** Alasan hapus bila diisi penghapus; null bila tidak ada. */
  deleteReason?: string | null;
  metadata?: Record<string, unknown> | null;
  wasteTypeBreakdown: WasteTypeBreakdownEntry[];
  /** Kode (sku) katalog tiap baris setoran, urut baris, unik. Kosong bila baris tanpa item katalog. */
  lineCodes?: string[];
  /** Pemisahan tugas (daftar dan detail): PETUGAS_SAJA = setoran milik Pengurus; PENGURUS_SAJA = setoran pribadi Petugas; null = keduanya boleh. */
  verifikasiOleh?: VerifikasiOleh;
  /** True bila peminta boleh memverifikasi/menolak setoran ini (aturan assertCanVerify untuk peran peminta). */
  bisaSayaVerifikasi?: boolean;
}

/** Siapa yang boleh memproses (verifikasi/tolak) setoran: PETUGAS_SAJA, PENGURUS_SAJA, atau null (keduanya). */
export type VerifikasiOleh = 'PETUGAS_SAJA' | 'PENGURUS_SAJA' | null;

/** One audit-log entry for a waste transaction — a correction, a status change (verify/reject), or a hard delete. */
export interface WasteTransactionLogEntry {
  id: string;
  action:
    | 'WASTE_TRANSACTION_CORRECTED'
    | 'WASTE_TRANSACTION_STATUS_CHANGED'
    | 'WASTE_TRANSACTION_DELETED'
    | 'WASTE_TRANSACTION_CASH_PAID'
    | 'WASTE_TRANSACTION_CASH_UNPAID';
  actorId: string | null;
  actorName: string | null;
  diff: Record<string, unknown> | null;
  createdAt: string;
}

export interface PointsBalance {
  membershipId: string;
  /** Spendable balance right now (earned minus redeemed). */
  balance: number;
  /** Total points ever earned (never decreases when reward points are spent) — use this for tier/level. */
  lifetimePoints: number;
}

/** Status sakelar fitur buku tabungan rupiah di server (keputusan tim No. 4). */
export interface SavingsConfig {
  ledgerWriteEnabled: boolean;
}

export interface SavingsWithdrawRule {
  /** true = anggota baru yang setoran terverifikasinya belum mencapai ambang. */
  isNewMember: boolean;
  verifiedDeposits: number;
  minDeposits: number;
  /** Boleh menarik menurut syarat setoran (saldo dan sakelar diperiksa terpisah). */
  eligible: boolean;
}

/** Syarat tarik per anggota pada daftar anggota komunitas (GET komunitas/:komunitasId/members, Pengurus/Petugas). Tanpa saldo. */
export type MemberWithdrawRule = Omit<SavingsWithdrawRule, 'eligible'>;

/** Saldo buku tabungan rupiah (ledger). */
export interface SavingsBalance {
  membershipId: string;
  /** Saldo dalam rupiah. */
  balance: number;
  /** true bila saldo negatif (hasil koreksi): penarikan berikutnya ditolak. */
  negative: boolean;
  /** Jumlah setoran terverifikasi atas keanggotaan ini (dari lokasi mana pun), total sepanjang waktu. */
  verifiedDepositCount: number;
  /** Syarat minimal setoran terverifikasi sebelum menarik, dari komunitas keanggotaan ini. 0 = tanpa syarat. */
  withdrawMinDeposits: number;
  /** Aturan tarik turunan: syarat setoran hanya untuk anggota baru; anggota lama (withdrawExempt) atau yang sudah mencapai ambang bebas menarik. */
  withdrawRule: SavingsWithdrawRule;
  /** Status sakelar SAVINGS_LEDGER_WRITE di server (keputusan tim No. 4). */
  ledgerWriteEnabled?: boolean;
}

export interface SavingsLedgerEntrySummary {
  id: string;
  /** Urutan buku (BigInt di database) sebagai string agar aman di JSON. */
  seq: string;
  type: 'SETORAN' | 'SALDO_AWAL' | 'PENARIKAN' | 'KOREKSI';
  /** Bertanda: setoran positif, penarikan negatif, koreksi bisa keduanya. */
  amount: number;
  balanceAfter: number;
  sourceTransactionId: string | null;
  note: string | null;
  occurredAt: string;
  createdAt: string;
}

export interface RewardRedemptionResult {
  redemptionId: string;
  rewardName: string;
  pointsSpent: number;
  balanceAfter: number;
  status: RedemptionStatus;
}

export interface RewardCatalogItemSummary {
  id: string;
  name: string;
  category: RewardCategory;
  fulfillmentMethod: RewardFulfillmentMethod;
  fulfillmentInfo: string | null;
  costPoints: number;
  stock: number | null;
  /** Stok awal (null = tanpa batas atau hadiah lama tanpa data). Naik bersama kenaikan stok. */
  initialStock: number | null;
  imageUrl: string | null;
  provider: string | null;
  expiresAt: string | null;
  isFeatured: boolean;
  isActive: boolean;
  updatedAt: string;
}

export interface RewardRedemptionSummary {
  id: string;
  membershipId: string;
  rewardId: string;
  pointsSpent: number;
  status: RedemptionStatus;
  redeemedAt: string;
  fulfilledAt: string | null;
  cancelledAt: string | null;
  cancelReason: string | null;
  deliveryNote: string | null;
  fulfillmentMethod: RewardFulfillmentMethod;
  fulfillmentInfo: string | null;
  provider: string | null;
  reward: {
    id: string;
    name: string;
    category: RewardCategory;
    fulfillmentMethod: RewardFulfillmentMethod;
    fulfillmentInfo: string | null;
    provider: string | null;
  } | null;
}

export interface ManagedRewardRedemption extends RewardRedemptionSummary {
  anggotaName: string;
  komunitasId: string;
  komunitasName: string;
}

export interface ModerationQueueItemSummary {
  id: string;
  targetType: ModerationTargetType;
  targetId: string;
  reportReason: string;
  status: ModerationStatus;
  reportedAt: string;
}

export interface KomunitasActivityLogEntry {
  id: string;
  wasteType: WasteFacility;
  totalWeightKg: number;
  createdAt: string;
  /** Tanggal timbang (null untuk data lama); diisi endpoint profil anggota. */
  weighedAt?: string | null;
  /** Only populated by the admin komunitas-profile achievements endpoint; null for self-reported deposits (no petugas). */
  petugasName?: string | null;
  anggotaName?: string | null;
}

export interface KomunitasAchievements {
  komunitasId: string;
  totalWeightKgAllTime: number;
  totalTransactions: number;
  /**
   * E02: jumlah poin EARN (seumur hidup, bukan saldo) semua keanggotaan komunitas ini; dasar lambang komunitas, sama dengan
   * totalPoints di Peringkat. Opsional hanya untuk BE lama; FE tidak lagi jatuh ke kg.
   */
  totalPointsAllTime?: number;
  activityLog: KomunitasActivityLogEntry[];
}

export interface CommunityLinkSummary {
  id: string;
  komunitasId: string;
  linkedKomunitasId: string;
  linkedKomunitasName: string;
  distanceKm: number | null;
  specialization: string | null;
  status: CommunityLinkStatus;
}

export interface KomunitasJoinRequestSummary {
  id: string;
  status: KomunitasJoinRequestStatus;
  requestedAt: string;
  resolvedAt: string | null;
  /** RT/RW pemohon (opsional). */
  rtRw?: string | null;
  komunitas: { id: string; name: string; photoUrl: string | null };
  user: { id: string; name: string; email: string; avatarUrl: string | null };
}

export interface UserSummary {
  id: string;
  name: string;
  email: string;
  phone: string | null;
  status: UserStatus;
  globalRole: GlobalRole | null;
  /** Tambahan (admin): semua peran global beserta wilayah tugasnya (null = Super Admin atau belum ada wilayah). */
  globalRoles?: { role: GlobalRole; regionScope: string | null }[];
  /** Tambahan (admin): regionScope peran global utama (`globalRole`). */
  regionScope?: string | null;
  memberships: MembershipSummary[];
  lastActiveAt: string | null;
  createdAt: string;
}

/** Item GET /users/deleted (khusus Super Admin). */
export interface DeletedUserSummary {
  id: string;
  name: string;
  email: string;
  phone: string | null;
  /** Peran terakhir: peran global yang masih tercatat, bila tidak ada peran keanggotaan terbaru. Null bila tidak ada. */
  lastRole: GlobalRole | KomunitasRole | null;
  lastKomunitasName: string | null;
  memberCode: string | null;
  deletedAt: string;
  recoverableUntil: string;
  createdAt: string;
}

/** Item GET /komunitas/attention (admin global). */
export interface KomunitasAttentionItem {
  komunitasId: string;
  name: string;
  kecamatan: string;
  /** Setoran SUBMITTED (belum dihapus) di komunitas ini. */
  pendingCount: number;
  /** Setoran SUBMITTED yang dibuat lebih dari 48 jam lalu. */
  pendingOlderThan48h: number;
  /** Tidak ada keanggotaan PETUGAS/PENGURUS berstatus ACTIVE. */
  noActiveStaff: boolean;
  suspended: boolean;
}

/** GET /komunitas/stats-admin. `deleted` null untuk Admin Wilayah. */
export interface KomunitasStatsAdmin {
  total: number;
  approved: number;
  /** PENDING + REVIEW */
  pending: number;
  rejected: number;
  suspended: number;
  deleted: number | null;
}

export interface PointsLedgerEntrySummary {
  id: string;
  type: PointsLedgerType;
  points: number;
  balanceAfter: number;
  createdAt: string;
  description: string;
  /** Setoran yang menjadi sumber entri ini (null untuk hadiah/penyesuaian). Dipakai klien untuk menampilkan nama jenis sampah dan status. */
  transactionId: string | null;
}

// ===================== Leaderboard =====================

/** `bulan`/`tahun` (Admin A3) hanya untuk papan anggota; selain itu `all_time`. */
export type LeaderboardPeriod = 'all_time' | 'bulan' | 'tahun';

/** A ranked komunitas row on the global "Top Komunitas" board. */
export interface LeaderboardKomunitasEntry {
  rank: number;
  komunitasId: string;
  name: string;
  photoUrl: string | null;
  /** Lifetime points earned across every member of this komunitas (EARN ledger entries only). */
  totalPoints: number;
  /** Lifetime waste weight collected across every transaction of this komunitas. */
  totalWeightKg: number;
  memberCount: number;
}

/** A ranked member row on the "Top Anggota" board. */
export interface LeaderboardAnggotaEntry {
  rank: number;
  membershipId: string;
  /** Full member name — the frontend abbreviates this on member-facing surfaces for privacy. */
  name: string;
  komunitasId: string;
  komunitasName: string;
  /** Verified deposit weight (kg) — the ranking metric. */
  totalWeightKg: number;
  /** Lifetime points earned by this member (EARN ledger entries only). */
  lifetimePoints: number;
}

export interface LeaderboardResult<T> {
  items: T[];
  /** The requester's own row, even when it falls outside the returned page; null for admins / non-members. */
  me: T | null;
  total: number;
  period: LeaderboardPeriod;
}

/** Public-facing profile for one member, opened from a leaderboard row (keyed by ANGGOTA membership id). */
export interface AnggotaPublicProfile {
  membershipId: string;
  /** Full member name — surfaces may abbreviate via displayName() for privacy. */
  name: string;
  avatarUrl: string | null;
  komunitasId: string;
  komunitasName: string;
  joinedAt: string;
  /** Lifetime points earned (EARN ledger entries only) — drives the rank-badge tier. */
  lifetimePoints: number;
  /** 1-based rank on the global "Top Anggota" board; null when the member isn't ranked. */
  globalRank: number | null;
  /** 1-based rank within their own komunitas's "Top Anggota" board; null when not ranked. */
  komunitasRank: number | null;
  /** Lifetime VERIFIED waste weight attributed to this member (kg, 2dp). */
  totalWeightKg: number;
  /** Count of VERIFIED transactions attributed to this member. */
  transactionCount: number;
  /** Up to 5 most recent VERIFIED transactions, newest first. */
  recentActivity: KomunitasActivityLogEntry[];
}

/** A verified deposit that can still be included in a bank-sampah cash settlement. */
export interface SettlementCandidate {
  transactionId: string;
  createdAt: string;
  anggotaName: string | null;
  pointsAwarded: number;
  /** The deposit's value at catalog prices. */
  estimatedAmount: number | null;
  /** Berat total setoran (kg). */
  totalWeightKg?: number;
  /** True bila nilai setoran Rp 0 (jenisnya belum punya harga katalog): bagiannya harus diisi manual atau setoran dikeluarkan. */
  nilaiNol?: boolean;
}

export interface SettlementSuggestionItem {
  transactionId: string;
  suggestedAmount: number;
  /** Points the deposit carries; a settlement adjusts only the rupiah, never the points. */
  currentPoints: number;
  /** True bila nilai setoran Rp 0 (belum ada harga katalog): usulan otomatis pasti 0, bagian harus diisi manual. */
  nilaiNol?: boolean;
}

export interface SettlementSuggestion {
  totalReceived: number;
  allocated: number;
  items: SettlementSuggestionItem[];
}

export interface CashSettlementItemEntry {
  transactionId: string;
  anggotaName: string | null;
  suggestedAmount: number;
  finalAmount: number;
  adjusted: boolean;
  /** Kode anggota (memberCode) pemilik setoran; null bila tanpa anggota atau belum berkode. */
  memberCode: string | null;
  /** Kode (sku) katalog tiap baris setoran, unik, urut baris. */
  lineCodes: string[];
  /** Berat setoran (kg). */
  totalWeightKg: number;
  /** Peran pencatat setoran di komunitas itu; null untuk lapor mandiri / data lama. */
  recorderRole: 'PETUGAS' | 'PENGURUS' | null;
  /** Points before / after the settlement re-valued them; null on settlements made before points followed the final amount. */
  pointsBefore: number | null;
  pointsAfter: number | null;
  /** Final differs from the suggestion by more than 30% — flagged for the pengurus. */
  flagged: boolean;
}

export type CashSettlementDestinationType = 'BANK_INDUK' | 'PENGEPUL';

/** Tujuan Setoran Bank yang pernah dipakai komunitas (GET /komunitas/:id/cash-settlements/destinations), unik, terbaru dulu. */
export interface CashSettlementDestination {
  destinationType: CashSettlementDestinationType;
  destinationName: string | null;
  lastUsedAt: string;
}

/** Halaman daftar penyelesaian (paginasi kursor): `nextCursor` = id untuk halaman berikutnya, null bila habis. */
export interface CashSettlementPage {
  items: CashSettlementEntry[];
  nextCursor: string | null;
}

export interface CashSettlementEntry {
  id: string;
  status: 'CONFIRMED' | 'CANCELLED';
  totalReceived: number;
  totalSuggested: number;
  totalFinal: number;
  /** Sisa untuk kas komunitas: uang diterima dikurangi jumlah dibagi ke anggota (tidak masuk saldo siapa pun). */
  retained: number;
  note: string | null;
  createdByName: string | null;
  confirmedAt: string;
  cancelledAt: string | null;
  /** Nama pembatal penyelesaian; null bila belum dibatalkan atau data lama. */
  cancelledByName: string | null;
  /** Alasan batal (wajib saat membatalkan; null pada penyelesaian lama). */
  cancelReason: string | null;
  destinationType: CashSettlementDestinationType | null;
  destinationName: string | null;
  /** Jumlah berat setoran dalam penyelesaian (kg). */
  totalWeightKg: number;
  /** Berat akhir di bank (kg), opsional. */
  finalWeightKg: number | null;
  /** totalWeightKg dikurangi finalWeightKg; null bila berat akhir tidak diisi. */
  weightDifferenceKg: number | null;
  bankPricePerKg: number | null;
  /** Total uang menurut bank, opsional. */
  bankTotalPrice: number | null;
  receiptPhotoUrl: string | null;
  adjustedCount: number;
  flaggedCount: number;
  items: CashSettlementItemEntry[];
}

// ===================== Penjualan (keputusan pemilik 12 Des, section 21) =====================

export type SaleChannel = 'BANK_SAMPAH_INDUK' | 'PENGEPUL';
export type SaleStatus = 'ACTIVE' | 'CANCELLED';

/** GET /komunitas/:id/sales/stock: stok per jenis = kg setoran VERIFIED dikurangi kg penjualan ACTIVE (hanya yang stoknya > 0). */
export interface SaleStockItem {
  itemId: string;
  sku: string;
  name: string;
  stokKg: number;
  /** Harga katalog per kg (saran harga jual); null bila belum ada. */
  hargaKatalogPerKg: number | null;
}

export interface SaleStock {
  items: SaleStockItem[];
  totalKg: number;
}

export interface SaleLineEntry {
  id: string;
  itemId: string;
  sku: string;
  name: string;
  quantityKg: number;
  pricePerKg: number;
  value: number;
}

export interface SalePerson {
  id: string;
  name: string;
  /** Peran di komunitas ini (KomunitasRole); null bila bukan anggota (mis. admin global). */
  role: string | null;
}

export interface SaleEntry {
  id: string;
  komunitasId: string;
  channel: SaleChannel;
  buyerName: string;
  /** Tanggal kalender WIB (YYYY-MM-DD). */
  soldAt: string;
  note: string | null;
  status: SaleStatus;
  totalKg: number;
  totalValue: number;
  createdAt: string;
  createdBy: SalePerson;
  cancelReason: string | null;
  cancelledAt: string | null;
  cancelledBy: SalePerson | null;
  lines: SaleLineEntry[];
}

/** Ringkasan bulan berjalan (WIB), hanya penjualan ACTIVE; tidak terpengaruh filter daftar. */
export interface SaleMonthSummary {
  month: string;
  count: number;
  totalKg: number;
  totalValue: number;
}

export interface SalePage {
  items: SaleEntry[];
  total: number;
  page: number;
  pageSize: number;
  summary: SaleMonthSummary;
}

export interface CreateSaleInput {
  channel: SaleChannel;
  buyerName: string;
  soldAt: string;
  note?: string;
  lines: { itemId: string; quantityKg: number; pricePerKg: number }[];
  /** Kunci idempoten: kirim ulang dengan kunci sama tidak mencatat penjualan kedua. */
  clientRequestId?: string;
}

// ===================== Pengetahuan (PR 3) =====================

export type KnowledgeKind = 'ARTIKEL' | 'PANDUAN' | 'SOP' | 'FAQ';
export type KnowledgeVisibility = 'PUBLIK' | 'KHUSUS_ANGGOTA';
export type KnowledgeStatus = 'DRAFT' | 'TAYANG' | 'ARSIP';

/** Blok konten v1 (daftar putih). Divalidasi dan dibangun ulang di server; teks selalu dirender sebagai teks. */
export type KnowledgeBlock =
  | { type: 'heading'; level: 2 | 3; text: string }
  | { type: 'paragraph'; text: string }
  | { type: 'bullets'; items: string[] }
  | { type: 'steps'; items: string[] }
  | { type: 'image'; url: string; alt: string; caption?: string }
  | { type: 'note'; text: string }
  /** Dua kolom "Boleh" dan "Jangan" (butir teks). Salah satu kolom boleh kosong, tidak keduanya. */
  | { type: 'dos_donts'; boleh: string[]; jangan: string[] }
  | { type: 'link'; url: string; label: string };

export interface KnowledgeContent {
  v: 1;
  blocks: KnowledgeBlock[];
}

/** Kode katalog sampah yang terkait: hanya kode dan nama, tanpa harga. */
export interface KnowledgeWasteCodeRef {
  code: string;
  name: string;
}

/** Bentuk yang diterima tamu (tanpa login): daftar putih field, tanpa id internal, status, visibilitas, komunitas, penulis, atau harga. */
export interface PublicKnowledgeArticle {
  slug: string;
  kind: KnowledgeKind;
  title: string;
  summary: string | null;
  coverImageUrl: string | null;
  tags: string[];
  publishedAt: string | null;
  content: KnowledgeContent;
  wasteTypes: KnowledgeWasteCodeRef[];
}

/**
 * Bentuk satu baris di DAFTAR (tamu dan anggota): tanpa isi penuh. `excerpt` = potongan paragraf pertama. `content` hanya ada pada
 * daftar jenis FAQ (jawabannya tampil langsung di akordeon).
 */
export type PublicKnowledgeListItem = Omit<PublicKnowledgeArticle, 'content'> & { excerpt: string; content?: KnowledgeContent };

// ===================== Pasar (PR 4) =====================

export type MarketProductStatus = 'DRAFT' | 'ACTIVE' | 'INACTIVE';
export type MarketProductCategory = 'OLAHAN' | 'PILAHAN';
export type MarketOwnerType = 'KOMUNITAS' | 'ANGGOTA';
export type MarketOrderStatus = 'PENDING' | 'CONFIRMED' | 'COMPLETED' | 'REJECTED' | 'CANCELLED';

/** Produk untuk anggota komunitas (daftar dan detail). Tanpa status internal, pemilik, atau nomor telepon. */
export interface MarketProductSummary {
  id: string;
  komunitasId: string;
  name: string;
  description: string | null;
  category: MarketProductCategory;
  unit: string;
  price: number;
  stock: number;
  photoUrl: string | null;
  ownerType: MarketOwnerType;
  /** Penanda "Dari olahan": dibuat dari hasil pengolahan sampah komunitas sendiri. */
  fromProcessing: boolean;
  /** Penanda "Dari olahan" untuk warga (nilai sama dengan `fromProcessing`). */
  dariOlahan: boolean;
  soldOut: boolean;
}

/** Produk untuk Pengurus (kelola): termasuk status dan pemilik. */
export interface MarketProductManage extends MarketProductSummary {
  status: MarketProductStatus;
  ownerMembershipId: string | null;
  ownerName: string | null;
  updatedAt: string;
  /** UY08: total jumlah produk ini pada pesanan berstatus PENDING. */
  pendingOrderQty?: number;
}

/** "Produk saya": hanya baca untuk anggota pemilik. */
export interface MarketMyProduct {
  id: string;
  name: string;
  unit: string;
  price: number;
  stock: number;
  photoUrl: string | null;
  status: MarketProductStatus;
  komunitasName: string;
}

export interface MarketOrderLineView {
  productId: string;
  productName: string;
  unit: string;
  unitPrice: number;
  qty: number;
  subtotal: number;
  /** Hanya untuk Pengurus: harga produk sekarang berbeda dari harga yang disepakati saat kirim. */
  priceChanged?: boolean;
  currentPrice?: number | null;
  /** Hanya untuk Pengurus: produk milik pembeli sendiri (diperiksa, tidak diblokir). */
  ownProduct?: boolean;
  /** UY08: hanya untuk Pengurus — stok dan status produk saat ini. */
  currentStock?: number | null;
  currentStatus?: MarketProductStatus | null;
}

export interface MarketOrderListItem {
  id: string;
  orderNumber: string;
  status: MarketOrderStatus;
  totalAmount: number;
  lineCount: number;
  summary: string;
  createdAt: string;
  komunitasId: string;
  komunitasName: string;
}

export interface MarketManageOrderItem {
  id: string;
  orderNumber: string;
  status: MarketOrderStatus;
  buyerName: string;
  totalAmount: number;
  lineCount: number;
  createdAt: string;
  /** Usia pesanan dalam hari penuh (untuk pesanan Menunggu konfirmasi). */
  ageDays: number;
}

export interface MarketOrderDetail {
  id: string;
  orderNumber: string;
  status: MarketOrderStatus;
  viewerRole: 'BUYER' | 'PENGURUS';
  note: string | null;
  statusReason: string | null;
  cancelledBy: 'BUYER' | 'PENGURUS' | null;
  totalAmount: number;
  createdAt: string;
  confirmedAt: string | null;
  completedAt: string | null;
  rejectedAt: string | null;
  cancelledAt: string | null;
  komunitas: { id: string; name: string };
  lines: MarketOrderLineView[];
  /** Hanya untuk Pengurus: nama pembeli dan tautan wa.me (null bila pembeli tanpa nomor). */
  buyer?: { name: string; waUrl: string | null };
  /** Hanya untuk pembeli: narahubung komunitas dan tautan wa.me (null bila nomor kosong). */
  contact?: { name: string | null; waUrl: string | null };
  /** Hanya bila dilihat pemilik produk anggota (bukan Pengurus): semua item pesanan adalah produk miliknya. */
  viewerIsProductOwner?: boolean;
}

/** GET /market/komunitas/:id/manage/orders/summary?month=YYYY-MM (bulan WIB). */
export interface MarketOrdersMonthSummary {
  month: string;
  /** Total pesanan COMPLETED yang completedAt-nya jatuh di bulan itu. */
  pendapatanBulanIni: number;
  pesananSelesai: number;
  /** Pesanan PENDING saat ini. */
  pesananBaru: number;
}

/** GET /market/me/owner-orders: pesanan yang memuat produk milik saya. `canManage` = semua item produk saya (boleh PATCH status). */
export interface MarketOwnerOrderItem extends MarketManageOrderItem {
  komunitasId: string;
  komunitasName: string;
  canManage: boolean;
  myLines: { productName: string; qty: number; subtotal: number }[];
}

export interface MarketSummary {
  /** Pesanan berjalan (Menunggu dan Dikonfirmasi) milik pengguna sebagai pembeli. */
  activeOrders: number;
  ownsProducts: boolean;
  /** Pesanan Menunggu konfirmasi yang harus diproses pengguna sebagai Pengurus. */
  pendingToProcess: number;
}

// Koreksi bertingkat (9 Des 2026): Petugas mengajukan koreksi setoran VERIFIED, Pengurus memutuskan.
export type CorrectionRequestStatus = 'PENDING' | 'APPROVED' | 'REJECTED' | 'CANCELLED';

export interface CorrectionRequestView {
  id: string;
  wasteTransactionId: string;
  komunitasId: string;
  status: CorrectionRequestStatus;
  reason: string;
  /** Body koreksi yang diusulkan (sama dengan PATCH /waste-transactions/:id/correct). */
  payload: Record<string, unknown>;
  requestedBy: { id: string; name: string };
  decidedBy: { id: string; name: string } | null;
  decidedAt: string | null;
  decisionNote: string | null;
  createdAt: string;
  updatedAt: string;
  /** Ringkasan setoran saat ini (nilai sebelum koreksi). */
  transaction: {
    id: string;
    status: string;
    date: string;
    anggotaName: string | null;
    totalWeightKg: number;
    totalValue: number;
  };
}

export interface CorrectionRequestListResponse {
  items: CorrectionRequestView[];
  total: number;
  page: number;
  pageSize: number;
}

// Pengurus tahap 1 (10 Des 2026): antrean gabungan GET /komunitas/:komunitasId/antrean (PENGURUS; PETUGAS hanya bagian setoran).
export type AntreanKind = 'SETORAN' | 'PENCAIRAN' | 'BERGABUNG' | 'KOREKSI';

export interface AntreanItem {
  kind: AntreanKind;
  id: string;
  /** Nama anggota atau pemohon. */
  title: string;
  /** Ringkasan: jenis+kg, nominal, keterangan gabung, atau alasan koreksi. */
  subtitle: string;
  /** Rupiah (setoran: nilai bila mode bukan Poin saja; pencairan: nominal). */
  amount?: number;
  /** SETORAN: perkiraan poin bila diverifikasi; tidak ada bila tanpa anggota. */
  points?: number;
  /** SETORAN dan PENCAIRAN. */
  memberCode?: string | null;
  /** PENCAIRAN: saldo tabungan rupiah anggota saat ini (0 bila belum ada baris ledger). */
  balance?: number;
  /** BERGABUNG: RT/RW pemohon (null bila tidak diisi). */
  rtRw?: string | null;
  /** PENCAIRAN: aturan anggota baru (logika sama dengan saldo tabungan); eligible=false = belum bisa disetujui. */
  withdrawRule?: SavingsWithdrawRule;
  /** SETORAN: kode (sku) katalog tiap baris. */
  lineCodes?: string[];
  /** KOREKSI. */
  anggotaName?: string | null;
  beforeKg?: number;
  afterKg?: number | null;
  requestedByName?: string;
  /** KOREKSI: FE menyembunyikan Setujui bila sama dengan pengguna sendiri. */
  requestedById?: string;
  createdAt: string;
  ageHours: number;
  flags: { atasNamaPengurus?: boolean; atasNamaPetugas?: boolean; berubahSetelahDicek?: boolean };
  /** SETORAN, pemisahan tugas: PETUGAS_SAJA = setoran milik Pengurus; PENGURUS_SAJA = setoran pribadi Petugas; null = keduanya boleh. */
  verifikasiOleh?: VerifikasiOleh;
  /** SETORAN: true bila peminta boleh memverifikasi/menolak setoran ini. FE menonaktifkan aksi dan pilih-massal bila false. */
  bisaSayaVerifikasi?: boolean;
}

export interface AntreanResponse {
  counts: { setoran: number; pencairan: number; bergabung: number; koreksi: number; total: number };
  /** Urut createdAt naik (tertua dulu). */
  items: AntreanItem[];
  oldestCreatedAt: string | null;
  /** False bila komunitas bermode Poin saja (pencairan 0). */
  pencairanAktif: boolean;
}

// ===================== Admin A1 (13 Des 2026) =====================

export type AdminQueueJenis = 'ANOMALI' | 'SETORAN_MENUNGGU' | 'PENDAFTARAN_KOMUNITAS' | 'PENUKARAN_HADIAH' | 'MODERASI_FEED';

/** GET /admin/action-queue/items. */
export interface AdminQueueItem {
  id: string;
  jenis: AdminQueueJenis;
  /** Hanya jenis ANOMALI. */
  kind: AnomalyKind | null;
  keparahan: AnomalyTingkat;
  judul: string;
  komunitasId: string | null;
  komunitasName: string | null;
  umurJam: number;
  refId: string;
  ringkasan: string;
  createdAt: string;
  data: Record<string, unknown>;
}
export interface AdminQueueItems {
  items: AdminQueueItem[];
  total: number;
  page: number;
  pageSize: number;
  perKeparahan: Record<AnomalyTingkat, number>;
  perJenis: Record<AdminQueueJenis, number>;
  perKind: Record<AnomalyKind, number>;
}

/** Body POST /admin/anomalies/review-bulk dan .../review-bulk/cancel (tanpa action/reason). */
export interface AdminAnomalyBulkInput {
  items: { komunitasId: string; kind: AnomalyKind; refId: string }[];
  action: 'DITINJAU' | 'DIABAIKAN';
  /** Wajib untuk DIABAIKAN. */
  reason?: AnomalyReason;
  reasonText?: string;
}
export interface AdminAnomalyBulkResult {
  total: number;
  berhasil: number;
  gagal: number;
  hasil: { komunitasId: string; kind: string; refId: string; ok: boolean; error?: string }[];
}

/** GET/PUT /admin/anomaly-rules. */
export interface AdminAnomalyRules {
  unusualWeightKg: number;
  pendingDays: number;
  correctionsPerDeposit: number;
  correctionsPerRecorder: number;
  /** Rupiah. */
  paperDiffTolerance: number;
  /** null = satu hari WIB (aturan lama). */
  duplicateWindowMinutes: number | null;
}
export interface AdminAnomalyRulesResponse {
  rules: AdminAnomalyRules;
  defaults: AdminAnomalyRules;
  bounds: Record<keyof AdminAnomalyRules, { min: number; max: number; int: boolean; label: string }>;
  updatedAt: string | null;
  komunitasMenimpa: number;
}

/** Selisih terhadap periode lalu (percent null bila periode lalu 0 dan sekarang tidak 0). */
export interface ReportDelta {
  abs: number;
  percent: number | null;
}

/** GET /reports/by-komunitas. */
export interface ReportByKomunitasItem {
  komunitasId: string;
  name: string;
  kecamatan: string;
  beratKg: number;
  setoran: number;
  anggota: number;
  anggotaBersetor: number;
  poin: number;
  rpBelumDiselesaikan: number;
  previous: { beratKg: number; setoran: number; anggotaBersetor: number; poin: number; rpBelumDiselesaikan: number };
  delta: Record<'beratKg' | 'setoran' | 'anggotaBersetor' | 'poin' | 'rpBelumDiselesaikan', ReportDelta>;
}
export interface ReportByKomunitas {
  dateFrom: string;
  dateTo: string;
  previous: { dateFrom: string; dateTo: string };
  items: ReportByKomunitasItem[];
}

/** GET /admin/komunitas/map. */
export interface AdminKomunitasMap {
  dateFrom: string;
  dateTo: string;
  items: {
    id: string;
    name: string;
    kecamatan: string;
    lat: number | null;
    lng: number | null;
    status: string;
    tier: 'NOL' | 'RENDAH' | 'SEDANG' | 'TINGGI';
    kgPeriode: number;
    anggota: number;
    perluPerhatian: boolean;
  }[];
  tanpaKoordinat: { id: string; name: string; kecamatan: string; status: string }[];
}

/** GET /admin/market/summary dan /admin/processing/summary. */
export interface AdminMarketSummary {
  bulan: string;
  pesananMenunggu: number;
  pesananDiproses: number;
  pesananSelesaiBulanIni: number;
  pendapatanBulanIni: number;
  produkAktif: number;
}
export interface AdminProcessingSummary {
  bulan: string;
  totalKg: number;
  jumlahCatatan: number;
  perJenis: { name: string; kg: number }[];
}

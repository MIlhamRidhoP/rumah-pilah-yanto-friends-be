export enum GlobalRole {
  SUPER_ADMIN = 'SUPER_ADMIN',
  REGIONAL_ADMIN = 'REGIONAL_ADMIN'
}

/**
 * The platform's designated Super Admin account. Whoever signs in with this email is
 * treated as Super Admin for admin-team management (creating, promoting and revoking
 * admins) even when their GlobalRole rows only say REGIONAL_ADMIN. Every other global
 * admin — Admin Wilayah — can view the admin team but not change it.
 */
export const SUPER_ADMIN_EMAIL = 'admin@greencommunity.id';

/**
 * True when a user is the platform Super Admin: either they hold the SUPER_ADMIN
 * GlobalRole, or they are the designated SUPER_ADMIN_EMAIL account. Single source of
 * truth for the "can manage the admin team" gate on both the API and the UI.
 */
export function isSuperAdminUser(
  user: { email?: string | null; globalRole?: GlobalRole | null } | null | undefined
): boolean {
  if (!user) return false;
  if (user.globalRole === GlobalRole.SUPER_ADMIN) return true;
  return (user.email ?? '').trim().toLowerCase() === SUPER_ADMIN_EMAIL;
}

export enum KomunitasRole {
  PENGURUS = 'PENGURUS',
  PETUGAS = 'PETUGAS',
  ANGGOTA = 'ANGGOTA'
}

export enum MembershipStatus {
  ACTIVE = 'ACTIVE',
  INACTIVE = 'INACTIVE'
}

export enum UserStatus {
  ACTIVE = 'ACTIVE',
  INACTIVE = 'INACTIVE',
  SUSPENDED = 'SUSPENDED',
  DELETED = 'DELETED'
}

/** How a komunitas presents rewards to its members. */
export enum RewardDisplay {
  POINTS = 'POINTS',
  RUPIAH = 'RUPIAH',
  BOTH = 'BOTH'
}

export enum VerificationStatus {
  PENDING = 'PENDING',
  REVIEW = 'REVIEW',
  APPROVED = 'APPROVED',
  REJECTED = 'REJECTED'
}

export enum WasteFacility {
  CAMPUR = 'CAMPUR',
  INSENERATOR = 'INSENERATOR',
  PLASTIK = 'PLASTIK',
  ORGANIK = 'ORGANIK',
  BESI = 'BESI',
  LOGAM = 'LOGAM',
  KERTAS = 'KERTAS',
  KACA = 'KACA',
  ELEKTRONIK = 'ELEKTRONIK',
  LAIN_LAIN = 'LAIN_LAIN',
  BIJIH_PLASTIK = 'BIJIH_PLASTIK'
}

// Alias: a waste transaction's type is one of the same facility values.
export const WasteType = WasteFacility;
export type WasteType = WasteFacility;

/**
 * WasteFacility values retired from the product surface. Historical WasteTransaction /
 * WasteTransactionLine rows may still reference them (never rewritten), but a komunitas's
 * `facilities` list must never gain one back — that's what previously let a komunitas's
 * active-facility count include types no toggle UI could ever show or clear again.
 *
 * This is the single source of truth for "is this facility retired" — both the backend
 * komunitas DTO validators (register/update) and the frontend facility-toggle UI must derive
 * their active/selectable list from this constant rather than hand-maintaining their own.
 */
export const RETIRED_WASTE_FACILITIES: readonly WasteFacility[] = [WasteFacility.CAMPUR, WasteFacility.LAIN_LAIN, WasteFacility.BIJIH_PLASTIK];

/** WasteFacility values a komunitas can currently list as an active facility (all except retired ones). */
export const ACTIVE_WASTE_FACILITIES: readonly WasteFacility[] = Object.values(WasteFacility).filter(
  (f) => !RETIRED_WASTE_FACILITIES.includes(f)
);

export enum WasteCatalogCategory {
  PLASTIK = 'PLASTIK',
  KERTAS = 'KERTAS',
  BESI = 'BESI',
  LOGAM = 'LOGAM',
  SENG_KAWAT = 'SENG_KAWAT',
  KACA = 'KACA',
  ELEKTRONIK = 'ELEKTRONIK',
  ORGANIK = 'ORGANIK',
  LAIN = 'LAIN'
}

/**
 * Which waste-catalog categories each waste facility "produces". A komunitas's catalog only
 * exposes categories reachable from a facility the komunitas currently has enabled, and
 * enabling a facility seeds that category from the platform reference catalog (see
 * WasteCatalogService.syncCatalogWithFacilities on the backend). Facilities that are pure
 * processing-side (Campur, Insenerator, Bijih Plastik — all retired) map to nothing,
 * and so does Lain-lain: LAIN stays an admin-only reference bucket, never tied to a toggle.
 *
 * Keyed by the plain WasteFacility string so both the frontend and the Prisma-typed backend
 * can pass their own enum flavor without a cast.
 */
export const FACILITY_CATALOG_CATEGORIES: Record<string, readonly WasteCatalogCategory[]> = {
  [WasteFacility.PLASTIK]: [WasteCatalogCategory.PLASTIK],
  [WasteFacility.KERTAS]: [WasteCatalogCategory.KERTAS],
  // Keputusan tim No. 60 & 67: Besi dan Logam dua jenis terpisah, masing-masing dengan daftar barangnya sendiri.
  [WasteFacility.BESI]: [WasteCatalogCategory.BESI],
  [WasteFacility.LOGAM]: [WasteCatalogCategory.LOGAM],
  [WasteFacility.KACA]: [WasteCatalogCategory.KACA],
  [WasteFacility.ELEKTRONIK]: [WasteCatalogCategory.ELEKTRONIK],
  [WasteFacility.ORGANIK]: [WasteCatalogCategory.ORGANIK]
};

/**
 * Catalog categories that are driven by a facility toggle (the union of every mapping above).
 * A komunitas's items in one of these get archived when its facility is switched off and
 * revived when it is switched back on. Categories outside this list — currently only LAIN —
 * are an admin-managed reference bucket the facility sync never touches.
 */
export const FACILITY_MANAGED_CATEGORIES: readonly WasteCatalogCategory[] = [
  ...new Set(Object.values(FACILITY_CATALOG_CATEGORIES).flat())
];

/** Distinct catalog categories reachable from a set of enabled facilities, in a stable order. */
export function catalogCategoriesForFacilities(facilities: readonly string[]): WasteCatalogCategory[] {
  const seen = new Set<WasteCatalogCategory>();
  for (const facility of facilities) {
    for (const category of FACILITY_CATALOG_CATEGORIES[facility] ?? []) seen.add(category);
  }
  return [...seen];
}

export enum UnitOfMeasure {
  KG = 'KG',
  PCS = 'PCS'
}

export enum LineDirection {
  INPUT = 'INPUT',
  OUTPUT = 'OUTPUT'
}

export enum CatalogItemStatus {
  ACTIVE = 'ACTIVE',
  PENDING = 'PENDING',
  ARCHIVED = 'ARCHIVED'
}

export enum TransactionStatus {
  DRAFT = 'DRAFT',
  SUBMITTED = 'SUBMITTED',
  VERIFIED = 'VERIFIED',
  REJECTED = 'REJECTED'
}

export enum PointsLedgerType {
  EARN = 'EARN',
  REDEEM = 'REDEEM',
  ADJUST = 'ADJUST'
}

export enum RewardCategory {
  VOUCHER = 'VOUCHER',
  SEMBAKO = 'SEMBAKO',
  DONASI = 'DONASI',
  EVENT = 'EVENT',
  PULSA = 'PULSA',
  LAINNYA = 'LAINNYA'
}

/** Keputusan tim No. 12: cara penyerahan hadiah menentukan alur proses penukaran, bukan kategori. */
export enum RewardFulfillmentMethod {
  AMBIL_DI_KOMUNITAS = 'AMBIL_DI_KOMUNITAS',
  DIGITAL = 'DIGITAL',
  PARTNER = 'PARTNER'
}

export enum RedemptionStatus {
  PENDING = 'PENDING',
  FULFILLED = 'FULFILLED',
  CANCELLED = 'CANCELLED'
}

export enum CommunityLinkStatus {
  PENDING = 'PENDING',
  CONNECTED = 'CONNECTED'
}

export enum KomunitasJoinRequestStatus {
  PENDING = 'PENDING',
  APPROVED = 'APPROVED',
  REJECTED = 'REJECTED'
}

export enum ModerationTargetType {
  POST = 'POST',
  COMMENT = 'COMMENT',
  RATING = 'RATING'
}

export enum ModerationStatus {
  PENDING = 'PENDING',
  APPROVED = 'APPROVED',
  REMOVED = 'REMOVED'
}

export enum NotificationType {
  TRANSACTION = 'TRANSACTION',
  POINTS = 'POINTS',
  VERIFICATION = 'VERIFICATION',
  MODERATION = 'MODERATION',
  DLH_SYNC = 'DLH_SYNC',
  EVENT = 'EVENT',
  SYSTEM = 'SYSTEM'
}

import type { AuthUser, GlobalRole, KomunitasRole } from '@green-community/types';

/** A Prisma `User` loaded with its `globalRoles` and (active) `memberships` + komunitas name. */
export interface UserWithRoles {
  id: string;
  email: string;
  name: string;
  avatarUrl: string | null;
  mustChangePassword?: boolean;
  globalRoles: { role: 'SUPER_ADMIN' | 'REGIONAL_ADMIN' }[];
  memberships: {
    id: string;
    komunitasId: string;
    role: 'PENGURUS' | 'PETUGAS' | 'ANGGOTA';
    memberCode: string | null;
    // M1/S5: dimuat semua status; yang INACTIVE masuk `inactiveMemberships` (baca-saja), bukan `memberships`. Kosong = dianggap ACTIVE.
    status?: 'ACTIVE' | 'INACTIVE';
    deactivatedAt?: Date | null;
    deactivatedReason?: string | null;
    // C19: bila `verificationStatus` ikut dimuat, keanggotaan di komunitas yang belum/tidak APPROVED tidak masuk ke AuthUser.
    komunitas: { name: string; verificationStatus?: string };
  }[];
}

const URUTAN_PERAN: Record<string, number> = { PENGURUS: 3, PETUGAS: 2, ANGGOTA: 1 };

/**
 * Satu entri per komunitas: orang yang punya beberapa baris INACTIVE di komunitas yang sama (mis. Petugas dan Anggota) tidak boleh
 * muncul dobel. Dipilih baris peran tertinggi; bila sama, `deactivatedAt` paling baru (null dianggap paling lama). Urutan = kemunculan pertama.
 */
function pilihNonaktifPerKomunitas<T extends { komunitasId: string; role: string; deactivatedAt?: Date | null }>(rows: T[]): T[] {
  const terpilih = new Map<string, T>();
  for (const m of rows) {
    const lama = terpilih.get(m.komunitasId);
    if (!lama) {
      terpilih.set(m.komunitasId, m);
      continue;
    }
    const selisihPeran = (URUTAN_PERAN[m.role] ?? 0) - (URUTAN_PERAN[lama.role] ?? 0);
    const selisihWaktu = (m.deactivatedAt?.getTime() ?? 0) - (lama.deactivatedAt?.getTime() ?? 0);
    if (selisihPeran > 0 || (selisihPeran === 0 && selisihWaktu > 0)) terpilih.set(m.komunitasId, m);
  }
  return [...terpilih.values()];
}

/**
 * Shapes a DB user row into the `AuthUser` the rest of the app authorizes against.
 * Shared by the login/refresh paths (AuthService) and by JwtStrategy, which re-runs it
 * on every request so role/membership changes don't wait for a re-login.
 */
export function toAuthUser(user: UserWithRoles): AuthUser {
  // "Nonaktif di komunitas X" = TIDAK ada baris ACTIVE apa pun di X. Baris peran lama yang INACTIVE akibat turun peran (Petugas ke Anggota)
  // tidak boleh membuat pengguna dianggap nonaktif selama baris peran lainnya masih ACTIVE (baris ACTIVE dihitung walau komunitasnya
  // belum APPROVED, supaya komunitas itu tidak muncul sebagai "dinonaktifkan").
  const komunitasAktif = new Set(user.memberships.filter((m) => (m.status ?? 'ACTIVE') === 'ACTIVE').map((m) => m.komunitasId));
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    avatarUrl: user.avatarUrl,
    mustChangePassword: user.mustChangePassword ?? false,
    globalRole: (user.globalRoles[0]?.role as GlobalRole) ?? null,
    memberships: user.memberships
      .filter((m) => (m.status ?? 'ACTIVE') === 'ACTIVE')
      .filter((m) => m.komunitas.verificationStatus === undefined || m.komunitas.verificationStatus === 'APPROVED')
      .map((m) => ({
        membershipId: m.id,
        komunitasId: m.komunitasId,
        komunitasName: m.komunitas.name,
        role: m.role as KomunitasRole,
        memberCode: m.memberCode
      })),
    // Keanggotaan yang dinonaktifkan Pengurus: anggota tetap bisa login dan MEMBACA datanya sendiri, semua aksi tulis ditolak.
    inactiveMemberships: pilihNonaktifPerKomunitas(
      user.memberships
        .filter((m) => m.status === 'INACTIVE' && !komunitasAktif.has(m.komunitasId))
        .filter((m) => m.komunitas.verificationStatus === undefined || m.komunitas.verificationStatus === 'APPROVED')
    ).map((m) => ({
      membershipId: m.id,
      komunitasId: m.komunitasId,
      komunitasName: m.komunitas.name,
      role: m.role as KomunitasRole,
      memberCode: m.memberCode,
      deactivatedAt: m.deactivatedAt ? m.deactivatedAt.toISOString() : null,
      deactivatedReason: m.deactivatedReason ?? null
    }))
  };
}

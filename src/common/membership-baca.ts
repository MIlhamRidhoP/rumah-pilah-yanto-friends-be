import type { AuthUser, KomunitasRole } from '@green-community/types';

export interface MembershipBaca {
  membershipId: string;
  komunitasId: string;
  role: KomunitasRole;
}

/**
 * Keanggotaan yang boleh dipakai untuk MEMBACA data milik sendiri: yang aktif ditambah yang dinonaktifkan Pengurus (keputusan 3a).
 * Keanggotaan nonaktif selalu diperlakukan sebagai ANGGOTA (hanya data pribadi), apa pun perannya, dan TIDAK boleh dipakai untuk menulis.
 */
export function membershipsUntukBaca(user: AuthUser): MembershipBaca[] {
  const aktif = user.memberships.map((m) => ({ membershipId: m.membershipId, komunitasId: m.komunitasId, role: m.role }));
  const nonaktif = (user.inactiveMemberships ?? []).map((m) => ({
    membershipId: m.membershipId,
    komunitasId: m.komunitasId,
    role: 'ANGGOTA' as KomunitasRole
  }));
  return [...aktif, ...nonaktif];
}

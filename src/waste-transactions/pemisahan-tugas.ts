import type { AuthUser } from '@green-community/types';
import type { PrismaService } from '../prisma/prisma.service';

/**
 * Pemisahan tugas verifikasi setoran, versi murni (tanpa DB) supaya daftar bisa dihitung per batch tanpa N+1.
 * Aturan sumbernya tetap `WasteTransactionsService.assertCanVerify`; fungsi di sini hanya mencerminkannya (diuji setara di spec).
 *
 * Penamaan di service lama TERTUKAR terhadap artinya, jadi dicatat di sini:
 *  - `isPetugasOnly(tx)`  = pemilik setoran (anggota yang dikreditkan) adalah PENGURUS aktif komunitas -> hanya PETUGAS yang boleh memproses.
 *  - `isPengurusOnly(tx)` = setoran pribadi PETUGAS (pemilik adalah PETUGAS aktif dan dialah pencatat/lapor mandiri) -> hanya PENGURUS.
 */
export type VerifikasiOleh = 'PETUGAS_SAJA' | 'PENGURUS_SAJA' | null;

export interface PemilikSetoran {
  /** Pengguna pemilik setoran (anggota yang dikreditkan); null bila setoran tanpa anggota. */
  ownerUserId: string | null;
  selfReported: boolean;
  metadata: unknown;
}

/** Cermin `isPetugasOnly`: pemilik setoran adalah PENGURUS aktif komunitas ini. */
export function setoranMilikPengurus(t: PemilikSetoran, ownerIsPengurus: boolean): boolean {
  return !!t.ownerUserId && ownerIsPengurus;
}

/** Cermin `isPengurusOnly`: pemilik adalah PETUGAS aktif dan dialah yang mencatat (atau lapor mandiri). */
export function setoranPribadiPetugas(t: PemilikSetoran, ownerIsPetugas: boolean): boolean {
  if (!t.ownerUserId) return false;
  const recordedBy = (t.metadata as { recordedByUserId?: string } | null)?.recordedByUserId;
  if (!t.selfReported && recordedBy !== t.ownerUserId) return false;
  return ownerIsPetugas;
}

export function labelVerifikasiOleh(petugasOnly: boolean, pengurusOnly: boolean): VerifikasiOleh {
  return petugasOnly ? 'PETUGAS_SAJA' : pengurusOnly ? 'PENGURUS_SAJA' : null;
}

/** Cermin urutan cek `assertCanVerify`: true bila `user` boleh memverifikasi/menolak setoran di komunitas itu. */
export function bolehVerifikasi(user: AuthUser, komunitasId: string, petugasOnly: boolean, pengurusOnly: boolean): boolean {
  if (user.globalRole) return true;
  const isPengurus = user.memberships.some((m) => m.komunitasId === komunitasId && m.role === 'PENGURUS');
  const isPetugas = user.memberships.some((m) => m.komunitasId === komunitasId && m.role === 'PETUGAS');
  if (!isPengurus && !isPetugas) return false;
  if (isPengurus && !petugasOnly) return true;
  if (!isPetugas) return false;
  return !pengurusOnly;
}

export interface BarisPemisahan extends PemilikSetoran {
  id: string;
  komunitasId: string;
}

export interface HasilPemisahan {
  verifikasiOleh: VerifikasiOleh;
  bisaSayaVerifikasi: boolean;
}

/**
 * Hitung pemisahan tugas banyak setoran sekaligus (tanpa N+1): satu query keanggotaan PENGURUS/PETUGAS aktif semua pemilik.
 * Pengguna tanpa peran staf (dan bukan admin global) tidak memicu query: tidak ada yang bisa mereka verifikasi.
 */
export async function hitungPemisahanTugas(
  prisma: Pick<PrismaService, 'komunitasMembership'>,
  rows: BarisPemisahan[],
  user: AuthUser
): Promise<Map<string, HasilPemisahan>> {
  const out = new Map<string, HasilPemisahan>();
  const staf = !!user.globalRole || user.memberships.some((m) => m.role === 'PENGURUS' || m.role === 'PETUGAS');
  if (!staf) {
    for (const r of rows) out.set(r.id, { verifikasiOleh: null, bisaSayaVerifikasi: false });
    return out;
  }
  const ownerIds = [...new Set(rows.map((r) => r.ownerUserId).filter((u): u is string => !!u))];
  const roles = ownerIds.length
    ? await prisma.komunitasMembership.findMany({
        where: {
          userId: { in: ownerIds },
          komunitasId: { in: [...new Set(rows.map((r) => r.komunitasId))] },
          role: { in: ['PENGURUS', 'PETUGAS'] },
          status: 'ACTIVE'
        },
        select: { userId: true, komunitasId: true, role: true }
      })
    : [];
  const key = (userId: string, komunitasId: string, role: string) => `${userId}|${komunitasId}|${role}`;
  const has = new Set(roles.map((r) => key(r.userId, r.komunitasId, r.role)));
  for (const r of rows) {
    const owner = r.ownerUserId;
    const petugasOnly = !!owner && setoranMilikPengurus(r, has.has(key(owner, r.komunitasId, 'PENGURUS')));
    const pengurusOnly = !!owner && setoranPribadiPetugas(r, has.has(key(owner, r.komunitasId, 'PETUGAS')));
    out.set(r.id, {
      verifikasiOleh: labelVerifikasiOleh(petugasOnly, pengurusOnly),
      bisaSayaVerifikasi: bolehVerifikasi(user, r.komunitasId, petugasOnly, pengurusOnly)
    });
  }
  return out;
}

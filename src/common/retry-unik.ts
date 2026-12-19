/**
 * N-7: `upsert` Prisma bukan atomik: dua permintaan paralel yang sama-sama tidak menemukan baris akan sama-sama INSERT, dan yang kalah
 * mendapat P2002 (bentrok kunci unik), atau P2034 (konflik tulis/deadlock) di dalam transaksi. Jalankan ulang `fn` (seluruh transaksi,
 * karena transaksi Postgres yang bentrok sudah batal): percobaan berikutnya melihat baris pemenang dan mengambil jalur UPDATE.
 */
const KODE_ULANG = new Set(['P2002', 'P2034']);

export async function ulangBilaBentrokUnik<T>(fn: () => Promise<T>, maksPercobaan = 4): Promise<T> {
  for (let percobaan = 1; ; percobaan += 1) {
    try {
      return await fn();
    } catch (err) {
      const kode = (err as { code?: unknown } | null)?.code;
      if (typeof kode !== 'string' || !KODE_ULANG.has(kode) || percobaan >= maksPercobaan) throw err;
    }
  }
}

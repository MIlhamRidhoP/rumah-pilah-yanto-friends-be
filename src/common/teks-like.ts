/**
 * Pencarian teks aman untuk Prisma. Prisma menerjemahkan `contains`/`startsWith`/`endsWith` dan `equals` + `mode: 'insensitive'`
 * menjadi LIKE/ILIKE TANPA meloloskan `\`, `%`, dan `_`. Akibatnya: `\` di ujung nilai memicu Postgres 22025 ("LIKE pattern must
 * not end with escape character") = 500, dan `%`/`_` bekerja sebagai wildcard. Semua nilai dari pengguna WAJIB lewat helper ini.
 */

/** Loloskan `\`, `%`, `_` agar nilai dicari apa adanya (literal). */
export function escapeLike(teks: string): string {
  return teks.replace(/[\\%_]/g, (c) => `\\${c}`);
}

/** Filter `contains` tidak peka huruf, literal. */
export function ilikeContains(teks: string): { contains: string; mode: 'insensitive' } {
  return { contains: escapeLike(teks), mode: 'insensitive' };
}

/** Filter sama persis (tidak peka huruf), literal: `%`/`_` bukan wildcard, `\` tidak merusak pola. */
export function ilikeEquals(teks: string): { equals: string; mode: 'insensitive' } {
  return { equals: escapeLike(teks), mode: 'insensitive' };
}

/** Filter `startsWith` tidak peka huruf, literal. */
export function ilikeStartsWith(teks: string): { startsWith: string; mode: 'insensitive' } {
  return { startsWith: escapeLike(teks), mode: 'insensitive' };
}

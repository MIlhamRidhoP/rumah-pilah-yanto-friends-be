/** Awalan kunci advisory lock buku tabungan; dipisah dari kunci poin (yang memakai membershipId polos). */
export const SAVINGS_LOCK_PREFIX = 'savings:';

/** Saldo berikutnya dalam rantai buku: saldo baris terakhir (menurut seq) ditambah nilai bertanda baris baru. */
export function nextBalance(previousBalance: number, signedAmount: number): number {
  return Math.round((previousBalance + signedAmount) * 100) / 100;
}

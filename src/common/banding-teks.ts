/** Pembanding urut teks per unit kode, sama dengan `sort()` bawaan: hasilnya tidak bergantung pada bahasa perangkat. */
export function bandingTeks(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

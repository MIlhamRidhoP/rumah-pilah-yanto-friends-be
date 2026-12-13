/**
 * Sakelar penulisan ledger rupiah. MATI kecuali nilainya persis string 'true'
 * (tidak diatur, kosong, 'TRUE', '1', 'yes' = mati). Bawaan mati di semua lingkungan.
 */
export function isSavingsLedgerWriteEnabled(config: { get(key: string): string | undefined }): boolean {
  return config.get('SAVINGS_LEDGER_WRITE') === 'true';
}

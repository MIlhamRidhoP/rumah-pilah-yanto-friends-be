import type { SavingsLedgerEntrySummary } from '@green-community/types';

// SavingsBalance dan SavingsLedgerEntrySummary ada di @green-community/types (dipakai FE juga).
export type SavingsEntryTypeName = 'SETORAN' | 'SALDO_AWAL' | 'PENARIKAN' | 'KOREKSI';

export interface SavingsWithdrawalResult {
  entry: SavingsLedgerEntrySummary;
  balance: number;
  /** true bila requestId yang sama sudah pernah diproses (tidak menggandakan). */
  replayed: boolean;
}

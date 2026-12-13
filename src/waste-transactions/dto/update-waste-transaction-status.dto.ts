import { IsIn, IsOptional, IsString, MaxLength } from 'class-validator';

export class UpdateWasteTransactionStatusDto {
  @IsIn(['VERIFIED', 'REJECTED'])
  status!: 'VERIFIED' | 'REJECTED';

  /** Required by the UI when rejecting — recorded as an audit trail on the transaction. */
  @IsOptional()
  @IsString()
  @MaxLength(300, { message: 'Alasan maksimal 300 karakter' })
  reason?: string;

  /**
   * SEMENTARA (K10, hanya bila SAVINGS_LEDGER_WRITE menyala): bila nilai katalog berbeda dari nilai tercatat, server menjawab 409;
   * kirim ulang dengan 'PAKAI_KATALOG' untuk menyelaraskan baris dan totalValue ke harga katalog (tercatat di AuditLog).
   */
  @IsOptional()
  @IsIn(['PAKAI_KATALOG'])
  keputusanNilai?: 'PAKAI_KATALOG';
}

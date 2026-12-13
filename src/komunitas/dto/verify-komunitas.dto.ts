import { IsIn, IsOptional, IsString, MaxLength } from 'class-validator';
import { VerificationStatus } from '@green-community/database';

const VERIFICATION_STATUSES: VerificationStatus[] = ['PENDING', 'REVIEW', 'APPROVED', 'REJECTED'];

export class VerifyKomunitasDto {
  @IsIn(VERIFICATION_STATUSES)
  status!: VerificationStatus;

  // C07: alasan tolak wajib (dicek di KomunitasService.verify); panjang sama dengan batas form admin.
  @IsOptional()
  @IsString()
  @MaxLength(300, { message: 'Catatan maksimal 300 karakter' })
  note?: string;
}

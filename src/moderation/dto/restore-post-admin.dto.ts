import { IsString, MaxLength, MinLength } from 'class-validator';

/** M7: alasan Admin menayangkan kembali post yang disembunyikan; disimpan di audit dan dikirim ke penulis. */
export class RestorePostAdminDto {
  @IsString()
  @MinLength(5, { message: 'Alasan minimal 5 karakter' })
  @MaxLength(300, { message: 'Alasan maksimal 300 karakter' })
  reason!: string;
}

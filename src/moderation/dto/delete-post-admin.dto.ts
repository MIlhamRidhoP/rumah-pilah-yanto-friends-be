import { IsOptional, IsString, MaxLength } from 'class-validator';

/** C12: alasan hapus post, disimpan di post (`moderationReason`) dan AuditLog. Opsional selama FE belum mengirimnya. */
export class DeletePostAdminDto {
  @IsOptional()
  @IsString()
  @MaxLength(300, { message: 'Alasan moderasi maksimal 300 karakter' })
  reason?: string;
}

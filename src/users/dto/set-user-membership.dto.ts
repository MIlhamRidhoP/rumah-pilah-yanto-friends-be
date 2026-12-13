import { IsIn, IsOptional, IsString, MaxLength, ValidateIf } from 'class-validator';

export class SetUserMembershipDto {
  // The komunitas to place the user in. Null (or blank) removes them from every komunitas.
  @IsOptional()
  @ValidateIf((_o, value) => value !== null)
  @IsString()
  komunitasId?: string | null;

  // Required when komunitasId is set; ignored when it is null.
  @IsOptional()
  @ValidateIf((_o, value) => value !== null)
  @IsIn(['PENGURUS', 'PETUGAS', 'ANGGOTA'])
  role?: 'PENGURUS' | 'PETUGAS' | 'ANGGOTA' | null;

  // Admin A2 (D2): alasan wajib 5..300 (dicek di controller).
  @IsOptional()
  @IsString()
  @MaxLength(300)
  reason?: string;
}

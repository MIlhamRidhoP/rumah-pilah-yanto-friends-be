import { ArrayMaxSize, ArrayMinSize, ArrayUnique, IsArray, IsIn, IsOptional, IsString, MaxLength } from 'class-validator';

export const BULK_USERS_MAX_ITEMS = 100;

/** Admin A2-D6: aktif/nonaktif/suspend banyak akun sekaligus. Alasan wajib 5..300 dicek di service; akun admin dan diri sendiri dilewati. */
export class BulkUserStatusDto {
  @IsArray()
  @ArrayMinSize(1, { message: 'Pilih minimal satu pengguna' })
  @ArrayMaxSize(BULK_USERS_MAX_ITEMS, { message: `Maksimal ${BULK_USERS_MAX_ITEMS} pengguna per aksi massal` })
  @ArrayUnique()
  @IsString({ each: true })
  userIds!: string[];

  @IsIn(['ACTIVE', 'INACTIVE', 'SUSPENDED'])
  status!: 'ACTIVE' | 'INACTIVE' | 'SUSPENDED';

  @IsOptional()
  @IsString()
  @MaxLength(300)
  reason?: string;
}

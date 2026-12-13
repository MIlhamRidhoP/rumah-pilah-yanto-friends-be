import { IsArray, IsIn, IsOptional, IsString, MinLength } from 'class-validator';

export class CreatePostDto {
  @IsOptional()
  @IsString()
  komunitasId?: string;

  @IsString()
  @MinLength(1)
  content!: string;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  mediaUrls?: string[];

  /** Tipe post. Kosong = KABAR_WARGA. PENGUMUMAN untuk Petugas/Pengurus komunitas itu atau Admin sewilayah (403 bila lain). */
  @IsOptional()
  @IsIn(['PENGUMUMAN', 'KABAR_WARGA'], { message: 'Tipe post tidak dikenal' })
  postType?: 'PENGUMUMAN' | 'KABAR_WARGA';
}

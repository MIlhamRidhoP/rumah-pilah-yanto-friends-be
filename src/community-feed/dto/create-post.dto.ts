import { ArrayMaxSize, IsArray, IsIn, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';

export class CreatePostDto {
  @IsOptional()
  @IsString()
  komunitasId?: string;

  @IsString()
  @MinLength(1)
  @MaxLength(5000, { message: 'Isi postingan maksimal 5000 karakter' })
  content!: string;

  // K1: maksimal 4; keaslian URL (milik sistem) diperiksa di CommunityFeedService.assertMediaUrls.
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(4, { message: 'Maksimal 4 foto per postingan' })
  @IsString({ each: true })
  mediaUrls?: string[];

  /** Tipe post. Kosong = KABAR_WARGA. PENGUMUMAN untuk Petugas/Pengurus komunitas itu atau Admin sewilayah (403 bila lain). */
  @IsOptional()
  @IsIn(['PENGUMUMAN', 'KABAR_WARGA'], { message: 'Tipe post tidak dikenal' })
  postType?: 'PENGUMUMAN' | 'KABAR_WARGA';
}

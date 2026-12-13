import { IsOptional, IsString, Matches, MaxLength } from 'class-validator';

export class RequestJoinDto {
  // Keputusan pemilik 10 Des: RT/RW pemohon, pola longgar (mis. "RT 08/RW 10" atau "08/10"), maks 20 karakter.
  @IsOptional()
  @IsString({ message: 'RT/RW harus berupa teks' })
  @MaxLength(20, { message: 'RT/RW maksimal 20 karakter' })
  @Matches(/^[\p{L}\p{N} .\/\-]*$/u, { message: 'RT/RW hanya boleh berisi huruf, angka, spasi, titik, garis miring, dan tanda hubung' })
  rtRw?: string;
}

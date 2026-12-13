import { IsOptional, IsString, MaxLength } from 'class-validator';

/** Admin A3: "Ingatkan Petugas". Isi salah satu: komunitasId (semua setoran menunggu di komunitas) atau transactionId (satu setoran). */
export class RemindDto {
  @IsOptional()
  @IsString()
  komunitasId?: string;

  @IsOptional()
  @IsString()
  transactionId?: string;

  /** Catatan opsional yang ikut dalam isi notifikasi. */
  @IsOptional()
  @IsString()
  @MaxLength(200, { message: 'Catatan maksimal 200 karakter' })
  note?: string;
}

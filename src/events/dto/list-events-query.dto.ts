import { QueryHalaman, QueryUkuran } from '../../common/query-validasi';
import { IsIn, IsOptional, IsString, MaxLength } from 'class-validator';

export class ListEventsQueryDto {
  @IsOptional()
  @IsIn(['upcoming', 'past'])
  when?: 'upcoming' | 'past';

  /** Filter lingkup: GLOBAL (dibuat Admin) atau KOMUNITAS (dibuat Pengurus). Kosong = keduanya. */
  @IsOptional()
  @IsIn(['GLOBAL', 'KOMUNITAS'])
  scope?: 'GLOBAL' | 'KOMUNITAS';

  /** Persempit ke event global + event komunitas ini (anggota hanya komunitasnya sendiri; selain itu 403). */
  @IsOptional()
  @IsString()
  @MaxLength(64)
  komunitasId?: string;

  @QueryHalaman()
  page?: number;

  @QueryUkuran(100)
  pageSize?: number;
}

import { IsIn, IsOptional, IsString, MaxLength } from 'class-validator';

export class ReviewQueueItemDto {
  @IsIn(['APPROVE', 'REMOVE'])
  action!: 'APPROVE' | 'REMOVE';

  // Keputusan tim No. 76: alasan baku moderator saat menghapus konten dari antrean laporan.
  @IsOptional()
  @IsString()
  @MaxLength(300)
  reason?: string;
}

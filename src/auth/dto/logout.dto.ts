import { IsIn, IsOptional } from 'class-validator';

export class LogoutDto {
  // Keputusan tim No. 30: 'device' hanya mencabut sesi perangkat ini; 'all' (bawaan untuk kompatibilitas lama) mencabut semua perangkat.
  @IsOptional()
  @IsIn(['device', 'all'])
  scope?: 'device' | 'all';
}

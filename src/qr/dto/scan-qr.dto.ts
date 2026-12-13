import { IsString, MinLength } from 'class-validator';

export class ScanQrDto {
  @IsString()
  @MinLength(1)
  code!: string;

  @IsString()
  @MinLength(1)
  komunitasId!: string;
}

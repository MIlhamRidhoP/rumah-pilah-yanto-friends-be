import { IsString } from 'class-validator';
import { SandiBaru } from '../../common/sandi';

export class ResetPasswordDto {
  @IsString()
  resetToken!: string;

  @SandiBaru()
  newPassword!: string;
}

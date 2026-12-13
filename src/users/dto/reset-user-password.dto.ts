import { IsString, MaxLength, MinLength } from 'class-validator';

export class ResetUserPasswordDto {
  @IsString()
  @MinLength(6, { message: 'Kata sandi minimal 6 karakter' })
  @MaxLength(72, { message: 'Kata sandi maksimal 72 karakter' })
  password!: string;
}

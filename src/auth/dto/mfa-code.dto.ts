import { IsString, Length } from 'class-validator';

export class MfaCodeDto {
  /** A 6-digit TOTP code, or a `xxxxx-xxxxx` recovery code. */
  @IsString()
  @Length(6, 20)
  code!: string;
}

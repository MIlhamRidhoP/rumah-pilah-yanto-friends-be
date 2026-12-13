import { IsOptional, IsString, MaxLength, MinLength } from 'class-validator';

export class DeleteAccountDto {
  // Re-auth: the current password must be re-entered because the action is irreversible.
  @IsString()
  @MinLength(1)
  password!: string;

  // Optional free-text kept on the audit log entry for product feedback.
  @IsOptional()
  @IsString()
  @MaxLength(300)
  reason?: string;
}

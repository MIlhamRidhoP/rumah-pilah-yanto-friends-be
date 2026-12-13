import { IsString } from 'class-validator';

export class RegisterEventDto {
  @IsString()
  membershipId!: string;
}

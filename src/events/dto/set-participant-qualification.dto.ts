import { IsBoolean } from 'class-validator';

export class SetParticipantQualificationDto {
  @IsBoolean({ message: 'Status memenuhi syarat harus berupa boolean' })
  qualified!: boolean;
}

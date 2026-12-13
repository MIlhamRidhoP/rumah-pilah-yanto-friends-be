import { IsIn } from 'class-validator';

export class UpdateLinkDto {
  @IsIn(['CONNECTED'])
  status!: 'CONNECTED';
}

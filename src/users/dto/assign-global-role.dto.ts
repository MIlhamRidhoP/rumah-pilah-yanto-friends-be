import { IsEnum, IsOptional, IsString } from 'class-validator';
import { GlobalRole } from '@green-community/database';

export class AssignGlobalRoleDto {
  @IsEnum(GlobalRole)
  role!: GlobalRole;

  @IsOptional()
  @IsString()
  regionScope?: string;
}

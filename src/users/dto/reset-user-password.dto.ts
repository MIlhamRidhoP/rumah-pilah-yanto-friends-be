import { SandiBaru } from '../../common/sandi';

export class ResetUserPasswordDto {
  @SandiBaru()
  password!: string;
}

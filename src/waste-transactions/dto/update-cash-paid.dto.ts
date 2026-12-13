import { IsBoolean } from 'class-validator';

export class UpdateCashPaidDto {
  /** true = mark the cash as handed over to the anggota; false = undo the mark (needed before a paid deposit can be corrected/deleted). */
  @IsBoolean()
  paid!: boolean;
}

import { IsIn, IsOptional, IsString, Matches, MaxLength } from 'class-validator';

const ALLOWED_FOLDERS = [
  'deposits',
  'feed',
  'verification',
  'misc',
  'community',
  'avatars',
  'knowledge-hub',
  'market-products',
  'cash-receipts'
] as const;

export type MediaFolder = (typeof ALLOWED_FOLDERS)[number];

export class UploadMediaDto {
  @IsOptional()
  @IsIn(ALLOWED_FOLDERS)
  folder?: MediaFolder;

  // Only used for folder 'feed' (grouped as feed/{entityId}/{date}/...). Restricted to a
  // safe charset since it becomes a literal path segment on the remote storage.
  @IsOptional()
  @IsString()
  @MaxLength(64)
  @Matches(/^[a-zA-Z0-9_-]+$/, { message: 'entityId tidak valid' })
  entityId?: string;
}

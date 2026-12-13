import { IsBoolean } from 'class-validator';

export class PublishArticleDto {
  @IsBoolean()
  isPublished!: boolean;
}

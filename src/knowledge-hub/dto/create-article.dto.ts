import { Transform } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsIn, IsNotEmpty, IsObject, IsOptional, IsString, MaxLength } from 'class-validator';

export const KNOWLEDGE_KINDS = ['ARTIKEL', 'PANDUAN', 'SOP', 'FAQ'] as const;
export const KNOWLEDGE_VISIBILITIES = ['PUBLIK', 'KHUSUS_ANGGOTA'] as const;
export const KNOWLEDGE_STATUSES = ['DRAFT', 'TAYANG', 'ARSIP'] as const;

export class CreateArticleDto {
  /** Dipangkas dulu, jadi judul berisi spasi saja dianggap kosong. */
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @IsNotEmpty({ message: 'Judul wajib diisi' })
  @MaxLength(200)
  title!: string;

  /** Konten lama (teks polos). Opsional bila `content` (blok) diisi; bila hanya `content`, body diturunkan dari teks blok. */
  @IsOptional()
  @IsString()
  @MaxLength(100000)
  body?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  summary?: string;

  @IsOptional()
  @IsIn(KNOWLEDGE_KINDS)
  kind?: (typeof KNOWLEDGE_KINDS)[number];

  @IsOptional()
  @IsIn(KNOWLEDGE_VISIBILITIES)
  visibility?: (typeof KNOWLEDGE_VISIBILITIES)[number];

  @IsOptional()
  @IsIn(KNOWLEDGE_STATUSES)
  status?: (typeof KNOWLEDGE_STATUSES)[number];

  /** Komunitas pemilik; kosong = milik pusat. */
  @IsOptional()
  @IsString()
  komunitasId?: string;

  /** `{ v: 1, blocks: [...] }`. Divalidasi dan dibangun ulang di server (lihat knowledge-blocks.ts). */
  @IsOptional()
  @IsObject()
  content?: Record<string, unknown>;

  /** Kode katalog (`sku`) terkait. */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(30)
  @IsString({ each: true })
  @MaxLength(40, { each: true })
  wasteCodes?: string[];

  /** Harus media milik sistem (folder knowledge-hub), diperiksa di service; string kosong melepas sampul. */
  @IsOptional()
  @IsString()
  @MaxLength(500)
  coverImageUrl?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @IsString({ each: true })
  @MaxLength(500, { each: true })
  imageUrls?: string[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @IsString({ each: true })
  @MaxLength(50, { each: true })
  tags?: string[];
}

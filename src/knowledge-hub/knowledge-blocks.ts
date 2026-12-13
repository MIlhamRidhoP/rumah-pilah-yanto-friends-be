/**
 * Validasi dan pembangunan ulang blok konten Pengetahuan (PR 3, P9 SEMENTARA). Fungsi murni, tanpa DB.
 * Keluaran SELALU dibangun ulang dari daftar putih (bukan meneruskan masukan): kunci tak dikenal dibuang, karakter kontrol dibuang.
 * Teks tidak pernah dianggap HTML: FE merendernya sebagai teks.
 */
import { BadRequestException } from '@nestjs/common';
import type { KnowledgeBlock, KnowledgeContent } from '@green-community/types';

export const BLOCK_LIMITS = {
  maxBlocks: 100,
  maxBytes: 200_000,
  heading: 200,
  paragraph: 5000,
  note: 1000,
  listItems: 50,
  listItemLength: 500,
  // Blok Boleh dan Jangan: butir per kolom dan panjang tiap butir.
  dosDontsItems: 20,
  dosDontsItemLength: 300,
  url: 2000,
  alt: 300,
  caption: 300,
  label: 200
} as const;

export interface SanitizeOptions {
  /** True hanya untuk URL gambar dari media milik sistem (folder knowledge-hub). */
  isOwnImageUrl: (url: string) => boolean;
}

// Karakter kontrol kecuali tab dan baris baru.
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

function fail(index: number, message: string): never {
  throw new BadRequestException(`Blok ${index + 1}: ${message}`);
}

function cleanText(
  value: unknown,
  index: number,
  field: string,
  max: number,
  opts: { multiline?: boolean; required?: boolean } = {}
): string {
  if (typeof value !== 'string') fail(index, `${field} harus berupa teks`);
  let text = value.replace(CONTROL_CHARS, '').replace(/\r\n?/g, '\n');
  if (!opts.multiline) text = text.replace(/\n+/g, ' ');
  text = text.trim();
  if ((opts.required ?? true) && text.length === 0) fail(index, `${field} wajib diisi`);
  if (text.length > max) fail(index, `${field} maksimal ${max} karakter`);
  return text;
}

function cleanUrl(value: unknown, index: number, field: string): string {
  const raw = cleanText(value, index, field, BLOCK_LIMITS.url);
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return fail(index, `${field} bukan alamat yang valid`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') fail(index, `${field} hanya boleh http atau https`);
  if (parsed.username || parsed.password) fail(index, `${field} tidak boleh memuat nama pengguna atau kata sandi`);
  return parsed.toString();
}

function cleanList(value: unknown, index: number): string[] {
  if (!Array.isArray(value)) fail(index, 'daftar butir harus berupa larik');
  if (value.length === 0) fail(index, 'daftar tidak boleh kosong');
  if (value.length > BLOCK_LIMITS.listItems) fail(index, `daftar maksimal ${BLOCK_LIMITS.listItems} butir`);
  return value.map((item) => cleanText(item, index, 'butir', BLOCK_LIMITS.listItemLength));
}

/** Satu kolom blok Boleh/Jangan: boleh kosong (artikel boleh hanya memuat satu kolom), tetapi tidak keduanya kosong. */
function cleanDosDontsColumn(value: unknown, index: number, field: string): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) fail(index, `${field} harus berupa larik`);
  if (value.length > BLOCK_LIMITS.dosDontsItems) fail(index, `${field} maksimal ${BLOCK_LIMITS.dosDontsItems} butir`);
  return value.map((item) => cleanText(item, index, `butir ${field}`, BLOCK_LIMITS.dosDontsItemLength));
}

export function sanitizeContent(input: unknown, opts: SanitizeOptions): KnowledgeContent {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new BadRequestException('Konten tidak valid');
  }
  const { v, blocks } = input as { v?: unknown; blocks?: unknown };
  if (v !== 1) throw new BadRequestException('Versi konten tidak dikenal');
  if (!Array.isArray(blocks)) throw new BadRequestException('Konten harus memuat daftar blok');
  if (blocks.length > BLOCK_LIMITS.maxBlocks) throw new BadRequestException(`Konten maksimal ${BLOCK_LIMITS.maxBlocks} blok`);

  const out: KnowledgeBlock[] = blocks.map((raw, index): KnowledgeBlock => {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return fail(index, 'bentuk blok tidak valid');
    const b = raw as Record<string, unknown>;
    switch (b.type) {
      case 'heading': {
        if (b.level !== 2 && b.level !== 3) return fail(index, 'tingkat judul harus 2 atau 3');
        return { type: 'heading', level: b.level, text: cleanText(b.text, index, 'judul', BLOCK_LIMITS.heading) };
      }
      case 'paragraph':
        return { type: 'paragraph', text: cleanText(b.text, index, 'paragraf', BLOCK_LIMITS.paragraph, { multiline: true }) };
      case 'bullets':
        return { type: 'bullets', items: cleanList(b.items, index) };
      case 'steps':
        return { type: 'steps', items: cleanList(b.items, index) };
      case 'dos_donts': {
        const boleh = cleanDosDontsColumn(b.boleh, index, 'daftar Boleh');
        const jangan = cleanDosDontsColumn(b.jangan, index, 'daftar Jangan');
        if (boleh.length === 0 && jangan.length === 0) return fail(index, 'isi minimal satu butir Boleh atau Jangan');
        return { type: 'dos_donts', boleh, jangan };
      }
      case 'note':
        return { type: 'note', text: cleanText(b.text, index, 'catatan', BLOCK_LIMITS.note, { multiline: true }) };
      case 'link':
        return { type: 'link', url: cleanUrl(b.url, index, 'tautan'), label: cleanText(b.label, index, 'teks tautan', BLOCK_LIMITS.label) };
      case 'image': {
        const url = cleanText(b.url, index, 'alamat gambar', BLOCK_LIMITS.url);
        if (!opts.isOwnImageUrl(url)) return fail(index, 'gambar hanya boleh berasal dari media sistem (unggah lewat editor)');
        const alt = cleanText(b.alt, index, 'teks alternatif', BLOCK_LIMITS.alt);
        const caption =
          b.caption === undefined || b.caption === null || b.caption === ''
            ? undefined
            : cleanText(b.caption, index, 'keterangan', BLOCK_LIMITS.caption);
        return caption ? { type: 'image', url, alt, caption } : { type: 'image', url, alt };
      }
      default:
        return fail(index, 'jenis blok tidak dikenal');
    }
  });

  const content: KnowledgeContent = { v: 1, blocks: out };
  if (Buffer.byteLength(JSON.stringify(content), 'utf8') > BLOCK_LIMITS.maxBytes) {
    throw new BadRequestException('Konten terlalu besar');
  }
  return content;
}

/** Teks polos dari blok (tanpa HTML), untuk kolom pencarian. */
export function contentToPlainText(content: KnowledgeContent): string {
  const parts: string[] = [];
  for (const block of content.blocks) {
    if (block.type === 'bullets' || block.type === 'steps') parts.push(...block.items);
    else if (block.type === 'dos_donts') parts.push(...block.boleh, ...block.jangan);
    else if (block.type === 'image') parts.push(block.alt, block.caption ?? '');
    else if (block.type === 'link') parts.push(block.label);
    else parts.push(block.text);
  }
  return parts.join(' ');
}

/** Kolom pencarian: judul, ringkasan, teks blok, tag, dan nama kode, huruf kecil, spasi dirapikan, maksimal 20 ribu karakter. */
export function buildSearchText(input: {
  title: string;
  summary?: string | null;
  content: KnowledgeContent;
  tags: string[];
  codeNames?: string[];
}): string {
  return [input.title, input.summary ?? '', contentToPlainText(input.content), input.tags.join(' '), (input.codeNames ?? []).join(' ')]
    .join(' ')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 20_000);
}

/** Konten lama (hanya `body` teks) sebagai blok paragraf di memori; `body` tidak diubah atau dihapus. */
export function legacyBodyToContent(body: string): KnowledgeContent {
  const paragraphs = body
    .replace(CONTROL_CHARS, '')
    .replace(/\r\n?/g, '\n')
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean)
    // Paragraf lebih panjang dari batas dipecah (bukan dipotong) supaya menyimpan dari editor tidak menghapus ekor teks lama.
    .flatMap((text) => {
      const parts: string[] = [];
      for (let i = 0; i < text.length; i += BLOCK_LIMITS.paragraph) parts.push(text.slice(i, i + BLOCK_LIMITS.paragraph));
      return parts;
    });
  const blocks: KnowledgeBlock[] = paragraphs.slice(0, BLOCK_LIMITS.maxBlocks).map((text) => ({ type: 'paragraph', text }));
  return { v: 1, blocks };
}

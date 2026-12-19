import { randomBytes } from 'node:crypto';
import { BadRequestException, Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { MediaFolder } from './dto/upload-media.dto';
import { STORAGE_PROVIDER, type StorageProvider } from './storage/storage-provider.interface';

export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

/** Sniff the first bytes for a real image signature — an `accept="image/*"` picker and the
 * declared mimetype are both trivially bypassable by a direct upload. */
export type ImageExtension = 'jpg' | 'png' | 'gif' | 'webp';

/** Ekstensi berkas yang DITENTUKAN dari isinya (tanda tangan gambar); null bila bukan JPEG/PNG/GIF/WebP. */
export function detectImageExtension(buf: Buffer): ImageExtension | null {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'png';
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return 'gif';
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  return null;
}

/**
 * Versi murni `MediaService.isOwnMediaUrl` dengan pembaca konfigurasi apa pun (mis. ConfigService milik service lain), supaya modul
 * yang tidak mengimpor MediaModule (AuthService untuk avatar, B05) memakai aturan yang SAMA.
 */
export function isOwnMediaUrlWith(config: { get(key: string): string | undefined }, url: string, folder: string): boolean {
  const ftp = config.get('STORAGE_DRIVER') === 'ftp';
  const port = config.get('API_PORT') ?? '3333';
  const base = ftp
    ? (config.get('STATICS_PUBLIC_URL') ?? '').replace(/\/$/, '')
    : `${(config.get('APP_PUBLIC_URL') ?? `http://localhost:${port}`).replace(/\/$/, '')}/uploads`;
  if (!base) return false;
  const prefix = `${base}/${folder}/`;
  if (!url.startsWith(prefix) || url.length <= prefix.length) return false;
  const rest = url.slice(prefix.length);
  // Sama dengan nama berkas hasil saveUpload: `<waktu>-<hex>-<nama>` dengan nama dibersihkan ke [a-zA-Z0-9._-]; tanpa garis miring, kueri, atau tanda lain.
  // Ekstensi harus gambar: berkas unggahan memakai ekstensi pilihan klien dan disajikan dari origin API, jadi `.html`/`.svg` tidak boleh lolos.
  return /^[a-zA-Z0-9][a-zA-Z0-9._-]*\.(jpe?g|png|gif|webp)$/i.test(rest);
}

/**
 * K1: URL media post feed. Bentuk simpan `feed/<entityId>/<yyyy-mm-dd>/<berkas>` (lihat MediaController); hanya URL berkas milik sistem
 * yang lolos. `javascript:`, domain luar, `..`, kueri, dan ekstensi non-gambar ditolak.
 */
export function isOwnFeedMediaUrlWith(config: { get(key: string): string | undefined }, url: unknown): boolean {
  if (typeof url !== 'string' || url.length > 600) return false;
  const ftp = config.get('STORAGE_DRIVER') === 'ftp';
  const port = config.get('API_PORT') ?? '3333';
  const base = ftp
    ? (config.get('STATICS_PUBLIC_URL') ?? '').replace(/\/$/, '')
    : `${(config.get('APP_PUBLIC_URL') ?? `http://localhost:${port}`).replace(/\/$/, '')}/uploads`;
  if (!base) return false;
  const prefix = `${base}/feed/`;
  if (!url.startsWith(prefix)) return false;
  return /^[a-zA-Z0-9_-]{1,64}\/\d{4}-\d{2}-\d{2}\/[a-zA-Z0-9][a-zA-Z0-9._-]*\.(jpe?g|png|gif|webp)$/i.test(url.slice(prefix.length));
}

function isImageBuffer(buf: Buffer): boolean {
  return detectImageExtension(buf) !== null;
}

@Injectable()
export class MediaService {
  private readonly logger = new Logger(MediaService.name);

  constructor(
    @Inject(STORAGE_PROVIDER) private readonly storage: StorageProvider,
    @Inject(ConfigService) private readonly config: { get(key: string): string | undefined }
  ) {}

  /**
   * True hanya untuk URL berkas yang BENAR-BENAR disimpan sistem ini di `folder` (mis. 'knowledge-hub'): berawalan basis publik penyimpanan
   * (lokal: `${APP_PUBLIC_URL}/uploads/`, FTP: `${STATICS_PUBLIC_URL}/`), tanpa `..`, `%`, `?`, `#`, atau garis miring terbalik. Dipakai
   * untuk menolak gambar dari alamat luar pada blok konten (PR 3, P10 SEMENTARA).
   */
  isOwnMediaUrl(url: string, folder: string): boolean {
    return isOwnMediaUrlWith(this.config, url, folder);
  }

  /**
   * N9: hapus berkas lama milik sistem saat foto diganti/dihapus. Aman: hanya URL berawalan basis publik penyimpanan DAN berada di salah
   * satu folder `folders` (mis. 'avatars', 'market-products'), tanpa `..`, `%`, `?`, `#`. Pemanggil yang memastikan berkas tidak
   * dipakai entitas lain. Kegagalan hanya dicatat (tidak menggagalkan penyimpanan data). Mengembalikan true bila penghapusan dijalankan.
   */
  async deleteOwnFile(url: string | null | undefined, folders: string[]): Promise<boolean> {
    if (!url || !this.storage.delete) return false;
    const ftp = this.config.get('STORAGE_DRIVER') === 'ftp';
    const port = this.config.get('API_PORT') ?? '3333';
    const base = ftp
      ? (this.config.get('STATICS_PUBLIC_URL') ?? '').replace(/\/$/, '')
      : `${(this.config.get('APP_PUBLIC_URL') ?? `http://localhost:${port}`).replace(/\/$/, '')}/uploads`;
    if (!base) return false;
    const folder = folders.find((f) => url.startsWith(`${base}/${f}/`));
    if (!folder) return false;
    const key = url.slice(base.length + 1);
    if (/(^|\/)\.\.?(\/|$)|[%?#\\]/.test(key) || !/\.(jpe?g|png|gif|webp)$/i.test(key)) return false;
    try {
      await this.storage.delete(key);
      return true;
    } catch (err) {
      this.logger.warn(`Gagal menghapus berkas lama ${key}: ${(err as Error).message}`);
      return false;
    }
  }

  /** Throws unless the upload is a genuine JPEG/PNG/GIF/WebP within the size cap. */
  assertValidImage(file: Express.Multer.File) {
    if (file.size > MAX_UPLOAD_BYTES) {
      throw new BadRequestException('Ukuran berkas melebihi 10 MB');
    }
    if (!file.mimetype?.startsWith('image/') || !isImageBuffer(file.buffer)) {
      throw new BadRequestException('Berkas harus berupa gambar (JPG, PNG, GIF, atau WebP)');
    }
  }

  async saveUpload(file: Express.Multer.File, folder: MediaFolder = 'misc', ...pathParts: string[]) {
    // Ekstensi ditentukan dari ISI berkas, bukan dari nama pilihan klien: berkas non-gambar ditolak dan `.html`/`.svg`/dst. tidak pernah
    // ikut tersimpan (berkas disajikan statis dari origin API). Nama asli hanya dipakai sebagai label yang sudah dibersihkan.
    const extension = detectImageExtension(file.buffer);
    if (!extension) throw new BadRequestException('Berkas harus berupa gambar (JPG, PNG, GIF, atau WebP)');
    const baseName =
      (file.originalname ?? '')
        .replace(/\.[^.]*$/, '')
        .replace(/[^a-zA-Z0-9_-]/g, '_')
        .slice(0, 80) || 'file';
    const uniqueName = `${Date.now()}-${randomBytes(6).toString('hex')}-${baseName}.${extension}`;
    const key = [folder, ...pathParts, uniqueName].join('/');
    return this.storage.save(file.buffer, key);
  }
}

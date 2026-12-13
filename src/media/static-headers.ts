const IMAGE_EXTENSION = /\.(jpe?g|png|gif|webp)$/i;

/**
 * Header untuk berkas yang disajikan dari `/uploads` (origin API): `nosniff` untuk semua berkas, dan `Content-Disposition: attachment`
 * bila ekstensinya bukan gambar (berkas lama yang terlanjur tersimpan dengan ekstensi pilihan klien tidak dieksekusi peramban).
 */
export function applyStaticHeaders(res: { setHeader(name: string, value: string): unknown }, filePath: string): void {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (!IMAGE_EXTENSION.test(filePath)) {
    res.setHeader('Content-Disposition', 'attachment');
  }
}

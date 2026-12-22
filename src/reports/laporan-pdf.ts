import { existsSync } from 'node:fs';
import { join } from 'node:path';
import PDFDocument = require('pdfkit');
import { display, type ExportColumn, type ExportColumnType, type ExportTable, type ExportValue } from '../common/export-file';

/**
 * Laporan Admin siap cetak (PDF A4): kepala berisi asal data, kotak angka utama, grafik tren, rincian, dan arti tiap angka.
 * Murni penyaji: semua angka disiapkan pemanggil.
 */
export interface DeltaAngka {
  abs: number;
  percent: number | null;
}
export interface KotakAngka {
  label: string;
  nilai: number | string;
  tipe?: ExportColumnType;
  delta?: DeltaAngka;
  /** Teks kecil di bawah angka bila tidak ada pembanding, mis. "Keadaan saat ini". */
  keterangan?: string;
}
export interface BagianLaporan extends Pick<ExportTable, 'columns' | 'rows' | 'footer'> {
  judul: string;
  keterangan?: string;
  kosong: string;
  catatan?: string;
}
export interface LaporanLengkap {
  judul: string;
  asal: { label: string; nilai: string }[];
  kotak: KotakAngka[];
  tren?: { judul: string; keterangan: string; titik: { label: string; nilai: number }[] };
  bagian: BagianLaporan[];
  arti?: { istilah: string; arti: string }[];
  kaki: string;
  /** Kertas mendatar untuk tabel berkolom banyak. */
  mendatar?: boolean;
}

const WARNA = {
  hutan: '#0A4029',
  hijau: '#157049',
  daun: '#DCEFD9',
  krem: '#F6F2E7',
  garis: '#DDD6C3',
  tinta: '#10241A',
  redup: '#55645B'
} as const;

const LOGO = 'logo-rumah-pilah-name.png';
const jalurLogo = (): string | null =>
  [join(__dirname, '..', 'mail', 'assets', LOGO), join(process.cwd(), 'src', 'mail', 'assets', LOGO)].find((p) => existsSync(p)) ?? null;

const angka = (n: number, digit = 0) => n.toLocaleString('id-ID', { minimumFractionDigits: 0, maximumFractionDigits: digit });

/** Teks pembanding: persen bila bisa dihitung; bila periode lalu nol, alasannya ditulis alih-alih dikosongkan. */
export function teksDelta(d: DeltaAngka): string {
  if (d.percent === null) return 'Periode lalu 0';
  if (d.percent === 0) return 'Sama dengan periode lalu';
  return `${d.percent > 0 ? 'Naik' : 'Turun'} ${angka(Math.abs(d.percent), 1)}%`;
}

/** Batas atas sumbu yang bulat (1, 1,5, 2, 3, 4, 5, 6, 8 kali pangkat sepuluh). */
export function batasSumbu(maks: number): number {
  if (maks <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(maks));
  return [1, 1.5, 2, 3, 4, 5, 6, 8, 10].map((k) => k * p).find((v) => v >= maks) ?? maks;
}

export function renderLaporanLengkap(l: LaporanLengkap): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'A4',
      layout: l.mendatar ? 'landscape' : 'portrait',
      margin: 40,
      bufferPages: true,
      info: { Title: l.judul, Author: 'Rumah Pilah' }
    });
    const potongan: Buffer[] = [];
    doc.on('data', (c: Buffer) => potongan.push(c));
    doc.on('end', () => resolve(Buffer.concat(potongan)));
    doc.on('error', reject);

    const kiri = 40;
    const lebar = doc.page.width - 80;
    const bawah = doc.page.height - 58;
    const biasa = (ukuran: number, warna: string = WARNA.tinta) => doc.font('Helvetica').fontSize(ukuran).fillColor(warna);
    const tebal = (ukuran: number, warna: string = WARNA.tinta) => doc.font('Helvetica-Bold').fontSize(ukuran).fillColor(warna);
    const butuh = (tinggi: number) => {
      if (doc.y + tinggi > bawah) doc.addPage();
    };

    // Kepala: logo, judul, dan asal data.
    const logo = jalurLogo();
    if (logo) doc.image(logo, kiri, 34, { height: 40 });
    tebal(18, WARNA.hutan).text(l.judul, kiri + 130, 45, { width: lebar - 130, align: 'right', lineBreak: false });
    doc.rect(kiri, 84, lebar, 2).fill(WARNA.hijau);
    const kolomAsal = (lebar - 24) / 2;
    const tinggiAsal = 12 + Math.ceil(l.asal.length / 2) * 30;
    doc.roundedRect(kiri, 96, lebar, tinggiAsal, 8).fill(WARNA.krem);
    l.asal.forEach((a, i) => {
      const x = kiri + 12 + (i % 2) * kolomAsal;
      const y = 104 + Math.floor(i / 2) * 30;
      biasa(8, WARNA.redup).text(a.label, x, y, { width: kolomAsal - 10, lineBreak: false });
      tebal(9.5).text(a.nilai, x, y + 11, { width: kolomAsal - 10, height: 12, ellipsis: true });
    });
    doc.y = 96 + tinggiAsal + 16;

    const judulBagian = (judul: string, keterangan?: string) => {
      tebal(13, WARNA.hutan).text(judul, kiri, doc.y, { width: lebar });
      if (keterangan) biasa(8.5, WARNA.redup).text(keterangan, kiri, doc.y + 2, { width: lebar });
      doc.y += 8;
    };

    // Kotak angka utama, empat per baris.
    if (l.kotak.length > 0) judulBagian('Ringkasan');
    const celah = 8;
    const lebarKotak = (lebar - celah * 3) / 4;
    const atasKotak = doc.y;
    l.kotak.forEach((k, i) => {
      const nilai = display(k.nilai, k.tipe);
      const x = kiri + (i % 4) * (lebarKotak + celah);
      const y = atasKotak + Math.floor(i / 4) * 70;
      const utama = i === 0;
      doc.roundedRect(x, y, lebarKotak, 62, 8).fill(utama ? WARNA.hutan : WARNA.daun);
      biasa(8, utama ? '#CFE6D6' : WARNA.redup).text(k.label, x + 9, y + 9, { width: lebarKotak - 18, lineBreak: false });
      const w = utama ? '#FFFFFF' : WARNA.hutan;
      let ukuran = 15;
      while (ukuran > 9 && tebal(ukuran, w).widthOfString(nilai) > lebarKotak - 18) ukuran -= 0.5;
      doc.text(nilai, x + 9, y + 23, { width: lebarKotak - 18, lineBreak: false });
      biasa(7.5, utama ? '#CFE6D6' : WARNA.redup).text(k.delta ? teksDelta(k.delta) : (k.keterangan ?? ''), x + 9, y + 45, {
        width: lebarKotak - 18,
        lineBreak: false
      });
    });
    if (l.kotak.length > 0) doc.y = atasKotak + Math.ceil(l.kotak.length / 4) * 70 + 10;

    // Grafik batang tren.
    const tren = l.tren;
    if (tren) {
      butuh(210);
      judulBagian(tren.judul, tren.keterangan);
      if (tren.titik.some((t) => t.nilai > 0)) {
        const atas = doc.y;
        const tinggi = 120;
        const sumbu = kiri + 34;
        const lebarPlot = lebar - 34;
        const maks = batasSumbu(Math.max(...tren.titik.map((t) => t.nilai)));
        for (const f of [0, 0.5, 1]) {
          const y = atas + tinggi - tinggi * f;
          doc
            .moveTo(sumbu, y)
            .lineTo(sumbu + lebarPlot, y)
            .lineWidth(0.5)
            .strokeColor(WARNA.garis)
            .stroke();
          biasa(7, WARNA.redup).text(angka(maks * f, 1), kiri, y - 3, { width: 28, align: 'right', lineBreak: false });
        }
        const langkah = lebarPlot / tren.titik.length;
        const batang = Math.min(26, langkah * 0.66);
        const tiap = Math.ceil(tren.titik.length / 12);
        tren.titik.forEach((t, i) => {
          const h = (t.nilai / maks) * tinggi;
          const x = sumbu + i * langkah + (langkah - batang) / 2;
          if (h > 0) doc.rect(x, atas + tinggi - h, batang, h).fill(WARNA.hijau);
          if (i % tiap === 0)
            biasa(7, WARNA.redup).text(t.label, sumbu + i * langkah + langkah / 2 - 25, atas + tinggi + 5, {
              width: 50,
              align: 'center',
              lineBreak: false
            });
        });
        doc.y = atas + tinggi + 26;
      } else {
        biasa(9, WARNA.redup).text('Belum ada setoran pada periode ini.', kiri, doc.y);
        doc.y += 12;
      }
    }

    // Tabel rincian; kepala tabel diulang di halaman baru.
    for (const b of l.bagian) {
      butuh(110);
      judulBagian(b.judul, b.keterangan);
      if (b.rows.length === 0) {
        biasa(9, WARNA.redup).text(b.kosong, kiri, doc.y);
        doc.y += 14;
        continue;
      }
      const kanan = b.columns.map((k) => Boolean(k.type && k.type !== 'text'));
      const bobot = b.columns.map((k, i) => k.width ?? (kanan[i] ? 12 : 20));
      const jumlah = bobot.reduce((a, w) => a + w, 0);
      const lebarKolom = bobot.map((w) => (w / jumlah) * lebar);
      const sel = (r: Record<string, ExportValue>) =>
        b.columns.map((k: ExportColumn) => (r[k.key] === null ? (k.kosong ?? '') : display(r[k.key], k.type)));
      const kepala = b.columns.map((k) => k.header);
      const gambar = (isi: string[], jenis: 'kepala' | 'baris' | 'total', belang = false, sisakan = 0) => {
        const huruf = () => doc.font(jenis === 'baris' ? 'Helvetica' : 'Helvetica-Bold').fontSize(8.5);
        huruf();
        const h = Math.max(...isi.map((t, i) => doc.heightOfString(t || ' ', { width: lebarKolom[i] - 12 }))) + 9;
        if (doc.y + h + sisakan > bawah) {
          doc.addPage();
          if (jenis !== 'kepala') gambar(kepala, 'kepala');
        }
        const y = doc.y;
        const latar = jenis === 'kepala' ? WARNA.hutan : jenis === 'total' ? WARNA.daun : belang ? '#FBF9F3' : null;
        if (latar) doc.rect(kiri, y, lebar, h).fill(latar);
        huruf().fillColor(jenis === 'kepala' ? '#FFFFFF' : WARNA.tinta);
        let x = kiri;
        isi.forEach((t, i) => {
          doc.text(t, x + 6, y + 5, { width: lebarKolom[i] - 12, align: kanan[i] ? 'right' : 'left' });
          x += lebarKolom[i];
        });
        doc.y = y + h;
      };
      gambar(kepala, 'kepala');
      // Baris terakhir ikut pindah halaman bila baris Total tidak muat, supaya Total tidak berdiri sendiri.
      const ruangTotal = b.footer ? 24 : 0;
      b.rows.forEach((r, i) => gambar(sel(r), 'baris', i % 2 === 1, i === b.rows.length - 1 ? ruangTotal : 0));
      if (b.footer) gambar(sel(b.footer), 'total');
      if (b.catatan) biasa(8, WARNA.redup).text(b.catatan, kiri, doc.y + 5, { width: lebar });
      doc.y += 18;
    }

    // Arti tiap angka.
    if (l.arti?.length) {
      butuh(150);
      judulBagian('Arti angka di laporan ini');
    }
    for (const a of l.arti ?? []) {
      butuh(28);
      tebal(8.5).text(`${a.istilah}: `, kiri, doc.y, { width: lebar, continued: true });
      doc.font('Helvetica').fillColor(WARNA.redup).text(a.arti);
      doc.y += 4;
    }

    // Kaki halaman ditulis di area margin; margin bawah dinolkan dulu supaya pdfkit tidak menambah halaman kosong.
    const rentang = doc.bufferedPageRange();
    for (let i = 0; i < rentang.count; i++) {
      doc.switchToPage(rentang.start + i);
      doc.page.margins.bottom = 0;
      const y = doc.page.height - 34;
      biasa(7.5, WARNA.redup).text(l.kaki, kiri, y, { width: lebar - 90, height: 10, ellipsis: true });
      doc.text(`Halaman ${i + 1} dari ${rentang.count}`, kiri + lebar - 90, y, { width: 90, align: 'right', lineBreak: false });
    }
    doc.end();
  });
}

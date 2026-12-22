import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import ExcelJS = require('exceljs');
import { renderCsv, renderPdf, renderXlsx, type ExportTable } from '../common/export-file';
import { renderLaporanCsv, renderLaporanXlsx, titikTren, type IsiLaporanLengkap } from './laporan-lengkap';
import { batasSumbu, renderLaporanLengkap, teksDelta } from './laporan-pdf';

const halaman = (b: Buffer) => (b.toString('latin1').match(/\/Type \/Page\b(?!s)/g) ?? []).length;
const tabel = (n: number): ExportTable => ({
  title: 'Uji',
  columns: [
    { key: 'nama', header: 'Nama' },
    { key: 'n', header: 'Jumlah', type: 'num' },
    { key: 'p', header: 'Perubahan', type: 'pct', kosong: 'Periode lalu 0' }
  ],
  rows: Array.from({ length: n }, (_, i) => ({ nama: `Baris ${i + 1}`, n: i % 2 ? 1.5 : 53, p: null }))
});
const isi = (n = 3): IsiLaporanLengkap => ({
  judul: 'Laporan Bank Sampah',
  asal: [{ label: 'Cakupan data', nilai: 'Semua komunitas' }],
  kolomCsv: [{ header: 'Cakupan', nilai: 'Semua komunitas' }],
  kaki: 'Rumah Pilah',
  kotak: [{ label: 'Berat terkumpul', nilai: 12.5, tipe: 'beratKg', delta: { abs: 12.5, percent: null } }],
  tren: { judul: 'Tren', keterangan: 'Per hari', titik: [{ label: '1 Des', nilai: 12.5 }] },
  bagian: [{ judul: 'Rincian', columns: tabel(1).columns, rows: tabel(n).rows, footer: { nama: 'Total', n: 54.5 }, kosong: 'Kosong' }],
  arti: [{ istilah: 'Berat', arti: 'berat setoran.' }]
});

describe('penyaji laporan', () => {
  it('nomor halaman tidak menambah halaman kosong', async () => {
    assert.equal(halaman(await renderPdf(tabel(5))), 1);
    assert.equal(halaman(await renderLaporanLengkap(isi())), 1);
    assert.ok(halaman(await renderLaporanLengkap(isi(120))) >= 3);
    assert.equal(
      halaman(await renderLaporanLengkap({ ...isi(), bagian: [{ ...isi().bagian[0], rows: [] }], tren: undefined, arti: undefined })),
      1
    );
  });

  it('teks perubahan menjelaskan periode lalu yang nol', () => {
    assert.equal(teksDelta({ abs: 5, percent: null }), 'Periode lalu 0');
    assert.equal(teksDelta({ abs: 0, percent: 0 }), 'Sama dengan periode lalu');
    assert.equal(teksDelta({ abs: -2, percent: -38.6 }), 'Turun 38,6%');
    assert.equal(teksDelta({ abs: 2, percent: 12 }), 'Naik 12%');
  });

  it('batas sumbu bulat dan tidak di bawah nilai terbesar', () => {
    for (const [n, b] of [
      [0, 1],
      [260, 300],
      [100, 100],
      [0.7, 0.8],
      [951, 1000]
    ])
      assert.ok(Math.abs(batasSumbu(n) - b) < 1e-9, `${n}`);
  });

  it('Excel: kepala dibekukan, bisa disaring, angka tetap angka, nilai kosong dijelaskan', async () => {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load((await renderXlsx({ ...tabel(2), asal: [{ label: 'Cakupan data', nilai: 'Semua' }] })) as never);
    const ws = wb.worksheets[0];
    assert.equal(ws.getCell('B2').value, 'Semua');
    const kepala = (ws.views[0] as { ySplit: number }).ySplit;
    assert.equal(ws.getRow(kepala).getCell(1).value, 'Nama');
    assert.ok(ws.autoFilter);
    assert.equal(ws.getRow(kepala + 1).getCell(2).value, 53);
    assert.equal(ws.getRow(kepala + 1).getCell(2).numFmt, '#,##0');
    assert.equal(ws.getRow(kepala + 1).getCell(3).value, 'Periode lalu 0');

    const lengkap = new ExcelJS.Workbook();
    await lengkap.xlsx.load((await renderLaporanXlsx(isi())) as never);
    assert.deepEqual(
      lengkap.worksheets.map((w) => w.name),
      ['Ringkasan', 'Tren berat', 'Rincian']
    );
  });

  it('CSV: kolom asal data di tiap baris, nilai null tetap kosong', () => {
    const baris = renderCsv({ ...tabel(1), kolomCsv: [{ header: 'Cakupan', nilai: 'Semua' }] })
      .toString('utf8')
      .split('\r\n');
    assert.match(baris[0], /Nama,Jumlah,Perubahan,Cakupan$/);
    assert.equal(baris[1], 'Baris 1,53,,Semua');
    const panjang = renderLaporanCsv(isi(1)).toString('utf8').split('\r\n');
    assert.match(panjang[0], /Bagian,Nama,Keterangan,Ukuran,Nilai,Satuan,Cakupan$/);
    assert.ok(panjang.includes('Rincian,Baris 1,,Jumlah,53,,Semua komunitas'));
  });

  it('tren: hari tanpa setoran tetap ada; rentang panjang dikelompokkan', () => {
    const t = titikTren([{ period: '2026-12-02', totalWeightKg: 5 }], new Date('2026-11-30T17:00:00Z'), new Date('2026-12-03T10:00:00Z'));
    assert.deepEqual(
      t.titik.map((x) => x.nilai),
      [0, 5, 0]
    );
    assert.equal(titikTren([], new Date('2026-09-30T17:00:00Z'), new Date('2026-12-22T10:00:00Z')).satuan, 'pekan');
    const tahun = titikTren(
      [{ period: '2026-01-31', totalWeightKg: 2 }],
      new Date('2025-12-31T17:00:00Z'),
      new Date('2026-12-22T10:00:00Z')
    );
    assert.deepEqual([tahun.satuan, tahun.titik.length, tahun.titik[0].nilai], ['bulan', 12, 2]);
  });
});

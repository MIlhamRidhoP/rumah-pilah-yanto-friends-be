import ExcelJS = require('exceljs');
import type { AuthUser } from '@green-community/types';
import { regionScopeForActor } from '../common/admin-wilayah';
import type { PrismaService } from '../prisma/prisma.service';
import { wasteTypeText } from '../waste-transactions/waste-type-label';
import { renderCsv, tulisTabel, XLSX_FORMAT, type ExportColumnType, type ExportValue } from '../common/export-file';
import { teksDelta, type DeltaAngka, type LaporanLengkap } from './laporan-pdf';
import { deltaOf, parseReportRange, type ReportsService, type ReportSummary } from './reports.service';

const HARI_MS = 86_400_000;
const WIB = { timeZone: 'Asia/Jakarta' } as const;
const kunciHari = (d: Date) => d.toLocaleDateString('en-CA', WIB);
const tanggal = (d: Date) => d.toLocaleDateString('id-ID', { ...WIB, day: 'numeric', month: 'short', year: 'numeric' });
const tanggalPendek = (d: Date) => d.toLocaleDateString('id-ID', { ...WIB, day: 'numeric', month: 'short' });
const rentang = (a: Date, b: Date) => `${tanggal(a)} s.d. ${tanggal(b)}`;
const bulat = (n: number) => n.toLocaleString('id-ID', { maximumFractionDigits: 0 });
const jumlah = <T>(xs: T[], f: (x: T) => number) => xs.reduce((a, x) => a + f(x), 0);

/** Kelompokkan berat harian supaya grafik tetap terbaca: harian sampai 45 hari, per 7 hari sampai 200 hari, selebihnya per bulan. */
export function titikTren(harian: { period: string; totalWeightKg: number }[], from: Date, to: Date) {
  const berat = new Map(harian.map((h) => [h.period, h.totalWeightKg]));
  const hari: Date[] = [];
  // Mulai dari tengah hari WIB agar penambahan 24 jam tidak pernah melompati tanggal.
  for (let t = new Date(`${kunciHari(from)}T12:00:00+07:00`); kunciHari(t) <= kunciHari(to); t = new Date(t.getTime() + HARI_MS))
    hari.push(t);
  const satuan = hari.length <= 45 ? 'hari' : hari.length <= 200 ? 'pekan' : 'bulan';
  const titik = new Map<string, { label: string; nilai: number }>();
  hari.forEach((d, i) => {
    const kunci = satuan === 'hari' ? kunciHari(d) : satuan === 'pekan' ? String(Math.floor(i / 7)) : kunciHari(d).slice(0, 7);
    const e = titik.get(kunci) ?? {
      label: satuan === 'bulan' ? d.toLocaleDateString('id-ID', { ...WIB, month: 'short', year: '2-digit' }) : tanggalPendek(d),
      nilai: 0
    };
    e.nilai += berat.get(kunciHari(d)) ?? 0;
    titik.set(kunci, e);
  });
  return { satuan, titik: [...titik.values()].map((t) => ({ ...t, nilai: Math.round(t.nilai * 100) / 100 })) };
}

export interface AsalLaporan {
  asal: { label: string; nilai: string }[];
  kolomCsv: { header: string; nilai: string }[];
  kaki: string;
}

/** Asal data yang sama di semua ekspor laporan: periode, pembanding, cakupan, pembuat, dan waktu dibuat. */
export async function susunAsalLaporan(
  prisma: PrismaService,
  user: AuthUser,
  r: ReturnType<typeof parseReportRange>,
  komunitasId?: string,
  denganPembanding = true
): Promise<AsalLaporan> {
  const [pembuat, wilayah, komunitas] = await Promise.all([
    prisma.user.findUnique({ where: { id: user.id }, select: { name: true } }),
    regionScopeForActor(prisma, user.id),
    komunitasId ? prisma.komunitas.findUnique({ where: { id: komunitasId }, select: { name: true, kecamatan: true } }) : null
  ]);
  const cakupan = komunitas
    ? `${komunitas.name}, Kec. ${komunitas.kecamatan}`
    : wilayah
      ? `Semua komunitas di Kec. ${wilayah}`
      : 'Semua komunitas di semua kecamatan';
  const dibuat = `${new Date().toLocaleString('id-ID', { ...WIB, dateStyle: 'medium', timeStyle: 'short' })} WIB`;
  return {
    asal: [
      { label: 'Periode laporan', nilai: rentang(r.from, r.to) },
      ...(denganPembanding ? [{ label: 'Dibandingkan dengan', nilai: rentang(r.previous.from, r.previous.to) }] : []),
      { label: 'Cakupan data', nilai: cakupan },
      { label: 'Sumber data', nilai: 'Catatan aplikasi Rumah Pilah' },
      { label: 'Dibuat oleh', nilai: `${pembuat?.name ?? 'Admin'} (${wilayah ? 'Admin Wilayah' : 'Super Admin'})` },
      { label: 'Waktu dibuat', nilai: dibuat }
    ],
    kolomCsv: [
      { header: 'Periode mulai', nilai: kunciHari(r.from) },
      { header: 'Periode selesai', nilai: kunciHari(r.to) },
      { header: 'Cakupan', nilai: cakupan }
    ],
    kaki: `Rumah Pilah | ${cakupan} | ${rentang(r.from, r.to)} | Dibuat ${dibuat}`
  };
}

export type IsiLaporanLengkap = LaporanLengkap & Required<Pick<LaporanLengkap, 'tren' | 'arti'>> & Pick<AsalLaporan, 'kolomCsv'>;

/** Kumpulkan isi laporan lengkap dari sumber angka yang sama dengan halaman Laporan (pagar wilayah ditegakkan ReportsService). */
export async function susunLaporanLengkap(
  reports: ReportsService,
  prisma: PrismaService,
  user: AuthUser,
  q: { dateFrom?: string; dateTo?: string; komunitasId?: string }
): Promise<IsiLaporanLengkap> {
  const r = parseReportRange(q.dateFrom, q.dateTo);
  const df = r.from.toISOString();
  const dt = r.to.toISOString();
  const opts = { komunitasId: q.komunitasId };
  // Pagar wilayah lebih dulu: komunitas di luar wilayah ditolak sebelum namanya dibaca.
  const s = (await reports.getSummary(df, dt, user.id, { ...opts, compare: 'prev' })) as Required<ReportSummary>;
  const [perKomunitas, perJenis, jual, olah, harian, asal] = await Promise.all([
    reports.getByKomunitas(df, dt, user.id, opts),
    reports.getByWasteType(df, dt, user.id, { ...opts, compare: 'prev' }) as Promise<
      { wasteType: string; totalWeightKg: number; percentage: number; previousWeightKg: number; deltaPercent: number | null }[]
    >,
    reports.getSales(df, dt, user.id, opts),
    reports.getProcessing(df, dt, user.id, opts),
    reports.getTrendHarian(r.from, r.to, user.id, q.komunitasId),
    susunAsalLaporan(prisma, user, r, q.komunitasId)
  ]);
  const tren = titikTren(harian, r.from, r.to);
  const aktif = perKomunitas.items.filter((k) => k.setoran > 0);
  const diam = perKomunitas.items.length - aktif.length;
  const jenis = perJenis.filter((j) => j.totalWeightKg > 0 || j.previousWeightKg > 0);
  const saatIni = 'Keadaan saat ini';

  return {
    judul: 'Laporan Bank Sampah',
    ...asal,
    kotak: [
      { label: 'Berat terkumpul', nilai: s.totalWeightKg, tipe: 'beratKg', delta: s.delta.totalWeightKg },
      { label: 'Jumlah setoran', nilai: s.totalTransactions, tipe: 'int', delta: s.delta.totalTransactions },
      { label: 'Poin diberikan', nilai: s.totalPointsAwarded, tipe: 'int', delta: s.delta.totalPointsAwarded },
      { label: 'Uang dibayarkan', nilai: s.totalCashPaid, tipe: 'rp', delta: s.delta.totalCashPaid },
      { label: 'Uang belum diselesaikan', nilai: s.totalCashPending, tipe: 'rp', delta: s.delta.totalCashPending },
      { label: 'Komunitas aktif', nilai: s.totalActiveKomunitas, tipe: 'int', keterangan: saatIni },
      { label: 'Anggota', nilai: s.totalAnggota, tipe: 'int', keterangan: saatIni },
      { label: 'Rata-rata per setoran', nilai: rata(s), tipe: 'beratKg', delta: rataDelta(s) }
    ],
    tren: { judul: 'Tren berat sampah masuk', keterangan: `Kilogram per ${tren.satuan}, ${rentang(r.from, r.to)}`, titik: tren.titik },
    bagian: [
      {
        judul: 'Rincian per komunitas',
        keterangan: 'Diurutkan dari berat terbesar.',
        columns: [
          { key: 'name', header: 'Komunitas', width: 30 },
          { key: 'kecamatan', header: 'Kecamatan', width: 18 },
          { key: 'beratKg', header: 'Berat', type: 'beratKg', width: 15 },
          { key: 'setoran', header: 'Setoran', type: 'int', width: 11 },
          { key: 'penyetor', header: 'Penyetor', type: 'int', width: 11 },
          { key: 'poin', header: 'Poin', type: 'int', width: 11 },
          { key: 'rp', header: 'Belum diselesaikan', type: 'rp', width: 20 }
        ],
        rows: aktif.map((k) => ({
          name: k.name,
          kecamatan: k.kecamatan,
          beratKg: k.beratKg,
          setoran: k.setoran,
          penyetor: k.anggotaBersetor,
          poin: k.poin,
          rp: k.rpBelumDiselesaikan
        })),
        footer: {
          name: 'Total',
          beratKg: jumlah(aktif, (k) => k.beratKg),
          setoran: jumlah(aktif, (k) => k.setoran),
          penyetor: jumlah(aktif, (k) => k.anggotaBersetor),
          poin: jumlah(aktif, (k) => k.poin),
          rp: jumlah(aktif, (k) => k.rpBelumDiselesaikan)
        },
        kosong: 'Belum ada setoran pada periode ini.',
        catatan: diam > 0 ? `${bulat(diam)} komunitas aktif lain belum mencatat setoran pada periode ini.` : undefined
      },
      {
        judul: 'Komposisi jenis sampah',
        columns: [
          { key: 'jenis', header: 'Jenis', width: 28 },
          { key: 'beratKg', header: 'Berat', type: 'beratKg', width: 17 },
          { key: 'porsi', header: 'Porsi', type: 'pct', width: 12 },
          { key: 'laluKg', header: 'Periode lalu', type: 'beratKg', width: 17 },
          { key: 'perubahan', header: 'Perubahan', type: 'pct', width: 24, kosong: 'Periode lalu 0' }
        ],
        rows: jenis.map((j) => ({
          jenis: wasteTypeText(j.wasteType),
          beratKg: j.totalWeightKg,
          porsi: j.percentage,
          laluKg: j.previousWeightKg,
          perubahan: j.deltaPercent
        })),
        footer: {
          jenis: 'Total',
          beratKg: jumlah(jenis, (j) => j.totalWeightKg),
          laluKg: jumlah(jenis, (j) => j.previousWeightKg)
        },
        kosong: 'Belum ada berat yang tercatat pada periode ini.'
      },
      {
        judul: 'Penjualan sampah terpilah',
        keterangan: `${bulat(jual.total.penjualan)} penjualan. Penjualan yang dibatalkan tidak dihitung.`,
        columns: [
          { key: 'name', header: 'Jenis', width: 40 },
          { key: 'kg', header: 'Berat', type: 'beratKg', width: 20 },
          { key: 'nilai', header: 'Nilai', type: 'rp', width: 24 }
        ],
        rows: jual.perJenis.map((j) => ({ name: j.name, kg: j.kg, nilai: j.nilai })),
        footer: { name: 'Total', kg: jual.total.kg, nilai: jual.total.nilai },
        kosong: 'Belum ada penjualan pada periode ini.'
      },
      {
        judul: 'Hasil olahan',
        columns: [
          { key: 'name', header: 'Jenis olahan', width: 40 },
          { key: 'catatan', header: 'Catatan', type: 'int', width: 20 },
          { key: 'kg', header: 'Berat', type: 'beratKg', width: 24 }
        ],
        rows: olah.perJenis.map((o) => ({ name: o.name, catatan: o.catatan, kg: o.kg })),
        footer: { name: 'Total', catatan: olah.total.catatan, kg: olah.total.kg },
        kosong: 'Belum ada hasil olahan pada periode ini.'
      }
    ],
    arti: [
      {
        istilah: 'Berat terkumpul dan jumlah setoran',
        arti: 'setoran yang sudah diverifikasi dan yang masih menunggu verifikasi, menurut tanggal timbang (WIB).'
      },
      { istilah: 'Poin diberikan', arti: 'semua poin yang diterima anggota pada periode ini, termasuk poin dari event.' },
      { istilah: 'Uang dibayarkan', arti: 'uang setoran yang sudah ditandai dibayar oleh komunitas.' },
      { istilah: 'Uang belum diselesaikan', arti: 'nilai setoran yang sudah diverifikasi tetapi belum ditandai dibayar.' },
      { istilah: 'Komunitas aktif dan anggota', arti: 'jumlah saat laporan dibuat, bukan jumlah pada periode laporan.' },
      {
        istilah: 'Penyetor',
        arti: 'anggota yang menyetor sedikitnya satu kali. Orang yang menyetor di dua komunitas dihitung di keduanya.'
      }
    ]
  };
}

const SATUAN: Partial<Record<ExportColumnType, string>> = { beratKg: 'kg', kg: 'kg', rp: 'Rp', pct: '%' };

/** Excel laporan lengkap: lembar Ringkasan (asal data, angka utama, arti), Tren, lalu satu lembar per bagian. */
export async function renderLaporanXlsx(l: IsiLaporanLengkap): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Rumah Pilah';
  wb.created = new Date();
  const ws = wb.addWorksheet('Ringkasan');
  let no = 1;
  const baris = (isi: ExportValue[], gaya: Partial<ExcelJS.Font> = {}) => {
    const r = ws.getRow(no++);
    isi.forEach((v, i) => {
      r.getCell(i + 1).value = v ?? null;
      r.getCell(i + 1).font = gaya;
    });
    return r;
  };
  baris([l.judul], { bold: true, size: 16, color: { argb: 'FF0A4029' } });
  for (const a of l.asal) baris([a.label, a.nilai]);
  no++;
  baris(['Angka utama', 'Nilai', 'Dibanding periode lalu'], { bold: true });
  for (const k of l.kotak) {
    const r = baris([k.label, k.nilai, k.delta ? teksDelta(k.delta) : k.keterangan]);
    const f = k.tipe && XLSX_FORMAT[k.tipe];
    if (f) r.getCell(2).numFmt = f;
    r.getCell(2).alignment = { horizontal: 'right' };
  }
  no++;
  baris(['Arti angka'], { bold: true });
  for (const a of l.arti) baris([a.istilah, a.arti]);
  ws.getColumn(1).width = 36;
  ws.getColumn(2).width = 34;
  ws.getColumn(3).width = 28;

  tulisTabel(
    wb.addWorksheet('Tren berat'),
    {
      columns: [
        { key: 'label', header: 'Mulai tanggal', width: 18 },
        { key: 'nilai', header: 'Berat', type: 'beratKg', width: 16 }
      ],
      rows: l.tren.titik
    },
    1
  );
  for (const b of l.bagian) {
    const lembar = wb.addWorksheet(b.judul.slice(0, 31));
    const rows = b.rows.length > 0 ? b.rows : [{ [b.columns[0].key]: b.kosong }];
    tulisTabel(lembar, { columns: b.columns, rows, footer: b.rows.length > 0 ? b.footer : undefined }, 1);
  }
  return Buffer.from((await wb.xlsx.writeBuffer()) as ArrayBuffer);
}

/** CSV laporan lengkap: satu tabel panjang (satu angka per baris) supaya semua bagian muat dan mudah disaring. */
export function renderLaporanCsv(l: IsiLaporanLengkap): Buffer {
  const rows: Record<string, ExportValue>[] = l.kotak.map((k) => ({
    bagian: 'Ringkasan',
    nama: k.label,
    ukuran: k.label,
    nilai: k.nilai,
    satuan: (k.tipe && SATUAN[k.tipe]) ?? ''
  }));
  for (const t of l.tren.titik) rows.push({ bagian: l.tren.judul, nama: t.label, ukuran: 'Berat', nilai: t.nilai, satuan: 'kg' });
  for (const b of l.bagian) {
    const teks = b.columns.filter((c) => !c.type || c.type === 'text');
    for (const r of b.rows)
      for (const c of b.columns)
        if (c.type && c.type !== 'text' && typeof r[c.key] === 'number')
          rows.push({
            bagian: b.judul,
            nama: r[teks[0].key],
            keterangan: teks
              .slice(1)
              .map((k) => r[k.key])
              .join(', '),
            ukuran: c.header,
            nilai: r[c.key],
            satuan: SATUAN[c.type] ?? ''
          });
  }
  return renderCsv({
    title: l.judul,
    columns: ['Bagian', 'Nama', 'Keterangan', 'Ukuran', 'Nilai', 'Satuan'].map((header) => ({ key: header.toLowerCase(), header })),
    rows,
    kolomCsv: l.kolomCsv
  });
}

const rata = (s: { totalWeightKg: number; totalTransactions: number }) =>
  s.totalTransactions ? Math.round((s.totalWeightKg / s.totalTransactions) * 100) / 100 : 0;

function rataDelta(s: Required<ReportSummary>): DeltaAngka {
  return deltaOf(rata(s), rata(s.previous));
}

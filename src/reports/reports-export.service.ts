import { BadRequestException, Injectable, Optional } from '@nestjs/common';
import type { AuthUser } from '@green-community/types';
import {
  EXPORT_MAX_ROWS,
  EXPORT_MIME,
  exportFilename,
  limitRows,
  parseExportFormat,
  renderExport,
  type ExportColumn,
  type ExportFormat,
  type ExportTable
} from '../common/export-file';
import { AdminA5Service } from '../admin/admin-a5.service';
import { PrismaService } from '../prisma/prisma.service';
import { renderLaporanCsv, renderLaporanXlsx, susunAsalLaporan, susunLaporanLengkap } from './laporan-lengkap';
import { renderLaporanLengkap } from './laporan-pdf';
import { parseReportRange, ReportsService, type ReportSummary } from './reports.service';
import { assertKomunitasAdaUntukJejak } from '../common/admin-wilayah';

export const REPORT_EXPORT_BAGIAN = [
  'lengkap',
  'ringkasan',
  'per-komunitas',
  'per-jenis',
  'penjualan',
  'olahan',
  'pasar-pesanan',
  'olahan-catatan'
] as const;
export type ReportBagian = (typeof REPORT_EXPORT_BAGIAN)[number];
export const REPORT_EXPORT_RINCIAN = ['komunitas', 'jenis', 'periode'] as const;
type Rincian = (typeof REPORT_EXPORT_RINCIAN)[number];

export interface ReportExportQuery {
  format?: string;
  bagian?: string;
  dateFrom?: string;
  dateTo?: string;
  komunitasId?: string;
  /** Hanya untuk bagian penjualan/olahan: kelompok baris (bawaan komunitas). */
  rincian?: string;
  /** Hanya pasar-pesanan (status pesanan) dan olahan-catatan (jenis olahan: typeId). */
  status?: string;
  typeId?: string;
}

export interface ReportExportFile {
  buffer: Buffer;
  filename: string;
  contentType: string;
  format: ExportFormat;
  count: number;
  truncated: boolean;
}

/** Bagian yang memuat angka periode lalu. */
const BERPEMBANDING = new Set<ReportBagian>(['ringkasan', 'per-komunitas', 'per-jenis']);
const WIB = { timeZone: 'Asia/Jakarta' } as const;
const dayKey = (d: Date) => d.toLocaleDateString('en-CA', WIB);
const dayLabel = (d: Date) => d.toLocaleDateString('id-ID', { ...WIB, day: '2-digit', month: 'short', year: 'numeric' });
const pct = (d: { percent: number | null }) => (d.percent === null ? null : d.percent);

/** Ekspor laporan Admin (D5/D6): CSV, Excel, PDF dari data laporan yang sama dengan endpoint JSON; maksimal 10.000 baris. */
@Injectable()
export class ReportsExportService {
  constructor(
    private readonly reports: ReportsService,
    private readonly prisma: PrismaService,
    // Admin A5: baris mentah Pasar/Olahan lintas komunitas (berpagar wilayah). Bila tidak disediakan DI, dibuat dari prisma.
    @Optional() adminA5?: AdminA5Service
  ) {
    this.adminA5 = adminA5 ?? new AdminA5Service(prisma);
  }

  private readonly adminA5: AdminA5Service;

  async export(query: ReportExportQuery, user: AuthUser): Promise<ReportExportFile> {
    const format = parseExportFormat(query.format);
    const bagian = (query.bagian ?? 'ringkasan').trim() as ReportBagian;
    if (!(REPORT_EXPORT_BAGIAN as readonly string[]).includes(bagian)) {
      throw new BadRequestException(`bagian harus salah satu dari: ${REPORT_EXPORT_BAGIAN.join(', ')}`);
    }
    const rincian = (query.rincian ?? 'komunitas').trim() as Rincian;
    if (!(REPORT_EXPORT_RINCIAN as readonly string[]).includes(rincian)) {
      throw new BadRequestException(`rincian harus salah satu dari: ${REPORT_EXPORT_RINCIAN.join(', ')}`);
    }
    const range = parseReportRange(query.dateFrom, query.dateTo);
    const komunitasId = query.komunitasId?.trim() || undefined;
    const subtitle: string[] = [];

    const df = range.from.toISOString();
    const dt = range.to.toISOString();
    const opts = { komunitasId };
    let table: ExportTable;

    if (bagian === 'lengkap') {
      const isi = await susunLaporanLengkap(this.reports, this.prisma, user, { dateFrom: df, dateTo: dt, komunitasId });
      const buffer =
        format === 'pdf' ? await renderLaporanLengkap(isi) : format === 'xlsx' ? await renderLaporanXlsx(isi) : renderLaporanCsv(isi);
      const count = isi.bagian.reduce((a, b) => a + b.rows.length, 0);
      return this.selesai({ query, user, range, bagian, rincian, komunitasId, format, buffer, count, truncated: false });
    }

    if (bagian === 'ringkasan') {
      const s = (await this.reports.getSummary(df, dt, user.id, { ...opts, compare: 'prev' })) as Required<ReportSummary>;
      const d = (k: 'totalWeightKg' | 'totalTransactions' | 'totalPointsAwarded' | 'totalCashPaid' | 'totalCashPending') => ({
        sekarang: s[k],
        lalu: s.previous[k],
        selisih: s.delta[k].abs,
        persen: pct(s.delta[k])
      });
      const defs: [string, string, ReturnType<typeof d>][] = [
        ['Berat terkumpul', 'kg', d('totalWeightKg')],
        ['Jumlah setoran', 'setoran', d('totalTransactions')],
        ['Poin diberikan', 'poin', d('totalPointsAwarded')],
        ['Uang dibayarkan', 'Rp', d('totalCashPaid')],
        ['Uang belum diselesaikan', 'Rp', d('totalCashPending')]
      ];
      table = {
        title: 'Laporan Ringkasan',
        subtitle,
        kpis: [
          { label: 'Komunitas aktif', value: String(s.totalActiveKomunitas) },
          { label: 'Anggota', value: String(s.totalAnggota) }
        ],
        columns: [
          { key: 'indikator', header: 'Indikator', width: 28 },
          { key: 'satuan', header: 'Satuan', width: 10 },
          { key: 'sekarang', header: 'Periode ini', type: 'num' },
          { key: 'lalu', header: 'Periode lalu', type: 'num' },
          { key: 'selisih', header: 'Selisih', type: 'num' },
          { key: 'persen', header: 'Perubahan', type: 'pct', kosong: 'Periode lalu 0' }
        ],
        rows: defs.map(([indikator, satuan, v]) => ({ indikator, satuan, ...v }))
      };
    } else if (bagian === 'per-komunitas') {
      const r = await this.reports.getByKomunitas(df, dt, user.id, opts);
      table = {
        title: 'Laporan per Komunitas',
        subtitle,
        columns: [
          { key: 'name', header: 'Komunitas', width: 28 },
          { key: 'kecamatan', header: 'Kecamatan', width: 18 },
          { key: 'beratKg', header: 'Berat (kg)', type: 'kg' },
          { key: 'setoran', header: 'Setoran', type: 'int' },
          { key: 'anggota', header: 'Anggota aktif', type: 'int' },
          { key: 'anggotaBersetor', header: 'Anggota bersetor', type: 'int' },
          { key: 'poin', header: 'Poin', type: 'int' },
          { key: 'rpBelumDiselesaikan', header: 'Rp belum diselesaikan', type: 'rp' },
          { key: 'deltaBerat', header: 'Perubahan berat', type: 'pct', kosong: 'Periode lalu 0' }
        ],
        rows: r.items.map((i) => ({
          name: i.name,
          kecamatan: i.kecamatan,
          beratKg: i.beratKg,
          setoran: i.setoran,
          anggota: i.anggota,
          anggotaBersetor: i.anggotaBersetor,
          poin: i.poin,
          rpBelumDiselesaikan: i.rpBelumDiselesaikan,
          deltaBerat: pct(i.delta.beratKg)
        })),
        footer: {
          name: 'Total',
          beratKg: r.items.reduce((a, i) => a + i.beratKg, 0),
          setoran: r.items.reduce((a, i) => a + i.setoran, 0),
          poin: r.items.reduce((a, i) => a + i.poin, 0),
          rpBelumDiselesaikan: r.items.reduce((a, i) => a + i.rpBelumDiselesaikan, 0)
        }
      };
    } else if (bagian === 'per-jenis') {
      const rows = (await this.reports.getByWasteType(df, dt, user.id, { ...opts, compare: 'prev' })) as {
        wasteType: string;
        totalWeightKg: number;
        percentage: number;
        previousWeightKg: number;
        deltaKg: number;
        deltaPercent: number | null;
      }[];
      table = {
        title: 'Laporan per Jenis Sampah',
        subtitle,
        columns: [
          { key: 'wasteType', header: 'Jenis', width: 24 },
          { key: 'totalWeightKg', header: 'Berat (kg)', type: 'kg' },
          { key: 'percentage', header: 'Pangsa', type: 'pct' },
          { key: 'previousWeightKg', header: 'Periode lalu (kg)', type: 'kg' },
          { key: 'deltaKg', header: 'Selisih (kg)', type: 'kg' },
          { key: 'deltaPercent', header: 'Perubahan', type: 'pct', kosong: 'Periode lalu 0' }
        ],
        rows,
        footer: {
          wasteType: 'Total',
          totalWeightKg: rows.reduce((a, r) => a + r.totalWeightKg, 0),
          previousWeightKg: rows.reduce((a, r) => a + r.previousWeightKg, 0)
        }
      };
    } else if (bagian === 'penjualan') {
      const r = await this.reports.getSales(df, dt, user.id, opts);
      const cols: Record<Rincian, ExportColumn[]> = {
        komunitas: [{ key: 'name', header: 'Komunitas', width: 28 }],
        jenis: [{ key: 'name', header: 'Jenis', width: 28 }],
        periode: [{ key: 'period', header: 'Periode', width: 14 }]
      };
      const rows = rincian === 'komunitas' ? r.perKomunitas : rincian === 'jenis' ? r.perJenis : r.perPeriode;
      table = {
        title: 'Laporan Penjualan',
        subtitle,
        kpis: [
          { label: 'Penjualan', value: String(r.total.penjualan) },
          { label: 'Berat terjual', value: `${r.total.kg.toLocaleString('id-ID')} kg` },
          { label: 'Nilai', value: `Rp ${r.total.nilai.toLocaleString('id-ID')}` }
        ],
        columns: [
          ...cols[rincian],
          ...(rincian === 'jenis' ? [] : [{ key: 'penjualan', header: 'Penjualan', type: 'int' as const }]),
          { key: 'kg', header: 'Berat (kg)', type: 'kg' },
          { key: 'nilai', header: 'Nilai', type: 'rp' }
        ],
        rows: rows as unknown as ExportTable['rows']
      };
    } else if (bagian === 'pasar-pesanan') {
      const rows = await this.adminA5.exportOrders(
        user,
        { komunitasId, dateFrom: df, dateTo: dt, status: query.status },
        EXPORT_MAX_ROWS + 1
      );
      table = {
        title: 'Daftar Pesanan Pasar',
        subtitle,
        columns: [
          { key: 'orderNumber', header: 'Nomor', width: 16 },
          { key: 'komunitasName', header: 'Komunitas', width: 24 },
          { key: 'buyerName', header: 'Pembeli', width: 22 },
          { key: 'pemilik', header: 'Pemilik produk', width: 26 },
          { key: 'status', header: 'Status', width: 12 },
          { key: 'ageHours', header: 'Umur (jam)', type: 'num' },
          { key: 'total', header: 'Total', type: 'rp' },
          { key: 'tanggal', header: 'Dibuat', width: 14 }
        ],
        rows: rows.map((o) => ({
          orderNumber: o.orderNumber,
          komunitasName: o.komunitasName,
          buyerName: o.buyerName,
          pemilik: o.pemilikProduk.join(', '),
          status: o.status,
          ageHours: o.ageHours,
          total: o.total,
          tanggal: dayLabel(new Date(o.createdAt))
        })) as unknown as ExportTable['rows']
      };
    } else if (bagian === 'olahan-catatan') {
      const rows = await this.adminA5.exportProcessingRecords(
        user,
        { komunitasId, dateFrom: dayKey(range.from), dateTo: dayKey(range.to), typeId: query.typeId },
        EXPORT_MAX_ROWS + 1
      );
      table = {
        title: 'Catatan Hasil Olahan',
        subtitle,
        columns: [
          { key: 'recordedOn', header: 'Tanggal', width: 12 },
          { key: 'komunitasName', header: 'Komunitas', width: 24 },
          { key: 'typeName', header: 'Jenis olahan', width: 22 },
          { key: 'quantityKg', header: 'Berat (kg)', type: 'kg' },
          { key: 'usedKg', header: 'Terpakai (kg)', type: 'kg' },
          { key: 'sisaKg', header: 'Sisa (kg)', type: 'kg' },
          { key: 'jumlahProduk', header: 'Produk tertaut', type: 'int' },
          { key: 'dicatatOleh', header: 'Dicatat oleh', width: 22 }
        ],
        rows: rows.map((r) => ({
          recordedOn: r.recordedOn,
          komunitasName: r.komunitasName,
          typeName: r.typeName,
          quantityKg: r.quantityKg,
          usedKg: r.usedKg,
          sisaKg: r.sisaKg,
          jumlahProduk: r.jumlahProduk,
          dicatatOleh: r.dicatatOleh.name
        })) as unknown as ExportTable['rows']
      };
    } else {
      const r = await this.reports.getProcessing(df, dt, user.id, opts);
      const cols: Record<Rincian, ExportColumn[]> = {
        komunitas: [{ key: 'name', header: 'Komunitas', width: 28 }],
        jenis: [{ key: 'name', header: 'Jenis olahan', width: 28 }],
        periode: [{ key: 'period', header: 'Periode', width: 14 }]
      };
      const rows = rincian === 'komunitas' ? r.perKomunitas : rincian === 'jenis' ? r.perJenis : r.perPeriode;
      table = {
        title: 'Laporan Hasil Olahan',
        subtitle,
        kpis: [
          { label: 'Catatan', value: String(r.total.catatan) },
          { label: 'Berat olahan', value: `${r.total.kg.toLocaleString('id-ID')} kg` }
        ],
        columns: [...cols[rincian], { key: 'catatan', header: 'Catatan', type: 'int' }, { key: 'kg', header: 'Berat (kg)', type: 'kg' }],
        rows: rows as unknown as ExportTable['rows']
      };
    }

    const limited = limitRows(table.rows, EXPORT_MAX_ROWS);
    table = { ...table, rows: limited.rows, ...(limited.truncated ? { footer: undefined } : {}) };
    if (limited.truncated)
      table.subtitle = [...(table.subtitle ?? []), `Dibatasi ${EXPORT_MAX_ROWS.toLocaleString('id-ID')} baris pertama.`];
    const asal = await susunAsalLaporan(this.prisma, user, range, komunitasId, BERPEMBANDING.has(bagian));
    const buffer =
      format === 'pdf'
        ? await renderLaporanLengkap({
            judul: table.title,
            asal: asal.asal,
            kaki: asal.kaki,
            kotak: (table.kpis ?? []).map((k) => ({ label: k.label, nilai: k.value })),
            bagian: [
              {
                judul: 'Rincian',
                keterangan: table.subtitle?.join(' ') || undefined,
                columns: table.columns,
                rows: table.rows,
                footer: table.footer,
                kosong: 'Tidak ada data pada periode ini.'
              }
            ],
            mendatar: table.columns.length > 6
          })
        : await renderExport(format, { ...table, asal: asal.asal, kolomCsv: asal.kolomCsv });
    return this.selesai({
      query,
      user,
      range,
      bagian,
      rincian,
      komunitasId,
      format,
      buffer,
      count: limited.rows.length,
      truncated: limited.truncated
    });
  }

  /** Catat ekspor di jejak audit lalu bentuk berkas siap kirim. */
  private async selesai(h: {
    query: ReportExportQuery;
    user: AuthUser;
    range: ReturnType<typeof parseReportRange>;
    bagian: ReportBagian;
    rincian: Rincian;
    komunitasId?: string;
    format: ExportFormat;
    buffer: Buffer;
    count: number;
    truncated: boolean;
  }): Promise<ReportExportFile> {
    // Jejak ekspor menulis komunitasId (FK): pastikan ada sebelum menulis (sesudah pagar peran/wilayah di ReportsService).
    await assertKomunitasAdaUntukJejak(this.prisma, h.komunitasId);
    await this.prisma.auditLog.create({
      data: {
        actorId: h.user.id,
        action: 'REPORT_EXPORTED',
        entityType: 'Report',
        entityId: h.bagian,
        komunitasId: h.komunitasId ?? null,
        diff: {
          format: h.format,
          bagian: h.bagian,
          rincian: h.rincian,
          status: h.query.status ?? null,
          typeId: h.query.typeId ?? null,
          dateFrom: h.range.from.toISOString(),
          dateTo: h.range.to.toISOString(),
          count: h.count,
          truncated: h.truncated
        }
      }
    });
    return {
      buffer: h.buffer,
      filename: exportFilename(`laporan-${h.bagian}`, dayKey(h.range.from), dayKey(h.range.to), h.format),
      contentType: EXPORT_MIME[h.format],
      format: h.format,
      count: h.count,
      truncated: h.truncated
    };
  }
}

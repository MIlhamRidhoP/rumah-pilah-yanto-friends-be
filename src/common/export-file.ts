import { BadRequestException } from '@nestjs/common';
import ExcelJS = require('exceljs');
import PDFDocument = require('pdfkit');
import { csvCell } from '../waste-transactions/waste-transactions-ringkasan.service';

/**
 * Admin A1 (D5, D6): penyaji berkas ekspor bersama (CSV, Excel via exceljs, PDF via pdfkit). Murni (tanpa DB): menerima tabel generik.
 * Batas 10.000 baris ditegakkan pemanggil lewat `limitRows` (header X-Export-Truncated).
 */
export const EXPORT_MAX_ROWS = 10000;
export const EXPORT_FORMATS = ['csv', 'xlsx', 'pdf'] as const;
export type ExportFormat = (typeof EXPORT_FORMATS)[number];

/** `kg` = angka dua desimal (satuan di judul kolom); `beratKg` = angka dengan satuan kg di selnya. */
export type ExportColumnType = 'text' | 'int' | 'num' | 'kg' | 'beratKg' | 'rp' | 'pct';
export type ExportValue = string | number | null | undefined;
export interface ExportColumn {
  key: string;
  header: string;
  type?: ExportColumnType;
  /** Lebar kolom Excel (karakter) dan bobot lebar PDF. */
  width?: number;
  /** Teks pengganti nilai null di Excel dan PDF (CSV tetap kosong supaya kolomnya tetap angka). */
  kosong?: string;
}
export interface ExportTable {
  title: string;
  /** Mis. "Periode 1 Nov 2026 - 30 Nov 2026"; boleh lebih dari satu baris. */
  subtitle?: string[];
  kpis?: { label: string; value: string }[];
  columns: ExportColumn[];
  rows: Record<string, string | number | null | undefined>[];
  /** Ringkasan baris total di akhir tabel (opsional). */
  footer?: Record<string, string | number | null | undefined>;
  /** Asal data (periode, cakupan, pembuat): ditulis di kepala lembar Excel. */
  asal?: { label: string; nilai: string }[];
  /** Kolom tambahan bernilai sama di tiap baris CSV (mis. periode dan cakupan), karena CSV tidak punya kepala dokumen. */
  kolomCsv?: { header: string; nilai: string }[];
}

export const EXPORT_MIME: Record<ExportFormat, string> = {
  csv: 'text/csv; charset=utf-8',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pdf: 'application/pdf'
};

export function parseExportFormat(raw: string | undefined): ExportFormat {
  const f = (raw ?? 'csv').trim().toLowerCase();
  if (!(EXPORT_FORMATS as readonly string[]).includes(f))
    throw new BadRequestException(`format harus salah satu dari: ${EXPORT_FORMATS.join(', ')}`);
  return f as ExportFormat;
}

/** Potong ke batas baris; `truncated` true bila ada yang dibuang. */
export function limitRows<T>(rows: T[], max = EXPORT_MAX_ROWS): { rows: T[]; truncated: boolean } {
  return rows.length > max ? { rows: rows.slice(0, max), truncated: true } : { rows, truncated: false };
}

/** Nama berkas rapi: huruf kecil, tanpa spasi/simbol. */
export function exportFilename(base: string, from: string | null, to: string | null, ext: ExportFormat): string {
  const slug = base
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const span = from && to ? `${from}_sd_${to}` : from || to || '';
  return `${slug}${span ? `-${span}` : ''}.${ext}`;
}

const idNumber = (n: number, digits = 0) => n.toLocaleString('id-ID', { minimumFractionDigits: digits, maximumFractionDigits: digits });
export function display(v: string | number | null | undefined, type: ExportColumnType | undefined): string {
  if (v === null || v === undefined || v === '') return '';
  if (typeof v === 'string') return v;
  switch (type) {
    case 'rp':
      return `Rp ${idNumber(v)}`;
    case 'kg':
      return idNumber(v, 2);
    case 'beratKg':
      return `${v.toLocaleString('id-ID', { maximumFractionDigits: 2 })} kg`;
    case 'num':
      return idNumber(v, Number.isInteger(v) ? 0 : 2);
    case 'pct':
      return `${idNumber(v, 1)}%`;
    case 'int':
      return idNumber(v);
    default:
      return String(v);
  }
}

// ---------- CSV ----------
export function renderCsv(t: ExportTable): Buffer {
  const tambahan = t.kolomCsv ?? [];
  const lines = [[...t.columns.map((c) => c.header), ...tambahan.map((k) => k.header)].map((h) => csvCell(h)).join(',')];
  const rows = t.footer ? [...t.rows, t.footer] : t.rows;
  for (const r of rows) lines.push([...t.columns.map((c) => r[c.key]), ...tambahan.map((k) => k.nilai)].map((v) => csvCell(v)).join(','));
  return Buffer.from(`﻿${lines.join('\r\n')}\r\n`, 'utf8');
}

// ---------- Excel ----------
export const XLSX_FORMAT: Record<ExportColumnType, string | undefined> = {
  text: undefined,
  int: '#,##0',
  num: '#,##0.00',
  kg: '#,##0.00',
  beratKg: '#,##0.00" kg"',
  rp: '"Rp" #,##0',
  pct: '0.0"%"'
};

export async function renderXlsx(t: ExportTable): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Rumah Pilah';
  wb.created = new Date();
  const ws = wb.addWorksheet(t.title.slice(0, 31).replace(/[\\/*?:[\]]/g, ' '));
  let rowNo = 1;
  const put = (text: string, bold = false, size = 11) => {
    const r = ws.getRow(rowNo++);
    r.getCell(1).value = text;
    r.getCell(1).font = { bold, size };
  };
  put(t.title, true, 14);
  for (const a of t.asal ?? []) {
    const r = ws.getRow(rowNo++);
    r.getCell(1).value = a.label;
    r.getCell(1).font = { color: { argb: 'FF55645B' } };
    r.getCell(2).value = a.nilai;
  }
  for (const s of t.subtitle ?? []) put(s);
  if (t.kpis?.length) {
    rowNo++;
    for (const k of t.kpis) {
      const r = ws.getRow(rowNo++);
      r.getCell(1).value = k.label;
      r.getCell(1).font = { bold: true };
      r.getCell(2).value = k.value;
    }
  }
  rowNo++;
  tulisTabel(ws, t, rowNo);
  // Kolom A juga memuat judul/KPI: cukup lebar tanpa memotong header tabel.
  if ((ws.getColumn(1).width ?? 10) < 22 && (t.kpis?.length || t.asal?.length)) ws.getColumn(1).width = 22;
  const out = await wb.xlsx.writeBuffer();
  return Buffer.from(out as ArrayBuffer);
}

/** Tulis satu tabel mulai baris `mulai`: kepala tetap terlihat saat digulir dan bisa disaring. Dipakai semua ekspor Excel. */
export function tulisTabel(ws: ExcelJS.Worksheet, t: Pick<ExportTable, 'columns' | 'rows' | 'footer'>, mulai: number): void {
  let rowNo = mulai;
  const headerRow = ws.getRow(rowNo++);
  t.columns.forEach((c, i) => {
    const cell = headerRow.getCell(i + 1);
    cell.value = c.header;
    cell.font = { bold: true };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE8F0E4' } };
    cell.alignment = { vertical: 'middle', horizontal: c.type && c.type !== 'text' ? 'right' : 'left', wrapText: true };
    cell.border = { bottom: { style: 'thin' } };
  });
  const writeRow = (data: Record<string, string | number | null | undefined>, bold = false) => {
    const r = ws.getRow(rowNo++);
    t.columns.forEach((c, i) => {
      const v = data[c.key];
      const cell = r.getCell(i + 1);
      const numeric = typeof v === 'number' && c.type && c.type !== 'text';
      cell.value = v === null ? (c.kosong ?? null) : (v ?? null);
      if (numeric) {
        const fmt = XLSX_FORMAT[c.type!];
        if (fmt) cell.numFmt = c.type === 'num' && Number.isInteger(v) ? '#,##0' : fmt;
      }
      if (c.type && c.type !== 'text') cell.alignment = { horizontal: 'right' };
      if (bold) cell.font = { bold: true };
    });
  };
  for (const r of t.rows) writeRow(r);
  ws.views = [{ state: 'frozen', ySplit: mulai }];
  if (t.rows.length > 0) ws.autoFilter = { from: { row: mulai, column: 1 }, to: { row: mulai + t.rows.length, column: t.columns.length } };
  if (t.footer) writeRow(t.footer, true);
  t.columns.forEach((c, i) => {
    const col = ws.getColumn(i + 1);
    const longest = Math.max(c.header.length, ...t.rows.slice(0, 200).map((r) => display(r[c.key], c.type).length));
    // +4: ruang untuk tombol saring di kepala kolom.
    col.width = c.width ?? Math.min(60, Math.max(10, longest + 4));
  });
}

// ---------- PDF ----------
export function renderPdf(t: ExportTable): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'A4',
      layout: t.columns.length > 6 ? 'landscape' : 'portrait',
      margin: 36,
      bufferPages: true,
      info: { Title: t.title, Author: 'Rumah Pilah' }
    });
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const left = doc.page.margins.left;
    const usable = doc.page.width - left - doc.page.margins.right;
    const bottom = () => doc.page.height - doc.page.margins.bottom - 18;

    doc.font('Helvetica-Bold').fontSize(16).text(t.title, left, doc.y);
    doc.font('Helvetica').fontSize(10).fillColor('#444444');
    for (const s of t.subtitle ?? []) doc.text(s);
    doc.fillColor('#000000');
    if (t.kpis?.length) {
      doc.moveDown(0.6);
      for (const k of t.kpis) {
        doc.font('Helvetica-Bold').fontSize(10).text(`${k.label}: `, { continued: true });
        doc.font('Helvetica').text(k.value);
      }
    }
    doc.moveDown(0.8);

    const weights = t.columns.map((c) => c.width ?? (c.type && c.type !== 'text' ? 12 : 20));
    const sum = weights.reduce((a, b) => a + b, 0);
    const widths = weights.map((w) => (w / sum) * usable);
    const fontSize = t.columns.length > 8 ? 7 : 8.5;
    const pad = 3;

    const rowHeight = (cells: string[], bold: boolean) => {
      doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(fontSize);
      return Math.max(...cells.map((txt, i) => doc.heightOfString(txt, { width: widths[i] - pad * 2 }))) + pad * 2;
    };
    const drawRow = (cells: string[], bold: boolean, shade?: string) => {
      const h = rowHeight(cells, bold);
      if (doc.y + h > bottom()) {
        doc.addPage();
        drawHeader();
      }
      const y = doc.y;
      if (shade) doc.save().rect(left, y, usable, h).fill(shade).restore();
      let x = left;
      doc
        .font(bold ? 'Helvetica-Bold' : 'Helvetica')
        .fontSize(fontSize)
        .fillColor('#000000');
      cells.forEach((txt, i) => {
        const numeric = t.columns[i].type && t.columns[i].type !== 'text';
        doc.text(txt, x + pad, y + pad, { width: widths[i] - pad * 2, align: numeric ? 'right' : 'left' });
        x += widths[i];
      });
      doc
        .moveTo(left, y + h)
        .lineTo(left + usable, y + h)
        .lineWidth(0.3)
        .strokeColor('#cccccc')
        .stroke();
      doc.x = left;
      doc.y = y + h;
    };
    const drawHeader = () =>
      drawRow(
        t.columns.map((c) => c.header),
        true,
        '#E8F0E4'
      );

    drawHeader();
    for (const r of t.rows)
      drawRow(
        t.columns.map((c) => display(r[c.key], c.type)),
        false
      );
    if (t.footer)
      drawRow(
        t.columns.map((c) => display(t.footer![c.key], c.type)),
        true,
        '#F4F4F4'
      );
    if (t.rows.length === 0) {
      doc.moveDown(0.5).font('Helvetica-Oblique').fontSize(9).text('Tidak ada data pada periode ini.', left);
    }

    const range = doc.bufferedPageRange();
    for (let i = range.start; i < range.start + range.count; i++) {
      doc.switchToPage(i);
      // Nomor halaman ditulis di area margin: tanpa ini pdfkit menambah halaman kosong untuk tiap halaman.
      doc.page.margins.bottom = 0;
      doc.font('Helvetica').fontSize(8).fillColor('#666666');
      doc.text(`Halaman ${i - range.start + 1} dari ${range.count}`, left, doc.page.height - 30, {
        width: usable,
        align: 'right',
        lineBreak: false
      });
    }
    doc.end();
  });
}

export async function renderExport(format: ExportFormat, t: ExportTable): Promise<Buffer> {
  if (format === 'csv') return renderCsv(t);
  if (format === 'xlsx') return renderXlsx(t);
  return renderPdf(t);
}

/** Berkas siap kirim (hasil renderExport + metadata). */
export interface ExportFileResult {
  buffer: Buffer;
  filename: string;
  contentType: string;
  count: number;
  truncated: boolean;
}

/**
 * Kirim berkas ekspor mentah. BUG 13 Des: respons dengan `Content-Disposition` ber-nama `.pdf` membuat `fetch()` di Chromium gagal
 * (net::ERR_FAILED; xlsx/csv dengan header sama berhasil; tanpa header itu PDF berhasil). Karena itu untuk PDF Content-Disposition
 * TIDAK dikirim; nama berkas ada di `X-Export-Filename` (selalu dikirim untuk semua format, diekspos CORS). Format lain tetap memakai
 * Content-Disposition (kompatibel dengan FE lama).
 */
export function sendExportFile(
  res: { setHeader(name: string, value: string): unknown; send(body: unknown): unknown },
  file: ExportFileResult
): void {
  res.setHeader('Content-Type', file.contentType);
  if (!file.contentType.startsWith('application/pdf')) res.setHeader('Content-Disposition', `attachment; filename="${file.filename}"`);
  res.setHeader('X-Export-Filename', file.filename);
  res.setHeader('X-Export-Count', String(file.count));
  res.setHeader('X-Export-Truncated', String(file.truncated));
  res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition, X-Export-Filename, X-Export-Count, X-Export-Truncated');
  res.send(file.buffer);
}

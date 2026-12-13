import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma, UnitOfMeasure, WasteCatalogCategory } from '@green-community/database';
import type { AuthUser } from '@green-community/types';
import { adminRegionScopeFilter, isSuperAdmin } from '../common/super-admin';
import { PrismaService } from '../prisma/prisma.service';

/** Maksimal baris data per impor CSV katalog acuan. */
export const CATALOG_IMPORT_MAX_ROWS = 1000;
export const CATALOG_IMPORT_HEADER = ['sku', 'nama', 'kategori', 'satuan', 'harga', 'petunjuk'] as const;
export type ImportMode = 'pratinjau' | 'terapkan';

const CATEGORIES = Object.values(WasteCatalogCategory) as string[];
const UOMS = Object.values(UnitOfMeasure) as string[];

export interface ImportRow {
  baris: number;
  sku: string;
  name: string;
  category: WasteCatalogCategory;
  uom: UnitOfMeasure;
  price: number | null;
  exampleHints: string | null;
}
export interface ImportResult {
  mode: ImportMode;
  /** Baris yang sah dan akan/telah dibuat. */
  valid: ImportRow[];
  /** Baris yang dilewati (mis. SKU ganda di berkas atau sudah ada di katalog acuan): bukan galat. */
  dilewati: { baris: number; alasan: string }[];
  /** Baris/berkas yang tidak dapat dibaca (format salah). Bila ada galat, mode terapkan menolak seluruh impor (400). */
  galat: { baris: number; alasan: string }[];
  /** Hanya mode terapkan: jumlah item dibuat. */
  dibuat?: number;
}

/** Parser CSV kecil (RFC 4180): kutip ganda, koma, CRLF/LF; pemisah titik koma ikut dikenali bila header tidak memuat koma. */
export function parseCsv(text: string): string[][] {
  const src = text.replace(/^﻿/, '');
  const firstLine = src.split(/\r?\n/, 1)[0] ?? '';
  const sep = !firstLine.includes(',') && firstLine.includes(';') ? ';' : ',';
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quoted) {
      if (c === '"' && src[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === sep) {
      row.push(cell);
      cell = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && src[i + 1] === '\n') i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else cell += c;
  }
  if (cell !== '' || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter((r) => r.some((x) => x.trim() !== ''));
}

@Injectable()
export class WasteCatalogAdminService {
  constructor(private readonly prisma: PrismaService) {}

  /** Templat CSV impor katalog acuan (UTF-8 BOM) dengan satu baris contoh. */
  template(): { filename: string; csv: string } {
    const lines = [CATALOG_IMPORT_HEADER.join(','), 'PLS-001,Botol PET bersih,PLASTIK,KG,3500,Tanpa tutup dan label'];
    return { filename: 'templat-katalog-acuan.csv', csv: `﻿${lines.join('\r\n')}\r\n` };
  }

  /**
   * Bandingkan harga item yang sama (cocok SKU atau nama, tanpa membedakan huruf besar/kecil) di semua katalog komunitas sesuai pagar
   * wilayah. `acuanPrice` = harga item katalog acuan ber-SKU sama (null bila tak ada); selisihDariAcuan = price - acuanPrice (null bila salah satu kosong).
   * `effectiveFrom` = saat harga saat ini berlaku (riwayat harga terbaru, cadangan: waktu item dibuat). Admin global saja.
   */
  async compare(id: string, actor: AuthUser) {
    if (!actor.globalRole) throw new ForbiddenException('Hanya admin yang dapat membandingkan harga lintas komunitas');
    const base = await this.prisma.wasteCatalogItem.findUnique({ where: { id } });
    if (!base) throw new NotFoundException('Item katalog tidak ditemukan');
    const regionScope = await adminRegionScopeFilter(this.prisma, actor);
    if (base.komunitasId && regionScope) {
      const k = await this.prisma.komunitas.findUnique({ where: { id: base.komunitasId }, select: { kecamatan: true } });
      if ((k?.kecamatan ?? '').toLowerCase() !== regionScope.toLowerCase()) throw new ForbiddenException('Item di luar wilayah Anda');
    }
    const reference =
      base.komunitasId === null
        ? base
        : await this.prisma.wasteCatalogItem.findFirst({ where: { komunitasId: null, sku: { equals: base.sku, mode: 'insensitive' } } });
    const rows = await this.prisma.wasteCatalogItem.findMany({
      where: {
        komunitasId: { not: null },
        OR: [{ sku: { equals: base.sku, mode: 'insensitive' } }, { name: { equals: base.name, mode: 'insensitive' } }],
        ...(regionScope ? { komunitas: { kecamatan: { equals: regionScope, mode: 'insensitive' as const } } } : {})
      },
      include: {
        komunitas: { select: { id: true, name: true } },
        priceHistory: { orderBy: { effectiveDate: 'desc' }, take: 1, select: { effectiveDate: true } }
      },
      orderBy: [{ komunitas: { name: 'asc' } }, { sku: 'asc' }]
    });
    const acuan = reference?.currentPrice == null ? null : Number(reference.currentPrice);
    return rows.map((r) => {
      const price = r.currentPrice === null ? null : Number(r.currentPrice);
      return {
        komunitasId: r.komunitas!.id,
        komunitasName: r.komunitas!.name,
        itemId: r.id,
        sku: r.sku,
        name: r.name,
        status: r.status,
        price,
        effectiveFrom: (r.priceHistory[0]?.effectiveDate ?? r.createdAt).toISOString(),
        acuanPrice: acuan,
        selisihDariAcuan: price === null || acuan === null ? null : price - acuan
      };
    });
  }

  /**
   * Impor CSV katalog acuan (A3-D6). Super Admin saja. Kolom: sku,nama,kategori,satuan,harga[,petunjuk]. `pratinjau` tidak menulis;
   * `terapkan` menulis semua baris sah dalam satu transaksi (ditolak 400 bila ada galat format, supaya berkas diperbaiki dulu).
   * SKU ganda (di berkas atau sudah ada di katalog acuan) dilewati. Harga kosong = item PENDING.
   */
  async importCsv(csv: string, mode: ImportMode, actor: AuthUser): Promise<ImportResult> {
    if (!(actor.globalRole === 'SUPER_ADMIN' || (await isSuperAdmin(this.prisma, actor.id)))) {
      throw new ForbiddenException('Hanya Super Admin yang dapat mengimpor katalog acuan platform');
    }
    if (mode !== 'pratinjau' && mode !== 'terapkan') throw new BadRequestException('mode harus pratinjau atau terapkan');
    if (!csv || !csv.trim()) throw new BadRequestException('Isi CSV kosong');
    const table = parseCsv(csv);
    const result: ImportResult = { mode, valid: [], dilewati: [], galat: [] };
    const header = (table[0] ?? []).map((h) => h.trim().toLowerCase());
    const idx = Object.fromEntries(CATALOG_IMPORT_HEADER.map((h) => [h, header.indexOf(h)])) as Record<
      (typeof CATALOG_IMPORT_HEADER)[number],
      number
    >;
    const missing = CATALOG_IMPORT_HEADER.filter((h) => h !== 'petunjuk' && idx[h] < 0);
    if (missing.length > 0) {
      result.galat.push({ baris: 1, alasan: `Kolom wajib tidak ada: ${missing.join(', ')}` });
    } else {
      const dataRows = table.slice(1);
      if (dataRows.length > CATALOG_IMPORT_MAX_ROWS) {
        throw new BadRequestException(`Maksimal ${CATALOG_IMPORT_MAX_ROWS} baris per impor`);
      }
      const existing = new Set(
        (await this.prisma.wasteCatalogItem.findMany({ where: { komunitasId: null }, select: { sku: true } })).map((r) =>
          r.sku.toLowerCase()
        )
      );
      const seen = new Set<string>();
      dataRows.forEach((cells, i) => {
        const baris = i + 2;
        const get = (h: (typeof CATALOG_IMPORT_HEADER)[number]) => (idx[h] >= 0 ? (cells[idx[h]] ?? '').trim() : '');
        const sku = get('sku');
        const name = get('nama');
        const category = get('kategori').toUpperCase();
        const uom = get('satuan').toUpperCase();
        const priceRaw = get('harga');
        if (!sku || sku.length > 40) return void result.galat.push({ baris, alasan: 'SKU wajib diisi (maksimal 40 karakter)' });
        if (!name || name.length > 120) return void result.galat.push({ baris, alasan: 'Nama wajib diisi (maksimal 120 karakter)' });
        if (!CATEGORIES.includes(category))
          return void result.galat.push({
            baris,
            alasan: `Kategori tidak dikenal: ${get('kategori') || '(kosong)'}. Pilihan: ${CATEGORIES.join(', ')}`
          });
        if (!UOMS.includes(uom))
          return void result.galat.push({
            baris,
            alasan: `Satuan tidak dikenal: ${get('satuan') || '(kosong)'}. Pilihan: ${UOMS.join(', ')}`
          });
        let price: number | null = null;
        if (priceRaw !== '') {
          if (!/^\d+$/.test(priceRaw) || Number(priceRaw) > 9_999_999_999)
            return void result.galat.push({ baris, alasan: 'Harga harus bilangan bulat rupiah tanpa titik atau koma (atau kosong)' });
          price = Number(priceRaw);
        }
        const key = sku.toLowerCase();
        if (seen.has(key)) return void result.dilewati.push({ baris, alasan: `SKU ganda di berkas: ${sku}` });
        seen.add(key);
        if (existing.has(key)) return void result.dilewati.push({ baris, alasan: `SKU sudah ada di katalog acuan: ${sku}` });
        result.valid.push({
          baris,
          sku,
          name,
          category: category as WasteCatalogCategory,
          uom: uom as UnitOfMeasure,
          price,
          exampleHints: get('petunjuk') || null
        });
      });
    }
    if (mode === 'pratinjau') return result;
    if (result.galat.length > 0) {
      throw new BadRequestException(`Impor ditolak: ${result.galat.length} baris bermasalah. Jalankan pratinjau lalu perbaiki berkas.`);
    }
    if (result.valid.length === 0) throw new BadRequestException('Tidak ada baris sah untuk dibuat');
    await this.prisma.$transaction(async (tx) => {
      for (const r of result.valid) {
        const created = await tx.wasteCatalogItem.create({
          data: {
            komunitasId: null,
            sku: r.sku,
            name: r.name,
            category: r.category,
            uom: r.uom,
            exampleHints: r.exampleHints,
            currentPrice: r.price,
            status: r.price === null ? 'PENDING' : 'ACTIVE',
            sourceRef: 'impor-csv'
          }
        });
        await tx.auditLog.create({
          data: {
            actorId: actor.id,
            action: 'CATALOG_ITEM_CREATED',
            entityType: 'WasteCatalogItem',
            entityId: created.id,
            komunitasId: null,
            diff: {
              sku: r.sku,
              name: r.name,
              category: r.category,
              uom: r.uom,
              status: created.status,
              price: r.price,
              via: 'impor-csv'
            } as Prisma.InputJsonValue
          }
        });
      }
      await tx.auditLog.create({
        data: {
          actorId: actor.id,
          action: 'CATALOG_REFERENCE_IMPORTED',
          entityType: 'WasteCatalogItem',
          entityId: actor.id,
          komunitasId: null,
          diff: { dibuat: result.valid.length, dilewati: result.dilewati.length } as Prisma.InputJsonValue
        }
      });
    });
    return { ...result, dibuat: result.valid.length };
  }
}

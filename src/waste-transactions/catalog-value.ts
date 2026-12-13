/**
 * Nilai setoran menurut harga katalog (K10, PR 2). Fungsi murni: harga per baris sudah dicari pemanggil lewat
 * WasteCatalogService.priceAtDetailed pada waktu T = weighedAt ?? createdAt. Hanya baris OUTPUT; priceTiers diabaikan (K10d).
 * Total dibulatkan ke rupiah penuh pada tingkat setoran (K7).
 */
export type ValueLineReason =
  'OK' | 'TANPA_KATALOG' | 'ITEM_TIDAK_DITEMUKAN' | 'HARGA_KOSONG' | 'TANGGAL_SEBELUM_RIWAYAT_HARGA' | 'SATUAN_BEDA';

export interface ValueLineInput {
  id?: string;
  catalogItemId?: string | null;
  material: string;
  direction?: string;
  qty: number;
  uom: string;
  unitPrice: number;
}

export interface CatalogValueLine {
  lineId: string | null;
  material: string;
  qty: number;
  uom: string;
  recordedUnitPrice: number;
  catalogUnitPrice: number | null;
  recordedSubtotal: number;
  catalogSubtotal: number | null;
  deltaRp: number | null;
  reason: ValueLineReason;
}

export interface CatalogValue {
  /** Jumlah nilai katalog baris yang dapat dinilai, dibulatkan ke rupiah penuh. */
  total: number;
  lines: CatalogValueLine[];
  unresolvedCount: number;
}

export function buildCatalogValue(
  lines: ValueLineInput[],
  prices: Map<string, { price: number | null; reason: Exclude<ValueLineReason, 'TANPA_KATALOG' | 'SATUAN_BEDA'>; uom?: string }>
): CatalogValue {
  const out: CatalogValueLine[] = [];
  let sum = 0;
  let unresolved = 0;
  for (const line of lines) {
    if ((line.direction ?? 'OUTPUT') !== 'OUTPUT') continue;
    const recordedSubtotal = line.qty * line.unitPrice;
    const found = line.catalogItemId ? prices.get(line.catalogItemId) : undefined;
    // Harga katalog per satuan item (KG/PCS): baris dengan satuan lain tidak boleh dinilai dengan harga itu.
    const uomMismatch = !!found && found.price !== null && !!found.uom && found.uom !== line.uom;
    const price = uomMismatch ? null : (found?.price ?? null);
    const reason: ValueLineReason = !line.catalogItemId
      ? 'TANPA_KATALOG'
      : uomMismatch
        ? 'SATUAN_BEDA'
        : (found?.reason ?? 'ITEM_TIDAK_DITEMUKAN');
    const catalogSubtotal = price === null ? null : line.qty * price;
    if (catalogSubtotal === null) unresolved += 1;
    else sum += catalogSubtotal;
    out.push({
      lineId: line.id ?? null,
      material: line.material,
      qty: line.qty,
      uom: line.uom,
      recordedUnitPrice: line.unitPrice,
      catalogUnitPrice: price,
      recordedSubtotal,
      catalogSubtotal,
      deltaRp: catalogSubtotal === null ? null : Math.round(catalogSubtotal - recordedSubtotal),
      reason: price === null ? reason : 'OK'
    });
  }
  return { total: Math.round(sum), lines: out, unresolvedCount: unresolved };
}

/** Selisih Rp 1 atau lebih dianggap berbeda (K10c). */
export const VALUE_TOLERANCE_RP = 1;

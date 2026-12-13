/** Diff ringkas sebelum→sesudah: hanya kunci yang nilainya berubah, bentuk `{ kunci: { from, to } }`. Nilai Date jadi ISO, Decimal jadi angka. */
function norm(v: unknown): unknown {
  if (v instanceof Date) return v.toISOString();
  if (v !== null && typeof v === 'object' && typeof (v as { toNumber?: unknown }).toNumber === 'function') {
    return (v as { toNumber(): number }).toNumber();
  }
  return v ?? null;
}

export function changedFields<T extends Record<string, unknown>>(
  before: T,
  after: Partial<T>,
  keys: readonly (keyof T & string)[]
): Record<string, { from: unknown; to: unknown }> {
  const out: Record<string, { from: unknown; to: unknown }> = {};
  for (const k of keys) {
    if (!(k in after) || after[k] === undefined) continue;
    const from = norm(before[k]);
    const to = norm(after[k]);
    if (JSON.stringify(from) !== JSON.stringify(to)) out[k] = { from, to };
  }
  return out;
}

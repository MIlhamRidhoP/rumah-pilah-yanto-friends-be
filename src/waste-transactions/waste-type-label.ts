/** UK09: nama jenis sampah untuk teks yang dibaca pengguna (Riwayat Poin). Sama dengan WASTE_FACILITY_LABEL di FE (lib/labels.ts). */
const WASTE_TYPE_TEXT: Record<string, string> = {
  CAMPUR: 'Sampah Campur',
  INSENERATOR: 'Insenerator',
  PLASTIK: 'Plastik',
  ORGANIK: 'Organik',
  BESI: 'Besi',
  LOGAM: 'Logam',
  KERTAS: 'Kertas',
  KACA: 'Kaca',
  ELEKTRONIK: 'Elektronik',
  LAIN_LAIN: 'Lain-lain',
  BIJIH_PLASTIK: 'Bijih Plastik'
};

/** Nama ramah untuk enum jenis sampah; nilai lain (mis. "campuran") dikembalikan apa adanya. */
export function wasteTypeText(type: string): string {
  return WASTE_TYPE_TEXT[type] ?? type;
}

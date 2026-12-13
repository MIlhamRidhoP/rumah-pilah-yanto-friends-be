import { BadRequestException } from '@nestjs/common';
import type { Prisma } from '@green-community/database';
import type { PrismaService } from '../prisma/prisma.service';

/**
 * Ambang anomali: bawaan GLOBAL (diatur Admin, tabel AppSetting kunci 'anomaly_rules') dan TIMPAAN per komunitas (diatur Pengurus, keputusan D4).
 * Nilai efektif sebuah komunitas = nilai kolom komunitas bila kuncinya ada di `anomalyOverrideKeys`, selain itu bawaan global.
 * `duplicateWindowMinutes` hanya global: null = setoran ganda dihitung bila satu anggota, satu hari WIB, berat dan nilai sama (aturan lama);
 * angka = hanya yang dicatat dalam N menit dari setoran pertama kelompoknya.
 */
export const ANOMALY_RULES_SETTING_KEY = 'anomaly_rules';

/** Kunci ambang yang bisa ditimpa komunitas, dipetakan ke kolom Komunitas. */
export const ANOMALY_OVERRIDE_COLUMNS = {
  unusualWeightKg: 'unusualWeightKg',
  pendingDays: 'anomalyPendingDays',
  correctionsPerDeposit: 'anomalyCorrectionsPerDeposit',
  correctionsPerRecorder: 'anomalyCorrectionsPerRecorder',
  paperDiffTolerance: 'anomalyPaperDiffTolerance'
} as const;
export type AnomalyOverrideKey = keyof typeof ANOMALY_OVERRIDE_COLUMNS;
export const ANOMALY_OVERRIDE_KEYS = Object.keys(ANOMALY_OVERRIDE_COLUMNS) as AnomalyOverrideKey[];

/** Kolom Komunitas -> kunci ambang (kebalikan ANOMALY_OVERRIDE_COLUMNS). */
export const ANOMALY_COLUMN_TO_KEY: Record<string, AnomalyOverrideKey> = Object.fromEntries(
  ANOMALY_OVERRIDE_KEYS.map((k) => [ANOMALY_OVERRIDE_COLUMNS[k], k])
);

export interface AnomalyRules {
  unusualWeightKg: number;
  pendingDays: number;
  correctionsPerDeposit: number;
  correctionsPerRecorder: number;
  /** Rupiah (aturan lama: selisih nilai kertas), bukan persen. */
  paperDiffTolerance: number;
  duplicateWindowMinutes: number | null;
}

export const ANOMALY_RULES_DEFAULT: AnomalyRules = {
  unusualWeightKg: 50,
  pendingDays: 3,
  correctionsPerDeposit: 2,
  correctionsPerRecorder: 3,
  paperDiffTolerance: 0,
  duplicateWindowMinutes: null
};

/** Rentang sah tiap ambang (sama dengan DTO setelan komunitas, kecuali duplicateWindowMinutes). */
export const ANOMALY_RULES_BOUNDS: Record<keyof AnomalyRules, { min: number; max: number; int: boolean; label: string }> = {
  unusualWeightKg: { min: 1, max: 1000, int: false, label: 'Ambang berat tidak lazim' },
  pendingDays: { min: 1, max: 60, int: true, label: 'Batas hari menunggu' },
  correctionsPerDeposit: { min: 1, max: 20, int: true, label: 'Batas koreksi per setoran' },
  correctionsPerRecorder: { min: 1, max: 100, int: true, label: 'Batas koreksi per pencatat' },
  paperDiffTolerance: { min: 0, max: 10000000, int: true, label: 'Toleransi selisih kertas' },
  duplicateWindowMinutes: { min: 1, max: 10080, int: true, label: 'Jendela setoran ganda (menit)' }
};

/** Validasi nilai satu ambang; mengembalikan angka bersih atau melempar 400. `duplicateWindowMinutes` boleh null. */
export function parseAnomalyRuleValue(key: keyof AnomalyRules, raw: unknown): number | null {
  const b = ANOMALY_RULES_BOUNDS[key];
  if (key === 'duplicateWindowMinutes' && (raw === null || raw === '')) return null;
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN;
  if (!Number.isFinite(n)) throw new BadRequestException(`${b.label} harus berupa angka`);
  if (b.int && !Number.isInteger(n)) throw new BadRequestException(`${b.label} harus bilangan bulat`);
  if (Math.abs(n * 100 - Math.round(n * 100)) > 1e-6) throw new BadRequestException(`${b.label} maksimal 2 desimal`);
  if (n < b.min) throw new BadRequestException(`${b.label} minimal ${b.min}`);
  if (n > b.max) throw new BadRequestException(`${b.label} maksimal ${b.max}`);
  return n;
}

/** Bawaan global saat ini (nilai tersimpan, ditambal bawaan kode untuk kunci yang hilang). */
export async function loadGlobalAnomalyRules(db: Pick<PrismaService, 'appSetting'> | Prisma.TransactionClient): Promise<AnomalyRules> {
  const row = await db.appSetting.findUnique({ where: { key: ANOMALY_RULES_SETTING_KEY } });
  const stored = (row?.value ?? {}) as Partial<Record<keyof AnomalyRules, unknown>>;
  const out: AnomalyRules = { ...ANOMALY_RULES_DEFAULT };
  for (const k of Object.keys(ANOMALY_RULES_DEFAULT) as (keyof AnomalyRules)[]) {
    const v = stored[k];
    if (k === 'duplicateWindowMinutes') {
      out[k] = typeof v === 'number' && Number.isFinite(v) ? v : null;
    } else if (typeof v === 'number' && Number.isFinite(v)) {
      (out as unknown as Record<string, number | null>)[k] = v;
    }
  }
  return out;
}

export interface KomunitasRuleColumns {
  unusualWeightKg: number;
  anomalyPendingDays: number;
  anomalyCorrectionsPerDeposit: number;
  anomalyCorrectionsPerRecorder: number;
  anomalyPaperDiffTolerance: number;
  anomalyOverrideKeys: string[];
}

/** Nilai efektif satu komunitas + daftar kunci yang ditimpa. */
export function effectiveAnomalyRules(global: AnomalyRules, k: KomunitasRuleColumns): AnomalyRules & { overridden: AnomalyOverrideKey[] } {
  // Ditimpa = kuncinya tercatat di anomalyOverrideKeys, ATAU nilai kolom berbeda dari bawaan kolom (data lama / ubah langsung di DB).
  const overridden = ANOMALY_OVERRIDE_KEYS.filter(
    (key) => (k.anomalyOverrideKeys ?? []).includes(key) || (k[ANOMALY_OVERRIDE_COLUMNS[key]] as number) !== ANOMALY_RULES_DEFAULT[key]
  );
  const pick = (key: AnomalyOverrideKey): number => (overridden.includes(key) ? (k[ANOMALY_OVERRIDE_COLUMNS[key]] as number) : global[key]);
  return {
    unusualWeightKg: pick('unusualWeightKg'),
    pendingDays: pick('pendingDays'),
    correctionsPerDeposit: pick('correctionsPerDeposit'),
    correctionsPerRecorder: pick('correctionsPerRecorder'),
    paperDiffTolerance: pick('paperDiffTolerance'),
    duplicateWindowMinutes: global.duplicateWindowMinutes,
    overridden
  };
}

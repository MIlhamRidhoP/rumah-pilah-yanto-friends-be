import { BadRequestException } from '@nestjs/common';
import type { Prisma } from '@green-community/database';
import type { PrismaService } from '../prisma/prisma.service';

/**
 * Bawaan platform untuk komunitas BARU (Admin A5, keputusan A5-D4): diatur Admin (AppSetting kunci 'komunitas-defaults'), dibaca saat
 * komunitas didaftarkan. Komunitas yang sudah ada TIDAK berubah. Nama kunci = nama kolom Komunitas yang sebenarnya.
 * Bawaan kode sama dengan bawaan kolom, jadi tanpa baris pengaturan perilaku pendaftaran tidak berubah.
 */
export const KOMUNITAS_DEFAULTS_SETTING_KEY = 'komunitas-defaults';

export interface KomunitasDefaults {
  withdrawMinDeposits: number;
  backdateLimitDays: number;
  /** Batas hari koreksi Petugas. */
  correctionLimitDays: number;
  /** Batas hari koreksi langsung Pengurus. */
  pengurusCorrectionLimitDays: number;
  eventPointsMax: number;
  /** null = tanpa batas kuota. */
  maxPetugas: number | null;
  maxPengurus: number | null;
  cashSettlementReminderDays: number;
}

export const KOMUNITAS_DEFAULTS: KomunitasDefaults = {
  withdrawMinDeposits: 12,
  backdateLimitDays: 14,
  correctionLimitDays: 7,
  pengurusCorrectionLimitDays: 365,
  eventPointsMax: 100,
  maxPetugas: 3,
  maxPengurus: 2,
  cashSettlementReminderDays: 14
};

export const KOMUNITAS_DEFAULT_KEYS = Object.keys(KOMUNITAS_DEFAULTS) as (keyof KomunitasDefaults)[];

/** Rentang sah = rentang DTO pengaturan komunitas yang sama. `nullable`: null berarti tanpa batas. */
export const KOMUNITAS_DEFAULTS_BOUNDS: Record<keyof KomunitasDefaults, { min: number; max: number; label: string; nullable?: boolean }> = {
  withdrawMinDeposits: { min: 0, max: 52, label: 'Syarat setoran sebelum penarikan' },
  backdateLimitDays: { min: 1, max: 365, label: 'Batas hari mundur' },
  correctionLimitDays: { min: 1, max: 365, label: 'Batas hari koreksi Petugas' },
  pengurusCorrectionLimitDays: { min: 1, max: 365, label: 'Batas hari koreksi Pengurus' },
  eventPointsMax: { min: 0, max: 10000, label: 'Batas poin event' },
  maxPetugas: { min: 1, max: 50, label: 'Kuota Petugas', nullable: true },
  maxPengurus: { min: 1, max: 50, label: 'Kuota Pengurus', nullable: true },
  cashSettlementReminderDays: { min: 1, max: 90, label: 'Pengingat Setoran Bank' }
};

/** Validasi satu nilai; mengembalikan bilangan bulat bersih (atau null bila boleh) atau melempar 400. */
export function parseKomunitasDefault(key: keyof KomunitasDefaults, raw: unknown): number | null {
  const b = KOMUNITAS_DEFAULTS_BOUNDS[key];
  if (raw === null && b.nullable) return null;
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN;
  if (!Number.isFinite(n)) throw new BadRequestException(`${b.label} harus berupa angka`);
  if (!Number.isInteger(n)) throw new BadRequestException(`${b.label} harus bilangan bulat`);
  if (n < b.min) throw new BadRequestException(`${b.label} minimal ${b.min}`);
  if (n > b.max) throw new BadRequestException(`${b.label} maksimal ${b.max}`);
  return n;
}

/** Bawaan platform saat ini: nilai tersimpan, ditambal bawaan kode untuk kunci yang hilang atau rusak. */
export async function loadKomunitasDefaults(db: Pick<PrismaService, 'appSetting'> | Prisma.TransactionClient): Promise<KomunitasDefaults> {
  const row = await db.appSetting.findUnique({ where: { key: KOMUNITAS_DEFAULTS_SETTING_KEY } });
  const stored = (row?.value ?? {}) as Partial<Record<keyof KomunitasDefaults, unknown>>;
  const out: KomunitasDefaults = { ...KOMUNITAS_DEFAULTS };
  for (const k of KOMUNITAS_DEFAULT_KEYS) {
    const v = stored[k];
    const b = KOMUNITAS_DEFAULTS_BOUNDS[k];
    if (v === null && b.nullable) (out as unknown as Record<string, number | null>)[k] = null;
    else if (typeof v === 'number' && Number.isInteger(v) && v >= b.min && v <= b.max)
      (out as unknown as Record<string, number | null>)[k] = v;
  }
  return out;
}

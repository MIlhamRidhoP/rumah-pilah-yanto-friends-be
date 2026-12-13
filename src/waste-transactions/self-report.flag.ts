/**
 * Keputusan tim No. 33 & 58: Lapor Mandiri dinyalakan secara bawaan (`komunitas.selfReportEnabled = true`),
 * tiap pengurus komunitas dapat mematikannya, dan setoran laporan warga tetap berstatus SUBMITTED untuk dicek
 * petugas/pengurus sebelum sah. Variabel lingkungan `SELF_REPORT_ENABLED=false` tetap mematikan semua komunitas.
 */
export const SELF_REPORT_DISABLED_MESSAGE =
  'Lapor mandiri sedang dinonaktifkan di komunitas ini. Setor sampah lewat pencatat komunitas dengan menunjukkan kode QR-mu.';

export function isSelfReportEnabledForKomunitas(komunitasSelfReportEnabled: boolean, env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.SELF_REPORT_ENABLED === 'false') return false;
  return komunitasSelfReportEnabled === true;
}

export function isSelfReportEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.SELF_REPORT_ENABLED !== 'false';
}

/**
 * Keputusan tim No. 76: daftar alasan baku tindakan moderator yang aman ditampilkan
 * langsung kepada penulis konten (melalui notifikasi dan status moderasi).
 */
export const MODERATION_STANDARD_REASONS = [
  'Spam atau promosi',
  'Ujaran kebencian atau kata kasar',
  'Informasi menyesatkan',
  'Konten tidak relevan dengan komunitas',
  'Melanggar privasi orang lain',
  'Melanggar pedoman komunitas'
] as const;

export type ModerationStandardReason = (typeof MODERATION_STANDARD_REASONS)[number];

/** Hanya alasan yang ada di daftar baku yang ditampilkan persis ke penulis; teks bebas lain memakai alasan baku umum. */
export function visibleModerationReason(reason: string | null | undefined): ModerationStandardReason {
  const trimmed = reason?.trim() ?? '';
  const exact = MODERATION_STANDARD_REASONS.find((r) => r.toLowerCase() === trimmed.toLowerCase());
  return exact ?? 'Melanggar pedoman komunitas';
}

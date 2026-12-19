import {
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  IsUrl,
  Max,
  MaxLength,
  Min,
  ValidateIf
} from 'class-validator';
import { RewardDisplay, WasteFacility } from '@green-community/database';
import { ACTIVE_WASTE_FACILITIES } from '@green-community/types';
import { IsPhoneId, OptionalNotNull, Trim, TanpaTandaKurung } from '../../common/validation';

export class UpdateKomunitasDto {
  // Admin A2: alasan wajib 5..300 (dicek di service) bila pelakunya Admin; diabaikan untuk Pengurus. Tidak pernah disimpan sebagai kolom komunitas.
  @OptionalNotNull()
  @IsString()
  @MaxLength(300, { message: 'Alasan maksimal 300 karakter' })
  reason?: string;

  // D21: dipangkas; spasi saja ditolak.
  @OptionalNotNull()
  @Trim()
  @IsString()
  @IsNotEmpty({ message: 'Nama komunitas wajib diisi' })
  @MaxLength(120, { message: 'Nama komunitas maksimal 120 karakter' })
  @TanpaTandaKurung()
  name?: string;

  // Free-text override for the narahubung. An empty string clears it back to the
  // membership-derived value.
  @OptionalNotNull()
  @IsString()
  @MaxLength(100, { message: 'Nama narahubung maksimal 100 karakter' })
  @TanpaTandaKurung()
  contactName?: string;

  @OptionalNotNull()
  @IsString()
  @IsPhoneId({ message: 'Nomor kontak tidak valid. Gunakan nomor Indonesia, mis. 081234567890' })
  contactPhone?: string;

  // Membership (pengurus/petugas of this komunitas) that acts as the narahubung.
  // An explicit null unlinks it.
  @IsOptional()
  @ValidateIf((_o, value) => value !== null)
  @IsString()
  contactMembershipId?: string | null;

  @OptionalNotNull()
  @IsString()
  @MaxLength(2000, { message: 'Deskripsi maksimal 2000 karakter' })
  description?: string;

  // D21: hanya foto yang diunggah ke penyimpanan sendiri (folder community); dicek di KomunitasController.update.
  @OptionalNotNull()
  @ValidateIf((_o, value) => value !== '')
  @IsString()
  @MaxLength(500)
  @IsUrl(
    { protocols: ['http', 'https'], require_protocol: true, require_tld: false },
    { message: 'URL foto harus diawali http:// atau https://' }
  )
  photoUrl?: string;

  @OptionalNotNull()
  @IsString()
  @MaxLength(300, { message: 'Alamat maksimal 300 karakter' })
  address?: string;

  // What this komunitas shows its members: points only, rupiah only, or both.
  @OptionalNotNull()
  @IsIn(Object.values(RewardDisplay))
  rewardDisplay?: RewardDisplay;

  // Keputusan tim No. 8: konfirmasi eksplisit pengurus untuk mengonversi saldo tabungan warga ke poin saat beralih ke mode POINTS.
  @OptionalNotNull()
  @IsBoolean()
  confirmConvertSavings?: boolean;

  // Keputusan tim No. 33 & 58: sakelar Lapor Mandiri per komunitas (diatur pengurus).
  @OptionalNotNull()
  @IsBoolean()
  selfReportEnabled?: boolean;

  // Keputusan pemilik 10 Des: batas hari mundur tanggal timbang setoran baru oleh staf (bawaan 14).
  @OptionalNotNull()
  @IsInt({ message: 'Batas hari mundur harus bilangan bulat' })
  @Min(1, { message: 'Batas hari mundur minimal 1 hari' })
  @Max(365, { message: 'Batas hari mundur maksimal 365 hari' })
  backdateLimitDays?: number;

  // Keputusan pemilik 10 Des: batas hari untuk koreksi langsung Petugas dan pengajuan koreksi (bawaan 7).
  @OptionalNotNull()
  @IsInt({ message: 'Batas hari koreksi harus bilangan bulat' })
  @Min(1, { message: 'Batas hari koreksi minimal 1 hari' })
  @Max(365, { message: 'Batas hari koreksi maksimal 365 hari' })
  correctionLimitDays?: number;

  // Pengurus tahap 4 (11 Des No. 9): ambang berat setoran tidak lazim (kg) per komunitas, bawaan 50.
  @OptionalNotNull()
  @IsNumber(
    { allowNaN: false, allowInfinity: false, maxDecimalPlaces: 2 },
    { message: 'Ambang berat harus berupa angka (maksimal 2 desimal)' }
  )
  @Min(1, { message: 'Ambang berat minimal 1 kg' })
  @Max(1000, { message: 'Ambang berat maksimal 1.000 kg' })
  unusualWeightKg?: number;

  // Pengurus tahap 5 (11 Des No. 15): kirim notifikasi ke Anggota saat harga katalog berubah (bawaan mati).
  @OptionalNotNull()
  @IsBoolean()
  priceChangeNotify?: boolean;

  // Pengurus tahap 5 (11 Des No. 16): ambang anomali per komunitas.
  @OptionalNotNull()
  @IsInt({ message: 'Batas hari menunggu harus bilangan bulat' })
  @Min(1, { message: 'Batas hari menunggu minimal 1 hari' })
  @Max(60, { message: 'Batas hari menunggu maksimal 60 hari' })
  anomalyPendingDays?: number;

  @OptionalNotNull()
  @IsInt({ message: 'Batas koreksi per setoran harus bilangan bulat' })
  @Min(1, { message: 'Batas koreksi per setoran minimal 1' })
  @Max(20, { message: 'Batas koreksi per setoran maksimal 20' })
  anomalyCorrectionsPerDeposit?: number;

  @OptionalNotNull()
  @IsInt({ message: 'Batas koreksi per pencatat harus bilangan bulat' })
  @Min(1, { message: 'Batas koreksi per pencatat minimal 1' })
  @Max(100, { message: 'Batas koreksi per pencatat maksimal 100' })
  anomalyCorrectionsPerRecorder?: number;

  @OptionalNotNull()
  @IsInt({ message: 'Toleransi selisih kertas harus bilangan bulat rupiah' })
  @Min(0, { message: 'Toleransi selisih kertas minimal Rp 0' })
  @Max(10000000, { message: 'Toleransi selisih kertas maksimal Rp 10.000.000' })
  anomalyPaperDiffTolerance?: number;

  // Pengurus tahap 1 (10 Des): batas hari koreksi langsung oleh Pengurus sejak tanggal timbang (bawaan 365).
  @OptionalNotNull()
  @IsInt({ message: 'Batas hari koreksi Pengurus harus bilangan bulat' })
  @Min(1, { message: 'Batas hari koreksi Pengurus minimal 1 hari' })
  @Max(365, { message: 'Batas hari koreksi Pengurus maksimal 365 hari' })
  pengurusCorrectionLimitDays?: number;

  // Bila menyala dan ada >= 2 Pengurus aktif, koreksi setoran terverifikasi oleh Pengurus harus lewat pengajuan yang disetujui Pengurus lain.
  @OptionalNotNull()
  @IsBoolean()
  pengurusCorrectionNeedsApproval?: boolean;

  // Bila mati, Pengurus tidak dapat menghapus setoran (bawaan menyala).
  @OptionalNotNull()
  @IsBoolean()
  pengurusCanDeleteDeposits?: boolean;

  // Kuota akun staf aktif (keputusan pemilik 10 Des): 1..50; null = tanpa batas. Diatur Pengurus dan admin global.
  @IsOptional()
  @IsInt({ message: 'Kuota Petugas harus bilangan bulat' })
  @Min(1, { message: 'Kuota Petugas minimal 1' })
  @Max(50, { message: 'Kuota Petugas maksimal 50' })
  maxPetugas?: number | null;

  @IsOptional()
  @IsInt({ message: 'Kuota Pengurus harus bilangan bulat' })
  @Min(1, { message: 'Kuota Pengurus minimal 1' })
  @Max(50, { message: 'Kuota Pengurus maksimal 50' })
  maxPengurus?: number | null;

  // Pengurus tahap 6 (12 Des): batas atas poin per event yang boleh ditentukan Pengurus. HANYA Admin yang boleh mengubah (controller menolak Pengurus).
  @OptionalNotNull()
  @IsInt({ message: 'Batas poin event harus bilangan bulat' })
  @Min(0, { message: 'Batas poin event minimal 0' })
  @Max(10000, { message: 'Batas poin event maksimal 10.000' })
  eventPointsMax?: number;

  // Pengurus tahap 2 (10 Des): batas nominal pencairan per pengajuan/penarikan; null = tanpa batas. Diatur Pengurus dan admin global.
  @IsOptional()
  @IsInt({ message: 'Minimal pencairan harus bilangan bulat' })
  @Min(1, { message: 'Minimal pencairan minimal Rp 1' })
  @Max(1000000000, { message: 'Minimal pencairan terlalu besar' })
  withdrawMinAmount?: number | null;

  @IsOptional()
  @IsInt({ message: 'Maksimal pencairan harus bilangan bulat' })
  @Min(1, { message: 'Maksimal pencairan minimal Rp 1' })
  @Max(1000000000, { message: 'Maksimal pencairan terlalu besar' })
  withdrawMaxAmount?: number | null;

  // Bila mati, Petugas ditolak (403) saat membuat penyelesaian Setoran Bank; pembatalan tetap hanya Pengurus (bawaan menyala).
  @OptionalNotNull()
  @IsBoolean()
  petugasCanRecordCashSettlement?: boolean;

  // Pembulatan pembagian uang Setoran Bank ke anggota: 0 = tanpa, 100 (bawaan, sama dengan perilaku lama), 500.
  @OptionalNotNull()
  @IsIn([0, 100, 500], { message: 'Pembulatan harus 0, 100, atau 500' })
  cashSettlementRounding?: number;

  // Pengingat Setoran Bank: ambang hari setoran tertua belum dijual sebelum ditandai mendesak (bawaan 14).
  @OptionalNotNull()
  @IsInt({ message: 'Pengingat harus bilangan bulat' })
  @Min(1, { message: 'Pengingat minimal 1 hari' })
  @Max(90, { message: 'Pengingat maksimal 90 hari' })
  cashSettlementReminderDays?: number;

  // Pengurus boleh mengatur ulang sandi Anggota/Petugas komunitasnya (bawaan menyala). Bila mati, endpoint atur ulang sandi ditolak 403.
  @OptionalNotNull()
  @IsBoolean()
  pengurusCanResetPassword?: boolean;

  @IsOptional()
  @IsNumber()
  @Min(-90, { message: 'Garis lintang harus di antara -90 dan 90' })
  @Max(90, { message: 'Garis lintang harus di antara -90 dan 90' })
  lat?: number;

  @IsOptional()
  @IsNumber()
  @Min(-180, { message: 'Garis bujur harus di antara -180 dan 180' })
  @Max(180, { message: 'Garis bujur harus di antara -180 dan 180' })
  lng?: number;

  // ACTIVE_WASTE_FACILITIES excludes retired types (CAMPUR, LAIN_LAIN, BIJIH_PLASTIK) — a
  // komunitas's facilities list must never gain one of those back. See RETIRED_WASTE_FACILITIES.
  @OptionalNotNull()
  @IsArray()
  @IsIn(ACTIVE_WASTE_FACILITIES, { each: true })
  facilities?: WasteFacility[];
}

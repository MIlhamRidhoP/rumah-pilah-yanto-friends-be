/**
 * Batas percobaan OTP salah per (alur + akun + IP) dalam satu jam, di memori satu proses (sama seperti penghitung throttler).
 * Tujuan (B-5): orang lain dari SATU IP tidak bisa menghanguskan OTP korban. Batas per IP sengaja lebih kecil daripada
 * OTP_MAX_ATTEMPTS, jadi satu IP tidak pernah sanggup membuat OTP korban habis percobaan; percobaan di atas batas ditolak tanpa
 * menyentuh hitungan OTP di database.
 */
const WINDOW_MS = 60 * 60 * 1000;

/** Batas keras jumlah kunci di peta; di atas ini kunci tertua (urutan sisip Map) dibuang saat sisip kunci baru. */
export const OTP_LIMITER_MAX_KUNCI = 10_000;
/** Pemangkasan kunci kedaluwarsa dijalankan paling sering sekali per selang ini (dan hanya saat ada panggilan). */
const SELANG_PANGKAS_MS = 5 * 60 * 1000;

export class OtpIpLimiter {
  /** Kunci diurutkan menurut sisip: `set` pada kunci lama tidak mengubah urutan, jadi kunci pertama = terlama disisipkan. */
  private readonly gagal = new Map<string, number[]>();
  private pangkasTerakhir = 0;

  constructor(
    private readonly maxPerWindow: number,
    private readonly maxKunci = OTP_LIMITER_MAX_KUNCI
  ) {}

  get jumlahKunci(): number {
    return this.gagal.size;
  }

  private segar(key: string, now: number): number[] {
    const list = (this.gagal.get(key) ?? []).filter((t) => now - t < WINDOW_MS);
    if (list.length === 0) this.gagal.delete(key);
    else this.gagal.set(key, list);
    return list;
  }

  /** Buang kunci yang semua catatannya sudah di luar jendela. Terbatas satu kali per SELANG_PANGKAS_MS, jadi biaya teramortisasi O(1) per panggilan. */
  private pangkasBerkala(now: number): void {
    if (now - this.pangkasTerakhir < SELANG_PANGKAS_MS) return;
    this.pangkasTerakhir = now;
    for (const [k, list] of this.gagal) {
      if (list.length === 0 || now - list[list.length - 1] >= WINDOW_MS) this.gagal.delete(k);
    }
  }

  /** True bila IP ini sudah mencapai batas salah untuk akun itu. */
  terkunci(key: string, now = Date.now()): boolean {
    this.pangkasBerkala(now);
    return this.segar(key, now).length >= this.maxPerWindow;
  }

  catatGagal(key: string, now = Date.now()): void {
    this.pangkasBerkala(now);
    const list = this.segar(key, now);
    const baru = !this.gagal.has(key);
    list.push(now);
    this.gagal.set(key, list);
    // Batas keras: sisip kunci baru saat penuh membuang kunci tertua (satu per sisip, O(1)).
    if (baru && this.gagal.size > this.maxKunci) {
      const tertua = this.gagal.keys().next().value;
      if (tertua !== undefined) this.gagal.delete(tertua);
    }
  }

  reset(key: string): void {
    this.gagal.delete(key);
  }
}

# Rumah Pilah — Backend (v2)

Backend **Rumah Pilah v2**, platform SaaS bank sampah untuk komunitas di Bandung. Setiap Komunitas/TPS adalah satu *tenant*. Peran: `PETUGAS` (mencatat setoran), `ANGGOTA` (penyetor, mengumpulkan poin), `PENGURUS` (admin komunitas), serta `SUPER_ADMIN`/`REGIONAL_ADMIN` (admin kota).

- **Stack:** NestJS 10, Prisma 5, PostgreSQL, TypeScript, pnpm workspace.
- **Workspace:** aplikasi API ada di akar repo; `packages/database` (skema Prisma, migrasi, seed) dan `packages/types` (enum/DTO bersama) adalah paket internal.
- **Asal kode:** basis kode berasal dari repo satriavilly, dikembangkan lebih lanjut oleh tim **Yanto & Friends — PROTEIN**.
- **Repositori privat.** Frontend ada di repo terpisah.

Dokumentasi domain yang lebih rinci ada di [APPLICATION.md](APPLICATION.md) dan [CLAUDE.md](CLAUDE.md).

## Prasyarat

- Node.js >= 20 (disarankan 22 LTS)
- pnpm 9.15.0 (`corepack enable` lalu `corepack prepare pnpm@9.15.0 --activate`)
- Docker Desktop
- Git

## Pemasangan dari nol

1. **Jalankan PostgreSQL di Docker** (isi password sendiri):

   ```bash
   docker run --name pg-protein -e POSTGRES_PASSWORD=<password-pilihan-anda> -e POSTGRES_DB=rumahpilah -p 5432:5432 -d postgres:16
   ```

2. **Buat file `.env`** di akar repo **dan salinannya di `packages/database/.env`** (Prisma dijalankan dari `packages/database`). Mulai dari [.env.example](.env.example), lalu isi `DATABASE_URL`, `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET`. Lihat bagian [Variabel lingkungan](#variabel-lingkungan).

3. **Pasang dependensi:**

   ```bash
   pnpm install
   ```

4. **Generate Prisma Client:**

   ```bash
   pnpm db:generate
   ```

5. **Terapkan migrasi:**

   ```bash
   pnpm db:migrate:deploy
   ```

6. **Seed data awal** (lihat [Seed](#seed) untuk pengaturan password dulu):

   ```bash
   pnpm db:seed
   ```

7. **Jalankan server:**

   ```bash
   pnpm dev
   ```

   `pnpm dev` otomatis membangun `packages/database` dan `packages/types` lebih dulu, lalu menjalankan `nest start --watch`.

## Variabel lingkungan

Divalidasi di [src/config/env.validation.ts](src/config/env.validation.ts); aplikasi gagal start bila variabel wajib kosong. Contoh lengkap ada di [.env.example](.env.example).

| Variabel | Wajib? | Bawaan | Keterangan |
|---|---|---|---|
| `DATABASE_URL` | **Wajib** | — | URL koneksi PostgreSQL. **Harus menunjuk ke database lokal Anda**, dan password-nya sama dengan password kontainer Postgres. |
| `JWT_ACCESS_SECRET` | **Wajib** | — | Kunci penanda access token (juga dipakai untuk token reset password dan MFA). |
| `JWT_REFRESH_SECRET` | **Wajib** | — | Kunci penanda refresh token. |
| `NODE_ENV` | Opsional | `development` | `development`, `production`, atau `test`. Di `production` Swagger dimatikan dan CORS dibatasi ke `CORS_ORIGIN`. |
| `API_PORT` | Opsional | `3333` | Port server. |
| `JWT_ACCESS_TTL` | Opsional | `15m` | Masa berlaku access token. |
| `JWT_REFRESH_TTL` | Opsional | `7d` | Masa berlaku refresh token. |
| `MFA_SECRET_ENCRYPTION_KEY` | Opsional di dev, **wajib di production** | — | Kunci enkripsi rahasia TOTP (64 karakter hex atau base64 untuk 32 byte). Bila kosong di dev, kunci diturunkan dari `JWT_ACCESS_SECRET`. |
| `CORS_ORIGIN` | Opsional | `https://rumahpilah.org` | Alamat frontend; pisahkan dengan koma bila lebih dari satu. **Hanya berlaku saat `NODE_ENV=production`.** Di development CORS sudah terbuka otomatis, jadi tidak perlu diisi untuk setup lokal. |
| `STORAGE_DRIVER` | Opsional | `local` | `local` (berkas di folder `storage/`, dilayani di `/uploads`) atau `ftp`. |
| `FTP_HOST`, `FTP_USER`, `FTP_PASSWORD`, `STATICS_PUBLIC_URL` | Wajib **hanya jika** `STORAGE_DRIVER=ftp` | — | Kredensial FTP dan URL publik berkas statis. |
| `FTP_PORT` | Opsional | `21` | Port FTP. |
| `SMTP_HOST`, `SMTP_USER`, `SMTP_PASSWORD` | Opsional | — | Pengiriman email lewat SMTP; ketiganya harus terisi agar aktif. |
| `SMTP_PORT` | Opsional | `465` | Port 465 memakai koneksi aman (TLS). |
| `RESEND_API_KEY` | Opsional | — | Alternatif pengiriman email lewat Resend; dipakai hanya bila SMTP tidak dikonfigurasi. |
| `MAIL_FROM` | Opsional | `Rumah Pilah <onboarding@resend.dev>` | Alamat pengirim email. |
| `REDIS_URL` | Opsional | — | Divalidasi tetapi **belum dipakai** kode. |
| `S3_ENDPOINT`, `S3_BUCKET` | Opsional | — | Divalidasi tetapi **belum dipakai** kode. |
| `DLH_API_BASE_URL` | Opsional | — | URL API DLH (integrasi masih mock). |
| `DLH_SYNC_MOCK` | Opsional | `true` | Mode mock integrasi DLH. |

Variabel tambahan yang dibaca kode tetapi tidak ada di validasi: `STORAGE_ROOT` (folder penyimpanan lokal, bawaan `./storage`) dan `APP_PUBLIC_URL` (basis URL berkas lokal, bawaan `http://localhost:<API_PORT>`).

### Membuat kunci acak

```bash
node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"
```

Jalankan dua kali, satu untuk `JWT_ACCESS_SECRET` dan satu untuk `JWT_REFRESH_SECRET` (nilainya harus berbeda). Untuk `MFA_SECRET_ENCRYPTION_KEY`:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

## Seed

`pnpm db:seed` (idempoten) membuat komunitas `melati-hijau` beserta katalog sampah, reward, dan 4 akun:

| Email | Peran | Password |
|---|---|---|
| `admin@greencommunity.id` | Admin regional | nilai `SEED_ADMIN_PASSWORD` |
| `komunitas@tpsmelati.id` | Pengurus | nilai `SEED_PENGURUS_PASSWORD` |
| `petugas@tpsmelati.id` | Petugas | nilai `SEED_PETUGAS_PASSWORD` |
| `agus.s@gmail.com` | Anggota | nilai `SEED_ANGGOTA_PASSWORD` |

Password ini hanya contoh untuk database lokal dan tidak boleh dipakai di server mana pun.

Password diambil dari variabel `SEED_ADMIN_PASSWORD`, `SEED_PENGURUS_PASSWORD`, `SEED_PETUGAS_PASSWORD`, `SEED_ANGGOTA_PASSWORD`. Set di sesi terminal **sebelum** seed. Contoh PowerShell:

```powershell
$env:SEED_ADMIN_PASSWORD = "<isi-sandi-kuat-sendiri>"
$env:SEED_PENGURUS_PASSWORD = "<isi-sandi-kuat-sendiri>"
$env:SEED_PETUGAS_PASSWORD = "<isi-sandi-kuat-sendiri>"
$env:SEED_ANGGOTA_PASSWORD = "<isi-sandi-kuat-sendiri>"
pnpm db:seed
```

Bila variabel kosong, password dibuat acak dan **tidak dicetak** (akun tak bisa dipakai login sampai Anda mengaturnya dengan `pnpm reset:password <email> <password-baru>`). Karena seed memakai *upsert* tanpa menimpa, akun yang sudah ada tidak berubah password-nya saat seed diulang.

`pnpm db:seed:demo` (jalankan setelah `db:seed`, hanya untuk lokal/staging) menambah 4 komunitas demo, satu pengurus kedua untuk `melati-hijau`, riwayat setoran, dan data contoh. Akun yang ditambahkan (lihat [packages/database/prisma/seed-demo.ts](packages/database/prisma/seed-demo.ts)):

- `siti.aminah@tpsmelati.id` (pengurus kedua melati-hijau)
- Sumber Hidup: `komunitas@sumberhidup.id`, `petugas@sumberhidup.id`, `anggota@sumberhidup.id`
- Cibaduyut Berdaya: `komunitas@cibaduyut.id`, `petugas@cibaduyut.id`, `anggota@cibaduyut.id`
- Buah Batu Lestari: `komunitas@buahbatu.id`, `petugas@buahbatu.id`, `anggota@buahbatu.id`
- Sukajadi Bersih: `komunitas@sukajadi.id`, `petugas@sukajadi.id`, `anggota@sukajadi.id`

Password akun demo ini tertanam di kode; lihat konstanta `DEMO_KOMUNITAS_PASSWORD` di [seed-helpers.ts](packages/database/prisma/seed-helpers.ts). Akun demo hanya boleh dipakai di lokal. Jangan jalankan `db:seed:demo` di production.

## Memastikan backend hidup

- API: <http://localhost:3333/api>
- Swagger: <http://localhost:3333/api/docs> (hanya saat `NODE_ENV` bukan `production`)

Terminal akan menampilkan `Green Community API listening on http://localhost:3333/api`. Bila `API_PORT` diubah, sesuaikan port-nya.

## Skrip

Dijalankan dari akar repo dengan `pnpm <skrip>`.

| Skrip | Fungsi |
|---|---|
| `dev` | Bangun paket internal, lalu `nest start --watch` |
| `build` | Bangun paket internal, lalu `nest build` |
| `start` | Jalankan hasil build (`node dist/main.js`) |
| `lint` | ESLint untuk `src/**/*.ts` |
| `type-check` | `tsc --noEmit` (setelah membangun paket internal) |
| `format` | Prettier untuk `ts`, `md`, `json` |
| `test` | **Hanya `echo "no tests yet"` — belum ada tes** |
| `db:generate` | `prisma generate` |
| `db:migrate` | `prisma migrate dev` (buat/terapkan migrasi saat development) |
| `db:migrate:deploy` | `prisma migrate deploy` (terapkan migrasi yang ada) |
| `db:seed` | Seed data esensial |
| `db:seed:demo` | Seed data demo/QA (hanya lokal/staging) |
| `db:cleanup:dummy` | Membersihkan data dummy (`cleanup-dummy-data.ts`) |
| `db:studio` | Prisma Studio |
| `reset:password` | `pnpm reset:password <email> <password-baru>` — ganti password dan batalkan sesi lama |
| `reset:mfa` | Reset MFA/TOTP seorang pengguna |
| `grant:role` | Memberi peran global ke pengguna |
| `test:mfa` | Skrip uji manual MFA |
| `verify:ftp-storage` | Memeriksa koneksi penyimpanan FTP |
| `backfill:komunitas-catalog` | Backfill katalog sampah per komunitas |
| `backfill:bersih-ceria-points` | Backfill poin komunitas Bersih Ceria |
| `import:amerta`, `import:bersih-ceria` | Impor data komunitas tertentu. Email dan sandi akun diambil dari variabel lingkungan `IMPORT_AMERTA_PENGURUS_EMAIL`, `IMPORT_AMERTA_PETUGAS_EMAIL`, `IMPORT_BERSIH_CERIA_PENGURUS_EMAIL`, `IMPORT_BERSIH_CERIA_PETUGAS_EMAIL`, `IMPORT_AMERTA_PENGURUS_PASSWORD`, `IMPORT_AMERTA_PETUGAS_PASSWORD`, `IMPORT_BERSIH_CERIA_PENGURUS_PASSWORD`, `IMPORT_BERSIH_CERIA_PETUGAS_PASSWORD`, `IMPORT_BERSIH_CERIA_ANGGOTA_PASSWORD` (minimal 8 karakter) |

Skrip di folder [scripts/](scripts/) menerima argumen; baca kepala tiap berkas sebelum menjalankannya.

## Struktur `src/`

Satu modul per domain: `Controller → Service → DTO → PrismaService`. Akses Prisma dibatasi di service modul masing-masing; efek lintas modul lewat `@nestjs/event-emitter`.

| Modul | Fungsi |
|---|---|
| `auth` | Login, registrasi, verifikasi email (OTP), reset password, token JWT, dan MFA/TOTP |
| `users` | Profil dan manajemen pengguna |
| `komunitas` | Pendaftaran, verifikasi, keanggotaan, dan pengaturan komunitas/TPS |
| `waste-transactions` | Pencatatan setoran sampah; memicu event `points.earn` |
| `waste-catalog` | Katalog jenis sampah dan harga, global dan per komunitas |
| `points-wallet` | Buku besar poin anggota (menerima event `points.earn`) |
| `rewards` | Katalog reward dan penukaran poin |
| `reports` | Laporan setoran dan rekap |
| `dashboard` | Ringkasan statistik untuk komunitas dan admin kota |
| `knowledge-hub` | Artikel edukasi |
| `community-feed` | Linimasa/postingan komunitas, komentar, dan suka |
| `moderation` | Moderasi postingan dan jejak audit |
| `events` | Acara platform dan pendaftaran peserta |
| `leaderboard` | Papan peringkat |
| `notifications` | Notifikasi pengguna |
| `exchange-rates` | Kurs poin/rupiah per komunitas |
| `cash-settlements` | Penyelesaian/pencairan tunai |
| `point-rules` | Aturan perolehan poin |
| `qr` | Pembuatan dan pemindaian QR |
| `media` | Unggah berkas (penyimpanan lokal atau FTP) |
| `mail` | Pengiriman email (SMTP atau Resend) |
| `prisma` | `PrismaService` bersama |
| `config` | Konfigurasi dan validasi variabel lingkungan |
| `common` | Guard, decorator, filter, interceptor, dan utilitas kripto |

## Catatan penting

- **Email belum dikonfigurasi di lokal.** Tanpa `SMTP_*` atau `RESEND_API_KEY`, `MailService` hanya mencatat peringatan (`Mail belum dikonfigurasi — melewati email ...`) dan melewati pengiriman.
- **Verifikasi akun baru secara lokal.** Dari pemeriksaan kode:
  - Login **tidak** mensyaratkan `emailVerifiedAt`, jadi akun baru tetap bisa masuk meski email tidak terkirim.
  - Saat email belum dikonfigurasi, kode OTP (verifikasi email dan reset password) diganti konstanta tetap `DEV_STATIC_OTP` di [src/auth/auth.constants.ts](src/auth/auth.constants.ts), sehingga alur OTP tetap bisa diuji lewat endpoint verifikasi.
  - Alternatif: jalankan `pnpm db:studio`, buka tabel `users`, lalu isi kolom `emailVerifiedAt` dengan waktu saat ini.
  - Pengurus komunitas baru tetap tidak bisa login sebelum komunitasnya disetujui admin (`verificationStatus = APPROVED`); setujui lewat akun admin regional atau ubah di Prisma Studio.
- **Redis belum dipakai.** `docker-compose.yml` hanya berisi Redis dan `REDIS_URL` hanya divalidasi; tidak ada kode yang memakainya. Anda tidak perlu menjalankannya.
- **Migrasi lama menanam password demo.** Migrasi `20260806200000_set_demo_account_passwords` dan `20260807090000_update_admin_password` menimpa hash password akun demo (termasuk `admin@greencommunity.id`) bila akunnya ada. **Jangan jalankan migrasi ini di lingkungan selain lokal**, atau segera ganti password akun tersebut sesudahnya.
- Integrasi DLH sepenuhnya mock (`DLH_SYNC_MOCK`).

## Pemecahan masalah

| Gejala | Penyebab dan solusi |
|---|---|
| Prisma `P1000: Authentication failed` | Password di `DATABASE_URL` berbeda dengan `POSTGRES_PASSWORD` kontainer. Samakan, atau hapus kontainer (`docker rm -f pg-protein`) lalu buat ulang. Karakter khusus di password harus di-*URL-encode*. |
| `port 5432 is already allocated` | Port dipakai Postgres lain. Hentikan yang lama, atau petakan ke port lain (`-p 5433:5432`) dan ubah port di `DATABASE_URL`. |
| `.env` tidak terbaca / nilai aneh | Biasanya masalah encoding: redirect PowerShell (`>`) menulis UTF-16. Buat `.env` lewat editor (simpan UTF-8) atau Node, bukan redirect. Ingat juga salinan di `packages/database/.env`. |
| Galat tipe Prisma / model tidak ditemukan | Jalankan ulang `pnpm db:generate` setiap kali `schema.prisma` berubah atau setelah `git pull` yang mengubah skema. |
| `Config validation error` saat start | Variabel wajib (`DATABASE_URL`, `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET`) kosong atau tidak terbaca dari `.env` di akar repo. |

## Alur kerja tim

- Cabang `main` = stabil; `staging` = pengujian.
- Buat cabang dari `staging` dengan awalan `fix/...` atau `feat/...`, lalu buka **Pull Request ke `staging`**.
- Tidak ada push langsung ke `staging` maupun `main`.
- **Dilarang** meng-commit `.env` atau data warga (nama, telepon, alamat, dan sejenisnya). `.gitignore` sudah mengecualikan `.env*` kecuali `.env.example`.

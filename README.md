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
| `NODE_ENV` | Opsional | `development` | `development`, `production`, atau `test`. Di `production` Swagger dimatikan dan CORS dibatasi ke `CORS_ORIGIN`. **WAJIB `NODE_ENV=production` di server yang dapat diakses publik**: tanpa itu Swagger tetap terbuka dan CORS terbuka untuk semua origin. |
| `API_PORT` | Opsional | `3333` | Port server. |
| `JWT_ACCESS_TTL` | Opsional | `15m` | Masa berlaku access token. |
| `JWT_REFRESH_TTL` | Opsional | `7d` | Masa berlaku refresh token. |
| `OTP_TTL_MINUTES` | Opsional | `10` | Masa berlaku kode OTP verifikasi email dan reset kata sandi dalam menit (`1`–`60`). Samakan dengan `NEXT_PUBLIC_OTP_TTL_MINUTES` di frontend. |
| `MFA_SECRET_ENCRYPTION_KEY` | Opsional di dev, **wajib di production** | — | Kunci enkripsi rahasia TOTP (64 karakter hex atau base64 untuk 32 byte). Bila kosong di dev, kunci diturunkan dari `JWT_ACCESS_SECRET`. |
| `CORS_ORIGIN` | Opsional | `https://rumahpilah.org` | Alamat frontend; pisahkan dengan koma bila lebih dari satu. **Hanya berlaku saat `NODE_ENV=production`.** Di development CORS sudah terbuka otomatis, jadi tidak perlu diisi untuk setup lokal. |
| `TRUST_PROXY` | Opsional | `false` | Jumlah hop reverse proxy yang dipercaya (mis. `1`) agar batas laju menghitung IP pengunjung, bukan IP proxy. Wajib disetel saat deploy di belakang proxy; `true` ditolak (dianggap `false`). |
| `STORAGE_DRIVER` | Opsional | `local` | `local` (berkas di folder `storage/`, dilayani di `/uploads`) atau `ftp`. |
| `FTP_HOST`, `FTP_USER`, `FTP_PASSWORD`, `STATICS_PUBLIC_URL` | Wajib **hanya jika** `STORAGE_DRIVER=ftp` | — | Kredensial FTP dan URL publik berkas statis. |
| `FTP_PORT` | Opsional | `21` | Port FTP. |
| `SMTP_HOST`, `SMTP_USER`, `SMTP_PASSWORD` | Opsional | — | Pengiriman email lewat SMTP. Di `production` ketiganya wajib terisi; di luar `production`, `SMTP_HOST` dapat dipakai tanpa `SMTP_USER`/`SMTP_PASSWORD` untuk sandbox lokal seperti Mailpit. |
| `SMTP_PORT` | Opsional | `465` | Port SMTP (`465` SMTPS, `587` STARTTLS, `1025` Mailpit lokal). |
| `SMTP_SECURE` | Opsional | Otomatis (`true` bila port `465`) | `'true'` untuk TLS implisit atau `'false'` untuk STARTTLS/Mailpit. |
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

Semua identitas seed fiktif: email memakai domain cadangan `.test` (tidak bisa didaftarkan, jadi tidak ada orang nyata di baliknya) dan nomor HP berpola `0800-0000-00xx`. Seed menolak berjalan bila `NODE_ENV=production`.

### Seed inti: `pnpm db:seed` (idempoten)

Membuat komunitas `melati-hijau` beserta katalog sampah, reward, dua event, dan 4 akun:

| Email | Peran | Komunitas | Sandi |
|---|---|---|---|
| `admin@rumahpilah.test` | Admin regional (wilayah Antapani; juga dikenali sebagai Super Admin lewat `SUPER_ADMIN_EMAIL`) | - | `SEED_ADMIN_PASSWORD` |
| `komunitas@melati.test` | Pengurus (+ Anggota) | melati-hijau | `SEED_PENGURUS_PASSWORD` |
| `petugas@melati.test` | Petugas (+ Anggota) | melati-hijau | `SEED_PETUGAS_PASSWORD` |
| `agus@warga.test` | Anggota | melati-hijau | `SEED_ANGGOTA_PASSWORD` |

Atur sandi di sesi terminal **sebelum** seed. Contoh PowerShell:

```powershell
$env:SEED_ADMIN_PASSWORD = "<isi-sandi-kuat-sendiri>"
$env:SEED_PENGURUS_PASSWORD = "<isi-sandi-kuat-sendiri>"
$env:SEED_PETUGAS_PASSWORD = "<isi-sandi-kuat-sendiri>"
$env:SEED_ANGGOTA_PASSWORD = "<isi-sandi-kuat-sendiri>"
pnpm db:seed
```

Bila variabel kosong, sandi dibuat acak dan **tidak dicetak** (akun tak bisa dipakai login sampai Anda mengaturnya dengan `pnpm reset:password <email> <password-baru>`). Seed memakai *upsert* tanpa menimpa, jadi akun yang sudah ada tidak berubah sandinya saat seed diulang.

### Seed demo: `pnpm db:seed:demo` (idempoten, jalankan setelah `db:seed`)

Hanya untuk lokal/uji. **JANGAN dijalankan di server publik atau yang dapat diakses orang lain**: akun demo memakai sandi bersama yang bawaannya publik.

Sandi semua akun demo di bawah ini dibaca dari `SEED_DEMO_PASSWORD`. Bila kosong dan `NODE_ENV` bukan `production`, dipakai bawaan `Demo#2026`. Pola ini beda dari akun inti (yang acak bila kosong) supaya penguji bisa langsung masuk. Atur sebelum seed pertama; akun yang sudah ada tidak diubah saat seed diulang. Lihat `resolveDemoPassword` di [seed-helpers.ts](packages/database/prisma/seed-helpers.ts).

| Email | Peran | Komunitas |
|---|---|---|
| `siti.aminah@melati.test` | Pengurus kedua (+ Anggota) | melati-hijau |
| `komunitas@sumberhidup.test` | Pengurus (+ Anggota) | Sumber Hidup (status PENDING) |
| `petugas@sumberhidup.test` | Petugas (+ Anggota) | Sumber Hidup |
| `anggota@sumberhidup.test` | Anggota | Sumber Hidup |
| `komunitas@cibaduyut.test` | Pengurus (+ Anggota) | Cibaduyut Berdaya |
| `petugas@cibaduyut.test` | Petugas (+ Anggota) | Cibaduyut Berdaya |
| `anggota@cibaduyut.test` | Anggota | Cibaduyut Berdaya |
| `komunitas@buahbatu.test` | Pengurus (+ Anggota) | Buah Batu Lestari |
| `petugas@buahbatu.test` | Petugas (+ Anggota) | Buah Batu Lestari |
| `anggota@buahbatu.test` | Anggota | Buah Batu Lestari |
| `komunitas@sukajadi.test` | Pengurus (+ Anggota) | Sukajadi Bersih |
| `petugas@sukajadi.test` | Petugas (+ Anggota) | Sukajadi Bersih |
| `anggota@sukajadi.test` | Anggota | Sukajadi Bersih |

Data yang ikut dibuat (kode: [seed-demo.ts](packages/database/prisma/seed-demo.ts)):

- 4 komunitas tambahan, tautan antarkomunitas, riwayat setoran, satu setoran contoh dan satu pendaftaran event.
- Di `melati-hijau` (mode imbalan diubah ke `BOTH` supaya tabungan rupiah dan poin sama-sama bisa dicoba), untuk `agus@warga.test`:
  - Buku tabungan: saldo awal, setoran, satu pencairan disetujui; pengajuan pencairan satu menunggu dan satu ditolak. Saldo tidak pernah minus.
  - Penukaran hadiah: satu menunggu diambil, satu selesai; buku poin (REDEEM) sesuai saldo.
  - Feed komunitas: pengumuman tersemat, kabar warga, suka, dan komentar.
  - Pasar: produk (aktif dan draf) dan satu pesanan menunggu.

Catatan: migrasi lama (`20260806200000_set_demo_account_passwords`, `20260807090000_update_admin_password`) menyebut email seed lama; pada database baru tanpa email itu migrasi tersebut tidak mengubah apa pun.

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
  - Saat email belum dikonfigurasi, kode OTP (verifikasi email dan reset password) tetap acak dan tidak terkirim. Untuk uji lokal, setel `ALLOW_STATIC_OTP=true` di `.env` (hanya berlaku bila `NODE_ENV` bukan `production`) supaya kode menjadi konstanta `DEV_STATIC_OTP` di [src/auth/auth.constants.ts](src/auth/auth.constants.ts), sehingga alur OTP tetap bisa diuji lewat endpoint verifikasi.
  - Alternatif: jalankan `pnpm db:studio`, buka tabel `users`, lalu isi kolom `emailVerifiedAt` dengan waktu saat ini.
  - Pengurus komunitas baru tetap tidak bisa login sebelum komunitasnya disetujui admin (`verificationStatus = APPROVED`); setujui lewat akun admin regional atau ubah di Prisma Studio.
- **Redis belum dipakai.** `docker-compose.yml` hanya berisi Redis dan `REDIS_URL` hanya divalidasi; tidak ada kode yang memakainya. Anda tidak perlu menjalankannya.
- **Migrasi lama menanam password demo.** Migrasi `20260806200000_set_demo_account_passwords` dan `20260807090000_update_admin_password` menimpa hash password akun demo (email lama `admin@greencommunity.id` dan sejenisnya; seed kini memakai email `.test`) bila akunnya ada. **Jangan jalankan migrasi ini di lingkungan selain lokal**, atau segera ganti password akun tersebut sesudahnya.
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

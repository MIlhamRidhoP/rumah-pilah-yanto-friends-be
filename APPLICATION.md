# RumahPilah API — Dokumentasi Aplikasi

Backend untuk **RumahPilah**, platform SaaS **bank sampah** untuk komunitas di Bandung. Setiap **Komunitas/TPS** adalah satu *tenant*. Anggota menyetor sampah, petugas mencatat setoran, setoran bernilai menjadi **poin** yang bisa ditukar dengan **reward**, dan admin regional memantau serta memverifikasi komunitas lewat konsol admin kota.



---

## 1. Tech Stack

| Bagian | Teknologi |
|---|---|
| Framework | NestJS 10 (modular monolith), TypeScript |
| Database | PostgreSQL + Prisma ORM |
| Auth | JWT (access + refresh) via Passport, MFA/TOTP (`otpauth`), OTP email |
| Validasi | `class-validator` + `class-transformer` (`ValidationPipe` global) |
| Dokumentasi API | Swagger di `/api/docs` (hanya non-production) |
| Event internal | `@nestjs/event-emitter` |
| Scheduler | `@nestjs/schedule` |
| Email | Resend / Nodemailer (`src/mail`) |
| Storage media | Local disk atau FTP (`src/media/storage`) |
| QR | `qrcode` |
| Infra lokal | Docker Compose (Redis) |
| Package manager | pnpm workspace |

## 2. Struktur Repo

```
src/                     Aplikasi NestJS, satu modul per domain
packages/
  database/              Skema Prisma, migrasi, seed (prisma/schema.prisma)
  types/                 Enum & DTO bersama (framework-agnostic)
  config/                tsconfig dasar
scripts/                 Skrip operasional (reset password/MFA, import data, backfill)
storage/                 Upload lokal (disajikan di /uploads)
docs/                    Dokumen desain/rencana
docker-compose.yml       Redis untuk dev
```

`packages/database` dan `packages/types` dikompilasi ke `dist/`; skrip `predev`/`prebuild` membangunnya otomatis, `postinstall` menjalankan `prisma generate`.

## 3. Menjalankan

```bash
pnpm install          # install workspace + prisma generate
docker compose up -d  # Redis
pnpm db:migrate       # prisma migrate dev
pnpm db:seed          # seed data dasar
pnpm db:seed:demo     # seed data demo
pnpm dev              # nest start --watch  (http://localhost:3333/api)
pnpm build && pnpm start
pnpm db:studio        # Prisma Studio
```

Environment variable penting (`.env`): `DATABASE_URL`, `REDIS_URL`, `APP_PUBLIC_URL`, `STORAGE_ROOT`, `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET`, `JWT_ACCESS_TTL`, `JWT_REFRESH_TTL`, `MFA_SECRET_ENCRYPTION_KEY` (wajib di production), `CORS_ORIGIN` (daftar dipisah koma, default `https://rumahpilah.org`), `NODE_ENV`, `API_PORT` (default 3333).

> Database dev adalah **`green_community_app`**, bukan `green_community` (itu database lama yang tidak terkait).

Konfigurasi global (`src/main.ts`): prefix `/api`, static `/uploads`, CORS terbuka saat non-production dan dibatasi `CORS_ORIGIN` saat production.

## 4. Peran (Role)

**Peran per-komunitas** (`KomunitasRole`):
- `PENGURUS` — admin tenant (kelola anggota, katalog, reward, event)
- `PETUGAS` — mencatat setoran sampah
- `ANGGOTA` — penyetor, mengumpulkan poin

**Peran global** (`GlobalRole`): `SUPER_ADMIN`, `REGIONAL_ADMIN` — konsol admin kota (verifikasi komunitas, moderasi, laporan, manajemen user).

Guard di `src/common/`:
- `JwtAuthGuard` — autentikasi
- `RolesGuard` + `@Roles(GlobalRole...)` — rute khusus admin global
- `KomunitasRoleGuard` + `@KomunitasRoles(...)` — rute tenant; mencocokkan `komunitasId` (params/body) dengan keanggotaan pemanggil; admin global selalu lolos

Enum untuk decorator harus diimpor dari `@green-community/types`, bukan dari `@green-community/database`.

## 5. Modul & Endpoint

Semua endpoint berada di bawah `/api`.

| Modul | Base path | Fungsi |
|---|---|---|
| **auth** | `/auth` | register, verify-email, resend-verification, login, forgot-password, verify-otp, reset-password, refresh, `me` (GET/PATCH/DELETE), `me/contact` |
| **auth/mfa** | `/auth/mfa` | status, enroll start/confirm, verify, disable, regenerate recovery codes (TOTP) |
| **users** | `/users` | daftar & statistik user, ubah status/data/password/membership, hapus, buat user, cari via email, atur global role |
| **komunitas** | `/komunitas` | registrasi komunitas + upload foto, daftar/detail, verifikasi, suspend/unsuspend, hapus, riwayat nama & fasilitas, anggota (publik & internal), join request, ringkasan bulanan, achievements, tautan antar-komunitas |
| **waste-catalog** | `/waste-catalog` | katalog acuan (global) dan katalog per komunitas, harga, riwayat harga |
| **waste-transactions** | `/waste-transactions` | setoran sampah: buat, `self-report`, list/detail, log, ubah, koreksi, hapus, ubah status |
| **points-wallet** | `/points-wallet` | saldo & ledger poin per membership |
| **rewards** | `/rewards` | katalog reward global (dikelola admin), penukaran (`redeem`), daftar redemption |
| **qr** | `/qr` | `me` (QR anggota), `scan` (petugas memindai QR anggota) |
| **community-feed** | `/community-feed` | postingan, komentar, like, report, rating komunitas |
| **moderation** | `/moderation` | antrean moderasi (post/komentar/rating), kelola konten |
| **knowledge-hub** | `/knowledge-hub/articles` | artikel edukasi (by slug, publish) |
| **events** | `/events` | event (dikelola admin global), daftar/batal ikut, `award-points` |
| **notifications** | `/notifications` | daftar notifikasi, tandai dibaca / semua dibaca |
| **media** | `/media/upload` | upload file (local/FTP) |
| **reports** | `/reports` | `summary` (memuat `totalCashPaid`, `totalCashPending`, `depositsAwaitingRate`), `trend`, `by-region`, `by-waste-type` |
| **exchange-rates** | `/komunitas/:komunitasId/exchange-rates` | kurs rupiah per poin per bulan: daftar dan penetapan oleh pengurus |
| **dashboard** | `/dashboard` | `kpis`, `waste-trend`, `top-komunitas`, `waste-type-breakdown`, `recent-activity` |
| **leaderboard** | `/leaderboard` | peringkat `komunitas`, `anggota`, profil anggota |

Pendukung: `mail` (template & pengiriman email), `prisma` (PrismaService), `config` (validasi env).

Setiap modul mengikuti pola `Controller → Service → DTO (class-validator) → PrismaService`. Akses Prisma dibatasi di service modul sendiri (tidak ada query Prisma lintas modul) agar mudah dipecah menjadi microservice.

## 6. Model Data (Prisma)

Kelompok utama di `packages/database/prisma/schema.prisma`:

- **Identitas**: `User`, `MfaRecoveryCode`, `GlobalRoleAssignment`, `PasswordResetOtp`, `EmailVerificationOtp`. `UserStatus`: ACTIVE / INACTIVE / SUSPENDED / DELETED (soft delete; PII dihapus agar riwayat tetap utuh).
- **Tenant**: `Komunitas` (slug, kecamatan/kelurahan, koordinat, `facilities`, `verificationStatus`, `deletedAt`, `suspendedAt`), `KomunitasMembership`, `KomunitasJoinRequest`, `CommunityLink`, `KomunitasNameHistory`, `KomunitasFacilityHistory`.
- **Sampah**: `WasteCatalogItem`, `WasteCatalogPriceHistory`, `WasteTransaction`, `WasteTransactionLine`.
- **Poin, kurs & reward**: `PointsLedgerEntry`, `ExchangeRate`, `RewardCatalogItem`, `RewardRedemption`. `Komunitas.rewardDisplay` (enum `RewardDisplay`) menentukan apa yang ditampilkan ke anggota.
- **Komunitas sosial**: `CommunityPost`, `PostLike`, `PostComment`, `CommentLike`, `KomunitasRating`, `ModerationQueueItem`.
- **Konten**: `KnowledgeArticle`, `Event`, `EventParticipant`.
- **Sistem**: `Notification`, `AuditLog`.

Enum penting:
- `VerificationStatus`: PENDING → REVIEW → APPROVED / REJECTED
- `TransactionStatus`: DRAFT → SUBMITTED → VERIFIED / REJECTED
- `WasteFacility`: CAMPUR, INSENERATOR, PLASTIK, ORGANIK, BESI, LOGAM, KERTAS, KACA, ELEKTRONIK, LAIN_LAIN, BIJIH_PLASTIK
- `WasteCatalogCategory`: PLASTIK, KERTAS, BESI, LOGAM, SENG_KAWAT, KACA, ELEKTRONIK, ORGANIK, LAIN
- `UnitOfMeasure`: KG, PCS
- `PointsLedgerType`: EARN / REDEEM / ADJUST
- `RewardCategory`: VOUCHER, SEMBAKO, DONASI, EVENT, PULSA
- `RedemptionStatus`: PENDING / FULFILLED / CANCELLED
- `NotificationType`: TRANSACTION, POINTS, VERIFICATION, MODERATION, DLH_SYNC, EVENT, SYSTEM

**Satu model untuk semua jenis setoran.** Sembilan jenis setoran (Campur, Insenerator, Plastik, Organik, Metal, Kertas, Kaca, Lain-lain, Bijih Plastik) memakai pasangan `WasteTransaction` + `WasteTransactionLine` (dengan `direction` INPUT/OUTPUT untuk produksi/balance-check). Field spesifik jenis (grade kualitas, kebasahan, yield rate, bentuk/warna output, tujuan distribusi, sumber setoran) disimpan di kolom `metadata` (Json), jadi tidak perlu migrasi skema untuk menambahnya.

## 7. Alur Bisnis Utama (diverifikasi terhadap kode service)

### 7.1 Registrasi & login
- **User biasa**: `POST /auth/register` membuat user (belum terverifikasi) dan mengirim OTP email → `POST /auth/verify-email` memverifikasi dan mengembalikan token. Login tidak diblokir oleh status verifikasi email.
- **Komunitas baru**: `POST /komunitas/register` (publik) sekaligus membuat `Komunitas` (`PENDING`), user **PENGURUS** pertama (juga narahubung default), membership **ANGGOTA** untuk pengurus yang sama, dan katalog awal sesuai `facilities`. Foto diunggah lewat `POST /komunitas/register/:id/upload-photo` (hanya selama `PENDING`). OTP email dikirim; setelah verifikasi email, **sesi tidak diberikan** sampai komunitas disetujui (respons berisi `pendingKomunitas`).
- **Login**: akun pengurus ditolak bila komunitas belum `APPROVED` (pesan berbeda untuk `REJECTED`). Jika MFA aktif, login mengembalikan `{ mfa: 'REQUIRED', mfaToken }` dan token asli diterbitkan oleh `/auth/mfa/*`. MFA bersifat **opt-in** untuk semua akun, termasuk admin.
- **Hapus akun** (`DELETE /auth/me`): soft delete (`DELETED`), PII dihapus; ditolak bila user adalah satu-satunya pengurus/petugas aktif di komunitasnya atau Super Admin terakhir.

### 7.2 Verifikasi komunitas (admin global)
`POST /komunitas/:id/verify` mengubah `verificationStatus` menjadi `APPROVED` atau `REJECTED` (mengisi `verifiedAt`/`verifiedById` bila disetujui). Peran admin diperiksa ulang ke DB (`assertStillGlobalAdmin`). `suspend` hanya untuk komunitas `APPROVED` dan reversibel; `DELETE` adalah soft delete (`deletedAt`) yang menonaktifkan membership aktif dan menghapus join request pending.

### 7.3 Keanggotaan
- User mengajukan `POST /komunitas/:id/join-requests` (status `PENDING`; ditolak jika sudah anggota aktif atau masih ada request pending). Semua pengurus aktif dinotifikasi.
- Pengurus menyetujui/menolak (`PATCH .../join-requests/:requestId`). Jika disetujui, dibuat/diaktifkan membership **ANGGOTA** dengan `memberCode`; user dinotifikasi.
- Pengurus juga bisa menambah anggota langsung (`POST /komunitas/:id/members`). `memberCode` unik global dan diturunkan dari peran.

### 7.4 Setoran sampah
Status awal setoran adalah **`SUBMITTED`** (default skema), tetapi setoran yang **dicatat staf** langsung menjadi **`VERIFIED`** bila pencatatnya berhak memverifikasi setoran itu (aturan di tabel verifikator di bawah). Yang tetap menunggu verifikasi hanyalah setoran dengan satu pemeriksa saja: lapor mandiri anggota, petugas yang mencatat atas nama dirinya sendiri, dan pengurus yang mencatat atas nama dirinya sendiri. Auto-verifikasi memanggil `updateStatus`, sehingga poin, notifikasi, dan log audit identik dengan verifikasi manual. `DRAFT` ada di enum tetapi tidak dipakai.

| Jalur | Siapa | Catatan |
|---|---|---|
| `POST /waste-transactions` | PETUGAS / PENGURUS komunitas (atau admin global) | Petugas pencatat diisi otomatis; `anggotaMembershipId` opsional (biasanya dari hasil scan QR). ID pencatat disimpan di `metadata.recordedByUserId` |
| `POST /waste-transactions/self-report` | ANGGOTA | `selfReported = true`; boleh untuk komunitas **mana pun**; poin/uang tetap masuk ke membership ANGGOTA miliknya. (Di FE, pembuatan laporan mandiri baru saat ini dinonaktifkan; hanya edit yang aktif.) |
| `PATCH /:id` | ANGGOTA pemilik | Edit laporan mandiri hanya saat `SUBMITTED` |
| `PATCH /:id/correct` | PETUGAS/PENGURUS/admin | `SUBMITTED`: semua staf. `VERIFIED`: hanya yang berhak memverifikasi setoran itu (lihat tabel di bawah); poin lama dibalik lalu diberikan ulang. Ditolak bila uang sudah ditandai dibayar. Dicatat di `AuditLog` |
| `PATCH /:id/status` | Lihat tabel verifikator | `VERIFIED` atau `REJECTED`; `REJECTED` wajib `reason`. Boleh menimpa jumlah poin (`points`/`pointsOverride`). Ditolak bila uang sudah dibayar |
| `PATCH /:id/cash-paid` | Sama dengan verifikator | Body `{ paid: boolean }`; hanya untuk setoran `VERIFIED`. Menandai dibayar **mensyaratkan kurs bulan setoran sudah ditetapkan** (400 bila belum) dan membekukan jumlahnya ke `cashPaidAmount`. Dicatat di `AuditLog` (`CASH_PAID` / `CASH_UNPAID`) |
| `DELETE /:id` | ANGGOTA (laporan mandiri sendiri, `SUBMITTED`) atau PENGURUS/PETUGAS/admin | Poin yang sudah diberikan dibalik (ADJUST negatif). Ditolak bila uang sudah dibayar |

Alur status: `SUBMITTED → VERIFIED | REJECTED`. Total nilai dihitung dari baris `OUTPUT` saja (`qty × unitPrice`).

**Siapa yang memverifikasi** (`assertCanVerify`, berlaku juga untuk tandai bayar dan koreksi setoran terverifikasi):

| Setoran atas nama | Dicatat oleh | Verifikator |
|---|---|---|
| Anggota biasa | Petugas | Petugas (pengurus sebagai cadangan) |
| Petugas | Petugas itu sendiri, atau lapor mandiri | **Hanya pengurus** (`pengurusOnly`) |
| Petugas | Pengurus / orang lain | Petugas (pengurus sebagai cadangan) |
| Pengurus | Siapa pun | **Hanya petugas** (`petugasOnly`), pengurus lain pun ditolak |
| Semua | – | Admin regional selalu bisa |

Respons detail (`GET /:id`) memuat `pengurusOnly` dan `petugasOnly` agar FE menyembunyikan tombol yang pasti ditolak. Respons ringkasan memuat `selfRecorded` (pencatat = anggota penerima) untuk peringatan di dialog verifikasi. Komunitas tanpa petugas aktif tidak bisa memverifikasi setoran atas nama pengurus kecuali lewat admin regional.

### 7.5 Poin, rupiah, dan kurs
Poin dan rupiah adalah dua catatan yang **terpisah** untuk setiap setoran, bukan pembagian dari satu nilai.

- **Jumlah setoran** (kg) dan nilai katalog (`totalValue`) dicatat saat setoran dibuat.
- **Poin** = `round(totalValue × 0.1)` (1 poin = Rp 10), diberikan **saat verifikasi** (bukan saat dibuat), atau nilai `pointsOverride` dari verifikator. Service memancarkan event `points.earn` `{membershipId, points, description, transactionId}`; `PointsWalletService` menangkapnya via `@OnEvent('points.earn')` dan menulis baris ledger `EARN` (event `points <= 0` diabaikan). Setoran tanpa anggota tidak mendapat poin.
- **Rupiah** = poin × kurs, dibulatkan ke Rp 100, **dihitung saat dibaca** (`rupiahValue`, `rupiahPerPoint` di respons setoran), bukan disimpan. Kurs adalah **rupiah per poin, per komunitas, per bulan (WIB)** dari bulan setoran dibuat, disimpan di tabel `ExchangeRate` dan ditetapkan pengurus setelah bulan berakhir. Selama kurs bulan itu belum ada, kedua field bernilai `null` ("menunggu kurs").
- **Pembayaran tunai**: verifikator menandai uang sudah diserahkan (`PATCH /:id/cash-paid`). Pada saat itu jumlahnya dibekukan ke `cashPaidAmount`, sehingga koreksi kurs berikutnya tidak mengubah yang sudah dibayar. Selama ditandai dibayar, koreksi, hapus, dan ubah status ditolak; tandai batal dulu. Sistem tidak memindahkan dana.
- **Pengaturan tampilan** `Komunitas.rewardDisplay` = `POINTS` (default) | `RUPIAH` | `BOTH`, diubah pengurus lewat `PATCH /komunitas/:id`. Ringkasan setoran membawa `rewardDisplay` komunitasnya supaya semua layar (anggota, petugas, admin) mengikuti pengaturan komunitas itu. Poin tetap dicatat di ledger walau tampilan "rupiah saja".
- **Kurs**: `GET /komunitas/:komunitasId/exchange-rates` (anggota mana pun), `PUT /komunitas/:komunitasId/exchange-rates/:month` (`YYYY-MM`; hanya PENGURUS atau admin; tidak boleh untuk bulan yang belum dimulai; dapat dikoreksi, tercatat di `AuditLog` `EXCHANGE_RATE_SET`).
- Koreksi/hapus setoran terverifikasi: `reverseEarnedPoints` menulis entri `ADJUST` negatif (saldo boleh negatif) dan melepas `transactionId` dari baris EARN lama; ledger tidak dihapus. Catatan: peringkat dan "poin sepanjang waktu" menghitung `EARN` saja, sehingga poin yang sudah dibalik tetap tampak di sana.
- `awardPoints`/`deductPoints` memakai `pg_advisory_xact_lock` per membership agar `balanceAfter` bebas race.
- Sumber poin lain: `POST /events/:id/award-points` (admin global) mengirim `points.earn` ke semua peserta event.

### 7.6 Reward
- Katalog reward **bersifat global** (tidak terikat komunitas); membuat/ubah/hapus hanya admin global. Reward yang sudah pernah ditukar tidak bisa dihapus (nonaktifkan saja).
- `POST /rewards/:id/redeem`: cek kepemilikan membership, reward aktif, stok, belum kedaluwarsa → `deductPoints` (gagal bila poin kurang) → stok berkurang → `RewardRedemption` berstatus `FULFILLED` untuk kategori instan, selain itu `PENDING`.

### 7.7 QR
`GET /qr/me` menghasilkan QR dari `memberCode` membership **ANGGOTA** pemanggil. `POST /qr/scan` (PETUGAS/PENGURUS) mencari kode secara global di membership `ACTIVE`; `isGuest = true` bila anggota berasal dari komunitas lain. Ini hanya lookup — pencatatan setoran tetap lewat `POST /waste-transactions`.

### 7.8 Katalog sampah
Satu tabel `WasteCatalogItem`; `komunitasId = null` berarti **katalog acuan** (hanya admin global). Item per-komunitas dikelola pengurus komunitas itu (atau admin). Item tanpa harga berstatus `PENDING`, dengan harga `ACTIVE`. `syncCatalogWithFacilities` meng-arsip item (`ARCHIVED`, tidak dihapus) saat fasilitas dinonaktifkan dan mengaktifkannya kembali saat fasilitas dihidupkan. Item yang sudah dipakai di setoran tidak bisa dihapus.

### 7.9 Feed, rating & moderasi
- Post dibuat dengan status **`APPROVED` langsung** (default skema) — tidak ada pra-moderasi. Penulis bisa edit dan hapus (soft delete `REMOVED`).
- Pelaporan (`POST /community-feed/posts/:id/report`) membuat `ModerationQueueItem` `PENDING`; admin meninjau (`PATCH /moderation/queue/:id`, `APPROVE`/`REMOVE`) dan konten target menjadi `REMOVED` bila dihapus. Admin juga bisa membuat/ubah/hapus post langsung lewat `/moderation/posts`.

### 7.10 Event
Hanya admin global yang membuat/ubah/hapus event dan memicu `award-points`. Anggota mendaftar/membatalkan lewat `POST/DELETE /events/:id/register` dengan `membershipId` miliknya.

### 7.11 Monitoring
Dashboard, laporan (tren, per wilayah, per jenis sampah; `reports/summary` memuat `totalCashPaid`, `totalCashPending`, dan `depositsAwaitingRate`), dan leaderboard komunitas/anggota. **Peringkat dihitung dari kg setoran `VERIFIED`**, lalu poin, lalu nama, supaya pilihan uang tidak merugikan peringkat. Komunitas yang di-suspend atau dihapus dikeluarkan dari perhitungan.

## 8. Konvensi Backend

- **Response envelope**: controller mengembalikan objek biasa; `ResponseInterceptor` membungkus menjadi `{ success, message, data }`. Error memakai subclass `HttpException`, diformat `HttpExceptionFilter`.
- **Side effect lintas modul** lewat event emitter, bukan injeksi service antar bounded context.
- **Poin selalu lewat** `PointsWalletService.awardPoints` / `deductPoints` yang berjalan dalam `prisma.$transaction` dan membaca ledger terakhir untuk `balanceAfter`. Jangan membuat `pointsLedgerEntry` mentah.
- **Secret MFA** dienkripsi at-rest (`src/common/crypto/secret-box.ts`) dengan `MFA_SECRET_ENCRYPTION_KEY`.
- **Storage** abstrak (`storage-provider.interface.ts`) dengan implementasi local dan FTP.

## 9. Skrip Operasional (`scripts/`)

| Perintah | Fungsi |
|---|---|
| `pnpm reset:password` | reset password user |
| `pnpm reset:mfa` / `pnpm test:mfa` | reset / uji MFA |
| `pnpm grant:role` | beri global role |
| `pnpm import:amerta`, `pnpm import:bersih-ceria` | impor data komunitas |
| `pnpm backfill:komunitas-catalog` | backfill katalog sampah per komunitas |
| `pnpm backfill:bersih-ceria-points` | backfill poin |
| `pnpm verify:ftp-storage` | cek koneksi storage FTP |
| `pnpm db:cleanup:dummy` | hapus data dummy |

## 10. Akun Demo (hasil seed)

| Peran | Email | Password |
|---|---|---|
| REGIONAL_ADMIN | `admin@rumahpilah.test` | nilai `SEED_ADMIN_PASSWORD` |
| PETUGAS | `petugas@melati.test` | nilai `SEED_PETUGAS_PASSWORD` |
| PENGURUS | `komunitas@melati.test` | nilai `SEED_PENGURUS_PASSWORD` |
| ANGGOTA | `agus@warga.test` | nilai `SEED_ANGGOTA_PASSWORD` |

> Hanya untuk development. Jangan dipakai di production.

## 11. Catatan & Penyederhanaan

- Integrasi **DLH** (Dinas Lingkungan Hidup): hanya ada flag `DLH_SYNC_MOCK` di `src/config/env.validation.ts` dan tipe notifikasi `DLH_SYNC`; tidak ditemukan kode sinkronisasi DLH di `src/`.
- `REDIS_URL` ada di `.env` dan `docker-compose.yml`, tetapi `package.json` tidak memuat dependensi BullMQ/ioredis, jadi Redis belum dipakai aplikasi saat ini.
- Belum ada test otomatis (`pnpm test` hanya placeholder).
- Swagger dinonaktifkan di production.

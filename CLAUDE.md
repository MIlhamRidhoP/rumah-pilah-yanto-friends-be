# CLAUDE.md

Guidance for Claude Code when working in this repository.

## What this is

**RumahPilah API** — the backend for a bank-sampah (waste-bank) SaaS for Bandung. Originally built inside the `green-community` monorepo alongside a Next.js frontend (`apps/api` + `apps/web`); this repo is the backend split out on its own, with the NestJS app flattened to the repo root (no more `apps/api` nesting — there's only one app in this repo). `packages/database` and `packages/types` stay as internal pnpm workspace packages since the app depends on them via `workspace:*`. The frontend lives in a sibling repo (`rumah-pilah-fe`).

Each **Komunitas/TPS is a tenant**. Roles: `PETUGAS` (records deposits), `ANGGOTA` (member/depositor, earns points), `PENGURUS` (tenant admin), and global `SUPER_ADMIN`/`REGIONAL_ADMIN` (city-wide admin console).

## Stack & layout

pnpm workspace, single app at the root plus two internal libs.

```
src/            NestJS modular monolith — one module per domain under src/<module>/
nest-cli.json, tsconfig.json, package.json   root = the API app itself
packages/
  database/     Prisma schema + seed (packages/database/prisma/schema.prisma)
  types/        Shared enums/DTOs, framework-agnostic
  config/       Shared base tsconfig
```

`packages/database` and `packages/types` ship compiled output (`dist/`); the root's `predev`/`prebuild` scripts build them automatically before `nest start`/`nest build` runs, and `postinstall` runs `prisma generate`. Only touch `pnpm --filter @green-community/database run build` manually if you edited `packages/database/src` or `packages/types/src` and want the compiled output refreshed without a full `pnpm dev`/`pnpm build`.

## Commands

```bash
pnpm install         # from repo root, installs the workspace + runs prisma generate
pnpm dev              # builds internal packages, then nest start --watch (:3333)
pnpm build            # builds internal packages, then nest build
pnpm db:migrate       # prisma migrate dev (packages/database)
pnpm db:seed          # seed demo data (packages/database/prisma/seed.ts)
pnpm db:studio        # Prisma Studio
docker compose up -d  # redis + minio (S3-compatible object storage) for local dev
```

Local Postgres: `localhost:5432`, database **`rumahpilah`** (kontainer Docker `rumahpilah-postgres`; kredensial ada di `.env`, lihat "Database" di bawah).

Demo logins (seeded): `admin@rumahpilah.test` (REGIONAL_ADMIN), `petugas@melati.test`, `komunitas@melati.test` (PENGURUS), `agus@warga.test`. Passwords come from `SEED_ADMIN_PASSWORD` / `SEED_PETUGAS_PASSWORD` / `SEED_PENGURUS_PASSWORD` / `SEED_ANGGOTA_PASSWORD` in `.env` (random per seed run if unset; existing users are not updated by re-seeding).

## Database

The database this project actually uses is **`rumahpilah`** (the `DATABASE_URL` in `.env`, served by the Docker container `rumahpilah-postgres`). Older notes mentioned `green_community_app`/`green_community`; those names are obsolete — always trust `DATABASE_URL` in `.env`. Before running any Prisma migration, check which database it points at, take a `pg_dump` first, and never run `prisma migrate deploy` against production. Migrations must be additive (data produksi ada).

**BE uji wajib memakai `DATABASE_URL` eksplisit; Prisma membaca `packages/database/.env`.** Mengubah `.env` di root TIDAK cukup untuk mengarahkan BE/Prisma ke database lain: proses tetap bisa terhubung ke `rumahpilah`. Setel `DATABASE_URL` lewat variabel lingkungan proses dan periksa koneksi (`pg_stat_activity`) sebelum menulis apa pun.

All 9 waste-deposit types from the original prototype (Sampah Campur, Insenerator, Plastik, Organik, Metal, Kertas, Kaca, Lain-lain, Bijih Plastik) share **one** `WasteTransaction` + `WasteTransactionLine` model pair (with a `direction` of INPUT/OUTPUT for balance-check/production types), not one table per type. Type-specific fields (kualitas grade, tingkat kebasahan, yield rate, bentuk/warna output, tujuan distribusi, sumber setoran) live in a free-form `metadata` Json column — add new ones there, don't migrate the schema for them.

## Backend conventions

- Module-per-domain: `Controller → Service → DTO (class-validator) → PrismaService`. A module's Prisma access is confined to its own service — no cross-module direct Prisma queries. This is what keeps future microservice extraction mechanical.
- `PrismaService` lives at `src/prisma/prisma.service.ts`, injected into every module.
- Guards/decorators in `src/common/`: `JwtAuthGuard`, `RolesGuard` + `@Roles(GlobalRole...)` for global-admin-only routes, `KomunitasRoleGuard` + `@KomunitasRoles(KomunitasRole...)` for tenant-scoped routes (checks `req.params.komunitasId`/`req.body.komunitasId` against the caller's memberships; a global admin always passes).
- Enums used in `@Roles()`/`@KomunitasRoles()` decorators must come from `@green-community/types`, not `@green-community/database` — they're structurally identical but nominally distinct TS enums, and mixing them is a type error.
- Global response envelope: controllers return plain objects/arrays; a global `ResponseInterceptor` wraps everything as `{success, message, data}`. Throw Nest `HttpException` subclasses for errors — a global `HttpExceptionFilter` formats them the same way.
- Cross-module side effects go through `@nestjs/event-emitter`, not direct service injection across bounded contexts. The one established contract: `waste-transactions` emits `'points.earn'` (`{membershipId, points, description, transactionId}`) when a deposit has an `anggotaMembershipId`; `points-wallet` consumes it via `@OnEvent('points.earn')`. Points = `round(kg * pointsPerKg) + keaktifanPoints` (`depositPoints` in `point-rules.service.ts`; berbasis berat, bukan `totalValue`). `PointsWalletService.awardPoints`/`deductPoints` always run inside `prisma.$transaction`, reading the latest ledger row to compute `balanceAfter` — don't bypass these with a raw `pointsLedgerEntry.create`.
  **Update (keputusan tim No. 91, Nov 2026):** `EARN` setoran kini ditulis langsung di dalam `$transaction` verifikasi lewat `PointsWalletService.awardPoints(..., tx)` (atomik, ikut rollback), dan satu `EARN` per setoran dikunci indeks unik parsial. Event `points.earn` masih dipakai untuk poin event.
  **Pengecualian (PR 2, K1):** `WasteTransactionsService` memanggil `SavingsService` (ledger rupiah `SavingsLedgerEntry`) langsung, bukan lewat event, supaya SETORAN/KOREKSI ditulis atomik di `$transaction` verifikasi/koreksi/hapus. Arah ketergantungan hanya `WasteTransactionsService -> SavingsService` (SavingsService tidak boleh mengimpor WasteTransactions). Semua penulisan ledger di balik `SAVINGS_LEDGER_WRITE` (bawaan mati; hanya string `true` yang menyalakan). Ledger append-only: jangan `update`/`delete` baris `savings_ledger_entries`; penulisan hanya lewat `SavingsService.appendEntry`/`insertLocked` (advisory lock per keanggotaan, urutan `seq`).
- CORS (`main.ts`): di production hanya origin dari env `CORS_ORIGIN` (daftar dipisah koma; bawaan `https://rumahpilah.org`), `credentials: true`. Di luar production (dev/uji) `origin: true` (semua origin diterima). Setel `CORS_ORIGIN` saat deploy.

## Known deliberate simplifications

- DLH integration is fully mocked (`DLH_SYNC_MOCK`) — there's no real external Dinas Lingkungan Hidup API to call in this environment.

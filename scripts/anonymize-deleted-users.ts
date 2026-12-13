/**
 * Keputusan tim No. 53: skrip anonimisasi permanen akun DELETED yang sudah melewati masa pemulihan 30 hari.
 *
 * Bawaan: --dry-run (hanya menghitung, tidak mengubah data).
 * Eksekusi nyata: tambahkan --apply (jalankan hanya pada database target yang dimaksud lewat DATABASE_URL).
 */
import { PrismaService } from '../src/prisma/prisma.service';
import { AuthService } from '../src/auth/auth.service';
import { UsersService } from '../src/users/users.service';

async function main() {
  const apply = process.argv.includes('--apply');
  const prisma = new PrismaService();
  await prisma.$connect();
  try {
    const auth = new AuthService(prisma, null as never, null as never, null as never, null as never);
    const users = new UsersService(prisma, auth);
    const result = await users.anonymizeExpiredDeletedUsers(new Date(), { dryRun: !apply });
    console.log(
      JSON.stringify({
        mode: apply ? 'APPLY' : 'DRY-RUN',
        eligibleCount: result.eligibleCount,
        anonymizedCount: result.anonymizedCount
      })
    );
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});

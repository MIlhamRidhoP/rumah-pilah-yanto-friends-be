/**
 * One-off cleanup: removes dummy / test / QA data, keeping only the TPS Melati
 * (`melati-hijau`) komunitas and its core accounts (petugas@tpsmelati.id,
 * komunitas@tpsmelati.id, agus.s@gmail.com) plus the global admin
 * (admin@greencommunity.id).
 *
 * Scope (agreed 2026-09-04):
 *   Group A  demo komunitas from seed.ts, deleted wholesale + their seeded accounts:
 *              sumber-hidup, cibaduyut-berdaya, buah-batu-lestari, sukajadi-bersih
 *   Group A' inside melati-hijau: siti.aminah@tpsmelati.id (2nd pengurus) and ALL
 *              waste transactions + points ledger / redemptions for melati-hijau
 *              (Pak Agus' points balance & achievement stats reset to 0).
 *   Group B  ad-hoc test komunitas (never in seed) + their @example.com/@test.com users.
 *   Group D  two test community posts ("first", "Post uji coba dari panel admin").
 *
 * KEPT: melati-hijau + its petugas/pengurus/anggota accounts, admin@greencommunity.id,
 *       the platform reference catalog, rewards, knowledge articles, events, and
 *       group C (akun penguji asli, alamat disamarkan di repo publik).
 *
 * Usage (from repo root):
 *   Dry run (default, no writes):
 *     pnpm --filter @green-community/database exec tsx prisma/cleanup-dummy-data.ts
 *   Execute for real:
 *     pnpm --filter @green-community/database exec tsx prisma/cleanup-dummy-data.ts --execute
 *
 * Point DATABASE_URL at whichever DB you want to clean (local or VPS) before running.
 * All deletes run inside a single transaction — it's all-or-nothing.
 */
import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

const EXECUTE = process.argv.includes('--execute');

// ---- Group A: seeded demo komunitas, removed wholesale ----
const DEMO_KOMUNITAS_SLUGS = ['sumber-hidup', 'cibaduyut-berdaya', 'buah-batu-lestari', 'sukajadi-bersih'];
const DEMO_USER_EMAILS = [
  'komunitas@sumberhidup.id',
  'petugas@sumberhidup.id',
  'anggota@sumberhidup.id',
  'komunitas@cibaduyut.id',
  'petugas@cibaduyut.id',
  'anggota@cibaduyut.id',
  'komunitas@buahbatu.id',
  'petugas@buahbatu.id',
  'anggota@buahbatu.id',
  'komunitas@sukajadi.id',
  'petugas@sukajadi.id',
  'anggota@sukajadi.id'
];

// ---- Group B: ad-hoc QA/test komunitas + their throwaway users ----
const TEST_KOMUNITAS_SLUGS = [
  'komunitas-uji-coba',
  'komunitas-test-august-2',
  'komunitas-uji-perubahan-547ae63f',
  'komunitas-fix-test-54caffcf',
  'debug-test-komunitas',
  'komunitas-recycle-hebat',
  'komunitas-sampah-hijau',
  'test-komunitas-foto-upload',
  'komunitas-cors-test',
  'komunitas-foto-test',
  'komunitas-foto-test-2',
  'komunitas-foto-test-3'
];
const TEST_USER_EMAILS = [
  'budi.tester@example.com',
  'test.august.2@example.com',
  'pending.547ae63f@example.com',
  'test.fix.54caffcf@example.com',
  'debug.tester.1785723715@example.com',
  'test.komunitas.final@example.com',
  'test-foto-20260803@test.com',
  'foto-test-20260803@example.com',
  'cors.test.1754185900@example.com',
  'foto.test.1754186000@example.com',
  'foto.test2.1754186500@example.com',
  'foto.test3.1754187000@example.com'
];

// ---- melati-hijau: keep the komunitas, drop this extra seeded pengurus ----
const MELATI_SLUG = 'melati-hijau';
const MELATI_EXTRA_USER_EMAIL = 'siti.aminah@tpsmelati.id';
const MELATI_CORE_USER_EMAILS = ['petugas@tpsmelati.id', 'komunitas@tpsmelati.id', 'agus.s@gmail.com'];

async function main() {
  console.log(`\n=== cleanup-dummy-data (${EXECUTE ? 'EXECUTE — will write' : 'DRY RUN — no writes'}) ===`);
  // Ditanyakan ke server, bukan dibaca dari DATABASE_URL: yang tampil adalah database yang benar-benar terhubung, tanpa kredensial.
  const [server] = await prisma.$queryRaw<{ db: string; addr: string | null; port: string }[]>`
    select current_database() as db, host(inet_server_addr()) as addr, current_setting('port') as port
  `;
  console.log(`DB: ${server.db} (server ${server.addr ?? 'socket lokal'}, port ${server.port})\n`);

  // ---------- Resolve targets ----------
  const wipeSlugs = [...DEMO_KOMUNITAS_SLUGS, ...TEST_KOMUNITAS_SLUGS];
  const wipeKomunitas = await prisma.komunitas.findMany({ where: { slug: { in: wipeSlugs } }, select: { id: true, slug: true } });
  const wipeKomunitasIds = wipeKomunitas.map((k) => k.id);
  const foundSlugs = new Set(wipeKomunitas.map((k) => k.slug));
  const missingSlugs = wipeSlugs.filter((s) => !foundSlugs.has(s));

  const melati = await prisma.komunitas.findUnique({ where: { slug: MELATI_SLUG }, select: { id: true, contactMembershipId: true } });
  if (!melati) throw new Error(`Expected komunitas "${MELATI_SLUG}" to exist — aborting so nothing is deleted by mistake.`);
  const melatiId = melati.id;

  const wipeUserEmails = [...DEMO_USER_EMAILS, ...TEST_USER_EMAILS, MELATI_EXTRA_USER_EMAIL];
  const wipeUsers = await prisma.user.findMany({ where: { email: { in: wipeUserEmails } }, select: { id: true, email: true } });
  const wipeUserIds = wipeUsers.map((u) => u.id);
  const foundEmails = new Set(wipeUsers.map((u) => u.email));
  const missingEmails = wipeUserEmails.filter((e) => !foundEmails.has(e));

  const sitiUser = wipeUsers.find((u) => u.email === MELATI_EXTRA_USER_EMAIL);

  // Group D — resolve the two test posts by content.
  const groupDPosts = await prisma.communityPost.findMany({
    where: {
      OR: [
        { content: 'first', komunitas: { slug: MELATI_SLUG } },
        { content: 'Post uji coba dari panel admin', komunitasId: null, author: { email: 'admin@greencommunity.id' } }
      ]
    },
    select: { id: true, content: true }
  });
  const groupDPostIds = groupDPosts.map((p) => p.id);

  // Safety: never touch a komunitas / user we mean to keep.
  const keepEmails = new Set(['admin@greencommunity.id', ...MELATI_CORE_USER_EMAILS]);
  if (wipeUsers.some((u) => keepEmails.has(u.email))) throw new Error('Refusing to run: a kept account matched the wipe list.');
  if (wipeKomunitasIds.includes(melatiId)) throw new Error('Refusing to run: melati-hijau matched the wipe list.');

  // ---------- Report ----------
  const [wipeMemberships, wipeTx, melatiTx, melatiLedger] = await Promise.all([
    prisma.komunitasMembership.count({ where: { komunitasId: { in: wipeKomunitasIds } } }),
    prisma.wasteTransaction.count({ where: { komunitasId: { in: wipeKomunitasIds } } }),
    prisma.wasteTransaction.count({ where: { komunitasId: melatiId } }),
    prisma.pointsLedgerEntry.count({ where: { membership: { komunitasId: melatiId } } })
  ]);
  const sitiMemberships = sitiUser
    ? await prisma.komunitasMembership.count({ where: { userId: sitiUser.id, komunitasId: melatiId } })
    : 0;
  const orphanCandidates = await prisma.user.findMany({
    where: {
      memberships: { every: { komunitasId: { in: wipeKomunitasIds } } },
      NOT: [{ email: { in: wipeUserEmails } }, { email: { in: [...keepEmails] } }],
      AND: [{ memberships: { some: { komunitasId: { in: wipeKomunitasIds } } } }]
    },
    select: { email: true }
  });

  console.log('Komunitas to delete wholesale (Group A + B):', wipeKomunitas.length);
  wipeKomunitas.forEach((k) => console.log(`  - ${k.slug}`));
  if (missingSlugs.length) console.log('  (not found in this DB, skipped):', missingSlugs.join(', '));
  console.log(`  → ${wipeMemberships} memberships, ${wipeTx} waste transactions under them\n`);

  console.log('Users to delete (Group A seeded accounts + Group B throwaways + siti.aminah):', wipeUsers.length);
  wipeUsers.forEach((u) => console.log(`  - ${u.email}`));
  if (missingEmails.length) console.log('  (not found in this DB, skipped):', missingEmails.join(', '));
  console.log('');

  console.log(`melati-hijau cleanup: drop ${sitiMemberships} membership(s) of ${MELATI_EXTRA_USER_EMAIL}, ` +
    `delete ${melatiTx} waste transaction(s) + ${melatiLedger} points-ledger row(s) (Pak Agus' balance → 0)\n`);

  console.log('Group D test posts to delete:', groupDPosts.length);
  groupDPosts.forEach((p) => console.log(`  - "${p.content}" (${p.id})`));
  console.log('');

  if (orphanCandidates.length) {
    console.log('NOTE — other users belonging only to the deleted komunitas (NOT auto-deleted, review manually):');
    orphanCandidates.forEach((u) => console.log(`  - ${u.email}`));
    console.log('');
  }

  if (!EXECUTE) {
    console.log('Dry run only. Re-run with --execute to apply.\n');
    return;
  }

  // ---------- Execute (single transaction) ----------
  const scopedKomunitasIds = [...wipeKomunitasIds, melatiId]; // points/tx cleanup covers melati too
  const groupDOr = [{ komunitasId: { in: wipeKomunitasIds } }, { id: { in: groupDPostIds } }];

  const ops = [
    // 1. points & rewards tied to memberships of wiped komunitas + melati
    prisma.pointsLedgerEntry.deleteMany({ where: { membership: { komunitasId: { in: scopedKomunitasIds } } } }),
    prisma.rewardRedemption.deleteMany({ where: { membership: { komunitasId: { in: scopedKomunitasIds } } } }),
    // 2. event participation
    prisma.eventParticipant.deleteMany({ where: { membership: { komunitasId: { in: scopedKomunitasIds } } } }),
    // 3. waste transactions (+ lines) for wiped komunitas + ALL of melati's
    prisma.wasteTransactionLine.deleteMany({ where: { transaction: { komunitasId: { in: scopedKomunitasIds } } } }),
    prisma.wasteTransaction.deleteMany({ where: { komunitasId: { in: scopedKomunitasIds } } }),
    // 4. community posts in wiped komunitas + the two Group D posts (+ their comments/likes)
    prisma.commentLike.deleteMany({ where: { comment: { post: { OR: groupDOr } } } }),
    prisma.postComment.deleteMany({ where: { post: { OR: groupDOr } } }),
    prisma.postLike.deleteMany({ where: { post: { OR: groupDOr } } }),
    prisma.communityPost.deleteMany({ where: { OR: groupDOr } }),
    // 5. per-komunitas catalog for wiped komunitas (melati keeps its catalog)
    prisma.wasteCatalogPriceHistory.deleteMany({ where: { item: { komunitasId: { in: wipeKomunitasIds } } } }),
    prisma.wasteCatalogItem.deleteMany({ where: { komunitasId: { in: wipeKomunitasIds } } }),
    // 6. other komunitas-scoped rows for wiped komunitas
    prisma.komunitasRating.deleteMany({ where: { komunitasId: { in: wipeKomunitasIds } } }),
    prisma.komunitasJoinRequest.deleteMany({ where: { komunitasId: { in: wipeKomunitasIds } } }),
    prisma.komunitasNameHistory.deleteMany({ where: { komunitasId: { in: wipeKomunitasIds } } }),
    prisma.communityLink.deleteMany({
      where: { OR: [{ komunitasId: { in: wipeKomunitasIds } }, { linkedKomunitasId: { in: wipeKomunitasIds } }] }
    }),
    // 7. memberships — siti's in melati, then everything in the wiped komunitas
    ...(sitiUser ? [prisma.komunitasMembership.deleteMany({ where: { userId: sitiUser.id, komunitasId: melatiId } })] : []),
    prisma.komunitas.updateMany({ where: { id: { in: wipeKomunitasIds } }, data: { contactMembershipId: null } }),
    prisma.komunitasMembership.deleteMany({ where: { komunitasId: { in: wipeKomunitasIds } } }),
    // 8. the komunitas themselves
    prisma.komunitas.deleteMany({ where: { id: { in: wipeKomunitasIds } } }),
    // 9. authored content by wiped users that has an ON DELETE RESTRICT FK, then the users
    prisma.commentLike.deleteMany({ where: { comment: { post: { authorId: { in: wipeUserIds } } } } }),
    prisma.postComment.deleteMany({ where: { post: { authorId: { in: wipeUserIds } } } }),
    prisma.postLike.deleteMany({ where: { post: { authorId: { in: wipeUserIds } } } }),
    prisma.communityPost.deleteMany({ where: { authorId: { in: wipeUserIds } } }),
    prisma.postComment.deleteMany({ where: { authorId: { in: wipeUserIds } } }),
    prisma.komunitasRating.deleteMany({ where: { authorId: { in: wipeUserIds } } }),
    prisma.user.deleteMany({ where: { id: { in: wipeUserIds } } }),
    // 10. stale melati notifications now that its transaction/points history is gone
    prisma.notification.deleteMany({
      where: { type: { in: ['TRANSACTION', 'POINTS'] }, user: { email: { in: MELATI_CORE_USER_EMAILS } } }
    })
  ];

  const results = await prisma.$transaction(ops);

  // Re-point melati's narahubung if it was left dangling by siti's removal.
  const melatiAfter = await prisma.komunitas.findUnique({ where: { id: melatiId }, select: { contactMembershipId: true } });
  if (melatiAfter?.contactMembershipId) {
    const stillThere = await prisma.komunitasMembership.findUnique({ where: { id: melatiAfter.contactMembershipId } });
    if (!stillThere) {
      const fallback = await prisma.komunitasMembership.findFirst({
        where: { komunitasId: melatiId, role: 'PENGURUS', status: 'ACTIVE' },
        orderBy: { joinedAt: 'asc' }
      });
      await prisma.komunitas.update({
        where: { id: melatiId },
        data: { contactMembershipId: fallback?.id ?? null }
      });
      console.log(`Re-pointed melati-hijau narahubung → ${fallback?.memberCode ?? 'null'}`);
    }
  }

  console.log('\nDeleted row counts (in order):');
  const labels = [
    'pointsLedgerEntry', 'rewardRedemption', 'eventParticipant', 'wasteTransactionLine', 'wasteTransaction',
    'commentLike(D)', 'postComment(D)', 'postLike(D)', 'communityPost(D)', 'wasteCatalogPriceHistory', 'wasteCatalogItem',
    'komunitasRating', 'komunitasJoinRequest', 'komunitasNameHistory', 'communityLink',
    ...(sitiUser ? ['komunitasMembership(siti)'] : []), 'komunitas.updateMany(contact=null)', 'komunitasMembership(wiped)',
    'komunitas', 'commentLike(users)', 'postComment(onPosts)', 'postLike(users)', 'communityPost(users)',
    'postComment(byUsers)', 'komunitasRating(byUsers)', 'user', 'notification(melati stale)'
  ];
  results.forEach((r, i) => console.log(`  ${labels[i] ?? `op${i}`}: ${(r as { count: number }).count}`));
  console.log('\nDone.\n');
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });

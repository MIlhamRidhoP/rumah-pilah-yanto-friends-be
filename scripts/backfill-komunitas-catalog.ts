import { prisma } from '@green-community/database';

// One-time backfill for the "waste catalog becomes per-komunitas" change: every komunitas
// that doesn't yet have any catalog items of its own gets a starting copy of the current
// platform-wide reference catalog (komunitasId IS NULL), so pendataan/daftar-harga keep
// working immediately after deploy instead of starting from an empty list. Safe to re-run —
// komunitas that already have items (from a previous run, or created after this shipped) are
// skipped.
async function main() {
  const referenceItems = await prisma.wasteCatalogItem.findMany({ where: { komunitasId: null } });
  if (referenceItems.length === 0) {
    console.log('No reference catalog items to copy from — nothing to do.');
    return;
  }

  const komunitasList = await prisma.komunitas.findMany({ select: { id: true, name: true } });

  let seededCount = 0;
  for (const komunitas of komunitasList) {
    const existingCount = await prisma.wasteCatalogItem.count({ where: { komunitasId: komunitas.id } });
    if (existingCount > 0) continue;

    await prisma.wasteCatalogItem.createMany({
      data: referenceItems.map((item) => ({
        komunitasId: komunitas.id,
        sku: item.sku,
        name: item.name,
        category: item.category,
        uom: item.uom,
        exampleHints: item.exampleHints,
        currentPrice: item.currentPrice,
        status: item.status,
        priceTiers: item.priceTiers ?? undefined,
        sourceRef: item.sourceRef
      }))
    });
    seededCount += 1;
    console.log(`Seeded ${referenceItems.length} items for "${komunitas.name}"`);
  }

  console.log(`Done — seeded ${seededCount} komunitas from ${referenceItems.length} reference items.`);
}

main()
  .catch((error) => {
    console.error('Backfill failed:', error);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());

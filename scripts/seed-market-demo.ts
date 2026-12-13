/**
 * Seed LOKAL isi demo Pasar (PR 4): beberapa produk dan pesanan contoh. HANYA database lokal/demo. JANGAN PERNAH ke produksi.
 * Idempoten: produk dicari per (komunitas, nama) dan pesanan per (pembeli, idempotencyKey `seed-pasar-N`); yang sudah ada tidak diubah.
 * TIDAK ada opsi reset/hapus. Tanpa data pribadi: nama produk generik, pembeli memakai akun anggota yang SUDAH ada di komunitas.
 * Bawaan dry-run.
 *
 *   pnpm seed:market-demo                                  # dry-run
 *   pnpm seed:market-demo -- --apply --confirm-db=<nama>   # menulis
 *
 * Komunitas sasaran: komunitas pertama (urutan dibuat) yang punya anggota ANGGOTA aktif; bisa dipilih dengan --komunitas=<id>.
 * Penjagaan: lihat scripts/lib/db-guard.ts (host lokal, identitas server, nama database harus dinyatakan lewat --confirm-db).
 */
import { Prisma, PrismaClient } from '@green-community/database';
import { assertLocalDatabaseUrl, verifyConnectedServer } from './lib/db-guard';

type Status = 'DRAFT' | 'ACTIVE' | 'INACTIVE';
interface ProductSeed {
  name: string;
  description: string;
  category: 'OLAHAN' | 'PILAHAN';
  unit: string;
  price: number;
  stock: number;
  status: Status;
  owner: 'KOMUNITAS' | 'ANGGOTA';
}

const DEMO_NOTE = ' (data demo)';
const PRODUCTS: ProductSeed[] = [
  { name: 'Kompos Matang', description: 'Kompos dari sampah organik komunitas, siap pakai untuk tanaman pot.', category: 'OLAHAN', unit: 'kg', price: 5000, stock: 80, status: 'ACTIVE', owner: 'KOMUNITAS' },
  { name: 'Pupuk Cair Organik', description: 'Pupuk cair hasil fermentasi, kemasan botol 1 liter.', category: 'OLAHAN', unit: 'botol', price: 15000, stock: 30, status: 'ACTIVE', owner: 'KOMUNITAS' },
  { name: 'Tas Belanja Daur Ulang', description: 'Tas dari kemasan bekas, dijahit anggota.', category: 'OLAHAN', unit: 'buah', price: 25000, stock: 12, status: 'ACTIVE', owner: 'ANGGOTA' },
  { name: 'Pot Tanaman dari Botol', description: 'Pot kecil dari botol plastik, dicat tangan.', category: 'OLAHAN', unit: 'buah', price: 8000, stock: 40, status: 'ACTIVE', owner: 'ANGGOTA' },
  { name: 'Botol Plastik PET Bersih', description: 'Botol PET sudah dicuci dan dilepas tutup serta labelnya.', category: 'PILAHAN', unit: 'kg', price: 3500, stock: 120, status: 'ACTIVE', owner: 'KOMUNITAS' },
  { name: 'Kardus Bekas Kering', description: 'Kardus kering, dilipat dan diikat per tumpukan.', category: 'PILAHAN', unit: 'kg', price: 1800, stock: 200, status: 'ACTIVE', owner: 'KOMUNITAS' },
  { name: 'Kaleng Aluminium', description: 'Kaleng minuman aluminium, sudah dipipihkan.', category: 'PILAHAN', unit: 'kg', price: 12000, stock: 25, status: 'ACTIVE', owner: 'KOMUNITAS' },
  { name: 'Minyak Jelantah Terkumpul', description: 'Jelantah bersih tanpa campuran air, dalam jeriken.', category: 'PILAHAN', unit: 'liter', price: 6000, stock: 0, status: 'ACTIVE', owner: 'KOMUNITAS' },
  { name: 'Sabun dari Jelantah', description: 'Sabun batang buatan anggota (masih tahap uji coba).', category: 'OLAHAN', unit: 'batang', price: 10000, stock: 20, status: 'DRAFT', owner: 'ANGGOTA' },
  { name: 'Ecobrick Ukuran Sedang', description: 'Ecobrick padat, tidak dijual lagi musim ini.', category: 'OLAHAN', unit: 'buah', price: 7000, stock: 15, status: 'INACTIVE', owner: 'KOMUNITAS' }
];

type OrderStatus = 'PENDING' | 'CONFIRMED' | 'COMPLETED' | 'REJECTED' | 'CANCELLED';
interface OrderSeed {
  key: string;
  status: OrderStatus;
  note: string | null;
  reason: string | null;
  cancelledBy: string | null;
  lines: { product: string; qty: number }[];
}
const ORDERS: OrderSeed[] = [
  { key: 'seed-pasar-1', status: 'PENDING', note: 'Diambil akhir pekan ya.', reason: null, cancelledBy: null, lines: [{ product: 'Kompos Matang', qty: 3 }, { product: 'Pupuk Cair Organik', qty: 1 }] },
  { key: 'seed-pasar-2', status: 'CONFIRMED', note: null, reason: null, cancelledBy: null, lines: [{ product: 'Tas Belanja Daur Ulang', qty: 2 }] },
  { key: 'seed-pasar-3', status: 'COMPLETED', note: null, reason: null, cancelledBy: null, lines: [{ product: 'Botol Plastik PET Bersih', qty: 10 }, { product: 'Kardus Bekas Kering', qty: 20 }] },
  { key: 'seed-pasar-4', status: 'REJECTED', note: null, reason: 'Stok sedang dipakai untuk kegiatan komunitas.', cancelledBy: null, lines: [{ product: 'Kaleng Aluminium', qty: 5 }] }
];

// Pesanan yang sudah dikonfirmasi/selesai sudah memotong stok (sama seperti alur nyata); yang menunggu/ditolak/dibatalkan tidak.
const RESERVES: ReadonlySet<OrderStatus> = new Set<OrderStatus>(['CONFIRMED', 'COMPLETED']);

function wibPeriod(now: Date): string {
  const wib = new Date(now.getTime() + 7 * 3600 * 1000);
  return `${String(wib.getUTCFullYear() % 100).padStart(2, '0')}${String(wib.getUTCMonth() + 1).padStart(2, '0')}`;
}

async function main(): Promise<void> {
  const apply = process.argv.includes('--apply');
  const confirmDb = process.argv.find((a) => a.startsWith('--confirm-db='))?.slice('--confirm-db='.length);
  const wantedKomunitas = process.argv.find((a) => a.startsWith('--komunitas='))?.slice('--komunitas='.length);
  const { raw, url } = assertLocalDatabaseUrl();
  const prisma = new PrismaClient({ datasources: { db: { url: raw } } });
  try {
    const target = await verifyConnectedServer(prisma, url);
    console.log(`Database tujuan: ${target.summary}`);
    console.log(`Mode: ${apply ? 'APPLY (menulis)' : 'DRY-RUN (tidak menulis apa pun)'}`);
    if (apply && confirmDb !== target.db) throw new Error(`Ditolak: --apply butuh --confirm-db=${target.db}.`);

    const komunitas = await prisma.komunitas.findFirst({
      where: { ...(wantedKomunitas ? { id: wantedKomunitas } : {}), memberships: { some: { role: 'ANGGOTA', status: 'ACTIVE' } } },
      select: { id: true, name: true },
      orderBy: { createdAt: 'asc' }
    });
    if (!komunitas) throw new Error('Tidak ada komunitas dengan anggota ANGGOTA aktif; tidak ada yang bisa dijadikan pemilik/pembeli demo.');
    const anggota = await prisma.komunitasMembership.findMany({
      where: { komunitasId: komunitas.id, role: 'ANGGOTA', status: 'ACTIVE' },
      select: { id: true, user: { select: { name: true } } },
      orderBy: { joinedAt: 'asc' },
      take: 2
    });
    const ownerMember = anggota[0];
    const buyerMember = anggota[1] ?? anggota[0];
    console.log(`Komunitas sasaran: ${komunitas.name} (${komunitas.id}); anggota dipakai: ${anggota.length}${anggota.length < 2 ? ' (pemilik dan pembeli sama)' : ''}`);

    const byName = new Map<string, { id: string; stock: number; price: Prisma.Decimal; unit: string }>();
    let newProducts = 0;
    for (const p of PRODUCTS) {
      const existing = await prisma.marketProduct.findFirst({ where: { komunitasId: komunitas.id, name: p.name }, select: { id: true, stock: true, price: true, unit: true } });
      if (existing) {
        byName.set(p.name, existing);
        continue;
      }
      newProducts += 1;
      if (!apply) continue;
      const created = await prisma.marketProduct.create({
        data: {
          komunitasId: komunitas.id,
          ownerType: p.owner,
          ownerMembershipId: p.owner === 'ANGGOTA' ? ownerMember.id : null,
          name: p.name,
          description: p.description + DEMO_NOTE,
          category: p.category,
          unit: p.unit,
          price: p.price,
          stock: p.stock,
          status: p.status
        },
        select: { id: true, stock: true, price: true, unit: true }
      });
      byName.set(p.name, created);
    }

    let newOrders = 0;
    for (const o of ORDERS) {
      const dup = await prisma.marketOrder.findUnique({ where: { buyerMembershipId_idempotencyKey: { buyerMembershipId: buyerMember.id, idempotencyKey: o.key } }, select: { id: true } });
      if (dup) continue;
      newOrders += 1;
      if (!apply) continue;
      await prisma.$transaction(async (tx) => {
        const lines = o.lines.map((l) => {
          const prod = byName.get(l.product);
          if (!prod) throw new Error(`Produk "${l.product}" tidak ada (apakah baris produk dihapus?).`);
          return { productId: prod.id, productName: l.product, unit: prod.unit, unitPrice: prod.price, qty: l.qty, subtotal: prod.price.mul(l.qty) };
        });
        const total = lines.reduce((s, l) => s.add(l.subtotal), new Prisma.Decimal(0));
        const period = wibPeriod(new Date());
        const [{ lastSeq }] = await tx.$queryRaw<{ lastSeq: number }[]>`
          INSERT INTO market_order_counters ("komunitasId", "period", "lastSeq") VALUES (${komunitas.id}, ${period}, 1)
          ON CONFLICT ("komunitasId", "period") DO UPDATE SET "lastSeq" = market_order_counters."lastSeq" + 1
          RETURNING "lastSeq"`;
        const now = new Date();
        await tx.marketOrder.create({
          data: {
            komunitasId: komunitas.id,
            orderNumber: `PSN-${period}-${String(lastSeq).padStart(4, '0')}`,
            buyerMembershipId: buyerMember.id,
            buyerName: buyerMember.user.name,
            status: o.status,
            note: o.note,
            statusReason: o.reason,
            cancelledBy: o.cancelledBy,
            idempotencyKey: o.key,
            totalAmount: total,
            confirmedAt: o.status === 'CONFIRMED' || o.status === 'COMPLETED' ? now : null,
            completedAt: o.status === 'COMPLETED' ? now : null,
            rejectedAt: o.status === 'REJECTED' ? now : null,
            cancelledAt: o.status === 'CANCELLED' ? now : null,
            lines: { create: lines }
          }
        });
        if (RESERVES.has(o.status)) {
          for (const l of lines) await tx.marketProduct.update({ where: { id: l.productId }, data: { stock: { decrement: l.qty } } });
        }
      });
    }

    console.log(`Rencana: ${newProducts} produk baru dari ${PRODUCTS.length}, ${newOrders} pesanan baru dari ${ORDERS.length} (sisanya sudah ada).`);
    console.log(apply ? 'APPLY selesai (baris yang sudah ada tidak diubah).' : 'DRY-RUN selesai: tidak ada yang ditulis.');
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});

/**
 * Task 0 PR 2: laporan BACA-SAJA untuk keputusan K3, K8, K9/K13, dan K10. Tidak menulis apa pun ke database.
 * Hanya memakai findMany, findUnique, groupBy, dan $queryRaw berisi select.
 *
 * Bagian laporan (CSV ke stdout, ringkasan teks di bawah tiap bagian):
 *   1. Tunai vs nilai setoran per anggota (K3)
 *   2. Orang dengan lebih dari satu keanggotaan ANGGOTA (K8)
 *   3. Selisih harga tersimpan vs harga katalog pada waktu T = weighedAt ?? createdAt, per komunitas (K10)
 *   4. Konsistensi internal: totalValue vs jumlah subtotal baris OUTPUT
 *   5. Indikasi poin ganda: setoran VERIFIED dengan lebih dari satu baris EARN (K9, K13)
 *
 * Pemakaian (dari folder repo BE):
 *   pnpm --filter @green-community/database exec tsx prisma/report-savings-vs-cash.ts --require-local
 *   tambahkan --detail untuk satu baris per setoran pada bagian 3.
 * --require-local: menolak host bukan localhost (dipakai saat menjalankan di komputer sendiri).
 * Baris pertama keluaran selalu "Database tujuan: ...". Kredensial tidak pernah dicetak.
 */
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { PrismaClient } from '@prisma/client';

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const REDIRECTING_PARAMS = ['host', 'hostaddr', 'service'];
const DETAIL = process.argv.includes('--detail');
const REQUIRE_LOCAL = process.argv.includes('--require-local');

function resolveDatabaseUrl(): string {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  for (const candidate of [join(__dirname, '..', '.env'), join(__dirname, '..', '..', '..', '.env')]) {
    if (!existsSync(candidate)) continue;
    const match = readFileSync(candidate, 'utf8').match(/^DATABASE_URL=(.+)$/m);
    if (match) return match[1].trim().replace(/^["']|["']$/g, '');
  }
  throw new Error('DATABASE_URL tidak ditemukan');
}

function assertLocalIfRequired(raw: string): URL {
  const url = new URL(raw);
  if (!REQUIRE_LOCAL) return url;
  if (!LOCAL_HOSTS.has(url.hostname)) {
    throw new Error(`Ditolak (--require-local): host database "${url.hostname}" bukan localhost.`);
  }
  for (const key of REDIRECTING_PARAMS) {
    if (url.searchParams.has(key)) throw new Error(`Ditolak (--require-local): URL memuat parameter "${key}".`);
  }
  return url;
}

const csvCell = (v: unknown): string => {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const csvLine = (cells: unknown[]): string => cells.map(csvCell).join(',');
const rupiah = (n: number): number => Math.round(n);
const num = (v: unknown): number => (v === null || v === undefined ? 0 : Number(v));

type PriceHistoryRow = { itemId: string; price: unknown; effectiveDate: Date };
type CatalogItem = { id: string; currentPrice: unknown; createdAt: Date };
type PriceResult = { price: number | null; reason?: 'HARGA_KOSONG' | 'SEBELUM_RIWAYAT' };

/**
 * Harga yang berlaku pada waktu T, sama dengan aturan priceTimeline di waste-catalog.service.ts:
 * baris riwayat menyimpan harga LAMA saat harga berubah, jadi harga pada T adalah harga pada baris riwayat pertama
 * yang effectiveDate-nya setelah T; bila tidak ada, harga sekarang. Sebelum item ada (T lebih tua dari createdAt item): tidak diketahui.
 */
function priceAt(item: CatalogItem, history: PriceHistoryRow[], at: Date): PriceResult {
  if (at.getTime() < item.createdAt.getTime()) return { price: null, reason: 'SEBELUM_RIWAYAT' };
  const next = history.find((h) => h.effectiveDate.getTime() > at.getTime());
  if (next) return { price: num(next.price) };
  if (item.currentPrice === null || item.currentPrice === undefined) return { price: null, reason: 'HARGA_KOSONG' };
  return { price: num(item.currentPrice) };
}

async function main(): Promise<void> {
  const raw = resolveDatabaseUrl();
  const url = assertLocalIfRequired(raw);
  const prisma = new PrismaClient({ datasources: { db: { url: raw } } });
  try {
    const who = await prisma.$queryRaw<{ db: string; addr: string | null; port: string }[]>`
      select current_database() as db, host(inet_server_addr()) as addr, current_setting('port') as port
    `;
    console.log(`Database tujuan: ${url.hostname}:${url.port || '5432'}${url.pathname} (server ${who[0].addr ?? 'socket lokal'}, port ${who[0].port}, database ${who[0].db})`);
    console.log(`Mode: BACA-SAJA${REQUIRE_LOCAL ? ', --require-local' : ''}${DETAIL ? ', --detail' : ''}. Dijalankan ${new Date().toISOString()}\n`);

    // ---- data dasar
    const memberships = await prisma.komunitasMembership.findMany({
      select: { id: true, userId: true, komunitasId: true, role: true, status: true, memberCode: true, user: { select: { email: true } }, komunitas: { select: { name: true } } }
    });
    const membershipById = new Map(memberships.map((m) => [m.id, m] as const));
    const komunitasName = new Map(memberships.map((m) => [m.komunitasId, m.komunitas.name] as const));
    const komunitasRows = await prisma.komunitas.findMany({ select: { id: true, name: true } });
    for (const k of komunitasRows) komunitasName.set(k.id, k.name);

    const deposits = await prisma.wasteTransaction.findMany({
      where: { status: 'VERIFIED' },
      select: {
        id: true, komunitasId: true, anggotaMembershipId: true, totalValue: true, cashPaidAmount: true, weighedAt: true, createdAt: true,
        lines: { select: { id: true, catalogItemId: true, direction: true, qty: true, unitPrice: true, subtotal: true } }
      }
    });

    // =====================================================================================================
    console.log('=== 1. Tunai vs nilai setoran per anggota (K3) ===');
    const perMember = new Map<string, { count: number; value: number; cash: number }>();
    for (const d of deposits) {
      if (!d.anggotaMembershipId) continue;
      const acc = perMember.get(d.anggotaMembershipId) ?? { count: 0, value: 0, cash: 0 };
      acc.count += 1;
      acc.value += num(d.totalValue);
      acc.cash += num(d.cashPaidAmount);
      perMember.set(d.anggotaMembershipId, acc);
    }
    console.log(csvLine(['membershipId', 'email', 'komunitas', 'setoranTerverifikasi', 'totalNilaiSetoran', 'totalCashPaid', 'selisih', 'uangLebihBesar']));
    let cashGreater = 0;
    const rows1 = [...perMember.entries()].map(([id, a]) => {
      const m = membershipById.get(id);
      const selisih = a.cash - a.value;
      return { id, email: m?.user.email ?? '(keanggotaan tidak ditemukan)', komunitas: m?.komunitas.name ?? '', a, selisih };
    }).sort((x, y) => x.komunitas.localeCompare(y.komunitas) || x.email.localeCompare(y.email));
    for (const r of rows1) {
      const lebih = r.a.cash > r.a.value;
      if (lebih) cashGreater += 1;
      console.log(csvLine([r.id, r.email, r.komunitas, r.a.count, rupiah(r.a.value), rupiah(r.a.cash), rupiah(r.selisih), lebih ? 'YA' : 'tidak']));
    }
    console.log(`RINGKASAN 1: ${rows1.length} anggota punya setoran terverifikasi; ${cashGreater} anggota dengan totalCashPaid lebih besar dari total nilai setoran.\n`);

    // =====================================================================================================
    console.log('=== 2. Orang dengan lebih dari satu keanggotaan ANGGOTA aktif (K8) ===');
    const byUser = new Map<string, typeof memberships>();
    for (const m of memberships) {
      if (m.role !== 'ANGGOTA' || m.status !== 'ACTIVE') continue;
      byUser.set(m.userId, [...(byUser.get(m.userId) ?? []), m]);
    }
    const multi = [...byUser.entries()].filter(([, list]) => list.length > 1);
    const multiIds = multi.flatMap(([, list]) => list.map((m) => m.id));
    const balances = multiIds.length
      ? await prisma.pointsLedgerEntry.findMany({ where: { membershipId: { in: multiIds } }, orderBy: { createdAt: 'desc' }, distinct: ['membershipId'], select: { membershipId: true, balanceAfter: true } })
      : [];
    const balanceOf = new Map(balances.map((b) => [b.membershipId, b.balanceAfter] as const));
    console.log(csvLine(['userId', 'email', 'jumlahKeanggotaanAnggota', 'membershipId', 'komunitas', 'memberCode', 'setoranTerverifikasi', 'saldoPoin']));
    for (const [userId, list] of multi) {
      for (const m of list) {
        console.log(csvLine([userId, m.user.email, list.length, m.id, m.komunitas.name, m.memberCode, perMember.get(m.id)?.count ?? 0, balanceOf.get(m.id) ?? 0]));
      }
    }
    console.log(`RINGKASAN 2: ${multi.length} orang punya lebih dari satu keanggotaan ANGGOTA aktif (dari ${byUser.size} orang ber-keanggotaan ANGGOTA aktif).\n`);

    // =====================================================================================================
    console.log('=== 3. Harga tersimpan vs harga katalog pada waktu T = weighedAt ?? createdAt, per komunitas (K10) ===');
    const itemIds = [...new Set(deposits.flatMap((d) => d.lines.map((l) => l.catalogItemId).filter((x): x is string => !!x)))];
    const items = itemIds.length ? await prisma.wasteCatalogItem.findMany({ where: { id: { in: itemIds } }, select: { id: true, currentPrice: true, createdAt: true } }) : [];
    const itemById = new Map(items.map((i) => [i.id, i] as const));
    const history = itemIds.length ? await prisma.wasteCatalogPriceHistory.findMany({ where: { itemId: { in: itemIds } }, orderBy: { effectiveDate: 'asc' }, select: { itemId: true, price: true, effectiveDate: true } }) : [];
    const historyByItem = new Map<string, PriceHistoryRow[]>();
    for (const h of history) historyByItem.set(h.itemId, [...(historyByItem.get(h.itemId) ?? []), h]);

    type Agg = { total: number; cocok: number; beda: number; tdk: number; tdkTanpa: number; tdkKosong: number; tdkSebelum: number; signed: number; abs: number; maxAbs: number; maxId: string; pctSum: number; pctN: number; vsNow: number };
    const perKomunitas = new Map<string, Agg>();
    const detailRows: unknown[][] = [];
    for (const d of deposits) {
      const k = perKomunitas.get(d.komunitasId) ?? { total: 0, cocok: 0, beda: 0, tdk: 0, tdkTanpa: 0, tdkKosong: 0, tdkSebelum: 0, signed: 0, abs: 0, maxAbs: 0, maxId: '', pctSum: 0, pctN: 0, vsNow: 0 };
      k.total += 1;
      const T = d.weighedAt ?? d.createdAt;
      const outLines = d.lines.filter((l) => (l.direction ?? 'OUTPUT') === 'OUTPUT');
      let tanpa = false, kosong = false, sebelum = false;
      let catalogSum = 0, nowSum = 0, nowOk = true;
      for (const l of outLines) {
        const item = l.catalogItemId ? itemById.get(l.catalogItemId) : undefined;
        if (!item) { tanpa = true; nowOk = false; continue; }
        const res = priceAt(item, historyByItem.get(item.id) ?? [], T);
        if (res.price === null) { if (res.reason === 'SEBELUM_RIWAYAT') sebelum = true; else kosong = true; } else catalogSum += num(l.qty) * res.price;
        if (item.currentPrice === null || item.currentPrice === undefined) nowOk = false; else nowSum += num(l.qty) * num(item.currentPrice);
      }
      const recorded = num(d.totalValue);
      let kelas: string; let sebab = '';
      if (tanpa || kosong || sebelum) {
        kelas = 'tidakDapatDinilai'; k.tdk += 1;
        if (tanpa) { k.tdkTanpa += 1; sebab = 'TANPA_KATALOG'; } else if (kosong) { k.tdkKosong += 1; sebab = 'HARGA_KOSONG'; } else { k.tdkSebelum += 1; sebab = 'TANGGAL_SEBELUM_RIWAYAT_HARGA'; }
        detailRows.push([d.id, komunitasName.get(d.komunitasId) ?? d.komunitasId, d.anggotaMembershipId, T.toISOString(), rupiah(recorded), '', '', kelas, sebab]);
      } else {
        const catalogValue = rupiah(catalogSum);
        const delta = recorded - catalogValue;
        if (Math.abs(delta) < 1) { kelas = 'cocok'; k.cocok += 1; } else {
          kelas = 'beda'; k.beda += 1; k.signed += delta; k.abs += Math.abs(delta);
          if (Math.abs(delta) > k.maxAbs) { k.maxAbs = Math.abs(delta); k.maxId = d.id; }
          if (catalogValue > 0) { k.pctSum += (Math.abs(delta) / catalogValue) * 100; k.pctN += 1; }
        }
        detailRows.push([d.id, komunitasName.get(d.komunitasId) ?? d.komunitasId, d.anggotaMembershipId, T.toISOString(), rupiah(recorded), catalogValue, rupiah(delta), kelas, '']);
        if (nowOk) k.vsNow += recorded - rupiah(nowSum);
      }
      perKomunitas.set(d.komunitasId, k);
    }
    console.log(csvLine(['komunitas', 'setoranTerverifikasi', 'cocok', 'beda', 'tidakDapatDinilai', 'tdk_tanpaKatalog', 'tdk_hargaKosong', 'tdk_sebelumRiwayat', 'totalSelisihBertanda', 'totalSelisihMutlak', 'selisihTerbesar', 'idSelisihTerbesar', 'rataRataPersenBeda', 'selisihVsHargaSekarang(info)']));
    const tot = { total: 0, cocok: 0, beda: 0, tdk: 0 };
    for (const [kid, k] of [...perKomunitas.entries()].sort((a, b) => (komunitasName.get(a[0]) ?? '').localeCompare(komunitasName.get(b[0]) ?? ''))) {
      tot.total += k.total; tot.cocok += k.cocok; tot.beda += k.beda; tot.tdk += k.tdk;
      console.log(csvLine([komunitasName.get(kid) ?? kid, k.total, k.cocok, k.beda, k.tdk, k.tdkTanpa, k.tdkKosong, k.tdkSebelum, rupiah(k.signed), rupiah(k.abs), rupiah(k.maxAbs), k.maxId, k.pctN ? (k.pctSum / k.pctN).toFixed(2) : '', rupiah(k.vsNow)]));
    }
    console.log(`RINGKASAN 3: ${tot.total} setoran VERIFIED; cocok ${tot.cocok}, beda ${tot.beda}, tidak dapat dinilai ${tot.tdk}. (selisih = totalValue tersimpan dikurangi nilai katalog pada T; harga katalog tanpa tier)`);
    if (DETAIL) {
      console.log('\n--- detail per setoran (bagian 3) ---');
      console.log(csvLine(['setoranId', 'komunitasLokasi', 'anggotaMembershipId', 'T', 'nilaiTercatat', 'nilaiKatalog', 'selisih', 'kelas', 'sebab']));
      for (const r of detailRows) console.log(csvLine(r));
    }
    console.log('');

    // =====================================================================================================
    console.log('=== 4. Konsistensi internal: totalValue vs jumlah subtotal baris OUTPUT ===');
    const inconsistent = deposits.filter((d) => {
      const sumSub = d.lines.filter((l) => (l.direction ?? 'OUTPUT') === 'OUTPUT').reduce((s, l) => s + num(l.subtotal), 0);
      return Math.abs(num(d.totalValue) - sumSub) >= 1;
    });
    console.log(csvLine(['setoranId', 'komunitasLokasi', 'totalValue', 'jumlahSubtotalOutput']));
    for (const d of inconsistent.slice(0, 50)) {
      const sumSub = d.lines.filter((l) => (l.direction ?? 'OUTPUT') === 'OUTPUT').reduce((s, l) => s + num(l.subtotal), 0);
      console.log(csvLine([d.id, komunitasName.get(d.komunitasId) ?? d.komunitasId, rupiah(num(d.totalValue)), rupiah(sumSub)]));
    }
    console.log(`RINGKASAN 4: ${inconsistent.length} dari ${deposits.length} setoran VERIFIED tidak konsisten${inconsistent.length > 50 ? ' (daftar dibatasi 50 baris)' : ''}.\n`);

    // =====================================================================================================
    console.log('=== 5. Indikasi poin ganda: setoran VERIFIED dengan lebih dari satu baris EARN (K9, K13) ===');
    const dupGroups = await prisma.pointsLedgerEntry.groupBy({
      by: ['transactionId'],
      where: { type: 'EARN', transactionId: { not: null } },
      _count: { id: true },
      _sum: { points: true },
      having: { id: { _count: { gt: 1 } } }
    });
    const dupTxIds = dupGroups.map((g) => g.transactionId).filter((x): x is string => !!x);
    const dupTx = dupTxIds.length
      ? await prisma.wasteTransaction.findMany({ where: { id: { in: dupTxIds } }, select: { id: true, status: true, komunitasId: true, anggotaMembershipId: true, totalWeightKg: true } })
      : [];
    const dupTxById = new Map(dupTx.map((t) => [t.id, t] as const));
    const rule = await prisma.pointRule.findUnique({ where: { id: 'default' } });
    const expected = (kg: number): string => (rule ? String(Math.round(kg * rule.pointsPerKg) + rule.keaktifanPoints) : '(aturan poin tidak ada)');
    console.log(csvLine(['komunitasLokasi', 'setoranId', 'statusSetoran', 'email', 'jumlahBarisEarn', 'totalPoin', 'poinSeharusnyaMenurutAturanSekarang']));
    const perKomunitasDup = new Map<string, number>();
    let dupVerified = 0;
    for (const g of dupGroups) {
      const t = g.transactionId ? dupTxById.get(g.transactionId) : undefined;
      const kName = t ? komunitasName.get(t.komunitasId) ?? t.komunitasId : '(setoran sudah dihapus)';
      if (t?.status === 'VERIFIED') { dupVerified += 1; perKomunitasDup.set(kName, (perKomunitasDup.get(kName) ?? 0) + 1); }
      const email = t?.anggotaMembershipId ? membershipById.get(t.anggotaMembershipId)?.user.email ?? '' : '';
      console.log(csvLine([kName, g.transactionId, t?.status ?? '', email, g._count.id, g._sum.points ?? 0, t ? expected(num(t.totalWeightKg)) : '']));
    }
    console.log(`RINGKASAN 5: ${dupGroups.length} setoran punya lebih dari satu baris EARN; ${dupVerified} di antaranya berstatus VERIFIED.`);
    for (const [k, n] of [...perKomunitasDup.entries()].sort(([a], [b]) => a.localeCompare(b))) console.log(`  per komunitas: ${k}: ${n}`);
    console.log('  Catatan: koreksi dan penyelesaian normal memindahkan baris EARN lama menjadi ADJUST (transactionId null), jadi dua EARN pada satu setoran menandakan updateStatus dipanggil dua kali. Perbaikan K9 tidak menyembuhkan data ini (keputusan tim K13).');
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});

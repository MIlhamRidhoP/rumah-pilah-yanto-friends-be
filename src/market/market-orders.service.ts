import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { NotificationType, Prisma } from '@green-community/database';
import type {
  AuthUser,
  MarketManageOrderItem,
  MarketOrderDetail,
  MarketOrderLineView,
  MarketOrderListItem,
  MarketOrderStatus,
  MarketSummary
} from '@green-community/types';
import { KomunitasService } from '../komunitas/komunitas.service';
import { NotificationsService } from '../notifications/notifications.service';
import { PrismaService } from '../prisma/prisma.service';
import { MAX_LINES, MAX_NOTE, MAX_QTY } from './dto/order.dto';
import { MAX_STOCK } from './dto/product.dto';
import type { ChangeOrderStatusDto, CreateDirectOrderDto, CreateOrderDto } from './dto/order.dto';
import type { ManageOrdersQueryDto, MyOrdersQueryDto } from './dto/queries.dto';
import { assertPengurus, buyerMembershipOf, isPengurusOf, pageOf } from './market-access';
import { waUrl } from './market-phone';

export const MAX_PENDING_PER_BUYER = 10;
/** Batas total pesanan (kolom DECIMAL(14,2) < 1e12): lebih dari ini ditolak 400, bukan galat database. */
export const MAX_ORDER_TOTAL = 1_000_000_000_000;

const STATUS_LABEL: Record<MarketOrderStatus, string> = {
  PENDING: 'Menunggu konfirmasi',
  CONFIRMED: 'Dikonfirmasi',
  COMPLETED: 'Selesai',
  REJECTED: 'Ditolak',
  CANCELLED: 'Dibatalkan'
};

/** Transisi yang sah per pelaku (satu-satunya sumber aturan status). */
const PENGURUS_MOVES: [MarketOrderStatus, MarketOrderStatus][] = [
  ['PENDING', 'CONFIRMED'],
  ['PENDING', 'REJECTED'],
  ['CONFIRMED', 'COMPLETED'],
  ['CONFIRMED', 'CANCELLED']
];
const BUYER_MOVES: [MarketOrderStatus, MarketOrderStatus][] = [['PENDING', 'CANCELLED']];
const isMove = (moves: [MarketOrderStatus, MarketOrderStatus][], from: MarketOrderStatus, to: MarketOrderStatus) =>
  moves.some(([f, t]) => f === from && t === to);

const ORDER_INCLUDE = {
  lines: { orderBy: { productName: 'asc' } },
  komunitas: { select: { id: true, name: true } },
  buyerMembership: { select: { userId: true, user: { select: { phone: true } } } }
} satisfies Prisma.MarketOrderInclude;
type OrderRow = Prisma.MarketOrderGetPayload<{ include: typeof ORDER_INCLUDE }>;
type Tx = Prisma.TransactionClient;
interface LineInput {
  productId: string;
  qty: number;
}

/** Periode nomor pesanan YYMM menurut WIB (Asia/Jakarta). */
export function wibPeriod(date: Date): string {
  const d = date.toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' }); // YYYY-MM-DD
  return `${d.slice(2, 4)}${d.slice(5, 7)}`;
}

/**
 * Pesanan Pasar. Integritas: setiap transisi status memakai UPDATE bersyarat (`WHERE status = asal`) sehingga hanya satu pelaku yang menang;
 * stok dikurangi/dikembalikan dalam transaksi yang sama dengan transisi, urut `productId` (tanpa deadlock), dengan
 * `UPDATE ... WHERE stock >= qty` (stok tidak pernah negatif; CHECK di database sebagai jaring pengaman). Pembayaran tidak ada di sini.
 */
@Injectable()
export class MarketOrdersService {
  private readonly logger = new Logger(MarketOrdersService.name);

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(NotificationsService) private readonly notifications: NotificationsService,
    @Inject(KomunitasService) private readonly komunitas: KomunitasService
  ) {}

  // ===================== Kirim pesanan =====================

  private validateItems(items: unknown): LineInput[] {
    if (!Array.isArray(items) || items.length === 0) throw new BadRequestException('Pesanan minimal satu produk');
    if (items.length > MAX_LINES) throw new BadRequestException(`Pesanan maksimal ${MAX_LINES} produk`);
    const seen = new Set<string>();
    return items.map((raw) => {
      const item = raw as { productId?: unknown; qty?: unknown };
      if (typeof item.productId !== 'string' || !item.productId.trim() || item.productId.length > 40)
        throw new BadRequestException('Produk tidak valid');
      if (typeof item.qty !== 'number' || !Number.isInteger(item.qty) || item.qty < 1 || item.qty > MAX_QTY) {
        throw new BadRequestException(`Jumlah harus bilangan bulat 1 sampai ${MAX_QTY}`);
      }
      if (seen.has(item.productId)) throw new BadRequestException('Produk yang sama tidak boleh dua kali dalam satu pesanan');
      seen.add(item.productId);
      return { productId: item.productId, qty: item.qty };
    });
  }

  /** Keputusan tim No. 22: komunitas yang ditangguhkan tidak boleh menerima atau memproses pesanan Pasar. */
  private async assertKomunitasNotSuspended(komunitasId: string): Promise<void> {
    const k = await this.prisma.komunitas.findUnique({ where: { id: komunitasId }, select: { suspendedAt: true } });
    if (k?.suspendedAt) {
      throw new ForbiddenException('Komunitas ini sedang ditangguhkan sehingga aktivitas Pasar sementara dihentikan.');
    }
  }

  async create(user: AuthUser, komunitasId: string, dto: CreateOrderDto): Promise<MarketOrderDetail> {
    const buyer = buyerMembershipOf(user, komunitasId);
    if (!buyer) throw new ForbiddenException('Hanya anggota komunitas ini yang dapat memesan');
    await this.assertKomunitasNotSuspended(komunitasId);
    const items = this.validateItems(dto.items);
    const key = dto.idempotencyKey;
    if (typeof key !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(key)) throw new BadRequestException('Kunci pengiriman tidak valid');
    const note = typeof dto.note === 'string' ? dto.note.trim() : '';
    if (note.length > MAX_NOTE) throw new BadRequestException(`Catatan maksimal ${MAX_NOTE} karakter`);

    const existing = await this.findByKey(buyer.membershipId, key);
    if (existing) {
      this.assertSamePayload(existing, komunitasId, note, items);
      return this.view(existing, 'BUYER');
    }

    let created: OrderRow;
    try {
      created = await this.prisma.$transaction((tx) =>
        this.insertOrder(tx, komunitasId, buyer.membershipId, user.name, key, note, items, dto.expectedTotal)
      );
    } catch (err) {
      // Dua permintaan serentak dengan kunci sama: yang kalah membaca pesanan pemenang (satu pesanan saja).
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        const winner = await this.findByKey(buyer.membershipId, key);
        if (winner) {
          this.assertSamePayload(winner, komunitasId, note, items);
          return this.view(winner, 'BUYER');
        }
      }
      throw err;
    }
    await this.notifyPengurus(komunitasId, created);
    // UY11: pembeli mendapat tanda terima di pusat notifikasi; UI04: pemilik produk anggota tahu produknya dipesan.
    await this.safeNotify(
      created.buyerMembership.userId,
      'Pesanan terkirim',
      `Pesanan ${created.orderNumber} terkirim ke ${created.komunitas.name} dan menunggu konfirmasi Petugas.`,
      created,
      'PENDING'
    );
    await this.notifyProductOwners(created, 'PENDING');
    return this.view(created, 'BUYER');
  }

  /**
   * PDF Ilham 4.1 (F2): Pengurus komunitas (atau admin global) mencatat pesanan langsung atas nama anggota aktif komunitas ini.
   * Memakai jalur `insertOrder` yang sama (nomor PSN, cek stok, idempoten + B5, batas baris & pending, status awal PENDING, tanpa uang/ledger).
   */
  async createDirect(actor: AuthUser, komunitasId: string, dto: CreateDirectOrderDto): Promise<MarketOrderDetail> {
    const pengurusMembership = actor.memberships.find((m) => m.komunitasId === komunitasId && m.role === 'PENGURUS');
    if (!pengurusMembership && !actor.globalRole) {
      throw new ForbiddenException('Hanya Pengurus komunitas ini atau admin yang dapat mencatat pesanan langsung');
    }
    await this.assertKomunitasNotSuspended(komunitasId);

    const buyerId = typeof dto.buyerMembershipId === 'string' ? dto.buyerMembershipId.trim() : '';
    if (!buyerId || buyerId.length > 40) throw new BadRequestException('Anggota pembeli wajib dipilih');
    const buyer = await this.prisma.komunitasMembership.findUnique({
      where: { id: buyerId },
      select: { id: true, komunitasId: true, role: true, status: true, user: { select: { name: true } } }
    });
    if (!buyer || buyer.komunitasId !== komunitasId) {
      throw new BadRequestException('Pembeli harus anggota komunitas ini');
    }
    if (buyer.role !== 'ANGGOTA') {
      throw new BadRequestException('Pesanan hanya dapat dicatat atas nama keanggotaan Anggota');
    }
    if (buyer.status !== 'ACTIVE') {
      throw new BadRequestException('Keanggotaan anggota ini tidak aktif sehingga pesanan tidak dapat dicatat');
    }

    const items = this.validateItems(dto.items);
    const key = dto.idempotencyKey;
    if (typeof key !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(key)) throw new BadRequestException('Kunci pengiriman tidak valid');
    const note = typeof dto.note === 'string' ? dto.note.trim() : '';
    if (note.length > MAX_NOTE) throw new BadRequestException(`Catatan maksimal ${MAX_NOTE} karakter`);

    const existing = await this.findByKey(buyer.id, key);
    if (existing) {
      this.assertSamePayload(existing, komunitasId, note, items);
      return this.view(existing, 'PENGURUS');
    }

    const createdBy = { membershipId: pengurusMembership?.membershipId ?? null, userId: actor.id };
    let created: OrderRow;
    try {
      created = await this.prisma.$transaction(async (tx) => {
        const row = await this.insertOrder(tx, komunitasId, buyer.id, buyer.user.name, key, note, items, dto.expectedTotal, createdBy);
        await tx.auditLog.create({
          data: {
            actorId: actor.id,
            action: 'MARKET_ORDER_CREATED_DIRECT',
            entityType: 'MarketOrder',
            entityId: row.id,
            komunitasId,
            diff: {
              komunitasId,
              orderNumber: row.orderNumber,
              buyerMembershipId: buyer.id,
              buyerName: buyer.user.name,
              createdByMembershipId: createdBy.membershipId,
              totalAmount: Number(row.totalAmount)
            }
          }
        });
        return row;
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        const winner = await this.findByKey(buyer.id, key);
        if (winner) {
          this.assertSamePayload(winner, komunitasId, note, items);
          return this.view(winner, 'PENGURUS');
        }
      }
      throw err;
    }

    await this.notifyPengurus(komunitasId, created, actor.id);
    await this.safeNotify(
      created.buyerMembership.userId,
      'Pesanan dicatat',
      `Pesanan ${created.orderNumber} dicatat oleh Petugas di ${created.komunitas.name} dan menunggu konfirmasi.`,
      created,
      'PENDING'
    );
    await this.notifyProductOwners(created, 'PENDING');
    return this.view(created, 'PENGURUS');
  }

  private findByKey(buyerMembershipId: string, idempotencyKey: string) {
    return this.prisma.marketOrder.findUnique({
      where: { buyerMembershipId_idempotencyKey: { buyerMembershipId, idempotencyKey } },
      include: ORDER_INCLUDE
    });
  }

  /** B5: kunci idempoten hanya mengembalikan pesanan lama bila isi permintaan (komunitas, produk, jumlah, catatan) sama persis. */
  private assertSamePayload(existing: OrderRow, komunitasId: string, note: string, items: LineInput[]): void {
    const byProduct = new Map(existing.lines.map((l) => [l.productId, l.qty]));
    const same =
      existing.komunitasId === komunitasId &&
      (existing.note ?? '') === note &&
      existing.lines.length === items.length &&
      byProduct.size === items.length &&
      items.every((item) => byProduct.get(item.productId) === item.qty);
    if (!same) {
      throw new ConflictException('Kunci permintaan sudah dipakai untuk pesanan lain');
    }
  }

  private async insertOrder(
    tx: Tx,
    komunitasId: string,
    buyerMembershipId: string,
    buyerName: string,
    key: string,
    note: string,
    items: LineInput[],
    expectedTotal: number | undefined,
    createdBy?: { membershipId: string | null; userId: string }
  ) {
    // Kunci per pembeli (sampai transaksi selesai): pesanan serentak dari pembeli yang sama diperiksa satu per satu, jadi batas Menunggu tidak bisa dilewati paralel.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${buyerMembershipId}))`;
    const pending = await tx.marketOrder.count({ where: { buyerMembershipId, status: 'PENDING' } });
    if (pending >= MAX_PENDING_PER_BUYER) {
      throw new ConflictException('Terlalu banyak pesanan yang masih menunggu konfirmasi. Tunggu atau batalkan salah satunya.');
    }
    const products = await tx.marketProduct.findMany({ where: { id: { in: items.map((i) => i.productId) }, komunitasId } });
    const byId = new Map(products.map((p) => [p.id, p]));
    let total = new Prisma.Decimal(0);
    const lines = items.map((item) => {
      const product = byId.get(item.productId);
      if (!product) throw new NotFoundException('Produk tidak ditemukan');
      // Produk tersembunyi (draf/nonaktif) tidak disebut namanya: anggota tidak boleh mengetahui isinya lewat pesan galat.
      if (product.status !== 'ACTIVE') throw new ConflictException('Ada produk yang sudah tidak tersedia. Periksa kembali keranjangmu.');
      if (product.stock <= 0) throw new ConflictException(`Stok "${product.name}" habis`);
      if (product.stock < item.qty) throw new ConflictException(`Stok "${product.name}" tidak cukup (tersisa ${product.stock})`);
      const subtotal = product.price.mul(item.qty);
      total = total.add(subtotal);
      return { productId: product.id, productName: product.name, unit: product.unit, unitPrice: product.price, qty: item.qty, subtotal };
    });
    if (total.gte(MAX_ORDER_TOTAL))
      throw new BadRequestException('Total pesanan terlalu besar. Kurangi jumlah atau pecah menjadi beberapa pesanan.');
    if (expectedTotal !== undefined && !new Prisma.Decimal(expectedTotal).equals(total)) {
      throw new ConflictException({ code: 'HARGA_BERUBAH', message: 'Harga produk berubah. Periksa kembali pesananmu.' });
    }
    // Nomor berurutan per komunitas per bulan; baris penghitung terkunci sampai transaksi selesai, jadi serentak pun tidak ganda dan tidak berlubang.
    const period = wibPeriod(new Date());
    const [{ lastSeq }] = await tx.$queryRaw<{ lastSeq: number }[]>`
      INSERT INTO market_order_counters ("komunitasId", "period", "lastSeq") VALUES (${komunitasId}, ${period}, 1)
      ON CONFLICT ("komunitasId", "period") DO UPDATE SET "lastSeq" = market_order_counters."lastSeq" + 1
      RETURNING "lastSeq"`;
    return tx.marketOrder.create({
      data: {
        komunitasId,
        orderNumber: `PSN-${period}-${String(lastSeq).padStart(4, '0')}`,
        buyerMembershipId,
        buyerName,
        createdByMembershipId: createdBy?.membershipId ?? null,
        createdByUserId: createdBy?.userId ?? null,
        note: note || null,
        idempotencyKey: key,
        totalAmount: total,
        lines: { create: lines }
      },
      include: ORDER_INCLUDE
    });
  }

  // ===================== Ubah status =====================

  async changeStatus(user: AuthUser, orderId: string, dto: ChangeOrderStatusDto): Promise<MarketOrderDetail> {
    const row = await this.prisma.marketOrder.findUnique({ where: { id: orderId }, include: ORDER_INCLUDE });
    const asPengurus = !!row && isPengurusOf(user, row.komunitasId);
    const asBuyer = !!row && user.memberships.some((m) => m.membershipId === row.buyerMembershipId);
    // Pemilik produk anggota: boleh memproses pesanan yang SEMUA itemnya produk miliknya (pesanan campuran tetap hanya Pengurus).
    const asOwner = !!row && !asPengurus && (await this.isSoleProductOwner(user, row));
    if (!row || (!asPengurus && !asBuyer && !asOwner)) throw new NotFoundException('Pesanan tidak ditemukan');
    await this.assertKomunitasNotSuspended(row.komunitasId);

    const from = row.status;
    const to = dto.status as MarketOrderStatus;
    if (!['CONFIRMED', 'REJECTED', 'COMPLETED', 'CANCELLED'].includes(to)) throw new BadRequestException('Status tujuan tidak dikenal');
    const reason = typeof dto.reason === 'string' ? dto.reason.trim() : '';
    if (reason.length > MAX_NOTE) throw new BadRequestException(`Alasan maksimal ${MAX_NOTE} karakter`);

    if (asBuyer && !asPengurus && !asOwner) {
      if (to !== 'CANCELLED') throw new ForbiddenException('Pembeli hanya dapat membatalkan pesanan');
      if (from !== 'PENDING') {
        throw new ConflictException(
          from === 'CONFIRMED'
            ? 'Pesanan sudah dikonfirmasi. Pembatalan disepakati dengan Petugas lewat WhatsApp.'
            : `Pesanan sudah berstatus ${STATUS_LABEL[from]}`
        );
      }
    } else if (asOwner && to === 'CANCELLED' && !(asBuyer && isMove(BUYER_MOVES, from, to))) {
      throw new ForbiddenException('Pemilik produk hanya dapat menerima, menolak, atau menyelesaikan pesanan. Pembatalan lewat Pengurus.');
    } else if (!isMove(PENGURUS_MOVES, from, to) && !(asBuyer && isMove(BUYER_MOVES, from, to))) {
      throw new ConflictException(`Pesanan berstatus ${STATUS_LABEL[from]} tidak bisa diubah menjadi ${STATUS_LABEL[to]}`);
    }
    // Pengurus tahap 7: menolak pesanan wajib beralasan (pembeli melihat alasannya di detail pesanan).
    if (to === 'REJECTED' && !reason) throw new BadRequestException('Alasan penolakan wajib diisi');
    const cancelledBy: 'BUYER' | 'PENGURUS' = asPengurus && isMove(PENGURUS_MOVES, from, to) ? 'PENGURUS' : 'BUYER';

    await this.prisma.$transaction(async (tx) => {
      const now = new Date();
      const flipped = await tx.marketOrder.updateMany({
        where: { id: orderId, status: from },
        data: {
          status: to,
          ...(to === 'CONFIRMED' ? { confirmedAt: now } : {}),
          ...(to === 'COMPLETED' ? { completedAt: now } : {}),
          ...(to === 'REJECTED' ? { rejectedAt: now, statusReason: reason || null } : {}),
          ...(to === 'CANCELLED' ? { cancelledAt: now, cancelledBy, statusReason: reason || null } : {})
        }
      });
      if (flipped.count !== 1) {
        const current = await tx.marketOrder.findUnique({ where: { id: orderId }, select: { status: true } });
        throw new ConflictException(
          `Status pesanan sudah berubah menjadi ${current ? STATUS_LABEL[current.status] : 'lain'}. Muat ulang halaman.`
        );
      }
      if (to === 'CONFIRMED') await this.reserveStock(tx, row.lines);
      if (from === 'CONFIRMED' && to === 'CANCELLED')
        await this.restoreStock(tx, row.lines, { orderId, actorId: user.id, komunitasId: row.komunitasId });
      if (asOwner) {
        await tx.auditLog.create({
          data: {
            actorId: user.id,
            action: 'MARKET_ORDER_STATUS_BY_OWNER',
            entityType: 'MarketOrder',
            entityId: orderId,
            komunitasId: row.komunitasId,
            diff: { orderNumber: row.orderNumber, from, to, reason: reason || null, actorRole: 'PEMILIK_PRODUK' }
          }
        });
      }
    });

    const updated = await this.prisma.marketOrder.findUniqueOrThrow({ where: { id: orderId }, include: ORDER_INCLUDE });
    await this.notifyStatus(updated, to, cancelledBy);
    await this.notifyProductOwners(updated, to, user.id);
    return this.view(updated, asPengurus || asOwner ? 'PENGURUS' : 'BUYER', asOwner);
  }

  /**
   * True bila pengguna memiliki (ANGGOTA aktif) SEMUA produk pada baris pesanan: ownerType ANGGOTA, ownerMembershipId = keanggotaannya,
   * dan produk di komunitas yang sama dengan pesanan. Keanggotaan di `user.memberships` sudah dibatasi ACTIVE oleh JwtStrategy.
   */
  private async isSoleProductOwner(user: AuthUser, row: { komunitasId: string; lines: { productId: string }[] }): Promise<boolean> {
    const mine = user.memberships.filter((m) => m.role === 'ANGGOTA' && m.komunitasId === row.komunitasId).map((m) => m.membershipId);
    if (mine.length === 0 || row.lines.length === 0) return false;
    const owned = await this.prisma.marketProduct.count({
      where: {
        id: { in: row.lines.map((l) => l.productId) },
        komunitasId: row.komunitasId,
        ownerType: 'ANGGOTA',
        ownerMembershipId: { in: mine }
      }
    });
    return owned === new Set(row.lines.map((l) => l.productId)).size;
  }

  /** Kurangi stok tiap baris urut productId. Satu baris gagal = lempar, sehingga seluruh transaksi (termasuk status) dibatalkan. */
  private async reserveStock(tx: Tx, lines: { productId: string; productName: string; qty: number }[]) {
    for (const line of [...lines].sort((a, b) => (a.productId < b.productId ? -1 : 1))) {
      const changed = await tx.$executeRaw`
        UPDATE market_products SET stock = stock - ${line.qty}::int, "updatedAt" = now()
        WHERE id = ${line.productId} AND stock >= ${line.qty}::int AND status = 'ACTIVE'`;
      if (changed !== 1) {
        // UY08: sebutkan sebabnya (stok kurang vs produk tidak aktif) supaya Pengurus tahu apa yang harus diperbaiki.
        const current = await tx.marketProduct.findUnique({ where: { id: line.productId }, select: { stock: true, status: true } });
        if (current && current.status !== 'ACTIVE') {
          throw new ConflictException(
            `Produk "${line.productName}" sedang tidak aktif. Aktifkan dulu produknya. Pesanan tidak dikonfirmasi.`
          );
        }
        throw new ConflictException(
          `Stok "${line.productName}" tidak cukup: tersedia ${current?.stock ?? 0}, dipesan ${line.qty}. Tambah stok dulu. Pesanan tidak dikonfirmasi.`
        );
      }
    }
  }

  /** Kembalikan stok (hanya dipanggil oleh pemenang transisi Dikonfirmasi -> Dibatalkan, jadi tepat sekali). */
  private async restoreStock(
    tx: Tx,
    lines: { productId: string; productName: string; qty: number }[],
    ctx: { orderId: string; actorId: string; komunitasId?: string }
  ) {
    for (const line of [...lines].sort((a, b) => (a.productId < b.productId ? -1 : 1))) {
      // B6: hormati batas atas MAX_STOCK; bila pengembalian melewati batas, pakai MAX_STOCK dan catat di AuditLog.
      const [current] = await tx.$queryRaw<{ stock: number }[]>`
        SELECT stock FROM market_products WHERE id = ${line.productId} FOR UPDATE`;
      if (!current) throw new ConflictException(`Produk "${line.productName}" tidak ditemukan saat mengembalikan stok`);
      const nextStock = Math.min(current.stock + line.qty, MAX_STOCK);
      await tx.$executeRaw`
        UPDATE market_products SET stock = LEAST(stock + ${line.qty}::int, ${MAX_STOCK}::int), "updatedAt" = now()
        WHERE id = ${line.productId}`;
      if (current.stock + line.qty > MAX_STOCK) {
        await tx.auditLog.create({
          data: {
            actorId: ctx.actorId,
            action: 'MARKET_STOCK_RESTORE_CAPPED',
            entityType: 'MarketProduct',
            entityId: line.productId,
            diff: {
              orderId: ctx.orderId,
              productName: line.productName,
              previousStock: current.stock,
              restoreQty: line.qty,
              resultingStock: nextStock,
              maxStock: MAX_STOCK
            }
          }
        });
      }
    }
  }

  // ===================== Baca =====================

  async getDetail(user: AuthUser, orderId: string, asRole?: 'BUYER' | 'PENGURUS'): Promise<MarketOrderDetail & { isOwnOrder?: boolean }> {
    const row = await this.prisma.marketOrder.findUnique({ where: { id: orderId }, include: ORDER_INCLUDE });
    if (!row) throw new NotFoundException('Pesanan tidak ditemukan');
    const asPengurus = isPengurusOf(user, row.komunitasId);
    const asBuyer = user.memberships.some((m) => m.membershipId === row.buyerMembershipId);
    const asOwner = !asPengurus && (await this.isSoleProductOwner(user, row));
    if (!asPengurus && !asBuyer && !asOwner) throw new NotFoundException('Pesanan tidak ditemukan');
    // Pemilik produk (bukan pembeli) melihat pesanan atas produknya seperti Pengurus (tombol kontak pembeli ada).
    if (asOwner && !asBuyer) return { ...(await this.view(row, 'PENGURUS', true)), isOwnOrder: false };
    // Keputusan tim No. 82: pesanan milik Pengurus sendiri mengikuti peran aktif yang diminta (asRole) + tanda isOwnOrder.
    const role: 'PENGURUS' | 'BUYER' =
      asRole === 'BUYER' && asBuyer ? 'BUYER' : asRole === 'PENGURUS' && asPengurus ? 'PENGURUS' : asPengurus ? 'PENGURUS' : 'BUYER';
    const detail = await this.view(row, role);
    return { ...detail, isOwnOrder: asPengurus && asBuyer };
  }

  async listMine(
    user: AuthUser,
    query: MyOrdersQueryDto
  ): Promise<{ items: MarketOrderListItem[]; total: number; page: number; pageSize: number }> {
    const { page, pageSize } = pageOf(query);
    const where: Prisma.MarketOrderWhereInput = {
      buyerMembership: { userId: user.id },
      ...(query.active ? { status: { in: ['PENDING', 'CONFIRMED'] } } : {})
    };
    const [rows, total] = await Promise.all([
      this.prisma.marketOrder.findMany({
        where,
        include: { lines: { select: { productName: true } }, komunitas: { select: { id: true, name: true } } },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * pageSize,
        take: pageSize
      }),
      this.prisma.marketOrder.count({ where })
    ]);
    const items = rows.map((r) => {
      const names = r.lines.map((l) => l.productName);
      const summary = names.length <= 2 ? names.join(', ') : `${names.slice(0, 2).join(', ')} dan ${names.length - 2} lainnya`;
      return {
        id: r.id,
        orderNumber: r.orderNumber,
        status: r.status,
        totalAmount: Number(r.totalAmount),
        lineCount: names.length,
        summary,
        createdAt: r.createdAt.toISOString(),
        komunitasId: r.komunitas.id,
        komunitasName: r.komunitas.name
      };
    });
    return { items, total, page, pageSize };
  }

  /** Daftar pesanan masuk untuk Pengurus: satu query + hitung baris (tanpa N+1). Menunggu: terlama dulu (usia ditampilkan). */
  async manageList(
    user: AuthUser,
    komunitasId: string,
    query: ManageOrdersQueryDto
  ): Promise<{ items: MarketManageOrderItem[]; total: number; page: number; pageSize: number }> {
    assertPengurus(user, komunitasId);
    const { page, pageSize } = pageOf(query, 100);
    const where: Prisma.MarketOrderWhereInput = { komunitasId, ...(query.status ? { status: query.status } : {}) };
    const [rows, total] = await Promise.all([
      this.prisma.marketOrder.findMany({
        where,
        select: {
          id: true,
          orderNumber: true,
          status: true,
          buyerName: true,
          totalAmount: true,
          createdAt: true,
          _count: { select: { lines: true } }
        },
        orderBy: { createdAt: query.status === 'PENDING' ? 'asc' : 'desc' },
        skip: (page - 1) * pageSize,
        take: pageSize
      }),
      this.prisma.marketOrder.count({ where })
    ]);
    const now = Date.now();
    const items = rows.map((r) => ({
      id: r.id,
      orderNumber: r.orderNumber,
      status: r.status,
      buyerName: r.buyerName,
      totalAmount: Number(r.totalAmount),
      lineCount: r._count.lines,
      createdAt: r.createdAt.toISOString(),
      ageDays: Math.max(0, Math.floor((now - r.createdAt.getTime()) / 86_400_000))
    }));
    return { items, total, page, pageSize };
  }

  /**
   * Ringkasan Pesanan untuk Pengurus: pendapatan bulan ini (total pesanan COMPLETED yang `completedAt`-nya jatuh di bulan itu menurut WIB),
   * jumlah pesanan selesai di bulan itu, dan pesanan baru (PENDING saat ini). `month` = YYYY-MM, bawaan bulan WIB sekarang.
   */
  async manageSummary(user: AuthUser, komunitasId: string, month?: string) {
    assertPengurus(user, komunitasId);
    const key = month ?? new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' }).slice(0, 7);
    const m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(key);
    if (!m) throw new BadRequestException('Bulan harus berformat YYYY-MM');
    const year = Number(m[1]);
    const mon = Number(m[2]);
    const WIB_MS = 7 * 3_600_000;
    const start = new Date(Date.UTC(year, mon - 1, 1) - WIB_MS);
    const end = new Date(Date.UTC(year, mon, 1) - WIB_MS);
    const completedWhere: Prisma.MarketOrderWhereInput = { komunitasId, status: 'COMPLETED', completedAt: { gte: start, lt: end } };
    const [sum, pesananSelesai, pesananBaru] = await Promise.all([
      this.prisma.marketOrder.aggregate({ where: completedWhere, _sum: { totalAmount: true } }),
      this.prisma.marketOrder.count({ where: completedWhere }),
      this.prisma.marketOrder.count({ where: { komunitasId, status: 'PENDING' } })
    ]);
    return { month: key, pendapatanBulanIni: Number(sum._sum.totalAmount ?? 0), pesananSelesai, pesananBaru };
  }

  /**
   * Pesanan atas produk milik pengguna (ANGGOTA aktif, lintas komunitas): pesanan yang memuat setidaknya satu produknya.
   * `canManage` = true bila SEMUA item produknya (boleh diproses sendiri); pesanan campuran hanya terbaca ringkas, diproses Pengurus.
   */
  async listOwnerOrders(user: AuthUser, query: ManageOrdersQueryDto) {
    const { page, pageSize } = pageOf(query, 100);
    const mineIds = user.memberships.filter((m) => m.role === 'ANGGOTA').map((m) => m.membershipId);
    if (mineIds.length === 0) return { items: [], total: 0, page, pageSize };
    const ownedProduct = { ownerType: 'ANGGOTA' as const, ownerMembershipId: { in: mineIds } };
    const where: Prisma.MarketOrderWhereInput = {
      ...(query.status ? { status: query.status } : {}),
      lines: { some: { product: ownedProduct } }
    };
    const [rows, total] = await Promise.all([
      this.prisma.marketOrder.findMany({
        where,
        select: {
          id: true,
          orderNumber: true,
          status: true,
          buyerName: true,
          totalAmount: true,
          createdAt: true,
          komunitasId: true,
          komunitas: { select: { name: true } },
          lines: {
            select: { productName: true, qty: true, subtotal: true, product: { select: { ownerType: true, ownerMembershipId: true } } }
          }
        },
        orderBy: { createdAt: query.status === 'PENDING' ? 'asc' : 'desc' },
        skip: (page - 1) * pageSize,
        take: pageSize
      }),
      this.prisma.marketOrder.count({ where })
    ]);
    const now = Date.now();
    const items = rows.map((r) => {
      const isMine = (l: (typeof r.lines)[number]) =>
        l.product.ownerType === 'ANGGOTA' && !!l.product.ownerMembershipId && mineIds.includes(l.product.ownerMembershipId);
      const mine = r.lines.filter(isMine);
      return {
        id: r.id,
        orderNumber: r.orderNumber,
        status: r.status,
        buyerName: r.buyerName,
        totalAmount: Number(r.totalAmount),
        lineCount: r.lines.length,
        createdAt: r.createdAt.toISOString(),
        ageDays: Math.max(0, Math.floor((now - r.createdAt.getTime()) / 86_400_000)),
        komunitasId: r.komunitasId,
        komunitasName: r.komunitas.name,
        canManage: mine.length === r.lines.length,
        myLines: mine.map((l) => ({ productName: l.productName, qty: l.qty, subtotal: Number(l.subtotal) }))
      };
    });
    return { items, total, page, pageSize };
  }

  async summary(user: AuthUser): Promise<MarketSummary> {
    const buyerIds = user.memberships.filter((m) => m.role === 'ANGGOTA').map((m) => m.membershipId);
    const pengurusKomunitas = user.memberships.filter((m) => m.role === 'PENGURUS').map((m) => m.komunitasId);
    const [activeOrders, owned, pendingToProcess] = await Promise.all([
      this.prisma.marketOrder.count({ where: { buyerMembershipId: { in: buyerIds }, status: { in: ['PENDING', 'CONFIRMED'] } } }),
      this.prisma.marketProduct.count({ where: { ownerMembershipId: { in: buyerIds } } }),
      pengurusKomunitas.length
        ? this.prisma.marketOrder.count({ where: { komunitasId: { in: pengurusKomunitas }, status: 'PENDING' } })
        : Promise.resolve(0)
    ]);
    return { activeOrders, ownsProducts: owned > 0, pendingToProcess };
  }

  // ===================== Bentuk keluaran =====================

  /** Nomor telepon mentah TIDAK pernah dikembalikan: pembeli menerima tautan narahubung komunitas; Pengurus menerima tautan pembeli. */
  private async view(row: OrderRow, role: 'BUYER' | 'PENGURUS', ownerView = false): Promise<MarketOrderDetail> {
    let lines: MarketOrderLineView[] = row.lines.map((l) => ({
      productId: l.productId,
      productName: l.productName,
      unit: l.unit,
      unitPrice: Number(l.unitPrice),
      qty: l.qty,
      subtotal: Number(l.subtotal)
    }));
    if (role === 'PENGURUS') {
      const products = await this.prisma.marketProduct.findMany({
        where: { id: { in: row.lines.map((l) => l.productId) } },
        select: { id: true, price: true, stock: true, status: true, ownerMembershipId: true }
      });
      const byId = new Map(products.map((p) => [p.id, p]));
      lines = lines.map((l) => {
        const p = byId.get(l.productId);
        return {
          ...l,
          priceChanged: !!p && Number(p.price) !== l.unitPrice,
          currentPrice: p ? Number(p.price) : null,
          ownProduct: !!p && p.ownerMembershipId === row.buyerMembershipId,
          currentStock: p ? p.stock : null,
          currentStatus: p ? p.status : null
        };
      });
    }
    const detail: MarketOrderDetail = {
      id: row.id,
      orderNumber: row.orderNumber,
      status: row.status,
      viewerRole: role,
      note: row.note,
      statusReason: row.statusReason,
      cancelledBy: row.cancelledBy === 'BUYER' || row.cancelledBy === 'PENGURUS' ? row.cancelledBy : null,
      totalAmount: Number(row.totalAmount),
      createdAt: row.createdAt.toISOString(),
      confirmedAt: row.confirmedAt?.toISOString() ?? null,
      completedAt: row.completedAt?.toISOString() ?? null,
      rejectedAt: row.rejectedAt?.toISOString() ?? null,
      cancelledAt: row.cancelledAt?.toISOString() ?? null,
      komunitas: row.komunitas,
      lines,
      ...(ownerView ? { viewerIsProductOwner: true } : {})
    };
    if (role === 'PENGURUS') {
      detail.buyer = { name: row.buyerName, waUrl: waUrl(row.buyerMembership.user.phone) };
    } else {
      // Pasca-commit: gagal membaca narahubung tidak boleh membuat pesanan yang sudah tersimpan terlihat gagal (500); tombol WA disembunyikan.
      try {
        const contact = await this.komunitas.getNarahubung(row.komunitasId);
        detail.contact = { name: contact.name, waUrl: waUrl(contact.phone) };
      } catch (err) {
        this.logger.error(`Gagal membaca narahubung komunitas untuk pesanan ${row.orderNumber}: ${(err as Error).message}`);
        detail.contact = { name: null, waUrl: null };
      }
    }
    return detail;
  }

  // ===================== Notifikasi (setelah commit; teks tanpa nomor telepon dan tanpa alasan bebas) =====================

  private async safeNotify(userId: string, title: string, body: string, order: OrderRow, status: MarketOrderStatus) {
    try {
      await this.notifications.notify(userId, NotificationType.ORDER, title, body, {
        orderId: order.id,
        orderNumber: order.orderNumber,
        status,
        komunitasId: order.komunitasId
      });
    } catch (err) {
      this.logger.error(`Gagal mengirim notifikasi pesanan ${order.orderNumber}: ${(err as Error).message}`);
    }
  }

  /** Pengurus aktif komunitas untuk notifikasi. Dipanggil setelah commit: kegagalan hanya dicatat (pesanan sudah tersimpan), notifikasi dilewati. */
  private async activePengurus(komunitasId: string): Promise<{ userId: string }[]> {
    try {
      return await this.prisma.komunitasMembership.findMany({
        where: { komunitasId, role: 'PENGURUS', status: 'ACTIVE' },
        select: { userId: true }
      });
    } catch (err) {
      this.logger.error(`Gagal mencari Pengurus komunitas ${komunitasId} untuk notifikasi: ${(err as Error).message}`);
      return [];
    }
  }

  private async notifyPengurus(komunitasId: string, order: OrderRow, excludeUserId?: string) {
    const pengurus = await this.activePengurus(komunitasId);
    for (const p of pengurus) {
      if (excludeUserId && p.userId === excludeUserId) continue;
      await this.safeNotify(
        p.userId,
        'Pesanan baru',
        `Pesanan ${order.orderNumber} dari ${order.buyerName} menunggu konfirmasi.`,
        order,
        'PENDING'
      );
    }
  }

  private async notifyStatus(order: OrderRow, to: MarketOrderStatus, cancelledBy: 'BUYER' | 'PENGURUS') {
    if (to === 'CANCELLED' && cancelledBy === 'BUYER') return this.notifyPengurusCancelled(order);
    const copy: Record<string, [string, string]> = {
      CONFIRMED: [
        'Pesanan dikonfirmasi',
        `Pesanan ${order.orderNumber} dikonfirmasi. Hubungi narahubung komunitas untuk pembayaran dan pengambilan.`
      ],
      REJECTED: ['Pesanan ditolak', `Pesanan ${order.orderNumber} ditolak oleh Petugas.`],
      COMPLETED: ['Pesanan selesai', `Pesanan ${order.orderNumber} sudah selesai.`],
      CANCELLED: ['Pesanan dibatalkan', `Pesanan ${order.orderNumber} dibatalkan oleh Petugas.`]
    };
    const [title, body] = copy[to];
    await this.safeNotify(order.buyerMembership.userId, title, body, order, to);
  }

  /**
   * UI04: pemilik produk anggota (ownerMembershipId) diberi tahu status pesanan atas produknya. Hanya nama produk dan nomor pesanan
   * (tanpa nama/nomor pembeli); pemilik tidak bisa membuka pesanan, jadi metadata `productOwner` mengarahkan FE ke Produk Saya.
   * Pemilik yang sekaligus pembeli tidak diberi tahu dua kali.
   */
  private async notifyProductOwners(order: OrderRow, status: MarketOrderStatus, excludeUserId?: string) {
    const verb: Record<string, string> = {
      PENDING: 'dipesan',
      CONFIRMED: 'dikonfirmasi Petugas',
      COMPLETED: 'selesai',
      REJECTED: 'ditolak Petugas',
      CANCELLED: 'dibatalkan'
    };
    let owners: { userId: string; names: string[] }[] = [];
    try {
      const products = await this.prisma.marketProduct.findMany({
        where: { id: { in: order.lines.map((l) => l.productId) }, ownerMembershipId: { not: null } },
        select: { name: true, ownerMembership: { select: { userId: true } } }
      });
      const byUser = new Map<string, string[]>();
      for (const p of products) {
        const userId = p.ownerMembership?.userId;
        if (!userId || userId === order.buyerMembership.userId || userId === excludeUserId) continue;
        byUser.set(userId, [...(byUser.get(userId) ?? []), p.name]);
      }
      owners = [...byUser].map(([userId, names]) => ({ userId, names }));
    } catch (err) {
      this.logger.error(`Gagal mencari pemilik produk pesanan ${order.orderNumber}: ${(err as Error).message}`);
    }
    for (const o of owners) {
      try {
        await this.notifications.notify(
          o.userId,
          NotificationType.ORDER,
          'Produk Anda di Pasar',
          `Produk Anda ${o.names.map((n) => `"${n}"`).join(', ')} pada pesanan ${order.orderNumber} ${verb[status] ?? 'berubah status'}.`,
          { orderNumber: order.orderNumber, status, komunitasId: order.komunitasId, productOwner: true }
        );
      } catch (err) {
        this.logger.error(`Gagal mengirim notifikasi pemilik produk ${order.orderNumber}: ${(err as Error).message}`);
      }
    }
  }

  private async notifyPengurusCancelled(order: OrderRow) {
    const pengurus = await this.activePengurus(order.komunitasId);
    for (const p of pengurus)
      await this.safeNotify(
        p.userId,
        'Pesanan dibatalkan pembeli',
        `Pesanan ${order.orderNumber} dibatalkan oleh pembeli.`,
        order,
        'CANCELLED'
      );
  }
}

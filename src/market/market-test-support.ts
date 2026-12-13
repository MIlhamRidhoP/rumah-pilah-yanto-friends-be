/**
 * Dukungan tes Pasar. HANYA di rumahpilah_test (penjaga nama ada di savings/test-support). Notifikasi dan narahubung dipalsukan:
 * nomor narahubung sengaja berbentuk mentah agar tes kebocoran bisa mencarinya di semua keluaran.
 */
import { authUser, cleanupFixtures, createTestPrisma, fakeConfig, makeKomunitas, makeMembership, makeUser } from '../savings/test-support';
import { MediaService } from '../media/media.service';
import type { PrismaService } from '../prisma/prisma.service';
import { MarketOrdersService } from './market-orders.service';
import { MarketProductsService } from './market-products.service';

export { authUser, cleanupFixtures, createTestPrisma, makeMembership, makeUser };
export { testDatabaseUrl } from '../savings/test-support';

export const CONTACT_RAW_PHONE = '0812-0000-1111';
export const OWN_MEDIA = 'http://localhost:3333/uploads/market-products/1700-abc-foto.png';

export interface Notice {
  userId: string;
  type: string;
  title: string;
  body: string;
  metadata?: Record<string, unknown>;
}

const trackedKomunitas: string[] = [];

export async function marketKomunitas(prisma: PrismaService) {
  const k = await makeKomunitas(prisma);
  trackedKomunitas.push(k.id);
  return k;
}

export function buildMarket(prisma: PrismaService) {
  const notices: Notice[] = [];
  const notifications = {
    notify: async (userId: string, type: string, title: string, body: string, metadata?: Record<string, unknown>) => {
      notices.push({ userId, type, title, body, metadata });
    }
  };
  const komunitas = { getNarahubung: async () => ({ name: 'Narahubung Uji', phone: CONTACT_RAW_PHONE }) };
  const media = new MediaService({ save: async () => ({ url: '', key: '' }) }, fakeConfig({ APP_PUBLIC_URL: 'http://localhost:3333' }));
  return {
    products: new MarketProductsService(prisma, media, notifications as never),
    orders: new MarketOrdersService(prisma, notifications as never, komunitas as never),
    notices
  };
}

/** Menghapus baris Pasar milik komunitas uji (urut dari yang bergantung), lalu fixture umum. */
export async function cleanupMarket(prisma: PrismaService): Promise<void> {
  const ids = trackedKomunitas.splice(0);
  await prisma.marketOrder.deleteMany({ where: { komunitasId: { in: ids } } });
  await prisma.marketProduct.deleteMany({ where: { komunitasId: { in: ids } } });
  await prisma.marketOrderCounter.deleteMany({ where: { komunitasId: { in: ids } } });
  await cleanupFixtures(prisma);
}

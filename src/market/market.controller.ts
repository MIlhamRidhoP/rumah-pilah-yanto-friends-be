import { Body, Controller, Get, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import type { AuthUser } from '@green-community/types';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { PerluStaf, PerluStafGuard } from '../common/guards/perlu-staf.guard';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { ChangeOrderStatusDto, CreateDirectOrderDto, CreateOrderDto } from './dto/order.dto';
import { AdjustStockDto, CreateProductDto, CreateProductFromProcessingDto, UpdateProductDto } from './dto/product.dto';
import {
  ManageOrdersQueryDto,
  ManageProductsQueryDto,
  MyOrdersQueryDto,
  OrdersSummaryQueryDto,
  ProductListQueryDto
} from './dto/queries.dto';
import { MarketOrdersService } from './market-orders.service';
import { MarketProductsService } from './market-products.service';
import { MARKET_WRITE_THROTTLE_LIMIT, MARKET_WRITE_THROTTLE_TTL_MS } from './market-throttle';

/** Batas tulis Pasar ditulis eksplisit per rute: opsi bawaan `ThrottlerModule` global bisa milik modul lain (lihat knowledge-public.controller). */
const BATAS_TULIS_PASAR = { default: { limit: MARKET_WRITE_THROTTLE_LIMIT, ttl: MARKET_WRITE_THROTTLE_TTL_MS } };

/**
 * Pasar. Semua rute butuh login; hak diperiksa di service dari keanggotaan AKTIF pengguna (admin global tidak diloloskan).
 * Rute statis (`orders/mine`, `me/*`) ditulis sebelum rute berparameter agar tidak tertangkap sebagai `:id`.
 */
@UseGuards(JwtAuthGuard)
@Controller('market')
export class MarketController {
  constructor(
    private readonly products: MarketProductsService,
    private readonly orders: MarketOrdersService
  ) {}

  // ----- Anggota -----

  @Get('komunitas/:komunitasId/products')
  listProducts(@Param('komunitasId') komunitasId: string, @Query() query: ProductListQueryDto, @CurrentUser() user: AuthUser) {
    return this.products.listForMember(user, komunitasId, query);
  }

  /** Periksa produk berdasarkan ID (`?ids=a,b,c`, maks 20) untuk keranjang. Ditulis sebelum rute berparameter lain. */
  @Get('komunitas/:komunitasId/products/lookup')
  lookupProducts(@Param('komunitasId') komunitasId: string, @Query('ids') ids: string | undefined, @CurrentUser() user: AuthUser) {
    return this.products.lookupForMember(user, komunitasId, typeof ids === 'string' ? ids.split(',').map((s) => s.trim()) : []);
  }

  @Get('products/:id')
  getProduct(@Param('id') id: string, @CurrentUser() user: AuthUser) {
    return this.products.findForMember(user, id);
  }

  @UseGuards(ThrottlerGuard)
  @Throttle(BATAS_TULIS_PASAR)
  @Post('komunitas/:komunitasId/orders')
  createOrder(@Param('komunitasId') komunitasId: string, @Body() dto: CreateOrderDto, @CurrentUser() user: AuthUser) {
    return this.orders.create(user, komunitasId, dto);
  }

  @Get('orders/mine')
  myOrders(@Query() query: MyOrdersQueryDto, @CurrentUser() user: AuthUser) {
    return this.orders.listMine(user, query);
  }

  @Get('orders/:id')
  getOrder(@Param('id') id: string, @Query('asRole') asRole: string | undefined, @CurrentUser() user: AuthUser) {
    const preferred = asRole === 'BUYER' || asRole === 'PENGURUS' ? asRole : undefined;
    return this.orders.getDetail(user, id, preferred);
  }

  @UseGuards(ThrottlerGuard)
  @Throttle(BATAS_TULIS_PASAR)
  @Patch('orders/:id/status')
  changeStatus(@Param('id') id: string, @Body() dto: ChangeOrderStatusDto, @CurrentUser() user: AuthUser) {
    return this.orders.changeStatus(user, id, dto);
  }

  @Get('me/summary')
  summary(@CurrentUser() user: AuthUser) {
    return this.orders.summary(user);
  }

  /** Pesanan atas produk milik saya (pemilik produk anggota), lintas komunitas. Ditulis sebelum rute berparameter. */
  @Get('me/owner-orders')
  ownerOrders(@Query() query: ManageOrdersQueryDto, @CurrentUser() user: AuthUser) {
    return this.orders.listOwnerOrders(user, query);
  }

  @Get('me/products')
  myProducts(@CurrentUser() user: AuthUser) {
    return this.products.mine(user);
  }

  // ----- Pengurus komunitas -----

  @Get('komunitas/:komunitasId/manage/products')
  manageProducts(@Param('komunitasId') komunitasId: string, @Query() query: ManageProductsQueryDto, @CurrentUser() user: AuthUser) {
    return this.products.manageList(user, komunitasId, query);
  }

  @Get('komunitas/:komunitasId/manage/products/:id')
  manageProduct(@Param('komunitasId') komunitasId: string, @Param('id') id: string, @CurrentUser() user: AuthUser) {
    return this.products.manageOne(user, komunitasId, id);
  }

  @UseGuards(PerluStafGuard)
  @PerluStaf({ roles: ['PENGURUS'], admin: false, pesan: 'Hanya Pengurus komunitas ini yang dapat mengelola Pasar' })
  @Post('komunitas/:komunitasId/manage/products')
  createProduct(@Param('komunitasId') komunitasId: string, @Body() dto: CreateProductDto, @CurrentUser() user: AuthUser) {
    return this.products.create(user, komunitasId, dto);
  }

  // Pengurus tahap 7: jadikan beberapa catatan olahan (jenis sama) satu produk. Ditulis sebelum rute `:id` agar tidak tertangkap sebagai id.
  @UseGuards(PerluStafGuard)
  @PerluStaf({ roles: ['PENGURUS'], admin: false, pesan: 'Hanya Pengurus komunitas ini yang dapat mengelola Pasar' })
  @Post('komunitas/:komunitasId/manage/products/from-processing')
  createProductFromProcessing(
    @Param('komunitasId') komunitasId: string,
    @Body() dto: CreateProductFromProcessingDto,
    @CurrentUser() user: AuthUser
  ) {
    return this.products.createFromProcessing(user, komunitasId, dto);
  }

  @UseGuards(PerluStafGuard)
  @PerluStaf({ roles: ['PENGURUS'], admin: false, pesan: 'Hanya Pengurus komunitas ini yang dapat mengelola Pasar' })
  @Patch('komunitas/:komunitasId/manage/products/:id')
  updateProduct(
    @Param('komunitasId') komunitasId: string,
    @Param('id') id: string,
    @Body() dto: UpdateProductDto,
    @CurrentUser() user: AuthUser
  ) {
    return this.products.update(user, komunitasId, id, dto);
  }

  @UseGuards(PerluStafGuard)
  @PerluStaf({ roles: ['PENGURUS'], admin: false, pesan: 'Hanya Pengurus komunitas ini yang dapat mengelola Pasar' })
  @Post('komunitas/:komunitasId/manage/products/:id/stock')
  adjustStock(
    @Param('komunitasId') komunitasId: string,
    @Param('id') id: string,
    @Body() dto: AdjustStockDto,
    @CurrentUser() user: AuthUser
  ) {
    return this.products.adjustStock(user, komunitasId, id, dto.delta);
  }

  @Get('komunitas/:komunitasId/manage/orders')
  manageOrders(@Param('komunitasId') komunitasId: string, @Query() query: ManageOrdersQueryDto, @CurrentUser() user: AuthUser) {
    return this.orders.manageList(user, komunitasId, query);
  }

  /** Ringkasan bulanan Pesanan untuk Pengurus. Ditulis sebelum rute berparameter lain di bawah `manage/orders`. */
  @Get('komunitas/:komunitasId/manage/orders/summary')
  manageOrdersSummary(@Param('komunitasId') komunitasId: string, @Query() query: OrdersSummaryQueryDto, @CurrentUser() user: AuthUser) {
    return this.orders.manageSummary(user, komunitasId, query.month);
  }

  /** PDF Ilham 4.1 (F2): Pengurus (atau admin global) mencatat pesanan langsung atas nama anggota aktif komunitas ini. */
  @UseGuards(ThrottlerGuard)
  @Throttle(BATAS_TULIS_PASAR)
  @UseGuards(PerluStafGuard)
  @PerluStaf({ roles: ['PENGURUS'], admin: true, pesan: 'Hanya Pengurus komunitas ini atau Admin yang dapat mencatat pesanan langsung' })
  @Post('komunitas/:komunitasId/manage/orders')
  createDirectOrder(@Param('komunitasId') komunitasId: string, @Body() dto: CreateDirectOrderDto, @CurrentUser() user: AuthUser) {
    return this.orders.createDirect(user, komunitasId, dto);
  }
}

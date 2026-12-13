-- CreateEnum
CREATE TYPE "MarketProductStatus" AS ENUM ('DRAFT', 'ACTIVE', 'INACTIVE');

-- CreateEnum
CREATE TYPE "MarketProductCategory" AS ENUM ('OLAHAN', 'PILAHAN');

-- CreateEnum
CREATE TYPE "MarketOwnerType" AS ENUM ('KOMUNITAS', 'ANGGOTA');

-- CreateEnum
CREATE TYPE "MarketOrderStatus" AS ENUM ('PENDING', 'CONFIRMED', 'COMPLETED', 'REJECTED', 'CANCELLED');

-- AlterEnum
ALTER TYPE "NotificationType" ADD VALUE 'ORDER';

-- CreateTable
CREATE TABLE "market_products" (
    "id" TEXT NOT NULL,
    "komunitasId" TEXT NOT NULL,
    "ownerType" "MarketOwnerType" NOT NULL DEFAULT 'KOMUNITAS',
    "ownerMembershipId" TEXT,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "category" "MarketProductCategory" NOT NULL DEFAULT 'OLAHAN',
    "unit" TEXT NOT NULL,
    "price" DECIMAL(12,2) NOT NULL,
    "stock" INTEGER NOT NULL DEFAULT 0,
    "photoUrl" TEXT,
    "status" "MarketProductStatus" NOT NULL DEFAULT 'DRAFT',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "market_products_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "market_orders" (
    "id" TEXT NOT NULL,
    "komunitasId" TEXT NOT NULL,
    "orderNumber" TEXT NOT NULL,
    "buyerMembershipId" TEXT NOT NULL,
    "buyerName" TEXT NOT NULL,
    "status" "MarketOrderStatus" NOT NULL DEFAULT 'PENDING',
    "note" TEXT,
    "statusReason" TEXT,
    "cancelledBy" TEXT,
    "idempotencyKey" TEXT NOT NULL,
    "totalAmount" DECIMAL(14,2) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "confirmedAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "rejectedAt" TIMESTAMP(3),
    "cancelledAt" TIMESTAMP(3),

    CONSTRAINT "market_orders_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "market_order_lines" (
    "id" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "productName" TEXT NOT NULL,
    "unit" TEXT NOT NULL,
    "unitPrice" DECIMAL(12,2) NOT NULL,
    "qty" INTEGER NOT NULL,
    "subtotal" DECIMAL(14,2) NOT NULL,

    CONSTRAINT "market_order_lines_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "market_order_counters" (
    "komunitasId" TEXT NOT NULL,
    "period" TEXT NOT NULL,
    "lastSeq" INTEGER NOT NULL,

    CONSTRAINT "market_order_counters_pkey" PRIMARY KEY ("komunitasId","period")
);

-- CreateIndex
CREATE INDEX "market_products_komunitasId_status_idx" ON "market_products"("komunitasId", "status");

-- CreateIndex
CREATE INDEX "market_products_ownerMembershipId_idx" ON "market_products"("ownerMembershipId");

-- CreateIndex
CREATE INDEX "market_orders_komunitasId_status_createdAt_idx" ON "market_orders"("komunitasId", "status", "createdAt");

-- CreateIndex
CREATE INDEX "market_orders_buyerMembershipId_createdAt_idx" ON "market_orders"("buyerMembershipId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "market_orders_komunitasId_orderNumber_key" ON "market_orders"("komunitasId", "orderNumber");

-- CreateIndex
CREATE UNIQUE INDEX "market_orders_buyerMembershipId_idempotencyKey_key" ON "market_orders"("buyerMembershipId", "idempotencyKey");

-- CreateIndex
CREATE INDEX "market_order_lines_productId_idx" ON "market_order_lines"("productId");

-- CreateIndex
CREATE UNIQUE INDEX "market_order_lines_orderId_productId_key" ON "market_order_lines"("orderId", "productId");

-- AddForeignKey
ALTER TABLE "market_products" ADD CONSTRAINT "market_products_komunitasId_fkey" FOREIGN KEY ("komunitasId") REFERENCES "komunitas"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "market_products" ADD CONSTRAINT "market_products_ownerMembershipId_fkey" FOREIGN KEY ("ownerMembershipId") REFERENCES "komunitas_memberships"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "market_orders" ADD CONSTRAINT "market_orders_komunitasId_fkey" FOREIGN KEY ("komunitasId") REFERENCES "komunitas"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "market_orders" ADD CONSTRAINT "market_orders_buyerMembershipId_fkey" FOREIGN KEY ("buyerMembershipId") REFERENCES "komunitas_memberships"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "market_order_lines" ADD CONSTRAINT "market_order_lines_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "market_orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "market_order_lines" ADD CONSTRAINT "market_order_lines_productId_fkey" FOREIGN KEY ("productId") REFERENCES "market_products"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Jaring pengaman integritas (dijaga juga di service): stok tidak pernah negatif, harga dan jumlah selalu positif.
ALTER TABLE "market_products" ADD CONSTRAINT "market_products_stock_nonneg" CHECK ("stock" >= 0);
ALTER TABLE "market_products" ADD CONSTRAINT "market_products_price_positive" CHECK ("price" > 0);
ALTER TABLE "market_order_lines" ADD CONSTRAINT "market_order_lines_qty_positive" CHECK ("qty" > 0);
ALTER TABLE "market_order_lines" ADD CONSTRAINT "market_order_lines_price_nonneg" CHECK ("unitPrice" >= 0);
ALTER TABLE "market_orders" ADD CONSTRAINT "market_orders_total_nonneg" CHECK ("totalAmount" >= 0);

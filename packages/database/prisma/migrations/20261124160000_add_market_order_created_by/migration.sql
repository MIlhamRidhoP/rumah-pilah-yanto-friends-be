-- Additive: mencatat pelaku (Pengurus/admin) pada pesanan Pasar yang dicatat langsung (PDF Ilham 4.1).
ALTER TABLE "market_orders"
  ADD COLUMN "createdByMembershipId" TEXT,
  ADD COLUMN "createdByUserId" TEXT;

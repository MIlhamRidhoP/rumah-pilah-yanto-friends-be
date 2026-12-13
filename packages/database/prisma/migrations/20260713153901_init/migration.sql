-- CreateEnum
CREATE TYPE "GlobalRole" AS ENUM ('SUPER_ADMIN', 'REGIONAL_ADMIN');

-- CreateEnum
CREATE TYPE "KomunitasRole" AS ENUM ('PENGURUS', 'PETUGAS', 'ANGGOTA');

-- CreateEnum
CREATE TYPE "MembershipStatus" AS ENUM ('ACTIVE', 'INACTIVE');

-- CreateEnum
CREATE TYPE "UserStatus" AS ENUM ('ACTIVE', 'INACTIVE', 'SUSPENDED');

-- CreateEnum
CREATE TYPE "VerificationStatus" AS ENUM ('PENDING', 'REVIEW', 'APPROVED', 'REJECTED');

-- CreateEnum
CREATE TYPE "WasteFacility" AS ENUM ('CAMPUR', 'INSENERATOR', 'PLASTIK', 'ORGANIK', 'METAL', 'KERTAS', 'KACA', 'LAIN_LAIN', 'BIJIH_PLASTIK');

-- CreateEnum
CREATE TYPE "WasteCatalogCategory" AS ENUM ('PLASTIK', 'KERTAS', 'LOGAM', 'SENG_KAWAT', 'KACA', 'LAIN');

-- CreateEnum
CREATE TYPE "UnitOfMeasure" AS ENUM ('KG', 'PCS');

-- CreateEnum
CREATE TYPE "CatalogItemStatus" AS ENUM ('ACTIVE', 'PENDING', 'ARCHIVED');

-- CreateEnum
CREATE TYPE "TransactionStatus" AS ENUM ('DRAFT', 'SUBMITTED', 'VERIFIED', 'REJECTED');

-- CreateEnum
CREATE TYPE "LineDirection" AS ENUM ('INPUT', 'OUTPUT');

-- CreateEnum
CREATE TYPE "PointsLedgerType" AS ENUM ('EARN', 'REDEEM', 'ADJUST');

-- CreateEnum
CREATE TYPE "RewardCategory" AS ENUM ('VOUCHER', 'SEMBAKO', 'DONASI', 'EVENT', 'PULSA');

-- CreateEnum
CREATE TYPE "RedemptionStatus" AS ENUM ('PENDING', 'FULFILLED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "CommunityLinkStatus" AS ENUM ('PENDING', 'CONNECTED');

-- CreateEnum
CREATE TYPE "ModerationTargetType" AS ENUM ('POST', 'COMMENT', 'RATING');

-- CreateEnum
CREATE TYPE "ModerationStatus" AS ENUM ('PENDING', 'APPROVED', 'REMOVED');

-- CreateEnum
CREATE TYPE "DlhChangeType" AS ENUM ('NEW', 'UPDATED', 'REMOVED');

-- CreateEnum
CREATE TYPE "DlhChangeStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED');

-- CreateEnum
CREATE TYPE "NotificationType" AS ENUM ('TRANSACTION', 'POINTS', 'VERIFICATION', 'MODERATION', 'DLH_SYNC', 'EVENT', 'SYSTEM');

-- CreateTable
CREATE TABLE "users" (
    "id" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "phone" TEXT,
    "passwordHash" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "avatarUrl" TEXT,
    "status" "UserStatus" NOT NULL DEFAULT 'ACTIVE',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "users_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "global_role_assignments" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "role" "GlobalRole" NOT NULL,
    "regionScope" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "global_role_assignments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "komunitas" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "kecamatan" TEXT NOT NULL,
    "kelurahan" TEXT NOT NULL,
    "address" TEXT NOT NULL,
    "lat" DOUBLE PRECISION,
    "lng" DOUBLE PRECISION,
    "facilities" "WasteFacility"[],
    "verificationStatus" "VerificationStatus" NOT NULL DEFAULT 'PENDING',
    "documents" JSONB,
    "contactName" TEXT,
    "contactPhone" TEXT,
    "verifiedAt" TIMESTAMP(3),
    "verifiedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "komunitas_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "komunitas_memberships" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "komunitasId" TEXT NOT NULL,
    "role" "KomunitasRole" NOT NULL,
    "status" "MembershipStatus" NOT NULL DEFAULT 'ACTIVE',
    "memberCode" TEXT,
    "rtRw" TEXT,
    "joinedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "komunitas_memberships_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "community_links" (
    "id" TEXT NOT NULL,
    "komunitasId" TEXT NOT NULL,
    "linkedKomunitasId" TEXT NOT NULL,
    "status" "CommunityLinkStatus" NOT NULL DEFAULT 'PENDING',
    "specialization" TEXT,
    "distanceKm" DOUBLE PRECISION,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "community_links_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "waste_catalog_items" (
    "id" TEXT NOT NULL,
    "sku" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "category" "WasteCatalogCategory" NOT NULL,
    "uom" "UnitOfMeasure" NOT NULL,
    "exampleHints" TEXT,
    "currentPrice" DECIMAL(12,2),
    "status" "CatalogItemStatus" NOT NULL DEFAULT 'ACTIVE',
    "priceTiers" JSONB,
    "sourceRef" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "waste_catalog_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "waste_catalog_price_history" (
    "id" TEXT NOT NULL,
    "itemId" TEXT NOT NULL,
    "price" DECIMAL(12,2) NOT NULL,
    "effectiveDate" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "changedById" TEXT,

    CONSTRAINT "waste_catalog_price_history_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "waste_transactions" (
    "id" TEXT NOT NULL,
    "komunitasId" TEXT NOT NULL,
    "petugasMembershipId" TEXT NOT NULL,
    "anggotaMembershipId" TEXT,
    "wasteType" "WasteFacility" NOT NULL,
    "status" "TransactionStatus" NOT NULL DEFAULT 'SUBMITTED',
    "notes" TEXT,
    "photoUrl" TEXT,
    "totalWeightKg" DECIMAL(12,2) NOT NULL,
    "totalValue" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "metadata" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "waste_transactions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "waste_transaction_lines" (
    "id" TEXT NOT NULL,
    "transactionId" TEXT NOT NULL,
    "catalogItemId" TEXT,
    "material" TEXT NOT NULL,
    "direction" "LineDirection" NOT NULL DEFAULT 'OUTPUT',
    "qty" DECIMAL(12,3) NOT NULL,
    "uom" "UnitOfMeasure" NOT NULL,
    "unitPrice" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "subtotal" DECIMAL(12,2) NOT NULL DEFAULT 0,

    CONSTRAINT "waste_transaction_lines_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "points_ledger_entries" (
    "id" TEXT NOT NULL,
    "membershipId" TEXT NOT NULL,
    "transactionId" TEXT,
    "redemptionId" TEXT,
    "type" "PointsLedgerType" NOT NULL,
    "points" INTEGER NOT NULL,
    "balanceAfter" INTEGER NOT NULL,
    "description" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "points_ledger_entries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "reward_catalog_items" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "category" "RewardCategory" NOT NULL,
    "costPoints" INTEGER NOT NULL,
    "stock" INTEGER,
    "imageUrl" TEXT,
    "provider" TEXT,
    "expiresAt" TIMESTAMP(3),
    "isFeatured" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "reward_catalog_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "reward_redemptions" (
    "id" TEXT NOT NULL,
    "membershipId" TEXT NOT NULL,
    "rewardId" TEXT NOT NULL,
    "pointsSpent" INTEGER NOT NULL,
    "status" "RedemptionStatus" NOT NULL DEFAULT 'PENDING',
    "redeemedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "fulfilledAt" TIMESTAMP(3),

    CONSTRAINT "reward_redemptions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "community_posts" (
    "id" TEXT NOT NULL,
    "komunitasId" TEXT,
    "authorId" TEXT NOT NULL,
    "content" TEXT NOT NULL,
    "mediaUrls" TEXT[],
    "likeCount" INTEGER NOT NULL DEFAULT 0,
    "status" "ModerationStatus" NOT NULL DEFAULT 'APPROVED',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "community_posts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "post_comments" (
    "id" TEXT NOT NULL,
    "postId" TEXT NOT NULL,
    "authorId" TEXT NOT NULL,
    "content" TEXT NOT NULL,
    "status" "ModerationStatus" NOT NULL DEFAULT 'APPROVED',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "post_comments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "komunitas_ratings" (
    "id" TEXT NOT NULL,
    "komunitasId" TEXT NOT NULL,
    "authorId" TEXT NOT NULL,
    "score" INTEGER NOT NULL,
    "comment" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "komunitas_ratings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "moderation_queue_items" (
    "id" TEXT NOT NULL,
    "targetType" "ModerationTargetType" NOT NULL,
    "targetId" TEXT NOT NULL,
    "reportReason" TEXT NOT NULL,
    "reportedById" TEXT,
    "status" "ModerationStatus" NOT NULL DEFAULT 'PENDING',
    "reviewedById" TEXT,
    "reviewedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "moderation_queue_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "knowledge_articles" (
    "id" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "coverImageUrl" TEXT,
    "tags" TEXT[],
    "isPublished" BOOLEAN NOT NULL DEFAULT false,
    "publishedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "knowledge_articles_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "events" (
    "id" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "location" TEXT,
    "startsAt" TIMESTAMP(3) NOT NULL,
    "endsAt" TIMESTAMP(3),
    "pointsReward" INTEGER NOT NULL DEFAULT 0,
    "capacity" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "event_participants" (
    "id" TEXT NOT NULL,
    "eventId" TEXT NOT NULL,
    "membershipId" TEXT NOT NULL,
    "registeredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "event_participants_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "dlh_sync_logs" (
    "id" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "tpsSynced" INTEGER NOT NULL DEFAULT 0,
    "durationMs" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "dlh_sync_logs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "dlh_pending_changes" (
    "id" TEXT NOT NULL,
    "changeType" "DlhChangeType" NOT NULL,
    "externalTpsId" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "komunitasId" TEXT,
    "status" "DlhChangeStatus" NOT NULL DEFAULT 'PENDING',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolvedAt" TIMESTAMP(3),

    CONSTRAINT "dlh_pending_changes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "notifications" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "type" "NotificationType" NOT NULL,
    "title" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "isRead" BOOLEAN NOT NULL DEFAULT false,
    "metadata" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "notifications_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "audit_logs" (
    "id" TEXT NOT NULL,
    "actorId" TEXT,
    "action" TEXT NOT NULL,
    "entityType" TEXT NOT NULL,
    "entityId" TEXT NOT NULL,
    "diff" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "audit_logs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "users_email_key" ON "users"("email");

-- CreateIndex
CREATE UNIQUE INDEX "users_phone_key" ON "users"("phone");

-- CreateIndex
CREATE UNIQUE INDEX "global_role_assignments_userId_role_key" ON "global_role_assignments"("userId", "role");

-- CreateIndex
CREATE UNIQUE INDEX "komunitas_slug_key" ON "komunitas"("slug");

-- CreateIndex
CREATE INDEX "komunitas_verificationStatus_idx" ON "komunitas"("verificationStatus");

-- CreateIndex
CREATE UNIQUE INDEX "komunitas_memberships_memberCode_key" ON "komunitas_memberships"("memberCode");

-- CreateIndex
CREATE INDEX "komunitas_memberships_komunitasId_role_idx" ON "komunitas_memberships"("komunitasId", "role");

-- CreateIndex
CREATE UNIQUE INDEX "komunitas_memberships_userId_komunitasId_role_key" ON "komunitas_memberships"("userId", "komunitasId", "role");

-- CreateIndex
CREATE UNIQUE INDEX "community_links_komunitasId_linkedKomunitasId_key" ON "community_links"("komunitasId", "linkedKomunitasId");

-- CreateIndex
CREATE UNIQUE INDEX "waste_catalog_items_sku_key" ON "waste_catalog_items"("sku");

-- CreateIndex
CREATE INDEX "waste_catalog_items_category_idx" ON "waste_catalog_items"("category");

-- CreateIndex
CREATE INDEX "waste_catalog_price_history_itemId_effectiveDate_idx" ON "waste_catalog_price_history"("itemId", "effectiveDate");

-- CreateIndex
CREATE INDEX "waste_transactions_komunitasId_wasteType_createdAt_idx" ON "waste_transactions"("komunitasId", "wasteType", "createdAt");

-- CreateIndex
CREATE INDEX "waste_transaction_lines_transactionId_idx" ON "waste_transaction_lines"("transactionId");

-- CreateIndex
CREATE INDEX "points_ledger_entries_membershipId_createdAt_idx" ON "points_ledger_entries"("membershipId", "createdAt");

-- CreateIndex
CREATE INDEX "community_posts_komunitasId_createdAt_idx" ON "community_posts"("komunitasId", "createdAt");

-- CreateIndex
CREATE INDEX "post_comments_postId_idx" ON "post_comments"("postId");

-- CreateIndex
CREATE INDEX "komunitas_ratings_komunitasId_idx" ON "komunitas_ratings"("komunitasId");

-- CreateIndex
CREATE INDEX "moderation_queue_items_status_idx" ON "moderation_queue_items"("status");

-- CreateIndex
CREATE UNIQUE INDEX "knowledge_articles_slug_key" ON "knowledge_articles"("slug");

-- CreateIndex
CREATE UNIQUE INDEX "event_participants_eventId_membershipId_key" ON "event_participants"("eventId", "membershipId");

-- CreateIndex
CREATE INDEX "notifications_userId_isRead_idx" ON "notifications"("userId", "isRead");

-- CreateIndex
CREATE INDEX "audit_logs_entityType_entityId_idx" ON "audit_logs"("entityType", "entityId");

-- AddForeignKey
ALTER TABLE "global_role_assignments" ADD CONSTRAINT "global_role_assignments_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "komunitas" ADD CONSTRAINT "komunitas_verifiedById_fkey" FOREIGN KEY ("verifiedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "komunitas_memberships" ADD CONSTRAINT "komunitas_memberships_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "komunitas_memberships" ADD CONSTRAINT "komunitas_memberships_komunitasId_fkey" FOREIGN KEY ("komunitasId") REFERENCES "komunitas"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "community_links" ADD CONSTRAINT "community_links_komunitasId_fkey" FOREIGN KEY ("komunitasId") REFERENCES "komunitas"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "community_links" ADD CONSTRAINT "community_links_linkedKomunitasId_fkey" FOREIGN KEY ("linkedKomunitasId") REFERENCES "komunitas"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "waste_catalog_price_history" ADD CONSTRAINT "waste_catalog_price_history_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "waste_catalog_items"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "waste_catalog_price_history" ADD CONSTRAINT "waste_catalog_price_history_changedById_fkey" FOREIGN KEY ("changedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "waste_transactions" ADD CONSTRAINT "waste_transactions_komunitasId_fkey" FOREIGN KEY ("komunitasId") REFERENCES "komunitas"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "waste_transactions" ADD CONSTRAINT "waste_transactions_petugasMembershipId_fkey" FOREIGN KEY ("petugasMembershipId") REFERENCES "komunitas_memberships"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "waste_transactions" ADD CONSTRAINT "waste_transactions_anggotaMembershipId_fkey" FOREIGN KEY ("anggotaMembershipId") REFERENCES "komunitas_memberships"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "waste_transaction_lines" ADD CONSTRAINT "waste_transaction_lines_transactionId_fkey" FOREIGN KEY ("transactionId") REFERENCES "waste_transactions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "waste_transaction_lines" ADD CONSTRAINT "waste_transaction_lines_catalogItemId_fkey" FOREIGN KEY ("catalogItemId") REFERENCES "waste_catalog_items"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "points_ledger_entries" ADD CONSTRAINT "points_ledger_entries_membershipId_fkey" FOREIGN KEY ("membershipId") REFERENCES "komunitas_memberships"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "points_ledger_entries" ADD CONSTRAINT "points_ledger_entries_transactionId_fkey" FOREIGN KEY ("transactionId") REFERENCES "waste_transactions"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "points_ledger_entries" ADD CONSTRAINT "points_ledger_entries_redemptionId_fkey" FOREIGN KEY ("redemptionId") REFERENCES "reward_redemptions"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "reward_redemptions" ADD CONSTRAINT "reward_redemptions_membershipId_fkey" FOREIGN KEY ("membershipId") REFERENCES "komunitas_memberships"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "reward_redemptions" ADD CONSTRAINT "reward_redemptions_rewardId_fkey" FOREIGN KEY ("rewardId") REFERENCES "reward_catalog_items"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "community_posts" ADD CONSTRAINT "community_posts_komunitasId_fkey" FOREIGN KEY ("komunitasId") REFERENCES "komunitas"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "community_posts" ADD CONSTRAINT "community_posts_authorId_fkey" FOREIGN KEY ("authorId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "post_comments" ADD CONSTRAINT "post_comments_postId_fkey" FOREIGN KEY ("postId") REFERENCES "community_posts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "post_comments" ADD CONSTRAINT "post_comments_authorId_fkey" FOREIGN KEY ("authorId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "komunitas_ratings" ADD CONSTRAINT "komunitas_ratings_komunitasId_fkey" FOREIGN KEY ("komunitasId") REFERENCES "komunitas"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "komunitas_ratings" ADD CONSTRAINT "komunitas_ratings_authorId_fkey" FOREIGN KEY ("authorId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "moderation_queue_items" ADD CONSTRAINT "moderation_queue_items_reviewedById_fkey" FOREIGN KEY ("reviewedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "event_participants" ADD CONSTRAINT "event_participants_eventId_fkey" FOREIGN KEY ("eventId") REFERENCES "events"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "event_participants" ADD CONSTRAINT "event_participants_membershipId_fkey" FOREIGN KEY ("membershipId") REFERENCES "komunitas_memberships"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dlh_pending_changes" ADD CONSTRAINT "dlh_pending_changes_komunitasId_fkey" FOREIGN KEY ("komunitasId") REFERENCES "komunitas"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;


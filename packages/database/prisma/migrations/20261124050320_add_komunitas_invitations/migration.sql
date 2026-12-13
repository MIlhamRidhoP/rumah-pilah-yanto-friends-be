-- CreateEnum
CREATE TYPE "KomunitasInvitationStatus" AS ENUM ('PENDING', 'ACCEPTED', 'DECLINED', 'CANCELLED', 'EXPIRED');

-- CreateTable
CREATE TABLE "komunitas_invitations" (
    "id" TEXT NOT NULL,
    "komunitasId" TEXT NOT NULL,
    "invitedById" TEXT,
    "userId" TEXT,
    "email" TEXT NOT NULL,
    "role" "KomunitasRole" NOT NULL,
    "rtRw" TEXT,
    "status" "KomunitasInvitationStatus" NOT NULL DEFAULT 'PENDING',
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "respondedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "komunitas_invitations_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "komunitas_invitations_komunitasId_status_idx" ON "komunitas_invitations"("komunitasId", "status");

-- CreateIndex
CREATE INDEX "komunitas_invitations_userId_status_idx" ON "komunitas_invitations"("userId", "status");

-- CreateIndex
CREATE INDEX "komunitas_invitations_email_status_idx" ON "komunitas_invitations"("email", "status");

-- AddForeignKey
ALTER TABLE "komunitas_invitations" ADD CONSTRAINT "komunitas_invitations_komunitasId_fkey" FOREIGN KEY ("komunitasId") REFERENCES "komunitas"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "komunitas_invitations" ADD CONSTRAINT "komunitas_invitations_invitedById_fkey" FOREIGN KEY ("invitedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "komunitas_invitations" ADD CONSTRAINT "komunitas_invitations_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

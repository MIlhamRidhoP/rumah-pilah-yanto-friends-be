-- CreateTable
CREATE TABLE "point_rules" (
    "id" TEXT NOT NULL DEFAULT 'default',
    "pointsPerKg" INTEGER NOT NULL DEFAULT 3,
    "keaktifanPoints" INTEGER NOT NULL DEFAULT 1,
    "eventPoints" INTEGER NOT NULL DEFAULT 1,
    "updatedById" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "point_rules_pkey" PRIMARY KEY ("id")
);

INSERT INTO "point_rules" ("id", "updatedAt") VALUES ('default', CURRENT_TIMESTAMP);

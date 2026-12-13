-- Keputusan tim No. 37: tandai peserta event yang memenuhi syarat untuk menerima poin event.
ALTER TABLE "event_participants" ADD COLUMN IF NOT EXISTS "qualifiedAt" TIMESTAMP(3);
ALTER TABLE "event_participants" ADD COLUMN IF NOT EXISTS "qualifiedById" TEXT;

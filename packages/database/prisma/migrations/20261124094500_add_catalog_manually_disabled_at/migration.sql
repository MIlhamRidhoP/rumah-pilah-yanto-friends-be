-- Keputusan tim No. 41: tandai item katalog yang dimatikan manual oleh pengurus agar tidak hidup kembali saat sinkronisasi fasilitas.
ALTER TABLE "waste_catalog_items" ADD COLUMN IF NOT EXISTS "manuallyDisabledAt" TIMESTAMP(3);

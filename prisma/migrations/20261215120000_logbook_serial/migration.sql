-- Número de serie del equipo (bitácora COFEPRIS).
ALTER TABLE "Machine" ADD COLUMN IF NOT EXISTS "serialNumber" TEXT;

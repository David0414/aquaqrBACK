-- Último cambio de calibración: valor anterior y fecha. Correr ANTES de publicar el servidor.
ALTER TABLE "Machine" ADD COLUMN IF NOT EXISTS "calibrationPreviousPulsesPerLiter" INTEGER;
ALTER TABLE "Machine" ADD COLUMN IF NOT EXISTS "calibrationUpdatedAt" TIMESTAMP(3);

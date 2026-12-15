-- IMPORTANTE: correr ANTES de publicar el servidor nuevo (Prisma lee la columna Machine.serialNumber en todas las consultas de máquinas).
-- Bitácora en PDF: número de serie del equipo.
ALTER TABLE "Machine" ADD COLUMN IF NOT EXISTS "serialNumber" TEXT;
UPDATE "Machine" SET "serialNumber" = 'B776/25RGAT1216' WHERE id = 'AQ-001';

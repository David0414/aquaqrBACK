-- IMPORTANTE: correr ANTES de publicar el servidor nuevo (agrega columnas a PartnerSettlementRule que el servidor lee).
-- Reembolso de agua y luz por lecturas de medidor.
ALTER TABLE "PartnerSettlementRule" ADD COLUMN IF NOT EXISTS "kwhRateCents" INTEGER;
ALTER TABLE "PartnerSettlementRule" ADD COLUMN IF NOT EXISTS "waterRateCents" INTEGER;
ALTER TABLE "PartnerSettlementRule" ADD COLUMN IF NOT EXISTS "waterUnit" TEXT NOT NULL DEFAULT 'M3';
ALTER TABLE "PartnerSettlementRule" ADD COLUMN IF NOT EXISTS "initialKwh" DOUBLE PRECISION;
ALTER TABLE "PartnerSettlementRule" ADD COLUMN IF NOT EXISTS "initialWater" DOUBLE PRECISION;

CREATE TABLE IF NOT EXISTS "MeterReading" (
  "id" TEXT NOT NULL,
  "machineId" TEXT NOT NULL,
  "meter" TEXT NOT NULL,
  "reading" DOUBLE PRECISION NOT NULL,
  "previousReading" DOUBLE PRECISION NOT NULL,
  "consumption" DOUBLE PRECISION NOT NULL,
  "unit" TEXT NOT NULL,
  "rateCents" INTEGER NOT NULL,
  "amountCents" INTEGER NOT NULL,
  "month" TEXT NOT NULL,
  "photo" JSONB,
  "isInitial" BOOLEAN NOT NULL DEFAULT false,
  "readAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "createdById" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "MeterReading_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "MeterReading_machineId_meter_readAt_idx" ON "MeterReading"("machineId", "meter", "readAt");
CREATE INDEX IF NOT EXISTS "MeterReading_machineId_month_idx" ON "MeterReading"("machineId", "month");
ALTER TABLE "MeterReading" ADD COLUMN IF NOT EXISTS "isInitial" BOOLEAN NOT NULL DEFAULT false;

-- Cortesías (despacho sin cobro y abono de saldo). Correr en Supabase ANTES de publicar el servidor.
ALTER TABLE "PartnerSettlementRule" ADD COLUMN IF NOT EXISTS "courtesyCostPerLiterCents" INTEGER;

CREATE TABLE IF NOT EXISTS "Courtesy" (
  "id" TEXT NOT NULL,
  "type" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'PENDING',
  "machineId" TEXT,
  "partnerId" TEXT,
  "grantedById" TEXT NOT NULL,
  "grantedByRole" TEXT NOT NULL,
  "grantedByName" TEXT,
  "costBearer" TEXT NOT NULL,
  "liters" DOUBLE PRECISION,
  "amountCents" INTEGER,
  "reason" TEXT NOT NULL,
  "customerName" TEXT,
  "customerPhone" TEXT,
  "customerUserId" TEXT,
  "customerEmail" TEXT,
  "dispenseId" TEXT,
  "expiresAt" TIMESTAMP(3),
  "usedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "Courtesy_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "Courtesy_dispenseId_key" ON "Courtesy"("dispenseId");
CREATE INDEX IF NOT EXISTS "Courtesy_machineId_createdAt_idx" ON "Courtesy"("machineId", "createdAt");
CREATE INDEX IF NOT EXISTS "Courtesy_partnerId_createdAt_idx" ON "Courtesy"("partnerId", "createdAt");
CREATE INDEX IF NOT EXISTS "Courtesy_grantedById_status_idx" ON "Courtesy"("grantedById", "status");

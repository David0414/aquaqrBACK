-- IMPORTANTE: correr ANTES de publicar el servidor nuevo (agrega la columna Dispense.promoFundedCents).
-- Cortes del socio: parte pagada con promoción en cada despacho, regla por máquina, cortes y resumen mensual.
ALTER TABLE "Dispense" ADD COLUMN IF NOT EXISTS "promoFundedCents" INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS "PartnerSettlementRule" (
  "machineId" TEXT NOT NULL,
  "type" TEXT NOT NULL DEFAULT 'TIERED_MONTHLY',
  "percent" DOUBLE PRECISION NOT NULL DEFAULT 20,
  "ivaPercent" DOUBLE PRECISION NOT NULL DEFAULT 16,
  "tiers" JSONB,
  "payDays" INTEGER NOT NULL DEFAULT 2,
  "monthlyDiffDays" INTEGER NOT NULL DEFAULT 5,
  "excludePromotionFunded" BOOLEAN NOT NULL DEFAULT true,
  "feePerGarrafonCents" INTEGER,
  "monthlyRentCents" INTEGER,
  "startDay" TEXT NOT NULL,
  "active" BOOLEAN NOT NULL DEFAULT true,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PartnerSettlementRule_pkey" PRIMARY KEY ("machineId")
);

CREATE TABLE IF NOT EXISTS "PartnerSettlement" (
  "id" TEXT NOT NULL,
  "kind" TEXT NOT NULL DEFAULT 'DAILY',
  "machineId" TEXT NOT NULL,
  "partnerId" TEXT,
  "day" TEXT NOT NULL,
  "month" TEXT,
  "dispenses" INTEGER NOT NULL DEFAULT 0,
  "liters" DOUBLE PRECISION NOT NULL DEFAULT 0,
  "countedLiters" DOUBLE PRECISION NOT NULL DEFAULT 0,
  "grossSalesCents" INTEGER NOT NULL DEFAULT 0,
  "promoExcludedCents" INTEGER NOT NULL DEFAULT 0,
  "salesCents" INTEGER NOT NULL DEFAULT 0,
  "shareCents" INTEGER NOT NULL DEFAULT 0,
  "ivaCents" INTEGER NOT NULL DEFAULT 0,
  "payableCents" INTEGER NOT NULL DEFAULT 0,
  "rule" JSONB,
  "detail" JSONB,
  "dueDay" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'PENDING',
  "paidAt" TIMESTAMP(3),
  "paidById" TEXT,
  "reference" TEXT,
  "receipt" JSONB,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PartnerSettlement_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "PartnerSettlement_machineId_day_kind_key" ON "PartnerSettlement"("machineId", "day", "kind");
CREATE INDEX IF NOT EXISTS "PartnerSettlement_partnerId_day_idx" ON "PartnerSettlement"("partnerId", "day");
CREATE INDEX IF NOT EXISTS "PartnerSettlement_status_dueDay_idx" ON "PartnerSettlement"("status", "dueDay");

CREATE TABLE IF NOT EXISTS "PartnerMonthlySummary" (
  "id" TEXT NOT NULL,
  "partnerId" TEXT NOT NULL,
  "month" TEXT NOT NULL,
  "totals" JSONB,
  "reimbursements" JSONB,
  "emailedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PartnerMonthlySummary_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "PartnerMonthlySummary_partnerId_month_key" ON "PartnerMonthlySummary"("partnerId", "month");

-- Regla de Luis (Lavandería y Tintorería El Sol, máquina AQ-001), contrato de comodato V11, cláusula CUARTA:
-- cortes diarios al 20% + IVA; al cierre, escala por garrafones del mes: hasta 300 -> 20%, 301-400 -> 22%, más de 400 -> 25%.
-- Ajusta startDay si la instalación cambia.
INSERT INTO "PartnerSettlementRule" ("machineId", "type", "percent", "ivaPercent", "tiers", "payDays", "monthlyDiffDays", "excludePromotionFunded", "startDay", "updatedAt")
VALUES ('AQ-001', 'TIERED_MONTHLY', 20, 16, '[{"upTo":300,"pct":20},{"upTo":400,"pct":22},{"pct":25}]', 2, 5, true, '2026-12-16', CURRENT_TIMESTAMP)
ON CONFLICT ("machineId") DO NOTHING;

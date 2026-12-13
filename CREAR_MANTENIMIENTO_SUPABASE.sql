CREATE TABLE IF NOT EXISTS public."MachineMaintenance" (
  "machineId" TEXT NOT NULL,
  "sanitizerUserId" TEXT,
  "sanitizationIntervalDays" INTEGER NOT NULL DEFAULT 7,
  "technicalIntervalDays" INTEGER NOT NULL DEFAULT 15,
  "labIntervalDays" INTEGER NOT NULL DEFAULT 30,
  "uvInstalledAt" TIMESTAMP(3),
  "alertCycleKey" TEXT,
  "alertLevelSent" INTEGER NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "MachineMaintenance_pkey" PRIMARY KEY ("machineId")
);
CREATE INDEX IF NOT EXISTS "MachineMaintenance_sanitizerUserId_idx" ON public."MachineMaintenance"("sanitizerUserId");

CREATE TABLE IF NOT EXISTS public."MaintenanceRecord" (
  "id" TEXT NOT NULL,
  "machineId" TEXT NOT NULL,
  "kind" TEXT NOT NULL,
  "performedById" TEXT,
  "performedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "data" JSONB,
  "photos" JSONB,
  "labResult" TEXT,
  "labReport" TEXT,
  "notes" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "MaintenanceRecord_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "MaintenanceRecord_machineId_kind_performedAt_idx" ON public."MaintenanceRecord"("machineId", "kind", "performedAt");

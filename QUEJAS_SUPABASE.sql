-- Quejas de clientes. Correr en Supabase ANTES de publicar el servidor.
CREATE TABLE IF NOT EXISTS "Complaint" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "machineId" TEXT NOT NULL,
  "dispenseId" TEXT,
  "reason" TEXT NOT NULL,
  "description" TEXT,
  "photo" TEXT,
  "contactPhone" TEXT,
  "whatsappConsent" BOOLEAN NOT NULL DEFAULT false,
  "status" TEXT NOT NULL DEFAULT 'RECEIVED',
  "resolution" TEXT,
  "resolvedById" TEXT,
  "resolvedByName" TEXT,
  "courtesyId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "Complaint_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "Complaint_userId_createdAt_idx" ON "Complaint"("userId", "createdAt");
CREATE INDEX IF NOT EXISTS "Complaint_machineId_status_idx" ON "Complaint"("machineId", "status");
CREATE INDEX IF NOT EXISTS "Complaint_status_createdAt_idx" ON "Complaint"("status", "createdAt");

CREATE TABLE IF NOT EXISTS "ComplaintMessage" (
  "id" TEXT NOT NULL,
  "complaintId" TEXT NOT NULL,
  "authorId" TEXT,
  "authorRole" TEXT NOT NULL,
  "body" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ComplaintMessage_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "ComplaintMessage_complaintId_createdAt_idx" ON "ComplaintMessage"("complaintId", "createdAt");

SELECT (SELECT count(*) FROM information_schema.tables WHERE table_name IN ('Complaint','ComplaintMessage')) AS tablas;

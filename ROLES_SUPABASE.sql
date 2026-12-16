-- Usuarios y permisos: bitácora de cambios de rol. Ejecutar en Supabase ANTES de publicar el servidor.
CREATE TABLE IF NOT EXISTS "RoleChangeLog" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "email" TEXT,
  "fromRole" TEXT NOT NULL,
  "toRole" TEXT NOT NULL,
  "changedById" TEXT,
  "changedByName" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "RoleChangeLog_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "RoleChangeLog_createdAt_idx" ON "RoleChangeLog"("createdAt");
CREATE INDEX IF NOT EXISTS "RoleChangeLog_userId_createdAt_idx" ON "RoleChangeLog"("userId", "createdAt");

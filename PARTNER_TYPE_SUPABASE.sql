-- Tipo de socio: HOST (anfitrión: la máquina es de Agua/24) u OWNER (dueño: compró EVA).
-- Correr en Supabase ANTES de publicar el servidor.
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "partnerType" TEXT NOT NULL DEFAULT 'HOST';
SELECT "partnerType", count(*) FROM "User" GROUP BY 1;

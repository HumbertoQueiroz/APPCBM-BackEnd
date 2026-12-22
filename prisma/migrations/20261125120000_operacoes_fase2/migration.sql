-- CreateEnum
CREATE TYPE "VehicleStatus" AS ENUM ('DISPONIVEL', 'EM_ATENDIMENTO', 'MANUTENCAO');

-- CreateEnum
CREATE TYPE "OccurrenceSource" AS ENUM ('APP', 'MANUAL');

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "statusIncidentResponse" ADD VALUE 'SAIDA';
ALTER TYPE "statusIncidentResponse" ADD VALUE 'CHEGADA_LOCAL';
ALTER TYPE "statusIncidentResponse" ADD VALUE 'HOSPITAL';
ALTER TYPE "statusIncidentResponse" ADD VALUE 'RETORNO';
ALTER TYPE "statusIncidentResponse" ADD VALUE 'REABERTURA';
ALTER TYPE "statusIncidentResponse" ADD VALUE 'CANCELAMENTO';

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "statusOccurrence" ADD VALUE 'CANCELADA';
ALTER TYPE "statusOccurrence" ADD VALUE 'DUPLICADA';

-- AlterTable
ALTER TABLE "Occurrence" ADD COLUMN     "callerName" TEXT,
ADD COLUMN     "callerPhone" TEXT,
ADD COLUMN     "cancelRequestedAt" TIMESTAMP(3),
ADD COLUMN     "closeReason" TEXT,
ADD COLUMN     "closedAt" TIMESTAMP(3),
ADD COLUMN     "duplicateOfId" INTEGER,
ADD COLUMN     "possibleDuplicateOfId" INTEGER,
ADD COLUMN     "source" "OccurrenceSource" NOT NULL DEFAULT 'APP';

-- AlterTable
ALTER TABLE "User" ADD COLUMN     "acceptedTermsAt" TIMESTAMP(3),
ADD COLUMN     "active" BOOLEAN NOT NULL DEFAULT true;

-- AlterTable
ALTER TABLE "Vehicle" ADD COLUMN     "active" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "prefix" TEXT,
ADD COLUMN     "status" "VehicleStatus" NOT NULL DEFAULT 'DISPONIVEL';

-- CreateIndex
CREATE INDEX "Occurrence_status_created_idx" ON "Occurrence"("statusOccurrence", "createdAt");

-- CreateIndex
CREATE INDEX "Occurrence_natOco_idx" ON "Occurrence"("natOco");

-- CreateIndex
CREATE INDEX "Occurrence_informant_idx" ON "Occurrence"("informant");

-- CreateIndex
CREATE UNIQUE INDEX "Vehicle_prefix_key" ON "Vehicle"("prefix");

-- AddForeignKey
ALTER TABLE "Occurrence" ADD CONSTRAINT "Occurrence_duplicateOfId_fkey" FOREIGN KEY ("duplicateOfId") REFERENCES "Occurrence"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- Preenche dados derivados para os registros que já existem
-- Data de encerramento das ocorrências já finalizadas (última finalização registrada)
UPDATE "Occurrence" o
SET "closedAt" = s.last_date
FROM (
  SELECT ir."occurrenceId" AS occ_id, MAX(st."date") AS last_date
  FROM "Status" st
  JOIN "IncidentResponse" ir ON ir."id" = st."incidentResponseId"
  WHERE st."statusIncidentResponse" = 'FINALIZACAO'
  GROUP BY ir."occurrenceId"
) s
WHERE o."id" = s.occ_id AND o."statusOccurrence" = 'FINALIZADO' AND o."closedAt" IS NULL;

-- Viaturas vinculadas a ocorrências em atendimento ficam marcadas como ocupadas
UPDATE "Vehicle" v
SET "status" = 'EM_ATENDIMENTO'
WHERE v."id" IN (
  SELECT irv."vehicleId"
  FROM "IncidentResponseVehicle" irv
  JOIN "IncidentResponse" ir ON ir."id" = irv."incidentResponseId"
  JOIN "Occurrence" o ON o."id" = ir."occurrenceId"
  WHERE o."statusOccurrence" = 'ATENDENDO'
);

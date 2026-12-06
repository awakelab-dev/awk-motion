-- Hito 14 (ADR-188): congelado entre transiciones por proyecto, video y clip, y la duración pedida de cada clip.
-- Los proyectos (también los anteriores) quedan en 2 s: solo rige en sus videos nuevos. Los videos y clips existentes
-- quedan sin valor (la regla de antes: clips de 5 s y congelado variable).
-- AlterTable
ALTER TABLE "Clip" ADD COLUMN     "freezeSec" INTEGER,
ADD COLUMN     "seconds" INTEGER;

-- AlterTable
ALTER TABLE "ClipVersion" ADD COLUMN     "seconds" INTEGER;

-- AlterTable
ALTER TABLE "Generation" ADD COLUMN     "freezeSec" INTEGER;

-- AlterTable
ALTER TABLE "Project" ADD COLUMN     "freezeSec" INTEGER NOT NULL DEFAULT 2;

-- Hito 14 (ADR-194): los proyectos nacen con 4 s de congelado entre transiciones (antes 2, ADR-188), lo más parecido a
-- hoy en costo y en aspecto. Todos los proyectos pasan a 4: la columna es nueva y en producción nadie la había cambiado
-- (las dos migraciones se aplican juntas en el mismo despliegue). Solo rige en los videos nuevos.
ALTER TABLE "Project" ALTER COLUMN "freezeSec" SET DEFAULT 4;
UPDATE "Project" SET "freezeSec" = 4;

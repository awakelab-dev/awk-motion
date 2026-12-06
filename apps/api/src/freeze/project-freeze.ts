import type { Db } from '@wilox/db';
import { clampFreeze, FREEZE_DEFAULT_SEC, FREEZE_RULE_ACTIVE } from '@wilox/shared';
import { env } from '../config/env.js';

/** La regla del congelado está encendida: la del código o, si está, la de FREEZE_RULE del entorno (hito 14, ADR-189). */
export const freezeRuleOn = () => (env.FREEZE_RULE ? env.FREEZE_RULE === 'on' : FREEZE_RULE_ACTIVE);

/**
 * Congelado con que nace un video del proyecto (hito 14, ADR-188): el del proyecto en ese momento. El video lo guarda
 * como suyo (como la voz y la velocidad): cambiar después el del proyecto no cambia los videos ya hechos.
 */
export async function freezeForNewVideo(db: Pick<Db, 'project'>, projectId: string): Promise<number> {
  const p = await db.project.findUnique({ where: { id: projectId }, select: { freezeSec: true } });
  return clampFreeze(p?.freezeSec ?? FREEZE_DEFAULT_SEC);
}

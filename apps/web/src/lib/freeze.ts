import { useEffect, useState } from 'react';
import type { CostUnits, FreezeOption } from '@wilox/shared';
import { api } from '@/lib/api';
import { costUnits } from '@/lib/spend';

/**
 * Congelado entre transiciones (hito 14, ADR-192): si la regla está encendida en esta instalación (GET /api/info), el
 * texto de un valor y el costo de una opción. Sin la regla, las barras no se muestran.
 */
let rule: Promise<boolean> | undefined;
export function freezeRuleOn(): Promise<boolean> {
  rule ??= api.info().then(
    (i) => !!i.freezeRule,
    () => {
      rule = undefined;
      return false;
    },
  );
  return rule;
}

export function useFreezeRule(): boolean {
  const [on, setOn] = useState(false);
  useEffect(() => {
    let alive = true;
    void freezeRuleOn().then((v) => alive && setOn(v));
    return () => {
      alive = false;
    };
  }, []);
  return on;
}

/** «0 s · continuo», «2 s» o, sin valor, «regla de antes». */
export const freezeLabel = (sec: number | null | undefined) => (sec == null ? 'regla de antes' : sec === 0 ? '0 s · continuo' : `${sec} s`);

const usd = (n: number) => `US$ ${n.toLocaleString('es-CL', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export function useCostUnits(): CostUnits | undefined {
  const [u, setU] = useState<CostUnits>();
  useEffect(() => {
    costUnits().then(setU, () => undefined);
  }, []);
  return u;
}

/** Costo en texto de N segundos de clip («≈ US$ 2,60»); undefined en MOCK o sin precio. */
export function secondsCost(u: CostUnits | undefined, seconds: number): string | undefined {
  const per = u?.clipSecond?.usd;
  if (!u || u.mode === 'mock' || per === undefined) return undefined;
  return `≈ ${usd(per * seconds)}`;
}

/** Nota de una opción: segundos y costo de todo el video y de lo que habría que generar. */
export function optionNote(u: CostUnits | undefined, o: FreezeOption, mode: 'all' | 'changes'): string {
  const all = `${o.clips.length} clips · ${o.seconds} s de clip${secondsCost(u, o.seconds) ? ` · ${secondsCost(u, o.seconds)}` : ''}`;
  if (mode === 'all') return all;
  const change = o.changedClips
    ? `se rehacen ${o.changedClips} clip${o.changedClips > 1 ? 's' : ''} (${o.changedSeconds} s${secondsCost(u, o.changedSeconds) ? ` · ${secondsCost(u, o.changedSeconds)}` : ''})`
    : 'no hay que rehacer ningún clip (solo se ajusta su velocidad, sin costo)';
  return `Video completo: ${all}. Al aplicar, ${change}.`;
}

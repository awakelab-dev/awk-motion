import { describe, expect, it } from 'vitest';
import { clampFreeze, clipSecondsOf, freezeOf, FREEZE_DEFAULT_SEC, FREEZE_MAX_SEC, FREEZE_RULE_ACTIVE } from '@wilox/shared';
import { freezeForNewVideo } from './project-freeze.js';

describe('congelado entre transiciones (hito 14, T2, ADR-188)', () => {
  it('manda el del clip; si no tiene, el del video; si tampoco, la regla de antes', () => {
    expect(freezeOf({ freezeSec: 2 }, { freezeSec: 0 })).toEqual({ sec: 0, source: 'clip' });
    expect(freezeOf({ freezeSec: 2 }, {})).toEqual({ sec: 2, source: 'video' });
    expect(freezeOf({ freezeSec: 0 })).toEqual({ sec: 0, source: 'video' });
    expect(freezeOf({}, {})).toEqual({ sec: null, source: 'legacy' });
    expect(freezeOf({ freezeSec: null }, { freezeSec: 3 })).toEqual({ sec: 3, source: 'clip' });
  });

  it('el del proyecto y el del video son enteros de 0 a 6', () => {
    expect(clampFreeze(2.4)).toBe(2);
    expect(clampFreeze(2.6)).toBe(3);
    expect(clampFreeze(-1)).toBe(0);
    expect(clampFreeze(99)).toBe(FREEZE_MAX_SEC);
    expect(clampFreeze(Number.NaN)).toBe(FREEZE_DEFAULT_SEC);
  });

  it('un clip sin duración guardada es de 5 s (la regla de antes)', () => {
    expect(clipSecondsOf({})).toBe(5);
    expect(clipSecondsOf({ seconds: null })).toBe(5);
    expect(clipSecondsOf({ seconds: 9 })).toBe(9);
  });

  it('el video nuevo copia el del proyecto (o 2 si el proyecto no aparece)', async () => {
    const db = (freezeSec: number | null) => ({ project: { findUnique: async () => (freezeSec === null ? null : { freezeSec }) } }) as never;
    expect(await freezeForNewVideo(db(0), 'p')).toBe(0);
    expect(await freezeForNewVideo(db(4), 'p')).toBe(4);
    expect(await freezeForNewVideo(db(null), 'p')).toBe(FREEZE_DEFAULT_SEC);
  });

  it('encendido al desplegar el hito, con 4 s por defecto (ADR-194)', () => {
    expect(FREEZE_RULE_ACTIVE).toBe(true);
    expect(FREEZE_DEFAULT_SEC).toBe(4);
  });
});

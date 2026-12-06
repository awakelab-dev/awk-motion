import { CLIP_LEGACY_SEC, CLIP_MAX_SEC, CLIP_MIN_SEC, FPS, FREEZE_DEFAULT_SEC, FREEZE_MAX_SEC, type FreezeClipPlan, type FreezeOption, type FreezeOptions, type Shot } from '@wilox/shared';
import type { TimedWord } from '@wilox/prompts';
import { CLIP_MIN_FRAMES, planShotsFreeze, type PlannedClip } from './timeline.js';

/**
 * Opciones del congelado (hito 14, T5, ADR-191) para las barras y el aviso de gasto: con cada valor de 0 al máximo, el
 * plan que saldría (el mismo de T3) y, por clip, los segundos que se pedirían, el congelado que de verdad queda y si
 * habría que generarlo (otra duración que la de su versión vigente, o todavía no existe). Del video: cambia el del video
 * (los clips con valor propio lo conservan); de un clip (`clipIndex`): solo el de ese clip. Un video de la regla de
 * antes (`videoFreeze` null) se calcula como si pasara a la nueva (T7). El máximo: el tramo menos el clip mínimo de 4 s
 * (en el video, el del tramo más largo, hasta 6 s).
 */
export function freezeOptionsFor(
  v: {
    words: TimedWord[];
    shots: Shot[];
    totalFrames: number;
    videoFreeze: number | null;
    clips: { index: number; status: string; freezeSec?: number | null; seconds?: number | null }[];
  },
  clipIndex?: number,
): FreezeOptions {
  const { words, shots, totalFrames: total, clips: current } = v;
  const videoF = v.videoFreeze ?? FREEZE_DEFAULT_SEC;
  const planWith = (sec: number) =>
    planShotsFreeze(words, shots, total, (shot) => {
      if (clipIndex !== undefined) return (shot === clipIndex - 1 ? sec : (current[shot]?.freezeSec ?? videoF)) * FPS;
      return (current[shot]?.freezeSec ?? sec) * FPS;
    });
  const slotOf = (p: PlannedClip, i: number, n: number) => (i === n - 1 ? total - p.startFrame : p.slotEndFrame - p.startFrame);
  const room = (p: PlannedClip, i: number, n: number) => Math.max(0, Math.floor((slotOf(p, i, n) - CLIP_MIN_FRAMES) / FPS));
  const base = planWith(0);
  const max =
    clipIndex !== undefined
      ? base[clipIndex - 1]
        ? Math.min(CLIP_MAX_SEC - CLIP_MIN_SEC, room(base[clipIndex - 1], clipIndex - 1, base.length))
        : 0
      : Math.min(FREEZE_MAX_SEC, Math.max(0, ...base.map((p, i) => room(p, i, base.length))));
  const options: FreezeOption[] = [];
  for (let sec = 0; sec <= max; sec++) {
    const plan = planWith(sec);
    if (plan.length !== shots.length) continue;
    const clips = plan.map((p, i): FreezeClipPlan => {
      const c = current[i];
      const seconds = p.seconds ?? CLIP_LEGACY_SEC;
      return {
        index: i + 1,
        seconds,
        freezeSec: Math.round(((slotOf(p, i, plan.length) - (p.anim ?? 0)) / FPS) * 10) / 10,
        changes: c?.status !== 'ready' || (c.seconds ?? CLIP_LEGACY_SEC) !== seconds,
      };
    });
    const changed = clips.filter((c) => c.changes);
    options.push({ sec, clips, seconds: clips.reduce((a, c) => a + c.seconds, 0), changedSeconds: changed.reduce((a, c) => a + c.seconds, 0), changedClips: changed.length });
  }
  return {
    video: v.videoFreeze,
    ...(clipIndex !== undefined ? { clip: clipIndex, clipFreeze: current[clipIndex - 1]?.freezeSec ?? null } : {}),
    max,
    options,
  };
}

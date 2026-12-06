import { animFramesFor, CLIP_ASK_FACTOR, CLIP_FRAMES, CLIP_MAX_SEC, CLIP_MIN_SEC, FPS, LEAD_FRAMES, secondsFor, type Shot } from '@wilox/shared';
import type { TimedWord } from '@wilox/prompts';

export interface PlanInput {
  /** Frame en el que la voz dice cada PFC (en orden). */
  anchorFrames: number[];
  /** Frame de inicio de cada PFC que cae al principio de un párrafo (o undefined). */
  paragraphStartFrames?: (number | undefined)[];
  totalFrames: number;
  clipFrames?: number;
  leadFrames?: number;
  /** Mínimo de frames de un clip para que valga la pena generarlo. */
  minFrames?: number;
  /** Frames quietos tras la animación del último clip antes de terminar (ADR-157). */
  endHoldFrames?: number;
}

export interface PlannedClip {
  /** Índice del shot del storyboard. */
  shot: number;
  startFrame: number;
  /** Donde empieza el siguiente clip (o el final): el congelado rellena hasta aquí. */
  slotEndFrame: number;
  /**
   * Regla del congelado (hito 14, ADR-189): frames que ocupa la animación del clip en el video (desde su inicio); el
   * resto del tramo es el congelado. El montaje lleva el clip a esta duración ajustando su velocidad. En el último clip,
   * hasta que llega, es una estimación (va a velocidad normal). Sin el campo, la regla de antes (clip de 5 s tal cual).
   */
  anim?: number;
  /** Regla del congelado: segundos que se piden al modelo para este clip (enteros de 4 a 15). */
  seconds?: number;
}

export interface Segment {
  name: string;
  kind: 'clip' | 'freeze';
  clip: number;
  startFrame: number;
  endFrame: number;
}

/**
 * Cierre del video (ADR-157): la animación del último clip se ve entera y después queda quieta este tiempo antes de
 * terminar. Si la voz termina antes, el video sigue (sin voz, con la música bajando) hasta ese punto.
 */
export const END_HOLD_SEC = 2;
export const END_HOLD_FRAMES = Math.round(END_HOLD_SEC * FPS);

/**
 * El último clip con su animación entera y la pausa final: su hueco llega al menos hasta su inicio + lo que dura el
 * clip + END_HOLD (nunca menos que el fin de la voz). Devuelve el mismo plan si ya cabe (idempotente).
 */
export function holdLastClip(plan: PlannedClip[], voiceFrames: number, lastClipFrames = CLIP_FRAMES, holdFrames = END_HOLD_FRAMES): PlannedClip[] {
  const last = plan[plan.length - 1];
  if (!last) return plan;
  const end = Math.max(voiceFrames, last.startFrame + lastClipFrames + holdFrames);
  if (last.slotEndFrame >= end) return plan;
  return [...plan.slice(0, -1), { ...last, slotEndFrame: end }];
}

/** Frames del video antes de los insertos: la voz o, si el último clip y su pausa van más allá, hasta ahí (ADR-157). */
export const videoFrames = (plan: Pick<PlannedClip, 'slotEndFrame'>[] | null | undefined, voiceFrames: number) =>
  Math.max(voiceFrames, plan?.length ? plan[plan.length - 1].slotEndFrame : 0);

/**
 * Plan de la línea de tiempo (docs/02, paso 4), determinista:
 * - el primer clip empieza en el frame 0;
 * - cada clip empieza LEAD frames antes de su PFC, o en el inicio del párrafo si la PFC lo abre;
 * - si pisa al anterior se desplaza hasta el fin del anterior;
 * - si ya no cabe un clip razonable antes del final, el shot se descarta;
 * - el último clip se ve entero y queda quieto END_HOLD antes de terminar, aunque la voz termine antes (ADR-157).
 */
export function planTimeline(input: PlanInput): PlannedClip[] {
  const clipF = input.clipFrames ?? CLIP_FRAMES;
  const lead = input.leadFrames ?? LEAD_FRAMES;
  const minF = input.minFrames ?? Math.round(1.5 * FPS);
  const out: PlannedClip[] = [];
  input.anchorFrames.forEach((anchor, shot) => {
    let start: number;
    if (out.length === 0) start = 0;
    else {
      const para = input.paragraphStartFrames?.[shot];
      start = para !== undefined ? para : anchor - lead;
      const prev = out[out.length - 1];
      start = Math.max(start, prev.startFrame + clipF);
    }
    if (out.length > 0 && start > input.totalFrames - minF) return; // no cabe
    out.push({ shot, startFrame: start, slotEndFrame: input.totalFrames });
  });
  for (let i = 0; i < out.length - 1; i++) out[i].slotEndFrame = out[i + 1].startFrame;
  return holdLastClip(out, input.totalFrames, clipF, input.endHoldFrames ?? END_HOLD_FRAMES);
}

/**
 * Regla del congelado (hito 14, ADR-187/189). El clip empieza 1,2 s antes de su primer texto (también si abre un
 * párrafo): MiniMax arranca suave y el título llegaba tarde. La animación de cada clip dura su tramo menos su
 * congelado (entre 4 y 15 s; si sobra más, queda congelado, D5) y al modelo se le pide ~8 % más, porque llega a su
 * fotograma final antes de tiempo; el montaje corta y ajusta la velocidad.
 */
export const LEAD_FREEZE_FRAMES = Math.round(1.2 * FPS);
export const CLIP_MIN_FRAMES = CLIP_MIN_SEC * FPS;
export const CLIP_MAX_FRAMES = CLIP_MAX_SEC * FPS;
export { CLIP_ASK_FACTOR, secondsFor };

/**
 * Plan con congelado entre transiciones (hito 14, ADR-189). Los inicios salen como en `planTimeline` (el primer clip en
 * 0; cada uno LEAD antes de su ancla, sin el caso aparte del párrafo; al menos 4 s después del anterior; si no cabe
 * antes del final, el plano se descarta). `freezeFrames(shot)`: el congelado de ese plano en frames. El último clip
 * anima hasta el fin de la voz menos su congelado y su hueco llega a lo que dure su animación más END_HOLD (ADR-157),
 * nunca menos que la voz.
 */
export function planFreeze(input: Omit<PlanInput, 'clipFrames' | 'paragraphStartFrames'> & { freezeFrames: (shot: number) => number }): PlannedClip[] {
  const lead = input.leadFrames ?? LEAD_FREEZE_FRAMES;
  const minF = input.minFrames ?? Math.round(1.5 * FPS);
  const hold = input.endHoldFrames ?? END_HOLD_FRAMES;
  const out: PlannedClip[] = [];
  input.anchorFrames.forEach((anchor, shot) => {
    let start = 0;
    if (out.length) start = Math.max(anchor - lead, out[out.length - 1].startFrame + CLIP_MIN_FRAMES);
    if (out.length > 0 && start > input.totalFrames - minF) return; // no cabe
    out.push({ shot, startFrame: start, slotEndFrame: input.totalFrames });
  });
  for (let i = 0; i < out.length - 1; i++) out[i].slotEndFrame = out[i + 1].startFrame;
  out.forEach((p, i) => {
    const last = i === out.length - 1;
    p.anim = animFramesFor({ startFrame: p.startFrame, slotEndFrame: p.slotEndFrame, freezeFrames: input.freezeFrames(p.shot), last, voiceFrames: input.totalFrames });
    p.seconds = secondsFor(p.anim);
    if (last) p.slotEndFrame = Math.max(input.totalFrames, p.startFrame + p.anim + hold);
  });
  return out;
}

/** El último clip de la regla del congelado, con la animación que de verdad trae (va a velocidad normal, ADR-189). */
export function holdLastFreeze(plan: PlannedClip[], voiceFrames: number, animFrames: number, holdFrames = END_HOLD_FRAMES): PlannedClip[] {
  const last = plan[plan.length - 1];
  if (!last) return plan;
  const end = Math.max(voiceFrames, last.startFrame + animFrames + holdFrames);
  if (last.anim === animFrames && last.slotEndFrame === end) return plan;
  return [...plan.slice(0, -1), { ...last, anim: animFrames, slotEndFrame: end }];
}

/**
 * Segmentos de un solo clip (el clip y, si no llena su hueco, su congelado). Solo dependen de ese clip y
 * de su hueco en el plan: el post de cada clip puede hacerse en cuanto llega (hito 6, ADR-056).
 */
export function clipSegments(plan: PlannedClip[], i: number, delivered: number): Segment[] {
  const p = plan[i];
  const nn = String(i + 1).padStart(2, '0');
  const slot = p.slotEndFrame - p.startFrame;
  // Regla del congelado (ADR-189): la animación ocupa lo que dice el plan (el montaje ajusta la velocidad).
  const len = Math.min(p.anim ?? delivered, slot);
  const segs: Segment[] = [{ name: `clip${nn}`, kind: 'clip', clip: i, startFrame: p.startFrame, endFrame: p.startFrame + len }];
  if (len < slot) segs.push({ name: `clip${nn}ex`, kind: 'freeze', clip: i, startFrame: p.startFrame + len, endFrame: p.slotEndFrame });
  return segs;
}

/** Segmentos clip/congelado para un plan, dado cuántos frames aporta cada clip. */
export function segmentsFor(plan: PlannedClip[], clipFrames: (i: number) => number): Segment[] {
  return plan.flatMap((_, i) => clipSegments(plan, i, clipFrames(i)));
}

/** Inicio de cada párrafo: frame redondo (múltiplo de 12 = 0,5 s) tras una pausa ≥ 0,5 s. */
export function paragraphStarts(durations: number[], pauseSec = 0.5, gridFrames = 12): number[] {
  const starts: number[] = [];
  let t = 0;
  durations.forEach((d, i) => {
    if (i === 0) starts.push(0);
    else {
      const minF = Math.ceil((t + pauseSec) * FPS);
      const f = Math.ceil(minF / gridFrames) * gridFrames;
      starts.push(f / FPS);
    }
    t = starts[i] + d;
  });
  return starts;
}

export const totalFramesFor = (voiceEndSec: number) => Math.ceil(voiceEndSec * FPS - 1e-6);

/** Plan con congelado de los planos (hito 14, ADR-189): cada uno anclado a su palabra, con el congelado de cada plano. */
export function planShotsFreeze(words: TimedWord[], shots: Shot[], totalFrames: number, freezeFrames: (shot: number) => number, leadFrames?: number) {
  return planFreeze({ anchorFrames: shots.map((sh) => Math.round(words[sh.anchorWordIndex].start * FPS)), totalFrames, freezeFrames, leadFrames });
}

/** Plan de la línea de tiempo de los planos: cada uno anclado a su palabra (el primero de un párrafo, a su inicio). */
export function planShots(words: TimedWord[], shots: Shot[], paragraphs: { startSec: number }[], totalFrames: number, leadFrames?: number) {
  const firstOfParagraph = new Set<number>();
  words.forEach((w, i) => {
    if (i === 0 || words[i - 1].paragraph !== w.paragraph) firstOfParagraph.add(i);
  });
  return planTimeline({
    anchorFrames: shots.map((sh) => Math.round(words[sh.anchorWordIndex].start * FPS)),
    paragraphStartFrames: shots.map((sh) =>
      firstOfParagraph.has(sh.anchorWordIndex) ? Math.round(paragraphs[words[sh.anchorWordIndex].paragraph].startSec * FPS) : undefined,
    ),
    totalFrames,
    leadFrames,
  });
}

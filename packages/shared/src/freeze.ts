/**
 * Congelado entre transiciones (hito 14, ADR-188): segundos enteros que la imagen queda quieta entre un clip y el
 * siguiente. 0 = video continuo y fluido; más segundos = clips más cortos y más baratos.
 *
 * - **Proyecto** (`Project.freezeSec`, 2 por defecto): el valor con que nacen sus videos nuevos.
 * - **Video** (`Generation.freezeSec`): lo copia del proyecto al crearse («Nuevo video», «Cambiar el texto», «Recrear»),
 *   como la voz y la velocidad; cambiar el del proyecto no cambia los videos ya hechos. Sin valor = la regla de antes
 *   del hito 14 (clips de 5 s y congelado variable): así quedan los videos anteriores hasta que se les cambie (D7).
 * - **Clip** (`Clip.freezeSec`): sin valor = el del video (D1).
 */
/**
 * Por defecto 4 s (ADR-194, cambia D7): lo más parecido a hoy en costo y en aspecto (hoy el congelado de cada tramo más la
 * cola quieta del clip de 5 s se ven como ~4–6 s quietos; con 4 s, 4 s exactos y casi el mismo costo).
 */
export const FREEZE_DEFAULT_SEC = 4;
/** Tope del congelado del proyecto y del video: con tramos de 6,5–8 s y clips de 4 s como mínimo, más casi nunca cabe. */
export const FREEZE_MAX_SEC = 6;
/** Duraciones que acepta MiniMax H3 en API (segundos enteros). */
export const CLIP_MIN_SEC = 4;
export const CLIP_MAX_SEC = 15;
/** Duración de los clips de la regla de antes (124 frames entregados). */
export const CLIP_LEGACY_SEC = 5;
/**
 * Los videos nuevos copian el congelado del proyecto y se ven las barras (hito 14). Encendido al desplegar el hito
 * (ADR-194); `FREEZE_RULE=off` en el .env lo apaga en una instalación.
 */
export const FREEZE_RULE_ACTIVE = true;

/** Congelado del proyecto o del video: entero de 0 a FREEZE_MAX_SEC. */
export const clampFreeze = (sec: number) => Math.min(FREEZE_MAX_SEC, Math.max(0, Math.round(Number.isFinite(sec) ? sec : FREEZE_DEFAULT_SEC)));

/** De dónde sale el congelado de un clip: el suyo, el del video o la regla de antes (sin valor). */
export type FreezeSource = 'clip' | 'video' | 'legacy';
export interface FreezeOf {
  /** Segundos; null = la regla de antes (clip de 5 s y congelado variable). */
  sec: number | null;
  source: FreezeSource;
}

/** Congelado efectivo de un clip (D1): manda el del clip; si no tiene, el del video; si tampoco, la regla de antes. */
export function freezeOf(video: { freezeSec?: number | null }, clip?: { freezeSec?: number | null }): FreezeOf {
  if (clip?.freezeSec != null) return { sec: clip.freezeSec, source: 'clip' };
  if (video.freezeSec != null) return { sec: video.freezeSec, source: 'video' };
  return { sec: null, source: 'legacy' };
}

/** Duración pedida al modelo para un clip (s): la guardada o, sin valor, la de la regla de antes. */
export const clipSecondsOf = (clip: { seconds?: number | null }) => clip.seconds ?? CLIP_LEGACY_SEC;

/** MiniMax llega a su fotograma final ~8 % antes (ADR-187): se le pide un poco más (ADR-189). */
export const CLIP_ASK_FACTOR = 1.08;
const FPS_ = 24;

/** Segundos que se piden al modelo para que la animación ocupe `animFrames` (enteros de 4 a 15). */
export const secondsFor = (animFrames: number) => Math.min(CLIP_MAX_SEC, Math.max(CLIP_MIN_SEC, Math.round((animFrames / FPS_) * CLIP_ASK_FACTOR)));

/**
 * Frames de la animación de un clip con congelado (ADR-189): su tramo menos su congelado, entre 4 y 15 s (si el tramo
 * no llega a 4 s, el tramo). El último anima hasta el fin de la voz (`voiceFrames`) menos su congelado, al menos 4 s.
 */
export function animFramesFor(o: { startFrame: number; slotEndFrame: number; freezeFrames: number; last?: boolean; voiceFrames?: number }): number {
  const min = CLIP_MIN_SEC * FPS_;
  const max = CLIP_MAX_SEC * FPS_;
  const slot = o.last && o.voiceFrames !== undefined ? o.voiceFrames - o.startFrame : o.slotEndFrame - o.startFrame;
  const anim = Math.min(max, Math.max(Math.min(min, Math.max(slot, 1)), slot - Math.max(0, Math.round(o.freezeFrames))));
  return o.last ? Math.max(anim, min) : anim;
}

/**
 * Segundos que se pedirían hoy para los clips `indices` (1 = el primero; sin la lista, todos) de un video con
 * congelado, según sus tramos: para el aviso de gasto (T5, ADR-191). Sin congelado, undefined (clips de 5 s).
 */
export function plannedClipSeconds(
  run: { freezeSec?: number | null; totalFrames?: number; clips: { index: number; startFrame: number; slotEndFrame: number; freezeSec?: number | null }[] },
  indices?: number[],
): number[] | undefined {
  if (run.freezeSec == null) return undefined;
  const n = run.clips.length;
  return run.clips
    .filter((c) => !indices || indices.includes(c.index))
    .map((c) =>
      secondsFor(
        animFramesFor({
          startFrame: c.startFrame,
          slotEndFrame: c.slotEndFrame,
          freezeFrames: (c.freezeSec ?? run.freezeSec ?? 0) * FPS_,
          last: c.index === n,
          voiceFrames: run.totalFrames,
        }),
      ),
    );
}

/** Un clip con un congelado dado (GET /api/generations/:id/freeze, hito 14, ADR-191). */
export interface FreezeClipPlan {
  index: number;
  /** Segundos que se pedirían al modelo. */
  seconds: number;
  /** Congelado que de verdad queda tras el clip (s, con decimales: el tramo puede no dar para el elegido). */
  freezeSec: number;
  /** Habría que generarlo (otra duración que la de su versión vigente, o todavía no existe). */
  changes: boolean;
}
export interface FreezeOption {
  /** Congelado elegido (s, entero). */
  sec: number;
  clips: FreezeClipPlan[];
  /** Segundos de clip de todo el video y de los que habría que generar. */
  seconds: number;
  changedSeconds: number;
  changedClips: number;
}
/** Opciones del congelado de un video (o de uno de sus clips) para las barras y el aviso de gasto. */
export interface FreezeOptions {
  /** Congelado del video (null = la regla de antes, clips de 5 s). */
  video: number | null;
  /** Si son las opciones de un clip: su índice y su congelado propio (null = el del video). */
  clip?: number;
  clipFreeze?: number | null;
  /** Máximo de la barra: el tramo menos el clip mínimo de 4 s (en el video, el del tramo más largo, hasta 6 s). */
  max: number;
  options: FreezeOption[];
}

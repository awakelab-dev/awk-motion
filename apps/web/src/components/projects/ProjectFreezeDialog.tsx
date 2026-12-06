import { Loader2, Timer } from 'lucide-react';
import { useState } from 'react';
import { FREEZE_DEFAULT_SEC, FREEZE_MAX_SEC, type ProjectSummary } from '@wilox/shared';
import { Button } from '@/components/ui/button';
import { Modal } from '@/components/ui/modal';
import { FreezeSlider } from '@/components/freeze/FreezeSlider';
import { projectsApi } from '@/lib/api';

/**
 * Congelado del proyecto (hito 14, ADR-192): con cuántos segundos de congelado entre transiciones nacen sus videos
 * nuevos (de 0 a 6 s, enteros). Sin costo (D4): el primer video puede ser uno de muchos. Los videos ya hechos no cambian.
 */
export function ProjectFreezeDialog({ project, onClose, onChanged }: { project: ProjectSummary; onClose: () => void; onChanged: (p: ProjectSummary) => void }) {
  const current = project.freezeSec ?? FREEZE_DEFAULT_SEC;
  const [sec, setSec] = useState(current);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const save = async () => {
    setBusy(true);
    setError(undefined);
    try {
      onChanged(await projectsApi.setFreeze(project.id, sec));
      onClose();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal title={`Congelado del proyecto · «${project.name}»`} onClose={onClose} className="max-w-lg">
      <div className="grid gap-4 text-sm">
        <p className="text-muted-foreground text-xs">
          Cuántos segundos queda quieta la imagen entre una transición y la siguiente en los <b>videos nuevos</b> del proyecto. Con 0 el video es continuo y fluido, sincronizado con la voz;
          con más segundos cada clip es más corto y el video, más barato. Cada video y cada clip lo pueden cambiar después. Los videos ya hechos no cambian.
        </p>
        <FreezeSlider value={sec} max={FREEZE_MAX_SEC} onChange={setSec} disabled={busy} />
        {error && <p className="text-destructive text-xs">{error}</p>}
        <div className="flex justify-end gap-2">
          <Button variant="ghost" size="sm" onClick={onClose} disabled={busy}>
            Cancelar
          </Button>
          <Button size="sm" onClick={() => void save()} disabled={busy || sec === current}>
            {busy ? <Loader2 className="animate-spin" /> : <Timer />} Guardar
          </Button>
        </div>
      </div>
    </Modal>
  );
}

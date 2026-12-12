// La taille d'une installation (spec first-install, §6.3, étape 3) : de la
// mémoire et des CPU de la machine sortent la VM locale, la limite de chaque
// container et le nombre d'exécuteurs. Arithmétique pure ; les chiffres sont ici
// et nulle part ailleurs.
//
// Une seule mesure les fonde : un vrai hôte, après deux jours de petits tickets
// avec une QA dans un navigateur, des containers sans limite serrée. Pic de
// 1,54 GiB pour le container de contrôle, 2,36 GiB pour l'exécuteur qui a
// travaillé (cache de fichiers compris, qu'une limite récupère), 0,79 GiB pour
// un exécuteur qui n'a rien fait. Un projet plus gros demande sa propre mesure.
import { ForgeError } from "../../../../shared/src/system/context.ts";

export const GIB = 2 ** 30;
// Offert par exécuteur : la mesure de 2,36 GiB, avec de la marge.
export const EXECUTOR_OFFERED = 4 * GIB;
// Le minimum (décision 65) : un petit projet y tient ; un exécuteur trop petit
// pour le sien voit son travail tué en pleine mission.
export const EXECUTOR_MIN = 2 * GIB;
// Le container de contrôle : la mesure de 1,54 GiB, arrondie.
export const CONTROL = 2 * GIB;
// Ce qu'une VM locale laisse à la machine qui la porte, et ses CPU.
export const LAPTOP_KEEPS = 6 * GIB;
export const LAPTOP_KEEPS_CPUS = 2;
// Le système d'une VM locale (Ubuntu, Incus, forge et sa réserve) : avec lui,
// deux exécuteurs font une VM de 12 GiB, comme dans l'exemple de la spec.
export const VM_SYSTEM = 2 * GIB;
// Ce qu'un hôte garde pour lui avant qu'Ansible l'ait réglé : la somme des
// MemoryMin du rôle forge_memory_watchdog (384M + 256M).
export const HOST_RESERVE = 640 * 2 ** 20;
// Le plafond de project.executors.count.
const MAX_EXECUTORS = 16;

// `controlBytes` : la taille du contrôle déjà réglée (forge project, « change the size ») ; CONTROL sans elle.
export type Machine = { memoryBytes: number; cpus: number; local: boolean; controlBytes?: number };
const controlOf = (m: Machine): number => m.controlBytes ?? CONTROL;
// `vmBytes` et `vmCpus` : la VM Lima à créer, null pour un hôte distant.
export type SizeLine = { executors: number; executorBytes: number; controlBytes: number; vmBytes: number | null; vmCpus: number | null };

export const gib = (bytes: number): string => {
  const g = bytes / GIB;
  return `${Number.isInteger(g) ? g : g.toFixed(1)} GiB`;
};

// Ce que les containers peuvent prendre : la mémoire de la VM la plus grande
// que la machine donne (en local), ou de l'hôte, moins le système.
function room(m: Machine, reserveBytes: number): number {
  return (m.local ? m.memoryBytes - LAPTOP_KEEPS : m.memoryBytes) - reserveBytes - controlOf(m);
}

function line(m: Machine, reserveBytes: number, executors: number, executorBytes: number): SizeLine {
  const controlBytes = controlOf(m);
  if (!m.local) return { executors, executorBytes, controlBytes, vmBytes: null, vmCpus: null };
  const vmBytes = Math.ceil((reserveBytes + controlBytes + executors * executorBytes) / GIB) * GIB;
  const vmCpus = Math.max(1, Math.min(m.cpus - LAPTOP_KEEPS_CPUS, Math.max(4, executors + 2)));
  return { executors, executorBytes, controlBytes, vmBytes, vmCpus };
}

// Trois lignes au plus, à la taille offerte, en ordre croissant (#235) : un
// exécuteur d'abord (décision 72), un entre les deux, puis le plus grand
// nombre que la machine tient.
// Une machine qui ne tient un exécuteur qu'en dessous de la taille offerte a
// une ligne, à ce qui tient ; aucune quand même le minimum ne tient pas.
export function sizeLines(m: Machine, reserveBytes: number): SizeLine[] {
  const free = room(m, reserveBytes);
  if (free < EXECUTOR_MIN) return [];
  if (free < EXECUTOR_OFFERED) return [line(m, reserveBytes, 1, Math.max(EXECUTOR_MIN, Math.floor(free / GIB) * GIB))];
  const most = Math.min(MAX_EXECUTORS, Math.floor(free / EXECUTOR_OFFERED));
  const counts = [1];
  if (most > 1) counts.push(most);
  const between = Math.round((1 + most) / 2);
  if (most > 2 && !counts.includes(between)) counts.push(between);
  return counts.sort((a, b) => a - b).map((n) => line(m, reserveBytes, n, EXECUTOR_OFFERED));
}

// Un nombre d'exécuteurs qui ne tient pas à la taille offerte : la plus grande
// taille en GiB entiers qui le tient, 2 GiB au moins ; null sinon (recette #236).
export function fitFor(m: Machine, reserveBytes: number, executors: number): SizeLine | null {
  if (!Number.isInteger(executors) || executors < 1 || executors > MAX_EXECUTORS) return null;
  const each = Math.floor(room(m, reserveBytes) / executors / GIB) * GIB;
  return each >= EXECUTOR_MIN ? line(m, reserveBytes, executors, Math.min(each, EXECUTOR_OFFERED)) : null;
}

// La même arithmétique pour une taille que l'humain a tapée.
export function lineFor(m: Machine, reserveBytes: number, executorBytes: number, executors: number): SizeLine {
  if (!(executorBytes >= EXECUTOR_MIN)) throw new ForgeError(`an executor needs at least ${gib(EXECUTOR_MIN)}`);
  if (!Number.isInteger(executors) || executors < 1 || executors > MAX_EXECUTORS) {
    throw new ForgeError(`the number of executors goes from 1 to ${MAX_EXECUTORS}`);
  }
  if (executors * executorBytes > room(m, reserveBytes)) {
    const what = `${executors} executor${executors > 1 ? "s" : ""} of ${gib(executorBytes)}`;
    const keeps = m.local ? `, ${gib(LAPTOP_KEEPS)} left to it` : "";
    throw new ForgeError(
      `${what} do not fit: the machine has ${gib(m.memoryBytes)}${keeps}, ` +
      `${gib(reserveBytes)} for the system and ${gib(controlOf(m))} for the control container.`);
  }
  return line(m, reserveBytes, executors, executorBytes);
}

// La taille du contrôle que l'humain a tapée, avec les exécuteurs tels qu'ils sont (#333) : 2 GiB au moins, et
// le tout tient dans la machine. Des exécuteurs sans taille réglée (la limite du profil) ne se comptent pas.
export function checkControl(m: Machine, reserveBytes: number, controlBytes: number, executors: number, executorBytes: number | null): number {
  if (!(controlBytes >= CONTROL)) throw new ForgeError(`the control container needs at least ${gib(CONTROL)}`);
  // Seul, il tient aussi dans la machine, même quand les exécuteurs ne se comptent pas (et jamais Infinity).
  if (!Number.isFinite(controlBytes) || room({ ...m, controlBytes }, reserveBytes) < 0) {
    const keeps = m.local ? `, ${gib(LAPTOP_KEEPS)} left to it` : "";
    throw new ForgeError(`a control container of ${gib(controlBytes)} does not fit in the machine: ` +
      `it has ${gib(m.memoryBytes)}${keeps}, ${gib(reserveBytes)} for the system.`);
  }
  if (executorBytes !== null && executors * executorBytes > room({ ...m, controlBytes }, reserveBytes)) {
    const keeps = m.local ? `, ${gib(LAPTOP_KEEPS)} left to it` : "";
    throw new ForgeError(
      `a control container of ${gib(controlBytes)} does not fit beside ${executors} executor${executors > 1 ? "s" : ""} of ${gib(executorBytes)}: ` +
      `the machine has ${gib(m.memoryBytes)}${keeps}, ${gib(reserveBytes)} for the system.`);
  }
  return controlBytes;
}

// forge notify <container> memory-kill --pid <n> --rss-kib <n> [--limit-kib <n>] [--peak-kib <n>]   (le nom sur stdin)
// forge notify <container> memory-oom --count <n> [--limit-kib <n>] [--peak-kib <n>]
//
// Appelée par le surveillant mémoire de l'hôte (#143) quand il tue un processus
// d'un container (memory-kill), ou quand le noyau en a tué à la limite du container
// (memory-oom, le compteur oom_kill de memory.events, #333) : elle tape dans la
// session de l'agent une ligne que forge écrit, pour qu'il sache pourquoi son
// processus a disparu, la limite et le pic, et quoi faire au lieu de réessayer.
// Ce n'est pas un verbe de l'API : seul l'hôte la lance, aucune socket ne mène
// jusqu'ici.
//
// Le nom du processus vient du container, donc d'un agent : c'est le seul texte
// d'agent de l'avis. Il arrive sur stdin, jamais dans un argv de l'hôte (visible
// de `ps`), passe par la liste de caractères du résumé de l'API et est tronqué ;
// le reste de la ligne est forge (un numéro, une taille).
import { ForgeError } from "../../../../shared/src/system/context.ts";
import type { Context } from "../../../../shared/src/system/context.ts";
import { loadConfig } from "../../services/config/config.ts";
import { Journal, journalPath } from "../../container-api/journal.ts";
import { SUMMARY_ALLOWED } from "../../container-api/limits.ts";
import { isLive, sessionState, typeNotice } from "../../services/sessions/hc-session.ts";
import { configPath } from "../../services/config/paths.ts";
import { tellPilot } from "../../services/sessions/pilot.ts";
import { CONTROL, projectMemberNamed } from "../../services/project/project.ts";
import { validateContainerName } from "../../../../shared/src/safe-text/validate.ts";

const USAGE = "Usage: forge notify <container> memory-kill --pid <n> --rss-kib <n> [--limit-kib <n>] [--peak-kib <n>]   (the process name on stdin)\n" +
  "       forge notify <container> memory-oom --count <n> [--limit-kib <n>] [--peak-kib <n>]";
export const NAME_MAX = 32; // des caractères (points de code)
// Ce que l'on lit de stdin : un nom de processus fait 15 octets au plus, le
// reste serait de toute façon coupé ; on ne lit pas plus que ça d'un container.
const STDIN_MAX = 4096;

async function readName(): Promise<string> {
  let text = "";
  for await (const chunk of process.stdin) {
    text += (chunk as Buffer).toString("utf8");
    if (text.length >= STDIN_MAX) break;
  }
  return text.slice(0, STDIN_MAX);
}

// Un caractère hors liste devient « ? » : le nom reste lisible, et rien de ce
// qui servirait à imiter le préfixe de forge ou à appuyer sur une touche ne passe.
export function cleanProcessName(name: string): string {
  const clean = [...name].slice(0, NAME_MAX).map((ch) => (SUMMARY_ALLOWED.test(ch) ? ch : "?")).join("");
  return clean === "" ? "?" : clean;
}

function size(kib: number): string {
  return kib >= 1048576 ? `${(kib / 1048576).toFixed(1)} GiB` : `${Math.round(kib / 1024)} MiB`;
}

// La limite et le pic du container, quand le surveillant les a lus.
export type Figures = { limitKib: number | null; peakKib: number | null };

function figures(f: Figures): string {
  const parts = [f.limitKib === null ? null : `limit ${size(f.limitKib)}`, f.peakKib === null ? null : `peak ${size(f.peakKib)}`].filter((x) => x !== null);
  return parts.length === 0 ? "" : ` (${parts.join(", ")})`;
}

// Quoi faire, selon qui lit : un exécuteur demande à l'humain ; le Pilote le dit à l'humain, qui règle la taille.
function whatToDo(container: string): string {
  return container === CONTROL
    ? "do not retry as is: tell the human; forge project, « change the size », sets the control container's"
    : "do not retry as is: make it smaller, or ask for more memory with forge-team ask";
}

export function memoryKillNotice(pid: number, name: string, rssKib: number, f: Figures = { limitKib: null, peakKib: null }, container = ""): string {
  return `[forge] memory: killed pid ${pid} (${cleanProcessName(name)}, ${size(rssKib)}): the container was stuck at its memory limit${figures(f)}; ${whatToDo(container)}`;
}

export function memoryOomNotice(count: number, f: Figures, container: string): string {
  const what = count === 1 ? "a process" : `${count} processes`;
  return `[forge] memory: the kernel killed ${what} at the container's memory limit${figures(f)}; ${whatToDo(container)}`;
}

const count = (what: string, raw: string | undefined): number => {
  if (raw === undefined || !/^[0-9]{1,15}$/.test(raw)) throw new ForgeError(`${what} must be a whole number\n${USAGE}`);
  return Number(raw);
};

const optional = (what: string, raw: string | undefined): number | null => (raw === undefined ? null : count(what, raw));

export async function cmdNotify(
  ctx: Context, container: string | undefined, kind: string | undefined,
  opts: { pid?: string; rssKib?: string; count?: string; limitKib?: string; peakKib?: string; stdin?: () => Promise<string> },
): Promise<number> {
  if (container === undefined || (kind !== "memory-kill" && kind !== "memory-oom")) throw new ForgeError(USAGE);
  validateContainerName(container);
  const f: Figures = { limitKib: optional("--limit-kib", opts.limitKib), peakKib: optional("--peak-kib", opts.peakKib) };
  const kill = kind === "memory-kill" ? { pid: count("--pid", opts.pid), rssKib: count("--rss-kib", opts.rssKib) } : null;
  const killed = kind === "memory-oom" ? count("--count", opts.count) : 0;
  if (kind === "memory-oom" && killed === 0) throw new ForgeError(`--count must be 1 or more\n${USAGE}`);
  // Seuls les containers du projet : jamais forge-proxy ni un autre container.
  projectMemberNamed(loadConfig(configPath()).project, container);
  // Seulement une session forge-agent vivante (celle d'une mission). Sans, rien n'est
  // tapé ni journalisé, et ce n'est pas une erreur : le surveillant ne l'attend pas.
  if (!isLive(await sessionState(ctx, container))) return 0;
  const notice = kill !== null
    ? memoryKillNotice(kill.pid, await (opts.stdin ?? readName)(), kill.rssKib, f, container)
    : memoryOomNotice(killed, f, container);
  if (container === CONTROL) {
    const delivery = await tellPilot(ctx, notice);
    if (delivery === "unconfirmed") throw new ForgeError("Pilot memory notice delivery unconfirmed");
    if (delivery !== "told") return 0;
  } else await typeNotice(ctx, container, notice);
  Journal.open(journalPath()).append({
    caller: "forge", op: "notify", to: container, task: null, outcome: "ok", error: null, summary: notice, text: null,
  }, new Date(), 0);
  return 0;
}

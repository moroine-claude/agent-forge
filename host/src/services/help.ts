// L'aide de l'hôte (first install, §6.2, décision 71) : les commandes qu'un humain y lance, et
// celles que forge appelle lui-même de ce côté. Celles de la machine de l'humain sont dans son
// programme, forge (workstation/src/ui/help.ts) : `forge-host help laptop` le dit en une ligne (décision 4).

const HOST = `Usage: forge <command> [args]   (on the forge host)

  setup                             Create or update forge's Incus project, bridge, ACLs and profiles,
                                    the egress proxy (forge-proxy) and its allowlist
  team converge                     Create or update the project's containers (the control container and its
                                    orchestrator, the executors and their clones), the repositories' mirrors
  team status [--json] [--quick]    Each container: its mission, its session, the orchestrator's state
  team assign <executor> <sub-task> [--repository <name>] [--base <ref>]
                                    The human's hand: give an executor a sub-task, the instruction read from stdin
                                    (a fresh session), without the orchestrator
  team release <executor>           Free an executor (its branch and clone stay)
  team sync <repository>            Refresh a repository's origin mirror (needs the forwarded SSH agent)
  image build                       Build the agent-base image (Ansible, through Incus)
  rpc                               One request of a screen in JSON on stdin, one answer line (the protocol,
                                    docs/superpowers/specs/2026-12-06-host-rpc-design.md)
  egress [<owner/repo>] [strict|open]
                                    Show or switch a stopped container's egress
  egress log [<owner/repo>]         Show the proxy's recent requests (old lines may name the
                                    wrong container: addresses are reused)
  list                              Show all containers: repo, mode, egress, state, build
  stop [<owner/repo>] [--force]     Stop a container (blocked on dirty/unpushed WIP unless --force)
  delete [<owner/repo>] [--force]   Delete a container (blocked on dirty/unpushed WIP unless --force; --force also skips
                                    the "no forge metadata" confirmation)
  completion bash                   Print a bash completion function (eval it in ~/.bashrc)

forge help internal: the commands forge itself calls`;

const INTERNAL = `The commands forge itself calls (a human seldom types them)

  api serve                         Answer the project containers' requests (the forge-api user service runs it)
  notify <container> memory-kill --pid <n> --rss-kib <n> [--limit-kib <n>] [--peak-kib <n>]
  notify <container> memory-oom --count <n> [--limit-kib <n>] [--peak-kib <n>]
                                    Tell an agent's session that the memory watchdog killed one of its
                                    processes, or the kernel did at its limit, with the limit and the peak
                                    (the watchdog runs it; the agents have no such verb)
  upload-pack <container> [<path>]  Serve a container's repository to git fetch (forge fetch calls it)
  hc-exec <container> <line>        The host's end of a Herdr App machine (forge hc-via calls it)
  image commit                      Print the commit agent-base was built from (forge install reads it)
  completion repos                  List managed owner/repo, one per line (the completion reads it)
  team for-repo <owner/repo> | task-base <repository> | upload-pack <repository>
                                    Read by forge fetch and forge ship
  team ticket <ticket> | shipped <ticket> | merged <ticket> | peer-comments <ticket>
                                    Read by forge fetch, forge ship and forge comments
  team briefs-receive <set> | briefs-send <set> | briefs-sent <set> | briefs-list | briefs-changed <change>
                                    Called by forge briefs: an archive on stdin or stdout
  team pr-states <ticket>           Called by forge sync: a JSON array of merged sub-tasks on stdin
  team repositories                 Called by forge sync and forge fetch: the project's repositories, one JSON line
  team project-read | project-write | repo-check <repository>
                                    Called by forge project: the project as one JSON line, written from stdin
                                    (validated whole, the old file kept as config.json.before), a repository read
  team studio-write                 Called by forge connect studio: the Studio bridge and its token from stdin,
                                    the token kept in a private file next to the configuration
  relay publish [<task>]            On the contributor's dev VM, its agent publishes agent/<task> through the relay
  relay pr <task> --title <text> --body-file <file|->
  relay comment <pr> --body-file <file|->
  relay reply <pr> <comment-id> --body-file <file|->
  relay read <number>
  relay ci <pr> [<job-id>]          The dev VM agent's pull requests, comments and CI, through the relay`;

export type HelpList = "laptop" | "host" | "internal";

export function help(list: HelpList): string {
  return list === "host" ? HOST : list === "laptop" ? "The computer's commands: forge help, in the agent-forge checkout" : INTERNAL;
}

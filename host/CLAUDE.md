# host — Instructions pour l'agent

Ce projet : Ansible et le programme `forge-host`, sur l'hôte. Les règles communes (git, sécurité, documentation) sont dans le `CLAUDE.md` de la racine.

- **Lis d'abord [README.md](README.md)** : ce que le projet fait, où il tourne, à qui il fait confiance, ce qui traverse sa frontière, ses fichiers critiques.
- **Ce que tu peux importer** : `shared/` seulement (et `node:*`). Une seule exception : `src/forge-host.ts` charge `contributor/src/commands/relay.ts` quand on tape `forge relay` (design §7.4). `tests/import-rule.test.ts` le vérifie.
- **Les tests** : `pnpm run test:unit`, `test:contract` et `test:bash` dans ce dossier. Pour Ansible, à la racine : `pnpm run test:ansible` et `ansible-lint host/ansible/` ; `ansible/tests/vm-test.sh` sur la VM de dev seulement, et seulement quand le changement touche `ansible/` (une cible, voir le `CLAUDE.md` de la racine).
- **Un fichier critique** (la liste du README) : dis dans ton compte rendu que tu l'as changé ; il demande une revue humaine.

## Le contexte du projet
- **Hôte** : Ubuntu 26.04 LTS, Incus 7.0 LTS (dépôt Zabbly), nftables (table `inet forge_host`), fail2ban (sauf en `forge_exposure: local`) — provisionné par `host/ansible/site.yml`. En local, la VM vient du template Lima `host/ansible/lima/forge.yaml`
- **Runtime Incus** : projet `agent-forge`, bridge `forgebr0`, ACL `forge-egress`, profil `agent-forge` ; pour le mode strict, le container `forge-proxy`, son profil, les ACL `forge-proxy` et `forge-egress-strict` — tous créés par `forge setup`
- **Image** `agent-base` : `images:ubuntu/26.04`, Node.js 24, pnpm, Claude Code, Google Chrome headless + `chrome-devtools-mcp`, Docker rootless — construite par `forge image build`

Specs : `docs/superpowers/specs/2026-10-15-v2-runtime-design.md` (runtime),
`docs/superpowers/specs/2026-10-15-v2-host-ansible-design.md` (hôte),
`docs/superpowers/specs/2026-10-17-v2-egress-allowlist-design.md` (mode
strict), `docs/superpowers/specs/2026-10-17-v2-orchestration-herdr-design.md`
(herdr) et `docs/superpowers/specs/2026-10-18-v2-local-mode-docs-design.md`
(mode local et docs).
- Le CLI appelle `incus --project agent-forge` ; le bridge et les ACL vivent
  dans le projet `default`.
- `forge setup` est idempotent : une fois par hôte, et de nouveau après un
  changement de `~/.config/agent-forge/config.json` ou de
  `~/.config/agent-forge/egress-allowlist`. Il avertit d'abord s'il tourne sur
  une machine physique hors installation Ansible (aucune VM ne protège la
  machine). Il vérifie en lecture seule le contrat hôte (pas root, firewall
  nftables, sysctls userns, pool de stockage, `ip_forward`), converge les
  objets Incus (ceux du mode strict seulement avec un Incus assez récent), puis
  retire, une fois, l'ancien bloc de raccourcis herdr de la config de l'utilisateur.
- `forge image build` pilote le cycle de vie de l'image : instance
  `forge-image-build`, publication sous `agent-base`, marquage
  `user.forge.commit`. La configuration de l'instance est faite par Ansible,
  `host/ansible/image.yml` (rôle `forge_image`), via la connexion
  `community.general.incus`.
- Sortie réseau : ouverte par défaut (plages privées bloquées par
  `forge-egress`) ; mode strict pour les exécuteurs (`strict: true` dans `project.executors`) ou par container
  (`forge egress`), à travers `forge-proxy` et la liste blanche.

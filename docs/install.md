# Installing Runtime

## Choose your setup

| | Local | Remote |
|---|---|---|
| Where the host runs | A Lima VM on your Mac (Apple Silicon) or Ubuntu machine | A cloud VM or a machine on your LAN |
| Best for | Trying Runtime, working on one machine | Agents that keep running while your laptop is off |
| Guide | [Quick start: local](#quick-start-local) | [Remote host](#remote-host) |

Both start with one command, run from a checkout of this repository on your
machine:

```bash
git clone https://github.com/la-fabrique-ai/runtime.git
cd runtime
./cli/forge init
```

## `forge init`

`forge init` takes you from nothing to a Pilot that knows what you want to
build. Each step first reads whether it is done; run again, it prints
`<step>: already done (…)` for each one that is, and resumes at the first that
is not. A step that fails stops there, with the command that resumes. In
order:

1. **Tools**: one table of everything, up to shipping: git, ssh and a key
   GitHub accepts in your SSH agent (seen in the agent, without connecting to
   GitHub), Lima for a VM on this machine, Ansible, Herdr App's `hc`, the
   GitHub CLI logged in, `gh-stack` (optional), `claude`, `terminal-browser` (the console's
   browser). What Homebrew can
   install, it offers in one question that shows the whole command
   (`brew install lima ansible gh terminal-browser`), run only after a yes. For the rest (Herdr
   App, `ssh-add`, `gh auth login`, the Ubuntu commands), it says what to do,
   waits, and checks again. It never runs anything that needs `sudo`.
2. **Machine**: a VM on this machine (Lima), or another machine, by its
   address; `forge install`'s own questions follow.
3. **Size**: for a VM on this machine, from its memory and CPUs, up to three
   lines such as `1 executor of 4 GiB, the control container 2 GiB: a VM of
   8 GiB, 4 CPUs`, one executor first, leaving 6 GiB to your machine; then
   you confirm each executor's size (2 GiB at least, see
   [Set up a project](project.md#set-up-a-project)). An existing VM smaller
   than the line is resized after a yes (it is stopped and started). For
   another machine, the size is asked at the project step, from its memory;
   one too small for the control container and one executor of 2 GiB is told
   so right after its first connection, before the playbook.
4. **Install**: what `forge install` does (below), with the VM's size.
5. **Project**: `forge project`'s first run (see
   [Set up a project](project.md#set-up-a-project)).
6. **Team**: what `forge team up` does.
7. **Console** (macOS): after a yes, the [console](console.md) is set up in
   a separate Herdr App (`~/.mc1`, a copy of your `Herdr.app`; yours is not
   touched), then opened on the Pilot: you tell it there what you want to
   build, and step 8 is not asked. Asked again at the next run while it is not
   set up; once set up, `forge init` only opens it.
8. **What to build**, without the console: when the project has a briefs
   folder, a few lines typed there (ended by a line holding only a dot) become
   your first brief, written to the folder (`first-brief.md`, never over a
   file), deposited (`forge briefs push`) and named to the Pilot. The guide
   then says where the Pilot is: `Open Herdr App, machine <host>-control,
   terminal agent.`

The Pilot's session is started by step 6 (`forge team up`); `forge init` only
checks that it runs.

## Coming back later

After closing everything (the machine turned off, Herdr App quit), one command
brings the forge back:

```sh
forge start
```

It starts the local VM if it is stopped, runs `forge team up` only when the
team is not up, syncs Le Studio when the project has a bridge (see
[Import tasks from Le Studio](project.md#import-tasks-from-le-studio)), starts
the Pilot, then opens the console on it (macOS, once
`forge init` has set it up; otherwise it says where the Pilot is in Herdr App).
It installs nothing: a forge that is not fully installed sends you to
`forge init`. `--host <name>` picks another installed host.

`forge init --json`, or `forge init` without a terminal, asks nothing and
prints each step's state (see [Reading the tickets from your machine](reading.md#forge-init---json)).

`forge install` remains the command `forge init` runs, and the one to update a
host (or `forge update`). It provisions the host, logs Claude Code in and
builds the image, then ends on a summary and the line that says what comes
next. It opens nothing.

## Quick start: local

About an hour, most of it waiting for the playbook and the image build. The
VM takes the size `forge init` offers (`forge install` alone: 4 CPUs and
6 GiB), and a sparse 60 GiB disk (about 11 GiB used after the first image
build); change them with `limactl edit` while it is stopped.

Validated on an Apple Silicon Mac. The Ubuntu 24.04 path is
**not yet validated** on a real machine: report what breaks.

### Install the tools on your machine

**macOS:**

```bash
brew install lima ansible terminal-browser
```

**Ubuntu 24.04:** Lima runs its VMs with QEMU and KVM. Lima itself comes from
its release archive (2.1.2 or newer, see https://github.com/lima-vm/lima/releases),
and Ubuntu's own ansible is too old:

```bash
sudo apt install qemu-system-x86 qemu-utils ovmf pipx   # ovmf: the UEFI firmware Lima boots the VM with
sudo usermod -aG kvm "$USER"          # then log out and back in; /dev/kvm must be writable
curl -fsSL https://github.com/lima-vm/lima/releases/download/v2.2.1/lima-2.2.1-Linux-x86_64.tar.gz \
  | sudo tar -C /usr/local -xz
pipx install ansible-core             # 2.20 or newer
```

Install Herdr App and its `hc` from https://herdr.dev. `forge team up` needs
an `hc` of the 0.x line, no older than the minimum forge names
(`HC_MIN_VERSION` in `workstation/src/services/herdr/hc.ts`; `hc --version` shows yours): Herdr
App's own updates within 0.x are fine. It refuses to add machines to Herdr
App with an older `hc`, a 1.x or later one, or an `hc --version` it cannot
read, and says what to do.

To ship a ticket's work and read its pull requests' comments (`forge ship`,
`forge comments`), install the GitHub CLI and log it in (`gh auth login`,
https://cli.github.com). Its `gh-stack` extension is optional
(`gh extension install github/gh-stack`): with it, a ticket's pull requests are
linked as a stack on GitHub.

**Both:** you need git, and an SSH key that GitHub accepts, loaded in the
agent that ssh uses for `github.com` (`ssh-add -L` lists it). The host clones
your repositories with it, through agent forwarding. If that key lives in
another agent (a hardware key's, a password manager's), point `IdentityAgent`
at it in your `~/.ssh/config`, in a `Host github.com` block.

### Run the install

```bash
git clone https://github.com/la-fabrique-ai/runtime.git
cd runtime
./cli/forge install
```

With no option, and no host installed yet, `forge install` sets up the local
VM `forge-local`. It never installs anything on your machine: when a tool is
missing it prints the command to run and stops (`forge init` offers to install
it, after a yes). Run it again afterwards.

It asks little:

- which key is your GitHub key, only when your agent holds several (it uses
  the agent ssh uses for `github.com`);
- whether to add `Include config.d/agent-forge.config` at the top of
  `~/.ssh/config`, so that ssh reads forge's own file. It is not asked when an
  `Include` there already reads that file for every host
  (`Include config.d/*` at the top, or `Include ~/.ssh/config.d/*.config`
  under `Match all` or `Host *`) and forge's values are in effect. Settings
  placed before such an `Include` win over forge's (ssh keeps the first value
  it reads), so forge checks what `ssh -G` resolves for the alias, names each
  setting of yours that wins, and then asks;
- whether to link `~/.local/bin/forge` to the checkout, so `forge` works from
  anywhere (a refusal is asked again on every run);
- whether to turn Herdr App's telemetry off in
  `~/.config/herdr-app/settings.json` (`"telemetry": false`, the other settings
  of that file kept; a refusal is asked again on every run);
- while Herdr App runs, whether to copy the layout it shows, when the app ships
  that layout and it has no forge bar (a refusal is asked again on every run);
- the Claude token, once: either forge runs `claude setup-token` in your
  terminal (it opens your browser to sign in) and reads the token it prints,
  in memory, never in a file; or you paste one you already have (it is not
  echoed). If forge finds no token in what it printed, it asks you to paste
  it. The token lasts a year, covers model requests only and is revocable in
  claude.ai.

In between it does, in order:

1. checks the prerequisites;
2. creates and starts the Lima VM from `host/ansible/lima/forge.yaml` (plain mode:
   no shared folder, no port forwarding besides SSH on `127.0.0.1:60022`, or
   a free port if that one is taken; workspaces live inside the VM);
3. writes the host's inventory, once, and runs the playbook from the checkout
   (see the table below);
4. writes the SSH alias `forge-local` to `~/.ssh/config.d/agent-forge.config`,
   a file that is forge's own, with forge's own `known_hosts`
   (`~/.config/agent-forge/known_hosts`);
5. gives the host your git identity (`user.name`, `user.email`), the one the
   agents' commits carry;
6. stores your Claude token on the host, unless it is already there
   (`~/.config/agent-forge/claude-token`, mode 600); every new container gets
   its own copy, as a file only the agent can read;
7. runs `forge setup` there: forge's Incus objects, the egress proxy and its
   allowlist when Incus is recent enough (see
   [Strict egress mode](executors.md#strict-egress-mode));
8. builds `agent-base` (about 10 minutes) when it is missing or older than the
   checkout's image inputs;
9. turns Herdr App's telemetry off, if you say yes: it is a setting of your
   machine's app, not of the host; and, if the layout Herdr App shows is one it
   ships, copies it so that the forge bar can anchor there (see
   [the forge mod](commands.md#see-the-project-take-a-hand)). A no to one of
   these questions, or to linking `~/.local/bin/forge`, is remembered and not
   asked again: the summary lists it, and `forge install --ask-again` asks
   again;
10. prints a summary, then what comes next: `forge team up`, or
   `forge project` first ([Set up a project](project.md#set-up-a-project)).

What step 3 writes and replays, under `~/.config/agent-forge/hosts/<name>/`
(`<name>` is `forge-local` for the local VM):

| What forge install changes | Written | Your edits | Replayed |
|---|---|---|---|
| `inventory.yml`, the host's inventory | Once, at the first install | Kept | The playbook runs again on every `forge install` of a finished host, and on a resume after a failure when either inventory changed since the last deployment (for a cloud host, the playbooks of the host and of its relay) |
| `relay-inventory.yml`, the relay's inventory (a cloud host has a relay) | Once, at the first install | Kept | Same as the host's inventory: the playbooks (the relay's too) run again, whichever of the two files you edited, including after a run that failed at the relay step |

After editing an inventory, run `forge install` again (`forge install --host
<name>` for a remote host).

A run that fails stops with the step to fix; run `forge install` again and it
resumes. `forge install` refuses a `forge-local` Lima VM or a `Host` entry it
did not create, and says what to remove.

With a touch-to-use hardware key, a first install asks for about a dozen
touches: one per SSH connection. Once installed, one touch opens a connection
that every later command reuses for 8 hours after its last use
(`forge install --ssh-persist 2h` changes the duration). `forge team up` and
`forge team sync`, which forward your agent, open their own connection: one
touch each.

#### What `forge install` changes on your machine

| Path | What | Mode | Asked |
|---|---|---|---|
| `~/.config/agent-forge/hosts.json` | The hosts this machine installed | 0600 | No |
| `~/.config/agent-forge/hosts/<name>/` | Per host: `inventory.yml`, the generated inventory, and for a cloud host `relay-inventory.yml`, its relay's, both written once (your edits are kept; they apply when you run `forge install` again, `forge install --host <name>` for a remote host, which replays the playbook), and `forge-key.pub`, the public half of your GitHub key | 0700; 0600 and 0644 | No |
| `~/.config/agent-forge/known_hosts` | forge's own `known_hosts`: the hosts' keys, for the alias and for Ansible | Written by ssh | No |
| `~/.local/share/agent-forge/collections` | The Ansible collections the playbook needs | Written by `ansible-galaxy` | No |
| `~/.ssh/config.d/agent-forge.config` | forge's own SSH file: one block per host, rewritten on every run | 0600; 0700 for a directory forge creates | No |
| `~/.ssh/forge-cm/` | The sockets of the shared SSH connections (see `ControlMaster` below) | 0700 | No |
| `~/.ssh/config` | One line at the top, `Include config.d/agent-forge.config`, and a blank line before your own first line, only when no `Include` there reads forge's file for every host with forge's values in effect. Nothing else changes | Kept; 0600 if forge creates it | Yes |
| `~/.config/herdr-app/settings.json` | `"telemetry": false`, the file's other settings kept; a file that is not a JSON object is left alone | 0644 if forge creates it | Yes |
| `~/.local/bin/forge` | A link to the checkout's `cli/forge` | A link | Yes |

forge creates `~/.config/agent-forge` 0700. A `~/.ssh/config.d/agent-forge` that
an earlier forge wrote (it starts with forge's header line) counts as forge's
own, and is removed once ssh reads the new file: until then it keeps the alias
working. Any other file of that name stays.

forge's SSH file, for `forge-local`:

```
# Managed by forge install: edits are overwritten.

Host forge-local
  HostName 127.0.0.1
  Port 60022
  User forge
  HostKeyAlias forge-local
  StrictHostKeyChecking accept-new
  UserKnownHostsFile ~/.config/agent-forge/known_hosts
  IdentityFile ~/.config/agent-forge/hosts/forge-local/forge-key.pub
  IdentitiesOnly yes
  ForwardAgent yes
  ControlMaster auto
  ControlPath ~/.ssh/forge-cm/%C
  ControlPersist 8h
```

- forge writes your home's full path where this shows `~`.
- `HostKeyAlias` and `accept-new`: the VM's port and host key change when it
  is recreated, so its key is pinned under a stable name. A remote host's
  block has neither: OpenSSH asked about its key at the first connection.
- `IdentityFile` names the public half of your GitHub key, which stays in
  your agent; `IdentitiesOnly` offers only that key.
- An `IdentityAgent` line comes before `ForwardAgent` when your ssh uses
  another agent than `SSH_AUTH_SOCK`'s for `github.com`.
- `ControlMaster`, `ControlPath`, `ControlPersist`: one connection per host,
  shared by forge's commands and Herdr App's machines, opened by the first and kept for the
  time `ControlPersist` says (`forge install --ssh-persist` sets it). While it
  lives, a program running under your account can open sessions on the host
  without a touch. Signatures with your forwarded agent still ask for one each.
- `ForwardAgent yes`: the host clones and fetches your repositories with your
  agent. Containers never get it. forge's own commands turn it off, except
  `forge team up` and `forge team sync`, which keep out of the shared
  connection: OpenSSH forwards the agent through it only if the command that
  opened it did.

The tools write their own files: Lima keeps the VM in `~/.lima/forge-local`
(and its SSH key, which the inventory uses, in `~/.lima/_config`), and
Ansible its own in `~/.ansible`.

#### To undo

Fetch the work you want first: the local VM's workspaces live inside it.

```bash
limactl stop forge-local                 # if it is running
limactl delete forge-local
limactl prune                            # Lima's cache of downloaded images, for every VM
rm -r ~/.config/agent-forge ~/.local/share/agent-forge
rm ~/.ssh/config.d/agent-forge.config
rm ~/.local/bin/forge                    # if it is forge's link
```

`~/.config/agent-forge` also holds `known_hosts.old`, which `ssh-keygen -R`
leaves when forge forgets a VM's keys. Then remove what forge added to your
own files, if it did: the `Include config.d/agent-forge.config` line at the
top of `~/.ssh/config` (and an `Include config.d/agent-forge` line left by a
pre-release run, with `~/.ssh/config.d/agent-forge` if it is still there),
and `"telemetry": false` in `~/.config/herdr-app/settings.json` if you
said yes. Herdr App's machines named `forge-local-…` go with
`hc machine rm <name>`. A remote VM is deleted at your provider. `~/.lima/_config` and `~/.ansible` belong to
Lima and Ansible, which may use them for other things.

### The local VM day to day

- `limactl stop forge-local` / `limactl start forge-local`. Agents stop with
  the VM; after a start, the containers start again by themselves, the
  orchestrator with them, and it hands the missions out again (a lost session
  is resumed on its branch). `forge team up` is not needed for that.
- To start over: fetch every branch you want first (workspaces live in the
  VM), then `limactl delete forge-local`. The next `forge install` offers to
  forget the old VM and installs a new one.

## Remote host

The same install, on a VM that you create:

1. **The VM.** Ubuntu 26.04, at least 2 vCPU, 4 GB of memory and a 40 GB disk
   (more for several agents), with an admin account that has passwordless
   sudo and that your key can log in to (`ubuntu` on most cloud images). Let
   SSH (port 22) through the provider's firewall.
2. **The install**, from a checkout: `./cli/forge init`, then "another
   machine" and its address; or, directly, with the VM's address:

   ```bash
   ./cli/forge install --remote 203.0.113.10
   ```

   The prerequisites are the local ones, without Lima. It asks:
   - the host's name, `forge-<name>` (as `forge-acme`), which is also its SSH
     alias;
   - the admin account (default `ubuntu`);
   - the exposure: `public` for a cloud VM, `lan` for a machine on your
     network;
   - your forge user on the host (default: your login on this machine);
   - whether the host can start VMs for executors (default no): yes installs
     QEMU, the full `incus` package, which adds it to `incus-base`. It is for a
     machine dedicated to agents that run Incus, Lima or the playbook's tests,
     and it needs `/dev/kvm` on the machine (nested virtualisation on a cloud
     VM). A cloud host (`forge cloud create`) is asked the same;
   - the key the admin account accepts: your GitHub key, or a private key
     file.

   Then it follows the steps of the local install. The first connection shows
   OpenSSH's own host-key question: check the fingerprint with your provider
   before you answer. If that first connection never succeeds, the next
   `forge install --host forge-acme` offers to retry or to forget your
   answers. An admin account with a sudo password, or other playbook options:
   see "Installing by hand" in `host/ansible/README.md`.

   If you connect over Tailscale and preflight reports that the SSH address
   belongs to a different interface, add `forge_ssh_interface: tailscale0`
   under `all.vars` in `~/.config/agent-forge/hosts/forge-acme/inventory.yml`
   (use your host's name). Run `forge install --host forge-acme` again.
   Containers still use the host's external interface for Internet access.

   To give an installed host VM support, add `incus_vm_support: true` under
   `all.vars` in its inventory, then run `forge install --host forge-acme`
   again: the playbook installs the full `incus` package. Setting it back to
   false does not remove QEMU from the host, which can still start VMs: see
   "VM support" in `host/ansible/README.md` to take it away.

`forge team up --host forge-acme` builds its project, and
`forge fetch --host forge-acme` fetches its work (see
[Get the work back](tickets.md#get-the-work-back)). With several hosts
installed, a command without `--host` asks which one. `forge install`
with no option goes to `forge-local` when it is listed, and asks which host
only when just remote hosts are listed.

## Updating

`git pull`, then `forge update`: see [Updating](updating.md).

## Uninstalling

From your machine, in the Runtime checkout:

- `forge remove [--host <name>]` uninstalls one machine from this computer.
  It first reads the host's tickets: while one that is neither `done` nor
  `cancelled` holds a sub-task `done` or `in-dev`, it refuses and names the
  tickets. It reads the tickets on the host, not what your clone has, so the
  refusal stays after a fetch: `forge fetch <ticket>` brings each ticket's
  work to your clone, then `--force` removes the host, after a question that
  names them. A
  host that does not answer is refused the same way, as forge cannot tell.
  Then it shows what it will delete and asks: for the local host, the Lima VM
  and everything in it; for every host, its folder under
  `~/.config/agent-forge/hosts/`, its SSH alias, its keys in forge's
  `known_hosts` and its Herdr App machines. Its shared SSH connection is
  closed first (`ssh -O exit`).
- `forge destroy` uninstalls forge from this computer: it offers to remove
  each machine as `forge remove` does (a machine you keep stops it there),
  then shows what forge put on this computer and asks once more: its
  configuration and data folders, `~/.ssh/config.d/agent-forge.config`, the
  `Include` line it added to `~/.ssh/config` (that line only), the
  `~/.local/bin/forge` link when it points to this checkout, and the forge
  mod of Herdr App.

Neither runs anything without a terminal to ask at. Neither undoes:

- what forge installed on a remote machine, which is left as it is and
  listed: the forge user and its home, forge under `/opt/agent-forge`, Incus
  with its containers, the firewall table `inet forge_host`, fail2ban, the SSH
  hardening;
- a cloud host's AWS resources: `forge remove` refuses a cloud host while its
  OpenTofu state holds any. `forge cloud destroy --host <name>` destroys them
  (see the [contributor model](contributor-model.md)), then `forge remove`
  forgets the host;
- the tools (Lima, Ansible, `gh`, Herdr App), your clones, and this checkout;
- Herdr App's telemetry setting, and a layout copied for the forge bar.

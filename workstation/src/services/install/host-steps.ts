// Host account and runtime steps of `forge install`, run from the laptop over
// the SSH alias: git identity, Claude login (or a cloud host's Claude token),
// `forge setup`, `agent-base` image; and a cloud host's relay credentials, as
// the admin.
import { closeSync, constants, createReadStream, existsSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { ForgeError, mustSucceed } from "../../../../shared/src/system/context.ts";
import { CLAUDE_TOKEN_FILE, CODEX_AUTH_FILE, OPENCODE_AUTH_FILE } from "../../../../shared/src/config/agent.ts";
import type { Context } from "../../../../shared/src/system/context.ts";
import { adminAttach, adminExec, answered, HostUnreachable, remoteAttach, remoteExec as rawRemoteExec } from "../host/remote.ts";

// Les étapes de l'hôte : un hôte qui ne répond pas (255) est HostUnreachable.
const remoteExec: typeof rawRemoteExec = async (ctx, host, ...rest) => answered(host, await rawRemoteExec(ctx, host, ...rest));
import type { LaptopHost } from "../host/state.ts";

type Identity = { name: string; email: string };

const trimmed = (r: { code: number; stdout: string }): string => (r.code === 0 ? r.stdout.trim() : "");

async function laptopIdentity(ctx: Context): Promise<Identity> {
  const read = async (key: string, label: string): Promise<string> => {
    const v = trimmed(await ctx.exec(["git", "config", "--global", key]));
    if (v) return v;
    const answer = (await ctx.prompt.ask(`git ${label} for the commits of the agents`))?.trim();
    if (!answer) throw new ForgeError(`git ${key} is not set on this machine: run git config --global ${key} <value>`);
    return answer;
  };
  return { name: await read("user.name", "name"), email: await read("user.email", "email") };
}

async function hostIdentity(ctx: Context, host: LaptopHost): Promise<Identity> {
  return {
    name: trimmed(await remoteExec(ctx, host, ["git", "config", "--global", "user.name"])),
    email: trimmed(await remoteExec(ctx, host, ["git", "config", "--global", "user.email"])),
  };
}

// The agents commit as the host's git identity: copy the laptop's when the host
// has none, and never overwrite a different one without asking.
export async function ensureGitIdentity(ctx: Context, host: LaptopHost): Promise<"set" | "already"> {
  const mine = await laptopIdentity(ctx);
  const theirs = await hostIdentity(ctx, host);
  if (theirs.name === mine.name && theirs.email === mine.email) return "already";
  if (theirs.name && theirs.email) {
    const pick = await ctx.prompt.pick(
      `the host's git identity is ${theirs.name} <${theirs.email}>, this machine's is ${mine.name} <${mine.email}>`,
      ["keep the host's", "replace it with this machine's"],
    );
    if (pick !== 2) return "already";
  }
  await mustSucceed("git config user.name on the host", remoteExec(ctx, host, ["git", "config", "--global", "user.name", mine.name]));
  await mustSucceed("git config user.email on the host", remoteExec(ctx, host, ["git", "config", "--global", "user.email", mine.email]));
  return "set";
}

// A host's Claude credential (spec §5.3, DX 5 decision 20): a `claude setup-token` token,
// one year, model requests only, revocable in claude.ai (Settings > Claude
// Code). Relative to the forge user's home; the agent's launcher reads it.
const TOKEN = /^[A-Za-z0-9._~+/=-]+$/;

// Got by `claude setup-token`, run here by forge (it signs in through the
// browser), or pasted at a prompt that does not echo it; then written on the
// host through ssh's stdin: never in an argv, a printed line or a file on this
// machine. An error never quotes it.
export async function ensureClaudeToken(ctx: Context, host: LaptopHost, capture: (ctx: Context) => Promise<string | null> = captureSetupToken): Promise<"stored" | "already"> {
  if ((await remoteExec(ctx, host, ["test", "-s", CLAUDE_TOKEN_FILE])).code === 0) return "already";
  return (await storeClaudeToken(ctx, host, { capture, codexOnly: true })) ? "stored" : "already";
}

// Asks for a token and writes it on the host, replacing one already there
// (forge add claude). `codexOnly`: forge install also offers to go without one,
// for a host that runs Codex only (forge add codex); false is then returned.
export async function storeClaudeToken(
  ctx: Context, host: LaptopHost,
  opts: { capture?: (ctx: Context) => Promise<string | null>; codexOnly?: boolean; again?: string } = {},
): Promise<boolean> {
  const capture = opts.capture ?? captureSetupToken;
  const again = opts.again ?? "run forge install again";
  const how = await ctx.prompt.pick(`Claude Code on ${host.name} needs a token (claude setup-token: one year, model requests only)`, [
    "get one now: forge runs claude setup-token here, which opens your browser",
    "paste one I already have",
    "stop here",
    ...(opts.codexOnly ? ["none: this host runs Codex only (forge add codex)"] : []),
  ]);
  if (how === 4) return false;
  if (how === null || how === 3) throw new ForgeError(`no Claude token given: ${again}, or paste the token claude setup-token prints`);
  let token = how === 1 ? await capture(ctx) : null;
  if (how === 1 && token === null) ctx.out("forge did not find the token in what claude setup-token printed: paste it.");
  token ??= ((await ctx.prompt.askSecret("Claude token")) ?? "").trim();
  if (!token) throw new ForgeError("no Claude token given: paste the token claude setup-token prints");
  if (!TOKEN.test(token)) {
    throw new ForgeError("that is not a Claude token (letters, digits and . _ ~ + / = - only, no spaces): paste only what claude setup-token prints");
  }
  await mustSucceed("writing the Claude token on the host", remoteExec(ctx, host,
    // chmod as well: umask narrows a new file only, not one already there.
    ["sh", "-c", `umask 077 && mkdir -p .config/agent-forge && cat > ${CLAUDE_TOKEN_FILE} && chmod 600 ${CLAUDE_TOKEN_FILE}`],
    `${token}\n`));
  return true;
}

// A host's Codex login: the auth.json `codex login` writes on this machine
// (a ChatGPT sign-in, or an API key through `codex login --with-api-key`),
// copied to the host through ssh's stdin, then into each container that runs
// Codex. Relative to the forge user's home.

export function localCodexAuthPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.CODEX_HOME ?? join(homedir(), ".codex"), "auth.json");
}

// Reads this machine's Codex login, checks that it is a JSON object, and writes
// it on the host. Never prints it.
export async function storeCodexAuth(ctx: Context, host: LaptopHost, path = localCodexAuthPath()): Promise<void> {
  await storeToolLogin(ctx, host, path, CODEX_AUTH_FILE, {
    label: "Codex", login: "codex login, or codex login --with-api-key", again: "codex login",
  });
}

// A host's OpenCode login: the auth.json `opencode auth login` writes on this
// machine (one entry per provider: an API key, or OAuth tokens), copied to the
// host, then into each container that runs OpenCode. Relative to the forge
// user's home.

// OpenCode keeps it in its data folder: $XDG_DATA_HOME/opencode, else
// ~/.local/share/opencode, on macOS too.
export function localOpencodeAuthPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "opencode", "auth.json");
}

export async function storeOpencodeAuth(ctx: Context, host: LaptopHost, path = localOpencodeAuthPath()): Promise<void> {
  await storeToolLogin(ctx, host, path, OPENCODE_AUTH_FILE, {
    label: "OpenCode", login: "opencode auth login", again: "opencode auth login",
  });
}

async function storeToolLogin(
  ctx: Context, host: LaptopHost, path: string, dest: string, t: { label: string; login: string; again: string },
): Promise<void> {
  if (!existsSync(path)) {
    throw new ForgeError(`${path} not found: sign in to ${t.label} on this machine first (${t.login}), then run this again.`);
  }
  const text = readFileSync(path, "utf8");
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { parsed = null; }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new ForgeError(`${path} is not the JSON file ${t.again} writes: sign in again with ${t.again}.`);
  }
  await mustSucceed(`writing the ${t.label} login on the host`, remoteExec(ctx, host,
    ["sh", "-c", `umask 077 && mkdir -p .config/agent-forge && cat > ${dest} && chmod 600 ${dest}`],
    text));
}

// claude setup-token needs a terminal (its screen, the code pasted back from the
// browser): it runs under script(1), in the operator's terminal, and script
// copies what it prints into a named pipe that forge reads in memory. The pipe
// sits in a private directory and holds nothing on disk; it is removed after.
export async function captureSetupToken(ctx: Context): Promise<string | null> {
  const dir = mkdtempSync(join(tmpdir(), "forge-setup-token-"));
  try {
    const fifo = join(dir, "out");
    if ((await ctx.exec(["mkfifo", "-m", "600", fifo])).code !== 0) return null;
    // forge holds a write end of its own while script runs: the reader opens at
    // once and ends only once both are closed, even if script never opens the pipe.
    const probe = openSync(fifo, constants.O_RDONLY | constants.O_NONBLOCK);
    const own = openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK);
    const chunks: Buffer[] = [];
    const stream = createReadStream(fifo);
    stream.on("data", (c) => chunks.push(typeof c === "string" ? Buffer.from(c) : c));
    const read = new Promise<void>((resolve) => { stream.on("error", () => resolve()); stream.on("close", () => resolve()); });
    await new Promise<void>((resolve) => { stream.once("open", () => resolve()); stream.once("error", () => resolve()); });
    closeSync(probe);
    // -F (macOS) and -f (Linux) flush each write into the pipe.
    const argv = process.platform === "darwin"
      ? ["script", "-q", "-F", fifo, "claude", "setup-token"]
      : ["script", "-q", "-f", "-c", "claude setup-token", fifo];
    await ctx.attach(argv);
    closeSync(own);
    await read;
    return tokenFromTranscript(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// The token in what claude setup-token printed: its terminal sequences removed,
// the last sk-ant-oat01-… and the lines it wraps onto (only token characters).
export function tokenFromTranscript(text: string): string | null {
  const plain = text
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "") // OSC (titles, links)
    .replace(/\x1b\[\d*[CG]/g, " ") // cursor forward or to a column: a gap
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "") // other CSI
    .replace(/\x1b[@-_]/g, "")
    .replace(/\r/g, "");
  const lines = plain.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = /sk-ant-oat01-[A-Za-z0-9_-]*/.exec(lines[i]);
    if (!m) continue;
    let token = m[0];
    // Only a token that runs to the end of its line goes on onto the next ones.
    if (lines[i].slice(m.index + token.length).trim() === "") {
      for (let j = i + 1; j < lines.length && /^[A-Za-z0-9_-]+$/.test(lines[j].trim()); j++) token += lines[j].trim();
    }
    return token.length >= 40 && TOKEN.test(token) ? token : null;
  }
  return null;
}

// The bot's GitHub token on the relay (contributor/src/relay/paths.ts). Like
// config.json, root:forge-relay 0640: the service reads it and cannot change
// it. Written to a temporary file next to it, then renamed: a token is never
// half there. `cat`, not `install /dev/stdin`, which uutils' install (Ubuntu
// 26.04) may refuse, stdin being no regular file. Fixed paths only, nothing
// in the script comes from outside; the token arrives on stdin.
const RELAY_TOKEN_FILE = "/etc/forge-relay/github-token";
const WRITE_RELAY_TOKEN = `umask 077 && cat > ${RELAY_TOKEN_FILE}.new && chown root:forge-relay ${RELAY_TOKEN_FILE}.new && ` +
  `chmod 0640 ${RELAY_TOKEN_FILE}.new && mv -f ${RELAY_TOKEN_FILE}.new ${RELAY_TOKEN_FILE}`;
// A classic personal access token: only those can open pull requests and
// comment on a public repository another account owns, the upstream (spec
// §5.4). The token is for GitHub's API only: the relay pushes over SSH.
const BOT_TOKEN = /^ghp_[A-Za-z0-9]{36}$/;

// The relay's credentials (spec §5.7), by the admin's SSH to the relay: the
// bot's token, pasted at a prompt that does not echo it and written through
// ssh's stdin, like the Claude token (never in an argv, a printed line, a
// file on this machine or an error); then `forge-relay setup`, which checks
// the token, creates the bot's fork, and checks that the two keys relay.yml
// made, the push key and the signing key, are registered on the bot's
// account. It exits non-zero until the maintainer has done what it prints,
// such as registering those keys.
// This step is not recorded yet whenever it runs, so a token already stored
// may be one the setup refused (wrong scopes, another account) or one revoked
// since: the maintainer keeps it or pastes a new one.
export async function ensureRelayCredentials(ctx: Context, host: LaptopHost): Promise<"stored" | "already"> {
  const relay = host.relayAddress;
  if (!relay) throw new ForgeError(`${host.name} has no relay address yet: run forge cloud create --host ${host.name}`);
  const stored = (await adminExec(ctx, host, relay, ["sudo", "test", "-s", RELAY_TOKEN_FILE])).code === 0;
  const replace = stored &&
    (await ctx.prompt.pick("A bot token is already stored on the relay", ["keep it", "paste a new one"])) === 2;
  if (!stored || replace) await storeBotToken(ctx, host, relay);
  if ((await adminAttach(ctx, host, relay, ["sudo", "-u", "forge-relay", "/usr/local/bin/forge-relay", "setup"])) !== 0) {
    throw new ForgeError(
      `the relay's setup is not complete: do what it says above, then run forge cloud create --host ${host.name} again; ` +
      `if the token itself was refused, run forge cloud create --host ${host.name} again and choose to paste a new one`,
    );
  }
  return !stored || replace ? "stored" : "already";
}

async function storeBotToken(ctx: Context, host: LaptopHost, relay: string): Promise<void> {
  ctx.out("The relay publishes as the bot, a GitHub account of its own. On GitHub:");
  ctx.out("  1. create the bot's account, with two-factor authentication on; never make it a collaborator of the repository;");
  ctx.out("  2. as the bot, create a classic personal access token with only the public_repo scope, and no expiration.");
  ctx.out("The relay creates the bot's fork itself, then prints two keys to register on the bot's account:");
  ctx.out("an Authentication Key, for its pushes, and a Signing Key, for its commit signatures.");
  const token = ((await ctx.prompt.askSecret("Bot token")) ?? "").trim();
  if (!token) throw new ForgeError("no bot token given: paste the bot's classic personal access token");
  if (!BOT_TOKEN.test(token)) {
    throw new ForgeError("that is not a classic GitHub token (ghp_ then 36 letters and digits): create a classic personal access token, not a fine-grained one");
  }
  await mustSucceed("writing the bot's token on the relay",
    adminExec(ctx, host, relay, ["sudo", "sh", "-c", WRITE_RELAY_TOKEN], `${token}\n`));
}

export async function runSetup(ctx: Context, host: LaptopHost): Promise<void> {
  const code = await remoteAttach(ctx, host, ["forge-host", "setup"]);
  // 255 : ssh n'a pas atteint l'hôte.
  if (code === 255) throw new HostUnreachable(`${host.name} does not answer: ssh ${host.name} failed (exit code 255)`);
  if (code !== 0) throw new ForgeError("forge setup failed on the host: fix the error above");
}

// The images a host builds: agent-base, and agent-base-vm on a host that
// starts VM executors (#347). Each carries its own stamp.
export type ImageKind = "container" | "vm";
export const imageName = (kind: ImageKind): string => (kind === "vm" ? "agent-base-vm" : "agent-base");
export const hostImages = (host: LaptopHost): ImageKind[] => (host.vmSupport === true ? ["container", "vm"] : ["container"]);
const vmFlag = (kind: ImageKind): string[] => (kind === "vm" ? ["--vm"] : []);

// Does the host's image predate the last change to what builds it? When
// the checkout cannot answer, "ask": better than 10 minutes of silent build.
export async function imageDecision(
  ctx: Context, host: LaptopHost, checkout: string, kind: ImageKind = "container",
): Promise<"build" | "fresh" | "ask"> {
  const image = (await remoteExec(ctx, host, ["forge-host", "image", "commit", ...vmFlag(kind)])).stdout.trim();
  if (!image) return "build";
  const git = (...args: string[]) => ctx.exec(["git", "-C", checkout, ...args]);
  if ((await git("cat-file", "-e", `${image}^{commit}`)).code !== 0) return "ask";
  const log = await git("log", "-1", "--format=%H", "--", "host/ansible/image.yml", "host/ansible/roles/forge_image", "host/src/commands/runtime/image-build.ts",
    "ansible/image.yml", "ansible/roles/forge_image", "cli/lib/commands/image.ts", "cli/lib/commands/image-build.ts");
  const last = log.code === 0 ? log.stdout.trim() : "";
  if (!last) return "ask";
  // 0 = ancestor, 1 = not; anything else is a git error (shallow clone, ...).
  const { code } = await git("merge-base", "--is-ancestor", last, image);
  return code === 0 ? "fresh" : code === 1 ? "build" : "ask";
}

export async function ensureImage(ctx: Context, host: LaptopHost, checkout: string): Promise<"built" | "fresh"> {
  let built = false;
  for (const kind of hostImages(host)) {
    let decision = await imageDecision(ctx, host, checkout, kind);
    if (decision === "ask") {
      const pick = await ctx.prompt.pick(`${imageName(kind)} was built from a commit this checkout does not know`,
        ["rebuild it (about 10 minutes)", "keep it"]);
      decision = pick === 1 ? "build" : "fresh";
    }
    if (decision === "fresh") continue;
    if (answered(host, { code: await remoteAttach(ctx, host, ["forge-host", "image", "build", ...vmFlag(kind)], true) }).code !== 0) {
      throw new ForgeError(`the image build failed (${imageName(kind)})`);
    }
    built = true;
  }
  return built ? "built" : "fresh";
}

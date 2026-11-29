/** The comment that marks a deployment's lines in authorized_keys, so only they are replaced. */
export function keyTag(deploymentId: string): string {
  return `paseo-remote-deploy:${deploymentId}`;
}

/**
 * The key's comment: its tag, then the deployment's machine. A home shared between machines
 * holds one authorized_keys for all of them, and the name tells their lines apart when you edit
 * it. Only the tag is matched, so lines from before the name are still replaced.
 */
export function keyComment(deploymentId: string, machine: string): string {
  const name = machine.replace(/[^A-Za-z0-9._-]/gu, "");
  return name ? `${keyTag(deploymentId)} ${name}` : keyTag(deploymentId);
}

export interface OpenSshVersion {
  major: number;
  minor: number;
}

/** Reads `OpenSSH_9.2p1` and the like, from `sshd -V` or `ssh -V`. */
export function parseOpenSshVersion(text: string | undefined): OpenSshVersion | null {
  const match = /OpenSSH_(\d+)\.(\d+)/u.exec(text ?? "");
  return match ? { major: Number(match[1]), minor: Number(match[2]) } : null;
}

function atLeast(version: OpenSshVersion, major: number, minor: number): boolean {
  return version.major > major || (version.major === major && version.minor >= minor);
}

/** `restrict` arrived in OpenSSH 7.2; without it a key cannot be limited to forwarding alone. */
export function supportsRestrict(version: OpenSshVersion | null): boolean {
  return version === null || atLeast(version, 7, 2);
}

/** `permitlisten` arrived in OpenSSH 7.8; an older sshd rejects a line that has it. */
export function supportsPermitListen(version: OpenSshVersion | null): boolean {
  return version === null || atLeast(version, 7, 8);
}

/**
 * One authorized_keys line that only forwards to the daemon:
 * - `restrict` turns off every forwarding, terminals, agent and X11 forwarding and ~/.ssh/rc;
 * - `port-forwarding` turns TCP forwarding back on, and `permitopen` limits it to the daemon's
 *   port on loopback, which is where Paseo's `ssh -W` and the app's tunnel connect;
 * - `permitlisten` on port 1, which an unprivileged account cannot bind, stops `ssh -R` from
 *   listening on a port, such as the daemon's while it is down; sshd has no value that means none;
 * - `command="false"` runs nothing a session asks for (`false` is a builtin of every common shell,
 *   and macOS has no /bin/false);
 * - `from`, when given, limits the addresses it is accepted from.
 */
export function authorizedKeyLine(input: {
  publicLine: string;
  daemonPort: number;
  blockListen: boolean;
  from: string | null;
  comment: string;
}): string {
  const options = [
    "restrict",
    "port-forwarding",
    `permitopen="127.0.0.1:${input.daemonPort}"`,
    ...(input.blockListen ? ['permitlisten="127.0.0.1:1"'] : []),
    'command="false"',
    ...(input.from ? [`from="${input.from}"`] : []),
  ];
  return `${options.join(",")} ${input.publicLine} ${input.comment}`;
}

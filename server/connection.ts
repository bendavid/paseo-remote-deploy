import { createHash } from "node:crypto";
import { parseSshDestination } from "../shared/form";

/**
 * The saved-host connection Paseo opens through `ssh -W 127.0.0.1:<daemonPort>`. With an
 * identity file, Paseo logs in with that key alone (`-o IdentitiesOnly=yes -i <file>`).
 */
export function sshConnection(input: {
  destination: string;
  sshPort: number | null;
  daemonPort: number;
  password: string;
  identityFile?: string | null;
}): string {
  const parsed = parseSshDestination(input.destination);
  if (typeof parsed === "string") throw new Error(parsed);
  const user = parsed.user ? `${encodeURIComponent(parsed.user)}@` : "";
  const host =
    parsed.host.includes(":") && !parsed.host.startsWith("[") ? `[${parsed.host}]` : parsed.host;
  const port = input.sshPort ? `:${input.sshPort}` : "";
  const query = new URLSearchParams({
    daemonPort: String(input.daemonPort),
    password: input.password,
  });
  if (input.identityFile) query.set("identityFile", input.identityFile);
  return `ssh://${user}${host}${port}?${query.toString()}`;
}

/** Adds the daemon password to the `relay://` URI that `paseo daemon pair --json` prints. */
export function relayConnection(connectionUri: string, password: string): string {
  const url = new URL(connectionUri);
  if (url.protocol !== "relay:") throw new Error("The pairing offer is not a relay:// URI");
  url.searchParams.set("password", password);
  return url.toString();
}

const APP_URL = "https://app.paseo.sh";

/**
 * A link that adds the host with its password, in the app or by scanning: the relay connection in
 * the `#connect=` fragment of the app address the remote daemon's own pairing link uses.
 */
export function pairingLink(connection: string, daemonPairingUrl: string | null): string {
  let base = APP_URL;
  try {
    if (daemonPairingUrl) {
      const url = new URL(daemonPairingUrl);
      if (url.protocol === "https:" || url.protocol === "http:") base = url.origin + url.pathname;
    }
  } catch {
    // Paseo's web app, as the daemon uses by default.
  }
  return `${base.replace(/\/+$/u, "")}/#connect=${encodeURIComponent(connection)}`;
}

/** Paseo's default daemon port, which an `#ssh=` link leaves out. */
const DEFAULT_DAEMON_PORT = 6767;

/** What a device needs to add the host over SSH from a link. */
export interface SshLink {
  user: string;
  /** A host name or address, IPv6 without brackets. */
  host: string;
  /** Null for 22. */
  port: number | null;
  daemonPort: number;
  /** The host's public key as its .pub file starts: `<type> <base64>`. */
  hostKey: string;
  password: string;
  /** The 32-byte seed of an Ed25519 login key for the device, or null for its own key. */
  loginKeySeed: Buffer | null;
}

/**
 * The app's `#ssh=` link, the same text Paseo's `buildSshConnectionLink` produces: an
 * `ssh://user@host[:port]` target with the host key, password and optional login key as options.
 */
export function sshLink(link: SshLink, appBaseUrl = APP_URL): string {
  const host = link.host.includes(":") ? `[${link.host}]` : link.host;
  const port = link.port === null || link.port === 22 ? "" : `:${link.port}`;
  const url = new URL(`ssh://${encodeURIComponent(link.user)}@${host}${port}`);
  if (link.daemonPort !== DEFAULT_DAEMON_PORT) {
    url.searchParams.set("daemonPort", String(link.daemonPort));
  }
  url.searchParams.set("hostKey", link.hostKey);
  url.searchParams.set("password", link.password);
  if (link.loginKeySeed) {
    url.searchParams.set("key", `ssh-ed25519:${link.loginKeySeed.toString("base64url")}`);
  }
  return `${appBaseUrl.replace(/\/+$/u, "")}/#ssh=${encodeURIComponent(url.toString())}`;
}

/**
 * Identifies one deployment among the hosts this plugin saved, so redeploying the same remote
 * home updates its registration instead of adding a second one.
 */
export function deploymentSourceKey(input: {
  destination: string;
  sshPort: number | null;
  paseoHome: string;
}): string {
  const key = `deploy:${input.destination}:${input.sshPort ?? 22}:${input.paseoHome}`;
  if (key.length <= 256) return key;
  return `deploy:${createHash("sha256").update(key).digest("hex")}`;
}

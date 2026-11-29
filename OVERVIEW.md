Remote Deploy installs a Paseo daemon in your account on another machine over SSH and saves that machine as a connected host of the daemon running the plugin. You don't need root, and the machine doesn't need Node.js.

## What it does

Open **Remote Deploy** in the sidebar, enter an SSH destination (`user@host`, or a `Host` alias from `~/.ssh/config`) and press Deploy. The plugin runs `ssh` on the daemon's machine, so that machine's SSH config, keys and agent apply. Passwords, key passphrases and new host keys are asked in the app.

On the remote machine it:

- downloads the newest Node.js 24 for that platform from nodejs.org and checks its published SHA-256, using the glibc 2.17 build on older x64 Linux systems;
- installs `@getpaseo/cli` into that Node.js directory using npm, so the daemon's own self-update keeps working;
- generates a random daemon password on the remote machine with Paseo's own code, which stores only its hash, and picks a loopback port, 6767 when free. The password comes back over SSH and is never placed in a command line, environment variable or file on the remote;
- starts the daemon with your login shell's `PATH`, with that Node.js first, so the Paseo CLI, npm and plugins never run on an older system Node.js. Agents and terminals inherit it too, unless your shell's startup files reorder `PATH`;
- keeps the daemon running after you log out and starts it again after a reboot (see below).

Then it saves the host, with its password, on the daemon running the plugin. Connected apps list it as a host of that daemon.

Before anything is downloaded, the plugin lists what it will fetch and from where (Node.js from nodejs.org, Paseo and its dependencies from the npm registry configured for your account on that machine) and asks. Declining leaves the machine as it was. To pick the Node.js release, the daemon running the plugin reads the release lists on nodejs.org, or unofficial-builds.nodejs.org for old glibc systems; the remote machine downloads the archive itself.

## SSH or relay

The host is saved as an SSH connection by default. Paseo keeps that link open with `ssh -o BatchMode=yes`, which cannot ask for a password, so it needs SSH key login, or a dedicated key (below). The plugin checks key login before installing anything. If key login fails, you can cancel, or install and add the host through Paseo's end-to-end encrypted relay instead. Choosing relay up front skips the check: the remote daemon connects out to the relay and no SSH is needed after setup. An SSH deploy can also turn on **Enable relay**: the host is still saved as an SSH connection, and the remote daemon also connects to the relay so other devices can pair with it directly.

Whenever the relay is on, you can enter a relay you run yourself, such as [paseo-relay](https://github.com/getpaseo/paseo-relay), as `host:port` with or without TLS, plus an optional different address for clients. Before installing anything, the plugin checks that the remote machine and this daemon can both reach it, and asks if either cannot. Leaving the field empty uses Paseo's relay, and redeploying with it empty switches back. Traffic is end-to-end encrypted either way, so the relay only sees encrypted data.

After the deploy, **Show pairing link** shows a QR code and link that add the machine to a phone or another app with its password; nothing is shown until you press it. With the relay on, the link pairs through the relay. An SSH deploy also has an SSH link, for the Paseo app on Android and iOS, which adds the machine as an SSH host. It carries the address the device connects to, the machine's host key, so the app trusts the machine without asking, and the password. With a dedicated key (below) it also carries that key, so the device needs no setup; otherwise the device logs in with its own key, which you add to `~/.ssh/authorized_keys`. The address is what `ssh -G` resolves on this daemon's machine. Change it in the dialog when the device reaches the machine another way, such as over a VPN, or when this daemon goes through a jump host, which the app cannot use.

The link gives full control of that daemon, so share it like the password. The plugin keeps it in memory only while the deploy is listed, and Paseo cannot recover it later because the saved host's password is not readable back. Redeploy for a new one, which also changes the password and the key.

## A dedicated key

An SSH deploy can turn on **Use a dedicated key**. The plugin then generates an Ed25519 key for this host alone, adds it to `~/.ssh/authorized_keys` on the machine, and saves the host with it. Paseo logs in with that key and no other (`-o IdentitiesOnly=yes -i <key>`), so your own login only has to work while you deploy, and a password does. The key stays on this daemon's machine in `~/.local/share/paseo/remote-deploy/keys/<deployment ID>`, mode 600 and without a passphrase, since nothing could type one. The option needs Paseo on this daemon to save SSH hosts with a key file (`identityFile`); with an older Paseo it is disabled.

On the machine, the key can only forward to the daemon's port:

```
restrict,port-forwarding,permitopen="127.0.0.1:<port>",permitlisten="127.0.0.1:1",command="false" ssh-ed25519 … paseo-remote-deploy:<deployment ID> <machine>
```

- `restrict` turns off terminals, agent and X11 forwarding, `~/.ssh/rc` and all forwarding. `port-forwarding` turns TCP forwarding back on, and `permitopen` limits it to the daemon's port.
- `permitlisten` on port 1, which an account cannot bind, stops the key from listening on ports with `ssh -R`, such as the daemon's port while the daemon is down. It needs OpenSSH 7.8; on an older machine the plugin leaves it out and warns. A machine older than OpenSSH 7.2 cannot restrict keys, and the plugin refuses the option there.
- `command="false"` runs nothing a session asks for.
- **Allowed source addresses** adds `from=`, so the key only works from the addresses or networks you enter. The address the machine sees this daemon connect from is in the deploy's log.

sshd has no key option that stops the key from listening on Unix sockets in your account (`ssh -R /path:…`); only an administrator can, with `AllowStreamLocalForwarding` in sshd_config. Using the daemon still takes its password.

Devices paired with the SSH link use the same key, so `from=` applies to them too, and removing the key's line cuts off this daemon and every paired device at once.

After adding the line, the plugin logs in with the key as Paseo will and checks that it reaches the daemon, runs no command and opens no other port. If the check fails, for example because sshd reads keys from another file, `from=` does not match, or a key from your SSH config logged in instead, the plugin removes the line again and offers to save the host with your own SSH login. It only replaces lines that carry its tag, writes the new file beside the old one and renames it into place, and follows a symbolic link to the file it points to. A redeploy makes a new key, and a redeploy without the option removes it. Removing the host in Paseo leaves the line on the machine; delete the line with the deployment's tag yourself. The comment ends with the name of the machine the deployment runs on, which tells the lines apart in a home shared between machines, such as on AFS or NFS. The line works on every machine that shares the home, but only reaches the daemon's port on each, and the daemon runs only on its own machine.

## Keeping the daemon running

Before installing anything, the plugin checks how the machine treats your processes: whether it runs systemd, whether linger is on or polkit allows you to turn it on (asked with `pkcheck`, without changing anything), whether logind kills your processes at logout (`KillUserProcesses`), and whether you can use cron. Automatic mode then picks the first of these that works:

1. A systemd user service, with `loginctl enable-linger` so it starts at boot and outlives your sessions.
2. A background process, with a `@reboot` line in your crontab to start it after a reboot. Machines without systemd use this too.
3. When logind kills your processes at logout, a crontab line that starts the daemon every minute it is not running, so it never belongs to a login session.
4. Otherwise a systemd user service without linger, which only runs while you are logged in.

If the result would stop at logout or not come back after a reboot, the plugin says why and asks before installing. It only adds or removes crontab lines it marked as its own, and redeploying replaces them.

Each deployment gets a random ID at its first deploy, kept in the Paseo home's `remote-deploy.json`. Its user service is `paseo-remote-deploy-<ID>.service`, and redeploying the same home reuses it. The service is pinned to the machine with `ConditionHost=` and the machine ID, so when your home directory is shared between machines, as on AFS or NFS, the other machines skip it. This needs a machine ID that survives a reboot, and the plugin warns when there is none. Redeploying replaces units for the same home left by earlier deploys on that machine, including ones from earlier versions of the plugin. If the Paseo home itself is shared and was last deployed from another machine, the plugin asks before moving the deployment.

## Settings

- **Paseo home**: daemon state and config, `~/.paseo` by default. `~` is the remote home directory.
- **Install directory**: Node.js and Paseo, `~/.local/share/paseo` by default. Its `bin/paseo` runs the CLI.
- **Worktree root**: where the daemon creates agents' git worktrees, saved to `worktrees.root` as entered. Paseo reads `~` as the remote home and a relative path as inside the Paseo home. Empty uses Paseo's default, `worktrees` in the Paseo home, so a redeploy with it empty removes an earlier setting. A redeploy asks before changing or removing an earlier setting, even to another spelling of the same directory. Paseo only deletes worktrees under its current root when their workspaces are archived, so a root in another directory leaves existing worktrees in place, and the question says how many.
- **Run the daemon as**: automatic, systemd user service, or background process. An explicit choice is honoured, with its consequences shown before installing.
- **Daemon port** and **Paseo version**: leave empty for the defaults.

Redeploying the same machine and home brings Node.js to the newest 24 release and Paseo to the latest release, or to the version you enter, reinstalling Paseo whenever Node.js changes. It says what changes, asks before restarting a running daemon, gives it a new password and updates the saved host. The saved host belongs to the deployment, so reaching the same machine under another name, such as a load-balanced alias and then the node's own name, updates the same host. If the daemon is already saved by hand or by another tool, the plugin asks before deploying whether to replace that registration, since the new password stops it working anyway. A lower Paseo version than the installed one is only installed after a warning, because Paseo's data has no migrations. The previous Node.js folder is removed once the host is saved; if that fails or takes too long, the deploy only warns.

## Requirements and limits

The plugin needs Paseo 0.13.0 or later on a Linux or macOS daemon with OpenSSH. The remote machine needs Linux with glibc, or macOS 13.5 or later, on x64 or arm64, plus internet access, `curl` or `wget`, and `tar`. Alpine and other musl systems are not supported. The plugin refuses a Paseo home used by a daemon it didn't install, or by a daemon on another machine through a shared home directory. A user service needs linger to outlive your last session, which only an administrator can enable on machines without polkit.

Some filesystems, such as AFS, cannot hold Unix sockets, and Paseo's terminals then fail to start ([getpaseo/paseo#9213](https://github.com/getpaseo/paseo/issues/9213)). The plugin tests the Paseo home and, where sockets fail, puts an empty file at `terminal-worker/sock`, so Paseo uses `$TMPDIR` for the terminal socket instead. Once the home can hold sockets again, a redeploy removes the file.

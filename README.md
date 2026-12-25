# Radius provisioning

Provision **Radius** (`pi-env`) automatically on remote **Windows** boxes through WinRM, enroll them with a one-time Radius code minted from this Pi's Radius sign-in, make the `pi-env` service persistent (including enterprise domain settings), verify them online, and segment them into quiet Radius workspaces.

## What it does

- **Radius box** (`hyp.radius.box`): one card per Windows box. State holds non-secret config only (`host`, `username`, `domain`, `port`, `https`, `transport`, `label`). The Windows password is supplied only to a method call and is never stored.
  - `inspect({password})` — WinRM + PowerShell check: OS, hostname, user/domain, admin, Git Bash, `pi-env` state and task state.
  - `provision({password, name?, serverId?, installGit?, serviceAccount?, verifyTimeoutSec?, timeoutSec?})` —
    1. Inspect; install Git Bash if missing (Chocolatey `git.install` when available, otherwise the official GitHub installer).
    2. Mint a one-time Radius enrollment code through this Pi's Radius sign-in (`pi.radius` access registry → `POST /v1/pi/servers/enrollments`).
    3. Run Radius's install.ps1 on the box over WinRM.
    4. Make the service persistent with an AtStartup scheduled task: tries the user task with the stored password, then falls back to a **SYSTEM** wrapper (the path that works on enterprise domain boxes where the user-password task is refused). Starts the agent.
    5. Verifies `pi-env` status and the Radius machine list until the server is **online**.
  - `verify({password, serverId?})` — re-check the box and its Radius online state.
  - `result()` — last stored result (no secrets).
- **Radius workspace** (`hyp.radius.workspace`): a quiet workspace kind (`showsThings: false`) that holds only its own box cards — no inherited machines or things. It has a board view listing its boxes.
- **Radius deployment** (`hyp.radius.deployment`): batch provisioning and segmentation.
  - `segment({name, boxes})` — create a quiet Radius workspace and put only the given box cards inside it.
  - `provision({workspaceName, boxes})` — create that workspace, add a box card per target, then inspect/Git/install/configure/verify each target. Passwords are method arguments only; they are never written into Pi things or results.

Every inspect/provision/verify appends a line to the shared hash-chained audit trail (`OLU_AUDIT_EVENTS`, default `~/.config/pi/hyp-audit/events.jsonl`) with action `radius.inspect` / `radius.provision` / `radius.verify` / `radius.segment`. No password or enrollment code is ever written to the audit line.

## Requirements

- A Pi Roam server signed in to **Radius** (Global → Radius). Enrollment codes are minted with that owner access; no separate Radius API key is needed.
- For the **Pi host**: Python 3 with `pywinrm` (`pip install pywinrm`) available as `python3` (or set `HYP_RADIUS_PYTHON` to the interpreter). The plugin ships `winrm_helper.py`.
- The Windows target must expose **WinRM** (HTTP 5985 or HTTPS 5986) to the Pi host. In enterprise domains you can use a domain-qualified username (`CORP\user`), UPN (`user@domain`), or the `domain` field; NTLM is the default transport and `basic`/`kerberos` are selectable. `basic` requires HTTPS, and HTTPS validates the server certificate by default (set `HYP_RADIUS_INSECURE_TLS=1` only for an explicit lab opt-out). `verify` returns `ok: false` when `pi-env` is absent or Radius reports the machine offline; `provision` only succeeds when the machine is online. Direct Git installs verify the Authenticode signature before running the installer.
- The Windows user must be a local/domain administrator (WinRM + scheduled task + Git install).
- Outbound HTTPS from the target to `https://radius.pi.dev` and the Pi's machine is online at Radius.

## Example

Box card (Global → Settings → Add thing → Radius box):

```
host: 44.197.31.152
username: Administrator
domain: CORP
port: 5985
https: false
transport: ntlm
label: AWS Windows Server 2022
```

Then open the card and enter the password only in the password box, choose **Inspect**, **Install Radius**, or **Verify**.

Batch deployment with segmentation:

```json
{
  "workspaceName": "AWS",
  "boxes": [
    { "host": "44.197.31.152", "username": "CORP\\Administrator", "label": "AWS Windows Server 2022", "password": "..." },
    { "host": "52.3.242.251", "username": "Administrator", "label": "AWS Windows Desktop", "password": "..." }
  ]
}
```

The result creates the quiet `AWS` workspace, two `hyp.radius.box` cards inside it, and returns each box's `serverId`, `online`, `serviceMode` (`user` or `system`), `hostname`, `version` and error if any.

## Security notes

- Passwords are method arguments only: never stored in thing state, results, audit lines or logs.
- WinRM errors are truncated; scripts and passwords are never echoed.
- The Radius enrollment code is one-time and expires after one hour; the plugin does not persist it.
- Workspace segmentation uses `showsThings: false` so a Radius workspace contains only its own boxes; share it with a role to delegate just those machines.

## Tests

```sh
npm test          # unit/integration tests using the Pi Roam test host, with mocked WinRM and Radius provider
npm run test:page # page tests for the box view, deployment view and workspace board
npm run check     # tsc + biome + pi-roam plugin check
```

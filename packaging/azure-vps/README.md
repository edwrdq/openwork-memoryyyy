# OpenWork on a free Azure for Students VM

Runs this fork (memory included) on a small always-on Linux VM, so scheduled
tasks run and memory keeps growing while your laptop is closed. You use it
from your phone's browser over Tailscale. Nothing is exposed to the public
internet.

```
phone / laptop ──Tailscale (HTTPS, private)──► VM
                                               ├─ openwork.service      openwork-server web: UI + API + agent engine
                                               │                        memory: /home/openwork/.openwork/memory/
                                               └─ openwork-task-*.timer  each run opens a normal chat with your prompt
```

Sized for light work such as checking email, summarizing, and quick lookups.
It isn't meant for builds or other heavy compute.

> **Not yet run on a real Azure VM.** The server package, its service
> settings, the memory routes and the task runner were tested on a stand-in
> Linux machine. `install.sh` and the unit files passed shell and systemd
> validation, but neither the installer nor the timers have run on an actual
> Azure VM. Treat your first install as the real test. Check
> `sudo openwork-vps status` and one `sudo openwork-vps task run`, and report
> anything that breaks.

## What it costs

| Item | Cost |
| --- | --- |
| VM: `Standard_B2ats_v2` (2 vCPU, 1 GiB) or `Standard_B1s` | Free: 750 hours a month for 12 months on Azure for Students free services |
| OS disk: 64 GiB Premium SSD (P6) | Free: two P6 disks are included |
| Public IP | **None.** Don't create or attach one; see step 2. |
| Tailscale | Free personal plan |
| Model usage | Paid to your model provider; pick a small model for routine tasks |

Azure for Students needs no credit card. When the credit or free period runs
out, Azure disables the subscription; it doesn't bill you. Free-service sizes
and allowances change from time to time. Before you create the VM, confirm
the size in **Subscriptions › your subscription › Free services**.

## Why a timer and not OpenWork Automations

OpenWork Automations are scheduled by OpenWork Cloud (Den). A Desktop
Automation runs only while the Electron desktop app is open and signed in.
That means a desktop session on the VM and a Den account. A 1 GiB VM can't
hold that, and Cloud Automations run in OpenWork Cloud, away from your memory
files. Here a systemd timer starts each run on the VM's own OpenWork server
instead, so runs use your memory and show up as chats in the UI.

## 1. Build the server package (once, then on every push)

GitHub turns off Actions on forks by default.

1. Open the fork on GitHub › **Actions** and enable workflows.
2. Run **Fork VPS server package** › **Run workflow** on `dev`.

It builds `openwork-server` (server, web UI and the `openwork-memory`
plugin), runs upstream's install-and-run smoke check, and publishes the
tarball to the `vps-server` release. The VM downloads that tarball and never
compiles anything. Later pushes to `dev` that touch the app or server rebuild
it automatically.

## Installing on a homelab instead of Azure

The same installer works on a machine you own running Ubuntu, Debian, or an
Arch-based distro (Arch, CachyOS, EndeavourOS) with systemd. Skip steps 2
and 3, run this on the homelab, then continue at step 4:

```bash
curl -fsSL https://raw.githubusercontent.com/edwrdq/openwork-memoryyyy/dev/packaging/azure-vps/install.sh \
  | sudo OPENWORK_TZ=America/New_York bash
```

- **Tailscale:** if the machine is already on your tailnet, it keeps its
  name and the URL is `https://<its-name>.<tailnet>.ts.net`. If it isn't,
  the installer prints a sign-in link; no auth key is needed.
- **Arch-based systems:** packages come from `pacman`, with no full system
  upgrade. If pacman can't find a package, run `sudo pacman -Syu` first,
  then re-run the installer.
- **Ports:** the installer stops rather than take over a port. If something
  else listens on 8787, it says so. If `tailscale serve` already publishes
  something on HTTPS port 443, re-run with `OPENWORK_HTTPS_PORT=8443`; the
  URL then ends in `:8443`.
- **Power:** turn on "Restore on AC power loss" in the BIOS, so the machine
  boots on its own when power comes back. OpenWork, Tailscale and missed
  scheduled runs all resume on boot.
- **What the agent can touch:** it runs as the `openwork` user, and its
  workspace is `/home/openwork/workspace`. It has no sudo and can't read your
  own home folder. Put files there that you want it to work on.

## 2. Create the VM, with no public IP

> **Do not associate a public IP with this VM.** Free services cover the VM
> and its disk, not a public IP. A Standard public IP is billed by the hour,
> even while the VM is stopped, until you delete the IP resource. You don't
> need one: you reach the VM over Tailscale, and you install it below with
> Azure's Run Command, not SSH.

In the Azure portal: **Virtual machines › Create**.

- **Basics**
  - Image: **Ubuntu Server 24.04 LTS** (x64)
  - Size: **Standard_B2ats_v2**, or **Standard_B1s** if your region lacks it
  - Authentication: SSH public key, username `azureuser`. It's kept for
    emergencies; you won't use it for setup.
  - Public inbound ports: **None**
- **Disks**: OS disk **Premium SSD**, size **64 GiB**
- **Networking**
  - **Public IP: None.** The portal fills in a new IP by default; change it.
  - Let it create a new virtual network. If the subnet offers **Private
    subnet**, leave it **unchecked**, so the VM keeps outbound internet
    access for installing packages and for Tailscale.
- **Management**: leave auto-shutdown **off**; schedules need the VM up.

Or with the Azure CLI:

```bash
az group create -n openwork -l eastus
az network vnet create -g openwork -n openwork-vnet --subnet-name default
# Sets the subnet's defaultOutboundAccess property to true (false makes it a
# private subnet with no internet). Flag checked in Azure CLI 2.94.1.
az network vnet subnet update -g openwork --vnet-name openwork-vnet -n default \
  --default-outbound-access true
az vm create -g openwork -n openwork \
  --image Canonical:ubuntu-24_04-lts:server:latest \
  --size Standard_B2ats_v2 \
  --admin-username azureuser --generate-ssh-keys \
  --storage-sku Premium_LRS --os-disk-size-gb 64 \
  --vnet-name openwork-vnet --subnet default \
  --public-ip-address "" --nsg-rule NONE
```

After it's created, open the VM's **Networking** page and confirm it shows
no public IP. Under the resource group, delete any **Public IP address**
resource. A detached IP still bills.

Check that the VM can reach the internet before you install:

```bash
az vm run-command invoke -g openwork -n openwork --command-id RunShellScript \
  --scripts "curl -fsS -o /dev/null -w '%{http_code}\n' https://github.com"
```

`200` means you're ready. A timeout means the subnet is private, with no
outbound access. Turn off **Private subnet** on the subnet (or rerun the
`subnet update` above) and check again. Adding a public IP or a NAT gateway
would also fix it, but both cost money.

## 3. Install OpenWork on the VM

With no public IP and no SSH, the installer runs through Azure's Run Command.
Run Command can't show Tailscale's interactive sign-in link, so give the
installer a key instead:

1. Open the Tailscale admin console (login.tailscale.com/admin).
2. Go to **Settings › Keys › Generate auth key**.
3. Leave **Reusable** off, so it's single-use.
4. Leave **Ephemeral** off. An ephemeral machine is removed from your
   tailnet when it goes offline, so you'd lose the URL after a reboot.
5. Generate the key and copy it (`tskey-auth-…`). Paste it into the command
   below in place of `tskey-auth-REPLACE`. It's used once and can expire
   afterwards.

```bash
az vm run-command invoke -g openwork -n openwork --command-id RunShellScript \
  --scripts "curl -fsSL https://raw.githubusercontent.com/edwrdq/openwork-memoryyyy/dev/packaging/azure-vps/install.sh | OPENWORK_TZ=America/New_York TS_AUTHKEY=tskey-auth-REPLACE bash"
```

Use your own time zone; schedules follow it. In the portal, the same command
runs from **VM › Run command › RunShellScript**. The script:

- adds 2 GiB of swap, Node.js 24 and an `openwork` user
- installs the fork's `openwork-server` from the `vps-server` release
- signs the VM in to Tailscale as `openwork`, with Tailscale SSH on
- runs `tailscale serve`, so the UI is at `https://openwork.<tailnet>.ts.net`
- starts `openwork.service`, which restarts on failure and on boot

Re-running the script is safe. It keeps your token, memory, workspace and
tasks.

From then on, open a shell from any of your Tailscale devices with
`tailscale ssh azureuser@openwork`. That's where you run the
`sudo openwork-vps ...` commands below.

## 4. Open it on your phone

1. Install the Tailscale app and sign in with the same account.
2. Open the URL the installer printed (`sudo openwork-vps url`).
3. Paste the token from `sudo openwork-vps token`. The browser remembers it.
4. Use **Add to Home Screen** so it opens like an app.

## 5. Add a model key (required)

The server ships with no model credentials. Until you add some, every chat
and every scheduled run stops with **Model unavailable**.

**Option A, in the UI (recommended):**

1. On your phone, open the Tailscale URL from step 4.
2. Go to **Settings › Settings › Connect provider**.
3. Choose your provider and paste its API key. Keys are stored on the VM.
4. On the same page, choose the **default model**. Scheduled tasks use it.
   A small, cheap model is plenty for checking email.

**Option B, an OpenAI-compatible endpoint** (OpenRouter, a local gateway or
similar). Over Tailscale SSH, create
`/home/openwork/workspace/opencode.jsonc`, owned by `openwork`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "provider": {
    "myendpoint": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "My endpoint",
      "options": {
        "baseURL": "https://example.com/v1",
        "apiKey": "{env:MYENDPOINT_API_KEY}"
      },
      "models": { "some-model-id": { "name": "Some model" } }
    }
  }
}
```

Then add `MYENDPOINT_API_KEY=...` to `/etc/openwork/openwork.env` and run
`sudo openwork-vps restart`. Choose `myendpoint/some-model-id` as the default
model in **Settings › Settings**, or add
`OPENWORK_TASK_MODEL=myendpoint/some-model-id` to the env file. Keeping
the key in the env file (mode 0640, root:openwork) keeps it out of the
workspace, where the agent can read files.

Either way, confirm before you schedule anything: send a chat from your phone
and run `sudo openwork-vps task run <name>` once (step 7). The chat named
`Scheduled: …` should get a real reply.

Scheduled tasks use the workspace's default model. `OPENWORK_TASK_MODEL` is
used only when no default model is set.

## 6. Connect email

Add your email as an MCP connection in the web UI (**Settings › Library**). Use a
read-only connection or scope where the provider offers one. Scheduled runs
are unattended, and a run that needs permission waits in its chat until you
approve it from your phone.

## 7. Schedule tasks

```bash
sudo openwork-vps task add check-email "Mon..Fri 08:00" <<'EOF'
Check my inbox for anything that arrived since yesterday morning.
List what needs a reply today, newest first, with one line each.
Don't reply to or delete anything.
EOF

sudo openwork-vps task list            # schedules and next run
sudo openwork-vps task run check-email # run now
sudo openwork-vps logs check-email     # see when runs started
```

Each run opens a chat named `Scheduled: check-email (date)` in the UI, so you
can read the result and reply from your phone. A run missed while the VM was
down starts when it comes back.

`<when>` takes systemd calendar specs:

| Spec | Runs |
| --- | --- |
| `*-*-* 08:00` | every day at 8:00 |
| `Mon..Fri 07:30` | weekdays at 7:30 |
| `*-*-* 09..18/3:00` | every 3 hours, 9:00 to 18:00 |
| `Sun 18:00` | Sundays at 18:00 |

Check a spec with `systemd-analyze calendar "<spec>"`.

## Memory

Memory lives on the VM at `/home/openwork/.openwork/memory/` (`MEMORY.md`
index plus `topics/`), written by your chats and scheduled runs alike. The
memory system is unchanged; it runs as it does on the desktop.

Your laptop's desktop app keeps its own separate memory. For one memory
across devices, use **Connect remote workspace** in the desktop app to attach
this server (its Tailscale URL and token), and work in that workspace.

Back up the memory any time:

```bash
tailscale ssh azureuser@openwork 'sudo tar -C /home/openwork/.openwork -czf - memory' > memory-backup.tgz
```

### Keep the memory in sync across machines

The git sync is one folder on two Linux machines. Let one be the one that stays
on all the time and only restart the other one at home: turn sync on while you
are there, and let the other machine leave its copy behind. Only one machine
writes at any moment.

```mermaid
flowchart LR
  H["homelab, always on<br/>/home/openwork/.openwork/memory"] -->|push| R[("private git remote")]
  P["your PC, only on sometimes<br/>~/.openwork/memory"] -->|push| R
  R -->|pull| H
  R -->|pull| P
```

The sync is a plain script outside the app. It reads and writes the memory
folder through git, so the memory feature itself is untouched: the same topics
and the same index, on both machines.

#### 1. Create a private remote

Create an empty private repo (GitHub is fine) and don't let it initialize with
a README. Copy its SSH URL, `git@github.com:you/openwork-memory.git`.

#### 2. A read/write deploy key per machine

Each machine gets its own key, so you can revoke one without touching the
other. On the machine:

```bash
ssh-keygen -t ed25519 -N '' -f ~/.ssh/openwork-memory -C "$(hostname)-openwork-memory"
cat ~/.ssh/openwork-memory.pub
```

Paste that into the repo's **Settings › Deploy keys › Add deploy key** and
tick **Allow write access**. Do it once per machine with its own `.pub`.

#### 3. Setup on the homelab (server machine)

```bash
sudo openwork-vps memory-sync setup git@github.com:you/openwork-memory.git
```

That is the whole setup. `openwork-vps` is only on the machine where you ran
the installer, which is why the PC below uses the standalone script instead.

#### 4. Setup on your PC (desktop app)

The desktop app keeps its memory in `~/.openwork/memory/`. Download the script
from this folder and run it as yourself, no sudo:

```bash
curl -fsSL https://raw.githubusercontent.com/edwrdq/openwork-memoryyyy/dev/packaging/azure-vps/memory-sync.sh \
  -o ~/openwork-memory-sync.sh
chmod +x ~/openwork-memory-sync.sh
~/openwork-memory-sync.sh setup git@github.com:you/openwork-memory.git
```

#### 5. Pick the model that merges a changed topic

`MEMORY.md` and `transcripts/` merge without a model. When the same topic was
edited on both sides, the merge asks a model to combine the two versions. Put
the endpoint and key in the env file, never in the memory folder:

```bash
# homelab, as root
cat > /etc/openwork/memory-sync.env <<'EOF'
OPENWORK_MEMORY_SYNC_BASE_URL=https://openrouter.ai/api/v1
OPENWORK_MEMORY_SYNC_MODEL=google/gemini-2.0-flash-lite-001
OPENWORK_MEMORY_SYNC_API_KEY=sk-or-v1-...
EOF
chmod 0640 /etc/openwork/memory-sync.env
chown root:openwork /etc/openwork/memory-sync.env

# your PC, as yourself
install -m 600 /dev/null ~/.config/openwork/memory-sync.env
$EDITOR ~/.config/openwork/memory-sync.env
```

Anything OpenAI-compatible works: OpenRouter, OpenAI, Groq, a local server.
Without a key, or if the model fails, sync still finishes; the older rule
below keeps both versions.

**Free models on OpenRouter may log your prompts and train on them.** Turning
that off is account-wide: open **openrouter.ai › Settings › Privacy** and set
"Enable training and logging" to off, and set a data policy on your key.
Anything whose frontmatter says `sensitive: true` is never sent to a model at
all; those always take the keep-both path.

#### 6. Reading the log

```bash
# homelab, as root
journalctl -u openwork-memory-sync -n 50

# your PC, as yourself
journalctl --user -u openwork-memory-sync -n 50
```

Every run says one of three things: nothing changed, pushed N changes, or
pulled N changes. A run with no network writes a line and exits 0; it retries
on the next timer tick.

#### 7. When a topic can't be merged automatically

A failed merge never picks a winner. It keeps your version as the topic and
writes theirs beside it:

```
topics/<slug>.conflict-<machine>-<timestamp>.md
```

The file has its own line in `MEMORY.md`, so it shows up in the UI. Open
**Settings › Memory**, read both, copy over what you want, then delete the
`.conflict-` file. To hide it without losing it, rename it to end in
`.md.keep`; the sync leaves those alone.

## Optional virtual desktop

The server can optionally run a private virtual desktop with Chromium for
chats, watched from the same phone as the web UI. It is off until you run:

```bash
sudo openwork-vps desktop setup
```

It works on Ubuntu 24.04 and on Arch-based systems (CachyOS, Arch,
EndeavourOS). Setup lists the packages it needs, asks before installing any
missing ones, asks for a separate virtual desktop password (stored only as a
scrypt hash) and starts `openwork-desktop.service` as the `openwork` user.

| | Ubuntu (`apt`) | Arch-based (`pacman`) |
| --- | --- | --- |
| Virtual screen, window manager | `xvfb`, `openbox` | `xorg-server-xvfb`, `openbox` |
| Browser | `google-chrome-stable` | `chromium` |
| Input and screenshots | `xdotool`, `imagemagick`, `python3`, `x11-utils` | `xdotool`, `imagemagick`, `python` |
| Live view, auth | `x11vnc`, `xauth`, `openssl` | `x11vnc`, `xorg-xauth`, `openssl` |

The service runs Xvfb on `:99` at 1280x800, Openbox, the browser with a
persistent profile, and VNC listeners bound to `127.0.0.1` only. It is capped
at 2 GB and restarts on failure without touching `openwork.service`. The
browser keeps its native sandbox.

### On Ubuntu 24.04

On a VM set up with `install.sh` (for example a Google Cloud `e2-standard-4`):

```bash
sudo openwork-vps desktop setup     # answer y, then choose a password
sudo openwork-vps desktop status    # service: active, VNC on loopback only
```

No inbound firewall rule is needed; you reach the live view through the same
Tailscale URL as the web UI. If the VM was installed before Ubuntu support,
run the installer again first to get the new scripts.

Setup runs `apt-get update`, then `apt-get install --no-install-recommends`
for the missing packages only. It never runs `apt upgrade` or `full-upgrade`.
As with any `apt-get install`, apt also installs dependencies, and may update
an installed library when a new package requires the newer version. It is
told not to remove anything.

**Why Google Chrome and not Chromium.** Ubuntu 24.04 ships no Chromium deb:
`chromium-browser` only installs the snap, which is not a good fit for a
system service running as a separate user. Chrome is Google's build of
Chromium, and Ubuntu's AppArmor package already has a profile for
`/opt/google/chrome/chrome` that allows the user namespaces its sandbox
needs. A Chromium deb from a third-party source has no such profile, and the
older setuid sandbox can't work because the service sets `NoNewPrivileges`.
So Chrome is the option that keeps the sandbox on without weakening any
system setting. It is proprietary software, available for x86-64 and arm64.

Installing it adds Google's signed apt repository
(`/etc/apt/sources.list.d/google-chrome.sources`), which setup says before it
asks. Chrome then updates with your normal system updates.
`desktop remove` leaves the packages and the repository in place.

### On Arch-based systems

Setup installs with `pacman` and never runs `pacman -Syu`. If pacman can't
find a package, run `sudo pacman -Syu` yourself, then run setup again.

### Using it

Open a chat in the web UI and choose **Virtual desktop**, then enter the
desktop password. **Take over** pauses agent input on the server and gives
you the desktop; **Give back** returns control; **Stop** ends the current
action. The live view uses OpenWork's existing sign-in plus the desktop
password, and its WebSocket checks the browser origin. No Tailscale Funnel
or `tailscale serve` route changes are made.

```bash
sudo openwork-vps desktop setup --reset-password
sudo openwork-vps desktop start | stop | status | remove
```

## Day to day

```bash
sudo openwork-vps status    # server, Tailscale, timers
sudo openwork-vps logs      # follow server logs
sudo openwork-vps update    # install the latest vps-server build, then restart
sudo openwork-vps help
```

Use `openwork-vps update`, not `npm i -g openwork-server@latest`. The npm
release is upstream's and doesn't include the memory feature.

## Troubleshooting

- **The page says the host isn't allowed.** Re-run the installer. It writes
  the machine's Tailscale name to `OPENWORK_ALLOWED_HOSTS`.
- **A task's log says "no model to run with".** Pick a default model in the
  UI (step 5) or set `OPENWORK_TASK_MODEL`.
- **Slow or killed under load.** 1 GiB is enough for one task at a time.
  Space schedules a few minutes apart, and check `free -h` for swap use.
- **The server won't start.** Run `journalctl -u openwork -n 100`.
- **Sync says the remote rejected the push.** The deploy key needs write
  access, and the branch must not be protected against it.
- **A `.md.keep` file.** One side hid a `.conflict-` topic from sync by renaming
  it. Delete it once you have merged what you needed.

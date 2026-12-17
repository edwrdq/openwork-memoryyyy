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

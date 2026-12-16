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

## What it costs

| Item | Cost |
| --- | --- |
| VM: `Standard_B2ats_v2` (2 vCPU, 1 GiB) or `Standard_B1s` | Free: 750 hours a month for 12 months on Azure for Students free services |
| OS disk: 64 GiB Premium SSD (P6) | Free: two P6 disks are included |
| Public IPv4, outbound traffic | Free-tier hours and allowance; check **Cost Management** after day one |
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

## 2. Create the VM

In the Azure portal: **Virtual machines › Create**.

- Image: **Ubuntu Server 24.04 LTS** (x64)
- Size: **Standard_B2ats_v2**, or **Standard_B1s** if your region lacks it
- Authentication: SSH public key, username `azureuser`
- Inbound ports: **SSH (22)** only. You can close it after step 3.
- Disks: OS disk **Premium SSD**, size **64 GiB**
- Leave auto-shutdown **off**: the VM must stay up for schedules.

Or with the Azure CLI:

```bash
az group create -n openwork -l eastus
az vm create -g openwork -n openwork \
  --image Canonical:ubuntu-24_04-lts:server:latest \
  --size Standard_B2ats_v2 \
  --admin-username azureuser --generate-ssh-keys \
  --storage-sku Premium_LRS --os-disk-size-gb 64 \
  --public-ip-sku Standard
```

## 3. Install OpenWork on the VM

```bash
ssh azureuser@<vm-public-ip>
curl -fsSL https://raw.githubusercontent.com/edwrdq/openwork-memoryyyy/dev/packaging/azure-vps/install.sh \
  | sudo OPENWORK_TZ=America/New_York bash
```

Use your own time zone; schedules follow it. The script:

- adds 2 GiB of swap, Node.js 24 and an `openwork` user
- installs the fork's `openwork-server` from the `vps-server` release
- installs Tailscale and prints a sign-in link. Use the same account as your phone.
- runs `tailscale serve`, so the UI is at `https://openwork.<tailnet>.ts.net`
- starts `openwork.service`, which restarts on failure and on boot

Re-running the script is safe. It keeps your token, memory, workspace and
tasks.

Once `tailscale ssh azureuser@openwork` works, delete the SSH rule from the
VM's network security group. The VM then has no open inbound ports.

## 4. Open it on your phone

1. Install the Tailscale app and sign in with the same account.
2. Open the URL the installer printed (`sudo openwork-vps url`).
3. Paste the token from `sudo openwork-vps token`. The browser remembers it.
4. Use **Add to Home Screen** so it opens like an app.

## 5. Pick a model

In the web UI, open **Settings › Settings**, connect your model provider, and
choose the default model. Scheduled tasks use the workspace's default model. To pin
one model for tasks instead, set `OPENWORK_TASK_MODEL=provider/model` in
`/etc/openwork/openwork.env`, then run `sudo openwork-vps restart`.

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

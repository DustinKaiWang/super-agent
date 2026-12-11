**English** | [简体中文](README.zh-CN.md)

# Super Agent · Linux Docker Node Deployment

This directory packages only the lightweight `node-daemon` and engine adapters (it does not contain the control plane or frontend code). It uses the Git repository as the build context and pairs with `up.sh` to provide "follow-the-Git-version sync + one-command pull, rebuild and upgrade". The node is currently **token-free** — no access keys of any kind are required.

## 1. First-time Deployment

```bash
cd <repo-root>/deploy/linux-node
./up.sh                # auto-generates .env → builds the image → starts the container → health check
```

- Once the node is up, open `http://127.0.0.1:28731` to view the node status page (CPU / memory / GPU / logs).
- After allowing port `28731` (TCP) through your firewall / cloud security group, open **Resources · Nodes → + Add remote node** on the control-plane machine and enter `http://<server-ip>:28731` to onboard the node (token-free).

## 2. One-command Sync & Update Afterwards

```bash
./deploy/linux-node/up.sh --pull        # git pull --ff-only to fetch the latest code → rebuild the image → rolling upgrade
./deploy/linux-node/up.sh --pull --no-cache   # full rebuild when needed (ignores the build cache)
```

You can run it from any directory (the script locates the repository root automatically); the container uses `restart: unless-stopped`, so it comes back up automatically after a host reboot.

## 3. Common Environment Variables & Troubleshooting Commands

Configure these in `deploy/linux-node/.env`:

| Variable | Default | Description |
| --- | --- | --- |
| `NODE_NAME` | `linux-docker-node` | Display name of the node (shown in the control plane's Nodes list) |
| `NODE_PORT` | `28731` | Host-mapped port (the container always listens on 28731 internally) |
| `NODE_ID` | auto-generated from the hostname | Optional, pins a fixed node ID |
| `NODE_HOSTNAME` | `super-agent-node` | Optional, container hostname (feeds into the default nodeId generation; differentiate it when running multiple nodes on the same LAN) |
| `NODE_APP_VERSION` | read from the repo's `package.json` | Optional, image version label (`docker ps` shows `super-agent-node:v<version>`) |

## 4. Clean Mode Without Volume Mounts

The current configuration **mounts no host directories** (no `volumes:`): every `up.sh` rebuild wipes out the old workspace and temp files, which suits a stateless, clean deployment. Node ID stability is guaranteed by the following mechanisms, so a rebuild will not break the control plane's engine bindings:

- The container `hostname` is pinned to `super-agent-node` (adjustable via `NODE_HOSTNAME`), and the default `nodeId` is derived from the hostname, so it survives rebuilds;
- If you need absolute stability anyway, set `NODE_ID` explicitly in `.env`.

Troubleshooting commands (run inside the `deploy/linux-node/` directory):

```bash
docker compose logs -f super-agent-node   # live logs
docker compose ps                          # container status
docker compose restart                     # restart the container
docker compose down                        # stop and remove the container
curl -s http://127.0.0.1:28731/local/status | head   # local health/status JSON
```

> If the host has an NVIDIA GPU: install `nvidia-container-toolkit` and uncomment the GPU section in `docker-compose.yml` to get VRAM detected automatically.

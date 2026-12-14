**English** | [简体中文](README.zh-CN.md)

# Super Agent Linux Docker Node

A standalone Docker Compose deployment. Copy `docker-compose.yml` to any path on any Linux server—no source checkout or Git metadata needed—then start it. Images are pulled from GHCR.

## Start / upgrade

```bash
docker compose pull && docker compose up -d
```

That is all you need. To pin a version, change the `image:` tag (e.g. `:v0.1.2`); to change the port, edit the `ports:` line. All settings are literal values in `docker-compose.yml`—no `.env` file.

## Offline image

Import an image saved on another machine, point `image:` at the matching local tag if needed, then start without pulling:

```bash
docker load -i super-agent-node-0.1.2.tar
docker compose up -d
```

## Configuration

Edit `docker-compose.yml` directly. Key defaults:

- `image`: `ghcr.io/dustinkaiwang/super-agent-node:latest`
- `container_name` / `hostname`: `super-agent-node`
- `ports`: `28731:28731` (host port → container port)
- `NODE_NAME`: `linux-docker-node`
- `NODE_CONFIG_DIR`: `/data/config`, `NODE_WORKDIR`: `/data/workspaces`
- `NODE_ID`: optional fixed node ID

The container uses `restart: unless-stopped`. After allowing TCP port `28731` through the firewall, add `http://<server-ip>:28731` as a remote node in the control plane. Check status with `curl -s http://127.0.0.1:28731/local/status`.

Routine operations: `docker compose logs -f super-agent-node`, `docker compose ps`, `docker compose restart`, `docker compose down`.

If the host has an NVIDIA GPU, install `nvidia-container-toolkit` and uncomment the GPU section in `docker-compose.yml`.

## GHCR image visibility

GHCR package views and pulls may be private when a package is first published. After the first release, open the GitHub package page and set the `super-agent-node` package to **Public** if the server should pull it anonymously.

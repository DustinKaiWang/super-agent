**English** | [简体中文](README.zh-CN.md)

# Super Agent Linux Docker Node

This directory is a standalone Docker Compose deployment. Copy it to any path on any Linux server—without cloning the source repository or keeping Git metadata—then run `./up.sh`. Images are fetched by version from GHCR.

## Start

```bash
./up.sh            # Pull latest and start
./up.sh v0.1.2     # Pull 0.1.2 and start
./up.sh 0.1.2      # Same as v0.1.2
```

The first run creates a default `.env` in this directory. Edit it to change the image, version, node name, port, hostname, or node ID.

## Offline image

Import an image that was saved on another machine, then skip the network pull:

```bash
docker load -i super-agent-node-0.1.2.tar
./up.sh --no-pull 0.1.2
```

If `.env` already contains `NODE_APP_VERSION=0.1.2`, you can run `./up.sh --no-pull` without passing a version.

## Configuration

| Variable | Default | Description |
| --- | --- | --- |
| `NODE_IMAGE` | `ghcr.io/dustinkaiwang/super-agent-node` | Base image name |
| `NODE_APP_VERSION` | `latest` | Image tag; a version argument temporarily overrides it |
| `NODE_NAME` | `linux-docker-node` | Node display name |
| `NODE_PORT` | `28731` | Host port mapped to container port `28731` |
| `NODE_HOSTNAME` | `super-agent-node` | Container hostname |
| `NODE_ID` | empty | Optional fixed node ID |

The container uses `restart: unless-stopped`. After the firewall allows TCP port `28731`, add `http://<server-ip>:28731` as a remote node in the control plane. Use `curl -s http://127.0.0.1:28731/local/status` for a quick status check.

Use `docker compose logs -f super-agent-node`, `docker compose ps`, `docker compose restart`, and `docker compose down` for routine operations.

If the host has an NVIDIA GPU, install `nvidia-container-toolkit` and uncomment the GPU section in `docker-compose.yml`.

## GHCR image visibility

GHCR package views and pulls may be private when a package is first published. After the first release, open the GitHub package page and set the `super-agent-node` package to **Public** if the server should pull it anonymously.

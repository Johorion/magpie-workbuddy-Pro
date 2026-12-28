# Headless Wine Turing Shield signer (NAS / Linux)

This directory packages a self-contained Linux sidecar that signs WorkBuddy
domestic `X-Device-Token` values through Wine and exposes the same HTTP API
as `scripts/turing-server.mjs`:

- `GET /health` → `{ ok: true, backend: "wine-turing", ... }`
- `POST /token` with `Authorization: Bearer <key>` → `{ ok: true, token, expiresAt }`

The plugin side uses `WORKBUDDY_TURING_URL=http://<nas>:4618/token` and the
same `WORKBUDDY_TURING_KEY` value.

## Build and run

```sh
docker build -t workbuddy-turing-wine:local scripts/turing-wine
docker run -d \
  --name workbuddy-turing-wine \
  --restart unless-stopped \
  --security-opt seccomp=unconfined \
  -p <host>:4618:4618 \
  -e WORKBUDDY_TURING_KEY=<random-hex> \
  workbuddy-turing-wine:local
```

- Image size is about 1 GB (Wine + Node base image); idle memory is about 86 MB.
- On first start `entrypoint.sh` initializes the Wine prefix, sets the Wine
  Windows version to `win10` (Wine 8 needs this for Node 22), runs
  `scripts/setup-shim.sh`, and probes the runner.
- Without seeding, `setup-shim.sh` downloads the official WorkBuddy Windows
  package (for its domestic `turing-sdk`) and the official Node.js Windows
  runtime, verifies their SHA-256 checksums, and stores them in the persistent
  `/data/magpie-workbuddy-turing-shim` directory. Nothing is downloaded at
  request time after setup.
- Optional offline seeding: place the official domestic SDK at
  `scripts/turing-wine/opt/workbuddy-turing/seed/win-sdk/native/turing-sdk/`
  before `docker build`. `entrypoint.sh` copies it into the shim directory
  when present. This path is gitignored and **no proprietary SDK binaries
  are committed to this repository**.

## Environment

- `WORKBUDDY_TURING_KEY` (required): Bearer key for `POST /token`; the
  container refuses to start without it.
- `PORT`: listen port inside the container, default `4618`.
- `TOKEN_TIMEOUT_MS`: response deadline for a token request, default `7000`.
- `WORKBUDDY_TURING_SHIM_DIR`: persistent shim/cache directory, default
  `/data/magpie-workbuddy-turing-shim` (mount `/data` if you want the
  downloaded SDK and Wine prefix to survive container replacement).

Tokens stay in memory in the sidecar and are never logged or written to the
repository.

## Attribution and license

The Linux headless Wine runner sources in this directory (`Dockerfile`,
`entrypoint.sh`, `server.mjs`, and `opt/workbuddy-turing/`) are adapted from
[wscffaa/magpie-workbuddy-turing](https://github.com/wscffaa/magpie-workbuddy-turing),
licensed under the MIT License. Copyright (c) wscffaa and contributors.

This repository keeps the MIT License (see the repository root `LICENSE`).
The upstream runner's MIT attribution applies to the files listed above.

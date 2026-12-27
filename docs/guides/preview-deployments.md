# Preview Deployments Setup Guide

This guide walks through setting up PR preview deployments for opencouncil-tasks. Previews are deployed to `https://pr-N.tasks.opencouncil.dev` when a PR is opened against `main`.

## Prerequisites

Before starting, ensure you have:

- [ ] Access to the `schemalabz/opencouncil-tasks` GitHub repository (admin)
- [ ] Access to the preview droplet (SSH as root)
- [ ] Access to DNS management for `opencouncil.gr`
- [ ] Cachix account with access to the `opencouncil` cache

## Architecture Overview

```
┌─────────────────┐     ┌──────────────┐     ┌─────────────────────┐
│   GitHub PR     │────▶│   GitHub     │────▶│    Cachix           │
│   (opened)      │     │   Actions    │     │    (binary cache)   │
└─────────────────┘     └──────────────┘     └─────────────────────┘
                               │                        │
                               │ SSH deploy             │ nix-store --realise
                               ▼                        ▼
                        ┌──────────────────────────────────────────┐
                        │           Preview Droplet                 │
                        │  ┌────────────────────────────────────┐  │
                        │  │ Caddy (reverse proxy + TLS)        │  │
                        │  │   pr-N.tasks.opencouncil.dev:443    │  │
                        │  └─────────────────┬──────────────────┘  │
                        │                    │                      │
                        │                    ▼                      │
                        │  ┌────────────────────────────────────┐  │
                        │  │ systemd: opencouncil-tasks-preview@│  │
                        │  │   localhost:40000+N                │  │
                        │  └────────────────────────────────────┘  │
                        └──────────────────────────────────────────┘
```

---

## Step 1: Configure DNS

Add a wildcard DNS A record pointing to the preview droplet.

**Action:** In your DNS provider (e.g., Cloudflare, DigitalOcean DNS), create:

```
Type: A
Name: *.tasks
Value: <DROPLET_IP_ADDRESS>
TTL: 300 (or auto)
```

The [file storage](#file-storage) needs a record for its host too. `storage.opencouncil.dev` has none of its own: the wildcard record of `opencouncil.dev` covers it.

**Verification:**
```bash
# Wait a few minutes for DNS propagation, then:
dig +short test.tasks.opencouncil.dev
# Should return: <DROPLET_IP_ADDRESS>
```

---

## Step 2: Configure GitHub Repository

### 2.1 Create the Preview Environment

1. Go to repository **Settings** → **Environments**
2. Click **New environment**
3. Name: `preview`
4. Click **Configure environment**

### 2.2 Add Repository Secrets

Go to **Settings** → **Secrets and variables** → **Actions** → **Secrets tab**

Add these secrets (click "New repository secret" for each):

| Secret Name | Description | How to Get |
|-------------|-------------|------------|
| `CACHIX_AUTH_TOKEN` | Cachix authentication token | [cachix.org](https://cachix.org) → Settings → Auth Tokens |
| `PREVIEW_DEPLOY_SSH_KEY` | SSH private key for droplet access | Generate with `ssh-keygen -t ed25519 -C "github-preview-deploy"` |
| `PREVIEW_HOST` | Droplet IP address | Your droplet's public IP |
| `PREVIEW_USER` | SSH username (optional, defaults to `opencouncil`) | Usually `opencouncil` |

**Generate SSH key pair:**
```bash
# On your local machine
ssh-keygen -t ed25519 -C "github-preview-deploy" -f preview-deploy-key -N ""

# Copy the PRIVATE key content to PREVIEW_DEPLOY_SSH_KEY secret
cat preview-deploy-key

# You'll add the PUBLIC key to the droplet in Step 3
cat preview-deploy-key.pub
```

**Verification:**
- Go to Settings → Secrets → Actions
- You should see: `CACHIX_AUTH_TOKEN`, `PREVIEW_DEPLOY_SSH_KEY`, `PREVIEW_HOST`

---

## Step 3: Configure the Preview Droplet

SSH into the droplet as root:
```bash
ssh root@<DROPLET_IP>
```

### 3.1 Add the Deploy SSH Key

Add the public key from Step 2.2 to the `opencouncil` user:

```bash
# Create user if it doesn't exist (the NixOS module will also create it)
useradd -m -s /bin/bash opencouncil || true

# Add the public key
mkdir -p /home/opencouncil/.ssh
echo "ssh-ed25519 AAAA... github-preview-deploy" >> /home/opencouncil/.ssh/authorized_keys
chmod 700 /home/opencouncil/.ssh
chmod 600 /home/opencouncil/.ssh/authorized_keys
chown -R opencouncil:opencouncil /home/opencouncil/.ssh
```

### 3.2 Update the NixOS Flake

Edit `/etc/nixos/flake.nix`:

```bash
nano /etc/nixos/flake.nix
```

Update it to include opencouncil-tasks:

```nix
{
  description = "Preview server configuration";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-24.11";
    pr-previews.url = "github:schemalabz/pr-previews";
    opencouncil.url = "github:schemalabz/opencouncil";
    opencouncil-tasks.url = "github:schemalabz/opencouncil-tasks";
  };

  outputs = { self, nixpkgs, pr-previews, opencouncil, opencouncil-tasks, ... }: {
    nixosConfigurations.preview = nixpkgs.lib.nixosSystem {
      system = "x86_64-linux";
      modules = [
        pr-previews.nixosModules.default
        ./configuration.nix
      ];
    };
  };
}
```

### 3.3 Update the NixOS Configuration

Edit `/etc/nixos/configuration.nix`:

```bash
nano /etc/nixos/configuration.nix
```

Configure the generic [pr-previews](https://github.com/schemalabz/pr-previews)
module — project behavior (start script, hooks) comes from each app flake's
`previews` export; the host only sets host-level knobs:

```nix
{ config, pkgs, ... }:

{
  # ... existing configuration ...

  # Caddy web server (if not already configured)
  services.caddy.enable = true;

  # Per-PR previews for both projects (opencouncil on 3000+N, tasks on 40000+N)
  services.pr-previews = {
    enable = true;
    user = "opencouncil";
    group = "opencouncil";
    # One S3 server for the uploads of all previews
    storage = {
      enable = true;
      host = "storage.opencouncil.dev";
    };
    projects = {
      opencouncil = lib.mkMerge [
        opencouncil.previews.opencouncil
        { envFile = "/var/lib/opencouncil-previews/.env"; }
      ];
      opencouncil-tasks = lib.mkMerge [
        opencouncil-tasks.previews.opencouncil-tasks
        { envFile = "/var/lib/opencouncil-tasks-previews/.env"; }
      ];
    };
  };

  # ... rest of configuration ...
}
```

Each project that uses the storage also needs its own `storage` block, which gives the variables their names (`DO_SPACES_*`). See `hosts/preview/configuration.nix` in [nix-openclaw](https://github.com/schemalabz/nix-openclaw), and [Shared file storage](https://github.com/schemalabz/pr-previews#shared-file-storage) in `pr-previews`.

### 3.4 Create the Environment File

Create the directory and environment file:

```bash
mkdir -p /var/lib/opencouncil-tasks-previews
nano /var/lib/opencouncil-tasks-previews/.env
```

Add the required environment variables:

```env
# =============================================================================
# Authentication
# =============================================================================
# API tokens for authenticating requests (JSON array format)
# Use the same token when connecting opencouncil preview to this tasks preview
API_TOKENS=["your-preview-api-token-here"]

# =============================================================================
# Storage
# =============================================================================
# No storage key here: a preview gets its own bucket and key when it is created
# (see "File storage"). These two are for a build that cannot use them.
DO_SPACES_ENDPOINT=https://fra1.digitaloceanspaces.com
DO_SPACES_BUCKET=your-bucket-name

# =============================================================================
# External Services
# =============================================================================
ELEVENLABS_API_KEY=your-elevenlabs-key
PYANNOTE_DIARIZE_API_URL=https://your-pyannote-url
PYANNOTE_API_TOKEN=your-pyannote-token
MUX_TOKEN_ID=your-mux-token-id
MUX_TOKEN_SECRET=your-mux-token-secret
ANTHROPIC_API_KEY=your-anthropic-key

# =============================================================================
# YouTube downloads
# =============================================================================
# Residential proxy (pi-proxy). YouTube answers the droplet's datacenter IP with
# "Sign in to confirm you're not a bot", so every download fails without this.
# Same value as production. The proxy authorises callers by IP, so the preview
# droplet's IP must also be in pi-proxy's Allow list.
YTDLP_PROXY=http://your-proxy-host:3128

# =============================================================================
# CORS
# =============================================================================
CORS_ORIGINS_ALLOWED=https://opencouncil.gr,https://*.opencouncil.dev,https://*.tasks.opencouncil.dev
```

Set proper permissions:

```bash
chown -R opencouncil:opencouncil /var/lib/opencouncil-tasks-previews
chmod 600 /var/lib/opencouncil-tasks-previews/.env
```

### 3.5 Apply the Configuration

```bash
# Update flake inputs to get latest opencouncil-tasks
nix flake update opencouncil-tasks --flake /etc/nixos

# Rebuild and switch to new configuration
nixos-rebuild switch --flake /etc/nixos#preview
```

**Verification:**
```bash
# Check that the management scripts are available
which opencouncil-tasks-preview-create
which opencouncil-tasks-preview-destroy
which opencouncil-tasks-preview-list

# Check Caddy is running
systemctl status caddy
```

---

## Step 4: Verify the Setup

### 4.1 Test SSH Access from GitHub Actions

From your local machine (simulating GitHub Actions):

```bash
ssh -i preview-deploy-key opencouncil@<DROPLET_IP> "echo 'SSH works'"
```

### 4.2 Test Manual Preview Creation

Build and deploy a test preview manually:

```bash
# On your local machine, in the opencouncil-tasks repo
nix build .#opencouncil-tasks-prod
cachix push opencouncil ./result
STORE_PATH=$(readlink ./result)
echo "Store path: $STORE_PATH"

# On the droplet (as opencouncil user)
ssh opencouncil@<DROPLET_IP>
sudo opencouncil-tasks-preview-create 999 <STORE_PATH>
```

### 4.3 Test the Preview

```bash
# Health check
curl https://pr-999.tasks.opencouncil.dev/health

# Should return JSON with status: "healthy"
```

### 4.4 Clean Up Test Preview

```bash
ssh opencouncil@<DROPLET_IP> "sudo opencouncil-tasks-preview-destroy 999"
```

---

## Step 5: Test with a Real PR

1. Create a new branch and make a small change
2. Open a PR against `main`
3. Watch the GitHub Actions workflow run
4. Check the PR comment for the preview URL
5. Test the preview
6. Close/merge the PR and verify cleanup

---

## Connecting OpenCouncil Preview to Tasks Preview

When testing both services together:

1. Deploy opencouncil preview at `https://pr-N.opencouncil.dev`
2. Deploy opencouncil-tasks preview at `https://pr-M.tasks.opencouncil.dev`

Configure only that OpenCouncil preview using `/var/lib/opencouncil-previews/pr-N/.env.local` on the preview host (do not edit the shared environment):

```env
TASK_API_URL=https://pr-M.tasks.opencouncil.dev
TASK_API_KEY=your-preview-api-token-here  # Same as in tasks .env
```

---

The `preview-link` comment also gives both previews one bucket, as in production: a file that a person uploads on the app preview takes the own-Spaces path here. With a manual override in `.env.local` after the first deploy, the app preview takes the bucket at its next deploy. A URL from a different bucket correctly takes the direct-file path.

Restart `opencouncil-preview@<3000+N>` after changing its override. Verify the running process uses the paired tasks URL and that callbacks point back to `https://pr-N.opencouncil.dev`. Keep API keys out of logs and PR comments.

## File storage

The previews share one S3 server (SeaweedFS) on the preview host, at `https://storage.opencouncil.dev`. The [pr-previews](https://github.com/schemalabz/pr-previews) module runs it. Each preview has its own bucket and key. A file is at `https://storage.opencouncil.dev/<bucket>/<key>`, and `DO_SPACES_PATH_STYLE=true` selects this form.

- A new push keeps the files. They go away when the PR closes. A linked app preview uses the same bucket, and the files stay until both PRs close.
- All previews together may store 5 GB. After that, an upload fails on every preview without the label below. The label `preview-large-files` on the PR lets its preview go over that, up to 8 GB for all previews together. For linked previews, the label on one of the two PRs is enough. When you remove the label, the change applies at the next deploy.
- When the server has less than 3 GB of free disk, an upload fails on every preview, with the label too.
- A build from before this storage gets no key, so its uploads fail. Rebase the PR on `main`.

## Testing a preview during PR review

To exercise a task endpoint against a running preview (`https://pr-<N>.tasks.opencouncil.dev`):

- **Auth**: the preview runs on whatever `pr-<N>.tasks.opencouncil.dev` resolves to. Get the Bearer token from `API_TOKENS` in the preview's env file (`/var/lib/opencouncil-tasks-previews/.env` on that droplet). Verify with `GET /health` + the token → response includes `"authenticated": true`.
- **Pipeline endpoints work**: previews have their own storage (see "File storage"), the yt-dlp and deno the flake pinned at build, and `YTDLP_PROXY`. Storage and download stages are exercisable end to end. `./scripts/smoke.sh` locally remains the faster loop for a full pipeline run.
- **After editing the preview env**, restart the service: `systemctl restart opencouncil-tasks-preview@<40000+N>`. Confirm the variable actually loaded via `/proc/<MainPID>/environ` — `systemctl show -p Environment` does **not** show `EnvironmentFile` vars and gives a false negative.
- **Capturing callbacks**: run a callback listener (`./scripts/cb-listener.py` — appends each callback body to a JSONL file) + ngrok locally, not on the droplet (its bare NixOS PATH has no python/node). The `callbackUrl` must be a domain or localhost — `validateUrl` rejects bare IPs.

---

## Troubleshooting

### Preview not deploying

1. Check GitHub Actions logs for the workflow run
2. Verify secrets are configured correctly
3. Test SSH access manually

### Preview not accessible

```bash
# On droplet, check service status
systemctl status opencouncil-tasks-preview@40123  # For PR #123

# Check logs
journalctl -u opencouncil-tasks-preview@40123 -n 50

# Check Caddy config exists
cat /etc/caddy/conf.d/tasks-pr-123.conf

# Check Caddy status
systemctl status caddy
```

### Health check failing

```bash
# Test locally on droplet
curl http://localhost:40123/health

# Check environment variables are loaded
systemctl show opencouncil-tasks-preview@40123 --property=Environment
```

### Build not found on Cachix

```bash
# On droplet, try fetching manually
nix-store --realise /nix/store/...-opencouncil-tasks-prod-1.0.0

# Check Cachix is configured
cat /etc/nix/nix.conf | grep substituters
```

---

## Management Commands

All commands run on the droplet:

```bash
# List active previews
opencouncil-tasks-preview-list

# View logs for PR #123
opencouncil-tasks-preview-logs 123

# View last 100 lines
opencouncil-tasks-preview-logs 123 -n 100

# Manually create preview
sudo opencouncil-tasks-preview-create <PR_NUM> <NIX_STORE_PATH>

# Manually destroy preview
sudo opencouncil-tasks-preview-destroy <PR_NUM>

# Check specific service
systemctl status opencouncil-tasks-preview@40123  # For PR #123
```

---

## Port Allocation

To avoid conflicts:
- **opencouncil** (main app): base port 3000 (PR #N → port 3000+N)
- **opencouncil-tasks**: base port 40000 (PR #N → port 40000+N)

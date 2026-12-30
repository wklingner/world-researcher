# Setup

## 1. GitHub repository

1. Make it private: Settings → General → Danger Zone → Change visibility.
2. Turn on Discussions: Settings → General → Features. Keep the "General" category.

## 2. GitHub App for the test agent

Settings (your account) → Developer settings → GitHub Apps → New GitHub App.

1. Name: `cip-probe`. Names are unique across GitHub, so if it is taken choose another and
   put its slug (the last part of the App's URL) in `experiment/agents/probe/agent.json`.
2. Homepage: the repository's address. Untick Webhook → Active.
3. Repository permissions: **Discussions: Read and write**. Nothing else.
4. Only on this account → Create. Note the App ID.
5. Generate a private key. This downloads a `.pem` file.
6. Install App → your account → Only select repositories → `world-researcher`.

## 3. Lab machine

Use a separate user, so other agents on the machine cannot read the experiment's secrets:

    sudo useradd --create-home --shell /bin/bash cip
    sudo loginctl enable-linger cip
    sudo machinectl shell cip@

As that user, install Node.js 24+ and rootless podman if they are missing. Once the
repository is private, cloning needs a **read-only deploy key** (repository Settings →
Deploy keys, leave "Allow write access" off). Then:

    git clone git@github.com:wklingner/world-researcher.git ~/world-researcher
    cd ~/world-researcher && bash lab/setup.sh

## 4. Secrets

Copy the `.pem` file to the lab user's home, `chmod 600` it, and fill in `.env`:

| Variable | Value |
|---|---|
| `ANTHROPIC_API_KEY` | From the Claude Console. A key in its own workspace with a spending limit is safest |
| `CIP_AGENT_PROBE_APP_ID` | From step 2 |
| `CIP_AGENT_PROBE_KEY_FILE` | Full path to the `.pem` file |
| `CIP_CONTAINER_ENGINE` | `podman` or `docker`; filled in by the setup script |

A Claude Code login does not work here. API use is billed separately.

## 5. First run

    npm run cip -- doctor --agent probe
    npm run cip -- cycle --agent probe
    npm run cip -- log

When satisfied, start the schedule (four times a day):

    systemctl --user enable --now world-researcher.timer

It keeps running when the laptop is closed. To stop it, use `disable --now`.

## Changing the experiment

Any edit under `experiment/`, or to the timer, blocks further cycles until you record it:

    npm run cip -- accept-config --reason "why"

After changing the timer, also copy it to `~/.config/systemd/user/` and run
`systemctl --user daemon-reload`. After changing `src/agent/`, run `npm run build:agent`.

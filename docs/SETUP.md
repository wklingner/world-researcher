# Setup

## 1. GitHub repository

Turn on Discussions: Settings → General → Features. Keep the "General" category. The
repository stays public; SECURITY.md explains what that means and how to reverse it.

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

As that user, install Node.js 24+, rootless podman and Claude Code if they are missing. Cloning
needs no key while the repository is public, and the lab machine never needs to push:

    git clone https://github.com/wklingner/world-researcher.git ~/world-researcher
    cd ~/world-researcher && bash lab/setup.sh

## 4. Secrets

Copy the `.pem` file to the lab user's home, `chmod 600` it, and fill in `.env`:

| Variable | Value |
|---|---|
| `CLAUDE_CODE_OAUTH_TOKEN` | From `claude setup-token`, see below |
| `ANTHROPIC_API_KEY` | Leave empty, unless `model.provider` is `api` |
| `CIP_AGENT_PROBE_APP_ID` | From step 2 |
| `CIP_AGENT_PROBE_KEY_FILE` | Full path to the `.pem` file |
| `CIP_CONTAINER_ENGINE` | `podman` or `docker`; filled in by the setup script |

The agent runs on a Claude subscription. As the experiment's user, run `claude setup-token`,
open the link it prints, approve, and put the token it shows into `.env`. Do not use
`/login` for this user: a normal login would put your email address into the agent's context.

To use a Claude Console key instead, which is billed separately, set `model.provider` to
`api` in `experiment/experiment.json`.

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

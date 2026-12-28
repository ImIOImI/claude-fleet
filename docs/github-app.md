# Setting up GitHub access with your own GitHub App

Container workspaces never hold a long-lived GitHub token. Every `git` and `gh` call inside a workspace asks the desktop for a fresh token, which is your own GitHub sign-in narrowed to **one repository**, lasting at most as long as your sign-in (8 h), and revoked as soon as the operation ends. GitHub's audit log shows the action as you, via the App.

To make that work, the desktop needs a **GitHub App** that it signs in through. This guide covers creating one, wiring it into claude-fleet, and the mistakes that produce confusing errors.

> **One App per desktop.** Every workspace's tokens come from the App whose client ID is in Settings → Account. A repository is reachable only if *that* App is installed on it. If you use claude-fleet for both work and personal repos, either install one App on both owners or switch client IDs (and sign in again) when you switch.

## 1. Create the App

On GitHub: **Settings → Developer settings → GitHub Apps → New GitHub App** (for an org-owned App, the org's Settings → Developer settings instead).

- **GitHub App name**: anything, e.g. `claude-fleet-<you>`.
- **Homepage URL**: any URL, e.g. `https://github.com/ImIOImI/claude-fleet`.
- **Callback URL**: leave empty. claude-fleet uses the device flow, not a redirect.
- **Expire user authorization tokens**: **on** (the default). claude-fleet refuses a sign-in that doesn't expire.
- **Enable Device Flow**: **on**. Without it the sign-in can't start.
- **Webhook → Active**: **off**. claude-fleet doesn't receive webhooks.
- **Where can this GitHub App be installed?**: *Only on this account* for a personal App; *Any account* if others will install it.

### Repository permissions

A workspace token asks GitHub for a fixed set of permissions that depends on the access level of the rule that matched (Edit workspace → GitHub access). **If the App's installation lacks any one of them, GitHub refuses the whole token.** Settings → Account warns ahead of time: it compares each installation's accepted permissions with the highest level your workspace rules use for that owner, and names anything missing. Grant at least the column for the highest level you use:

| Permission | `read` | `write` | `write-prs` | `write-ci` |
|---|---|---|---|---|
| Metadata | Read | Read | Read | Read |
| Contents | Read | **Write** | **Write** | **Write** |
| Issues | Read | Read | **Write** | **Write** |
| Pull requests | Read | Read | **Write** | **Write** |
| Checks | | | Read | Read |
| Commit statuses | | | Read | Read |
| Actions | | | Read | **Write** |
| Workflows | | | | **Write** |

The simplest choice is the whole `write-ci` column. The source of truth is `levelPermissions` in `src/main/github/tokenBroker.ts`.

Create the App. On its General page, note the **Client ID** (it starts with `Iv`) and click **Generate a new client secret**. Copy the secret now; GitHub shows it once.

## 2. Install the App

Authorizing an App and installing it are different steps:

- **Authorize** = "who you are". Signing in through claude-fleet does this.
- **Install** = "which repositories it may touch". A token can only reach repositories the App is installed on, even repositories you own.

From the App's settings page click **Install App** (or open `https://github.com/apps/<app-slug>/installations/new`), pick the account or org, and choose **All repositories** or the specific ones workspaces will use. Repeat for every owner whose repositories you need.

The page at `github.com/settings/connections/applications/<client-id>` only shows the authorization. "has not been installed on any accounts you have access to" there means step 2 is still missing.

## 3. Point claude-fleet at the App

In claude-fleet: **Settings → Account → GitHub**.

1. **GitHub App client ID**: paste the `Iv…` ID and **Save**.
2. **Client secret**: paste the secret and **Save**. It's kept in this computer's secret storage and never sent to a workspace. "Saved for a different client ID" means it belongs to another App.
3. **Sign in with GitHub.** A sign-in belongs to the App that issued it, so saving a new client ID signs you out (and revokes the old App's token on GitHub when its secret is still saved), showing *"Sign in again: the GitHub App changed."* Sign in again; the device-code page on github.com must name **your** App.
4. The readiness line should read: *Workspace git and gh act as @&lt;login&gt;*. Any line below it saying *The GitHub App installation on &lt;owner&gt; doesn't grant …* lists permissions to add (see the table above).

## 4. Give each workspace access

Each container workspace has its own rules: **Edit workspace → GitHub access**. A rule is a repo pattern (`owner/repo`, `owner/*` or `owner/prefix*`), Public/Private toggles, a level (`read`, `write`, `write-prs`, `write-ci`) and an optional expiry. Rules apply immediately, without recreating the container.

Requests: with *Ask*, an agent that needs a repo outside its rules raises a popup in the app; you can grant it for a while or deny it.

`GH_TOKEN` / `GITHUB_TOKEN` set in a workspace's env are **removed** from containers whenever the client ID is a GitHub App's, so a personal access token can't be used to bypass the rules.

## Troubleshooting

Messages come from the desktop and appear in the output of the `git` or `gh` command that failed.

| Message | Cause and fix |
|---|---|
| `GitHub refused a <level> token for <owner/repo>: the GitHub App installation on <owner> or your sign-in doesn't grant <permissions>…` | The installation lacks one of the permissions that level asks for. Settings → Account names the missing one(s). Add them under the App's **Permissions & events**, then accept the change on the installation (GitHub → Settings → Applications → Installed GitHub Apps → **Configure** → review the request). The installation keeps the old permissions until you accept. |
| `the GitHub App isn't installed on <owner>, or <login> doesn't have access to <owner/repo>` | The App has no installation on `<owner>`, or the repo isn't selected in it, or your account can't access the repo. Install the App on `<owner>` (step 2) and select the repo. |
| `Sign in again: the GitHub App changed.` | The client ID changed since you signed in. Sign in again in Settings → Account. |
| `GitHub refused a token for <owner/repo>: <status> (<message>)` | Any other refusal, with GitHub's own message. |
| `GitHub refused the client secret or your sign-in (401)` | The client secret doesn't match the App, or the sign-in was revoked. Generate a new secret and save it, or sign in again. |
| `Add the GitHub App's client secret in Settings → Account.` | No secret saved for the current client ID. |
| `The client ID in Settings → Account isn't a GitHub App's (Iv…)` | An OAuth App's client ID. Desktop sign-in works with it; workspace tokens don't. |
| `Your GitHub sign-in doesn't expire, so it isn't a GitHub App sign-in.` | *Expire user authorization tokens* is off on the App, or the sign-in predates the App. Turn it on and sign in again. |
| `<repo> isn't in this workspace's GitHub access.` | No rule matches. Add one under Edit workspace → GitHub access. |
| `<repo> is <visibility>, and this workspace's <pattern> rule allows … repos only.` | The rule matched but its Public/Private toggle leaves this repo out. |

Every issue, refusal and revoke is logged as a `github-token` row in the errors table (readable with the `list_errors` MCP tool) with the repo, level, login and GitHub's status. The token itself is never logged.

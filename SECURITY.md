# Security

## Reporting a vulnerability

Please report it privately through [GitHub's private vulnerability reporting](https://github.com/0xskars/agent-report-umlando/security/advisories/new), not in a public issue. Include what you found, how to reproduce it and the Agent Report Umlando and Orca versions.

Fixes go into the latest version.

## What Umlando can do

Agent Report Umlando is a `trusted-worker` plugin: its worker runs as a Node.js process on the Orca host with your user account's access. It listens on `127.0.0.1:41917` only and refuses requests from browsers (an `Origin` header) or with a non-loopback `Host`. It runs `git` commands that only query a repository (`rev-parse`, `remote get-url`, `log`, `diff --name-only`, `status`) in workspaces Orca lists, in repositories inside them, and in the folder an agent's report names as its `cwd`; it never commits, checks out or edits files, though `git status` may refresh git's own index as it does by default. Its only network request out is the one **Check for updates** in the Guide makes when you click it: an anonymous HTTPS `GET` of `https://api.github.com/repos/0xskars/agent-report-umlando/releases/latest`, with no token, cookies or data about you or your work, no redirects, and an 8-second limit. It never checks in the background, and never installs or changes a plugin: **Get update** only opens Orca's catalog page for Umlando in your browser (Orca may ask you first), and Orca does any update.

In a workspace it writes only under `.umlando/`: a `.gitignore` that keeps the folder out of git (one you wrote there yourself is left alone), an empty `Worklog` when the large view opens, and temporary request and response files in `summaries/` for Summarize and Organize with AI.

It asks Orca for:

| Capability | Why |
| --- | --- |
| `storage:own` | Keep entries, summaries and view state in Umlando's own storage. Remove older days you select and confirm in Umlando. |
| `settings:own` | Read Umlando's own settings. |
| `agent:read` | Hear agent status changes, to open and close entries, and list running agents. |
| `workspace:read` | List workspaces: the project, branch and path for each entry, and the focused workspace. |
| `workspace:write` | Show an entry's workspace, focus its terminal and open the large view tab. |
| `agent:launch` | Resume an entry's session or launch the agent you ask to summarize or organize work. |
| `terminal:send` | Type the Summarize request into the agent session you send it to. |
| `history:read` | Session titles for entries whose terminal title says little (titles and metadata, never the conversation). |

It also registers an `agent.tool.after` hook, which keeps only the paths of files an agent edits, and the `umlando` MCP server, which Orca hands to the agents it launches.

`orca plugin inspect .` prints the same access as Orca describes it.

## Work log storage

New entries are compressed, not encrypted. There is no automatic eviction, external archive or MCP tool for deleting days. Only the Umlando panel or worklog tab can confirm a selection of older days. If interrupted, Umlando finishes a confirmed deletion on the next start. Deletion includes unreadable data on selected days. Grouping choices that might belong to another unreadable day are kept until Umlando can tell which entries remain. See [Storage limits](docs/guide.md#storage-limits).

## Activity grouping

Local grouping reads only the worklog. View corrections and accepted group names and memberships are kept in private plugin storage, separately from entries. A report fingerprint helps identify retries without storing its working directory in the entry.

**Organize with AI** starts a new agent session only after you preview the filtered selection, pick an agent and click **Send**. Umlando writes an instruction file with temporary entry and project numbers, titles, branches and up to three basenames each under `.umlando/summaries/` in the focused workspace. Its launch prompt names that file and a unique reply file. No conversation, report body, session ID, commit subject, diff or file content is included. Review the list for sensitive names. The selected agent may run commands, read other files or send data to a model provider under its own settings; instructions are not a sandbox. Cancel stops waiting, not the agent. Files are removed on reply, cancellation, timeout or normal shutdown; late replies and files left by a crash may remain.

**Summarize** is separate and can send an existing session a request to read the period's more detailed work log, including notes, paths, commit subjects and next steps. See [Summaries](docs/guide.md#summaries).

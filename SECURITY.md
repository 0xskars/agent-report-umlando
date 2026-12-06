# Security

## Reporting a vulnerability

Please report it privately through [GitHub's private vulnerability reporting](https://github.com/0xskars/agent-report-umlando/security/advisories/new), not in a public issue. Include what you found, how to reproduce it and the Agent Report Umlando and Orca versions.

Fixes go into the latest version.

## What Umlando can do

Agent Report Umlando is a `trusted-worker` plugin: its worker runs as a Node.js process on the Orca host with your user account's access. It listens on `127.0.0.1:41917` only and refuses requests from browsers (an `Origin` header) or with a non-loopback `Host`. It runs read-only `git` commands in workspaces Orca lists. It writes files only when the large view opens: `.umlando/Worklog` and `.umlando/.gitignore` in that workspace. It makes no network requests out.

It asks Orca for:

| Capability | Why |
| --- | --- |
| `storage:own` | Keep entries, summaries and view state in Umlando's own storage. |
| `settings:own` | Read Umlando's own settings. |
| `agent:read` | Hear agent status changes, to open and close entries, and list running agents. |
| `workspace:read` | List workspaces: the project, branch and path for each entry, and the focused workspace. |
| `workspace:write` | Show an entry's workspace, focus its terminal and open the large view tab. |
| `agent:launch` | Resume an entry's session and start the agent that writes a summary. |
| `history:read` | Session titles for entries whose terminal title says little (titles and metadata, never the conversation). |

It also registers an `agent.tool.after` hook, which keeps only the paths of files an agent edits, and the `umlando` MCP server, which Orca hands to the agents it launches.

`orca plugin inspect .` prints the same access as Orca describes it.

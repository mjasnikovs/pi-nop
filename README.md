<div align="center">

![pi-nop. Your daily driver. Minimal, lean context, guarded. Files, a web page and npm docs go into a guarded subagent. One answer goes back to pi.](https://raw.githubusercontent.com/mjasnikovs/pi-nop/master/assets/hero.svg)

# pi-nop

**Guarded subagents for [pi](https://pi.dev): repo search, a worker that writes code, web fetch,
npm package docs, code review, web search, and a `/plan` panel.**

[![npm](https://img.shields.io/npm/v/@mjasnikovs/pi-nop?color=cb3837&logo=npm)](https://www.npmjs.com/package/@mjasnikovs/pi-nop)
[![license](https://img.shields.io/badge/license-MIT-blue.svg)](#license)
[![pi extension](https://img.shields.io/badge/pi-extension-7c3aed)](https://pi.dev/packages)
[![types](https://img.shields.io/badge/TypeScript-strict-3178c6?logo=typescript&logoColor=white)](#development)

</div>

## What it does

When pi reads a big file, a web page or a package's types, all of that text stays in its
context. pi-nop hands the reading to a subagent with its own session. Only the answer comes back.
`subagent-work` can take a bounded part of a build the same way: it writes, tests and fixes, and pi
gets back what changed.

Only `subagent-work` can edit, write or run commands. The other subagents only read. Each tool can
use its own model, so a small local model can do the reading. Guards stop a run that loops or
stalls and start it again. The reading tools were tested on Gemma 12B and Qwen 3.8, and
`subagent-work` on Qwen4 35B-A3B.

## Install

```bash
pi install npm:@mjasnikovs/pi-nop
```

Needs pi 1.6.0 or later. `subagent-docs` needs `npm` on PATH, and `tar` too outside Windows.
Windows 10 1803 and Server 2019 or later ship the `tar.exe` it uses.

## Tools

The main agent calls these on its own. Name a tool in your prompt to make it use one.

| Tool | What it returns |
|---|---|
| `subagent` | Findings from reading many files, not the files. It uses read, grep, find and ls. |
| `subagent-work` | A short report of what it built and checked, and the files it changed. It uses read, grep, find, ls, edit, write and bash, and follows `AGENTS.md`. |
| `subagent-fetch` | What a query asks for from one web page, not the page. |
| `subagent-docs` | An answer from an npm package's types and README, with the latest version. Reads the installed copy, or downloads one. |
| `subagent-review` | The bugs in a code change, each one checked against the code. Nits, speculations and pre-existing bugs are listed apart. |
| `web-search` | Up to 10 results with title, URL and snippet. `exa` and `ddg` need no key. `brave` needs `BRAVE_SEARCH_API_KEY`. |
| `ask_user` | Your answer to one question with 2 to 5 options. You can also type your own. Esc on the options stops the turn. In print or json mode the model decides alone. |

A page or package has to fit in 75% of the subagent model's context window. A bigger one fails
the call. On a small local model, pick a model with a larger window for `subagent-fetch` and
`subagent-docs`.

## Work

The main agent may hand a bounded part of the work to `subagent-work`. Nothing forces it. The tool
asks it to put the goal, the limits and the check that proves it works into the task. A plan handed
by /plan adds one line: parts it spells out as independent, with separate files, can go to workers
in one message.

- Workers called in one message run side by side, up to `concurrency`.
- It loads no other pi extension. An extension of yours that confirms shell commands does not see
  its calls.
- Esc stops it. The files it wrote stay, and the error lists them.
- With `concurrency` 1 it holds the only slot while it works.

## Review

Ask for a code review and the main agent calls `subagent-review`. It needs `git` on PATH, except to
review named files. Nothing is posted anywhere.

| Ask for | What it reads |
|---|---|
| nothing special | Uncommitted changes, new files included. With none, the last commit. |
| the last commit | The last commit, and what you edited on top of it. |
| this branch | Everything since it left the default branch. |
| everything since a commit | Commits and uncommitted changes since then. |
| files or folders | Those files whole. Works without git. |

Up to four reviewers read the change, each on its own: one for `AGENTS.md` and `CLAUDE.md` rules,
one for bugs, one for what earlier commits did on purpose, one for code comments the change breaks.
The first needs such a file, and reads the one pi reads in each folder. The third needs old lines in
`git`. Each names the file, the line and the code. pi-nop checks that the code is really there. Then
a new subagent tries to prove each claim wrong.

| Label | Meaning |
|---|---|
| bug | The change causes it and the check confirmed it. |
| nit | The change breaks a rule in `AGENTS.md` or `CLAUDE.md`. |
| speculation | The check did not confirm it, or the code it names is not there. |
| pre-existing | The line that causes it is not part of the change. |

The main agent can reject a bug with a quote of the code that proves it wrong. The check then runs
again with that quote. A change bigger than 75% of the model's context window is refused. Review it
in parts with files.

## Plan

`/plan [request]` opens a panel with four steps. It needs the interactive UI. Plain `/plan`
reopens the current plan. `/plan` with text starts a new one and drops the current one.

1. Goal. The subagent writes one `GOAL:` line. Type to change it, or accept it.
2. Questions. It asks one at a time. Pick an option or type your own answer.
3. Steps. It writes the steps, the files to touch and the test commands. Type a change, or pick
   "Edit plan" to change it by hand.
4. Hand over. "Send to main context" sends the plan to the main agent.

Every plan with steps ends with a `REVIEW` part. When the steps are done, the main agent calls
`subagent-review` on everything since the hand over, fixes the bugs with a test for each, and
reviews again until a round has no bugs. Esc stops it. Edits you had not committed before the hand
over are reviewed too. Delete the part in "Edit plan" if you do not want it.

In the questions and steps it can look things up with `subagent`, `subagent-fetch`,
`subagent-docs` and `web-search`. What it learned goes in a `FACTS` part, each fact with the tool
it came from. A fact is sent back unless that tool returned in the planning. A step that needs a
pi-nop tool ends with its name, like `(subagent-docs)`. The main agent sees both in the plan.

After hand over the footer shows `plan: files 3/4 · outside 1`. That's 3 of 4 plan files written,
and 1 file written outside the plan. Run `/plan` again to see which steps are done.

## Config

`/nop-config` opens the panel. The file is `~/.pi/agent/pi-nop.json`.

| Key | Values | Default | Meaning |
|---|---|---|---|
| `subagent`, `subagent-work`, `subagent-fetch`, `subagent-docs` | `{model, thinkingLevel}` | pi's current one | Model per tool. `/plan` and `subagent-review` use the `subagent` one. |
| `web-search.engine` | `exa`, `brave`, `ddg` | `exa` | Search engine. |
| `concurrency` | 1 to 4 | unlimited | Subagents running at once. A review starts up to four, then one per line it checks. |
| `staleMinutes` | `off`, 5, 10, 20, 30 | 10 | Kill a run when the model sends nothing this long. |
| `toolCallMinutes` | `off`, 5, 10, 15, 30 | 15 | Kill a run when one tool call takes this long. Also the timeout for shell commands of the main agent and `subagent-work`. |
| `restarts` | 0 to 3 | 2 | How many times a killed run goes again. Also how often `/plan`, `subagent-fetch`, `subagent-docs` and `subagent-review` send a bad answer back, and how many notes the main agent gets per message. |
| `mainGuards` | `on`, `off` | `on` | Guard the main agent too. |

```json
{
    "subagent": {"model": "llama-server/qwen3.8", "thinkingLevel": "low"},
    "web-search": {"engine": "ddg"},
    "restarts": 1
}
```

`model` is `provider/id`, as pi lists it. `thinkingLevel` is `off`, `minimal`, `low`, `medium`,
`high`, `xhigh` or `max`. One unknown key or bad value makes pi-nop ignore the whole file, with a
warning that names it. The first `/nop-config` change then saves the old file as
`pi-nop.json.broken`, or `.broken-2` and on when older copies are there. A model pi no longer
lists falls back to pi's current one, with a warning.

`PI_NOP_SEARCH_ENGINE` overrides the engine. `PI_NOP_SEARCH_ENDPOINT` overrides its URL.

### Guards

A guard that trips kills the run and starts it again with a note. Past `restarts` the run fails.

| Guard | Trips on |
|---|---|
| loop | The same tool call five times in twenty, or one file re-read five times with no new lines. |
| stale | No output for `staleMinutes`. The clock pauses while a tool runs. |
| tool-call | One tool call past `toolCallMinutes`. |
| ground | Eight tool calls in a row that repeat or fail. |
| churn | Tool results past twice the context window. |
| leak | Tool call markup in the final answer. |
| repeat | The same block of lines eight times in a row. One line alone does not count. |
| circle | Two sentences said eight times each in one thinking block. |

For `subagent-work` a new edit clears the loop and ground counts, so edit, test, edit, test is not a
loop. A shell command gets `toolCallMinutes` as its timeout instead of a kill. A full context is
compacted instead of failing the run. After a restart the worker is told which files are already on
disk.

The main agent has its own guards. They never throw the conversation away.

| Guard | Trips on | Does |
|---|---|---|
| loop | The fourth try of a call that gave the same result three times. A new edit clears the count for reads and commands. | Blocks the call with a note. |
| tool-call | A shell command with no timeout of its own. | Adds `toolCallMinutes` as the timeout. |
| repeat, circle | The same as above, but only in the thinking. In the answer or a tool call: the same few characters (up to 64) over and over for 50 KB. | Stops the message, removes it and sends a note. |
| silent | A turn that ends with no answer and no tool call. | Sends a note. |

After `restarts` notes for one message of yours, the next loop ends the turn and pi-nop tells you
why.

## Development

```bash
bun install
bun run test
npm run lint
```

## License

[MIT](./LICENSE) © Edgars Mjasnikovs

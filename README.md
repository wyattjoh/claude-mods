# claude-mods

Claude Code mods (function-hook plugins), published as a marketplace.

## multi-skill

Claude Code only expands the slash command a prompt starts with. A second `/skill` later in the prompt stays plain text, and a skill marked `disable-model-invocation: true` can't be loaded by the model, so one prompt gets at most one user-only skill.

With multi-skill on, every `/skill` on the **first line** of a prompt is treated as if you invoked it:

- Each skill not yet loaded this session is added before your prompt as a hidden row, in the same shape the engine uses for a typed `/skill` (`<command-name>` row, then `Base directory for this skill: …` and the body).
- A short hidden note tells the model which first-line names refer to those skills. Your prompt is sent exactly as typed.
- Skills already loaded this session (typed, via the Skill tool, or by this mod) aren't loaded again. The list resets on `/clear` and after compaction.
- A dim line drawn under your prompt in the chat lists what the turn activated, e.g. `multi-skill: /alpha (leading), /beta · already loaded: /gamma · not found: /ghost`. It is part of how the prompt row is drawn, so it stays with that prompt as you scroll and after a resume; the model never sees it.
- While you type, matched skills on the first line are highlighted (green: will load, dim: already loaded, yellow: no SKILL.md found) and listed in a band above the prompt.

### Install

```
/plugin install multi-skill --marketplace wyattjoh/claude-mods
```

Or run it from a checkout: `claude --plugin-dir ./multi-skill`.

### Use

It's off until you turn it on for the session:

```
/multi-skill on       # or off, status; no argument toggles
```

Settings (in `/config`, or `pluginConfigs` in settings):

| Option | Default | Effect |
| --- | --- | --- |
| `enabledByDefault` | `false` | Start every session with multi-skill on |
| `haikuNote` | `false` | Have Haiku write the hidden note, tying each skill to your request; falls back to the fixed note if Haiku fails or takes more than 8s |

### Where skills are found

- Plain names: `.claude/skills/<n>/SKILL.md` and `.claude/commands/<n>.md` in the working directory and each parent up to the git root (the working directory alone outside a repo), then `~/.claude/skills`, `~/.claude/commands`, then any `~/.claude/skills/*/SKILL.md` whose frontmatter `name` matches.
- Directory-scoped `a/b:n`: `<cwd>/a/b/.claude/skills/<n>`, and `commands/a/b/n.md`-style command folders.
- Plugin `p:n`: the plugin's root from `installed_plugins.json`, `CLAUDE_CODE_PLUGIN_DIRS`, the session's `--plugin-dir` flags, the session's dev-mods folder, or a personal plugin (`<p>@skills-dir`) linked into `~/.claude/skills`; then `skills/<n>/SKILL.md`, the manifest's `skills` dirs, or `commands/<n>.md`.

A plugin root only counts when its `.claude-plugin/plugin.json` names that plugin.

Only prompts you send count (typed, Remote Control, or `claude -p`/SDK). Messages from peer sessions, MCP channels, task notifications, and scheduled tasks never load skills.

### Limits

The extra skills get their text loaded, not the rest of the engine's skill handling: no `` !`cmd` `` shell injection, no `allowed-tools`, `model` or `effort` overrides, and `$ARGUMENTS` is empty. Only the leading `/skill` gets all of that, so put a skill that relies on any of it first. multi-skill flags these as you type: the skill is underlined in the draft and the band says `/x uses model, allowed-tools: put it first`; on submit a toast lists any that still loaded as text only. Skills preloaded into a subagent also count as loaded for the main session.

## cache-timer

Shows how long the main conversation's prompt cache entry stays warm, so you know whether your next prompt reads the cache or pays to write it again.

The countdown starts when each main-thread model request is sent, since the API measures an entry's lifetime from the start of the request that read or wrote it. Subagent requests have caches of their own and don't count. A request that cached nothing shows `no cache`. Once the TTL has passed it shows `likely expired`: the API deletes entries promptly, not instantly. `/clear` and compaction reset it until the next request.

### Install

```
/plugin install cache-timer --marketplace wyattjoh/claude-mods
```

Or run it from a checkout: `claude --plugin-dir ./cache-timer`.

### Use

The settings are rows in `/config`: type `cache` to filter to the "Cache timer" rows, one per surface and one for the TTL. A change applies at once. `/cache-timer` writes the same rows from the prompt:

```
/cache-timer                     # show what's on
/cache-timer all                 # every surface at once, to compare
/cache-timer only hint,band      # just these
/cache-timer on toast            # add one; off and toggle work the same
/cache-timer ttl 1h              # auto (default), 5m or 1h
```

They're saved in settings (`pluginConfigs`), so they carry across sessions. The default is `status`.

| Surface | Where |
| --- | --- |
| `status` | the plugin status line under the prompt |
| `band` | a row above the prompt; it takes the band from other mods while on |
| `hint` | appended to the dim hint line under the prompt (terminal only) |
| `mode` | a label among the footer's mode labels |
| `spinner` | after the spinner word; only shows while a turn runs, when the cache is fresh anyway |
| `duration` | the `Baked for 3s` line closing each turn, with the time the cache stays warm until |
| `pane` | a pane with just the countdown, opened when you turn it on and with each later session (one opened at startup needs 144 columns) |
| `toast` | a toast a minute before expiry and one on expiry |

### TTL

Claude Code's main conversation uses a 1h TTL on a subscription within its included usage and 5m otherwise, and settings or env vars can change that. Under `auto` the mod reads the TTL of the last cache write from the transcript after each turn. Before the first write it falls back to `FORCE_PROMPT_CACHING_5M`, `CLAUDE_CODE_PROMPT_CACHE_TTL` or `ENABLE_PROMPT_CACHING_1H`, then to 5m. Set `ttl 5m` or `ttl 1h` to fix it.

Requests the mod doesn't see, such as prompt suggestions, can refresh the cache too. So the countdown can run out a little before the entry really does, never after.

## Development

Each mod is a folder with `.claude-plugin/plugin.json`, `hooks/hooks.json`, and a hooks module.

```
claude plugin validate <mod>
claude plugin test <mod>
```

## effort-keys

Steps Claude Code's own effort level from a key. Each press runs `/effort <level>` as a plugin command, so the status line, the spinner and `CLAUDE_EFFORT` show the new level, and a half-typed prompt is left alone. Levels wrap: past the highest goes back to the lowest.

### Install

```
/plugin install effort-keys --marketplace wyattjoh/claude-mods
```

Or run it from a checkout: `claude --plugin-dir ./effort-keys`.

### Use

Bind the keys in `~/.claude/keybindings.json`. The mod presses the `strip:jump9` (up) and `strip:jump8` (down) actions:

```json
{ "context": "Global", "bindings": { "ctrl+e": "strip:jump9", "ctrl+shift+e": "strip:jump8" } }
```

`/effort <level>` also saves the level as your default for new sessions, so a press does too.

Settings (in `/config`):

| Option | Default | Effect |
| --- | --- | --- |
| `lowest` | `low` | The lowest level the keys step to |
| `highest` | `xhigh` | The highest level the keys step to |

## model-router

Picks the session's model from its first prompt. The prompt goes to a decision endpoint that speaks the [System One API](https://typesafe.ai) (`POST /v1/systemone`, a `choice` question), such as a self-hosted typed-decision model. The router then switches Claude Code's own model, so the status line, `/model` and compaction all show the routed model.

- Only the first prompt you type in a session is routed (again after `/clear`). Slash commands, prompts with images, and resumed sessions are left alone.
- The prompt is held while the endpoint answers (about 100–300 ms), the model is switched, and the prompt is then sent as typed. A dim notice says the prompt is being routed.
- The effort follows the pick: each model has its own effort row in `/config`.
- **Your saved default model doesn't change.** `/model` saves the model it switches to as your default, so the router puts `~/.claude/settings.json` back the way it was right after the switch. If anything else in that file changed in the meantime, it leaves the file alone and says so. Claude Code's own "saved as your default" line still appears; the router's notice after it is the accurate one.
- If the endpoint times out, errors, or picks below the probability threshold, the session keeps its current model and the prompt is sent unchanged.
- The footer's mode labels show the router's state in the same `[Auto]` shape as the Pi jev-router: `[Auto] armed`, `[Auto] routing…`, `[Auto] sonnet · p=0.71`, `[Auto] kept — <reason>`, `[Auto] skipped` (a resumed session) or `[Auto] off` (no endpoint). A dim transcript line records each decision, such as `[Auto] claude-sonnet-5-5 — p=0.71 · 142 ms · default model unchanged`, and `/model-router` repeats it.
- Choosing a model yourself turns routing off for the session: a typed `/model <name>` or a pick in the model picker. The footer then reads `[Auto] off — manual /model` (or `— model picker`). `/model-router session off` turns it off by hand, and `/model-router session on` turns it back on; the router's own switches never turn it off.
- `/model-router global off` stops routing in new sessions (and this one) until `global on`; the footer reads `[Auto] off — global off`. `session on` still routes one session while it's off globally.

### Install

```
/plugin install model-router --marketplace wyattjoh/claude-mods
```

Routing is off until the config file has an endpoint.

### Settings in `/config`

Type `model router` in `/config` to filter to these rows. A change applies at once.

| Row | Default | Effect |
| --- | --- | --- |
| Model router: enabled | `true` | Route new sessions; `/model-router global on\|off` writes it |
| Model router: Haiku / Sonnet / Opus / Fable effort | `high`, `high`, `medium`, `high` | The effort set with `/effort` when routing to that model (also when it's already the session's model); `keep` leaves it. Like the model, your saved default effort is put back afterwards |
| Model router: minimum probability | `0.4` | The pick's minimum probability; below it the current model stays |
| Model router: timeout (ms) | `2500` | How long to wait for the endpoint |

### Config file

The endpoint, the question and the models to choose between live in `~/.config/claude-mods/model-router.json` (`$XDG_CONFIG_HOME` when set). The first session writes it from the defaults. It's watched while a session runs: a saved edit is picked up within about two seconds, with a dim `reloaded` line in the transcript. `/model-router reload` re-reads it at once.

```json
{
  "endpoint": "https://…/v1/systemone",
  "question": "Which Claude model should handle this coding-assistant request? Pick the smallest model that will do it well.",
  "models": {
    "haiku": "quick lookups, simple questions, small one-line edits",
    "sonnet": "everyday coding such as features, moderate multi-file changes, debugging and tests",
    "opus": "hard problems such as architecture, deep debugging, large refactors, research and planning"
  }
}
```

Each key under `models` is an alias `/model` accepts, and its value tells the endpoint when to pick it. Add `"fable": "…"` to route to Fable. A file that doesn't parse turns routing off (`[Auto] off — config error`) and is never overwritten.

### Commands

```
/model-router                  # state and this session's decision (same as status)
/model-router session on|off   # this session only
/model-router global on|off    # saved: new sessions, and this one
/model-router reload           # re-read the config file
```

The command runs at once, even mid-turn, and its answer is a transcript line for you alone: neither the command nor its output is sent to the model.

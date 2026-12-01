# Remote approval events

When [remote approvals](configuration.md#remote-approvals) are on, every
prompt on a listed surface is also published on pi's in-process event bus
(`pi.events`), so another extension can show it somewhere else (a paired
phone, say) and send the answer back. Whichever answer comes first, the TUI's
or the remote one, resolves the prompt; the other side is dismissed.

Nothing is published while the feature is off. The contract below is
versioned; it is modelled on the `@eko24ive/pi-ask` remote events so a
bridge for one fits the other.

## Events

All four events carry `version: 1` and the prompt's `requestId` (a UUID, one
per prompt).

### started

`pi-permission-modes:approval:started`, published once per prompt, before
the TUI dialog opens.

| Field | Type | Meaning |
|---|---|---|
| `method` | `"select"` or `"confirm"` | The kind of dialog |
| `title` | string | The prompt as the TUI shows it (for bash, the command) |
| `message` | string | Confirm only: the body text |
| `options` | string[] | Select only: the options a remote answer may pick, already filtered to `allowedChoices`. The TUI still shows the full list. Always holds at least one Allow option: a prompt with none left is not published |
| `detail` | string | Select only, optional: what the one-line title leaves out, for a renderer without the TUI's tool call. A bash prompt: the whole command (the title cuts it at 80 characters). A tool first-use prompt: the call's arguments, and for a call a tool made (a codemode script), `Called from <tool>:` with the calling tool's arguments |
| `surface` | string | Which prompt this is: a permission surface (`bash`, `edit`, `write`, `read`, `external_directory`, `web_search`, `tool`, `skill`, ...), or `network`, `plan`, `shells`, `sandbox` |
| `mode` | string | The active permission mode's name |
| `expiresAt` | number | Epoch milliseconds; a remote answer after this is refused |

### submit

`pi-permission-modes:approval:submit`, sent by the bridge with an answer.

| Field | Type | Meaning |
|---|---|---|
| `submitId` | string | Unique per answer attempt; echoed in `submit-result` |
| `response` | object | `{ "kind": "select", "value": "<option>" }`, `{ "kind": "confirm", "confirmed": true }`, or `{ "kind": "cancel" }` |
| `source` | string | Who answered, for the audit line in the TUI, e.g. `remote-pi:3f9a1c2b` |

### submit-result

`pi-permission-modes:approval:submit-result`, the reply to one `submit`:
`submitId`, `ok` (boolean), and `error` (string) when `ok` is false. A
refused answer leaves the prompt open; the bridge may show the error and let
the user try again.

### completed

`pi-permission-modes:approval:completed`, published exactly once per prompt
when it is over, so a remote dialog can close. `answeredBy` is one of:

| Value | When |
|---|---|
| `remote` | A remote answer was accepted; the TUI dialog was closed and a notice names the source |
| `local` | The TUI answered |
| `dismissed` | The TUI dialog was dismissed (Escape), or the prompt was withdrawn (the network prompt of a command that ended) |
| `timeout` | `timeoutMs` passed. Remote answers are refused from now on; the TUI dialog stays open |

## Rules

- A `submit` with another `version`, or for a `requestId` that is not open,
  is ignored without a reply: a listener never answers what it does not
  understand.
- A remote answer must be one of the `options` in `started` (for a select)
  and stand for one of `allowedChoices`. A confirm's yes counts as
  `Allow once`, its no as `Deny`. A `cancel` (the remote dialog was closed)
  is a refusal, the same as Escape in the TUI, and counts as `Deny`.
- The first valid answer wins. A later one, from the TUI or from another
  device, is refused with `already answered` or not considered at all.
- Every accepted remote answer is shown in the TUI as
  `permission-mode: <choice> from <source> - <title>`.

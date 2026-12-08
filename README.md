# pi-cpa

One `/cpa` panel for a CLIProxyAPI (CPA) endpoint: log in with the key, tick the models that key can actually call, and pi gets a working provider without editing `models.json`.

## What's included

| Extension | Surface | What it does |
|---|---|---|
| `index.ts` | `/cpa` | Opens the panel: status, auth (login/logout), model picker. |
| `index.ts` | `cpa` provider | Registers the selected models at session start, over Chat Completions, Responses or Anthropic Messages per model. |
| `index.ts` | `session_start` | Re-reads the catalog, notifies about new models, and warns about selected models this key lost access to. |
| `credentials.ts` | `auth.json` | Keeps the key in pi's own credential store, and moves a key saved by 0.2.3 or earlier there on the first start. |

There is exactly one command. Login, logout and model choice are actions inside the `/cpa` panel, not subcommands. `esc` closes the panel.

## Install

```bash
pi install npm:pi-cpa
```

To try it for one run without installing: `pi -e npm:pi-cpa`.

## Usage

1. Run `/cpa`.
2. On a fresh install the panel opens the **Login** form first: paste the key and press enter. It is checked against `GET /v1/models` before anything is saved. `/login cpa` saves the same key without the check. The endpoint is not edited here — it defaults to `https://cpa.c2ph.com`, and `endpoint` in `cpa.json` is the only way to point the provider at another server. Once a key is saved, **Auth** shows a single **Logout** row instead of **Login**, which forgets the key and the catalog snapshot. `/logout cpa` forgets the key too.
3. The **Models** picker opens next. `←`/`→` switch vendor tabs, `↑`/`↓` move, `space` toggles a model, `a` toggles the whole tab, and `enter` saves the lineup. A `◉` marks models that accept images.
4. Opening **Models** re-reads what the key can use, so there is no separate refresh action. New ids are badged `new` in the picker; if the read fails, the last snapshot is shown with the error.
5. With a key from `/login cpa` and no catalog yet, `/cpa` opens the picker directly: reading the catalog is the only way models get registered.

Where available, model limits and **list prices** come from vendor entries in pi's generated catalog, so cost estimates approximate normal API rates rather than CPA charges. Other entries retain tuned values or estimates; they are not necessarily official prices. Thinking levels and compatibility flags are tuned for this proxy.


Only models present in the key's catalog are ever registered: a model the key cannot use is never offered to pi, so a 403 at request time is not the first sign of a bad selection.

## Configuration

Two files, neither edited by hand:

| Path | Contents |
|---|---|
| `<agent-dir>/auth.json` (pi's, mode `0600`) | The key, as the `cpa` credential: `{"cpa": {"type": "api_key", "key": "…"}}`, next to every other provider pi holds a key for. |
| `<agent-dir>/cpa.json` (mode `0600`) | `endpoint`, the selected `models`, and the last catalog snapshot (`id` + `owned_by` only). No key. |

`<agent-dir>` is `~/.pi/agent` unless `PI_CODING_AGENT_DIR` says otherwise. `CPA_CONFIG` points `cpa.json` somewhere else; it exists for tests.

The panel never edits `endpoint`; change that value in `cpa.json` to use another server. The key is managed by `/cpa` and by pi's own `/login cpa` and `/logout cpa`; the model selection and the snapshot are managed by `/cpa`.

The key lives in pi's credential store for a reason. pi decides which models are available, and so which one a session starts on, from the keys it knows about *before* extensions finish loading. A key it can see there counts immediately; one an extension resolves later counts only once an asynchronous check has run, and a session may start on another provider's model before that. With the key in `auth.json`, the default `cpa` model is always there at start.

Nothing else is needed: no environment variable for the key, no `models.json` edit. If `models.json` still contains a hand-written `providers.cpa` block, the panel warns — that block would layer above this provider and shadow its key, so delete it.

### Upgrading to 0.3.1

Model context windows and maximum output tokens live in the extension, not in your saved settings, so an update changes them for existing users with nothing to do. 0.3.1 corrects them to the vendors' published limits (GPT-6.x 1.05M context, Claude Opus 4.6 and Qwen 3.8 larger output caps) and raises the DeepSeek, MiniMax, HY4 and MiMo output caps. Sessions that were already running keep the old values until restarted.

### Upgrading from 0.2.3 or earlier

The first start after the update moves the key from `cpa.json` into `auth.json` and says so, and `cpa.json` keeps the endpoint, the lineup and the snapshot. Nothing to do. Two things to know:

- The start that performs the move can still open on another provider's model, once. Every start after it is on time.
- Other pi sessions that were already running still use the old code and the old key location until they are restarted. Log out from `/cpa` only in a session started after the update.

If pi cannot write `auth.json`, the key stays in `cpa.json`, the provider runs on it as before, and the panel warns on every start until that is fixed.

## Security note

- The API key is stored in plain text in pi's credential store, `<agent-dir>/auth.json`, mode `0600`, where pi keeps every other provider's key as well. This extension edits only the `cpa` entry of that file, by read-modify-write under a temp file and rename, and waits for pi's own lock on it rather than racing a login or a token refresh in another session. A crash cannot leave a permissive half-file.
- Network access is one request: `GET <endpoint>/v1/models` with `Authorization: Bearer <key>`, on the endpoint from `cpa.json`. Model traffic goes wherever that endpoint proxies it.
- No shell commands, no tools, and no file access outside the agent directory.
- Extensions run in-process with your OS permissions.

## Update and remove

```bash
pi update --extensions     # update installed packages
pi remove npm:pi-cpa      # uninstall
pi config                  # enable or disable the extension
```

Logging out: `/cpa` → **Auth** → **Logout**, which forgets the saved key, or `/logout cpa`. Logging in again is the same panel's **Login** row, or `/login cpa`. Deleting `cpa.json` resets the endpoint, the lineup and the snapshot, but not the key: that is `/logout cpa`.

## Compatibility

- Pi `1.6.1` (development pin; peer dependencies are `*`). The credential store is handled as Pi `1.8.0` handles it.
- Node.js 22 or newer.
- Linux and macOS. Windows is untested.

## Development

```bash
npm install
npm test          # config and credential persistence, key migration, catalog parsing, protocol heuristics, selection, status
npm run typecheck
pi -e ./index.ts
```

Live check: run `/cpa` and open **Models**; the status line shows the model count and the age of the snapshot.

## License

MIT © 2026 kslamph

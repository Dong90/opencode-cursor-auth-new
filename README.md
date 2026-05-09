# opencode-cursor-auth

Cursor authentication + local Cursor Agent backend for OpenCode.

This plugin lets you use `cursor-agent` as an OpenAI-compatible provider inside OpenCode (no Cursor IDE required).

## Requirements

- `cursor-agent` installed (`curl -fsSL https://cursor.com/install | bash`)
- Logged in once (the plugin can trigger `cursor-agent login`)

## Install

Add the plugin to your OpenCode config (`~/.config/opencode/opencode.json`):

```json
{
  "plugin": [
    "opencode-openai-codex-auth@4.1.0",
    "opencode-gemini-auth",
    "opencode-cursor-auth@1.0.9"
  ],
  "provider": {
    "cursor": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "Cursor Agent (local)",
      "options": {
        "baseURL": "http://127.0.0.1:32123/v1"
      },
      "models": {
        "auto": { "name": "Cursor Agent Auto" },
        "gpt-5": { "name": "Cursor Agent GPT-5 (alias → gpt-5.2)" },
        "gpt-5.2": { "name": "Cursor Agent GPT-5.2" },
        "gpt-5.1": { "name": "Cursor Agent GPT-5.1" },
        "gpt-5.1-codex": { "name": "Cursor Agent GPT-5.1 Codex" },
        "sonnet-4": { "name": "Cursor Agent Sonnet 4 (alias → sonnet-4.5)" },
        "sonnet-4.5": { "name": "Cursor Agent Sonnet 4.5" },
        "sonnet-4.5-thinking": { "name": "Cursor Agent Sonnet 4.5 Thinking" }
      }
    }
  }
}
```

## Login

```bash
opencode auth login
```

- Select provider: `Other`
- Provider id: `cursor`
- Method: `Login via cursor-agent (opens browser)`

## Run

```bash
opencode run "decime hola" --model cursor/gpt-5
opencode run "decime hola" --model cursor/gpt-5.2
```

## How It Works

- Each OpenCode workspace root gets its **own** local HTTP proxy (the first workspace tries `127.0.0.1:32123`; additional roots use an ephemeral port). `/health` includes `workspace` so the default port is only reused when it belongs to the same resolved path.
- OpenCode uses `@ai-sdk/openai-compatible` against that base URL; the proxy turns `/v1/chat/completions` into a **`cursor-agent`** invocation.
- The prompt is passed as a **single CLI argv** when under a safe size limit (Windows ~4KB UTF-8, other platforms much larger); otherwise it falls back to **stdin** so long prompts still work.
- **`auto`**: by default the proxy passes **`--model auto`** to `cursor-agent` (same as using Auto in the CLI). If your account hits a server-side bug (e.g. `sonnet-4.5-thinking` not allowed), set env **`OPENCODE_CURSOR_AUTO_MODEL`** to a concrete id from `cursor-agent models` only as a workaround — that replaces `auto`/missing model for the child process without changing OpenCode config.
- If the environment has no `CURSOR_API_KEY` but Cursor IDE or `~/.cursor/auth.json` has a session, the plugin may inject **`getCursorAuth()` → `CURSOR_API_KEY`** for the child process (same mechanism as the CLI’s `--api-key` / env docs).

## Current Limitations

This integration is intentionally minimal and works well for plain chat/completions, but it does not currently provide:

- **OpenCode tool-calling (LSP/TODO/tools):** `cursor-agent` is a CLI agent and does not speak OpenAI tool-calls, so OpenCode can’t route tool calls.
- **Token usage / cost accounting:** `cursor-agent` does not expose token counts per request in a way OpenCode can consume.
- **“Thinking” UI sections:** we only stream assistant text; there’s no separate reasoning payload.

## Troubleshooting

### “Cannot use this model: sonnet-4.5-thinking” inside **Cursor IDE** (Build / Agent / “Cursor Auto”)

That flow **does not use this OpenCode plugin**. The IDE talks to Cursor’s servers with whatever model id the UI selected. If the id is a legacy alias, the server rejects it. Fix it in the **Cursor app**: open the model picker for that feature and pick a **canonical** id from your account (run `cursor-agent models` in a terminal for the list), e.g. **`claude-4.5-sonnet-thinking`** instead of `sonnet-4.5-thinking`. Updating this npm package will not change Cursor’s built-in Build behaviour.

### The same error when using **OpenCode + this plugin**

Ensure you are on a build that includes the alias map (maps `sonnet-4.5-thinking` → `claude-4.5-sonnet-thinking`), and that requests actually hit this proxy (`chat.params` provider `cursor`). If the client sends `model` as an object or under `model_id`, newer plugin versions normalize that. You can always set the model in `opencode.json` to `cursor/claude-4.5-sonnet-thinking` to bypass aliases.

### `Client network socket disconnected before secure TLS connection was established`

This is a **transport** problem (HTTPS handshake never finished): VPN/proxy/firewall, SSL inspection, captive portal, or unstable network. It is unrelated to the `--model` mapping in this repo. Try another network, disable VPN, turn off HTTPS decryption for `*.cursor.com` / related hosts in security software, or fix system proxy settings.

### Other

- `cursor-agent failed` (HTTP 502 from the local proxy): unsupported `--model` for your account; use `cursor-agent models` or `cursor/auto`.
- `Unable to connect` to the proxy: port `32123` in use or another `opencode` instance; close extra sessions or change the port in config and here.

## License

ISC

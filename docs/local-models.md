# Using local and non-Claude models with claude-fleet

Fleet workspaces can run against any model endpoint that implements the Anthropic Messages API (`POST {baseUrl}/v1/messages`). This guide covers the setup, integration, and operational considerations.

## What fleet needs from an endpoint

A model endpoint must:

- Expose `POST {baseUrl}/v1/messages` — the Anthropic Messages API shape.
- Accept HTTP requests from fleet's runner container (typically `http://host.docker.internal:11434` for local endpoints, or a reachable IP/hostname for organization-hosted).
- Include a (possibly dummy) `Authorization: Bearer` header in requests — fleet always sends one, even if your endpoint ignores it.

**`count_tokens` is not required.** Fleet does not probe it at registration time or at runtime. The save-time endpoint check uses a minimal `max_tokens: 1` probe.

**API key / auth:** if your endpoint requires authentication, register the key in Settings → Model Endpoints (it lives in the OS vault, never on disk in plaintext). If your endpoint has no auth, leave the key field empty and fleet sends a placeholder token.

**Per-workspace selection:** each workspace picks one endpoint at creation time (Settings → Model Endpoints → dropdown in the workspace form). One endpoint = one registry entry; switching an endpoint requires creating a new workspace or editing the workspace manifest offline.

## Ollama (local, CPU or GPU)

**Requirements:**
- Ollama v0.14 or later (earlier versions do not support the Anthropic Messages API).
- A model with tool-calling support — `qwen3` family works well; Llama models vary by version.

### The context-window floor

**CRITICAL: `OLLAMA_CONTEXT_LENGTH=40960` is the minimum.**

- claude-code's first request to an LLM is approximately **35,000 tokens** (context + system message + tools + first user prompt).
- Ollama's default `OLLAMA_CONTEXT_LENGTH` is 4,096. This silently truncates incoming requests into garbage — claude-code's prompt becomes incoherent, tool calls fail, and debugging appears random.
- Setting it to 32K is **not enough**; the request will still truncate.
- The empirically validated floor is 40,960. Do not lower this.

### Test fixture

`docker/inference/compose.yaml` (in the repo root) spins up a local Ollama suitable for integration testing:

```bash
docker compose -f docker/inference/compose.yaml up -d
docker compose -f docker/inference/compose.yaml exec ollama ollama pull qwen3:4b
```

Register `http://host.docker.internal:11434` in Settings → Model Endpoints.

**GPU support:** use the compose override file to add NVIDIA GPU support (requires the Docker NVIDIA runtime):

```bash
docker compose -f docker/inference/compose.yaml -f docker/inference/compose.gpu.yaml up -d
```

The GPU override layers a device reservation onto the same `ollama` service without port conflicts.

### Performance expectations

CPU-only Ollama is functionally correct but slow — expect 1–2 minutes per round-trip on a modest CPU. Fine for integration testing and proof-of-concept; use organization endpoints or cloud instances for real work.

## llama.cpp (local, works on an 8 GB GPU)

`llama-server` serves the Anthropic Messages API natively. A mixture-of-experts model can keep its expert weights in system RAM and the rest on a small GPU:

```bash
llama-server -m <model>.gguf --alias qwen4-35b --jinja \
  --host 127.0.0.1 --port 8099 -c 65536 -ngl 99 --n-cpu-moe 40 \
  --cors-origins http://127.0.0.1:8099,http://host.docker.internal:8099
```

- Register `http://127.0.0.1:8099` with model id `qwen4-35b` and context length 65536. The same entry works for local and container workspaces: fleet gives containers the `host.docker.internal` address instead.
- `--cors-origins` lists those two addresses so that web pages you visit can't call the server. llama-server also checks the `Host` header against the list, so `--cors-origins localhost` would reject containers with a 403.
- With Docker Desktop, containers reach a server bound to `127.0.0.1`. With plain Docker on Linux they don't: bind it to the Docker bridge address instead (usually `--host 172.17.0.1`).
- On Windows, a server running in WSL is normally reachable from fleet at the same `127.0.0.1` address.

### Start, stop and unload it from fleet

Add `--sleep-idle-seconds <n>` to `llama-server` and it frees its GPU memory after `n` seconds without a request, then reloads on the next one. Freezing the process or its container instead would not help: a paused process keeps its GPU memory.

To control the server from fleet, fill in **Server control** on the endpoint:

- **Start command**: anything that launches the server in the background and then exits, for example a wrapper script `my-server start {idleSeconds}`. Redirect the server's output to a file, or the command never finishes.
- **Stop command**: for example `my-server stop`.
- **Run commands in**: your WSL distro, if the server lives there. Commands run in a login `sh`, not your usual shell, so use full paths if one isn't found.
- **Unload after**: replaces `{idleSeconds}`. Changing it applies at the next start.

A button showing the model's state, with **Start** or **Stop**, then appears beside **Test connection**, in the endpoint list, and on each workspace that uses the endpoint. Saving an endpoint doesn't start the server. *Asleep* means your next message loads the model again. *Stopped* stays off until you click it, and messages fail until then.

## Using the Pi agent for small models

claude-code's first request is large (about 15,000 to 35,000 tokens depending on your setup), which can take a minute or more to read on a local model. Local workspaces (including WSL) and container workspaces can run [Pi](https://github.com/earendil-works/pi) instead, whose first request is about 2,000 tokens.

1. For a local workspace, install it where the workspace runs (inside the distro for WSL): `npm install -g @earendil-works/pi-coding-agent`. Container images from claude-fleet already include it.
2. In the workspace form choose your endpoint under **Model**, then set **Agent** to **Pi**.

A container can talk to the model but can't start or stop its server; only the app can.

Sessions, search, token counts, resume and fleet's MCP tools work as they do with claude-code. Knowledge capture, transcript retention and the needs-input indicator do not. Set the endpoint's context length: Pi uses it to decide when to compact, and assumes 32768 when it is empty.

## vLLM

vLLM natively serves the Anthropic Messages API when started with the correct flags:

```bash
vllm serve \
  --model qwen/Qwen2.5-7B-Instruct \
  --enable-auto-tool-choice \
  --tool-call-parser mistral \
  --port 8000
```

Register `http://host:8000` in Settings → Model Endpoints.

**Tool-calling support:** vLLM requires both `--enable-auto-tool-choice` and `--tool-call-parser <parser>` (e.g. `mistral`, `hermes`) to handle function calls correctly. Consult vLLM's documentation for which parser suits your model.

## OpenAI-only endpoints

If your organization runs OpenAI-compatible endpoints (OpenAI SDK shape, not Anthropic), fleet does not translate protocols. Instead, **front the endpoint with a gateway** that converts to the Anthropic Messages API.

**LiteLLM gateway:**

LiteLLM can proxy OpenAI endpoints and translate them:

```bash
litellm --model openai/gpt-4o --base_url http://org-openai-endpoint:8000
```

Register the LiteLLM gateway URL (e.g. `http://localhost:8000`) in Settings → Model Endpoints.

**Version pinning:** LiteLLM pulls from PyPI; pin the version in your deployment to avoid supply-chain incidents:

```bash
pip install 'litellm==1.50.5'  # use a pinned version, not latest
```

## Cost and observability

**Cost display:** endpoints without a registered price show "—" (em-dash) instead of a dollar amount. Token counts remain accurate.

**Transcripts, sessions, summaries:** work identically to Claude-backed workspaces. Session summaries (`CF_SUMMARY_MODEL`) automatically use the endpoint model, so your privacy tier is consistent end-to-end.

**Committee:** expert workspaces with non-Claude backends mix and match with Claude experts. No special handling.

**Backend introspection:** use the `get_config` MCP tool (available inside your workspace) to query the current backend model and endpoint URL.

## Optional: auto-populate the model picker

If your endpoint gateway exposes a `/v1/models` endpoint (e.g. LiteLLM, vLLM with `--api-key-provider fake`), set the workspace env var:

```
CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY=1
```

This populates claude-code's `--model` picker from the gateway's model list at startup, so you can switch models without restarting the workspace.

## Not managed by fleet

Fleet **consumes** endpoints; it does not manage them. The scope out:

- No model downloads or weight management.
- No GPU scheduling or resource allocation.
- No inference container lifecycle (create, restart, stop). Fleet can run start/stop commands that you write yourself, and nothing more.

Endpoints are external services that you provision and operate separately. The compose fixture is a dev/test convenience, not a production feature.

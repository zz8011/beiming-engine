# Settings

beiming-raea reads each setting from the environment first, then from `~/.beiming-raea/env` (or the file `BeimingBEIMING_RAEA_ENV_FILE` names):
one `KEY=value` per line, `#` for comments. Nothing has a hidden default host: a feature that needs a service says
which setting is missing.

```sh
mkdir -p ~/.beiming-raea && touch ~/.beiming-raea/env && chmod 600 ~/.beiming-raea/env
```

## Network

| Setting | What |
|---|---|
| `BeimingBEIMING_RAEA_OFFLINE=1` | beiming-raea makes no network requests: a remote URL not already in beiming-raea's cache, a model or sample library not yet installed, a composition's own `fetch()` or WebSocket, Bevy's http asset source and every `beiming-raea gen` step are refused with what wanted out. What's on disk keeps working |

## Generation (`beiming-raea gen`, optional)

| Setting | What |
|---|---|
| `FISH_API_KEY` | Your Fish Audio key, for an `audio.speech` step on `fish:<model>` (`fish:` alone is s2.1-pro); a plan quotes Fish's price for the words first |

## Local audio models

Two models make sound on your Mac, free, with no account. Each installs itself the first time a composition or a
command asks for it (a few minutes, once), or ahead of time with `beiming-raea setup-audio`.

| Setting | What |
|---|---|
| `BeimingBEIMING_RAEA_TOKENSYNTH` | Where TokenSynth lives (default `~/.cache/beiming-raea-tokensynth`, about 6 GB): an instrument described in words, one note at a time, for a Tone.js `Sampler` |
| `BeimingBEIMING_RAEA_SAO` | Where Stable Audio Open Small lives (default `~/.cache/beiming-raea-sao`, about 2 GB, Core ML): foley and sound effects |
| `BeimingBEIMING_RAEA_AUDIO_AUTOSETUP=0` | Don't install on first use; a missing model's error names the command (`tools/sao/setup.sh` on a Mac or Linux, `uv run --no-project --python 3.11 python -I tools\sao\setup.py` on Windows) |
| `BeimingBEIMING_RAEA_SAO_CUDA` | SAO off a Mac: `1` installs ONNX Runtime with CUDA, `0` the CPU build; unset, an NVIDIA GPU (`nvidia-smi`) decides |
| `BeimingBEIMING_RAEA_TOOLS_CACHE` | Where beiming-raea keeps the tools it fetches when they're not on the PATH (default `~/.cache/beiming-raea-tools`, each checked against its SHA-256): uv 0.12.24, which every local model's setup runs through; and on Windows FFmpeg 9.0.2 (about 210 MB), fetched the first time a video beiming-raea's own decoders can't read is opened (a phone's or a camera's: H.264 with B-frames, HEVC, VP9) |

From the command line, `beiming-raea make sao "PROMPT" -o hit.wav` and `beiming-raea make tokensynth "TIMBRE" --notes C3,C4 -o
notes/` make sounds through the same cache a composition's render uses, and `beiming-raea make sounds` searches open sample
libraries (pianos, General MIDI instruments, orchestral and percussion samples, each with its licence).

## Checks and guides (optional)

| Setting | What |
|---|---|
| `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN` | The decision model (clef-omni on Workers AI) on your own Cloudflare account, for `beiming-raea ask`, `beiming-raea judge` and the checks that ask. Signed in to beiming-raea on Pro or Studio, the app pays from your plan's monthly pool first (docs/ask.feature) |
| `BeimingBEIMING_RAEA_AGENT_KEY`, `BeimingBEIMING_RAEA_API` | An agent key with the `ask` scope, and the API address it came with: asks from your plan's pool with no app running (a pipeline, CI, a server) |
| `BeimingBEIMING_RAEA_ASK_ROUTE` | `app`, `agent` or `own`: ask only that way, rather than the first that answers |
| `BeimingBEIMING_RAEA_ASK_DIR` | Where `beiming-raea ask` keeps its answers, the clips it cut and its cache (`~/.beiming-raea/ask`) |
| `BeimingBEIMING_RAEA_CLEF_REPLAY` | A JSON file of answers by question id, given back for every call: for tests, which then never spend |
| `BeimingBEIMING_RAEA_GUIDES` | A folder of craft references for the agent's `guide` tool (`captions.md`, `motion-rules.md`, ...) |

## Rendering

| Setting | What |
|---|---|
| `WGPU_BACKEND` | The GPU driver API beiming-raea draws with: `dx12`, `vulkan`, `gl` (or several, comma-separated). Unset, beiming-raea picks: on Windows, DirectX 12 when the PC has an Intel or AMD GPU (also beside an NVIDIA one: their OpenGL and Vulkan drivers crashed beiming-raea there), else wgpu's own pick, which is Vulkan on an NVIDIA-only PC. Set it when the window or a render fails on a GPU, e.g. `WGPU_BACKEND=dx12` |
| `BeimingBEIMING_RAEA_VELLO_BUMP=full` | Pages are drawn with Vello's own buffer sizes from the first frame, instead of beiming-raea's smaller ones (about 100 MB less GPU memory). A page past beiming-raea's sizes is found and drawn again at Vello's anyway, with a line on stderr, so this only saves that redraw |
| `BeimingBEIMING_RAEA_PAGE_DRAWN_CHECK=0` | Pages are drawn without checking that Vello drew them. For measuring what the check costs (about 2% in one test): a page past Vello's buffers then shows the frame before it again, or nothing |
| `BeimingBEIMING_RAEA_NOT_APPLIED=0` | A page's CSS is parsed without noting what stylo drops, so a render ends without its NOTE of what the page didn't apply (and its manifest's `not_applied` lists only loads that failed). For measuring what the note costs |
| `BeimingBEIMING_RAEA_PANIC_FAULT=N` | A panic while frame N draws, for checking what a failing render keeps (bench/frame-panic). The render then ends with an error naming the frame and the panic, and keeps the frames drawn before it |

# Codebase AI

Ask questions about any public GitHub repository in plain English. Paste a repo URL, and Claude reads every source file and answers questions about how the code works — with exact file names, line numbers, and traced code paths.

![Codebase AI](https://img.shields.io/badge/Powered%20by-Claude%20Opus%204-blue) ![Node](https://img.shields.io/badge/Node.js-%3E%3D20.6-green) ![License](https://img.shields.io/badge/license-MIT-lightgrey)

---

## What It Does

1. You paste a public GitHub repo URL
2. The server shallow-clones it, walks every text file, and builds a single codebase snapshot (up to 1.5 MB)
3. That snapshot is sent to **Claude Opus 4** as a cached system prompt
4. You ask questions in a chat UI — Claude answers with references to real files and lines
5. Follow-up questions reuse the same session and the same cached prompt, so subsequent answers are fast and cheap

---

## Features

| Feature | Details |
|---|---|
| One-click repo loading | Paste any public GitHub URL and hit Load — no config needed |
| Full codebase indexing | Recursively walks all source files, skips binaries, build artifacts, and lock files |
| Streaming responses | Answers stream token-by-token via Server-Sent Events — no waiting for the full reply |
| Conversation memory | Full multi-turn chat history is kept per session — Claude remembers earlier questions |
| Prompt caching | The codebase is cached at the API level; the UI shows tokens saved on every reply |
| Session persistence | Session ID is stored in `localStorage` — refresh the page and your session survives |
| Load new repo | One click clears the session and resets to the loader screen |
| Dark UI | GitHub-inspired dark theme, monospace code blocks, animated typing indicator |

---

## Tech Stack

### Runtime — Node.js (≥ 20.6)

Node 20.6 ships with `--env-file` support, which loads `.env` without any extra package. The server uses ES modules (`"type": "module"` in `package.json`) so `import`/`export` works natively — no build step, no transpilation.

**Why Node?** The entire server is a thin glue layer: clone a repo, read files, stream an AI response. Node's non-blocking I/O handles all three naturally. No CPU-bound work means no need for a compiled language or a worker pool.

### Web Framework — Express 4

Express handles routing (`POST /api/load`, `POST /api/chat`, `DELETE /api/session/:id`) and serves the static frontend from `public/`. That is literally all it does — no ORM, no middleware stack, no templating engine.

**Why Express?** It is the smallest viable HTTP layer for Node. The project has three routes. A micro-framework like Fastify would work too, but Express has zero config overhead for this scope.

### Git Cloning — simple-git 3

`simple-git` is a Promise-based wrapper around the local `git` binary. The server calls `git.clone(url, tmpDir, ['--depth', '1'])` — a shallow clone that fetches only the latest commit, not the full history.

**Why simple-git over `child_process.exec`?** It handles path quoting, error propagation, and async flow cleanly. The `--depth 1` flag keeps clone time under a few seconds for most repos and keeps the temp directory small.

**Why not the GitHub REST API?** The API requires authentication for anything beyond the lowest rate limit, paginates file listings, and needs a separate request per file. A local clone is a single network round-trip and gives direct filesystem access.

### AI — Anthropic SDK + Claude Opus 4

The `@anthropic-ai/sdk` package wraps the Anthropic Messages API. The server uses `client.messages.stream(...)` to get a streaming response, forwarding each `text` event directly to the browser over SSE.

The entire codebase is embedded in the **system prompt** with `cache_control: { type: "ephemeral" }`. This tells the API to cache that prompt block across requests in the same session — the second question onwards reads from cache instead of re-processing the full codebase, which cuts cost by up to 90% and latency significantly.

**Why Claude Opus 4?** It handles large context windows reliably, follows the "trace the actual code path" instruction precisely, and produces structured answers with correct file references. Smaller models tend to hallucinate line numbers or miss cross-file relationships.

**Why not OpenAI / Gemini?** Claude's prompt caching is the key economic lever here. Without it, pasting a 1 MB codebase into every follow-up message would be prohibitively expensive. Claude's ephemeral cache makes multi-turn codebase Q&A practical.

### Frontend — Vanilla HTML/CSS/JS (single file)

The entire UI lives in `public/index.html` — no framework, no bundler, no build step.

- **SSE streaming** via `fetch` + `ReadableStream` reader — tokens render as they arrive
- **Markdown-lite renderer** converts fenced code blocks, inline code, and bold into HTML
- **Auto-resize textarea** grows as you type, capped at 160px
- **`crypto.randomUUID()`** generates the session ID client-side; stored in `localStorage`

**Why no React/Vue/Svelte?** The UI has two screens (loader and chat) and one data flow (send question → stream answer). A component framework would add a build pipeline, a `node_modules` dependency in the frontend, and hundreds of lines of boilerplate for no benefit. Vanilla JS keeps the project at three files total.

---

## Project Structure

```
codebase-ai/
├── server.js          # Express server — all backend logic
├── public/
│   └── index.html     # Complete frontend (HTML + CSS + JS)
├── package.json
├── .env.example       # Environment variable template
└── .gitignore
```

---

## How It Works — Full Workflow

```
Browser                         Server                        Anthropic API
  │                               │                                │
  │  POST /api/load               │                                │
  │  { repoUrl, sessionId } ────▶│                                │
  │                               │  git clone --depth 1          │
  │                               │  walk files, filter text      │
  │                               │  build codebase string        │
  │                               │  store in sessions Map        │
  │  { status, fileCount } ◀──── │                                │
  │                               │                                │
  │  POST /api/chat               │                                │
  │  { question, sessionId } ───▶│                                │
  │                               │  lookup session               │
  │                               │  append user message          │
  │                               │  stream({ system: codebase,   │
  │                               │           messages: history })─▶
  │                               │                                │
  │  SSE text events  ◀────────── │ ◀── streaming tokens ─────────│
  │  render markdown              │                                │
  │  show usage / cache stats     │                                │
```

### File filtering

When walking the cloned repo, the server applies three layers of filtering:

1. **Skip directories** — `node_modules`, `.git`, `dist`, `build`, `.next`, `__pycache__`, `vendor`, etc.
2. **Skip extensions** — images, video, audio, compiled binaries, `.lock` / `.sum` files
3. **Size caps** — individual files over 80 KB are skipped; total codebase is capped at 1.5 MB

Only files with known text extensions (`.js`, `.ts`, `.py`, `.go`, `.rs`, `.java`, `.html`, `.css`, `.json`, `.yaml`, `.md`, `.sql`, `.graphql`, etc.) or files with no extension are included.

### Session management

Sessions are stored in a `Map` in server memory, keyed by a UUID generated in the browser. Each session holds:
- The full system prompt (codebase snapshot)
- The full message history (user + assistant turns)
- File count and byte stats

Sessions are deleted explicitly when the user clicks "Load new repo", which also calls `DELETE /api/session/:id` on the server.

---

## Getting Started

### Prerequisites

- Node.js 20.6 or later
- An [Anthropic API key](https://console.anthropic.com/)
- `git` installed and on your `PATH`

### Installation

```bash
git clone https://github.com/ritishhh01/codebase-ai.git
cd codebase-ai
npm install
```

### Configuration

```bash
cp .env.example .env
```

Edit `.env`:

```
ANTHROPIC_API_KEY=sk-ant-...
PORT=3000
```

### Run

```bash
# Production
npm start

# Development (auto-restarts on file change)
npm run dev
```

Open [http://localhost:3000](http://localhost:3000).

---

## API Reference

### `POST /api/load`

Clones a repo and builds the session.

**Body**
```json
{ "repoUrl": "https://github.com/owner/repo", "sessionId": "<uuid>" }
```

**Response**
```json
{ "status": "ready", "fileCount": 42, "totalBytes": 183240 }
```

**Errors** — `400` missing params · `422` no readable files · `500` clone failed

---

### `POST /api/chat`

Streams an answer via Server-Sent Events.

**Body**
```json
{ "question": "How does auth work?", "sessionId": "<uuid>" }
```

**SSE events**
```
data: {"type":"text","text":"The auth flow starts..."}
data: {"type":"done","usage":{"input_tokens":12400,"output_tokens":310,"cache_read":12100,"cache_creation":0}}
```

**Errors** — `400` missing params · `404` session not found

---

### `DELETE /api/session/:sessionId`

Clears the session from memory.

**Response**
```json
{ "status": "cleared" }
```

---

## Limitations

- **Public repos only** — the server runs `git clone` without credentials
- **1.5 MB codebase cap** — very large monorepos will be partially indexed (largest files dropped first)
- **In-memory sessions** — sessions are lost on server restart
- **Single server process** — no horizontal scaling; sessions are node-local

---

## License

MIT

import express from "express";
import { simpleGit } from "simple-git";
import Anthropic from "@anthropic-ai/sdk";
import fs from "fs";
import path from "path";
import os from "os";

const app = express();
app.use(express.json());
app.use(express.static("public"));

const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

// In-memory session store: sessionId → { systemPrompt, messages[] }
const sessions = new Map();

// ─── File filtering ───────────────────────────────────────────────────────────

const SKIP_DIRS = new Set([
  "node_modules", ".git", ".next", "dist", "build", "out",
  ".cache", "coverage", "__pycache__", ".venv", "vendor",
  ".turbo", ".vercel", "target", "bin", "obj",
]);

const SKIP_EXTENSIONS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".svg", ".ico", ".webp",
  ".mp4", ".mp3", ".wav", ".pdf", ".zip", ".tar", ".gz",
  ".exe", ".dll", ".so", ".dylib", ".wasm",
  ".lock", ".sum",
]);

const TEXT_EXTENSIONS = new Set([
  ".js", ".ts", ".jsx", ".tsx", ".mjs", ".cjs",
  ".py", ".rb", ".go", ".rs", ".java", ".kt", ".swift", ".c", ".cpp", ".h",
  ".html", ".css", ".scss", ".sass", ".less",
  ".json", ".yaml", ".yml", ".toml", ".ini", ".env.example",
  ".md", ".mdx", ".txt", ".sh", ".bash", ".zsh",
  ".sql", ".graphql", ".prisma",
  ".xml", ".csv",
]);

const MAX_FILE_SIZE = 80 * 1024;       // 80KB per file
const MAX_TOTAL_SIZE = 1.5 * 1024 * 1024; // 1.5MB total codebase

function shouldInclude(filePath) {
  const parts = filePath.split(path.sep);
  if (parts.some((p) => SKIP_DIRS.has(p))) return false;
  const ext = path.extname(filePath).toLowerCase();
  if (SKIP_EXTENSIONS.has(ext)) return false;
  if (ext === "" || TEXT_EXTENSIONS.has(ext)) return true;
  return false;
}

function walkDir(dir, root) {
  const files = [];
  const entries = fs.readdirSync(dir, { withFileTypes: true });

  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    const relPath = path.relative(root, fullPath);

    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) {
        files.push(...walkDir(fullPath, root));
      }
    } else if (entry.isFile()) {
      if (shouldInclude(relPath)) {
        const stat = fs.statSync(fullPath);
        if (stat.size <= MAX_FILE_SIZE) {
          files.push({ fullPath, relPath, size: stat.size });
        }
      }
    }
  }
  return files;
}

function buildCodebaseString(repoDir) {
  const files = walkDir(repoDir, repoDir);
  let total = 0;
  const chunks = [];

  for (const file of files) {
    if (total + file.size > MAX_TOTAL_SIZE) break;
    try {
      const content = fs.readFileSync(file.fullPath, "utf-8");
      chunks.push(`### ${file.relPath}\n\`\`\`\n${content}\n\`\`\``);
      total += file.size;
    } catch {
      // skip unreadable files
    }
  }

  return {
    codebase: chunks.join("\n\n"),
    fileCount: chunks.length,
    totalBytes: total,
  };
}

// ─── Routes ───────────────────────────────────────────────────────────────────

// POST /api/load — clone repo and build system prompt
app.post("/api/load", async (req, res) => {
  const { repoUrl, sessionId } = req.body;

  if (!repoUrl || !sessionId) {
    return res.status(400).json({ error: "repoUrl and sessionId required" });
  }

  const tmpDir = path.join(os.tmpdir(), `codebase-ai-${Date.now()}`);

  try {
    const git = simpleGit();
    await git.clone(repoUrl, tmpDir, ["--depth", "1"]);

    const { codebase, fileCount, totalBytes } = buildCodebaseString(tmpDir);

    if (!codebase) {
      return res.status(422).json({ error: "No readable files found in repo" });
    }

    const systemPrompt = `You are an expert code explainer. The user has loaded a GitHub repository and will ask questions about it.

Here is the complete codebase:

${codebase}

---
Stats: ${fileCount} files, ${(totalBytes / 1024).toFixed(1)}KB indexed

Guidelines:
- Answer questions about this codebase specifically
- Reference exact file names and line numbers when relevant
- Be concise but complete — skip filler phrases
- If asked "how does X work", trace the actual code path
- If something is unclear or missing from the codebase, say so`;

    sessions.set(sessionId, {
      systemPrompt,
      messages: [],
      fileCount,
      totalBytes,
    });

    // Clean up temp dir
    fs.rmSync(tmpDir, { recursive: true, force: true });

    res.json({ status: "ready", fileCount, totalBytes });
  } catch (err) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    res.status(500).json({ error: err.message || "Failed to load repository" });
  }
});

// POST /api/chat — stream a response via SSE
app.post("/api/chat", async (req, res) => {
  const { question, sessionId } = req.body;

  if (!question || !sessionId) {
    return res.status(400).json({ error: "question and sessionId required" });
  }

  const session = sessions.get(sessionId);
  if (!session) {
    return res.status(404).json({ error: "Session not found. Please load a repo first." });
  }

  // SSE headers
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders();

  const sendEvent = (data) => res.write(`data: ${JSON.stringify(data)}\n\n`);

  // Add user message to history
  session.messages.push({ role: "user", content: question });

  try {
    const stream = client.messages.stream({
      model: "claude-opus-4-6",
      max_tokens: 2048,
      system: [
        {
          type: "text",
          text: session.systemPrompt,
          cache_control: { type: "ephemeral" }, // Cache codebase across questions
        },
      ],
      messages: session.messages,
    });

    let fullResponse = "";

    stream.on("text", (text) => {
      fullResponse += text;
      sendEvent({ type: "text", text });
    });

    stream.on("message", (message) => {
      // Add assistant response to history
      session.messages.push({ role: "assistant", content: fullResponse });

      const usage = message.usage;
      sendEvent({
        type: "done",
        usage: {
          input_tokens: usage.input_tokens,
          output_tokens: usage.output_tokens,
          cache_read: usage.cache_read_input_tokens || 0,
          cache_creation: usage.cache_creation_input_tokens || 0,
        },
      });
      res.end();
    });

    stream.on("error", (err) => {
      sendEvent({ type: "error", message: err.message });
      res.end();
    });
  } catch (err) {
    sendEvent({ type: "error", message: err.message });
    res.end();
  }
});

// DELETE /api/session — clear session
app.delete("/api/session/:sessionId", (req, res) => {
  sessions.delete(req.params.sessionId);
  res.json({ status: "cleared" });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Codebase AI running at http://localhost:${PORT}`);
});

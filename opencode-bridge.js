#!/usr/bin/env node
/**
 * opencode-bridge.js — Bridge OpenAI-format requests to OpenCode CLI
 * 
 * This proxy accepts OpenAI chat/completions requests on port 4041 and forwards
 * them through the `opencode run` command, which has the correct TLS fingerprint
 * to access Zen's free tier.
 * 
 * Usage: node opencode-bridge.js
 * Config: BRIDGE_PORT (default 4041), OPENCODE_EXE (auto-detected)
 */

const http = require("http");
const { spawn } = require("child_process");
const path = require("path");
const os = require("os");

const PORT = Number(process.env.BRIDGE_PORT || 4041);
const HOST = process.env.BRIDGE_HOST || "127.0.0.1";
// How long to wait for a single `opencode run` before killing it.
const TIMEOUT_MS = Number(process.env.BRIDGE_TIMEOUT_MS || 5 * 60 * 1000);

// Find OpenCode executable
const OPENCODE_EXE = process.env.OPENCODE_EXE || 
  path.join(os.homedir(), "AppData", "Roaming", "npm", "node_modules", "@opencode", "cli", "bin", "opencode.exe");

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "*",
};

const log = (...args) => console.log(`[${new Date().toTimeString().slice(0, 8)}]`, ...args);

function sendJson(res, status, body) {
  res.writeHead(status, { ...CORS, "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

// Convert messages array to a context + prompt for OpenCode
// OpenCode's `run` command takes a single prompt, so we need to flatten the conversation
function messagesToPrompt(messages) {
  if (!Array.isArray(messages)) return "";
  
  const parts = [];
  for (const msg of messages) {
    if (!msg || !msg.role) continue;
    
    let content = "";
    if (typeof msg.content === "string") {
      content = msg.content;
    } else if (Array.isArray(msg.content)) {
      content = msg.content.filter(c => c.type === "text").map(c => c.text).join("\n");
    }
    
    if (!content) continue;
    
    // Format based on role
    if (msg.role === "system") {
      parts.push(`[System instruction: ${content}]`);
    } else if (msg.role === "user") {
      parts.push(`User: ${content}`);
    } else if (msg.role === "assistant") {
      parts.push(`Assistant: ${content}`);
    } else if (msg.role === "tool") {
      parts.push(`[Tool result: ${content.slice(0, 500)}${content.length > 500 ? "..." : ""}]`);
    }
  }
  
  // Add instruction for the model to continue
  if (parts.length > 0) {
    const lastRole = messages[messages.length - 1]?.role;
    if (lastRole !== "user") {
      parts.push("Please continue with your response.");
    }
  }
  
  return parts.join("\n\n");
}

// opencode's JSON output can be plain event lines, or events wrapped in an
// array / an "input_text" part (seen on the error path). Yield every event.
function* eachEvent(text) {
  for (const line of String(text).split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    let parsed;
    try { parsed = JSON.parse(t); } catch { continue; }
    const stack = [parsed];
    while (stack.length) {
      const evt = stack.shift();
      if (!evt || typeof evt !== "object") continue;
      if (Array.isArray(evt)) { stack.unshift(...evt); continue; }
      if (evt.type === "input_text" && typeof evt.text === "string") {
        stack.unshift(...eachEvent(evt.text));
        continue;
      }
      yield evt;
    }
  }
}

// Pull the real reason out of opencode's stdout error events.
function extractError(stdout) {
  for (const evt of eachEvent(stdout)) {
    if (evt.type === "error" && evt.error) {
      const err = new Error(evt.error.message || "OpenCode error");
      err.status = evt.error.status || 502;
      err.type = evt.error.type || "api_error";
      return err;
    }
  }
  return null;
}

// Run opencode and collect response
async function runOpenCode(model, prompt, stream) {
  return new Promise((resolve, reject) => {
    const args = [
      "run",
      "--model", `opencode/${model}`,
      "--format", "json",
      "--auto",
    ];
    
    log(`Spawning: opencode ${args.join(" ")} ... "${prompt.slice(0, 50)}..."`);
    
    // Pass the prompt on stdin, not as an argv entry: Windows caps a command
    // line at ~32K characters, so long conversations fail with ENAMETOOLONG.
    const proc = spawn(OPENCODE_EXE, args, {
      cwd: process.cwd(),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    
    let stdout = "";
    let stderr = "";
    let timer = null;
    
    proc.stdout.on("data", (data) => { stdout += data.toString(); });
    proc.stderr.on("data", (data) => { stderr += data.toString(); });
    proc.stdin.on("error", () => {}); // ignore EPIPE if the process exits early
    proc.stdin.end(prompt);
    
    proc.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        const err = extractError(stdout) || extractError(stderr);
        if (err) {
          log(`OpenCode error: ${err.message}`);
          reject(err);
          return;
        }
        log(`OpenCode exited with code ${code}: ${stderr.slice(0, 200)}`);
        reject(new Error(`OpenCode failed: ${stderr || "exit code " + code}`));
        return;
      }
      
      // Parse the JSON event output
      let text = "";
      let usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
      
      for (const evt of eachEvent(stdout)) {
        if (evt.type === "text" && evt.part?.text) {
          text += evt.part.text;
        }
        if (evt.type === "step_finish" && evt.part?.tokens) {
          usage.prompt_tokens = evt.part.tokens.input || 0;
          usage.completion_tokens = evt.part.tokens.output || 0;
          usage.total_tokens = usage.prompt_tokens + usage.completion_tokens;
        }
      }
      
      resolve({ text, usage });
    });
    
    proc.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    
    timer = setTimeout(() => {
      proc.kill();
      reject(new Error("OpenCode timeout"));
    }, TIMEOUT_MS);
  });
}

async function handleChatCompletions(req, res, body) {
  const t0 = Date.now();
  const model = body.model || "big-pickle";
  const prompt = messagesToPrompt(body.messages);
  const stream = body.stream === true;
  
  if (!prompt) {
    return sendJson(res, 400, { error: { message: "No user message found", type: "invalid_request_error" } });
  }
  
  const tag = `${model} msgs=${body.messages?.length || 0}`;
  log(`${tag} prompt="${prompt.slice(0, 80)}..."`);
  
  try {
    const result = await runOpenCode(model, prompt, stream);
    
    const id = `chatcmpl-${Date.now().toString(36)}`;
    const created = Math.floor(Date.now() / 1000);

    if (stream) {
      // pi-ai (and other OpenAI clients) ask for stream:true and expect SSE frames.
      // opencode run yields the whole reply at once, so emit it as a single delta
      // followed by a proper finish frame and a final usage-only frame.
      res.writeHead(200, {
        ...CORS,
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      const frame = (choices, usage) => {
        const payload = { id, object: "chat.completion.chunk", created, model, choices };
        if (usage) payload.usage = usage;
        res.write(`data: ${JSON.stringify(payload)}\n\n`);
      };
      frame([{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }]);
      frame([{ index: 0, delta: { content: result.text }, finish_reason: null }]);
      frame([{ index: 0, delta: {}, finish_reason: "stop" }]);
      if (result.usage) frame([], result.usage);
      res.end("data: [DONE]\n\n");
    } else {
      const completion = {
        id,
        object: "chat.completion",
        created,
        model,
        choices: [{
          index: 0,
          message: { role: "assistant", content: result.text },
          finish_reason: "stop",
        }],
        usage: result.usage,
      };
      sendJson(res, 200, completion);
    }
    
    log(`${tag} → 200 in ${((Date.now() - t0) / 1000).toFixed(1)}s "${result.text.slice(0, 50)}..."`);
  } catch (err) {
    log(`${tag} → error: ${err.message}`);
    sendJson(res, err.status || 500, { error: { message: err.message, type: err.type || "api_error" } });
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${HOST}:${PORT}`);
  const p = url.pathname.replace(/^\/v1/, "");
  
  try {
    if (req.method === "OPTIONS") {
      res.writeHead(204, CORS);
      return res.end();
    }
    
    if (req.method === "GET" && (p === "/" || p === "/health")) {
      return sendJson(res, 200, { ok: true, bridge: "opencode", port: PORT });
    }
    
    if (req.method === "GET" && p === "/models") {
      // Return some common free models
      return sendJson(res, 200, {
        object: "list",
        data: [
          { id: "big-pickle", object: "model", owned_by: "opencode" },
          { id: "iceman-free", object: "model", owned_by: "opencode" },
          { id: "glm-5.3-flash-free", object: "model", owned_by: "opencode" },
        ]
      });
    }
    
    if (req.method === "POST" && p === "/chat/completions") {
      const rawBody = await readBody(req);
      let body;
      try {
        body = JSON.parse(rawBody);
      } catch {
        return sendJson(res, 400, { error: { message: "Invalid JSON", type: "invalid_request_error" } });
      }
      return await handleChatCompletions(req, res, body);
    }
    
    sendJson(res, 404, { error: { message: `Not found: ${req.method} ${p}`, type: "not_found" } });
  } catch (e) {
    log(`Error: ${e.message}`);
    if (!res.headersSent) {
      sendJson(res, 500, { error: { message: e.message, type: "api_error" } });
    }
  }
});

server.listen(PORT, HOST, () => {
  log(`opencode-bridge listening on http://${HOST}:${PORT}`);
  log(`  OpenCode: ${OPENCODE_EXE}`);
  log(`  Routes:   POST /v1/chat/completions -> opencode run`);
});

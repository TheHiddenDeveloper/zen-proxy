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

// Run opencode and collect response
async function runOpenCode(model, prompt, stream) {
  return new Promise((resolve, reject) => {
    const args = [
      "run",
      "--model", `opencode/${model}`,
      "--format", "json",
      "--auto",
      prompt
    ];
    
    log(`Spawning: opencode ${args.slice(0, 3).join(" ")} ... "${prompt.slice(0, 50)}..."`);
    
    const proc = spawn(OPENCODE_EXE, args, {
      cwd: process.cwd(),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    
    let stdout = "";
    let stderr = "";
    
    proc.stdout.on("data", (data) => { stdout += data.toString(); });
    proc.stderr.on("data", (data) => { stderr += data.toString(); });
    
    proc.on("close", (code) => {
      if (code !== 0) {
        log(`OpenCode exited with code ${code}: ${stderr.slice(0, 200)}`);
        reject(new Error(`OpenCode failed: ${stderr || "exit code " + code}`));
        return;
      }
      
      // Parse the JSON lines output
      const lines = stdout.trim().split("\n");
      let text = "";
      let usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
      
      for (const line of lines) {
        try {
          const evt = JSON.parse(line);
          if (evt.type === "text" && evt.part?.text) {
            text += evt.part.text;
          }
          if (evt.type === "step_finish" && evt.part?.tokens) {
            usage.prompt_tokens = evt.part.tokens.input || 0;
            usage.completion_tokens = evt.part.tokens.output || 0;
            usage.total_tokens = usage.prompt_tokens + usage.completion_tokens;
          }
        } catch {}
      }
      
      resolve({ text, usage });
    });
    
    proc.on("error", (err) => {
      reject(err);
    });
    
    // Timeout after 5 minutes
    setTimeout(() => {
      proc.kill();
      reject(new Error("OpenCode timeout"));
    }, 300000);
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
    
    const completion = {
      id: `chatcmpl-${Date.now().toString(36)}`,
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model: model,
      choices: [{
        index: 0,
        message: { role: "assistant", content: result.text },
        finish_reason: "stop",
      }],
      usage: result.usage,
    };
    
    log(`${tag} → 200 in ${((Date.now() - t0) / 1000).toFixed(1)}s "${result.text.slice(0, 50)}..."`);
    sendJson(res, 200, completion);
  } catch (err) {
    log(`${tag} → error: ${err.message}`);
    sendJson(res, 500, { error: { message: err.message, type: "api_error" } });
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

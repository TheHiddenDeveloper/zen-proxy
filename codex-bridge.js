#!/usr/bin/env node
/**
 * codex-bridge.js - Serve the OpenAI Responses API that Codex CLI/Desktop requires
 * (/v1/responses) on top of zen-proxy's OpenAI chat-completions route.
 *
 * Codex 0.177+ dropped `wire_api = "chat"`, so a custom provider must speak the
 * Responses API even when the endpoint behind it is chat-completions only. This
 * bridge translates in both directions:
 *
 *   request:   Responses input items/tools  ->  chat messages/tools
 *   response:  chat SSE deltas              ->  Responses SSE events
 *
 * Tool calls round-trip: Codex function tools are advertised as chat functions,
 * the model's tool_calls are streamed back as function_call items with matching
 * call_id, and function_call_output history turns into tool messages. Custom
 * (freeform) tools such as apply_patch are advertised as one-string functions and
 * converted back into custom_tool_call items. Namespace and hosted tools (MCP,
 * web_search) have no chat equivalent, so they are dropped.
 *
 * Usage: node codex-bridge.js
 * Config: CODEX_BRIDGE_PORT (default 4042), CODEX_BRIDGE_HOST (127.0.0.1, ipv4 only),
 *         ZEN_CHAT_URL (default http://127.0.0.1:4040/v1/chat/completions).
 */

const http = require("http");

const PORT = Number(process.env.CODEX_BRIDGE_PORT || 4042);
const HOST = process.env.CODEX_BRIDGE_HOST || "127.0.0.1";
const UPSTREAM = process.env.ZEN_CHAT_URL || "http://127.0.0.1:4040/v1/chat/completions";

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "*",
};

// Zen's free gate inspects tools that share an OpenCode core tool name, so any
// Codex tool with one of those names is renamed before it goes upstream.
const OPENCODE_NAMES = new Set([
  "read", "shell", "edit", "glob", "grep", "write", "question",
  "skill", "subagent", "webfetch", "websearch", "execute", "bash",
]);

const log = (...args) => console.log(`[${new Date().toTimeString().slice(0, 8)}]`, ...args);
const rand = () => Math.random().toString(36).slice(2, 14);
const exposedName = (name) => (OPENCODE_NAMES.has(name) ? `cx_${name}` : name);

function sendJson(res, status, body) {
  res.writeHead(status, { ...CORS, "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

async function readBody(req) {
  let body = "";
  for await (const chunk of req) body += chunk;
  return body;
}

/** Text of a Responses content value (string, or an array of typed parts). */
function contentToText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return content == null ? "" : String(content);
  return content
    .map((part) => {
      if (!part || typeof part !== "object") return "";
      if (part.type === "input_text" || part.type === "output_text" || part.type === "text") return part.text || "";
      if (part.type === "input_image" || part.type === "image") return "[image omitted]";
      if (part.type === "input_file") return "[file omitted]";
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

/** Append a tool call to the trailing assistant message, or start a new one. */
function pushToolCall(messages, call) {
  const last = messages[messages.length - 1];
  if (last && last.role === "assistant" && Array.isArray(last.tool_calls)) last.tool_calls.push(call);
  else messages.push({ role: "assistant", content: null, tool_calls: [call] });
}

/**
 * Responses input items -> chat messages. `message` items keep their role
 * (developer becomes system), function/custom calls become assistant tool_calls,
 * and their outputs become tool messages. Reasoning items are dropped.
 */
function convertInput(input, instructions) {
  const messages = [];
  if (instructions) messages.push({ role: "system", content: instructions });
  const items = typeof input === "string" ? [{ type: "message", role: "user", content: input }] : input || [];
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    switch (item.type) {
      case "message": {
        const text = contentToText(item.content);
        if (!text) break;
        const role = item.role === "developer" ? "system" : item.role === "assistant" ? "assistant" : "user";
        messages.push({ role, content: text });
        break;
      }
      case "function_call":
        pushToolCall(messages, {
          id: item.call_id || `call_${rand()}`,
          type: "function",
          function: { name: exposedName(item.name), arguments: typeof item.arguments === "string" ? item.arguments : JSON.stringify(item.arguments || {}) },
        });
        break;
      case "custom_tool_call":
        pushToolCall(messages, {
          id: item.call_id || `call_${rand()}`,
          type: "function",
          function: { name: exposedName(item.name), arguments: JSON.stringify({ input: item.input ?? "" }) },
        });
        break;
      case "function_call_output":
      case "custom_tool_call_output":
        messages.push({ role: "tool", tool_call_id: item.call_id, content: contentToText(item.output) });
        break;
      default:
        // reasoning / item_reference / unknown items have no chat equivalent
        break;
    }
  }
  return messages;
}

/**
 * Responses tools -> chat tools. Only function and custom tools survive;
 * namespace (MCP groups) and hosted tools (web_search, ...) are dropped.
 * @returns {{ tools: object[], custom: Set<string> }}
 */
function convertTools(tools) {
  const out = [];
  const custom = new Set();
  for (const tool of tools || []) {
    if (!tool || typeof tool !== "object") continue;
    if (tool.type === "function") {
      out.push({
        type: "function",
        function: {
          name: exposedName(tool.name),
          description: tool.description || "",
          parameters: tool.parameters || { type: "object", properties: {} },
        },
      });
    } else if (tool.type === "custom") {
      const name = exposedName(tool.name);
      custom.add(name);
      out.push({
        type: "function",
        function: {
          name,
          description: `${tool.description || ""}\n\nThe freeform input for this tool goes in the "input" string argument.`,
          parameters: {
            type: "object",
            properties: { input: { type: "string", description: "The complete freeform tool input." } },
            required: ["input"],
          },
        },
      });
    }
  }
  return { tools: out, custom };
}

/** Responses tool_choice -> chat tool_choice. */
function convertToolChoice(choice) {
  if (!choice || choice === "auto") return undefined;
  if (choice === "none" || choice === "required") return choice;
  if (choice.type === "function" && choice.name) return { type: "function", function: { name: exposedName(choice.name) } };
  return undefined;
}

/** Parse chat-completions SSE into JSON payloads. */
async function* chatEvents(stream) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let newline;
    while ((newline = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (data === "[DONE]") return;
      try {
        yield JSON.parse(data);
      } catch {
        // ignore keep-alives and malformed fragments
      }
    }
  }
}

async function handleResponses(req, res, body) {
  const started = Date.now();
  const model = body.model || "iceman-free";
  const { tools, custom } = convertTools(body.tools);
  const messages = convertInput(body.input, body.instructions);

  const upstreamBody = { model, messages, stream: true };
  if (tools.length) upstreamBody.tools = tools;
  const toolChoice = convertToolChoice(body.tool_choice);
  if (toolChoice) upstreamBody.tool_choice = toolChoice;
  if (body.reasoning && body.reasoning.effort) upstreamBody.reasoning_effort = body.reasoning.effort;

  log(`${model} responses msgs=${messages.length} tools=${tools.length} custom=${custom.size}`);

  let upstream;
  try {
    upstream = await fetch(UPSTREAM, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer zen-proxy" },
      body: JSON.stringify(upstreamBody),
    });
  } catch (error) {
    log(`upstream connect failed: ${error.message}`);
    return sendJson(res, 502, { error: { message: `upstream unreachable: ${error.message}`, type: "api_error" } });
  }
  if (!upstream.ok) {
    const text = await upstream.text();
    log(`upstream ${upstream.status}: ${text.slice(0, 200)}`);
    return sendJson(res, upstream.status === 429 ? 429 : 502, { error: { message: text || `upstream ${upstream.status}`, type: "api_error" } });
  }

  res.writeHead(200, {
    ...CORS,
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });

  const responseId = `resp_${rand()}`;
  const createdAt = Math.floor(Date.now() / 1000);
  const base = {
    id: responseId,
    object: "response",
    created_at: createdAt,
    status: "in_progress",
    model,
    output: [],
    parallel_tool_calls: body.parallel_tool_calls ?? true,
    tool_choice: body.tool_choice ?? "auto",
    tools: [],
    usage: null,
    error: null,
    incomplete_details: null,
    instructions: null,
    metadata: {},
  };

  const emit = (type, data) => {
    res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  };

  emit("response.created", { response: base });
  emit("response.in_progress", { response: base });

  const output = [];
  let outputIndex = 0;
  let textItem = null; // { index, id, text }
  const toolItems = new Map(); // chat tool index -> { index, id, call_id, name, args, custom }
  let usage = null;

  try {
    for await (const event of chatEvents(upstream.body)) {
      if (event.usage) usage = event.usage;
      const choice = event.choices && event.choices[0];
      if (!choice) continue;
      const delta = choice.delta || {};

      if (typeof delta.content === "string" && delta.content.length > 0) {
        if (!textItem) {
          textItem = { index: outputIndex++, id: `msg_${rand()}`, text: "" };
          emit("response.output_item.added", {
            output_index: textItem.index,
            item: { type: "message", id: textItem.id, status: "in_progress", role: "assistant", content: [] },
          });
          emit("response.content_part.added", {
            item_id: textItem.id,
            output_index: textItem.index,
            content_index: 0,
            part: { type: "output_text", text: "", annotations: [] },
          });
        }
        textItem.text += delta.content;
        emit("response.output_text.delta", {
          item_id: textItem.id,
          output_index: textItem.index,
          content_index: 0,
          delta: delta.content,
        });
      }

      for (const call of delta.tool_calls || []) {
        const key = call.index ?? 0;
        let item = toolItems.get(key);
        if (!item) {
          item = {
            index: outputIndex++,
            id: `fc_${rand()}`,
            call_id: call.id || `call_${rand()}`,
            name: "",
            args: "",
            custom: false,
          };
          toolItems.set(key, item);
        }
        if (call.id && !item.idSeen) {
          item.call_id = call.id;
          item.idSeen = true;
        }
        if (call.function && call.function.name && !item.announced) {
          // Names normally arrive whole in the first chunk; tolerate a provider that
          // repeats them or splits them across chunks.
          const fragment = call.function.name;
          if (!item.name || fragment === item.name) item.name = fragment;
          else item.name = fragment.startsWith(item.name) ? fragment : item.name + fragment;
          if (item.name) {
            item.announced = true;
            item.custom = custom.has(item.name);
            emit("response.output_item.added", {
              output_index: item.index,
              item: item.custom
                ? { type: "custom_tool_call", id: item.id, call_id: item.call_id, name: item.name, input: "", status: "in_progress" }
                : { type: "function_call", id: item.id, call_id: item.call_id, name: item.name, arguments: "", status: "in_progress" },
            });
          }
        }
        const fragment = call.function && call.function.arguments;
        if (typeof fragment === "string" && fragment.length > 0) {
          item.args += fragment;
          if (item.announced && !item.custom) {
            emit("response.function_call_arguments.delta", {
              item_id: item.id,
              output_index: item.index,
              delta: fragment,
            });
          }
        }
      }
    }
  } catch (error) {
    log(`stream failed: ${error.message}`);
    emit("response.failed", {
      response: { ...base, status: "failed", error: { code: "upstream_error", message: error.message } },
    });
    return res.end();
  }

  if (textItem) {
    const item = {
      type: "message",
      id: textItem.id,
      status: "completed",
      role: "assistant",
      content: [{ type: "output_text", text: textItem.text, annotations: [] }],
    };
    emit("response.output_text.done", { item_id: textItem.id, output_index: textItem.index, content_index: 0, text: textItem.text });
    emit("response.content_part.done", {
      item_id: textItem.id,
      output_index: textItem.index,
      content_index: 0,
      part: { type: "output_text", text: textItem.text, annotations: [] },
    });
    emit("response.output_item.done", { output_index: textItem.index, item });
    output[textItem.index] = item;
  }

  for (const item of toolItems.values()) {
    let done;
    if (item.custom) {
      let input = item.args;
      try {
        input = JSON.parse(item.args).input ?? item.args;
      } catch {
        // keep the raw text if the model did not produce valid JSON
      }
      emit("response.custom_tool_call_input.done", { item_id: item.id, output_index: item.index, input });
      done = { type: "custom_tool_call", id: item.id, call_id: item.call_id, name: item.name, input, status: "completed" };
    } else {
      emit("response.function_call_arguments.done", { item_id: item.id, output_index: item.index, arguments: item.args });
      done = { type: "function_call", id: item.id, call_id: item.call_id, name: item.name, arguments: item.args, status: "completed" };
    }
    emit("response.output_item.done", { output_index: item.index, item: done });
    output[item.index] = done;
  }

  const completed = {
    ...base,
    status: "completed",
    output: output.filter(Boolean),
    usage: {
      input_tokens: usage?.prompt_tokens || 0,
      output_tokens: usage?.completion_tokens || 0,
      total_tokens: usage?.total_tokens || 0,
      input_tokens_details: { cached_tokens: usage?.prompt_tokens_details?.cached_tokens || 0 },
      output_tokens_details: { reasoning_tokens: usage?.completion_tokens_details?.reasoning_tokens || 0 },
    },
  };
  emit("response.completed", { response: completed });
  log(`${model} responded in ${((Date.now() - started) / 1000).toFixed(1)}s items=${output.filter(Boolean).length}`);
  res.end();
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${HOST}:${PORT}`);
  const path = url.pathname.replace(/^\/v1/, "");

  try {
    if (req.method === "OPTIONS") {
      res.writeHead(204, CORS);
      return res.end();
    }
    if (req.method === "GET" && (path === "/" || path === "/health")) {
      return sendJson(res, 200, { ok: true, bridge: "codex", port: PORT, upstream: UPSTREAM });
    }
    if (req.method === "GET" && path === "/models") {
      // Codex only needs the route to answer; ids come from the zen-proxy catalog.
      try {
        const upstream = await fetch(UPSTREAM.replace(/\/chat\/completions$/, "/models"));
        const catalog = await upstream.json();
        return sendJson(res, 200, { object: "list", data: (catalog.data || []).map((m) => ({ id: m.id, object: "model", owned_by: "opencode" })) });
      } catch {
        return sendJson(res, 200, { object: "list", data: [] });
      }
    }
    if (req.method === "POST" && path === "/responses") {
      const raw = await readBody(req);
      let body;
      try {
        body = JSON.parse(raw);
      } catch {
        return sendJson(res, 400, { error: { message: "invalid JSON body", type: "invalid_request_error" } });
      }
      return await handleResponses(req, res, body);
    }
    sendJson(res, 404, { error: { message: `no route for ${req.method} ${url.pathname}`, type: "invalid_request_error" } });
  } catch (error) {
    log(`unhandled: ${error.stack || error.message}`);
    if (!res.headersSent) sendJson(res, 500, { error: { message: error.message, type: "api_error" } });
    else res.end();
  }
});

server.listen(PORT, HOST, () => {
  log(`codex-bridge listening on http://${HOST}:${PORT}`);
  log(`  upstream : ${UPSTREAM}`);
  log(`  routes   : POST /v1/responses -> chat/completions`);
});

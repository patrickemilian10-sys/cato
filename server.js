/**
 * RoboForge Public Backend
 * ========================
 * Deploy this to Render.com (free tier)
 * Set environment variable: ANTHROPIC_API_KEY=sk-ant-...
 *
 * This handles:
 *   1. Claude API calls (key stays secret on server)
 *   2. Per-user session history
 *   3. CORS for the Netlify frontend
 *   4. Local bridge relay for Studio plugin
 */

const http = require("http");
const https = require("https");
const { randomUUID } = require("crypto");

const PORT = process.env.PORT || 3282;
const API_KEY = process.env.ANTHROPIC_API_KEY || "";

if (!API_KEY) {
  console.warn("⚠ ANTHROPIC_API_KEY not set — AI generation will fail");
}

// ── In-memory session store (resets on server restart) ────────
// For production you'd use Redis, but this works for free tier
const sessions = {}; // sessionId -> { history, createdAt }
const pluginSessions = {}; // sessionId -> { commands, results, plugin info }

function getSession(id) {
  if (!sessions[id]) sessions[id] = { history: [], createdAt: Date.now() };
  return sessions[id];
}
function getPluginSession(id) {
  if (!pluginSessions[id]) pluginSessions[id] = { commands: [], connected: false, info: null };
  return pluginSessions[id];
}

// Clean up sessions older than 2 hours
setInterval(() => {
  const cutoff = Date.now() - 2 * 60 * 60 * 1000;
  Object.keys(sessions).forEach(id => {
    if (sessions[id].createdAt < cutoff) delete sessions[id];
  });
}, 10 * 60 * 1000);

// ── System prompt ─────────────────────────────────────────────
const SYSTEM_PROMPT = `You are RoboForge, an expert AI copilot for Roblox Studio development.

When a user describes what they want to build, respond ONLY with a JSON object (no markdown, no extra text):

{
  "message": "friendly explanation 1-3 sentences",
  "commands": [
    {
      "type": "insert_script|insert_localscript|insert_module|insert_part",
      "payload": { ... }
    }
  ],
  "summary": "✓ bullet list of what was created"
}

Payload formats:
insert_script: {"name":"Name","source":"-- full lua","location":"ServerScriptService"}
insert_localscript: {"name":"Name","source":"-- full lua","location":"StarterPlayerScripts"}
insert_module: {"name":"Name","source":"-- full lua","location":"ReplicatedStorage"}
insert_part: {"name":"Name","size":{"x":4,"y":4,"z":4},"position":{"x":0,"y":5,"z":0},"color":"Bright red","anchored":true}

Rules: Write complete working Lua, no placeholders. Proper Roblox API. Separate client/server. RemoteEvents in ReplicatedStorage. Comment code for beginners. Return ONLY raw JSON.`;

// ── Claude API ────────────────────────────────────────────────
function callClaude(messages) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({
      model: "claude-sonnet-4-20250514",
      max_tokens: 4000,
      system: SYSTEM_PROMPT,
      messages,
    });
    const req = https.request({
      hostname: "api.anthropic.com",
      path: "/v1/messages",
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": API_KEY,
        "anthropic-version": "2023-06-01",
        "Content-Length": Buffer.byteLength(body),
      },
    }, res => {
      let data = "";
      res.on("data", c => data += c);
      res.on("end", () => {
        try {
          const p = JSON.parse(data);
          if (p.error) reject(new Error(p.error.message));
          else resolve(p);
        } catch(e) { reject(new Error("Parse error: " + data.slice(0, 200))); }
      });
    });
    req.on("error", reject);
    req.write(body);
    req.end();
  });
}

// ── HTTP helpers ──────────────────────────────────────────────
function parseBody(req) {
  return new Promise((resolve) => {
    let b = "";
    req.on("data", c => b += c);
    req.on("end", () => { try { resolve(b ? JSON.parse(b) : {}); } catch { resolve({}); } });
  });
}
function cors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type,x-session-id");
}
function json(res, status, data) {
  cors(res);
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(data));
}

// ── Server ────────────────────────────────────────────────────
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  const path = url.pathname;

  if (req.method === "OPTIONS") { cors(res); res.writeHead(204); res.end(); return; }

  // ── Health check ──
  if (path === "/" || path === "/health") {
    json(res, 200, { ok: true, service: "RoboForge API", version: "1.0.0" });
    return;
  }

  // ── Generate from prompt ──
  if (req.method === "POST" && path === "/api/generate") {
    const body = await parseBody(req);
    const { prompt, sessionId, resetHistory } = body;
    const sid = sessionId || randomUUID();

    if (!prompt) return json(res, 400, { error: "prompt required" });
    if (!API_KEY) return json(res, 500, { error: "Server API key not configured" });

    const session = getSession(sid);
    if (resetHistory) session.history = [];
    session.history.push({ role: "user", content: prompt });

    try {
      const result = await callClaude(session.history);
      const raw = result.content?.[0]?.text || "";
      session.history.push({ role: "assistant", content: raw });

      let parsed;
      try { parsed = JSON.parse(raw.replace(/```json\n?/g,"").replace(/```\n?/g,"").trim()); }
      catch { parsed = { message: raw, commands: [], summary: "" }; }

      // Queue commands for the Studio plugin
      if (parsed.commands?.length) {
        const ps = getPluginSession(sid);
        parsed.commands.forEach(c => {
          ps.commands.push({ id: randomUUID(), type: c.type, payload: c.payload });
        });
      }

      json(res, 200, {
        ok: true,
        sessionId: sid,
        message: parsed.message,
        commands: parsed.commands || [],
        summary: parsed.summary || "",
        pluginConnected: getPluginSession(sid).connected,
        historyLength: session.history.length,
      });
    } catch(err) {
      console.error("Claude error:", err.message);
      json(res, 500, { error: err.message });
    }
    return;
  }

  // ── Clear session ──
  if (req.method === "POST" && path === "/api/clear") {
    const body = await parseBody(req);
    const sid = body.sessionId;
    if (sid && sessions[sid]) sessions[sid].history = [];
    json(res, 200, { ok: true });
    return;
  }

  // ── Status ──
  if (req.method === "GET" && path === "/api/status") {
    const sid = url.searchParams.get("sessionId");
    const ps = sid ? getPluginSession(sid) : null;
    json(res, 200, {
      ok: true,
      pluginConnected: ps?.connected || false,
      plugin: ps?.info || null,
    });
    return;
  }

  // ── Plugin: register ──
  if (req.method === "POST" && path === "/plugin/register") {
    const body = await parseBody(req);
    const sid = body.sessionId || "default";
    const ps = getPluginSession(sid);
    ps.connected = true;
    ps.info = { ...body, connectedAt: new Date().toISOString() };
    console.log(`[Plugin] Connected: session=${sid} place=${body.place}`);
    json(res, 200, { ok: true });
    return;
  }

  // ── Plugin: poll commands ──
  if (req.method === "GET" && path === "/plugin/commands") {
    const sid = url.searchParams.get("sessionId") || "default";
    const ps = getPluginSession(sid);
    const cmds = [...ps.commands];
    ps.commands = [];
    json(res, 200, { commands: cmds });
    return;
  }

  // ── Plugin: queue command (from web app) ──
  if (req.method === "POST" && path === "/plugin/queue") {
    const body = await parseBody(req);
    const sid = body.sessionId || "default";
    const ps = getPluginSession(sid);
    if (body.type) ps.commands.push({ id: randomUUID(), ...body });
    json(res, 200, { ok: true });
    return;
  }

  // ── Plugin: result ──
  if (req.method === "POST" && path === "/plugin/result") {
    const body = await parseBody(req);
    console.log(`[Plugin] Result for ${body.commandId}:`, JSON.stringify(body.result));
    json(res, 200, { ok: true });
    return;
  }

  // ── Plugin: disconnect ──
  if (req.method === "POST" && path === "/plugin/disconnect") {
    const body = await parseBody(req);
    const sid = body.sessionId || "default";
    if (pluginSessions[sid]) pluginSessions[sid].connected = false;
    json(res, 200, { ok: true });
    return;
  }

  json(res, 404, { error: "Not found" });
});

server.listen(PORT, () => {
  console.log(`
╔══════════════════════════════════════════════╗
║        RoboForge Public Backend              ║
╠══════════════════════════════════════════════╣
║  Port: ${PORT}                                  ║
║  API key: ${API_KEY ? "✓ configured" : "✗ MISSING - set ANTHROPIC_API_KEY"}        ║
╚══════════════════════════════════════════════╝
  `);
});

// Fight Night AI booth: passes a fight script to Claude and streams the rewritten broadcast back.
// Secrets (Supabase > Edge Functions > Secrets): ANTHROPIC_API_KEY, FN_PASSCODE
const ORIGINS = ["https://jlaw8787.github.io"];
const MODEL = "claude-sonnet-5-5";

const cors = (o: string | null) => ({
  "Access-Control-Allow-Origin": o && (ORIGINS.includes(o) || o.startsWith("http://localhost")) ? o : ORIGINS[0],
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "content-type, x-fn-pass, authorization, apikey",
  "Vary": "Origin",
});

Deno.serve(async (req) => {
  const h = cors(req.headers.get("origin"));
  if (req.method === "OPTIONS") return new Response(null, { headers: h });
  if (req.method !== "POST") return new Response("POST only", { status: 405, headers: h });

  const pass = Deno.env.get("FN_PASSCODE") || "";
  if (!pass || req.headers.get("x-fn-pass") !== pass) return new Response("Wrong passcode", { status: 401, headers: h });
  const key = Deno.env.get("ANTHROPIC_API_KEY");
  if (!key) return new Response("No API key set", { status: 500, headers: h });

  let body: { system?: string; user?: string };
  try { body = await req.json(); } catch { return new Response("Bad JSON", { status: 400, headers: h }); }
  const system = String(body.system || "").slice(0, 12000);
  const user = String(body.user || "").slice(0, 40000);
  if (!user) return new Response("Empty", { status: 400, headers: h });

  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({ model: MODEL, max_tokens: 8000, stream: true, system, messages: [{ role: "user", content: user }] }),
  });
  if (!r.ok || !r.body) { const t = await r.text(); console.error("Claude API error", r.status, t.slice(0, 500)); return new Response(t.slice(0, 500), { status: r.status || 502, headers: h }); }
  return new Response(r.body, { headers: { ...h, "content-type": "text/event-stream", "cache-control": "no-cache" } });
});

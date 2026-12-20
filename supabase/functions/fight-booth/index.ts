// Fight Night AI booth: passes a fight script to Claude and streams the rewritten broadcast back.
// Secrets (Supabase > Edge Functions > Secrets): ANTHROPIC_API_KEY, FN_PASSCODE
const ORIGINS = ["https://jlaw8787.github.io"];
const MODEL = "claude-opus-5-5";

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

  const T0 = Date.now();
  // Thinking counts toward max_tokens. Give the broadcast plenty of room and keep the planning short,
  // so Claude starts talking within seconds instead of spending the whole budget thinking.
  const base = { model: MODEL, max_tokens: 20000, stream: true, system, messages: [{ role: "user", content: user }] };
  const call = (extra: Record<string, unknown>) => fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({ ...base, ...extra }),
  });
  // Opus 5.5 refuses thinking "disabled". Adaptive thinking at low effort is the fastest setting it accepts,
  // so it starts talking in seconds instead of 20 to 80 (full thinking missed the page's 9 s venue/ref window).
  let r = await call({ thinking: { type: "adaptive" }, output_config: { effort: "low" } });
  if (r.status === 400) { console.error("thinking setting refused, retrying plain:", (await r.text()).slice(0, 300)); r = await call({}); }
  if (!r.ok || !r.body) { const t = await r.text(); console.error("Claude API error", r.status, t.slice(0, 500)); return new Response(t.slice(0, 500), { status: r.status || 502, headers: h }); }
  // pass the stream straight through, and log how fast Claude starts and finishes
  const t0 = T0, dec = new TextDecoder();
  let first = 0, think = false, out = "";
  let logged = false;
  const logT = (end: string) => { if (logged) return; logged = true; console.log(`booth timing (${MODEL}): first text ${first}ms, total ${Date.now() - t0}ms, output tokens ${out}, thinking ${think}, ${end}`); };
  req.signal.addEventListener("abort", () => logT("closed early by the page"));
  const ts = new TransformStream({
    transform(chunk, ctl) {
      const s = dec.decode(chunk, { stream: true });
      if (!first && s.includes("text_delta")) first = Date.now() - t0;
      if (s.includes('"thinking')) think = true;
      const m = s.match(/"output_tokens":\s*(\d+)/g); if (m) out = m[m.length - 1].replace(/\D/g, "");
      ctl.enqueue(chunk);
    },
    flush() { logT("finished"); },
  });
  return new Response(r.body.pipeThrough(ts), { headers: { ...h, "content-type": "text/event-stream", "cache-control": "no-cache, no-transform", "x-accel-buffering": "no" } });
});



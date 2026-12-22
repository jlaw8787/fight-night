// Fight Night AI booth: passes a fight script to Claude and streams the rewritten broadcast back.
// Secrets (Supabase > Edge Functions > Secrets): ANTHROPIC_API_KEY, FN_PASSCODE
const ORIGINS = ["https://jlaw8787.github.io"];
// Three jobs. "open": a fast model with thinking off, so the show starts in a second or two.
// "main": the fight itself, written while the opening plays. No stage: the older page, exactly as before.
type Setup = { model: string; max: number; settings: Record<string, unknown>[] };
const LOW = { thinking: { type: "adaptive" }, output_config: { effort: "low" } };
const SETUPS: Record<string, Setup> = {
  open: { model: "claude-sonnet-5-5", max: 3000, settings: [{ thinking: { type: "between_tools" }, output_config: { effort: "low" } }, LOW, {}] },
  main: { model: "claude-opus-5-6", max: 20000, settings: [LOW, {}, { model: "claude-opus-5-5", ...LOW }] },
  classic: { model: "claude-opus-5-5", max: 20000, settings: [LOW, {}] },
};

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

  let body: { system?: string; user?: string; stage?: string };
  try { body = await req.json(); } catch { return new Response("Bad JSON", { status: 400, headers: h }); }
  const system = String(body.system || "").slice(0, 12000);
  const user = String(body.user || "").slice(0, 40000);
  if (!user) return new Response("Empty", { status: 400, headers: h });

  const stage = body.stage === "open" || body.stage === "main" ? body.stage : "classic";
  const { model: MODEL, max, settings } = SETUPS[stage];
  const T0 = Date.now();
  // Thinking counts toward max_tokens. Give the broadcast plenty of room and keep the planning short,
  // so Claude starts talking within seconds instead of spending the whole budget thinking.
  const base = { model: MODEL, max_tokens: max, stream: true, system, messages: [{ role: "user", content: user }] };
  const call = (extra: Record<string, unknown>) => fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({ ...base, ...extra }),
  });
  // Try the quickest setting first. If this model won't take it, step down to the next one.
  let r = await call(settings[0]);
  for (let k = 1; [400, 403, 404].includes(r.status) && k < settings.length; k++) { console.error(`${stage}: setting ${k} refused, stepping down:`, (await r.text()).slice(0, 300)); r = await call(settings[k]); }
  if (!r.ok || !r.body) { const t = await r.text(); console.error("Claude API error", r.status, t.slice(0, 500)); return new Response(t.slice(0, 500), { status: r.status || 502, headers: h }); }
  // pass the stream straight through, and log how fast Claude starts and finishes
  const t0 = T0, dec = new TextDecoder();
  let first = 0, think = false, out = "";
  let logged = false;
  const logT = (end: string) => { if (logged) return; logged = true; console.log(`booth timing (${stage}, ${MODEL}): first text ${first}ms, total ${Date.now() - t0}ms, output tokens ${out}, thinking ${think}, ${end}`); };
  req.signal.addEventListener("abort", () => logT("closed early by the page"));
  const ts = new TransformStream({
    transform(chunk, ctl) {
      const s = dec.decode(chunk, { stream: true });
      if (!first && s.includes("text_delta")) first = Date.now() - t0;
      if (s.includes('"type":"thinking"')) think = true;
      const m = s.match(/"output_tokens":\s*(\d+)/g); if (m) out = m[m.length - 1].replace(/\D/g, "");
      ctl.enqueue(chunk);
    },
    flush() { logT("finished"); },
  });
  return new Response(r.body.pipeThrough(ts), { headers: { ...h, "content-type": "text/event-stream", "cache-control": "no-cache, no-transform", "x-accel-buffering": "no" } });
});

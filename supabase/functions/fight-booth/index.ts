// Fight Night AI booth: sends a fight script to Claude and streams the broadcast back, line by line.
// Secrets (Supabase > Edge Functions > Secrets): ANTHROPIC_API_KEY, FN_PASSCODE
// The same file runs as "fight-booth" (live page) and "fight-booth-beta" (beta page).

const ORIGINS = ["https://jlaw8787.github.io"];
const MAX_SYSTEM = 12000; // characters. Keep the page's AI prompt under this
const MAX_USER = 40000;

// THE THREE JOBS
// open:    the walkouts. Fast model, no thinking, so the show starts in about a second
// main:    the fight itself, written while the opening plays
// classic: requests with no stage. The music picker uses this, so don't remove it
// Each job tries its settings in order and steps down if the model refuses one.
type Extra = Record<string, unknown>;
type Job = { model: string; max: number; settings: Extra[] };
const effort = { output_config: { effort: "low" } };
const LOW: Extra = { thinking: { type: "adaptive" }, ...effort };
const NO_THINKING: Extra = { thinking: { type: "between_tools" }, ...effort };
const JOBS: Record<string, Job> = {
  open: { model: "claude-sonnet-5-5", max: 3000, settings: [NO_THINKING, LOW, {}] },
  main: { model: "claude-opus-5-6", max: 20000, settings: [LOW, {}, { model: "claude-opus-5-5", ...LOW }] },
  classic: { model: "claude-opus-5-5", max: 20000, settings: [LOW, {}] },
};
const REFUSED = [400, 403, 404];

const cors = (o: string | null) => ({
  "Access-Control-Allow-Origin": o && (ORIGINS.includes(o) || /^http:\/\/localhost(:\d+)?$/.test(o)) ? o : ORIGINS[0],
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "content-type, x-fn-pass, authorization, apikey",
  "Vary": "Origin",
});

// Trim to the limit, and say so in the logs. A cut prompt loses its line format and the booth goes quiet.
function fit(name: string, v: unknown, max: number) {
  const s = String(v || "");
  if (s.length > max) console.error(`${name} is ${s.length} characters, cut to ${max}`);
  return s.slice(0, max);
}

// Passes the stream straight through and logs one line: how fast Claude started and finished.
function timed(stage: string, model: string, t0: number, signal: AbortSignal) {
  const dec = new TextDecoder();
  let first = 0, tokens = "", thinking = false, logged = false, tail = "";
  const log = (end: string) => {
    if (logged) return;
    logged = true;
    console.log(`booth timing (${stage}, ${model}): first text ${first}ms, total ${Date.now() - t0}ms, output tokens ${tokens}, thinking ${thinking}, ${end}`);
  };
  signal.addEventListener("abort", () => log("closed early by the page"));
  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, ctl) {
      ctl.enqueue(chunk);
      const s = tail + dec.decode(chunk, { stream: true }); // tail catches a marker split across two chunks
      if (!first && s.includes("text_delta")) first = Date.now() - t0;
      if (s.includes('"type":"thinking"')) thinking = true;
      const m = [...s.matchAll(/"output_tokens":\s*(\d+)\D/g)];
      if (m.length) tokens = m[m.length - 1][1];
      tail = s.slice(-40);
    },
    flush() { log("finished"); },
  });
}

Deno.serve(async (req) => {
  const h = cors(req.headers.get("origin"));
  const say = (text: string, status: number) => new Response(text, { status, headers: h });
  if (req.method === "OPTIONS") return new Response(null, { headers: h });
  if (req.method !== "POST") return say("POST only", 405);

  const pass = Deno.env.get("FN_PASSCODE") || "";
  if (!pass || req.headers.get("x-fn-pass") !== pass) return say("Wrong passcode", 401);
  const key = Deno.env.get("ANTHROPIC_API_KEY");
  if (!key) return say("No API key set", 500);

  let body: { system?: string; user?: string; stage?: string } | null;
  try { body = await req.json(); } catch { return say("Bad JSON", 400); }
  const stage = body?.stage === "open" || body?.stage === "main" ? body.stage : "classic";
  const system = fit(`${stage} prompt`, body?.system, MAX_SYSTEM);
  const user = fit(`${stage} fight notes`, body?.user, MAX_USER);
  if (!user) return say("Empty", 400);

  const { model, max, settings } = JOBS[stage];
  const t0 = Date.now();
  // Thinking counts toward max_tokens, so max leaves plenty of room for the broadcast itself.
  const base = { model, max_tokens: max, stream: true, system, messages: [{ role: "user", content: user }] };
  const call = (extra: Extra) => fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({ ...base, ...extra }),
    signal: req.signal, // page closed or skipped: stop Claude too, so it isn't paid for
  });

  try {
    let k = 0, r = await call(settings[0]);
    while (REFUSED.includes(r.status) && k < settings.length - 1) {
      console.error(`${stage}: setting ${k + 1} refused, stepping down:`, (await r.text()).slice(0, 300));
      r = await call(settings[++k]);
    }
    if (!r.ok || !r.body) {
      const t = (await r.text()).slice(0, 500);
      console.error("Claude API error", r.status, t);
      return say(t, r.ok ? 502 : r.status);
    }
    const used = String(settings[k].model || model);
    return new Response(r.body.pipeThrough(timed(stage, used, t0, req.signal)), {
      headers: { ...h, "content-type": "text/event-stream", "cache-control": "no-cache, no-transform", "x-accel-buffering": "no" },
    });
  } catch (e) {
    if (req.signal.aborted) return say("Closed", 499);
    console.error("Couldn't reach Claude:", String(e).slice(0, 300));
    return say("Couldn't reach Claude", 502);
  }
});

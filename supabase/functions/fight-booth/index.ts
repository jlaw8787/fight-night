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

// SAVED ENDINGS: the fight itself is also kept on the server for two weeks (table fight_endings).
// If a phone loses its connection partway, Claude carries on here and the page fetches the rest with {do:"rest", id}.
const DB = `${Deno.env.get("SUPABASE_URL")}/rest/v1/fight_endings`;
const dbKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
const db = (query: string, init: RequestInit = {}, prefer = "return=minimal") => fetch(DB + query, {
  ...init, headers: { apikey: dbKey, authorization: `Bearer ${dbKey}`, "content-type": "application/json", prefer },
});
async function store(id: string, status: string, body = "") {
  try {
    const r = await db("?on_conflict=id", { method: "POST", body: JSON.stringify({ id, status, body }) }, "resolution=merge-duplicates,return=minimal");
    if (!r.ok) console.error("ending not saved:", r.status, (await r.text()).slice(0, 200));
  } catch (e) { console.error("ending not saved:", String(e).slice(0, 200)); }
}
// Reads its own copy of Claude's stream to the end, whether or not the phone is still there, then saves the text.
async function keep(id: string, stream: ReadableStream<Uint8Array>, started: Promise<void>) {
  const dec = new TextDecoder();
  let buf = "", text = "", ok = false;
  try {
    for await (const chunk of stream) {
      buf += dec.decode(chunk, { stream: true });
      let k;
      while ((k = buf.indexOf("\n")) > -1) {
        const line = buf.slice(0, k); buf = buf.slice(k + 1);
        if (!line.startsWith("data:")) continue;
        try {
          const j = JSON.parse(line.slice(5));
          if (j.type === "content_block_delta" && j.delta?.text) text += j.delta.text;
          else if (j.type === "message_stop") ok = true;
        } catch { /* not a full event, skip it */ }
      }
    }
  } catch (e) { console.error("ending stream broke:", String(e).slice(0, 200)); }
  await started;
  await store(id, ok ? "done" : "failed", text);
  console.log(`ending ${ok ? "saved" : "incomplete"}: ${text.length} characters`);
  const old = new Date(Date.now() - 14 * 864e5).toISOString();
  await db(`?created_at=lt.${encodeURIComponent(old)}`, { method: "DELETE" }).catch(() => {});
}

// GUESS LIMIT: 10 wrong passcodes in 15 minutes locks that connection out, and 40 in total locks everyone out, even if the next guess is right (table fight_guesses).
// Addresses are scrambled before they're kept. If the database is down the passcode still has to be right.
async function allowed(req: Request, good: boolean) {
  const ip = (req.headers.get("cf-connecting-ip") || (req.headers.get("x-forwarded-for") || "").split(",")[0] || "unknown").trim();
  const near = ip.includes(":") ? ip.split(":").slice(0, 4).join(":") : ip; // one home or phone can use many IPv6 addresses
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("fight-night " + dbKey.slice(-12) + near)));
  const who = [...hash.slice(0, 12)].map((b) => b.toString(16).padStart(2, "0")).join("");
  try {
    const r = await fetch(`${Deno.env.get("SUPABASE_URL")}/rest/v1/rpc/fight_guess`, {
      method: "POST", headers: { apikey: dbKey, authorization: `Bearer ${dbKey}`, "content-type": "application/json" },
      body: JSON.stringify({ p_who: who, p_good: good }),
    });
    if (!r.ok) { console.error("guess limit:", r.status, (await r.text()).slice(0, 200)); return true; }
    return (await r.json()) !== false;
  } catch (e) { console.error("guess limit:", String(e).slice(0, 200)); return true; }
}

// Passes the stream straight through and logs one line: how fast Claude started and finished.
function timed(stage: string, model: string, t0: number, signal: AbortSignal) {
  const dec = new TextDecoder();
  let first = 0, tokens = "", thinking = false, logged = false, tail = "", gap = true, beat = 0;
  const log = (end: string) => {
    clearInterval(beat);
    if (logged) return;
    logged = true;
    console.log(`booth timing (${stage}, ${model}): first text ${first}ms, total ${Date.now() - t0}ms, output tokens ${tokens}, thinking ${thinking}, ${end}`);
  };
  signal.addEventListener("abort", () => log("closed early by the page"));
  return new TransformStream<Uint8Array, Uint8Array>({
    // While Claude thinks nothing is sent, and phones hang up on a silent line. A tiny blank event keeps it open.
    start(ctl) {
      beat = setInterval(() => { if (gap && !first) try { ctl.enqueue(new TextEncoder().encode(": still here\n\n")); } catch { clearInterval(beat); } }, 4000);
    },
    transform(chunk, ctl) {
      ctl.enqueue(chunk);
      gap = chunk.length > 1 && chunk[chunk.length - 1] === 10 && chunk[chunk.length - 2] === 10; // only between whole events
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
  const good = !!pass && req.headers.get("x-fn-pass") === pass;
  if (!await allowed(req, good)) return say("Too many wrong passcodes. Try again in 15 minutes.", 429);
  if (!good) return say("Wrong passcode", 401);
  const key = Deno.env.get("ANTHROPIC_API_KEY");
  if (!key) return say("No API key set", 500);

  let body: { system?: string; user?: string; stage?: string; id?: string; do?: string } | null;
  try { body = await req.json(); } catch { return say("Bad JSON", 400); }
  const id = /^[a-z0-9]{8,40}$/.test(String(body?.id || "")) ? String(body?.id) : "";
  if (body?.do === "rest") {
    if (!id) return say("No fight id", 400);
    const r = await db(`?id=eq.${id}&select=status,body`).catch(() => null);
    if (!r?.ok) return say("Couldn't read the ending", 502);
    const row = (await r.json())[0];
    return new Response(JSON.stringify({ status: row?.status || "none", text: row?.body || "" }), { headers: { ...h, "content-type": "application/json" } });
  }
  const stage = body?.stage === "open" || body?.stage === "main" ? body.stage : "classic";
  const system = fit(`${stage} prompt`, body?.system, MAX_SYSTEM);
  const user = fit(`${stage} fight notes`, body?.user, MAX_USER);
  if (!user) return say("Empty", 400);

  const { model, max, settings } = JOBS[stage];
  const t0 = Date.now();
  const saved = stage === "main" && !!id;
  const started = saved ? store(id, "writing") : Promise.resolve();
  let finish = () => {};
  // deno-lint-ignore no-explicit-any
  if (saved) (globalThis as any).EdgeRuntime?.waitUntil(new Promise<void>((ok) => { finish = ok; })); // stay awake until it's saved
  const failed = async () => { if (saved) { await started; await store(id, "failed"); finish(); } };
  // Thinking counts toward max_tokens, so max leaves plenty of room for the broadcast itself.
  const base = { model, max_tokens: max, stream: true, system, messages: [{ role: "user", content: user }] };
  const call = (extra: Extra) => fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({ ...base, ...extra }),
    // The opening stops if the page goes away, so it isn't paid for. A fight with an id is finished and saved instead.
    signal: saved ? undefined : req.signal,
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
      await failed();
      return say(t, r.ok ? 502 : r.status);
    }
    const used = String(settings[k].model || model);
    let out = r.body;
    if (saved) {
      const [phone, mine] = r.body.tee();
      out = phone;
      keep(id, mine, started).finally(() => finish());
    }
    return new Response(out.pipeThrough(timed(stage, used, t0, req.signal)), {
      headers: { ...h, "content-type": "text/event-stream", "cache-control": "no-cache, no-transform", "x-accel-buffering": "no" },
    });
  } catch (e) {
    await failed();
    if (req.signal.aborted) return say("Closed", 499);
    console.error("Couldn't reach Claude:", String(e).slice(0, 300));
    return say("Couldn't reach Claude", 502);
  }
});

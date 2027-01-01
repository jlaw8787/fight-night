// Fight Night script review: reads a finished fight once, before its post kit is built. Used by the live and beta pages.
// PAY ONCE: every script has its own id. The finished review is kept for two weeks (table fight_endings) and handed back free, however often it's asked for.
// Secrets: ANTHROPIC_API_KEY, FN_PASSCODE
const ORIGINS = ["https://jlaw8787.github.io"];
const url = Deno.env.get("SUPABASE_URL") || "";
const dbKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
const auth = { apikey: dbKey, authorization: `Bearer ${dbKey}`, "content-type": "application/json" };
const db = (query: string, init: RequestInit = {}, prefer = "return=minimal") => fetch(`${url}/rest/v1/fight_endings${query}`, { ...init, headers: { ...auth, prefer } });

// Sonnet 5.6 thinks before it writes, at half the price of Opus. The second only runs if the first is refused.
const SETTINGS = [
  { model: "claude-sonnet-5-6", thinking: { type: "adaptive" }, output_config: { effort: "low" } },
  { model: "claude-sonnet-5-5", thinking: { type: "adaptive" }, output_config: { effort: "low" } },
];

// Same wrong-passcode lock as the beta booth (table fight_guesses)
async function allowed(req: Request, good: boolean) {
  const ip = (req.headers.get("cf-connecting-ip") || (req.headers.get("x-forwarded-for") || "").split(",")[0] || "unknown").trim();
  const near = ip.includes(":") ? ip.split(":").slice(0, 4).join(":") : ip;
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("fight-night " + dbKey.slice(-12) + near)));
  const who = [...hash.slice(0, 12)].map((b) => b.toString(16).padStart(2, "0")).join("");
  try {
    const r = await fetch(`${url}/rest/v1/rpc/fight_guess`, { method: "POST", headers: auth, body: JSON.stringify({ p_who: who, p_good: good }) });
    return r.ok ? (await r.json()) !== false : true;
  } catch { return true; }
}

async function review(id: string, key: string, system: string, user: string) {
  let status = "failed", text = "";
  const t0 = Date.now();
  try {
    for (const extra of SETTINGS) {
      const r = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
        body: JSON.stringify({ max_tokens: 14000, system, messages: [{ role: "user", content: user }], ...extra }),
      });
      if (!r.ok) {
        console.error("review error", r.status, (await r.text()).slice(0, 300));
        if ([400, 403, 404].includes(r.status)) continue;
        break;
      }
      const j = await r.json();
      text = (j.content || []).filter((c: { type: string }) => c.type === "text").map((c: { text: string }) => c.text).join("");
      if (text) status = "done";
      console.log(`review ${id} (${extra.model}): ${Date.now() - t0}ms, in ${j.usage?.input_tokens}, out ${j.usage?.output_tokens}, ${j.stop_reason}`);
      break;
    }
  } catch (e) { console.error("review broke:", String(e).slice(0, 200)); }
  await db(`?id=eq.${id}`, { method: "PATCH", body: JSON.stringify({ status, body: text }) }).catch(() => {});
}

Deno.serve(async (req) => {
  const o = req.headers.get("origin");
  const h = {
    "Access-Control-Allow-Origin": o && (ORIGINS.includes(o) || /^http:\/\/localhost(:\d+)?$/.test(o)) ? o : ORIGINS[0],
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "content-type, x-fn-pass, authorization, apikey",
    "Vary": "Origin", "content-type": "application/json",
  };
  const say = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: h });
  if (req.method === "OPTIONS") return new Response(null, { headers: h });
  if (req.method !== "POST") return say({ error: "POST only" }, 405);
  const pass = Deno.env.get("FN_PASSCODE") || "", good = !!pass && req.headers.get("x-fn-pass") === pass;
  if (!await allowed(req, good)) return say({ error: "Too many wrong passcodes. Try again in 15 minutes." }, 429);
  if (!good) return say({ error: "Wrong passcode" }, 401);
  const key = Deno.env.get("ANTHROPIC_API_KEY");
  if (!key) return say({ error: "No API key set" }, 500);

  const b = await req.json().catch(() => null);
  const id = String(b?.id || ""), system = String(b?.system || ""), user = String(b?.user || "");
  if (!/^rv[a-z0-9]{8,40}$/.test(id)) return say({ error: "No review id" }, 400);
  if (system.length > 12000 || user.length > 40000) return say({ error: "Script too long" }, 400);

  // No database, no review: without it there's no way to promise it's only paid for once
  const got = await db(`?id=eq.${id}&select=status,body,created_at`).catch(() => null);
  if (!got?.ok) return say({ error: "Couldn't check for a saved review" }, 502);
  const row = (await got.json())[0];
  if (row?.status === "done") return say({ status: "done", text: row.body });
  if (row?.status === "writing" && Date.now() - Date.parse(row.created_at) < 240000) return say({ status: "writing" });
  if (!user) return say({ status: row ? "failed" : "none" });
  if (row) await db(`?id=eq.${id}&status=neq.done`, { method: "DELETE" });
  // Only one caller can claim the id, so a double tap can't start two
  const claim = await db("?on_conflict=id", { method: "POST", body: JSON.stringify({ id, status: "writing", body: "" }) }, "resolution=ignore-duplicates,return=representation");
  if (!claim.ok) return say({ error: "Couldn't save the review" }, 502);
  if ((await claim.json()).length) {
    // deno-lint-ignore no-explicit-any
    (globalThis as any).EdgeRuntime.waitUntil(review(id, key, system, user));
  }
  return say({ status: "writing" });
});

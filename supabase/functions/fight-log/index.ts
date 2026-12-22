// Fight Night log: keeps the transcript of every AI booth fight, and hands back the burns and banter the standard booth has learned.
// Same passcode as the booth (FN_PASSCODE). No AI in here, so it costs nothing to run.
import { createClient } from "npm:@supabase/supabase-js@2";

const ORIGINS = ["https://jlaw8787.github.io"];
const cors = (o: string | null) => ({
  "Access-Control-Allow-Origin": o && ORIGINS.includes(o) ? o : ORIGINS[0],
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "content-type, x-fn-pass",
  "Vary": "Origin",
});
const str = (v: unknown, n: number) => String(v ?? "").slice(0, n);
const num = (v: unknown) => Math.max(0, Math.min(9999, Math.round(Number(v) || 0)));

Deno.serve(async (req) => {
  const h = { ...cors(req.headers.get("origin")), "content-type": "application/json" };
  const say = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: h });
  if (req.method === "OPTIONS") return new Response(null, { headers: h });
  if (req.method !== "POST") return say({ error: "POST only" }, 405);
  const pass = Deno.env.get("FN_PASSCODE") || "";
  if (!pass || req.headers.get("x-fn-pass") !== pass) return say({ error: "Wrong passcode" }, 401);

  // deno-lint-ignore no-explicit-any
  let b: any;
  try { b = await req.json(); } catch { return say({ error: "Bad JSON" }, 400); }
  const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });

  if (b?.do === "burns") {
    const { data, error } = await db.from("fight_burns").select("fighter,burn,after_dark").eq("hidden", false).order("id", { ascending: false }).limit(1000);
    if (error) { console.error("burns:", error.message); return say({ error: "Couldn't read burns" }, 500); }
    const q = await db.from("fight_banter").select("play_line,color_line,after_dark").eq("hidden", false).order("id", { ascending: false }).limit(150);
    if (q.error) console.error("banter:", q.error.message);
    return say({ burns: data.map((r) => [r.fighter, r.burn, r.after_dark ? 1 : 0]), banter: (q.data || []).map((r) => [r.play_line, r.color_line, r.after_dark ? 1 : 0]) });
  }

  if (b?.do === "save") {
    const f = b.fight || {}, id = str(f.id, 40), transcript = str(f.transcript, 40000);
    const fighters = (Array.isArray(f.fighters) ? f.fighters : []).slice(0, 4).map((x: unknown) => str(x, 80));
    if (!id || !transcript || !fighters.length) return say({ error: "Nothing to save" }, 400);
    const row = { id, fighters, winner: str(f.winner, 170), how: str(f.how, 40), round: num(f.round), label: str(f.label, 80), play: str(f.play, 60), color: str(f.color, 60),
      after_dark: !!f.dark, chaos: num(f.chaos), skipped: !!f.skipped, dropped: num(f.dropped), transcript,
      clip: f.clip && JSON.stringify(f.clip).length < 4000 ? f.clip : null };
    const a = await db.from("fight_log").upsert(row);
    if (a.error) { console.error("save:", a.error.message); return say({ error: "Couldn't save" }, 500); }
    const burns = (Array.isArray(f.burns) ? f.burns : []).slice(0, 12).filter((x: unknown) => Array.isArray(x) && fighters.includes(String(x[0])) && String(x[1]).length > 40)
      .map((x: unknown[]) => ({ fight_id: id, fighter: str(x[0], 80), burn: str(x[1], 230), after_dark: !!f.dark }));
    if (burns.length) {
      const c = await db.from("fight_burns").upsert(burns, { onConflict: "fighter,burn", ignoreDuplicates: true });
      if (c.error) console.error("burns save:", c.error.message);
    }
    const banter = (Array.isArray(f.banter) ? f.banter : []).slice(0, 5).filter((x: unknown) => Array.isArray(x) && x.length > 1 && x[0] && x[1])
      .map((x: unknown[]) => ({ fight_id: id, play_line: str(x[0], 220), color_line: str(x[1], 220), after_dark: !!f.dark }));
    if (banter.length) {
      const c = await db.from("fight_banter").upsert(banter, { onConflict: "play_line", ignoreDuplicates: true });
      if (c.error) console.error("banter save:", c.error.message);
    }
    console.log(`saved ${fighters.join(" vs ")}, ${burns.length} burns, ${banter.length} banter`);
    return say({ ok: true, burns: burns.length });
  }
  return say({ error: "Unknown job" }, 400);
});


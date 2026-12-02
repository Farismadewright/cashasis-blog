// watch-track: receives playback beacons from https://www.cashasis.com/watch/
// - accepts only well-formed events from our own origins
// - stores a GHL contact id + playback numbers (no PII) through the ai_watch_ingest() RPC
// - returns { ok: true } only (nothing about the contact is ever sent back)
// - OPTIONAL, OFF BY DEFAULT: tells GHL when a contact hits 50% / 100% (see syncToGhl)

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

const ALLOWED_ORIGINS = [
  /^https:\/\/(www\.)?cashasis\.com$/,
  /^https:\/\/[a-z0-9-]+--[a-z0-9-]+\.netlify\.app$/, // Netlify deploy previews
  /^http:\/\/localhost:\d+$/,
];
const EVENTS = new Set(["view", "play", "pause", "heartbeat", "milestone_25", "milestone_50", "milestone_75", "milestone_100"]);
// GHL contact ids are 20 chars of [A-Za-z0-9]; test-NNNN ids are for QA only.
const CONTACT_RE = /^([A-Za-z0-9]{16,28}|test-[A-Za-z0-9]{1,12})$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function cors(origin: string | null) {
  return {
    "access-control-allow-origin": origin ?? "",
    "access-control-allow-methods": "POST, OPTIONS",
    "access-control-allow-headers": "content-type",
    "access-control-max-age": "86400",
    "vary": "origin",
    "cache-control": "no-store",
  };
}

function uaClass(ua: string): string {
  if (!ua) return "unknown";
  if (/bot|crawl|spider|preview|facebookexternalhit|slurp|whatsapp|telegram|skype|curl|python|headless|lighthouse|monitor/i.test(ua)) return "bot";
  if (/ipad|tablet/i.test(ua)) return "tablet";
  if (/mobi|iphone|android/i.test(ua)) return "mobile";
  return "desktop";
}

async function hmacHex(msg: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(SERVICE_KEY), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(msg));
  return [...new Uint8Array(sig)].slice(0, 12).map((b) => b.toString(16).padStart(2, "0")).join("");
}

const num = (x: unknown, max: number) => {
  const n = Number(x);
  return Number.isFinite(n) ? Math.min(Math.max(n, 0), max) : 0;
};

// ---- GHL feedback (prototype; does nothing unless WATCH_GHL_WEBHOOK_URL is set) ----
// Option A (no token): POST to a GHL "Inbound Webhook" workflow trigger. A workflow Faris approves
//   then adds the tag and sets the custom field. Body below has only the contact id + milestone.
// Option B (needs a Private Integration token, scope contacts.write): call
//   POST https://services.leadconnectorhq.com/contacts/{id}/tags  { tags: ["watched-vsl-50"] }
//   and PUT /contacts/{id} with customFields. Not wired here on purpose.
async function syncToGhl(contactId: string, milestone: string) {
  const url = Deno.env.get("WATCH_GHL_WEBHOOK_URL");
  if (!url || Deno.env.get("WATCH_GHL_SYNC") !== "on") return;
  if (milestone !== "milestone_50" && milestone !== "milestone_100") return;
  await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ contact_id: contactId, milestone, tag: milestone === "milestone_50" ? "watched-vsl-50" : "watched-vsl-100" }),
  }).catch(() => {});
}

Deno.serve(async (req) => {
  const origin = req.headers.get("origin");
  const originOk = !!origin && ALLOWED_ORIGINS.some((r) => r.test(origin));
  if (req.method === "OPTIONS") return new Response(null, { status: originOk ? 204 : 403, headers: originOk ? cors(origin) : {} });
  if (req.method !== "POST" || !originOk) return new Response(JSON.stringify({ ok: false }), { status: originOk ? 405 : 403, headers: originOk ? cors(origin) : {} });
  const headers = { ...cors(origin), "content-type": "application/json" };
  const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers });

  const raw = await req.text();
  if (raw.length > 2048) return reply(413, { ok: false });
  let b: Record<string, unknown>;
  try { b = JSON.parse(raw); } catch { return reply(400, { ok: false }); }

  const sid = String(b.sid ?? "");
  const e = String(b.e ?? "");
  const c = b.c == null || b.c === "" ? "" : String(b.c);
  const v = b.v === "9x16" || b.v === "16x9" ? b.v : "";
  if (!UUID_RE.test(sid) || !EVENTS.has(e)) return reply(400, { ok: false });
  if (c && !CONTACT_RE.test(c)) return reply(400, { ok: false });

  const ipRaw = (req.headers.get("x-forwarded-for") ?? "").split(",")[0].trim();
  const day = new Date().toISOString().slice(0, 10);
  const ip = ipRaw ? await hmacHex(`${day}|${ipRaw}`) : "";

  const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/ai_watch_ingest`, {
    method: "POST",
    headers: { apikey: SERVICE_KEY, authorization: `Bearer ${SERVICE_KEY}`, "content-type": "application/json" },
    body: JSON.stringify({
      p: { sid, c, e, v, ip, ua: uaClass(req.headers.get("user-agent") ?? ""), dur: num(b.dur, 14400), pos: num(b.pos, 14400), secs: num(b.secs, 14400), cov: num(b.cov, 100) },
    }),
  });
  if (!res.ok) { console.error("ingest failed", res.status, await res.text()); return reply(500, { ok: false }); }
  const out = await res.json();
  if (!out?.ok) return reply(out?.reason === "rate" ? 429 : 400, { ok: false });

  if (c && !out.is_test && !out.is_bot && Array.isArray(out.new_milestones)) {
    for (const m of out.new_milestones) await syncToGhl(c, String(m));
  }
  return reply(200, { ok: true });
});

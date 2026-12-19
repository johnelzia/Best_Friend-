// Fonction serveur de Best friend : elle garde la clé Gemini secrète et limite les corrections par jour.
import { getStore } from "@netlify/blobs";
import { pbkdf2, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

const pbkdf2Async = promisify(pbkdf2);

export const config = { path: "/api/ai" };

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });

const num = (v, d) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : d; };


// Code d'accès : le serveur recalcule la « preuve » à partir du code secret (variable ACCESS_CODE dans Netlify).
const normCode = (s) => String(s).normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const proofCache = new Map();
async function expectedProof(code) {
  const n = normCode(code);
  if (!proofCache.has(n)) proofCache.set(n, (await pbkdf2Async(n, "best-friend-v1", 150000, 32, "sha256")).toString("hex"));
  return proofCache.get(n);
}
const sameText = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && timingSafeEqual(x, y); };

export async function handle(req, deps) {
  const env = deps.env, store = deps.store, doFetch = deps.fetch;
  if (req.method !== "POST") return json({ error: "method" }, 405);

  const origin = req.headers.get("origin");
  if (origin) { try { if (new URL(origin).host !== new URL(req.url).host) return json({ error: "forbidden" }, 403); } catch { return json({ error: "forbidden" }, 403); } }

  if (env.ACCESS_CODE) {
    const want = await expectedProof(env.ACCESS_CODE);
    if (!sameText(req.headers.get("x-access") || "", want)) return json({ error: "locked", message: "Code d'accès requis." }, 401);
  }

  const key = env.GEMINI_API_KEY;
  if (!key) return json({ error: "not_configured", message: "La clé Gemini n'est pas encore ajoutée dans Netlify." }, 503);

  let body;
  try { body = await req.json(); } catch { return json({ error: "bad_request" }, 400); }

  const device = String(body.device || "");
  if (!/^[A-Za-z0-9-]{8,64}$/.test(device)) return json({ error: "bad_request", message: "device" }, 400);
  const messages = Array.isArray(body.messages) ? body.messages.slice(-30) : [];
  if (!messages.length) return json({ error: "bad_request", message: "messages" }, 400);
  let total = 0;
  for (const m of messages) {
    if (!m || typeof m.content !== "string" || !["user", "assistant"].includes(m.role)) return json({ error: "bad_request", message: "message" }, 400);
    total += m.content.length;
  }
  if (total > 14000) return json({ error: "too_long", message: "Message trop long." }, 413);
  const images = Array.isArray(body.images) ? body.images.slice(0, 3) : [];
  for (const im of images) {
    if (!im || typeof im.data !== "string" || im.data.length > 2800000 || !/^image\/(jpeg|png|webp|gif)$/.test(String(im.mime))) return json({ error: "bad_image", message: "Image non acceptée." }, 400);
  }

  const LIMIT = num(env.DAILY_LIMIT, 20);
  const GLOBAL = num(env.GLOBAL_DAILY_LIMIT, 250);
  const day = new Date().toISOString().slice(0, 10);
  const ip = (req.headers.get("x-nf-client-connection-ip") || req.headers.get("x-forwarded-for") || "unknown").split(",")[0].trim().replace(/[^A-Za-z0-9.:_-]/g, "_");
  const kDev = `${day}/dev/${device}`, kIp = `${day}/ip/${ip}`, kAll = `${day}/all`;
  const read = async (k) => num(await store.get(k), 0) || 0;
  const [cDev, cIp, cAll] = [await read(kDev), await read(kIp), await read(kAll)];

  if (cAll >= GLOBAL) return json({ error: "busy", message: "Beaucoup de monde aujourd'hui. Réessaie demain.", remaining: 0, limit: LIMIT }, 503);
  if (cDev >= LIMIT || cIp >= LIMIT * 3) return json({ error: "daily_limit", message: "Limite du jour atteinte.", remaining: 0, limit: LIMIT }, 429);

  await store.set(kDev, String(cDev + 1));
  await store.set(kIp, String(cIp + 1));
  await store.set(kAll, String(cAll + 1));
  const refund = async () => { try { await store.set(kDev, String(Math.max(0, cDev))); await store.set(kAll, String(Math.max(0, cAll))); } catch {} };

  const model = env.GEMINI_MODEL || "gemini-3.5-flash-lite";
  const contents = messages.map((m) => ({ role: m.role === "assistant" ? "model" : "user", parts: [{ text: m.content.slice(0, 9000) }] }));
  if (images.length) {
    const last = [...contents].reverse().find((c) => c.role === "user");
    for (const im of images) last.parts.push({ inlineData: { mimeType: im.mime, data: im.data } });
  }
  const generationConfig = { temperature: 0.4, maxOutputTokens: 4096 };
  if (body.json) generationConfig.responseMimeType = "application/json";

  let res;
  try {
    res = await doFetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": key },
      body: JSON.stringify({ contents, generationConfig }),
      signal: AbortSignal.timeout(25000),
    });
  } catch {
    await refund();
    return json({ error: "upstream", message: "L'IA ne répond pas. Réessaie." }, 503);
  }
  if (!res.ok) {
    await refund();
    const busy = res.status === 429 || res.status === 503;
    return json({ error: busy ? "busy" : "upstream", message: busy ? "L'IA gratuite est très demandée en ce moment. Réessaie dans quelques minutes." : "Erreur de l'IA (" + res.status + ")." }, busy ? 503 : 502);
  }
  let data;
  try { data = await res.json(); } catch { await refund(); return json({ error: "upstream" }, 502); }
  const text = (data?.candidates?.[0]?.content?.parts || []).map((p) => p.text || "").join("").trim();
  if (!text) { await refund(); return json({ error: "empty", message: "Pas de réponse de l'IA. Réessaie." }, 502); }
  return json({ text, remaining: Math.max(0, LIMIT - (cDev + 1)), limit: LIMIT });
}

export default async (req) =>
  handle(req, { env: process.env, store: getStore("usage"), fetch });

// Vercel serverless function: POST /api/analyze
// Google Gemini API. Store GEMINI_API_KEY in Vercel Environment Variables.
const PROMPT = `You are Visual Learn, an educational design engine. Analyze the lesson and reply ONLY with valid JSON (no markdown), in the SAME language as the lesson, using this exact structure: {"title":"short title","summary":"3-5 sentences","stats":[{"value":"key number or fact","label":"short label"}],"points":[{"emoji":"emoji","heading":"short heading","text":"explanation"}],"mind":{"center":"central topic","branches":[{"label":"branch","children":["short child"]}]},"flow":[{"step":"step name","detail":"explanation"}],"cards":[{"q":"question","a":"answer"}]}. Create 0-4 stats, 4-8 points, 3-6 mind-map branches with 2-3 short children each, 3-7 flow steps, and 6-10 flashcards. Be accurate to the source; do not invent facts. Keep labels concise.`;
module.exports = async (req, res) => {
  if (req.method !== "POST") return res.status(405).json({ error: "POST only" });
  const KEY = process.env.GEMINI_API_KEY || "";
  const MODEL = process.env.GEMINI_MODEL || "gemini-3.8-flash";
  let body = req.body;
  if (typeof body === "string") { try { body = JSON.parse(body); } catch { body = {}; } }
  const { text = "", file = null } = body || {};
  if (!KEY) return res.status(503).json({ error: "Gemini API key is missing. Add GEMINI_API_KEY in Vercel → Settings → Environment Variables." });
  if (!String(text).trim() && !file) return res.status(400).json({ error: "Upload a lesson or paste text first." });
  try {
    const parts = [];
    if (file) {
      if (!file.data || !file.media_type) return res.status(400).json({ error: "The uploaded file is incomplete. Please upload it again." });
      if (!(file.media_type === "application/pdf" || file.media_type.startsWith("image/"))) return res.status(400).json({ error: "Only images and PDF files can be analyzed as attachments." });
      if (file.data.length > 4 * 1024 * 1024) return res.status(413).json({ error: "This file is too large. Please upload a smaller image or PDF (under about 3 MB)." });
      parts.push({ inlineData: { mimeType: file.media_type, data: file.data } });
    }
    parts.push({ text: PROMPT + "\n\nLESSON:\n" + (String(text).trim() || "(Analyze the attached file.)") });
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(MODEL)}:generateContent?key=${encodeURIComponent(KEY)}`;
    const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ contents: [{ role: "user", parts }], generationConfig: { responseMimeType: "application/json", temperature: 0.25, maxOutputTokens: 4000 } }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) {
      const msg = j?.error?.message || `Gemini API returned ${r.status}`;
      return res.status(r.status === 429 ? 429 : (r.status === 400 ? 400 : 502)).json({ error: r.status === 429 ? "Gemini free usage limit reached for now. Please wait and try again later." : "Gemini error: " + msg });
    }
    const raw = (j.candidates?.[0]?.content?.parts || []).map(p => p.text || "").join("");
    if (!raw) return res.status(502).json({ error: "Gemini returned an empty response. Please try again." });
    let data;
    try { data = JSON.parse(raw); } catch { const clean = raw.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, ""); data = JSON.parse(clean.slice(clean.indexOf("{"), clean.lastIndexOf("}") + 1)); }
    return res.status(200).json({ data });
  } catch (e) { return res.status(500).json({ error: "Server error: " + (e?.message || "Unknown error") }); }
};

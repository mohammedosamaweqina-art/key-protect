// Vercel serverless function: POST /api/analyze
const PROMPT = `You are Visual Learn, an educational design engine. Analyze the lesson and reply ONLY with JSON (no markdown) in the SAME language as the lesson: {"title":str,"summary":str(3-5 sentences),"stats":[{"value":str,"label":str}](0-4 key numbers/facts),"points":[{"emoji":str,"heading":str,"text":str}](4-8),"mind":{"center":str,"branches":[{"label":str,"children":[str]}]}(3-6 branches, 2-3 short children),"flow":[{"step":str,"detail":str}](3-7 ordered steps or stages),"cards":[{"q":str,"a":str}](6-10)}. Keep labels short.`;

async function callAI(KEY, MODEL, FALLBACK, content) {
  // Retry on overload/rate-limit/server errors; switch to a backup model between tries.
  const models = [MODEL, FALLBACK, MODEL];
  const wait = ms => new Promise(r => setTimeout(r, ms));
  let lastErr = "";
  for (let i = 0; i < models.length; i++) {
    try {
      const r = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": KEY, "anthropic-version": "2023-06-01" },
        body: JSON.stringify({ model: models[i], max_tokens: 4000, messages: [{ role: "user", content }] }),
        signal: AbortSignal.timeout(15000)
      });
      const j = await r.json();
      if (r.ok) {
        const raw = (j.content || []).map(c => c.text || "").join("");
        return JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1));
      }
      lastErr = (j.error && j.error.message) || String(r.status);
      if (![408, 409, 429, 500, 502, 503, 504, 529].includes(r.status)) break; // not worth retrying
    } catch (e) { lastErr = e.message; }
    if (i < models.length - 1) await wait(1500 * (i + 1));
  }
  throw new Error("The AI is busy right now (" + lastErr + "). Please try again in a minute.");
}

module.exports = async (req, res) => {
  if (req.method !== "POST") return res.status(405).json({ error: "POST only" });
  const KEY = process.env.ANTHROPIC_API_KEY || "";
  const MODEL = process.env.ANTHROPIC_MODEL || "claude-sonnet-5-5";
  const FALLBACK = process.env.ANTHROPIC_FALLBACK_MODEL || "claude-haiku-5-5";
  let body = req.body;
  if (typeof body === "string") { try { body = JSON.parse(body); } catch { body = {}; } }
  const { text = "", file = null } = body || {};
  if (!KEY) {
    return file
      ? res.status(400).json({ error: "Images and PDFs need AI analysis. Set ANTHROPIC_API_KEY in Vercel." })
      : res.status(200).json({ error: "AI key not set on the server, so this is a quick local analysis." });
  }
  const content = [];
  if (file) {
    content.push(file.media_type === "application/pdf"
      ? { type: "document", source: { type: "base64", media_type: "application/pdf", data: file.data } }
      : { type: "image", source: { type: "base64", media_type: file.media_type, data: file.data } });
  }
  content.push({ type: "text", text: PROMPT + "\n\nLESSON:\n" + (text || "(see the attached file)") });
  try {
    const data = await callAI(KEY, MODEL, FALLBACK, content);
    return res.status(200).json({ data });
  } catch (e) {
    return res.status(503).json({ error: e.message });
  }
};

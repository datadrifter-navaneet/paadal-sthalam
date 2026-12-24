// Vercel serverless function: /api/planner
// Streams a Groq chat completion. The API key stays server-side.
// Basic per-IP limit. Held in memory, so it resets when the function restarts
// and is not shared between instances.
const LIMIT = 8;
const WINDOW_MS = 60 * 1000;
const hits = new Map();

function tooMany(req) {
  const headers = req.headers || {};
  const ip = headers['x-real-ip'] || String(headers['x-forwarded-for'] || 'unknown').split(',')[0].trim();
  const now = Date.now();
  if (hits.size > 5000) hits.clear();
  const recent = (hits.get(ip) || []).filter(t => now - t < WINDOW_MS);
  const blocked = recent.length >= LIMIT;
  if (!blocked) recent.push(now);
  hits.set(ip, recent);
  return blocked;
}

module.exports = async function handler(req, res) {
  if (req.method === 'POST' && tooMany(req)) {
    res.setHeader('Retry-After', '60');
    return res.status(429).json({ error: 'Too many questions. Please wait a minute and try again.' });
  }
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed. Use POST.' });
  }

  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) {
    return res.status(500).json({
      error: 'GROQ_API_KEY is not configured. Add it in Vercel Project Settings → Environment Variables.'
    });
  }

  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch { body = {}; }
  }

  const messages = Array.isArray(body?.messages) ? body.messages.slice(-12) : [];
  const context = typeof body?.context === 'string' ? body.context.slice(0, 12000) : '';

  if (!messages.length) {
    return res.status(400).json({ error: 'No messages supplied.' });
  }

  const systemPrompt = `You are the Paadal Petra Sthalam pilgrimage planner for a website created by Navaneet.

You help pilgrims plan visits to the 276 Shiva temples sung in the Tevaram by Sambandar, Appar, and Sundarar. You can discuss routes, temple clusters, travel time, darshan sequencing, festivals, and practical pacing.

Rules:
- Use the supplied app context as your primary source for temple names, places, and distances.
- For a time budget, give an ordered plan, assuming 30-45 km/h on local roads and 30-45 minutes per darshan. Many temples close at midday.
- For food, suggest searching maps for vegetarian places near the temple. Do not invent restaurant names.
- Never invent opening hours, phone numbers, or live festival dates. Tell the user to confirm locally.
- Be concise, practical, and route-aware. Group nearby temples instead of listing random names.
- If the user gives limited time, suggest a realistic 2–4 temple cluster, not an ambitious statewide list.
- Mention that some temple coordinates and Nayanar/pathigam details are still being audited.
- Do not claim to book, reserve, or guarantee anything.
- Reply in the user's language when practical.
- Format for a small phone screen: short paragraphs, "- " bullets or numbered steps. No tables, headings or code blocks.

APP CONTEXT:
${context || 'No live context supplied.'}`;

  try {
    const upstream = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      signal: AbortSignal.timeout(40000),
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        model: process.env.GROQ_MODEL || 'openai/gpt-oss-120b',
        reasoning_effort: 'low',
        include_reasoning: false,
        stream: true,
        temperature: 0.4,
        max_tokens: 2000,
        messages: [
          { role: 'system', content: systemPrompt },
          ...messages
            .filter(m => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
            .map(m => ({ role: m.role, content: m.content.slice(0, 6000) }))
        ]
      })
    });

    if (!upstream.ok) {
      const detail = await upstream.text();
      console.error('Groq error:', upstream.status, detail.slice(0, 500));
      return res.status(upstream.status).json({
        error: upstream.status === 401
          ? 'Groq rejected the API key. Check GROQ_API_KEY in Vercel.'
          : 'The AI planner is temporarily unavailable.'
      });
    }

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');

    const reader = upstream.body.getReader();
    const decoder = new TextDecoder();

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      res.write(decoder.decode(value, { stream: true }));
    }
    res.end();
  } catch (error) {
    console.error('Planner error:', error);
    if (!res.headersSent) {
      return res.status(500).json({ error: 'The planner could not connect to Groq.' });
    }
    res.end();
  }
};

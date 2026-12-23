// Vercel serverless function: /api/planner
// Streams a Groq chat completion. The API key stays server-side.
module.exports = async function handler(req, res) {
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
- Never invent opening hours, phone numbers, or live festival dates. Tell the user to confirm locally.
- Be concise, practical, and route-aware. Group nearby temples instead of listing random names.
- If the user gives limited time, suggest a realistic 2–4 temple cluster, not an ambitious statewide list.
- Mention that some temple coordinates and Nayanar/pathigam details are still being audited.
- Do not claim to book, reserve, or guarantee anything.
- Reply in the user's language when practical.

APP CONTEXT:
${context || 'No live context supplied.'}`;

  try {
    const upstream = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        model: process.env.GROQ_MODEL || 'llama-3.3-70b-versatile',
        stream: true,
        temperature: 0.4,
        max_tokens: 1200,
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

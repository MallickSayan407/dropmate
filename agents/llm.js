// Shared Claude client. Returns null when no key is set or the call fails, so every agent can fall back to rules.
const stats = { calls: 0, failures: 0 };
const MODEL = process.env.ANTHROPIC_MODEL || 'claude-sonnet-5-5';
async function ask({ system, content, maxTokens = 500 }) {
  const key = process.env.ANTHROPIC_API_KEY; if (!key) return null;
  const ctrl = new AbortController(), timer = setTimeout(() => ctrl.abort(), 25000); stats.calls++;
  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', { method: 'POST', signal: ctrl.signal,
      headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ model: MODEL, max_tokens: maxTokens, system, messages: [{ role: 'user', content }] }) });
    if (!r.ok) { stats.failures++; return null; }
    return (await r.json()).content.filter((b) => b.type === 'text').map((b) => b.text).join('');
  } catch { stats.failures++; return null; } finally { clearTimeout(timer); }
}
async function json(opts) { const t = await ask(opts); if (!t) return null; try { return JSON.parse(t.replace(/^```(?:json)?|```$/gm, '').trim()); } catch { stats.failures++; return null; } }
module.exports = { ask, json, stats, MODEL };

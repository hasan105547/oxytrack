// Vercel Serverless Function: /api/readings  (GET, POST, DELETE)
// Storage: Upstash Redis (Vercel Marketplace). Env vars: KV_REST_API_URL + KV_REST_API_TOKEN
// (or UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN). Na thakle memory te rakhe (temporary).

const URL_ = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
const KEY = 'oxytrack:readings';
const mem = globalThis.__mem || (globalThis.__mem = []);

async function redis(cmd) {
  const r = await fetch(URL_, {
    method: 'POST',
    headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(cmd),
  });
  const j = await r.json();
  if (j.error) throw new Error(j.error);
  return j.result;
}

// US EPA AQI breakpoints [cLow, cHigh, iLow, iHigh]
const BP = {
  pm25: [[0,9,0,50],[9.1,35.4,51,100],[35.5,55.4,101,150],[55.5,125.4,151,200],[125.5,225.4,201,300],[225.5,325.4,301,500]],
  pm10: [[0,54,0,50],[55,154,51,100],[155,254,101,150],[255,354,151,200],[355,424,201,300],[425,604,301,500]],
};
function sub(c, table) {
  if (c == null) return null;
  for (const [cl, ch, il, ih] of table) {
    if (c <= ch) return Math.round(((ih - il) / (ch - cl)) * (Math.max(c, cl) - cl) + il);
  }
  return 500;
}
function category(a) {
  if (a <= 50) return 'Good';
  if (a <= 100) return 'Moderate';
  if (a <= 150) return 'Unhealthy for Sensitive Groups';
  if (a <= 200) return 'Unhealthy';
  if (a <= 300) return 'Very Unhealthy';
  return 'Hazardous';
}
const num = (v) => (v === '' || v == null || isNaN(Number(v)) ? null : Number(v));

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    if (req.method === 'GET') {
      const list = URL_ ? (await redis(['LRANGE', KEY, 0, 99])).map((s) => JSON.parse(s)) : mem.slice(0, 100);
      return res.status(200).json({ persistent: !!URL_, readings: list });
    }
    if (req.method === 'POST') {
      const b = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body || {};
      const d = {
        pm25: num(b.pm25), pm10: num(b.pm10), co: num(b.co), no2: num(b.no2),
        so2: num(b.so2), o3: num(b.o3), temp: num(b.temp), humidity: num(b.humidity),
      };
      if (d.pm25 == null && d.pm10 == null)
        return res.status(400).json({ error: 'PM2.5 ba PM10 ekta to dite hobe' });
      const aqi = Math.max(sub(d.pm25, BP.pm25) ?? 0, sub(d.pm10, BP.pm10) ?? 0);
      const rec = {
        id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
        time: new Date().toISOString(),
        location: String(b.location || '').slice(0, 80),
        ...d, aqi, category: category(aqi),
      };
      if (URL_) { await redis(['LPUSH', KEY, JSON.stringify(rec)]); await redis(['LTRIM', KEY, 0, 499]); }
      else { mem.unshift(rec); mem.length = Math.min(mem.length, 500); }
      return res.status(201).json(rec);
    }
    if (req.method === 'DELETE') {
      if (URL_) await redis(['DEL', KEY]); else mem.length = 0;
      return res.status(200).json({ ok: true });
    }
    res.setHeader('Allow', 'GET, POST, DELETE');
    return res.status(405).json({ error: 'Method not allowed' });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
};

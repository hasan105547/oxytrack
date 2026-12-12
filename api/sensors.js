// Vercel Serverless Function: /api/sensors
//   GET            -> { catalog, rows (summary), readings (latest 300) }
//   GET ?id=...    -> { readings }  (ei row er shob reading, diagram er jonno)
//   POST           -> { location, sensor, value, humidity? }  (browser ba device (ESP32) theke reading pathao)
//   POST {action:'delete', ids:[...]} -> ekadhik row ek shathe muchhe fela
//   DELETE ?id=... -> summary row muchhe fela
// Storage: Vercel Redis (REDIS_URL). Na thakle memory (temporary).
const { createClient } = require('redis');

const P = 'oxytrack:';
const ROWS = P + 'sensor_rows', READS = P + 'sensor_readings', FLAG = P + 'sensor_seeded', OLD = P + 'sensors', DEVICE = P + 'device_control';

const CATALOG = [
  { id: 'MQ-135', label: 'MQ-135 (Experimental AQI Score)', unit: 'ADC' },
  { id: 'MQ-5', label: 'MQ-5 (LPG / Natural Gas Experimental IQI)', unit: 'ADC' },
  { id: 'MQ-7', label: 'MQ-7 (CO-sensitive Estimated PPM display)', unit: 'ADC' },
  { id: 'MQ-8', label: 'MQ-8 (Hydrogen-sensitive Estimated PPM display)', unit: 'ADC' },
  { id: 'MH-Z19B', label: 'MH-Z19B (NDIR CO₂)', unit: 'ppm' },
  { id: 'DHT11', label: 'DHT11 (Temperature & Humidity)', unit: '°C' },
];

// Status limits: [maxValue, status]. Value ei maan er moddhe hole oi status. Shob peri gele LAST.
const LIMITS = {
  'MH-Z19B': [[600, 'Good'], [1000, 'Normal'], [1500, 'Moderate'], [2000, 'Poor'], [5000, 'Very Poor']],
  'DHT11': [[18, 'Cool'], [26, 'Comfortable'], [32, 'Warm']],
};
const LAST = { 'MH-Z19B': 'Very Poor', 'DHT11': 'Hot' };

// MQ-135 ADC maps proportionally to an experimental 0..500 AQI-style score.
// This is NOT an official AQI calculation or calibrated pollutant measurement.
const MQ_SENSORS = new Set(['MQ-135', 'MQ-5', 'MQ-7', 'MQ-8']);
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const responsePercent = (adc) => clamp(Number(adc), 0, 1023) * 100 / 1023;
// These are experimental relative-response bands based on normalized ADC,
// not calibrated gas concentrations or verified environmental safety levels.
const mq5IqiScore = (adc) => 100 - clamp(Number(adc), 0, 1023) * (100 / 1023);
const mq7IqiScore = (adc) => 100 - clamp(Number(adc), 0, 1023) * (100 / 1023);
const responseStatus = (sensor, estimated) => {
  const p = Math.max(0, Number(estimated) || 0);
  if (sensor === 'MQ-135') return p <= 50 ? 'Good' : p <= 100 ? 'Moderate' : p <= 150 ? 'Caution' : p <= 200 ? 'Unhealthy' : p <= 300 ? 'Very Unhealthy' : 'Extremely Unhealthy';
  if (sensor === 'MQ-5' || sensor === 'MQ-7') return p >= 80 ? 'Good' : p >= 60 ? 'Moderate' : p >= 40 ? 'Poor' : p >= 20 ? 'Very Poor' : 'Critical';
  if (sensor === 'MQ-7') return p <= 9 ? 'Low' : p <= 35 ? 'Moderate' : p <= 100 ? 'High' : p <= 200 ? 'Very High' : 'Extremely High';
  if (sensor === 'MQ-8') return p <= 100 ? 'Low Response' : p <= 500 ? 'Moderate Response' : p <= 1000 ? 'High Response' : p <= 2000 ? 'Very High Response' : 'Extremely High Response';
  return 'Unknown';
};
const experimentalAqiScore = (value) => {
  const adc = Number(value);
  if (!Number.isFinite(adc)) return 0;
  return clamp(adc, 0, 1023) * (500 / 1023);
};
const estimatedPpm = (value) => {
  const adc = Number(value);
  if (!Number.isFinite(adc)) return 0;
  return clamp(adc, 0, 1023) * (3000 / 1023);
};
function displayReading(rd, range) {
  if (!rd) return rd;
  if (MQ_SENSORS.has(rd.sensor) && String(rd.unit).toUpperCase() === 'ADC') {
    const raw = Number(rd.value);
    const pct = responsePercent(raw);
    const mq135 = rd.sensor === 'MQ-135';
    const mq5 = rd.sensor === 'MQ-5';
    const mq7 = rd.sensor === 'MQ-7';
    const displayValue = mq135 ? experimentalAqiScore(raw) : mq5 ? mq5IqiScore(raw) : mq7 ? mq7IqiScore(raw) : estimatedPpm(raw);
    return { ...rd, value: displayValue,
      responsePercent: pct, status: responseStatus(rd.sensor, displayValue),
      unit: mq135 ? 'Experimental AQI Score' : (mq5 || mq7) ? 'Experimental IQI Score' : 'Estimated PPM' };
  }
  return rd;
}
function humidityStatus(value) {
  const h = Number(value);
  if (!Number.isFinite(h)) return null;
  if (h < 30) return 'Low';
  if (h <= 60) return 'Comfortable';
  if (h <= 70) return 'Moderate';
  return 'High';
}
function displayRow(row) {
  if (!row) return row;
  if (row.sensor === 'DHT11') row = { ...row, humidityStatus: humidityStatus(row.humidity) };
  if (MQ_SENSORS.has(row.sensor) && String(row.unit).toUpperCase() === 'ADC') {
    const convert = row.sensor === 'MQ-135' ? experimentalAqiScore : row.sensor === 'MQ-5' ? mq5IqiScore : row.sensor === 'MQ-7' ? mq7IqiScore : estimatedPpm;
    const min = row.min, max = row.max, avg = row.avg;
    const shownAvg = avg == null ? null : convert(avg);
    return { ...row,
      min: min == null ? null : convert(min),
      max: max == null ? null : convert(max),
      avg: shownAvg,
      unit: row.sensor === 'MQ-135' ? 'Experimental AQI Score' : (row.sensor === 'MQ-5' || row.sensor === 'MQ-7') ? 'Experimental IQI Score' : 'Estimated PPM',
      status: responseStatus(row.sensor, shownAvg ?? 0) };
  }
  return row;
}

// IQR outlier trimming, matching the reference project's summary method.
// Original readings remain stored; only summary/chart calculations are filtered.
function iqrFilter(readings) {
  const valid = readings.filter(rd => Number.isFinite(Number(rd.value)));
  const nums = valid.map(rd => Number(rd.value)).sort((a, b) => a - b);
  if (nums.length < 4) return valid;
  const q1 = nums[Math.floor(nums.length / 4)];
  const q3 = nums[Math.floor((nums.length * 3) / 4)];
  const iqr = q3 - q1;
  const low = q1 - 1.5 * iqr;
  const high = q3 + 1.5 * iqr;
  return valid.filter(rd => Number(rd.value) >= low && Number(rd.value) <= high);
}

const statusFor = (sensor, v, airBaseline) => {
  if (MQ_SENSORS.has(sensor)) {
    const shown = sensor === 'MQ-135' ? experimentalAqiScore(v) : sensor === 'MQ-5' ? mq5IqiScore(v) : sensor === 'MQ-7' ? mq7IqiScore(v) : estimatedPpm(v);
    return responseStatus(sensor, shown);
  }
  if (sensor === 'DHT11') return v < 18 ? 'Cool' : v <= 26 ? 'Comfortable' : v <= 32 ? 'Warm' : 'Hot';
  for (const [m, s] of (LIMITS[sensor] || [])) if (v <= m) return s;
  return LAST[sensor] || 'Unknown';
};

const keyOf = (loc, sensor) => String(loc).trim().toLowerCase() + '|' + sensor;
const num = (v) => (v === '' || v == null || !isFinite(Number(v)) ? null : Number(v));
const norm = (x) => ({
  id: keyOf(x.location, x.sensor), location: x.location, sensor: x.sensor, unit: x.unit || 'ppm',
  min: x.min ?? null, max: x.max ?? null, avg: x.avg ?? null, humidity: x.humidity ?? null,
  samples: x.samples || 0, hn: x.hn ?? (x.humidity != null ? x.samples || 0 : 0), status: x.status || '',
});

// [location, sensor, unit, min, max, avg, humidity, samples, status]
const RAW = [
  ['text-X', 'MH-Z19B', 'ppm', 620.00, 782.00, 662.53, null, 53, 'Good'],
  ['test-11', 'MQ-7', 'ppm', 0.06, 0.09, 0.07, null, 52, 'Safe'],
  ['Test-12', 'MQ-5', 'ppm', 1.20, 2.01, 1.55, null, 18, 'Safe'],
  ['test-13', 'MQ-8', 'ppm', 0.82, 1.42, 1.09, null, 90, 'Safe'],
  ['test16', 'DHT11', '°C', 31.80, 31.80, 31.80, 79.0, 2, 'Warm'],
  ['test17', 'DHT11', '°C', 31.80, 31.80, 31.80, 79.0, 6, 'Warm'],
  ['JULY 6 HALL(ROOM-514)', 'MH-Z19B', 'ppm', 576.00, 630.00, 610.42, null, 101, 'Good'],
  ['JULY 6 HALL(ROOM-514)', 'MQ-5', 'ppm', 20.31, 39.62, 30.90, null, 101, 'Safe'],
  ['JULY 6 HALL(ROOM-514_Eve.))', 'MQ-7', 'ppm', 0.45, 0.84, 0.56, null, 100, 'Safe'],
  ['JULY 6 HALL(ROOM-514_Eve.))', 'MQ-8', 'ppm', 4.92, 10.18, 7.01, null, 100, 'Safe'],
  ['JULY 6 HALL(ROOM-514_Eve.))', 'MQ-135', 'ppm', 241.49, 445.21, 335.04, null, 105, 'Unhealthy'],
  ['JULY 6 HALL(ROOM-514_Eve.))', 'DHT11', '°C', 30.80, 31.80, 31.33, 83.2, 107, 'Warm'],
  ['Tea stall', 'DHT11', '°C', 29.30, 29.80, 29.43, 95.7, 101, 'Warm'],
  ['Tea stall', 'MQ-135', 'ppm', 8.56, 24.52, 14.16, null, 106, 'Excellent'],
  ['Tea stall', 'MQ-5', 'ppm', 3.52, 16.97, 8.04, null, 54, 'Safe'],
  ['Tea stall', 'MQ-7', 'ppm', 0.24, 0.32, 0.28, null, 10, 'Safe'],
  ['Tea stall', 'MH-Z19B', 'ppm', 725.00, 826.00, 787.71, null, 24, 'Good'],
  ['july 6 hall', 'MH-Z19B', 'ppm', 600.00, 793.00, 660.34, null, 228, 'Good'],
];
const SEED = RAW.map((r) => norm({ location: r[0], sensor: r[1], unit: r[2], min: r[3], max: r[4], avg: r[5], humidity: r[6], samples: r[7], status: r[8] }));

let client = globalThis.__redis;
async function getRedis() {
  if (!process.env.REDIS_URL) return null;
  if (!client) {
    client = createClient({ url: process.env.REDIS_URL });
    client.on('error', (e) => console.error('Redis error', e.message));
    globalThis.__redis = client;
  }
  if (!client.isOpen) await client.connect();
  return client;
}

const mem = globalThis.__oxy || (globalThis.__oxy = { rows: null, reads: [], rowReads: {}, device: { enabled: false, sensor: 'MQ-8', location: 'Lab Room 2', name: 'OxyTrack', airBaseline: null, h2Baseline: null } });

async function store() {
  const r = await getRedis();
  if (!r) {
    if (!mem.rows) { mem.rows = {}; SEED.forEach((x) => (mem.rows[x.id] = { ...x })); }
    return {
      persistent: false,
      getDevice: async () => ({ airBaseline: null, h2Baseline: null, ...mem.device }),
      setDevice: async (v) => { mem.device = v; },
      rows: async () => Object.values(mem.rows),
      get: async (id) => mem.rows[id] || null,
      set: async (row) => { mem.rows[row.id] = row; },
      del: async (id) => { delete mem.rows[id]; delete mem.rowReads[id]; },
      push: async (rd, id) => {
        mem.reads.unshift(rd); mem.reads.length = Math.min(mem.reads.length, 1000);
        const l = mem.rowReads[id] || (mem.rowReads[id] = []);
        l.unshift(rd); l.length = Math.min(l.length, 2000);
      },
      reads: async () => mem.reads.slice(0, 300),
      readsFor: async (id) => (mem.rowReads[id] || []).slice(0, 500),
    };
  }
  if (!(await r.exists(FLAG))) {
    // prothombar: ager version er data (OLD) thakle seta nao, nahole SEED
    let rows = SEED;
    try { const old = await r.get(OLD); if (old) rows = JSON.parse(old); } catch (e) {}
    for (const x of rows) { const n = norm(x); await r.hSet(ROWS, n.id, JSON.stringify(n)); }
    await r.set(FLAG, '1');
  }
  return {
    persistent: true,
    getDevice: async () => { const v = await r.get(DEVICE); return v ? { airBaseline: null, h2Baseline: null, ...JSON.parse(v) } : { enabled: false, sensor: 'MQ-8', location: 'Lab Room 2', name: 'OxyTrack', airBaseline: null, h2Baseline: null }; },
    setDevice: async (v) => { await r.set(DEVICE, JSON.stringify(v)); },
    rows: async () => Object.values(await r.hGetAll(ROWS)).map((s) => JSON.parse(s)),
    get: async (id) => { const s = await r.hGet(ROWS, id); return s ? JSON.parse(s) : null; },
    set: async (row) => { await r.hSet(ROWS, row.id, JSON.stringify(row)); },
    del: async (id) => { await r.hDel(ROWS, id); await r.del(READS + ':' + id); },
    push: async (rd, id) => {
      const j = JSON.stringify(rd);
      await r.lPush(READS, j); await r.lTrim(READS, 0, 999);
      await r.lPush(READS + ':' + id, j); await r.lTrim(READS + ':' + id, 0, 1999);
    },
    reads: async () => (await r.lRange(READS, 0, 299)).map((s) => JSON.parse(s)),
    readsFor: async (id) => (await r.lRange(READS + ':' + id, 0, 499)).map((s) => JSON.parse(s)),
  };
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const s = await store();
    if (req.method === 'GET') {
      if (req.query && req.query.action === 'device-config') {
        const cfg = await s.getDevice();
        if (req.query.format === 'text') {
          res.setHeader('Content-Type', 'text/plain; charset=utf-8');
          return res.status(200).send([cfg.enabled ? '1' : '0', cfg.sensor || 'MQ-135', cfg.location, cfg.name].join(String.fromCharCode(10)));
        }
        return res.status(200).json(cfg);
      }
      const isPpmRecord = (x) => MQ_SENSORS.has(String(x && x.sensor || '')) && String(x && x.unit || '').trim().toLowerCase() === 'ppm';
      if (req.query && req.query.id) {
        const source = (await s.readsFor(String(req.query.id))).filter((rd) => !isPpmRecord(rd));
        const kept = iqrFilter(source);
        const values = kept.map(rd => Number(rd.value));
        const range = values.length ? { min: Math.min(...values), max: Math.max(...values) } : null;
        const readings = kept.map(rd => displayReading(rd, range));
        return res.status(200).json({ readings, sourceCount: source.length, filteredCount: source.length - readings.length });
      }
      const sourceRows = (await s.rows()).filter((row) => !isPpmRecord(row));
      const rows = [];
      const allowedTimes = new Set();
      for (const row of sourceRows) {
        const source = (await s.readsFor(row.id)).filter((rd) => !isPpmRecord(rd));
        if (!source.length) { rows.push(displayRow(row)); continue; }
        const kept = iqrFilter(source);
        kept.forEach(rd => allowedTimes.add(rd.t + '|' + row.id));
        const vals = kept.map(rd => Number(rd.value));
        const humidityVals = kept.map(rd => num(rd.humidity)).filter(v => v != null);
        const avg = vals.reduce((a,b) => a+b, 0) / vals.length;
        const range = { min: Math.min(...vals), max: Math.max(...vals) };
        const deviceCfg = row.sensor === 'MQ-135' ? await s.getDevice() : null;
        rows.push(displayRow({ ...row, min: range.min, max: range.max, avg,
          samples: kept.length,
          humidity: humidityVals.length ? humidityVals.reduce((a,b)=>a+b,0)/humidityVals.length : null,
          hn: humidityVals.length,
          status: statusFor(row.sensor, avg, deviceCfg && deviceCfg.airBaseline) }));
      }
      const alive = new Set(rows.map((x) => x.id));
      const allRecent = (await s.reads()).filter((rd) => alive.has(keyOf(rd.location, rd.sensor)) && !isPpmRecord(rd));
      const ranges = new Map();
      for (const row of sourceRows) {
        const source = (await s.readsFor(row.id)).filter(rd => !isPpmRecord(rd));
        const kept = iqrFilter(source);
        const vals = kept.map(rd => Number(rd.value));
        if (vals.length) ranges.set(row.id, { min: Math.min(...vals), max: Math.max(...vals) });
      }
      const readings = allRecent.filter(rd => allowedTimes.has(rd.t + '|' + keyOf(rd.location, rd.sensor))).map(rd => displayReading(rd, ranges.get(keyOf(rd.location, rd.sensor))));
      return res.status(200).json({ persistent: s.persistent, catalog: CATALOG, rows, readings });
    }
    if (req.method === 'POST') {
      const b = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body || {};
      if (b.action === 'set-air-baseline') {
        const baseline = num(b.value);
        if (baseline == null || baseline <= 0) return res.status(400).json({ error: 'Valid MQ-135 ADC baseline dite hobe' });
        const old = await s.getDevice();
        const next = { ...old, airBaseline: baseline };
        await s.setDevice(next);
        return res.status(200).json({ ok: true, airBaseline: baseline });
      }
      if (b.action === 'set-h2-baseline') {
        const baseline = num(b.value);
        if (baseline == null || baseline <= 0) return res.status(400).json({ error: 'Valid MQ-8 ADC reference dite hobe' });
        const old = await s.getDevice();
        const next = { ...old, h2Baseline: baseline };
        await s.setDevice(next);
        return res.status(200).json({ ok: true, h2Baseline: baseline });
      }
      if (b.action === 'device-control') {
        const old = await s.getDevice();
        const next = {
          enabled: typeof b.enabled === 'boolean' ? b.enabled : old.enabled,
          sensor: CATALOG.some(c => c.id === String(b.sensor ?? old.sensor ?? 'MQ-135')) ? String(b.sensor ?? old.sensor ?? 'MQ-135') : (old.sensor || 'MQ-135'),
          location: String(b.location ?? old.location).trim().slice(0, 80) || old.location,
          name: String(b.name ?? old.name).trim().slice(0, 40) || old.name,
        };
        await s.setDevice(next);
        return res.status(200).json({ ok: true, device: next });
      }
      if (b.action === 'delete') {
        const ids = (Array.isArray(b.ids) ? b.ids : []).map(String).slice(0, 2000);
        for (const id of ids) await s.del(id);
        return res.status(200).json({ ok: true, deleted: ids.length });
      }
      // Enforce the ESP8266 stop switch on the server too, so an old firmware cannot keep uploading.
      if (CATALOG.some(c => c.id === String(b.sensor || '').trim())) {
        const deviceCfg = await s.getDevice();
        if (deviceCfg.enabled === false) {
          return res.status(423).json({ error: 'ESP8266 device is stopped. Press Start device on the website.' });
        }
      }
      const location = String(b.location || '').trim().slice(0, 80);
      const sensor = String(b.sensor || '').trim();
      const cat = CATALOG.find((c) => c.id === sensor);
      const value = num(b.value);
      if (!location) return res.status(400).json({ error: 'Location dite hobe' });
      if (!cat) return res.status(400).json({ error: 'Sensor ta chena jay nai' });
      if (value == null) return res.status(400).json({ error: 'Reading value dite hobe' });
      const hum = sensor === 'DHT11' ? num(b.humidity) : null;
      const submittedDeviceName = String(b.deviceName || '').trim().slice(0, 40);
      // Older firmware/config may still send the default MQ-135 label after
      // the user switches sensors. Replace only that stale default; preserve
      // any intentional custom device name.
      const deviceName = submittedDeviceName === 'MQ-135' && sensor !== 'MQ-135'
        ? sensor
        : submittedDeviceName;

      const id = keyOf(location, sensor);
      const old = await s.get(id);
      let row;
      if (!old) {
        row = { id, location, sensor, deviceName, unit: cat.unit, min: value, max: value, avg: value, humidity: hum, samples: 1, hn: hum != null ? 1 : 0, status: '' };
      } else {
        const n = old.samples || 0;
        row = { ...old, deviceName: deviceName || old.deviceName || '', min: Math.min(old.min ?? value, value), max: Math.max(old.max ?? value, value), avg: ((old.avg ?? value) * n + value) / (n + 1), samples: n + 1 };
        if (hum != null) {
          const hn = old.hn || 0;
          row.humidity = ((old.humidity || 0) * hn + hum) / (hn + 1);
          row.hn = hn + 1;
        }
      }
      const deviceCfg = sensor === 'MQ-135' ? await s.getDevice() : null;
      row.status = statusFor(sensor, row.avg, deviceCfg && deviceCfg.airBaseline);
      await s.set(row);
      const reading = { t: new Date().toISOString(), location: row.location, sensor, deviceName: deviceName || row.deviceName || '', unit: cat.unit, value, humidity: hum, status: statusFor(sensor, value, deviceCfg && deviceCfg.airBaseline) };
      await s.push(reading, id);
      return res.status(201).json({ row: displayRow(row), reading: displayReading(reading, { min: row.min, max: row.max }) });
    }
    if (req.method === 'DELETE') {
      await s.del((req.query && req.query.id) || '');
      return res.status(200).json({ ok: true });
    }
    res.setHeader('Allow', 'GET, POST, DELETE');
    return res.status(405).json({ error: 'Method not allowed' });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
};

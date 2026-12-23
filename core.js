// Tacca - logica pura: protocollo Bluetooth, tempi e calcoli. Nessuna dipendenza dalla pagina.
(function (root) {
  const BLE = {
    service: '7e4e1701-1ea6-40c9-9dcc-13d34ffead57',
    data: '7e4e1702-1ea6-40c9-9dcc-13d34ffead57',
    control: '7e4e1703-1ea6-40c9-9dcc-13d34ffead57',
    TARE: 100, START: 101
  };

  // Pacchetto: [tipo, lunghezza, (float32 kg, uint32 microsecondi) x n], little endian. Tipo 1 = peso.
  function parsePacket(dv) {
    const out = [];
    if (dv.byteLength < 2 || dv.getUint8(0) !== 1) return out;
    const end = Math.min(dv.byteLength, 2 + dv.getUint8(1));
    for (let i = 2; i + 8 <= end; i += 8) {
      const kg = dv.getFloat32(i, true);
      if (Number.isFinite(kg)) out.push({ kg, us: dv.getUint32(i + 4, true) });
    }
    return out;
  }

  // Il contatore di MicroPython si ribalta modulo 2^30 microsecondi: qui diventa un tempo continuo in secondi.
  // Se il salto non e' plausibile (riavvio della misura, dato spurio) si usa l'ora di arrivo.
  class Clock {
    constructor() { this.last = null; this.t = 0; this.at = 0; }
    next(us, nowMs) {
      if (this.last !== null) {
        let d = ((us - this.last) & 0x3fffffff) / 1e6;
        if (d > 2) d = Math.min(Math.max((nowMs - this.at) / 1000, 0.001), 60);
        this.t += d;
      }
      this.last = us; this.at = nowMs;
      return this.t;
    }
  }

  function at(s, t) { // interpolazione lineare
    if (!s.length) return 0;
    if (t <= s[0][0]) return s[0][1];
    for (let i = 1; i < s.length; i++) if (s[i][0] >= t) {
      const [a, x] = s[i - 1], [b, y] = s[i];
      return b === a ? y : x + (y - x) * (t - a) / (b - a);
    }
    return s[s.length - 1][1];
  }

  function integral(s) {
    let a = 0;
    for (let i = 1; i < s.length; i++) a += (s[i][1] + s[i - 1][1]) / 2 * (s[i][0] - s[i - 1][0]);
    return a;
  }

  function bestMean(s, win) { // miglior media su una finestra di "win" secondi
    const n = s.length;
    if (n < 2 || s[n - 1][0] - s[0][0] < win) return null;
    const c = [0];
    for (let i = 1; i < n; i++) c[i] = c[i - 1] + (s[i][1] + s[i - 1][1]) / 2 * (s[i][0] - s[i - 1][0]);
    let best = -Infinity, j = 0;
    for (let i = 0; i < n; i++) {
      const end = s[i][0] + win;
      if (end > s[n - 1][0] + 1e-9) break;
      while (j < n - 1 && s[j][0] < end) j++;
      const p = s[j - 1], q = s[j], dt = end - p[0];
      const y = p[1] + (q[1] - p[1]) * (q[0] === p[0] ? 0 : dt / (q[0] - p[0]));
      best = Math.max(best, (c[j - 1] + (p[1] + y) / 2 * dt - c[i]) / win);
    }
    return best;
  }

  // Analisi di una tirata. Campioni: [[secondi, kg], ...]
  function analyse(s) {
    if (s.length < 2) return null;
    let ip = 0;
    for (let i = 1; i < s.length; i++) if (s[i][1] > s[ip][1]) ip = i;
    const peak = s[ip][1];
    const cross = level => { // ultimo attraversamento in salita prima del picco
      for (let i = ip; i > 0; i--) if (s[i - 1][1] < level && s[i][1] >= level)
        return s[i - 1][0] + (s[i][0] - s[i - 1][0]) * (level - s[i - 1][1]) / (s[i][1] - s[i - 1][1]);
      return null;
    };
    const t0 = cross(1), t20 = cross(peak * 0.2), t80 = cross(peak * 0.8);
    const span = s[s.length - 1][0] - s[0][0];
    const on = s.filter(p => p[1] >= Math.max(1, peak / 2));
    return {
      peak, tPeak: s[ip][0] - s[0][0],
      hz: span > 0 ? (s.length - 1) / span : 0,
      rfd: peak > 3 && t20 !== null && t80 !== null && t80 > t20 ? 0.6 * peak / (t80 - t20) : null,
      rfd200: peak > 3 && t0 !== null && s[s.length - 1][0] >= t0 + 0.2 ? (at(s, t0 + 0.2) - at(s, t0)) / 0.2 : null,
      mean7: bestMean(s, 7),
      mean: on.length ? on.reduce((a, p) => a + p[1], 0) / on.length : 0
    };
  }

  const lsi = (a, b) => a > 0 && b > 0 ? 100 * Math.min(a, b) / Math.max(a, b) : null;

  // Una ripetizione: media dei campioni sopra meta' del picco (esclude salita e rilascio)
  function rep(s) {
    if (s.length < 2) return { peak: 0, mean: 0, time: 0, imp: 0 };
    let peak = 0;
    for (const p of s) peak = Math.max(peak, p[1]);
    if (peak < 1) return { peak, mean: 0, time: 0, imp: 0 };
    let time = 0, imp = 0;
    for (let i = 1; i < s.length; i++) {
      const m = (s[i][1] + s[i - 1][1]) / 2, d = s[i][0] - s[i - 1][0];
      if (m >= peak / 2) { time += d; imp += m * d; }
    }
    return { peak, mean: time ? imp / time : 0, time, imp };
  }

  // Forza critica: media delle ultime 3 ripetizioni; W' = impulso sopra la forza critica (kg s)
  function critical(reps, planned) {
    if (reps.length < planned || reps.length < 3) return null;
    const cf = reps.slice(-3).reduce((a, r) => a + r.mean, 0) / 3;
    if (!(cf > 0)) return null;
    return { cf, w: reps.reduce((a, r) => a + Math.max(0, r.imp - cf * r.time), 0) };
  }

  function phases(c) {
    const p = [{ k: 'prep', dur: c.prep }];
    for (let s = 1; s <= c.sets; s++) {
      for (let r = 1; r <= c.reps; r++) {
        p.push({ k: 'work', dur: c.work, rep: r, set: s });
        if (r < c.reps && c.rest > 0) p.push({ k: 'rest', dur: c.rest, rep: r, set: s });
      }
      if (s < c.sets && c.setRest > 0) p.push({ k: 'setrest', dur: c.setRest, set: s });
    }
    let t = 0;
    for (const x of p) { x.t0 = t; t += x.dur; x.t1 = t; }
    return p;
  }

  function thin(s, hz) { // riduce i campioni per l'archivio
    const o = []; let n = -Infinity;
    for (const p of s) if (p[0] >= n) { o.push(p); n = p[0] + 1 / hz - 1e-6; }
    return o;
  }

  const api = { BLE, parsePacket, Clock, at, integral, bestMean, analyse, lsi, rep, critical, phases, thin };
  if (typeof module !== 'undefined') module.exports = api; else root.Core = api;
})(this);

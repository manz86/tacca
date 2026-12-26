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
    constructor() { this.last = null; this.t = 0; this.at = 0; this.jumps = 0; }
    next(us, nowMs) {
      if (this.last !== null) {
        let d = ((us - this.last) & 0x3fffffff) / 1e6;
        if (d > 2) { this.jumps++; d = Math.min(Math.max((nowMs - this.at) / 1000, 0.001), 60); }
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

  // ---------- sedute ----------
  const num = (v, lo, hi, d) => { v = Number(v); return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d; };
  const pickOf = (v, l) => l.includes(v) ? v : l[0];
  const txt = (v, d) => (typeof v === 'string' ? v.trim().slice(0, 40) : '') || d;

  // Rende sempre valido un blocco, anche se arriva da un backup modificato
  function normBlock(b) {
    b = b && typeof b === 'object' ? b : {};
    const o = {
      grip: txt(b.grip, 'Tacca 20 mm'),
      hands: pickOf(b.hands, ['AR', 'AS', 'L', 'R', 'B']),       // AR = alternate a ogni ripetizione, AS = a ogni serie
      first: pickOf(b.first, ['L', 'R']),
      work: num(b.work, 1, 300, 7), rec: num(b.rec, 0, 1200, 60),
      delay: b.delay === null || b.delay === undefined || b.delay === '' ? null : num(b.delay, 0, 1200, null),
      reps: Math.round(num(b.reps, 1, 30, 4)), sets: Math.round(num(b.sets, 1, 20, 3)),
      setRest: num(b.setRest, 0, 1800, 180), after: num(b.after, 0, 1800, 180),
      base: pickOf(b.base, ['mean', 'peak', 'man', 'bw', 'kg', 'max']), n: num(b.n, 1, 60, 7),
      man: { L: num(b.man?.L, 0, 300, 0), R: num(b.man?.R, 0, 300, 0), B: num(b.man?.B, 0, 300, 0) },
      mode: pickOf(b.mode, ['same', 'range', 'step', 'each']), lo: num(b.lo, 0, 300, 75), hi: num(b.hi, 0, 300, 85), load: num(b.load, 0, 300, 80), step: num(b.step, -50, 50, 5),
      tol: num(b.tol, 1, 50, 5)
    };
    if (o.lo > o.hi) [o.lo, o.hi] = [o.hi, o.lo];
    o.hi = Math.max(o.hi, o.lo + 0.5);
    const l = Array.isArray(b.loads) ? b.loads : [];
    o.loads = Array.from({ length: o.reps }, (_, i) => num(l[i], 0, 300, i ? num(l[l.length - 1], 0, 300, o.load) : o.load));
    return o;
  }
  function normSession(x) {
    x = x && typeof x === 'object' ? x : {};
    const b = (Array.isArray(x.blocks) ? x.blocks : []).slice(0, 30).map(normBlock);
    return { id: num(x.id, 0, 1e15, 0), name: txt(x.name, 'Seduta'), notice: num(x.notice, 0, 120, 10), count: Math.round(num(x.count, 0, 10, 5)), blocks: b.length ? b : [normBlock({})] };
  }
  const handsOf = b => b.hands === 'AR' || b.hands === 'AS' ? [b.first, b.first === 'L' ? 'R' : 'L'] : [b.hands];
  const loadAt = (b, i) => Math.max(0, b.mode === 'range' ? (b.lo + b.hi) / 2 : b.mode === 'each' ? b.loads[i] : b.mode === 'step' ? b.load + b.step * i : b.load);

  // Pause fra le tirate. Con mani alternate: prima mano, ritardo, altra mano, attesa.
  // Il ciclo dura sempre lavoro + recupero, quindi entrambe le mani recuperano "rec" secondi.
  function pauses(b) {
    if (b.hands !== 'AR') return { a: b.rec, z: b.rec, rec: b.rec, ok: true };
    const free = b.rec - b.work;
    if (free < 0) return { a: 0, z: 0, rec: b.work, ok: false, why: 'rec' };
    if (b.delay === null) return { a: free / 2, z: free / 2, rec: b.rec, ok: true };
    if (b.delay > free) return { a: free, z: 0, rec: b.rec, ok: false, why: 'delay', max: free };
    return { a: b.delay, z: free - b.delay, rec: b.rec, ok: true };
  }

  // target(blocco, mano, indice ripetizione) -> kg, 0 = al massimo. Ripetizioni e serie sono per mano.
  function buildSession(x, target, prep) {
    const items = [{ k: 'prep', dur: prep }];
    x.blocks.forEach((b, bi) => {
      const H = handsOf(b), P = pauses(b);
      const pull = (set, r, h) => {
        const t = target(b, h, r), rng = b.mode === 'range' && t > 0, u = rng ? t / loadAt(b, r) : 0; // u = kg per ogni unita' di carico
        items.push({ k: 'work', dur: b.work, block: bi, set, rep: r + 1, hand: h, grip: b.grip, target: t, rng, lo: rng ? b.lo * u : t * (1 - b.tol / 100), hi: rng ? b.hi * u : t * (1 + b.tol / 100), reps: b.reps, sets: b.sets });
      };
      const wait = (k, d) => { if (d > 0) items.push({ k, dur: d, block: bi }); };
      for (let set = 1; set <= b.sets; set++) {
        if (b.hands === 'AR') for (let r = 0; r < b.reps; r++) {
          pull(set, r, H[0]); wait('rest', P.a); pull(set, r, H[1]);
          if (r < b.reps - 1) wait('rest', P.z);
        } else H.forEach((h, hi) => {
          for (let r = 0; r < b.reps; r++) { pull(set, r, h); if (r < b.reps - 1) wait('rest', P.a); }
          if (hi < H.length - 1) wait('setrest', b.setRest);
        });
        if (set < b.sets) wait('setrest', b.setRest);
      }
      if (bi < x.blocks.length - 1) wait('blockrest', b.after);
    });
    return items;
  }
  const total = items => items.reduce((a, x) => a + x.dur, 0);

  // Percentuale di tempo dentro la fascia, dopo il primo secondo di salita
  function inBand(s, lo, hi) {
    if (!hi || s.length < 3) return null;
    const w = s.filter(p => p[0] >= s[0][0] + 1);
    return w.length ? 100 * w.filter(p => p[1] >= lo && p[1] <= hi).length / w.length : null;
  }

  // Media (pesata sul tempo) e picco di un gruppo di tirate
  function overall(l) {
    const t = l.reduce((a, r) => a + r.time, 0);
    return { n: l.length, mean: t ? l.reduce((a, r) => a + r.imp, 0) / t : null, peak: l.length ? Math.max(...l.map(r => r.peak)) : null };
  }

  function thin(s, hz) { // riduce i campioni per l'archivio
    const o = []; let n = -Infinity;
    for (const p of s) if (p[0] >= n) { o.push(p); n = p[0] + 1 / hz - 1e-6; }
    return o;
  }

  // Solo la parte in cui si tira: dal primo all'ultimo campione sopra soglia (1 kg, o 5% del picco se e' di piu')
  function pullOnly(s) {
    let pk = 0; for (const p of s) pk = Math.max(pk, p[1]);
    const th = Math.max(1, pk * 0.05); let i = 0, j = s.length - 1;
    while (i <= j && s[i][1] < th) i++; while (j >= i && s[j][1] < th) j--;
    return s.slice(i, j + 1).map(p => [p[0] - s[i][0], p[1]]);
  }

  // Archivio ZIP senza compressione: files = [[nome, testo], ...]
  const crcT = Array.from({ length: 256 }, (_, n) => { for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1; return n >>> 0; });
  function zip(files, date) {
    const enc = new TextEncoder(), out = [], dir = []; let pos = 0;
    const tm = date.getHours() << 11 | date.getMinutes() << 5 | date.getSeconds() >> 1, dt = (date.getFullYear() - 1980) << 9 | (date.getMonth() + 1) << 5 | date.getDate();
    const rec = (n, f) => { const b = new Uint8Array(n), v = new DataView(b.buffer); f(v); return b; };
    for (const [name, text] of files) {
      const nm = enc.encode(name), d = enc.encode(text); let c = 0xffffffff;
      for (const x of d) c = crcT[(c ^ x) & 255] ^ (c >>> 8); c = (c ^ 0xffffffff) >>> 0;
      const common = (v, o) => { v.setUint16(o, 20, true); v.setUint16(o + 2, 0x800, true); v.setUint16(o + 6, tm, true); v.setUint16(o + 8, dt, true); v.setUint32(o + 10, c, true); v.setUint32(o + 14, d.length, true); v.setUint32(o + 18, d.length, true); v.setUint16(o + 22, nm.length, true); };
      out.push(rec(30, v => { v.setUint32(0, 0x04034b50, true); common(v, 4); }), nm, d);
      const at = pos; dir.push(rec(46, v => { v.setUint32(0, 0x02014b50, true); v.setUint16(4, 20, true); common(v, 6); v.setUint32(42, at, true); }), nm);
      pos += 30 + nm.length + d.length;
    }
    const len = dir.reduce((a, x) => a + x.length, 0);
    const all = [...out, ...dir, rec(22, v => { v.setUint32(0, 0x06054b50, true); v.setUint16(8, files.length, true); v.setUint16(10, files.length, true); v.setUint32(12, len, true); v.setUint32(16, pos, true); })];
    const r = new Uint8Array(all.reduce((a, x) => a + x.length, 0)); let i = 0; for (const x of all) { r.set(x, i); i += x.length; }
    return r;
  }

  const api = { BLE, parsePacket, Clock, at, integral, bestMean, analyse, lsi, rep, critical, phases, thin, normBlock, normSession, handsOf, loadAt, pauses, buildSession, total, inBand, pullOnly, zip, overall };
  if (typeof module !== 'undefined') module.exports = api; else root.Core = api;
})(this);

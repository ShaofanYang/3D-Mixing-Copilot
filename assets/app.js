/* 3D-Copilot demo page: synced A/B players, waveform seek bars, the 7.1.4
   channel-activity viewer and the download tables.
   Reads window.DEMO_DATA from assets/data.js (written by tools/build_site.py). */
(() => {
  'use strict';

  const D = window.DEMO_DATA;

  // ------------------------------------------------------------------ utils
  const $ = (sel, root = document) => root.querySelector(sel);
  const el = (tag, attrs = {}, ...kids) => {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v == null || v === false) continue;
      if (k === 'class') n.className = v;
      else if (k === 'text') n.textContent = v;
      else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
      else n.setAttribute(k, v === true ? '' : v);
    }
    for (const k of kids) if (k != null) n.append(k);
    return n;
  };
  const svg = (tag, attrs = {}) => {
    const n = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
    return n;
  };
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const MINUS = '−';
  const signed = (v, digits = 0) => {
    const s = Math.abs(v).toFixed(digits);
    return (v > 0 ? '+' : v < 0 ? MINUS : '') + s;
  };
  const dbText = (v) => (v == null ? 'silent' : `${signed(v, 1)} dBFS`);
  const fmtTime = (s) => {
    s = Math.max(0, Math.floor(s || 0));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  };
  const fmtBytes = (b) => (b >= 1e9 ? `${(b / 1e9).toFixed(2)} GB` : `${Math.round(b / 1e6)} MB`);
  const bytes = (b64) => {
    const bin = atob(b64);
    const a = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) a[i] = bin.charCodeAt(i);
    return a;
  };
  const cssVar = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  const isDark = () => getComputedStyle(document.documentElement).colorScheme === 'dark';
  const releaseUrl = (name) => D.release.download + encodeURIComponent(name);
  const ICON = {
    play: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M7 4.8v14.4c0 .8.9 1.3 1.6.8l11-7.2a1 1 0 0 0 0-1.6l-11-7.2C7.9 3.5 7 4 7 4.8z"/></svg>',
    pause: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="6" y="4.5" width="4" height="15" rx="1.2" fill="currentColor"/><rect x="14" y="4.5" width="4" height="15" rx="1.2" fill="currentColor"/></svg>',
  };

  // Sequential ramp (one hue, light -> dark) for channel level. In dark mode the
  // anchor flips: quiet recedes into the dark surface, loud is light.
  const RAMP = ['#cde2fb', '#b7d3f6', '#9ec5f4', '#86b6ef', '#6da7ec', '#5598e7', '#3987e5',
                '#2a78d6', '#256abf', '#1c5cab', '#184f95', '#104281', '#0d366b'];
  const DB_LO = -60;
  const DB_HI = -12;
  let LUT = null;
  const buildLut = () => {
    const stops = (isDark() ? RAMP.slice().reverse() : RAMP)
      .map((h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16)));
    LUT = new Uint8ClampedArray(256 * 3);
    for (let i = 0; i < 256; i++) {
      const t = (i / 255) * (stops.length - 1);
      const k = Math.min(Math.floor(t), stops.length - 2);
      const f = t - k;
      for (let c = 0; c < 3; c++) LUT[i * 3 + c] = stops[k][c] + (stops[k + 1][c] - stops[k][c]) * f;
    }
  };
  const lutIndex = (v) => Math.round(clamp((v - DB_LO) / (DB_HI - DB_LO), 0, 1) * 255) * 3;
  const levelColor = (v) => {
    const i = lutIndex(v);
    return `rgb(${LUT[i]},${LUT[i + 1]},${LUT[i + 2]})`;
  };

  // --------------------------------------------------------------- players
  const players = [];
  let lastActive = null;
  const subscribers = new Set();          // called on every state change and frame
  const notify = (p, kind) => subscribers.forEach((fn) => fn(p, kind));

  // Drawing follows animation frames; the A/B lock runs on a timer, so it keeps
  // working when the page is not being drawn (background tab, hidden window).
  let ticking = false;
  let syncTimer = null;
  const loop = () => {
    let any = false;
    for (const p of players) if (p.playing) { p.tick(); any = true; }
    ticking = any;
    if (any) requestAnimationFrame(loop);
  };
  const syncAll = () => {
    const now = performance.now();
    let any = false;
    for (const p of players) if (p.playing) { p.sync(now); any = true; }
    if (!any) { clearInterval(syncTimer); syncTimer = null; }
  };
  const startTicker = () => {
    if (!ticking) { ticking = true; requestAnimationFrame(loop); }
    if (!syncTimer) syncTimer = setInterval(syncAll, 50);
  };

  /** Two <audio> elements per song play in lockstep; the inactive one is muted,
      so switching versions keeps the playback position without re-buffering. */
  class SongPlayer {
    constructor(song, index) {
      this.song = song;
      this.index = index;
      this.version = 'stereo';
      this.playing = false;
      this.busy = false;
      this.failed = false;
      this.duration = song.duration;
      this.pos = 0;
      this.audio = {};
      for (const v of ['stereo', 'binaural']) {
        const a = new Audio();
        a.preload = 'none';
        a.src = song.web[v].src;
        a.muted = v !== this.version;
        a.addEventListener('ended', () => { if (a === this.audible) this.finish(); });
        a.addEventListener('waiting', () => { if (a === this.audible) this.setBusy(true); });
        a.addEventListener('playing', () => { if (a === this.audible) this.setBusy(false); });
        a.addEventListener('error', () => { this.failed = true; this.pause(); notify(this, 'error'); });
        a.addEventListener('loadedmetadata', () => {
          if (a.wantTime != null) { a.currentTime = a.wantTime; a.wantTime = null; }
        });
        this.audio[v] = a;
      }
    }

    get audible() { return this.audio[this.version]; }
    get silent() { return this.audio[this.version === 'stereo' ? 'binaural' : 'stereo']; }
    get time() { return this.playing ? this.audible.currentTime : this.pos; }

    setTime(a, t) {
      if (a.readyState >= 1) a.currentTime = t;
      else a.wantTime = t;
    }

    setBusy(b) {
      if (this.busy !== b) { this.busy = b; notify(this, 'state'); }
    }

    async play() {
      for (const p of players) if (p !== this && p.playing) p.pause();
      lastActive = this;
      for (const a of Object.values(this.audio)) {
        if (Math.abs(a.currentTime - this.pos) > 0.05) this.setTime(a, this.pos);
      }
      this.audible.muted = false;
      this.silent.muted = true;
      for (const a of Object.values(this.audio)) a.playbackRate = 1;
      this.playing = true;
      this.setBusy(this.audible.readyState < 3);
      notify(this, 'state');
      startTicker();
      try {
        await Promise.all([this.audible.play(), this.silent.play()]);
      } catch (err) {
        if (err && err.name !== 'AbortError') {
          this.pause();
          console.warn('playback failed:', err);
        }
      }
    }

    pause() {
      if (this.playing) this.pos = this.audible.currentTime;
      for (const a of Object.values(this.audio)) { a.pause(); a.playbackRate = 1; }
      this.playing = false;
      this.setBusy(false);
      notify(this, 'state');
    }

    toggle() { if (this.playing) this.pause(); else this.play(); }

    setVersion(v) {
      if (v === this.version) return;
      lastActive = this;
      const from = this.audible;
      const to = this.audio[v];
      const t = this.playing ? from.currentTime : this.pos;
      to.playbackRate = 1;
      if (Math.abs(to.currentTime - t) > 0.08) this.setTime(to, t);
      to.muted = false;
      from.muted = true;
      this.version = v;
      if (this.playing && to.paused) to.play().catch(() => {});
      notify(this, 'state');
    }

    seek(t) {
      t = clamp(t, 0, Math.max(0, this.duration - 0.05));
      this.pos = t;
      for (const a of Object.values(this.audio)) this.setTime(a, t);
      notify(this, 'time');
    }

    finish() {
      this.pause();
      this.seek(0);
    }

    /** Per animation frame: follow the audible element and redraw. */
    tick() {
      this.pos = this.audible.currentTime;
      notify(this, 'time');
    }

    /** Keep the muted twin locked to the audible one. It cannot be heard, so its
        playback rate is nudged (within ±10 %) until the two agree to a few ms;
        only an offset beyond 0.25 s is fixed with a seek. Runs on a timer, so it
        keeps working when the page is not being drawn; the correction horizon
        grows with the timer interval, which keeps throttled (1 Hz) timers stable. */
    sync(now) {
      const a = this.audible;
      const s = this.silent;
      const dt = this.lastSync ? (now - this.lastSync) / 1000 : 0.05;
      this.lastSync = now;
      if (s.seeking || s.readyState < 2 || a.paused) return;
      if (s.paused) s.play().catch(() => {});
      const drift = s.currentTime - a.currentTime;
      if (Math.abs(drift) > 0.25) {
        if (now - (this.lastFix || 0) > 500) {
          s.currentTime = a.currentTime;
          s.playbackRate = 1;
          this.lastFix = now;
        }
        return;
      }
      const rate = Math.abs(drift) < 0.004 ? 1 : clamp(1 - drift / Math.max(0.5, 2 * dt), 0.9, 1.1);
      if (Math.abs(s.playbackRate - rate) > 0.002) s.playbackRate = rate;
    }
  }

  // Keys 1 / 2 switch the version of the song that is playing (or was last used).
  document.addEventListener('keydown', (e) => {
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    const t = e.target;
    if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
    if (e.key !== '1' && e.key !== '2') return;
    const p = players.find((q) => q.playing) || lastActive;
    if (!p) return;
    p.setVersion(e.key === '1' ? 'stereo' : 'binaural');
    e.preventDefault();
  });

  // --------------------------------------------------------------- waveform
  /** Waveform overview that doubles as the seek bar. */
  class Wave {
    constructor(host, song, player) {
      this.host = host;
      this.player = player;
      this.data = {};
      for (const v of ['stereo', 'binaural']) {
        this.data[v] = { peak: bytes(song.wave[v].peak), rms: bytes(song.wave[v].rms) };
      }
      this.canvas = el('canvas', { 'aria-hidden': 'true' });
      this.tip = el('span', { class: 'hover-time', hidden: true });
      host.append(this.canvas, this.tip);
      this.layers = null;

      const timeAt = (ev) => {
        const r = this.canvas.getBoundingClientRect();
        return clamp((ev.clientX - r.left) / r.width, 0, 1) * player.duration;
      };
      let dragging = false;
      host.addEventListener('pointerdown', (ev) => {
        dragging = true;
        host.setPointerCapture(ev.pointerId);
        player.seek(timeAt(ev));
      });
      host.addEventListener('pointermove', (ev) => {
        const t = timeAt(ev);
        if (dragging) player.seek(t);
        const r = this.canvas.getBoundingClientRect();
        this.tip.hidden = false;
        this.tip.style.left = `${clamp(ev.clientX - r.left, 18, r.width - 18)}px`;
        this.tip.textContent = fmtTime(t);
      });
      const end = () => { dragging = false; };
      host.addEventListener('pointerup', end);
      host.addEventListener('pointercancel', end);
      host.addEventListener('pointerleave', () => { this.tip.hidden = true; });
      host.addEventListener('keydown', (ev) => {
        const step = { ArrowLeft: -5, ArrowRight: 5, PageDown: -30, PageUp: 30 }[ev.key];
        if (step) player.seek(player.time + step);
        else if (ev.key === 'Home') player.seek(0);
        else if (ev.key === 'End') player.seek(player.duration);
        else return;
        ev.preventDefault();
      });
      new ResizeObserver(() => { this.layers = null; this.draw(); }).observe(host);
    }

    /** Pre-render the idle and the played colouring once per size/version/theme. */
    render() {
      const dpr = window.devicePixelRatio || 1;
      const w = Math.max(1, Math.round(this.canvas.clientWidth * dpr));
      const h = Math.max(1, Math.round(this.canvas.clientHeight * dpr));
      const { peak, rms } = this.data[this.player.version];
      const bar = Math.max(1, Math.round(2 * dpr));
      const gap = Math.max(1, Math.round(1 * dpr));
      const n = Math.floor(w / (bar + gap));
      const mk = (color) => {
        const c = document.createElement('canvas');
        c.width = w;
        c.height = h;
        const g = c.getContext('2d');
        g.fillStyle = color;
        for (let i = 0; i < n; i++) {
          const a = Math.floor((i / n) * peak.length);
          const b = Math.max(a + 1, Math.floor(((i + 1) / n) * peak.length));
          let pk = 0;
          let rs = 0;
          for (let j = a; j < b; j++) { pk = Math.max(pk, peak[j]); rs += rms[j]; }
          rs /= b - a;
          const x = i * (bar + gap);
          const hp = Math.max(dpr, (pk / 255) * h * 0.96);
          const hr = Math.max(dpr, (rs / 255) * h * 0.96);
          g.globalAlpha = 0.38;
          g.fillRect(x, (h - hp) / 2, bar, hp);
          g.globalAlpha = 1;
          g.fillRect(x, (h - hr) / 2, bar, hr);
        }
        return c;
      };
      this.layers = { w, h, dpr, version: this.player.version,
                      idle: mk(cssVar('--wave-idle')), played: mk(cssVar('--accent-fill')),
                      head: cssVar('--ink') };
      this.canvas.width = w;
      this.canvas.height = h;
    }

    draw() {
      if (!this.canvas.clientWidth) return;
      if (!this.layers || this.layers.version !== this.player.version) this.render();
      const { w, h, dpr, idle, played, head } = this.layers;
      const g = this.canvas.getContext('2d');
      const x = Math.round((this.player.time / this.player.duration) * w);
      g.clearRect(0, 0, w, h);
      g.drawImage(idle, 0, 0);
      if (x > 0) g.drawImage(played, 0, 0, x, h, 0, 0, x, h);
      g.fillStyle = head;
      g.fillRect(Math.min(x, w - dpr), 0, Math.max(1, Math.round(dpr)), h);
    }
  }

  // ------------------------------------------------------------- plan table
  const sgn = (v, d = 1) => (v > 0 ? '+' : v < 0 ? MINUS : '') + String(+Math.abs(v).toFixed(d));
  const SECTION_ORDER = ['intro', 'verse', 'pre-chorus', 'chorus', 'bridge', 'outro'];
  const MOVING = new Set(['orbit', 'arc', 'pingpong', 'helix', 'sweep', 'breathe', 'flyby', 'drift']);
  // Reason codes the validator appends to _repairs (spatial_planning/validator.py).
  const REPAIRS = {
    upper_energy_cap: 'Upper-layer share above the cap (0.35): the record moved back to the listener plane.',
    traj_separation: 'Motion reduced so that simultaneously active objects stay at least 25° apart.',
    reseed_greedy_maxmin: 'Colliding anchors re-seeded onto maximally separated lattice directions.',
    reseed_uniform_azimuth: 'Colliding anchors spread uniformly in azimuth.',
    radial_range: 'Breathe excursion clipped so that the distance stays in range.',
    elevation_range: 'Elevation excursion clipped so that the path stays in the elevation range.',
    flyby_elevation: 'Fly-by end points lowered into the elevation range.',
    bed_static: 'A bed carries no trajectory: its primitive was set to static.',
    bed_send_restored: 'A bed without a diffuse send had its send restored.',
    sync_grid: 'Synchronisation grid (sync.anchor) corrected.',
    period_raised: 'Speed bound: period raised to the smallest feasible value, P ← ⌈P_min⌉.',
    drift_bandwidth: 'Speed bound: drift rate f_r scaled down to the limit.',
    fallback_static: 'Motion infeasible even after repair: the record fell back to static.',
    downmix_relocate: 'Anchor relocated by the downmix check.',
    non_finite: 'Non-finite parameter values replaced.',
  };
  const BOUND_REPAIRS = new Set(['period_raised', 'drift_bandwidth', 'fallback_static']);
  const primParams = (prim, t, unit) => {
    const per = `${+t.period_bars} ${unit}`;
    switch (prim) {
      case 'orbit': return `${t.direction === -1 ? 'anticlockwise' : 'clockwise'}, ${per}`;
      case 'arc': case 'pingpong': return `Δθ ${sgn(t.d_az)}°, ${per}`;
      case 'helix': return `Δφ ${sgn(t.d_el)}°, κ ${t.kappa}, ${per}`;
      case 'sweep': return `Δφ ${sgn(t.d_el)}°, ${per}`;
      case 'breathe': return `Δr ${sgn(t.d_r, 2)}, ${per}`;
      case 'flyby': return per;
      case 'drift': return `f_r ${t.f_r} Hz, σ ${sgn(t.sigma)}°`;
      case 'scatter': return 'lattice placement';
      default: return '';
    }
  };
  const motionCell = (rec) => {
    const t = rec.traj;
    const sync = rec.sync || {};
    const unit = sync.anchor === 'beat' ? 'beats' : 'bars';
    const line = (sections, prim) => {
      const p = primParams(prim, t, unit);
      return el('div', {},
        sections ? el('span', { class: 'muted', text: `${sections} → ` }) : null,
        el('b', { text: prim }), p ? ` (${p})` : null);
    };
    const cell = el('td', {}, line('', t.type));
    const over = new Map();
    const smap = sync.section_map || {};
    for (const sec of SECTION_ORDER) {
      const prim = smap[sec];
      if (prim && prim !== t.type) {
        if (!over.has(prim)) over.set(prim, []);
        over.get(prim).push(sec);
      }
    }
    for (const [prim, secs] of over) cell.append(line(secs.join(', '), prim));
    if (sync.anchor === 'section' && (MOVING.has(t.type) || over.size)) {
      cell.append(el('div', { class: 'muted small', text: 'phase restarts at each section' }));
    }
    return cell;
  };
  const planTable = (plan) => {
    const heads = ['Stem', 'Role', 'Anchor az / el / dist', 'Motion', 'Width', 'Send', 'Validator repairs'];
    const body = el('tbody');
    const rank = { object: 0, bed: 1 };
    const recs = plan.records.slice()
      .sort((a, b) => (rank[a.role] - rank[b.role]) || a.stem.localeCompare(b.stem));
    for (const r of recs) {
      const reps = el('td');
      if (r._repairs && r._repairs.length) {
        for (const code of r._repairs) reps.append(el('span', { class: 'code-chip', title: REPAIRS[code] || code, text: code }));
      } else {
        reps.append(el('span', { class: 'muted', text: '—' }));
      }
      body.append(
        el('tr', { class: 'rec' },
          el('td', {}, el('b', { text: r.stem })),
          el('td', {}, el('span', { class: `badge ${r.role}`, text: r.role }), ` ${r.layer}`),
          el('td', { class: 'num', text: `${sgn(r.base.az)}° / ${+(+r.base.el).toFixed(1)}° / ${(+r.base.dist).toFixed(2)}` }),
          motionCell(r),
          el('td', { class: 'r', text: (+r.width).toFixed(2) }),
          el('td', { class: 'r', text: (+r.rev_send).toFixed(2) }),
          reps),
        el('tr', { class: 'why' }, el('td', { colspan: String(heads.length), text: `“${r.why}”` })));
    }
    const tbl = el('table', { class: 'tbl plan-table' },
      el('thead', {}, el('tr', {}, ...heads.map((h, i) => el('th', { class: i === 4 || i === 5 ? 'r' : null, text: h })))),
      body);
    return el('div', { class: 'table-scroll' }, tbl);
  };

  // ------------------------------------------------------------- song cards
  const waves = [];
  const renderSong = (song, i) => {
    const p = new SongPlayer(song, i);
    players.push(p);
    const playBtn = el('button', { class: 'play', type: 'button', 'aria-label': `Play ${song.title}` });
    playBtn.innerHTML = ICON.play;
    playBtn.addEventListener('click', () => p.toggle());

    const seg = el('div', { class: 'seg', role: 'group', 'aria-label': `Version of ${song.title}` });
    const segBtns = {};
    for (const [v, label, sub] of [['stereo', 'Original stereo', null], ['binaural', 'Binaural render', ' · 7.1.4 S4']]) {
      const b = el('button', { type: 'button', 'aria-pressed': String(v === p.version) }, label,
        sub ? el('span', { class: 'sub', text: sub }) : null);
      b.addEventListener('click', () => p.setVersion(v));
      segBtns[v] = b;
      seg.append(b);
    }
    const time = el('span', { class: 'time', text: `0:00 / ${fmtTime(song.duration)}` });
    const waveHost = el('div', {
      class: 'wave', role: 'slider', tabindex: '0', 'aria-label': `Seek in ${song.title}`,
      'aria-valuemin': '0', 'aria-valuemax': String(Math.round(song.duration)),
      'aria-valuenow': '0', 'aria-valuetext': '0:00',
    });
    const status = el('p', { class: 'small muted', hidden: true });
    const f = song.files;
    const dl = el('div', { class: 'dl' }, el('span', { class: 'muted', text: 'Lossless WAV:' }),
      el('a', { href: releaseUrl(f.stereo.name), text: `stereo (${fmtBytes(f.stereo.bytes)})` }),
      el('a', { href: releaseUrl(f.binaural.name), text: `binaural (${fmtBytes(f.binaural.bytes)})` }),
      el('a', { href: releaseUrl(f.mc.name), text: `7.1.4, 12 ch (${fmtBytes(f.mc.bytes)})` }),
      song.plan_src ? el('a', { href: song.plan_src, text: 'plan JSON' }) : null);

    const card = el('article', { class: 'card song', id: `song-${i + 1}` },
      el('div', { class: 'song-head' },
        el('span', { class: 'song-num', text: String(i + 1).padStart(2, '0') }),
        el('div', {}, el('h3', { text: song.title }), el('p', { class: 'song-style', text: song.style }))),
      el('div', { class: 'player' }, playBtn, seg, time),
      waveHost,
      el('div', { class: 'song-foot' }, dl),
      status,
      el('details', { class: 'more' }, el('summary', { text: 'Suno v5.5 prompt' }),
        el('p', { class: 'prompt-text', text: song.prompt })));
    if (song.plan) {
      const objects = song.plan.records.filter((r) => r.role === 'object').length;
      card.append(el('details', { class: 'more' },
        el('summary', { text: `S4 plan: ${song.plan.records.length} records, ${objects} objects, diffuse amount α = ${song.plan.reverb_amount}` }),
        planTable(song.plan)));
    }
    const wave = new Wave(waveHost, song, p);
    waves.push(wave);

    subscribers.add((q, kind) => {
      if (q !== p) return;
      if (kind !== 'time') {
        playBtn.innerHTML = p.playing ? ICON.pause : ICON.play;
        playBtn.setAttribute('aria-label', `${p.playing ? 'Pause' : 'Play'} ${song.title}`);
        playBtn.setAttribute('aria-busy', String(p.playing && p.busy));
        for (const [v, b] of Object.entries(segBtns)) b.setAttribute('aria-pressed', String(v === p.version));
        if (p.failed) {
          status.hidden = false;
          status.textContent = 'This audio file could not be loaded.';
        }
      }
      time.textContent = `${fmtTime(p.time)} / ${fmtTime(song.duration)}`;
      waveHost.setAttribute('aria-valuenow', String(Math.round(p.time)));
      waveHost.setAttribute('aria-valuetext', fmtTime(p.time));
      wave.draw();
    });
    return card;
  };

  // -------------------------------------------------- 7.1.4 activity viewer
  // Nominal positions (azimuth clockwise-positive, elevation), as in the paper's layout.
  const SPEAKERS = [['L', -30, 0], ['R', 30, 0], ['C', 0, 0], ['Ls', -90, 0], ['Rs', 90, 0],
                    ['Lrs', -135, 0], ['Rrs', 135, 0], ['Ltf', -45, 45], ['Rtf', 45, 45],
                    ['Ltr', -135, 45], ['Rtr', 135, 45]];

  class Viewer {
    constructor(root) {
      this.sel = 0;
      this.hop = D.activity.hop_s;
      this.act = D.songs.map((s) => bytes(s.mc.activity));
      this.frames = D.songs.map((s) => s.mc.frames);
      this.nch = D.channels714.length;

      this.tabs = el('div', { class: 'tabs', role: 'tablist', 'aria-label': 'Song' });
      D.songs.forEach((s, i) => {
        const b = el('button', { type: 'button', role: 'tab', 'aria-selected': String(i === 0), text: s.title });
        b.addEventListener('click', () => this.select(i));
        this.tabs.append(b);
      });

      this.mapCaption = el('p', { class: 'map-caption' });
      const mapBox = el('div', { class: 'speaker-map' }, this.buildMap(), this.mapCaption);

      this.labels = el('div', { class: 'heat-labels', 'aria-hidden': 'true' });
      this.values = el('div', { class: 'heat-values' });
      for (const name of D.channels714) this.labels.append(el('span', { text: name }));
      this.canvas = el('canvas', { role: 'img' });
      this.tip = el('div', { class: 'tip', hidden: true });
      const hc = el('div', { class: 'heat-canvas' }, this.canvas, this.tip);
      this.axis = el('div', { class: 'heat-axis', 'aria-hidden': 'true' });
      this.legendBar = el('div', { class: 'legend-bar' });
      const ticks = el('div', { class: 'legend-ticks', 'aria-hidden': 'true' });
      for (let v = DB_LO; v <= DB_HI; v += 12) {
        ticks.append(el('span', { style: `left:${((v - DB_LO) / (DB_HI - DB_LO)) * 100}%`, text: signed(v) }));
      }
      const legend = el('div', { class: 'legend' },
        el('span', { text: 'Channel RMS, dBFS (0.25 s frames)' }),
        el('div', { class: 'legend-scale' }, this.legendBar, ticks));

      this.playBtn = el('button', { class: 'btn btn-primary', type: 'button' });
      this.playBtn.addEventListener('click', () => {
        const p = players[this.sel];
        if (p.playing) p.pause();
        else { p.setVersion('binaural'); p.play(); }
      });
      this.timeEl = el('span', { class: 'time' });

      root.append(this.tabs,
        el('div', { class: 'viewer-grid' }, mapBox,
          el('div', { class: 'heat' },
            el('div', { class: 'heat-grid' }, this.labels, hc, this.values),
            el('div', { class: 'heat-grid' }, el('div'), this.axis, el('div')),
            legend,
            el('div', { class: 'viewer-bar' }, this.playBtn, this.timeEl,
              el('span', { class: 'small muted', text: 'Shares its player with the song card above; click the activity map to seek.' })))));

      hc.addEventListener('pointermove', (ev) => {
        const r = this.canvas.getBoundingClientRect();
        const x = clamp(ev.clientX - r.left, 0, r.width - 1);
        const y = clamp(ev.clientY - r.top, 0, r.height - 1);
        const n = this.frames[this.sel];
        const f = Math.floor((x / r.width) * n);
        const c = Math.floor((y / r.height) * this.nch);
        this.tip.hidden = false;
        this.tip.style.left = `${x}px`;
        this.tip.style.top = `${(c * r.height) / this.nch}px`;
        this.tip.replaceChildren(el('b', { text: dbText(this.level(this.sel, c, f)) }),
          el('span', { text: ` · ${D.channels714[c]} · ${fmtTime(f * this.hop)}` }));
      });
      hc.addEventListener('pointerleave', () => { this.tip.hidden = true; });
      hc.addEventListener('click', (ev) => {
        const r = this.canvas.getBoundingClientRect();
        players[this.sel].seek(((ev.clientX - r.left) / r.width) * D.songs[this.sel].duration);
      });
      new ResizeObserver(() => this.drawHeat()).observe(hc);

      subscribers.add((p, kind) => {
        if (kind === 'state' && p.playing && p.index !== this.sel) { this.select(p.index); return; }
        if (p.index !== this.sel) return;
        this.paint();
        this.updateMap();
        this.updateBar();
      });
      this.refreshTheme();
      this.select(0);
    }

    level(i, c, f) {
      const q = this.act[i][c * this.frames[i] + f];
      return q === 0 ? null : D.activity.floor_db + D.activity.step_db * q;
    }

    buildMap() {
      const s = svg('svg', { viewBox: '-135 -135 270 270', role: 'img',
                             'aria-label': '7.1.4 loudspeaker layout, top view, front at the top' });
      s.append(svg('circle', { class: 'ring', r: 100 }), svg('circle', { class: 'ring', r: 58 }),
               svg('line', { class: 'axis', x1: 0, y1: -110, x2: 0, y2: 110 }),
               svg('line', { class: 'axis', x1: -110, y1: 0, x2: 110, y2: 0 }),
               svg('path', { class: 'head', d: 'M -5 -10 L 0 -19 L 5 -10 Z' }),
               svg('circle', { class: 'head', r: 12 }));
      this.spk = new Map();
      for (const [name, az, elev] of SPEAKERS) {
        const upper = elev > 0;
        const r = upper ? 58 : 100;
        const a = (az * Math.PI) / 180;
        const x = Math.sin(a) * r;
        const y = -Math.cos(a) * r;
        const title = svg('title');
        const shape = upper
          ? svg('rect', { class: 'spk', x: x - 8, y: y - 8, width: 16, height: 16, rx: 3 })
          : svg('circle', { class: 'spk', cx: x, cy: y, r: 9 });
        const lr = upper ? r - 25 : r + 20;
        const label = svg('text', { x: Math.sin(a) * lr, y: -Math.cos(a) * lr,
                                    'text-anchor': 'middle', 'dominant-baseline': 'central' });
        label.textContent = name;
        const g = svg('g');
        g.append(title, shape, label);
        s.append(g);
        this.spk.set(name, { shape, title, c: D.channels714.indexOf(name) });
      }
      return s;
    }

    select(i) {
      this.sel = i;
      [...this.tabs.children].forEach((b, k) => b.setAttribute('aria-selected', String(k === i)));
      const s = D.songs[i];
      this.values.replaceChildren(...s.mc.rms_db.map((v) => el('span', { text: v == null ? 'silent' : signed(v, 1) })));
      this.canvas.setAttribute('aria-label', `Channel activity of the 7.1.4 mix of ${s.title}`);
      this.axis.replaceChildren();
      const step = s.duration > 240 ? 60 : 30;
      for (let t = 0; t < s.duration - step / 3; t += step) {
        this.axis.append(el('span', { style: `left:${(t / s.duration) * 100}%`, text: fmtTime(t) }));
      }
      this.drawHeat();
      this.updateMap();
      this.updateBar();
    }

    refreshTheme() {
      this.ink = cssVar('--ink');
      this.empty = cssVar('--surface-2');
      const stops = isDark() ? RAMP.slice().reverse() : RAMP;
      this.legendBar.style.background = `linear-gradient(90deg, ${stops.join(', ')})`;
      this.drawHeat();
      this.updateMap();
    }

    drawHeat() {
      const i = this.sel;
      const n = this.frames[i];
      const dpr = window.devicePixelRatio || 1;
      const w = Math.max(1, Math.round(this.canvas.clientWidth * dpr));
      const h = Math.max(1, Math.round(this.canvas.clientHeight * dpr));
      if (!this.canvas.clientWidth) return;
      const off = document.createElement('canvas');
      off.width = n;
      off.height = this.nch;
      const og = off.getContext('2d');
      const img = og.createImageData(n, this.nch);
      for (let c = 0; c < this.nch; c++) {
        for (let f = 0; f < n; f++) {
          const v = this.level(i, c, f);
          if (v == null) continue;
          const k = lutIndex(v);
          const o = (c * n + f) * 4;
          img.data[o] = LUT[k];
          img.data[o + 1] = LUT[k + 1];
          img.data[o + 2] = LUT[k + 2];
          img.data[o + 3] = 255;
        }
      }
      og.putImageData(img, 0, 0);
      const base = document.createElement('canvas');
      base.width = w;
      base.height = h;
      const g = base.getContext('2d');
      g.imageSmoothingEnabled = false;
      const rowH = h / this.nch;
      const gap = Math.round(2 * dpr);
      g.fillStyle = this.empty;
      for (let c = 0; c < this.nch; c++) {
        const y = Math.round(c * rowH);
        const hh = Math.round((c + 1) * rowH) - y - gap;
        g.fillRect(0, y, w, hh);
        g.drawImage(off, 0, c, n, 1, 0, y, w, hh);
      }
      this.base = base;
      this.canvas.width = w;
      this.canvas.height = h;
      this.paint();
    }

    paint() {
      if (!this.base) return;
      const g = this.canvas.getContext('2d');
      const { width: w, height: h } = this.canvas;
      g.clearRect(0, 0, w, h);
      g.drawImage(this.base, 0, 0);
      const p = players[this.sel];
      if (p.playing || p.time > 0) {
        const dpr = window.devicePixelRatio || 1;
        const x = Math.round((p.time / D.songs[this.sel].duration) * w);
        g.fillStyle = this.ink;
        g.fillRect(Math.min(x, w - 2 * dpr), 0, Math.max(1, Math.round(1.5 * dpr)), h);
      }
    }

    updateMap() {
      const i = this.sel;
      const p = players[i];
      const s = D.songs[i];
      const live = p.playing || p.time > 0;
      const f = clamp(Math.floor(p.time / this.hop), 0, this.frames[i] - 1);
      for (const [name, node] of this.spk) {
        const v = live ? this.level(i, node.c, f) : s.mc.rms_db[node.c];
        node.shape.setAttribute('fill', v == null ? this.empty : levelColor(v));
        node.title.textContent = `${name}: ${dbText(v)}${live ? ` at ${fmtTime(p.time)}` : ', song average'}`;
      }
      this.mapCaption.textContent = live
        ? `Level at ${fmtTime(p.time)} · top view, squares = height layer`
        : 'Song-average level · top view, squares = height layer';
    }

    updateBar() {
      const p = players[this.sel];
      this.playBtn.textContent = p.playing ? 'Pause' : 'Play binaural';
      this.timeEl.textContent = `${fmtTime(p.time)} / ${fmtTime(D.songs[this.sel].duration)}`;
    }
  }

  // -------------------------------------------------------- download tables
  const renderDownloads = (host) => {
    const link = (file) => el('a', { href: releaseUrl(file.name) }, 'WAV',
      el('span', { class: 'muted', text: ` · ${fmtBytes(file.bytes)}` }));
    const heads = ['#', 'Track', 'Duration', '7.1.4 master (12 ch)', 'Loudness', 'Stereo', 'Binaural'];
    const body = el('tbody');
    D.songs.forEach((s, i) => {
      body.append(el('tr', {},
        el('td', { class: 'num muted', text: String(i + 1).padStart(2, '0') }),
        el('td', {}, el('a', { href: `#song-${i + 1}`, text: s.title })),
        el('td', { class: 'r', text: fmtTime(s.duration) }),
        el('td', {}, link(s.files.mc)),
        el('td', { class: 'r', text: `${signed(s.mc.lufs, 1)} LUFS` }),
        el('td', {}, link(s.files.stereo)),
        el('td', {}, link(s.files.binaural))));
    });
    host.append(el('div', { class: 'table-scroll' },
      el('table', { class: 'tbl' },
        el('thead', {}, el('tr', {}, ...heads.map((h, i) => el('th', { class: i === 2 || i === 4 ? 'r' : null, text: h })))),
        body)));
  };

  // ---------------------------------------------- facts drawn from the data
  const TRAJ_KEYS = {
    orbit: ['direction'], arc: ['d_az'], pingpong: ['d_az'], helix: ['direction', 'd_el', 'kappa'],
    sweep: ['d_el'], breathe: ['d_r'], flyby: ['p1', 'p2'], drift: ['f_r', 'sigma'],
  };
  const sectionPrims = (r) => Object.values((r.sync && r.sync.section_map) || {});

  /** A record as an engineer reads it: parameters its primitives do not use are dropped. */
  const trimRecord = (r) => {
    const prims = new Set([r.traj.type, ...sectionPrims(r)]);
    const traj = { type: r.traj.type };
    if ([...prims].some((p) => MOVING.has(p) && p !== 'drift')) {
      traj.period_bars = r.traj.period_bars;
      traj.phase = r.traj.phase;
    }
    for (const p of prims) for (const k of TRAJ_KEYS[p] || []) traj[k] = r.traj[k];
    const out = { stem: r.stem, role: r.role, layer: r.layer, base: r.base, traj };
    for (const k of ['split_lr', 'width', 'rev_send', 'sync', 'why', '_repairs']) if (k in r) out[k] = r[k];
    return out;
  };

  /** The first moving object that the validator had to touch, as the schema example. */
  const renderExample = () => {
    const code = $('#example-record');
    const cap = $('#example-cap');
    if (!code || !cap) return;
    const all = [];
    D.songs.forEach((s, i) => { if (s.plan) for (const r of s.plan.records) all.push({ s, i, r }); });
    const moves = (r) => MOVING.has(r.traj.type) || sectionPrims(r).some((p) => MOVING.has(p));
    const pick = all.find((c) => c.r.role === 'object' && moves(c.r) && (c.r._repairs || []).length)
      || all.find((c) => c.r.role === 'object' && moves(c.r)) || all[0];
    if (!pick) return;
    code.textContent = JSON.stringify(trimRecord(pick.r), null, 2);
    const reps = pick.r._repairs || [];
    cap.replaceChildren('One validated record of the ',
      el('a', { href: `#song-${pick.i + 1}`, text: pick.s.title }),
      ' plan, without the trajectory parameters its primitives do not use. ',
      ...(reps.length
        ? ['Its ', el('code', { text: '_repairs' }), ' field records what the validator changed: ',
           ...reps.flatMap((c, k) => [k ? ' ' : '', el('code', { text: c }), REPAIRS[c] ? ` — ${REPAIRS[c]}` : ''])]
        : ['The validator did not need to change it.']));
  };

  /** Repair codes that occur in the six plans, most frequent first. */
  const renderRepairCodes = () => {
    const dl = $('#repair-codes');
    const note = $('#repair-note');
    if (!dl) return;
    const count = new Map();
    for (const s of D.songs) {
      for (const r of (s.plan ? s.plan.records : [])) {
        for (const c of r._repairs || []) count.set(c, (count.get(c) || 0) + 1);
      }
    }
    const codes = [...count.keys()].sort((a, b) => count.get(b) - count.get(a) || a.localeCompare(b));
    dl.replaceChildren(...codes.flatMap((c) => [
      el('dt', {}, el('span', { class: 'code-chip', text: c })),
      el('dd', {}, REPAIRS[c] || 'See spatial_planning/validator.py.',
        el('span', { class: 'muted', text: ` · ${count.get(c)} record${count.get(c) > 1 ? 's' : ''}` }))]));
    if (note) {
      const bound = codes.filter((c) => BOUND_REPAIRS.has(c));
      note.textContent = bound.length
        ? `Speed-bound repairs in these plans: ${bound.join(', ')}.`
        : 'None of the six plans needed a speed repair; the bounds act on the edit path.';
    }
  };

  /** Level range and LFE use of the 7.1.4 masters. */
  const renderMcFacts = () => {
    const level = $('#mc-level');
    const lfe = $('#mc-lfe');
    const lufs = D.songs.map((s) => s.mc.lufs);
    if (level) level.textContent = `${signed(Math.max(...lufs), 1)} to ${signed(Math.min(...lufs), 1)} LUFS`;
    if (lfe) {
      const idx = D.channels714.indexOf('LFE');
      const v = D.songs.map((s) => s.mc.rms_db[idx]).filter((x) => x != null);
      lfe.textContent = v.length
        ? `Carries signal in ${v.length} of ${D.songs.length} mixes (RMS up to ${signed(Math.max(...v), 1)} dBFS).`
        : 'Silent (digital zero) in every mix; low frequencies stay in the full-range channels.';
    }
  };

  // ------------------------------------------------------------------- init
  let viewer = null;
  const init = () => {
    const songsHost = $('#songs');
    if (!D) {
      if (songsHost) songsHost.textContent = 'The demo data (assets/data.js) did not load.';
      return;
    }
    buildLut();
    D.songs.forEach((s, i) => songsHost.append(renderSong(s, i)));
    const vHost = $('#viewer');
    if (vHost) viewer = new Viewer(vHost);
    const dHost = $('#downloads');
    if (dHost) renderDownloads(dHost);
    renderExample();
    renderRepairCodes();
    renderMcFacts();
    const hashes = $('#hashes');
    if (hashes) {
      hashes.textContent = D.songs.flatMap((s) => ['stereo', 'binaural', 'mc'].map((v) => s.files[v]))
        .map((f) => `${f.sha256}  ${f.name}`).sort((a, b) => a.slice(66).localeCompare(b.slice(66))).join('\n');
    }
    const total = $('#mc-total');
    if (total) total.textContent = fmtBytes(D.songs.reduce((n, s) => n + s.files.mc.bytes, 0));
    for (const a of document.querySelectorAll('[data-release]')) a.href = D.release.page;
    window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
      buildLut();
      for (const w of waves) { w.layers = null; w.draw(); }
      if (viewer) viewer.refreshTheme();
    });
  };
  init();
})();

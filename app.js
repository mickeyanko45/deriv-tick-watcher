(() => {
  'use strict';

  // ---------------------------------------------------------------------------
  // Configuration & Constants
  // ---------------------------------------------------------------------------
  const WS_URL = 'wss://api.derivws.com/trading/v1/options/ws/public';
  const SYMBOLS = ['1HZ10V', '1HZ25V', '1HZ50V', '1HZ75V', '1HZ100V'];
  const DEFAULT_SYMBOL = '1HZ25V';
  const WINDOW_SIZES = [100, 500, 1000];
  const MAX_BUFFER = 1000;
  const TAPE_LENGTH = 24;
  const MAX_SIM_LOG = 60;
  const PING_INTERVAL_MS = 30000;
  const STALE_TIMEOUT_MS = 18000;
  const BACKOFF_BASE_MS = 1000;
  const BACKOFF_MAX_MS = 30000;
  const STORAGE_KEY = 'deriv_tick_watcher_prefs_v1';

  // Fallback decimal places if API omits pip_size (live API value always wins)
  const DEFAULT_PIP_SIZE = 2;

  // ---------------------------------------------------------------------------
  // Preferences (UI state only — never tokens or credentials)
  // ---------------------------------------------------------------------------
  function loadPrefs() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      return typeof parsed === 'object' && parsed !== null ? parsed : {};
    } catch {
      return {};
    }
  }

  function savePrefs() {
    try {
      localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({
          symbol: state.symbol,
          windowSize: state.windowSize,
          simDigit: sim.digit,
          simStake: sim.stake,
          simMultiplier: sim.multiplier,
        })
      );
    } catch {
      // Ignore storage quota or private-mode failures
    }
  }

  const prefs = loadPrefs();

  // ---------------------------------------------------------------------------
  // Application State
  // ---------------------------------------------------------------------------
  const state = {
    symbol: SYMBOLS.includes(prefs.symbol) ? prefs.symbol : DEFAULT_SYMBOL,
    windowSize: WINDOW_SIZES.includes(Number(prefs.windowSize)) ? Number(prefs.windowSize) : 100,
    pipSize: DEFAULT_PIP_SIZE,
    ticks: [], // Array<{ epoch: number, quote: number, formatted: string, digit: number }>
    ws: null,
    subId: null,
    activeReqId: 0,
    reqSeq: 1,
    pingSentAt: new Map(),
    reconnectAttempts: 0,
    reconnectTimer: null,
    pingTimer: null,
    staleTimer: null,
    lastMessageAt: 0,
    manualClose: false,
    connStatus: 'reconnecting', // 'connected' | 'reconnecting' | 'error'
    hoverIndex: null,
  };

  const sim = {
    digit: Number.isInteger(Number(prefs.simDigit)) && Number(prefs.simDigit) >= 0 && Number(prefs.simDigit) <= 9
      ? Number(prefs.simDigit)
      : 6,
    stake: isPositiveFinite(Number(prefs.simStake)) ? roundMoney(Number(prefs.simStake)) : 0.35,
    multiplier: isFinite(Number(prefs.simMultiplier)) && Number(prefs.simMultiplier) >= 1.01
      ? Number(Number(prefs.simMultiplier).toFixed(2))
      : 9.0,
    mode: 'idle', // 'idle' | 'running' | 'armed'
    wins: 0,
    losses: 0,
    profit: 0,
    currentStreakType: null, // 'W' | 'L' | null
    currentStreakLen: 0,
    bestWinStreak: 0,
    worstLossStreak: 0,
    equity: [0],
    log: [],
  };

  // ---------------------------------------------------------------------------
  // DOM References
  // ---------------------------------------------------------------------------
  const el = {
    statusBadge: document.getElementById('statusBadge'),
    statusText: document.getElementById('statusText'),
    latencyText: document.getElementById('latencyText'),
    reconnectBtn: document.getElementById('reconnectBtn'),
    errorBanner: document.getElementById('errorBanner'),
    errorTitle: document.getElementById('errorTitle'),
    errorMessage: document.getElementById('errorMessage'),
    errorRetryBtn: document.getElementById('errorRetryBtn'),

    symbolTabs: Array.from(document.querySelectorAll('.symbol-tab')),
    spotPrice: document.getElementById('spotPrice'),
    currentLastDigit: document.getElementById('currentLastDigit'),
    spotDelta: document.getElementById('spotDelta'),
    liveDigitBadge: document.getElementById('liveDigitBadge'),
    lastTickTime: document.getElementById('lastTickTime'),
    pipSizeVal: document.getElementById('pipSizeVal'),

    chartSubtitle: document.getElementById('chartSubtitle'),
    rangeHigh: document.getElementById('rangeHigh'),
    rangeLow: document.getElementById('rangeLow'),
    rangeDelta: document.getElementById('rangeDelta'),
    priceChart: document.getElementById('priceChart'),
    chartTooltip: document.getElementById('chartTooltip'),
    chartEmpty: document.getElementById('chartEmpty'),
    digitTape: document.getElementById('digitTape'),

    segBtns: Array.from(document.querySelectorAll('.seg-btn')),
    sampleCount: document.getElementById('sampleCount'),
    sampleMax: document.getElementById('sampleMax'),
    sampleMin: document.getElementById('sampleMin'),
    digitGrid: document.getElementById('digitGrid'),

    simStatePill: document.getElementById('simStatePill'),
    simDigitReadout: document.getElementById('simDigitReadout'),
    simDigitPicker: document.getElementById('simDigitPicker'),
    simStake: document.getElementById('simStake'),
    simMultiplier: document.getElementById('simMultiplier'),
    simPayoffPreview: document.getElementById('simPayoffPreview'),
    simToggleBtn: document.getElementById('simToggleBtn'),
    simStepBtn: document.getElementById('simStepBtn'),
    simResetBtn: document.getElementById('simResetBtn'),
    simProfit: document.getElementById('simProfit'),
    simRecord: document.getElementById('simRecord'),
    simWinRate: document.getElementById('simWinRate'),
    simStreak: document.getElementById('simStreak'),
    simTradesTotal: document.getElementById('simTradesTotal'),
    equityChart: document.getElementById('equityChart'),
    simLogBody: document.getElementById('simLogBody'),

    copyPyBtn: document.getElementById('copyPyBtn'),
    pyCmd: document.getElementById('pyCmd'),
  };

  // Pre-build reusable digit bars & picker buttons so live ticks mutate minimally
  const digitCols = [];
  const digitPickBtns = [];

  // ---------------------------------------------------------------------------
  // Formatting Helpers
  // ---------------------------------------------------------------------------
  function isPositiveFinite(n) {
    return typeof n === 'number' && Number.isFinite(n) && n > 0;
  }

  function roundMoney(n) {
    return Math.round(n * 100) / 100;
  }

  function formatMoney(n, signed = false) {
    const abs = Math.abs(n).toFixed(2);
    if (signed) {
      if (n > 0) return `+$${abs}`;
      if (n < 0) return `−$${abs}`;
      return `$${abs}`;
    }
    return n < 0 ? `−$${abs}` : `$${abs}`;
  }

  function formatQuote(quote, pipSize) {
    const safePip = Number.isInteger(pipSize) && pipSize >= 0 && pipSize <= 10 ? pipSize : DEFAULT_PIP_SIZE;
    const formatted = Number(quote).toFixed(safePip);
    const lastDigit = Number(formatted.charAt(formatted.length - 1));
    const head = formatted.slice(0, -1);
    return { formatted, head, digit: Number.isNaN(lastDigit) ? 0 : lastDigit };
  }

  function formatEpochTime(epochSec) {
    const d = new Date(epochSec * 1000);
    return d.toLocaleTimeString([], { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
  }

  // ---------------------------------------------------------------------------
  // UI Construction
  // ---------------------------------------------------------------------------
  function buildDigitDistribution() {
    const frag = document.createDocumentFragment();
    for (let d = 0; d <= 9; d++) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'digit-col';
      btn.setAttribute('aria-label', `Digit ${d}. Click to select in simulator.`);
      btn.innerHTML = `
        <span class="digit-live-tag">Live</span>
        <div class="digit-bar-track">
          <div class="digit-baseline" aria-hidden="true"></div>
          <div class="digit-bar-fill"></div>
        </div>
        <span class="digit-pct tabular">0.0%</span>
        <span class="digit-count tabular">0</span>
        <span class="digit-num tabular">${d}</span>
      `;
      btn.addEventListener('click', () => setSimDigit(d));
      frag.appendChild(btn);
      digitCols.push({
        root: btn,
        fill: btn.querySelector('.digit-bar-fill'),
        baseline: btn.querySelector('.digit-baseline'),
        pct: btn.querySelector('.digit-pct'),
        count: btn.querySelector('.digit-count'),
      });
    }
    el.digitGrid.appendChild(frag);
  }

  function buildSimDigitPicker() {
    const frag = document.createDocumentFragment();
    for (let d = 0; d <= 9; d++) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'digit-pick-btn tabular';
      btn.textContent = String(d);
      btn.setAttribute('aria-pressed', d === sim.digit ? 'true' : 'false');
      btn.addEventListener('click', () => setSimDigit(d));
      frag.appendChild(btn);
      digitPickBtns.push(btn);
    }
    el.simDigitPicker.appendChild(frag);
  }

  function syncControlsFromState() {
    el.symbolTabs.forEach((tab) => {
      const active = tab.dataset.symbol === state.symbol;
      tab.classList.toggle('is-active', active);
      tab.setAttribute('aria-selected', active ? 'true' : 'false');
    });

    el.pyCmd.textContent = `pip install websockets && python3 ticks.py ${state.symbol}`;

    el.segBtns.forEach((btn) => {
      const active = Number(btn.dataset.window) === state.windowSize;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    });

    el.simStake.value = sim.stake.toFixed(2);
    el.simMultiplier.value = sim.multiplier.toFixed(2);
    syncSimDigitUI();
    renderPayoffPreview();
    renderSimMetrics();
  }

  // ---------------------------------------------------------------------------
  // Connection Status Helpers
  // ---------------------------------------------------------------------------
  function setConnectionStatus(kind, label, errorDetail = '') {
    state.connStatus = kind;
    el.statusBadge.className = `status-badge status-${kind}`;
    el.statusText.textContent = label;

    if (kind === 'error') {
      el.errorTitle.textContent = 'Connection error';
      el.errorMessage.textContent = errorDetail || 'WebSocket error encountered. Retrying shortly.';
      el.errorBanner.hidden = false;
    } else if (kind === 'reconnecting' && errorDetail) {
      el.errorTitle.textContent = 'Reconnecting';
      el.errorMessage.textContent = errorDetail;
      el.errorBanner.hidden = false;
    } else {
      el.errorBanner.hidden = true;
    }
  }

  function clearTimers() {
    if (state.reconnectTimer) {
      clearTimeout(state.reconnectTimer);
      state.reconnectTimer = null;
    }
    if (state.pingTimer) {
      clearInterval(state.pingTimer);
      state.pingTimer = null;
    }
    if (state.staleTimer) {
      clearInterval(state.staleTimer);
      state.staleTimer = null;
    }
  }

  // ---------------------------------------------------------------------------
  // WebSocket Client (Deriv Public Options WS — No Auth / Token / App ID)
  // ---------------------------------------------------------------------------
  function sendJSON(payload) {
    if (state.ws && state.ws.readyState === WebSocket.OPEN) {
      state.ws.send(JSON.stringify(payload));
      return true;
    }
    return false;
  }

  let pendingSubTimer = null;
  let awaitingForgetAck = false;

  function sendTicksHistorySubscribe() {
    if (!state.ws || state.ws.readyState !== WebSocket.OPEN) return;
    if (pendingSubTimer) {
      clearTimeout(pendingSubTimer);
      pendingSubTimer = null;
    }
    awaitingForgetAck = false;

    const reqId = state.reqSeq++;
    state.activeReqId = reqId;
    sendJSON({
      ticks_history: state.symbol,
      end: 'latest',
      style: 'ticks',
      count: MAX_BUFFER,
      adjust_start_time: 1,
      subscribe: 1,
      req_id: reqId,
    });
  }

  function subscribeActiveSymbol(isFreshConnection = false) {
    if (!state.ws || state.ws.readyState !== WebSocket.OPEN) return;

    if (pendingSubTimer) {
      clearTimeout(pendingSubTimer);
      pendingSubTimer = null;
    }

    // Never send forget_all on a brand-new connection — racing forget_all with
    // ticks_history causes Deriv's public WS to emit InternalServerError.
    if (isFreshConnection || !state.subId) {
      state.subId = null;
      sendTicksHistorySubscribe();
      return;
    }

    const oldSubId = state.subId;
    state.subId = null;
    awaitingForgetAck = true;
    sendJSON({ forget: oldSubId, req_id: state.reqSeq++ });

    // Fallback in case the forget ack never arrives
    pendingSubTimer = setTimeout(() => {
      if (awaitingForgetAck) {
        sendTicksHistorySubscribe();
      }
    }, 600);
  }

  function startKeepAlive() {
    if (state.pingTimer) clearInterval(state.pingTimer);
    if (state.staleTimer) clearInterval(state.staleTimer);

    const doPing = () => {
      if (state.ws && state.ws.readyState === WebSocket.OPEN) {
        const reqId = state.reqSeq++;
        state.pingSentAt.set(reqId, performance.now());
        if (state.pingSentAt.size > 10) {
          const oldest = state.pingSentAt.keys().next().value;
          state.pingSentAt.delete(oldest);
        }
        sendJSON({ ping: 1, req_id: reqId });
      }
    };

    doPing();
    state.pingTimer = setInterval(doPing, PING_INTERVAL_MS);

    state.staleTimer = setInterval(() => {
      if (
        state.ws &&
        state.ws.readyState === WebSocket.OPEN &&
        state.lastMessageAt > 0 &&
        Date.now() - state.lastMessageAt > STALE_TIMEOUT_MS
      ) {
        setConnectionStatus('reconnecting', 'Reconnecting…', 'Tick stream paused — refreshing connection.');
        forceReconnect();
      }
    }, 5000);
  }

  function connect() {
    clearTimers();
    state.manualClose = false;

    if (state.ws) {
      try {
        state.ws.onopen = null;
        state.ws.onmessage = null;
        state.ws.onerror = null;
        state.ws.onclose = null;
        state.ws.close();
      } catch {
        // Ignore close errors
      }
      state.ws = null;
    }

    setConnectionStatus('reconnecting', state.reconnectAttempts > 0 ? 'Reconnecting…' : 'Connecting…');

    let ws;
    try {
      ws = new WebSocket(WS_URL);
    } catch (err) {
      setConnectionStatus('error', 'Error', `Failed to open WebSocket: ${err.message}`);
      scheduleReconnect();
      return;
    }

    state.ws = ws;

    ws.onopen = () => {
      if (state.ws !== ws) return;
      state.reconnectAttempts = 0;
      state.subId = null;
      awaitingForgetAck = false;
      state.lastMessageAt = Date.now();
      setConnectionStatus('connected', 'Connected');
      startKeepAlive();
      subscribeActiveSymbol(true);
    };

    ws.onmessage = (event) => {
      if (state.ws !== ws) return;
      state.lastMessageAt = Date.now();
      let data;
      try {
        data = JSON.parse(event.data);
      } catch {
        return;
      }

      handleMessage(data);
    };

    ws.onerror = () => {
      if (state.ws !== ws) return;
      setConnectionStatus('error', 'Error', 'WebSocket encountered a network or server error.');
    };

    ws.onclose = (event) => {
      if (state.ws !== ws) return;
      if (pendingSubTimer) {
        clearTimeout(pendingSubTimer);
        pendingSubTimer = null;
      }
      awaitingForgetAck = false;
      state.subId = null;
      if (state.pingTimer) {
        clearInterval(state.pingTimer);
        state.pingTimer = null;
      }
      if (state.staleTimer) {
        clearInterval(state.staleTimer);
        state.staleTimer = null;
      }
      el.latencyText.textContent = '— ms';

      if (state.manualClose) return;

      const reason = event.reason ? ` (${event.reason})` : '';
      const cleanNote = navigator.onLine
        ? `Disconnected (code ${event.code || 0})${reason}.`
        : 'Browser appears offline.';
      scheduleReconnect(cleanNote);
    };
  }

  function scheduleReconnect(reason = '') {
    if (state.reconnectTimer) clearTimeout(state.reconnectTimer);
    state.reconnectAttempts += 1;
    const base = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * Math.pow(2, state.reconnectAttempts - 1));
    const jitter = Math.floor(Math.random() * 400);
    const delayMs = base + jitter;
    const delaySec = Math.max(1, Math.round(delayMs / 1000));

    if (state.connStatus === 'error') {
      setConnectionStatus('error', 'Error', `${reason ? reason + ' ' : ''}Retrying in ${delaySec}s…`);
    } else {
      setConnectionStatus('reconnecting', `Reconnecting (${delaySec}s)`, reason);
    }

    state.reconnectTimer = setTimeout(() => {
      connect();
    }, delayMs);
  }

  function forceReconnect() {
    state.reconnectAttempts = 0;
    connect();
  }

  function handleMessage(data) {
    // Proceed with queued symbol subscription once previous stream is forgotten
    if ((data.msg_type === 'forget' || data.msg_type === 'forget_all') && awaitingForgetAck) {
      sendTicksHistorySubscribe();
      return;
    }

    // Handle ping / pong latency measurement
    if (data.msg_type === 'ping' || data.msg_type === 'pong') {
      if (typeof data.req_id === 'number' && state.pingSentAt.has(data.req_id)) {
        const ms = Math.max(1, Math.round(performance.now() - state.pingSentAt.get(data.req_id)));
        state.pingSentAt.delete(data.req_id);
        el.latencyText.textContent = `${ms} ms`;
      }
      return;
    }

    // Handle API-level errors
    if (data.error) {
      if (awaitingForgetAck && data.msg_type === 'forget') {
        sendTicksHistorySubscribe();
        return;
      }
      const code = data.error.code ? `${data.error.code}: ` : '';
      const msg = data.error.message || 'Unknown Deriv API error.';
      setConnectionStatus('error', 'Error', `${code}${msg}`);
      return;
    }

    // Ignore stale subscription responses after switching symbols
    if (data.req_id && data.req_id !== state.activeReqId && (data.msg_type === 'history' || data.msg_type === 'tick')) {
      return;
    }

    if (data.msg_type === 'history') {
      if (data.subscription && data.subscription.id) {
        state.subId = data.subscription.id;
      }

      if (typeof data.pip_size === 'number' && Number.isInteger(data.pip_size)) {
        state.pipSize = data.pip_size;
      }

      const prices = data.history && Array.isArray(data.history.prices) ? data.history.prices : [];
      const times = data.history && Array.isArray(data.history.times) ? data.history.times : [];

      const loaded = [];
      const len = Math.min(prices.length, times.length);
      for (let i = 0; i < len; i++) {
        const p = Number(prices[i]);
        const t = Number(times[i]);
        if (!Number.isFinite(p) || !Number.isFinite(t)) continue;
        const { formatted, digit } = formatQuote(p, state.pipSize);
        loaded.push({ epoch: t, quote: p, formatted, digit });
      }

      state.ticks = loaded.slice(-MAX_BUFFER);
      state.hoverIndex = null;
      setConnectionStatus('connected', 'Connected');
      renderAll(false);
      return;
    }

    if (data.msg_type === 'tick' && data.tick) {
      const tick = data.tick;
      if (data.subscription && data.subscription.id) {
        state.subId = data.subscription.id;
      }

      if (tick.symbol && tick.symbol !== state.symbol) {
        return;
      }

      if (typeof tick.pip_size === 'number' && Number.isInteger(tick.pip_size)) {
        state.pipSize = tick.pip_size;
      }

      if (tick.quote === undefined || tick.epoch === undefined) {
        return;
      }

      const quote = Number(tick.quote);
      const epoch = Number(tick.epoch);
      if (!Number.isFinite(quote) || !Number.isFinite(epoch)) return;

      // Avoid duplicates if reconnect replays the last tick
      const last = state.ticks[state.ticks.length - 1];
      if (last && last.epoch === epoch && last.quote === quote) {
        return;
      }

      const { formatted, digit } = formatQuote(quote, state.pipSize);
      const entry = { epoch, quote, formatted, digit };
      state.ticks.push(entry);
      if (state.ticks.length > MAX_BUFFER) {
        state.ticks.shift();
      }

      if (state.connStatus !== 'connected') {
        setConnectionStatus('connected', 'Connected');
      }

      renderAll(true);
      processSimulatorTick(entry);
    }
  }

  // ---------------------------------------------------------------------------
  // Symbol & Window Selection
  // ---------------------------------------------------------------------------
  function switchSymbol(symbol) {
    if (!SYMBOLS.includes(symbol) || symbol === state.symbol) return;
    state.symbol = symbol;
    state.pipSize = DEFAULT_PIP_SIZE;
    state.ticks = [];
    state.hoverIndex = null;
    savePrefs();

    el.symbolTabs.forEach((tab) => {
      const active = tab.dataset.symbol === symbol;
      tab.classList.toggle('is-active', active);
      tab.setAttribute('aria-selected', active ? 'true' : 'false');
    });

    el.pyCmd.textContent = `pip install websockets && python3 ticks.py ${symbol}`;

    el.chartEmpty.textContent = `Loading ${symbol} ticks…`;
    el.chartEmpty.hidden = false;
    el.chartTooltip.hidden = true;
    renderAll(false);

    if (state.ws && state.ws.readyState === WebSocket.OPEN) {
      subscribeActiveSymbol();
    } else {
      forceReconnect();
    }
  }

  function setWindowSize(size) {
    if (!WINDOW_SIZES.includes(size) || size === state.windowSize) return;
    state.windowSize = size;
    state.hoverIndex = null;
    savePrefs();

    el.segBtns.forEach((btn) => {
      const active = Number(btn.dataset.window) === size;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    });

    renderAll(false);
  }

  // ---------------------------------------------------------------------------
  // Render: Spot Readout, Tape, Digit Distribution, Price Chart
  // ---------------------------------------------------------------------------
  function renderAll(flash) {
    renderSpot(flash);
    renderDigitTape();
    renderDigitDistribution();
    renderPriceChart();
  }

  function renderSpot(flash) {
    const count = state.ticks.length;
    el.pipSizeVal.textContent = count > 0 ? String(state.pipSize) : '—';

    if (count === 0) {
      el.spotPrice.querySelector('.price-head').textContent = '—';
      el.currentLastDigit.textContent = '';
      el.currentLastDigit.classList.add('is-empty');
      el.liveDigitBadge.textContent = '—';
      el.spotDelta.textContent = '—';
      el.spotDelta.className = 'spot-delta tabular';
      el.lastTickTime.textContent = '—';
      return;
    }

    const latest = state.ticks[count - 1];
    const prev = count > 1 ? state.ticks[count - 2] : latest;
    const { head, digit } = formatQuote(latest.quote, state.pipSize);

    el.spotPrice.querySelector('.price-head').textContent = head;
    el.currentLastDigit.textContent = String(digit);
    el.currentLastDigit.classList.remove('is-empty');
    el.liveDigitBadge.textContent = String(digit);
    el.lastTickTime.textContent = formatEpochTime(latest.epoch);

    const diff = latest.quote - prev.quote;
    if (diff > 0) {
      el.spotDelta.textContent = `▲ +${diff.toFixed(state.pipSize)}`;
      el.spotDelta.className = 'spot-delta tabular is-up';
    } else if (diff < 0) {
      el.spotDelta.textContent = `▼ ${diff.toFixed(state.pipSize)}`;
      el.spotDelta.className = 'spot-delta tabular is-down';
    } else {
      el.spotDelta.textContent = `• ${(0).toFixed(state.pipSize)}`;
      el.spotDelta.className = 'spot-delta tabular';
    }

    if (flash) {
      el.currentLastDigit.classList.remove('flash');
      // Force reflow for crisp micro-animation on every incoming tick
      void el.currentLastDigit.offsetWidth;
      el.currentLastDigit.classList.add('flash');
      setTimeout(() => el.currentLastDigit.classList.remove('flash'), 240);
    }
  }

  function renderDigitTape() {
    const slice = state.ticks.slice(-TAPE_LENGTH);
    el.digitTape.innerHTML = '';
    if (slice.length === 0) return;

    const frag = document.createDocumentFragment();
    slice.forEach((t, idx) => {
      const span = document.createElement('span');
      span.className = 'tape-pill';
      if (idx === slice.length - 1) {
        span.classList.add('is-latest');
      } else if (t.digit === sim.digit) {
        span.classList.add('is-match');
      }
      span.textContent = String(t.digit);
      span.title = `${t.formatted} at ${formatEpochTime(t.epoch)}`;
      frag.appendChild(span);
    });
    el.digitTape.appendChild(frag);
    el.digitTape.scrollLeft = el.digitTape.scrollWidth;
  }

  function renderDigitDistribution() {
    const slice = state.ticks.slice(-state.windowSize);
    const total = slice.length;
    const latestDigit = total > 0 ? slice[total - 1].digit : null;

    const counts = new Array(10).fill(0);
    for (let i = 0; i < total; i++) {
      counts[slice[i].digit] += 1;
    }

    const pcts = counts.map((c) => (total > 0 ? (c / total) * 100 : 0));
    const maxPct = Math.max(...pcts, 0);
    const minPct = total > 0 ? Math.min(...pcts) : 0;
    // Scale bar axis dynamically so 10% baseline is always clearly visible and bars never clip
    const axisMax = Math.max(16, Math.ceil(maxPct / 2) * 2 + 2);
    const baselineBottom = (10 / axisMax) * 100;

    el.sampleCount.textContent = `${total} / ${state.windowSize}`;

    if (total > 0) {
      const maxDigit = pcts.indexOf(maxPct);
      const minDigit = pcts.indexOf(minPct);
      el.sampleMax.textContent = `d${maxDigit} (${maxPct.toFixed(1)}%)`;
      el.sampleMin.textContent = `d${minDigit} (${minPct.toFixed(1)}%)`;
    } else {
      el.sampleMax.textContent = '—';
      el.sampleMin.textContent = '—';
    }

    for (let d = 0; d <= 9; d++) {
      const col = digitCols[d];
      const pct = pcts[d];
      const heightPct = total > 0 ? Math.min(100, (pct / axisMax) * 100) : 0;

      col.fill.style.height = `${heightPct}%`;
      col.baseline.style.bottom = `${baselineBottom}%`;
      col.pct.textContent = `${pct.toFixed(1)}%`;
      col.count.textContent = String(counts[d]);

      const isCurrent = latestDigit === d;
      const isMax = total > 0 && pct === maxPct && maxPct !== minPct;
      const isMin = total > 0 && pct === minPct && maxPct !== minPct;

      col.root.classList.toggle('is-current', isCurrent);
      col.root.classList.toggle('is-sample-max', isMax);
      col.root.classList.toggle('is-sample-min', isMin);
      col.root.classList.toggle('is-selected-sim', sim.digit === d);
    }
  }

  // ---------------------------------------------------------------------------
  // Canvas Price Line Chart
  // ---------------------------------------------------------------------------
  let chartLayout = null;

  function renderPriceChart() {
    const canvas = el.priceChart;
    const rect = canvas.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const targetW = Math.round(rect.width * dpr);
    const targetH = Math.round(rect.height * dpr);
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }

    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, rect.width, rect.height);

    const series = state.ticks.slice(-state.windowSize);
    if (series.length < 2) {
      el.chartEmpty.hidden = false;
      el.chartSubtitle.textContent = `Waiting for ${state.symbol} tick history…`;
      el.rangeHigh.textContent = '—';
      el.rangeLow.textContent = '—';
      el.rangeDelta.textContent = '—';
      chartLayout = null;
      return;
    }

    el.chartEmpty.hidden = true;
    el.chartSubtitle.textContent = `${state.symbol} · Showing ${series.length} recent ticks`;

    let minVal = Infinity;
    let maxVal = -Infinity;
    for (let i = 0; i < series.length; i++) {
      const q = series[i].quote;
      if (q < minVal) minVal = q;
      if (q > maxVal) maxVal = q;
    }

    const first = series[0].quote;
    const last = series[series.length - 1].quote;
    const change = last - first;

    el.rangeHigh.textContent = maxVal.toFixed(state.pipSize);
    el.rangeLow.textContent = minVal.toFixed(state.pipSize);
    el.rangeDelta.textContent = `${change >= 0 ? '+' : ''}${change.toFixed(state.pipSize)}`;
    el.rangeDelta.style.color = change > 0 ? '#34d39e' : change < 0 ? '#f0606b' : '';

    const padTop = 18;
    const padBottom = 26;
    const padLeft = 10;
    const padRight = 72;
    const plotW = Math.max(40, rect.width - padLeft - padRight);
    const plotH = Math.max(40, rect.height - padTop - padBottom);

    const span = maxVal - minVal;
    const padY = span === 0 ? Math.pow(10, -state.pipSize) * 5 : span * 0.1;
    const yMin = minVal - padY;
    const yMax = maxVal + padY;

    const xFor = (i) => padLeft + (i / (series.length - 1)) * plotW;
    const yFor = (val) => padTop + (1 - (val - yMin) / (yMax - yMin)) * plotH;

    chartLayout = { series, padLeft, padTop, plotW, plotH, xFor, yFor, width: rect.width };

    // Horizontal grid lines + Y-axis labels
    const gridSteps = 4;
    ctx.font = '11px ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';

    for (let s = 0; s <= gridSteps; s++) {
      const ratio = s / gridSteps;
      const y = padTop + ratio * plotH;
      const val = yMax - ratio * (yMax - yMin);

      ctx.strokeStyle = 'rgba(226, 232, 240, 0.06)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(padLeft, Math.round(y) + 0.5);
      ctx.lineTo(padLeft + plotW, Math.round(y) + 0.5);
      ctx.stroke();

      ctx.fillStyle = '#6f7c91';
      ctx.fillText(val.toFixed(state.pipSize), padLeft + plotW + 8, y);
    }

    // X-axis time labels (start, mid, end)
    ctx.textBaseline = 'top';
    const xMarks = [
      { i: 0, align: 'left' },
      { i: Math.floor((series.length - 1) / 2), align: 'center' },
      { i: series.length - 1, align: 'right' },
    ];
    ctx.fillStyle = '#6f7c91';
    xMarks.forEach(({ i, align }) => {
      ctx.textAlign = align;
      ctx.fillText(formatEpochTime(series[i].epoch), xFor(i), padTop + plotH + 8);
    });

    // Line color matches net direction across displayed window
    const lineColor = change >= 0 ? '#22c58e' : '#f0606b';
    const grad = ctx.createLinearGradient(0, padTop, 0, padTop + plotH);
    if (change >= 0) {
      grad.addColorStop(0, 'rgba(34, 197, 142, 0.22)');
      grad.addColorStop(1, 'rgba(34, 197, 142, 0.0)');
    } else {
      grad.addColorStop(0, 'rgba(240, 96, 107, 0.20)');
      grad.addColorStop(1, 'rgba(240, 96, 107, 0.0)');
    }

    // Area fill
    ctx.beginPath();
    ctx.moveTo(xFor(0), padTop + plotH);
    for (let i = 0; i < series.length; i++) {
      ctx.lineTo(xFor(i), yFor(series[i].quote));
    }
    ctx.lineTo(xFor(series.length - 1), padTop + plotH);
    ctx.closePath();
    ctx.fillStyle = grad;
    ctx.fill();

    // Price line stroke
    ctx.beginPath();
    for (let i = 0; i < series.length; i++) {
      const x = xFor(i);
      const y = yFor(series[i].quote);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.strokeStyle = lineColor;
    ctx.lineWidth = series.length > 400 ? 1.35 : 1.85;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.stroke();

    // Current price dashed guide + live endpoint dot
    const lastX = xFor(series.length - 1);
    const lastY = yFor(last);

    ctx.save();
    ctx.setLineDash([3, 3]);
    ctx.strokeStyle = 'rgba(245, 166, 35, 0.35)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(padLeft, lastY);
    ctx.lineTo(padLeft + plotW, lastY);
    ctx.stroke();
    ctx.restore();

    ctx.beginPath();
    ctx.arc(lastX, lastY, 6.5, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(245, 166, 35, 0.22)';
    ctx.fill();

    ctx.beginPath();
    ctx.arc(lastX, lastY, 3.3, 0, Math.PI * 2);
    ctx.fillStyle = '#f5a623';
    ctx.fill();

    // Hover crosshair
    if (state.hoverIndex !== null && state.hoverIndex >= 0 && state.hoverIndex < series.length) {
      const idx = state.hoverIndex;
      const hx = xFor(idx);
      const hy = yFor(series[idx].quote);

      ctx.strokeStyle = 'rgba(226, 232, 240, 0.25)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(hx, padTop);
      ctx.lineTo(hx, padTop + plotH);
      ctx.stroke();

      ctx.beginPath();
      ctx.arc(hx, hy, 4, 0, Math.PI * 2);
      ctx.fillStyle = '#38bdf8';
      ctx.fill();
      ctx.strokeStyle = '#0b0e13';
      ctx.lineWidth = 1.5;
      ctx.stroke();

      const pt = series[idx];
      const { head, digit } = formatQuote(pt.quote, state.pipSize);
      el.chartTooltip.innerHTML = `${head}<span class="tt-digit">${digit}</span><span class="tt-time">${formatEpochTime(pt.epoch)} · Tick #${idx + 1}</span>`;
      el.chartTooltip.hidden = false;

      const tipW = el.chartTooltip.offsetWidth || 120;
      let left = hx + 12;
      if (left + tipW > rect.width - 6) left = hx - tipW - 12;
      if (left < 6) left = 6;
      const top = Math.max(8, Math.min(rect.height - 56, hy - 22));
      el.chartTooltip.style.left = `${left}px`;
      el.chartTooltip.style.top = `${top}px`;
    } else {
      el.chartTooltip.hidden = true;
    }
  }

  function handleChartPointer(clientX) {
    if (!chartLayout) return;
    const rect = el.priceChart.getBoundingClientRect();
    const x = clientX - rect.left;
    const ratio = (x - chartLayout.padLeft) / chartLayout.plotW;
    if (ratio < -0.02 || ratio > 1.02) {
      state.hoverIndex = null;
      renderPriceChart();
      return;
    }
    const clamped = Math.max(0, Math.min(1, ratio));
    state.hoverIndex = Math.round(clamped * (chartLayout.series.length - 1));
    renderPriceChart();
  }

  // ---------------------------------------------------------------------------
  // Paper-Only Matches Simulator
  // ---------------------------------------------------------------------------
  function setSimDigit(d) {
    if (!Number.isInteger(d) || d < 0 || d > 9) return;
    sim.digit = d;
    savePrefs();
    syncSimDigitUI();
    renderDigitDistribution();
    renderDigitTape();
  }

  function syncSimDigitUI() {
    el.simDigitReadout.textContent = String(sim.digit);
    digitPickBtns.forEach((btn, idx) => {
      const active = idx === sim.digit;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
  }

  function syncSimInputs() {
    const stakeVal = Number(el.simStake.value);
    if (isPositiveFinite(stakeVal)) {
      sim.stake = Math.min(10000, roundMoney(stakeVal));
    }
    const multVal = Number(el.simMultiplier.value);
    if (Number.isFinite(multVal) && multVal >= 1.01) {
      sim.multiplier = Math.min(100, Number(multVal.toFixed(2)));
    }
    savePrefs();
    renderPayoffPreview();
  }

  function renderPayoffPreview() {
    const winNet = roundMoney(sim.stake * (sim.multiplier - 1));
    const breakEven = (1 / sim.multiplier) * 100;
    el.simPayoffPreview.innerHTML =
      `Win: <strong class="pos">+${formatMoney(winNet)}</strong> · ` +
      `Loss: <strong class="neg">−${formatMoney(sim.stake)}</strong> · ` +
      `Break-even hit rate: <strong>${breakEven.toFixed(1)}%</strong>`;
  }

  function setSimMode(mode) {
    sim.mode = mode;
    if (mode === 'running') {
      el.simStatePill.textContent = 'Running · live ticks';
      el.simStatePill.className = 'sim-state-pill is-running';
      el.simToggleBtn.textContent = 'Pause simulation';
      el.simToggleBtn.classList.add('is-running');
    } else if (mode === 'armed') {
      el.simStatePill.textContent = 'Armed · next 1 tick';
      el.simStatePill.className = 'sim-state-pill is-armed';
      el.simToggleBtn.textContent = 'Start simulation';
      el.simToggleBtn.classList.remove('is-running');
    } else {
      el.simStatePill.textContent = 'Idle';
      el.simStatePill.className = 'sim-state-pill';
      el.simToggleBtn.textContent = 'Start simulation';
      el.simToggleBtn.classList.remove('is-running');
    }
  }

  function processSimulatorTick(tick) {
    if (sim.mode === 'idle') return;

    const won = tick.digit === sim.digit;
    const delta = won ? roundMoney(sim.stake * (sim.multiplier - 1)) : -sim.stake;

    sim.profit = roundMoney(sim.profit + delta);
    if (won) {
      sim.wins += 1;
      if (sim.currentStreakType === 'W') {
        sim.currentStreakLen += 1;
      } else {
        sim.currentStreakType = 'W';
        sim.currentStreakLen = 1;
      }
      if (sim.currentStreakLen > sim.bestWinStreak) sim.bestWinStreak = sim.currentStreakLen;
    } else {
      sim.losses += 1;
      if (sim.currentStreakType === 'L') {
        sim.currentStreakLen += 1;
      } else {
        sim.currentStreakType = 'L';
        sim.currentStreakLen = 1;
      }
      if (sim.currentStreakLen > sim.worstLossStreak) sim.worstLossStreak = sim.currentStreakLen;
    }

    sim.equity.push(sim.profit);
    if (sim.equity.length > 200) sim.equity.shift();

    sim.log.unshift({
      symbol: state.symbol,
      time: formatEpochTime(tick.epoch),
      formatted: tick.formatted,
      digit: tick.digit,
      pick: sim.digit,
      won,
      delta,
    });
    if (sim.log.length > MAX_SIM_LOG) sim.log.pop();

    if (sim.mode === 'armed') {
      setSimMode('idle');
    }

    renderSimMetrics();
  }

  function resetSimulator() {
    setSimMode('idle');
    sim.wins = 0;
    sim.losses = 0;
    sim.profit = 0;
    sim.currentStreakType = null;
    sim.currentStreakLen = 0;
    sim.bestWinStreak = 0;
    sim.worstLossStreak = 0;
    sim.equity = [0];
    sim.log = [];
    renderSimMetrics();
  }

  function renderSimMetrics() {
    const total = sim.wins + sim.losses;

    el.simProfit.textContent = formatMoney(sim.profit, true);
    el.simProfit.className = 'metric-val ' + (sim.profit > 0 ? 'pos' : sim.profit < 0 ? 'neg' : '');

    el.simRecord.textContent = `${sim.wins} / ${sim.losses}`;
    el.simWinRate.textContent = total > 0 ? `${((sim.wins / total) * 100).toFixed(1)}%` : '—';
    el.simStreak.textContent = sim.currentStreakType
      ? `${sim.currentStreakLen}${sim.currentStreakType} (${sim.bestWinStreak}W / ${sim.worstLossStreak}L)`
      : '—';
    el.simTradesTotal.textContent = `${total} ${total === 1 ? 'tick' : 'ticks'}`;

    if (sim.log.length === 0) {
      el.simLogBody.innerHTML =
        '<tr><td colspan="6" class="empty-row">Start simulation or arm 1 tick to record outcomes on incoming live ticks.</td></tr>';
    } else {
      const frag = document.createDocumentFragment();
      sim.log.forEach((row) => {
        const tr = document.createElement('tr');
        tr.title = `${row.symbol} at ${row.time}`;
        const head = row.formatted.slice(0, -1);
        const last = row.formatted.slice(-1);
        tr.innerHTML = `
          <td>${row.time}</td>
          <td>${head}<strong style="color:#f5a623">${last}</strong></td>
          <td>${row.digit}</td>
          <td>${row.pick}</td>
          <td><span class="result-tag ${row.won ? 'result-win' : 'result-loss'}">${row.won ? 'WIN' : 'LOSS'}</span></td>
          <td class="align-right ${row.won ? 'pos' : 'neg'}">${formatMoney(row.delta, true)}</td>
        `;
        frag.appendChild(tr);
      });
      el.simLogBody.innerHTML = '';
      el.simLogBody.appendChild(frag);
    }

    renderEquitySparkline();
  }

  function renderEquitySparkline() {
    const canvas = el.equityChart;
    const rect = canvas.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const targetW = Math.round(rect.width * dpr);
    const targetH = Math.round(rect.height * dpr);
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }

    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, rect.width, rect.height);

    const pts = sim.equity;
    const min = Math.min(0, ...pts);
    const max = Math.max(0, ...pts);
    const pad = 8;
    const w = rect.width - pad * 2;
    const h = rect.height - pad * 2;
    const range = max - min || 1;
    const yFor = (v) => pad + (1 - (v - min) / range) * h;

    // Zero baseline
    const y0 = yFor(0);
    ctx.strokeStyle = 'rgba(226, 232, 240, 0.14)';
    ctx.setLineDash([3, 3]);
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(pad, y0);
    ctx.lineTo(rect.width - pad, y0);
    ctx.stroke();
    ctx.setLineDash([]);

    if (pts.length < 2) return;

    const xFor = (i) => pad + (i / (pts.length - 1)) * w;
    const lastVal = pts[pts.length - 1];
    ctx.strokeStyle = lastVal >= 0 ? '#22c58e' : '#f0606b';
    ctx.lineWidth = 1.75;
    ctx.lineJoin = 'round';
    ctx.beginPath();
    for (let i = 0; i < pts.length; i++) {
      const x = xFor(i);
      const y = yFor(pts[i]);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(xFor(pts.length - 1), yFor(lastVal), 3, 0, Math.PI * 2);
    ctx.fillStyle = lastVal >= 0 ? '#22c58e' : '#f0606b';
    ctx.fill();
  }

  // ---------------------------------------------------------------------------
  // Event Binding
  // ---------------------------------------------------------------------------
  function bindEvents() {
    el.symbolTabs.forEach((tab) => {
      tab.addEventListener('click', () => switchSymbol(tab.dataset.symbol));
    });

    el.segBtns.forEach((btn) => {
      btn.addEventListener('click', () => setWindowSize(Number(btn.dataset.window)));
    });

    el.reconnectBtn.addEventListener('click', forceReconnect);
    el.errorRetryBtn.addEventListener('click', forceReconnect);

    // Chart hover / touch tooltip
    el.priceChart.addEventListener('mousemove', (e) => handleChartPointer(e.clientX));
    el.priceChart.addEventListener('mouseleave', () => {
      state.hoverIndex = null;
      renderPriceChart();
    });
    el.priceChart.addEventListener('touchmove', (e) => {
      if (e.touches && e.touches[0]) handleChartPointer(e.touches[0].clientX);
    }, { passive: true });
    el.priceChart.addEventListener('touchend', () => {
      state.hoverIndex = null;
      renderPriceChart();
    });

    // Simulator controls
    el.simStake.addEventListener('input', syncSimInputs);
    el.simMultiplier.addEventListener('input', syncSimInputs);

    document.querySelectorAll('[data-stake]').forEach((btn) => {
      btn.addEventListener('click', () => {
        el.simStake.value = Number(btn.dataset.stake).toFixed(2);
        syncSimInputs();
      });
    });

    document.querySelectorAll('[data-mult]').forEach((btn) => {
      btn.addEventListener('click', () => {
        el.simMultiplier.value = Number(btn.dataset.mult).toFixed(2);
        syncSimInputs();
      });
    });

    el.simToggleBtn.addEventListener('click', () => {
      syncSimInputs();
      setSimMode(sim.mode === 'running' ? 'idle' : 'running');
    });

    el.simStepBtn.addEventListener('click', () => {
      syncSimInputs();
      setSimMode('armed');
    });

    el.simResetBtn.addEventListener('click', resetSimulator);

    // Copy ticks.py command
    el.copyPyBtn.addEventListener('click', async () => {
      const cmd = el.pyCmd.textContent.trim();
      try {
        await navigator.clipboard.writeText(cmd);
        el.copyPyBtn.textContent = 'Copied';
      } catch {
        el.copyPyBtn.textContent = 'Select & copy';
      }
      setTimeout(() => {
        el.copyPyBtn.textContent = 'Copy';
      }, 1500);
    });

    // Network status events
    window.addEventListener('online', () => {
      if (state.connStatus !== 'connected') forceReconnect();
    });
    window.addEventListener('offline', () => {
      setConnectionStatus('error', 'Error', 'Your device is offline. Waiting for connection…');
    });

    // Graceful resize handling
    const ro = new ResizeObserver(() => {
      renderPriceChart();
      renderEquitySparkline();
    });
    ro.observe(el.priceChart);
    ro.observe(el.equityChart);

    window.addEventListener('beforeunload', () => {
      state.manualClose = true;
      clearTimers();
      if (state.ws) {
        try {
          state.ws.close();
        } catch {
          // Ignore
        }
      }
    });
  }

  // ---------------------------------------------------------------------------
  // Boot
  // ---------------------------------------------------------------------------
  buildDigitDistribution();
  buildSimDigitPicker();
  syncControlsFromState();
  bindEvents();
  renderAll(false);
  connect();
})();

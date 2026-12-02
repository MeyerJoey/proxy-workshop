/*
 * MTG Proxy Cost Calculator — CryCry Method.
 * Zero dependencies. Sections: presets · decklist · state · domain math · rendering · persistence · events.
 */
(() => {
  'use strict';

  const STORAGE_KEY = 'mtg-proxy-cost-calculator:v1';

  const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
  const usdUnit = new Intl.NumberFormat('en-US', {
    style: 'currency', currency: 'USD', minimumFractionDigits: 4, maximumFractionDigits: 4,
  });
  const pct = (n) => `${n.toFixed(1)}%`;

  /* ---------- Presets ---------- */

  const BASE_DEFAULTS = {
    presetId: 'nonfoil',
    deckSize: 60,
    deckFromList: true,
    decklist: '',
    artMode: 'full',
    cardsPerSheet: 9,
    bufferPct: 5,
    doubleSided: true,
    paperPrice: 18.99,
    paperCount: 100,
    laminationEnabled: true,
    pouchPrice: 14.99,
    pouchCount: 100,
    inkPrice: 65,
    inkYield: 1500,
    sleevesEnabled: false,
    sleevePrice: 10.99,
    sleeveCount: 100,
    equipmentEnabled: false,
    lifetimeCards: 2000,
    printerPrice: 500,
    laminatorPrice: 35,
    cutterPrice: 40,
    cornerPrice: 10,
    benchmarkPerCard: 0.75,
    // Time & labor (rough defaults; tune to how fast you actually work)
    hourlyRate: 20,
    setupMinutes: 10,
    printMinPerSheet: 0.5,
    laminateMinPerSheet: 1,
    cutSecPerCard: 10,
    sortSecPerCard: 3,
    cornersEnabled: false,
    cornerSecPerCard: 4,
    sleeveSecPerCard: 5,
  };

  const PRESETS = {
    nonfoil: {
      label: 'CryCry Non-Foil Laminated',
      values: {
        cardsPerSheet: 9, doubleSided: true,
        paperPrice: 18.99, paperCount: 100,
        laminationEnabled: true, pouchPrice: 14.99, pouchCount: 100,
      },
    },
    foil: {
      label: 'CryCry Foil Laminated',
      values: {
        cardsPerSheet: 9, doubleSided: false,
        paperPrice: 24.99, paperCount: 50,
        laminationEnabled: true, pouchPrice: 14.99, pouchCount: 100,
      },
    },
    cardstock: {
      label: 'No-Lamination Cardstock (ProxyJak-style)',
      values: {
        cardsPerSheet: 9, doubleSided: false,
        paperPrice: 29.99, paperCount: 50,
        laminationEnabled: false,
      },
    },
    custom: {
      label: 'Custom Setup',
      values: {
        cardsPerSheet: 9, doubleSided: false,
        paperPrice: 0, paperCount: 0,
        laminationEnabled: true, pouchPrice: 0, pouchCount: 0,
        inkPrice: 0, inkYield: 0,
      },
    },
  };

  const BOOLEAN_KEYS = new Set([
    'doubleSided', 'laminationEnabled', 'sleevesEnabled', 'equipmentEnabled',
    'deckFromList', 'cornersEnabled',
  ]);

  const defaultsFor = (presetId) => ({
    ...BASE_DEFAULTS,
    ...PRESETS[presetId].values,
    presetId,
  });

  /* ---------- Decklist parsing (pure) ---------- */

  const HEADER_RE = /^(deck|main|maindeck|mainboard|sideboard|sb|commander|companion|maybeboard|maybe|lands?|tokens?)\s*:?\s*$/i;

  // Accepts "4 Lightning Bolt", "4x Lightning Bolt", "SB: 2 Negate", and "Name (SET) 123" exports.
  // Lines with no quantity count as one copy and are reported in `assumed`.
  function parseDecklist(text) {
    const entries = [];
    const assumed = [];
    String(text || '').split(/\r?\n/).forEach((raw) => {
      let line = raw.trim();
      if (!line || line.startsWith('//') || line.startsWith('#') || HEADER_RE.test(line)) return;
      line = line.replace(/^SB:\s*/i, '');

      const match = line.match(/^(\d+)\s*[xX]?\s+(.+)$/);
      let qty = 1;
      let name = line;
      if (match) {
        qty = parseInt(match[1], 10);
        name = match[2];
      } else {
        assumed.push(line);
      }
      name = name.replace(/^\[[^\]]*\]\s*/, '')                 // "[SET]" prefix from mtgtop8 .dec files
        .replace(/\s*\([A-Za-z0-9]{2,6}\)\s*[\w-]*$/, '')        // "(SET) 123" suffix from other exports
        .trim();
      if (qty > 0 && name) entries.push({ qty, name });
    });

    const total = entries.reduce((sum, e) => sum + e.qty, 0);
    const unique = new Set(entries.map((e) => e.name.toLowerCase())).size;
    return { entries, total, unique, assumed };
  }

  /* ---------- Domain math (pure) ---------- */

  const nonNeg = (n) => (Number.isFinite(n) && n > 0 ? n : 0);
  const unitCost = (price, count) => (nonNeg(count) > 0 ? nonNeg(price) / nonNeg(count) : 0);

  function computeLabor(s, r) {
    const deck = r.deck;
    const steps = [
      { key: 'setup', label: 'Setup & teardown', minutes: deck > 0 ? nonNeg(s.setupMinutes) : 0 },
      { key: 'print', label: 'Printing & feeding', minutes: r.sheets * nonNeg(s.printMinPerSheet) },
      { key: 'laminate', label: 'Laminating', minutes: s.laminationEnabled ? r.pouches * nonNeg(s.laminateMinPerSheet) : 0 },
      { key: 'cut', label: 'Cutting', minutes: deck * nonNeg(s.cutSecPerCard) / 60 },
      { key: 'corners', label: 'Rounding corners', minutes: s.cornersEnabled ? deck * nonNeg(s.cornerSecPerCard) / 60 : 0 },
      { key: 'sleeve', label: 'Sleeving', minutes: s.sleevesEnabled ? deck * nonNeg(s.sleeveSecPerCard) / 60 : 0 },
      { key: 'sort', label: 'Sorting & checking', minutes: deck * nonNeg(s.sortSecPerCard) / 60 },
    ];
    const totalMinutes = steps.reduce((sum, step) => sum + step.minutes, 0);
    const cost = (totalMinutes / 60) * nonNeg(s.hourlyRate);
    const perCard = (amount) => (deck > 0 ? amount / deck : 0);
    return {
      steps,
      totalMinutes,
      cost,
      perCard: perCard(cost),
      withTotal: r.total + cost,
      withPerCard: perCard(r.total + cost),
    };
  }

  function compute(s) {
    const deck = Math.floor(nonNeg(s.deckSize));
    const perSheet = Math.floor(nonNeg(s.cardsPerSheet));
    const slotsNeeded = deck * (1 + nonNeg(s.bufferPct) / 100);
    // toFixed guards against float noise (e.g. 63.00000000000001 / 9) before rounding up.
    const sheets = deck > 0 && perSheet > 0
      ? Math.ceil(Number((slotsNeeded / perSheet).toFixed(6)))
      : 0;
    const pouches = s.laminationEnabled ? sheets : 0;
    const sleeves = s.sleevesEnabled ? deck : 0;

    const paperUnit = unitCost(s.paperPrice, s.paperCount);
    const pouchUnit = unitCost(s.pouchPrice, s.pouchCount);
    const inkPerPage = unitCost(s.inkPrice, s.inkYield);
    const sleeveUnit = unitCost(s.sleevePrice, s.sleeveCount);
    const sidesPerSheet = s.doubleSided ? 2 : 1;
    const inkPerSheet = inkPerPage * sidesPerSheet;

    const costs = {
      paper: sheets * paperUnit,
      lamination: pouches * pouchUnit,
      ink: sheets * inkPerSheet,
      sleeves: sleeves * sleeveUnit,
    };
    const consumables = costs.paper + costs.lamination + costs.ink + costs.sleeves;

    const hardware = nonNeg(s.printerPrice) + nonNeg(s.laminatorPrice)
      + nonNeg(s.cutterPrice) + nonNeg(s.cornerPrice);
    const equipPerCard = nonNeg(s.lifetimeCards) > 0 ? hardware / nonNeg(s.lifetimeCards) : 0;
    costs.equipment = s.equipmentEnabled ? equipPerCard * deck : 0;

    const total = consumables + costs.equipment;
    const perCard = (amount) => (deck > 0 ? amount / deck : 0);
    const benchmark = nonNeg(s.benchmarkPerCard);
    const commercialTotal = deck * benchmark;
    const consumablesPerCard = perCard(consumables);

    let breakEven;
    if (!s.equipmentEnabled) {
      breakEven = { kind: 'disabled' };
    } else if (hardware <= 0) {
      breakEven = { kind: 'no-hardware' };
    } else {
      const margin = benchmark - consumablesPerCard;
      breakEven = margin > 0
        ? { kind: 'cards', cards: Math.ceil(hardware / margin) }
        : { kind: 'never' };
    }

    const result = {
      deck, sheets, pouches, sleeves, slots: sheets * perSheet,
      paperUnit, pouchUnit, inkPerPage, inkPerSheet, sleeveUnit,
      costs, consumables, total, hardware, equipPerCard, benchmark,
      consumablesPerCard,
      allInPerCard: perCard(total),
      commercialTotal,
      savings: commercialTotal - total,
      breakEven,
    };
    result.labor = computeLabor(s, result);
    return result;
  }

  /* ---------- State & persistence ---------- */

  function loadState() {
    const state = defaultsFor(BASE_DEFAULTS.presetId);
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null');
      if (saved && typeof saved === 'object') {
        Object.keys(BASE_DEFAULTS).forEach((key) => {
          const value = saved[key];
          if (key === 'presetId') {
            if (typeof value === 'string' && PRESETS[value]) state.presetId = value;
          } else if (key === 'decklist' || key === 'artMode') {
            if (typeof value === 'string') state[key] = value;
          } else if (BOOLEAN_KEYS.has(key)) {
            if (typeof value === 'boolean') state[key] = value;
          } else if (typeof value === 'number' && Number.isFinite(value)) {
            state[key] = value;
          }
        });
      }
    } catch (err) {
      // Corrupt or unavailable storage: fall back to defaults.
    }
    return state;
  }

  let state = loadState();

  function saveState() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch (err) {
      // Storage may be full or blocked (private mode); the calculator still works.
    }
  }

  /* ---------- DOM helpers ---------- */

  const $ = (id) => document.getElementById(id);
  const fields = document.querySelectorAll('[data-field]');
  const deckChips = document.querySelectorAll('[data-deck]');
  const presetSelect = $('preset');
  const statusEl = $('status');
  let statusTimer = null;

  function setStatus(message) {
    statusEl.textContent = message;
    clearTimeout(statusTimer);
    statusTimer = setTimeout(() => { statusEl.textContent = ''; }, 2500);
  }

  function parseNumber(raw) {
    const n = parseFloat(raw);
    return Number.isFinite(n) ? n : 0;
  }

  /* ---------- Rendering ---------- */

  // Writes only the deck-size controls, so typing in the decklist never resets its cursor.
  function syncDeckControls() {
    $('deckSize').value = String(state.deckSize);
    deckChips.forEach((chip) => {
      chip.classList.toggle('is-active', Number(chip.dataset.deck) === state.deckSize);
    });
  }

  function syncInputs() {
    fields.forEach((el) => {
      const value = state[el.dataset.field];
      if (el.type === 'checkbox') el.checked = Boolean(value);
      else el.value = String(value);
    });
    presetSelect.value = state.presetId;
    syncDeckControls();
  }

  function syncFieldStates() {
    document.querySelectorAll('[data-requires]').forEach((el) => {
      const enabled = Boolean(state[el.dataset.requires]);
      el.disabled = !enabled;
      const wrapper = el.closest('.field');
      if (wrapper) wrapper.classList.toggle('is-disabled', !enabled);
    });
    $('equipment-status').textContent = state.equipmentEnabled ? 'On' : 'Off';
    $('equipment-status').classList.toggle('is-on', state.equipmentEnabled);
  }

  function setUnitHint(name, text) {
    document.querySelector(`[data-unit="${name}"]`).textContent = text;
  }

  function renderUnitHints(r) {
    setUnitHint('paper', r.paperUnit > 0
      ? `= ${usdUnit.format(r.paperUnit)} per sheet`
      : 'Enter pack price and sheets per pack.');
    setUnitHint('pouch', state.laminationEnabled
      ? (r.pouchUnit > 0
        ? `= ${usdUnit.format(r.pouchUnit)} per pouch`
        : 'Enter pack price and pouches per pack.')
      : 'Laminating is off: no pouches counted.');
    setUnitHint('ink', r.inkPerPage > 0
      ? `= ${usdUnit.format(r.inkPerPage)} per page · ${usdUnit.format(r.inkPerSheet)} per sheet`
      : 'Enter set price and pages per set.');
    setUnitHint('sleeve', state.sleevesEnabled
      ? (r.sleeveUnit > 0
        ? `= ${usdUnit.format(r.sleeveUnit)} per sleeve`
        : 'Enter pack price and sleeves per pack.')
      : 'Sleeves are off: not counted.');
  }

  function renderDecklist() {
    const list = parseDecklist(state.decklist);
    const summary = $('decklist-summary');
    summary.textContent = list.total > 0
      ? `${list.total.toLocaleString('en-US')} cards · ${list.unique.toLocaleString('en-US')} unique`
      : 'Paste a list to estimate time. Lines like "4 Lightning Bolt" work; headers and // comments are ignored.';

    const warnings = $('decklist-warnings');
    warnings.replaceChildren(...list.assumed.slice(0, 5).map((line) => {
      const li = document.createElement('li');
      li.textContent = `Read as 1 copy: "${line}"`;
      return li;
    }));
  }

  const BREAKDOWN = [
    { key: 'paper', label: 'Paper / sticker', color: '--c-paper', enabled: () => true },
    { key: 'lamination', label: 'Lamination', color: '--c-lam', enabled: () => state.laminationEnabled },
    { key: 'ink', label: 'Ink', color: '--c-ink', enabled: () => true },
    { key: 'sleeves', label: 'Sleeves', color: '--c-sleeves', enabled: () => state.sleevesEnabled },
    { key: 'equipment', label: 'Equipment (amortized)', color: '--c-equip', enabled: () => state.equipmentEnabled },
  ];

  function renderBreakdown(r) {
    const total = r.total;
    const bar = $('stack-bar');
    const body = $('breakdown-body');
    bar.innerHTML = '';
    body.innerHTML = '';

    BREAKDOWN.forEach((item) => {
      const cost = r.costs[item.key];
      const share = total > 0 ? (cost / total) * 100 : 0;
      const enabled = item.enabled();

      const seg = document.createElement('span');
      seg.className = 'seg';
      seg.style.width = `${share}%`;
      seg.style.background = `var(${item.color})`;
      seg.title = `${item.label}: ${usd.format(cost)} (${pct(share)})`;
      bar.appendChild(seg);

      const row = document.createElement('tr');
      if (!enabled) row.classList.add('is-off');
      row.innerHTML = `
        <th scope="row"><span class="swatch" style="background:var(${item.color})"></span>${item.label}${enabled ? '' : ' (off)'}</th>
        <td class="num">${usd.format(cost)}</td>
        <td class="num">${pct(share)}</td>`;
      body.appendChild(row);
    });

    $('bd-total').textContent = usd.format(total);
    $('bd-total-pct').textContent = total > 0 ? '100.0%' : '0.0%';
  }

  function formatDuration(minutes) {
    const whole = Math.round(minutes);
    const h = Math.floor(whole / 60);
    const m = whole % 60;
    return h > 0 ? `${h}h ${m}m` : `${m}m`;
  }

  function renderLabor(r) {
    const lab = r.labor;
    const hasDeck = r.deck > 0;
    $('lab-time').textContent = formatDuration(lab.totalMinutes);
    $('lab-cost').textContent = usd.format(lab.cost);
    $('lab-per-card').textContent = hasDeck ? `${usd.format(lab.perCard)} / card` : '$0.00 / card';
    $('lab-total').textContent = usd.format(lab.withTotal);
    $('lab-total-sub').textContent = hasDeck
      ? `${usd.format(lab.withPerCard)} / card including labor`
      : 'Enter a deck or paste a list.';
    $('lab-rate').textContent = `At ${usd.format(nonNeg(state.hourlyRate))}/hr`;

    const body = $('labor-body');
    body.innerHTML = '';
    lab.steps.forEach((step) => {
      const row = document.createElement('tr');
      if (step.minutes === 0) row.classList.add('is-off');
      row.innerHTML = `<th scope="row">${step.label}</th><td class="num">${formatDuration(step.minutes)}</td>`;
      body.appendChild(row);
    });
  }

  function breakEvenText(be) {
    switch (be.kind) {
      case 'cards': return `${be.cards.toLocaleString('en-US')} cards`;
      case 'never': return 'Never at this benchmark';
      case 'no-hardware': return 'No hardware cost';
      default: return 'Equipment off';
    }
  }

  function breakEvenNote(be) {
    switch (be.kind) {
      case 'cards': return 'Cards printed at home before the hardware cost is recovered by your per-card savings.';
      case 'never': return 'Your consumables cost per card is at or above the commercial benchmark, so home printing never pays off.';
      case 'no-hardware': return 'Enter hardware prices to calculate break-even.';
      default: return 'Turn on equipment amortization to calculate break-even.';
    }
  }

  function render() {
    const r = compute(state);
    const hasDeck = r.deck > 0;

    renderDecklist();
    renderUnitHints(r);

    $('out-cpc').textContent = `${usd.format(r.consumablesPerCard)} / card`;
    $('out-cpc-sub').textContent = hasDeck
      ? `${usd.format(r.consumables)} in consumables over ${r.deck.toLocaleString('en-US')} cards`
      : 'Enter a deck size to see per-card cost.';

    $('out-total').textContent = usd.format(r.total);
    $('out-total-sub').textContent = state.equipmentEnabled
      ? `Consumables ${usd.format(r.consumables)} + equipment ${usd.format(r.costs.equipment)}`
      : `Consumables only (${pct(nonNeg(state.bufferPct))} buffer applied)`;

    if (state.equipmentEnabled) {
      $('out-allin').textContent = hasDeck ? `${usd.format(r.allInPerCard)} / card` : '$0.00 / card';
      $('out-allin-sub').textContent = `Includes ${usd.format(r.equipPerCard)} hardware per card`;
    } else {
      $('out-allin').textContent = '—';
      $('out-allin-sub').textContent = 'Turn on equipment amortization to include hardware.';
    }

    $('out-sheets').textContent = `${r.sheets.toLocaleString('en-US')} ${r.sheets === 1 ? 'sheet' : 'sheets'}`;
    const pouchText = state.laminationEnabled
      ? `${r.pouches.toLocaleString('en-US')} pouches`
      : 'No lamination';
    const sleeveText = state.sleevesEnabled ? ` · ${r.sleeves.toLocaleString('en-US')} sleeves` : '';
    $('out-pouches').textContent = `${pouchText}${sleeveText} · ${r.slots} card slots`;

    renderLabor(r);
    renderBreakdown(r);
    renderShopList(state, r);

    $('sv-commercial').textContent = usd.format(r.commercialTotal);
    $('sv-home').textContent = usd.format(r.total);
    const saved = $('sv-saved');
    saved.textContent = usd.format(r.savings);
    saved.classList.toggle('is-negative', r.savings < 0);
    $('sv-breakeven').textContent = breakEvenText(r.breakEven);
    $('sv-note').textContent = breakEvenNote(r.breakEven);
  }

  /* ---------- Copy summary ---------- */

  function buildSummary(s, r) {
    const rows = BREAKDOWN
      .filter((item) => item.enabled())
      .map((item) => {
        const cost = r.costs[item.key];
        const share = r.total > 0 ? (cost / r.total) * 100 : 0;
        return `  ${item.label.padEnd(24)} ${usd.format(cost).padStart(10)}  ${pct(share).padStart(6)}`;
      });
    const laborRows = r.labor.steps
      .filter((step) => step.minutes > 0)
      .map((step) => `  ${step.label.padEnd(24)} ${formatDuration(step.minutes).padStart(10)}`);

    let breakEven = breakEvenText(r.breakEven);
    if (r.breakEven.kind === 'cards') breakEven = `${r.breakEven.cards} cards`;

    return [
      'MTG Proxy Cost Summary (CryCry Method)',
      `Workflow:        ${PRESETS[s.presetId].label}`,
      `Deck size:       ${r.deck} cards (+${nonNeg(s.bufferPct)}% buffer)`,
      `Cards per sheet: ${s.cardsPerSheet}`,
      `Double-sided:    ${s.doubleSided ? 'Yes' : 'No'}`,
      `Sheets:          ${r.sheets}`,
      `Pouches:         ${s.laminationEnabled ? r.pouches : 'n/a (no lamination)'}`,
      '',
      `Cost per card (consumables): ${usd.format(r.consumablesPerCard)}`,
      `Total batch cost:            ${usd.format(r.total)}`,
      `All-in cost per card:        ${s.equipmentEnabled ? usd.format(r.allInPerCard) : 'n/a (equipment off)'}`,
      '',
      'Breakdown:',
      ...rows,
      '',
      `Time: ${formatDuration(r.labor.totalMinutes)} at ${usd.format(nonNeg(s.hourlyRate))}/hr = ${usd.format(r.labor.cost)} labor`,
      ...laborRows,
      `Total incl. labor:           ${usd.format(r.labor.withTotal)} (${usd.format(r.labor.withPerCard)}/card)`,
      '',
      `Commercial (${usd.format(r.benchmark)}/card): ${usd.format(r.commercialTotal)}`,
      `Total saved:                 ${usd.format(r.savings)}`,
      `Break-even:                  ${breakEven}`,
    ].join('\n');
  }

  function fallbackCopy(text) {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (err) { ok = false; }
    area.remove();
    return ok;
  }

  async function copySummary() {
    const text = buildSummary(state, compute(state));
    try {
      await navigator.clipboard.writeText(text);
      setStatus('Cost summary copied to clipboard.');
    } catch (err) {
      setStatus(fallbackCopy(text)
        ? 'Cost summary copied to clipboard.'
        : 'Copy failed: clipboard is blocked in this browser.');
    }
  }

  /* ---------- Printable summary (Print / Save as PDF) ---------- */

  const esc = (value) => String(value).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));

  // Builds a two-column-free, print-friendly table. First column is text; the rest are right-aligned.
  function printTable(headers, rows) {
    const head = `<tr>${headers.map((h, i) => `<th${i ? ' class="num"' : ''}>${esc(h)}</th>`).join('')}</tr>`;
    const body = rows.map((row) => `<tr>${row.map((cell, i) => `<td${i ? ' class="num"' : ''}>${esc(cell)}</td>`).join('')}</tr>`).join('');
    return `<table><thead>${head}</thead><tbody>${body}</tbody></table>`;
  }

  function buildPrintSheet(s, r) {
    const list = parseDecklist(s.decklist);
    const date = new Date().toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' });
    const shareOf = (cost) => (r.total > 0 ? pct((cost / r.total) * 100) : pct(0));

    const costRows = BREAKDOWN
      .filter((item) => item.enabled())
      .map((item) => [item.label, usd.format(r.costs[item.key]), shareOf(r.costs[item.key])]);

    const laborRows = r.labor.steps
      .filter((step) => step.minutes > 0)
      .map((step) => [step.label, formatDuration(step.minutes)]);

    const deckRows = list.entries.map((e) => [`${e.qty}×`, e.name]);
    const deckTable = deckRows.length
      ? `<table><thead><tr><th>Qty</th><th>Card</th></tr></thead><tbody>${deckRows.map(([q, n]) => `<tr><td>${esc(q)}</td><td>${esc(n)}</td></tr>`).join('')}</tbody></table>`
      : '<p>No decklist entered.</p>';

    const kv = (rows) => `<table class="kv-print">${rows.map(([k, v]) => `<tr><th>${esc(k)}</th><td class="num">${esc(v)}</td></tr>`).join('')}</table>`;

    return `
      <header class="print-head">
        <h1>MTG Proxy Print Summary</h1>
        <p>${esc(PRESETS[s.presetId].label)} · CryCry Method · ${esc(date)}</p>
      </header>

      <section>
        <h2>Batch</h2>
        ${kv([
          ['Deck size', `${r.deck} cards (+${nonNeg(s.bufferPct)}% spoilage buffer)`],
          ['Cards per sheet', String(s.cardsPerSheet)],
          ['Double-sided printing', s.doubleSided ? 'Yes' : 'No'],
          ['Sheets to print', String(r.sheets)],
          ['Laminating pouches', s.laminationEnabled ? String(r.pouches) : 'Not laminated'],
          ['Sleeves', s.sleevesEnabled ? String(r.sleeves) : 'Not counted'],
        ])}
      </section>

      <section>
        <h2>Cost</h2>
        ${kv([
          ['Cost per card (consumables)', usd.format(r.consumablesPerCard)],
          ['Total batch cost', usd.format(r.total)],
          ['All-in cost per card', s.equipmentEnabled ? usd.format(r.allInPerCard) : 'Equipment amortization off'],
        ])}
        ${printTable(['Category', 'Cost', 'Share'], costRows)}
      </section>

      <section>
        <h2>Time &amp; labor</h2>
        ${kv([
          ['Hourly rate', `${usd.format(nonNeg(s.hourlyRate))}/hr`],
          ['Hands-on time', formatDuration(r.labor.totalMinutes)],
          ['Labor cost', usd.format(r.labor.cost)],
          ['Total incl. labor', `${usd.format(r.labor.withTotal)} (${usd.format(r.labor.withPerCard)}/card)`],
        ])}
        ${printTable(['Step', 'Time'], laborRows)}
      </section>

      <section>
        <h2>Savings vs. commercial</h2>
        ${kv([
          [`Commercial cost at ${usd.format(r.benchmark)}/card`, usd.format(r.commercialTotal)],
          ['Home print cost', usd.format(r.total)],
          ['Total saved', usd.format(r.savings)],
          ['Break-even', r.breakEven.kind === 'cards' ? `${r.breakEven.cards} cards` : breakEvenText(r.breakEven)],
        ])}
      </section>

      <section>
        <h2>Decklist${list.total ? ` · ${list.total} cards, ${list.unique} unique` : ''}</h2>
        ${deckTable}
      </section>

      <footer class="print-foot">
        <p>Estimates only. Prices, page yields, and time per step are the values entered in the calculator.</p>
      </footer>`;
  }

  // Sets a body class so print CSS shows only the matching section, then prints.
  function printMode(modeClass, title, onDone) {
    const previousTitle = document.title;
    document.title = title; // browsers use the document title as the default PDF file name
    document.body.classList.add(modeClass);
    window.addEventListener('afterprint', () => {
      document.title = previousTitle;
      document.body.classList.remove(modeClass);
      if (onDone) onDone();
    }, { once: true });
    window.print();
  }

  const todayIso = () => new Date().toISOString().slice(0, 10);

  function printSummary() {
    const sheet = $('print-sheet');
    sheet.innerHTML = buildPrintSheet(state, compute(state));
    printMode('print-summary', `Proxy Summary - ${PRESETS[state.presetId].label} - ${todayIso()}`,
      () => { sheet.innerHTML = ''; });
  }

  /* ---------- Card art (Scryfall API, free, no key) ---------- */

  const SCRYFALL_COLLECTION_URL = 'https://api.scryfall.com/cards/collection';
  const SCRYFALL_BATCH_SIZE = 75; // the collection endpoint accepts up to 75 identifiers per request
  const SCRYFALL_DELAY_MS = 100;  // Scryfall asks clients to pause 50–100 ms between requests
  const artByName = new Map();    // lowercase name -> { name, full, crop } or null when not found
  let artLoading = false;

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const setArtStatus = (message) => { $('art-status').textContent = message; };

  // One entry per physical card, in list order.
  function expandCopies(list) {
    const copies = [];
    list.entries.forEach((entry) => {
      for (let i = 0; i < entry.qty; i += 1) copies.push(entry.name);
    });
    return copies;
  }

  // Everything printed on a card face, from one Scryfall card (or the front face of a double-faced card).
  function artFromCard(card) {
    const images = card.image_uris || ((card.card_faces || [])[0] || {}).image_uris;
    if (!images) return null;
    const faces = card.card_faces || [];
    const face = faces[0] || card;
    const isLand = /\bLand\b/.test(card.type_line || face.type_line || '');
    let pt = '';
    if (face.power && face.toughness) pt = `${face.power}/${face.toughness}`;
    else if (face.loyalty) pt = `Loyalty ${face.loyalty}`;
    return {
      name: card.name,
      full: images.large || images.normal,
      crop: images.art_crop || images.normal,
      thumb: images.normal || images.large,
      faceName: face.name || card.name,
      manaCost: card.mana_cost || face.mana_cost || '',
      typeLine: face.type_line || card.type_line || '',
      oracle: card.oracle_text || face.oracle_text || '',
      pt,
      // Lands are coloured by what they produce; other cards by colour identity.
      colors: isLand ? (card.produced_mana || face.produced_mana || []) : (card.color_identity || []),
    };
  }

  const FRAME_COLORS = { W: '#f8f6d8', U: '#aae0fa', B: '#bab1ab', R: '#f9aa8f', G: '#9bd3ae' };

  // Colourless grey, one colour, two colours blended, or gold for three or more.
  function frameBackground(colors) {
    const known = colors.filter((c) => FRAME_COLORS[c]);
    if (!known.length) return '#e6e2d6';
    if (known.length === 1) return FRAME_COLORS[known[0]];
    if (known.length === 2) return `linear-gradient(135deg, ${FRAME_COLORS[known[0]]} 50%, ${FRAME_COLORS[known[1]]} 50%)`;
    return '#e6cf6e';
  }

  // A printable card face with no art: name, cost, type, rules text, and power/toughness.
  function textCardElement(art) {
    const card = document.createElement('div');
    card.className = 'text-card';
    card.style.background = frameBackground(art.colors || []);

    const title = document.createElement('div');
    title.className = 'tc-title';
    title.innerHTML = `<span class="tc-name">${esc(art.faceName || art.name)}</span><span class="tc-cost">${manaPips(art.manaCost)}</span>`;

    const type = document.createElement('div');
    type.className = 'tc-type';
    type.textContent = art.typeLine;

    const text = document.createElement('div');
    text.className = 'tc-text fit-text';
    text.innerHTML = manaPips(art.oracle).replace(/\n/g, '<br>');

    card.append(title, type, text);
    if (art.pt) {
      const pt = document.createElement('div');
      pt.className = 'tc-pt';
      pt.textContent = art.pt;
      card.appendChild(pt);
    }
    return card;
  }

  // Shrinks rules text until it fits its box on the card (down to 4.5px).
  function fitTextBoxes() {
    document.querySelectorAll('#art-sheet .fit-text').forEach((el) => {
      if (!el.clientHeight) return;
      let size = 8;
      el.style.fontSize = `${size}px`;
      while (el.scrollHeight > el.clientHeight && size > 4.5) {
        size -= 0.5;
        el.style.fontSize = `${size}px`;
      }
    });
  }

  async function fetchArt(names) {
    const unique = [...new Map(names.map((name) => [name.toLowerCase(), name])).values()];
    for (let i = 0; i < unique.length; i += SCRYFALL_BATCH_SIZE) {
      const chunk = unique.slice(i, i + SCRYFALL_BATCH_SIZE);
      const response = await fetch(SCRYFALL_COLLECTION_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ identifiers: chunk.map((name) => ({ name })) }),
      });
      if (!response.ok) throw new Error(`Scryfall responded ${response.status}`);
      const json = await response.json();

      (json.data || []).forEach((card) => {
        const art = artFromCard(card);
        const faces = card.card_faces || [];
        [card.name, ...faces.map((face) => face.name)]
          .forEach((key) => artByName.set(key.toLowerCase(), art));
        // Mana cost for the card's top strip; double-faced cards show both faces' costs.
        manaByName.set(card.name.toLowerCase(),
          card.mana_cost || faces.map((face) => face.mana_cost || '').join(' // '));
        faces.forEach((face) => manaByName.set(face.name.toLowerCase(), face.mana_cost || ''));
        statByName.set(card.name.toLowerCase(), statLine(card));
        faces.forEach((face) => statByName.set(face.name.toLowerCase(), statLine(face)));
        typeByName.set(card.name.toLowerCase(), mainType(card));
        faces.forEach((face) => typeByName.set(face.name.toLowerCase(), mainType(face)));
        if (/land/i.test(mainType(card))) landByName.set(card.name.toLowerCase(), landInfo(card));
      });
      chunk.forEach((name) => {
        const key = name.toLowerCase();
        if (!artByName.has(key)) artByName.set(key, null);
      });

      if (i + SCRYFALL_BATCH_SIZE < unique.length) await sleep(SCRYFALL_DELAY_MS);
    }
  }

  // Lays the cards out in sheets of cardsPerSheet (3 columns), matching the cost math.
  function renderArtSheet(s) {
    const copies = expandCopies(parseDecklist(s.decklist));
    const perPage = Math.max(1, Math.floor(nonNeg(s.cardsPerSheet)) || 9);
    const body = $('art-sheet-body');
    body.replaceChildren();

    for (let i = 0; i < copies.length; i += perPage) {
      const page = document.createElement('div');
      page.className = 'art-page';
      copies.slice(i, i + perPage).forEach((name) => {
        const cell = document.createElement('div');
        const key = name.toLowerCase();
        cell.className = 'art-card';
        cell.tabIndex = 0;
        cell.setAttribute('role', 'button');
        cell.setAttribute('aria-label', `Choose printing for ${name}`);
        cell.dataset.name = name;
        if (artOverride.has(key)) cell.classList.add('is-custom');
        const art = artOverride.get(key) || artByName.get(key);
        if (art && s.artMode === 'text') {
          cell.appendChild(textCardElement(art));
        } else if (art) {
          const img = document.createElement('img');
          img.alt = art.name;
          img.src = s.artMode === 'crop' ? art.crop : art.full;
          cell.appendChild(img);
        } else {
          cell.classList.add('art-missing');
          cell.textContent = name;
        }
        page.appendChild(cell);
      });
      body.appendChild(page);
    }
    fitTextBoxes();
  }

  async function loadArt() {
    if (artLoading) return;
    const list = parseDecklist(state.decklist);
    if (!list.total) {
      setArtStatus('Paste a decklist first.');
      return;
    }
    artLoading = true;
    $('art-load').disabled = true;
    setArtStatus(`Fetching art for ${list.unique} unique cards from Scryfall…`);
    try {
      const names = list.entries.map((entry) => entry.name);
      await loadSymbols().catch(() => {}); // symbols draw the mana on text cards
      await fetchArt(names);
      renderArtSheet(state);
      const missing = [...new Set(names.filter((name) => !artByName.get(name.toLowerCase())))];
      const found = list.unique - missing.length;
      const note = missing.length
        ? ` Not found: ${missing.slice(0, 8).join(', ')}${missing.length > 8 ? '…' : ''}. These print as name placeholders.`
        : '';
      setArtStatus(`Loaded art for ${found} of ${list.unique} unique cards.${note}`);
    } catch (err) {
      setArtStatus(`Couldn't load card art (${err.message}). Check your connection and try again.`);
    } finally {
      artLoading = false;
      $('art-load').disabled = false;
    }
  }

  async function printArt() {
    const images = [...$('art-sheet-body').querySelectorAll('img')];
    if (!images.length) {
      setArtStatus('Load card art first.');
      return;
    }
    // Wait for every image to be decoded so the print preview isn't blank.
    await Promise.all(images.map((img) => img.decode().catch(() => {})));
    printMode('print-art', `Proxy Art Sheet - ${PRESETS[state.presetId].label} - ${todayIso()}`);
  }

  /* ---------- Actions ---------- */

  // When "use list count" is on, the decklist total drives the deck size.
  function applyListToDeck() {
    const list = parseDecklist(state.decklist);
    if (state.deckFromList && list.total > 0) state.deckSize = list.total;
  }

  function commit() {
    saveState();
    syncFieldStates();
    render();
  }

  function applyPreset(presetId) {
    state = { ...state, ...PRESETS[presetId].values, presetId };
    applyListToDeck();
    syncInputs();
    commit();
    setStatus(`Loaded ${PRESETS[presetId].label} defaults.`);
  }

  function resetToPresetDefaults() {
    const ok = window.confirm('Reset every setting to the defaults for this preset? Your custom numbers will be lost. The decklist text is kept.');
    if (!ok) return;
    state = { ...defaultsFor(state.presetId), decklist: state.decklist };
    applyListToDeck();
    syncInputs();
    commit();
    setStatus('Reset to preset defaults.');
  }

  /* ---------- Events ---------- */

  fields.forEach((el) => {
    const onChange = () => {
      const key = el.dataset.field;
      if (el.type === 'checkbox') state[key] = el.checked;
      else if (el.tagName === 'TEXTAREA' || el.tagName === 'SELECT') state[key] = el.value;
      else state[key] = parseNumber(el.value);

      if (key === 'decklist' || key === 'deckFromList') {
        applyListToDeck();
        syncDeckControls();
      }
      if (key === 'decklist' || key === 'artMode') renderArtSheet(state);
      commit();
    };
    el.addEventListener('input', onChange);
    el.addEventListener('change', onChange);
  });

  deckChips.forEach((chip) => {
    chip.addEventListener('click', () => {
      state.deckSize = Number(chip.dataset.deck);
      syncInputs();
      commit();
    });
  });

  presetSelect.addEventListener('change', (e) => applyPreset(e.target.value));
  $('reset-btn').addEventListener('click', resetToPresetDefaults);
  $('copy-btn').addEventListener('click', copySummary);
  $('print-btn').addEventListener('click', printSummary);
  $('art-load').addEventListener('click', loadArt);
  $('art-print').addEventListener('click', printArt);
  $('decks-load').addEventListener('click', loadDeckData);
  $('decks-print').addEventListener('click', printDecks);

  const artBody = $('art-sheet-body');
  artBody.addEventListener('click', (e) => {
    const cell = e.target.closest('.art-card');
    if (cell) openPicker(cell.dataset.name);
  });
  artBody.addEventListener('keydown', (e) => {
    if ((e.key === 'Enter' || e.key === ' ') && e.target.classList.contains('art-card')) {
      e.preventDefault();
      openPicker(e.target.dataset.name);
    }
  });
  const picker = $('art-picker');
  $('picker-close').addEventListener('click', () => picker.close());
  picker.addEventListener('click', (e) => { if (e.target === picker) picker.close(); });  // backdrop click

  /* ---------- Init ---------- */

  /* ---------- Printing picker (click a card to choose its art) ---------- */

  const PRINTINGS_URL = 'https://api.scryfall.com/cards/search';
  const CHOICE_KEY = 'mtg-proxy-art-choices:v1';
  const artOverride = new Map();     // lowercase name -> chosen art { name, full, crop, thumb, label }
  const printingsCache = new Map();  // lowercase name -> [art with label]
  let pickerName = '';

  function loadChoices() {
    try {
      const saved = JSON.parse(localStorage.getItem(CHOICE_KEY) || '{}');
      Object.entries(saved).forEach(([key, art]) => {
        if (art && art.full) artOverride.set(key, art);
      });
    } catch (err) {
      // Corrupt storage: ignore and start with the default printings.
    }
  }

  function saveChoices() {
    try {
      localStorage.setItem(CHOICE_KEY, JSON.stringify(Object.fromEntries(artOverride)));
    } catch (err) {
      // Storage unavailable: the choice still applies for this visit.
    }
  }

  // Every printing of one card name, newest first. Scryfall answers 404 when nothing matches.
  async function fetchPrintings(name) {
    const key = name.toLowerCase();
    if (printingsCache.has(key)) return printingsCache.get(key);
    const url = `${PRINTINGS_URL}?q=${encodeURIComponent(`!"${name}"`)}&unique=prints&order=released`;
    const response = await fetch(url, { headers: { Accept: 'application/json' } });
    if (response.status === 404) {
      printingsCache.set(key, []);
      return [];
    }
    if (!response.ok) throw new Error(`Scryfall responded ${response.status}`);
    const json = await response.json();
    const options = json.data
      .map((card) => {
        const art = artFromCard(card);
        return art ? { ...art, label: `${card.set_name} · #${card.collector_number}` } : null;
      })
      .filter(Boolean);
    printingsCache.set(key, options);
    return options;
  }

  async function openPicker(name) {
    pickerName = name;
    const dialog = $('art-picker');
    $('picker-title').textContent = `Printings of ${name}`;
    $('picker-hint').textContent = 'Loading printings…';
    $('picker-body').replaceChildren();
    if (!dialog.open) dialog.showModal();

    try {
      const options = await fetchPrintings(name);
      $('picker-hint').textContent = options.length
        ? `${options.length} printings. Your pick applies to every copy of this card.`
        : 'No printings found for this name.';
      renderPickerOptions(options);
    } catch (err) {
      $('picker-hint').textContent = `Couldn't load printings (${err.message}). Try again.`;
    }
  }

  function renderPickerOptions(options) {
    const key = pickerName.toLowerCase();
    const current = artOverride.get(key);
    const fallback = artByName.get(key);
    const choices = [
      { label: 'Default printing', art: null, thumb: fallback && fallback.thumb },
      ...options.map((art) => ({ label: art.label, art, thumb: art.thumb })),
    ];

    const body = $('picker-body');
    choices.forEach(({ label, art, thumb }) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'picker-option';
      const selected = art ? current && current.full === art.full : !current;
      button.classList.toggle('is-current', Boolean(selected));
      button.setAttribute('aria-pressed', String(Boolean(selected)));

      if (thumb) {
        const img = document.createElement('img');
        img.alt = `${pickerName}, ${label}`;
        img.src = thumb;
        button.appendChild(img);
      }
      const caption = document.createElement('span');
      caption.textContent = label;
      button.appendChild(caption);
      button.addEventListener('click', () => chooseArt(art));
      body.appendChild(button);
    });
  }

  function chooseArt(art) {
    const key = pickerName.toLowerCase();
    if (art) artOverride.set(key, art);
    else artOverride.delete(key);
    saveChoices();
    renderArtSheet(state);
    $('art-picker').close();
    setArtStatus(art
      ? `Using ${art.label} for ${pickerName}.`
      : `Using the default printing for ${pickerName}.`);
  }

  /* ---------- Shop ---------- */

  // Search links only: no product URLs, prices, or stock are stored in the app.
  const SHOP_CATEGORIES = [
    {
      title: 'Printer & ink',
      items: [
        { label: 'Inkjet printer (high-DPI, refillable tanks)', query: 'Epson EcoTank inkjet printer' },
        { label: 'Ink refill bottle set', query: 'Epson EcoTank ET-8550 ink refill bottle set' },
      ],
    },
    {
      title: 'Paper & stickers',
      items: [
        { label: 'Double-sided glossy photo paper, 44–48 lb', query: 'double sided glossy photo paper 44 lb letter 100 sheets' },
        { label: 'Holographic printable sticker paper (foil)', query: 'holographic printable sticker paper letter' },
        { label: 'Pre-coated inkjet cardstock (no lamination)', query: 'pre-coated inkjet cardstock letter proxy' },
      ],
    },
    {
      title: 'Laminating',
      items: [
        { label: 'Thermal laminator', query: 'thermal laminator letter size' },
        { label: '3 mil clear thermal laminating pouches', query: '3 mil thermal laminating pouches letter 100 pack' },
      ],
    },
    {
      title: 'Cutting & finishing',
      items: [
        { label: 'Rotary trimmer', query: 'rotary paper trimmer 12 inch' },
        { label: 'Guillotine paper cutter', query: 'guillotine paper cutter' },
        { label: 'Silhouette cutting machine', query: 'Silhouette Cameo cutting machine' },
        { label: 'Corner rounder', query: 'trading card corner rounder punch' },
      ],
    },
    {
      title: 'Storage',
      items: [
        { label: 'Card sleeves, standard size', query: 'standard size card sleeves 100 pack' },
      ],
    },
  ];

  function renderShopCategories() {
    const root = $('shop-categories');
    SHOP_CATEGORIES.forEach((category) => {
      const card = document.createElement('article');
      card.className = 'card';
      const title = document.createElement('h3');
      title.textContent = category.title;
      card.appendChild(title);

      category.items.forEach((item) => {
        const row = document.createElement('div');
        row.className = 'shop-item';
        const label = document.createElement('span');
        label.textContent = item.label;
        const links = document.createElement('div');
        links.className = 'shop-links';
        const q = encodeURIComponent(item.query);
        [
          ['Amazon', `https://www.amazon.com/s?k=${q}`],
          ['Google Shopping', `https://www.google.com/search?tbm=shop&q=${q}`],
        ].forEach(([name, href]) => {
          const a = document.createElement('a');
          a.href = href;
          a.target = '_blank';
          a.rel = 'noopener noreferrer';
          a.textContent = name;
          links.appendChild(a);
        });
        row.append(label, links);
        card.appendChild(row);
      });
      root.appendChild(card);
    });
  }

  // Packs to buy for the current batch. Leftovers are shown so you know what carries over.
  function shopItems(s, r) {
    const items = [];
    const pack = (label, unit, needed, perPack, price) => {
      if (needed <= 0) return;
      const size = nonNeg(perPack);
      const packs = size > 0 ? Math.ceil(needed / size) : 0;
      items.push({
        label, unit, needed, size, packs,
        cost: packs * nonNeg(price),
        leftover: size > 0 ? packs * size - needed : 0,
      });
    };

    pack('Paper / sticker sheets', 'sheets', r.sheets, s.paperCount, s.paperPrice);
    if (s.laminationEnabled) pack('Laminating pouches', 'pouches', r.pouches, s.pouchCount, s.pouchPrice);
    pack('Ink refill sets', 'pages', r.sheets * (s.doubleSided ? 2 : 1), s.inkYield, s.inkPrice);
    if (s.sleevesEnabled) pack('Card sleeves', 'sleeves', r.sleeves, s.sleeveCount, s.sleevePrice);
    return items;
  }

  function renderShopList(s, r) {
    const body = $('shop-table');
    const items = shopItems(s, r);
    const hardware = s.equipmentEnabled ? [
      { label: 'Inkjet printer', price: s.printerPrice },
      { label: 'Thermal laminator', price: s.laminatorPrice, skip: !s.laminationEnabled },
      { label: 'Cutting tool', price: s.cutterPrice },
      { label: 'Corner rounder', price: s.cornerPrice },
    ].filter((h) => !h.skip) : [];

    const head = '<tr><th>Item</th><th class="num">Needed</th><th class="num">Pack size</th><th class="num">Buy</th><th class="num">Est. cost</th><th class="num">Left over</th></tr>';
    const consumableRows = items.map((item) => `
      <tr>
        <th scope="row">${esc(item.label)}</th>
        <td class="num">${item.needed} ${item.unit}</td>
        <td class="num">${item.size > 0 ? `${item.size} ${item.unit}` : 'enter in calculator'}</td>
        <td class="num">${item.packs} ${item.packs === 1 ? 'pack' : 'packs'}</td>
        <td class="num">${usd.format(item.cost)}</td>
        <td class="num">${item.size > 0 ? `${item.leftover} ${item.unit}` : '—'}</td>
      </tr>`);
    const hardwareRows = hardware.map((h) => `
      <tr class="shop-hardware">
        <th scope="row">${esc(h.label)} <small>(one-time)</small></th>
        <td class="num">—</td><td class="num">—</td>
        <td class="num">1</td>
        <td class="num">${usd.format(nonNeg(h.price))}</td>
        <td class="num">—</td>
      </tr>`);

    const rows = [...consumableRows, ...hardwareRows];
    body.innerHTML = rows.length
      ? `<thead>${head}</thead><tbody>${rows.join('')}</tbody>`
      : '<tbody><tr><td>Set a deck size or paste a decklist to see what to buy.</td></tr></tbody>';

    const consumableCost = items.reduce((sum, item) => sum + item.cost, 0);
    const hardwareCost = hardware.reduce((sum, h) => sum + nonNeg(h.price), 0);
    $('shop-total').textContent = `Consumables to buy now: ${usd.format(consumableCost)}`
      + (hardware.length ? ` · One-time equipment: ${usd.format(hardwareCost)}` : '')
      + ' · Pack prices can run above the per-card estimate because of leftovers.';
  }

  /* ---------- Deck sheet (up to 7 decklists, one row per deck on each card) ---------- */

  const DECKS_KEY = 'mtg-proxy-deck-lists:v1';
  const DECK_SLOTS = 7;
  const manaByName = new Map(); // lowercase name -> mana cost string, e.g. "{2}{U}{U}"
  const statByName = new Map(); // lowercase name -> the info box text under the cost (P/T, loyalty, defense)
  const typeByName = new Map(); // lowercase name -> main type line, e.g. "Legendary Creature"
  const landByName = new Map(); // lowercase name -> { produced: "{W}{U}", tapped: true } for lands

  function loadDecks() {
    const blank = Array.from({ length: DECK_SLOTS }, (_, i) => ({ name: `Deck ${i + 1}`, list: '' }));
    try {
      const saved = JSON.parse(localStorage.getItem(DECKS_KEY) || 'null');
      if (Array.isArray(saved)) {
        return blank.map((deck, i) => {
          const entry = saved[i];
          if (!entry || typeof entry !== 'object') return deck;
          return {
            name: typeof entry.name === 'string' ? entry.name : deck.name,
            list: typeof entry.list === 'string' ? entry.list : '',
          };
        });
      }
    } catch (err) {
      // Corrupt storage: start with empty slots.
    }
    return blank;
  }

  let decks = loadDecks();

  function saveDecks() {
    try {
      localStorage.setItem(DECKS_KEY, JSON.stringify(decks));
    } catch (err) {
      // Storage unavailable: the decks stay for this visit only.
    }
  }

  // "{2}{U}{U}" -> coloured pips. Input is escaped first; only letters, digits and "/" survive.
  const PIP_CLASS = { W: 'w', U: 'u', B: 'b', R: 'r', G: 'g', C: 'c' };
  function textPip(raw) {
    const sym = raw.replace(/[^A-Za-z0-9/]/g, '');
    let cls = 'gen';
    if (sym.includes('/')) cls = 'hyb';
    else if (!/^\d+$/.test(sym) && PIP_CLASS[sym]) cls = PIP_CLASS[sym];
    return `<span class="pip pip-${cls}">${sym}</span>`;
  }

  // Scryfall's official symbol images, keyed by symbol text such as "{W/U}". Loaded once from /symbology.
  const symbolUris = new Map();

  async function loadSymbols() {
    if (symbolUris.size) return;
    const response = await fetch('https://api.scryfall.com/symbology', { headers: { Accept: 'application/json' } });
    if (!response.ok) throw new Error(`Scryfall responded ${response.status}`);
    const json = await response.json();
    json.data.forEach((entry) => symbolUris.set(entry.symbol, entry.svg_uri));
  }

  // "{2}{W/U}" -> Scryfall symbol images. Unknown symbols fall back to a text pip.
  function manaPips(cost) {
    return esc(cost || '').replace(/\{[^}]+\}/g, (symbol) => {
      const uri = symbolUris.get(symbol);
      return uri ? `<img class="sym" src="${uri}" alt="${symbol}">` : textPip(symbol.slice(1, -1));
    });
  }

  // "Legendary Creature — Elf Druid" -> "Legendary Creature"
  function mainType(source) {
    const line = source.type_line || ((source.card_faces || [])[0] || {}).type_line || '';
    return line.split(' — ')[0].trim();
  }

  // Short entry condition for a land, shown under its mana box (shock lands, check lands, fast lands...).
  function landCondition(text) {
    const t = text.replace(/\s+/g, ' ');
    // Fetch lands: "Search your library for a Plains or Island card" -> "Fetch: Plains or Island, 1 life"
    const fetch = t.match(/search your library for an? (.+?) card/i);
    if (fetch) {
      const life = t.match(/pay (\d+) life/i);
      return `Fetch: ${fetch[1]}${life ? `, ${life[1]} life` : ''}`;
    }
    if (/pay 2 life[\s\S]*?enters (the battlefield )?tapped/i.test(t)) return 'Pay 2 life or enters tapped';
    const unless = t.match(/enters (the battlefield )?tapped unless ([^.]+)/i);
    if (unless) return `Untapped if ${unless[2].trim().replace(/^you control /i, '')}`;
    const reveal = t.match(/reveal an? ([^.]+?) card from your hand/i); // check lands
    if (reveal) return `Untapped if you reveal a ${reveal[1]} card`;
    if (/return a land you control to its owner's hand/i.test(t)) return 'Returns a land to hand';
    if (/deals 1 damage to you/i.test(t)) return 'Pain: 1 damage per colored use';
    // Tapped status, plus any surveil/scry amount (e.g. scry lands: "Enters tapped, Scry 1").
    let tapLabel = '';
    if (/enters (the battlefield )?tapped/i.test(t)) {
      tapLabel = /you may|otherwise/i.test(t) ? 'May enter tapped' : 'Enters tapped';
    }
    const look = t.match(/\b(surveil|scry) (\d+)/i);
    const lookLabel = look ? `${look[1][0].toUpperCase()}${look[1].slice(1).toLowerCase()} ${look[2]}` : '';
    return [tapLabel, lookLabel].filter(Boolean).join(', ');
  }

  // What a land taps for, and how it enters. Empty for non-lands.
  function landInfo(source) {
    const produced = (source.produced_mana || []).map((color) => `{${color}}`).join('');
    // Double-faced cards keep their text on the faces.
    const text = source.oracle_text || (source.card_faces || []).map((face) => face.oracle_text || '').join(' ');
    return { produced, condition: landCondition(text) };
  }

  // The info box under a card's cost. One place on every card, filled by card type:
  // creatures and vehicles show power/toughness, planeswalkers show loyalty, battles show defense.
  // Lands use their own entry-condition box, and other spells leave it empty.
  function statLine(source) {
    const face = source.card_faces ? source.card_faces[0] : source;
    const typeLine = source.type_line || face.type_line || '';
    if (/Creature|Vehicle/.test(typeLine) && face.power && face.toughness) return `${face.power}/${face.toughness}`;
    if (/Planeswalker/.test(typeLine) && face.loyalty) return `Loyalty ${face.loyalty}`;
    if (/Battle/.test(typeLine) && face.defense) return `Defense ${face.defense}`;
    return spellInfo(source);
  }

  // Spells without P/T: keywords (Storm, Flashback...), X costs, and tutor targets.
  function spellInfo(source) {
    const parts = [];
    const tutor = (source.oracle_text || '').replace(/\s+/g, ' ').match(/search your library for an? (.+?) card/i);
    if (tutor) parts.push(`Tutor: ${tutor[1]}`);
    if (/\{X\}/.test(source.mana_cost || '')) parts.push('X spell');
    (source.keywords || []).slice(0, 2).forEach((keyword) => parts.push(keyword));
    return parts.join(' · ');
  }
  // One strip per unique card, with its copy count, in the order it first appears.
  function uniqueCards(list) {
    const byName = new Map();
    parseDecklist(list).entries.forEach((entry) => {
      const key = entry.name.toLowerCase();
      const current = byName.get(key);
      if (current) current.qty += entry.qty;
      else byName.set(key, { name: entry.name, qty: entry.qty });
    });
    return [...byName.values()];
  }

  const CELLS_PER_SHEET = 9;  // 3 x 3 blocks on US Letter

  // Block j holds card position j from every deck: one title-bar row per deck, numbered by deck slot.
  // Decks that run out of cards simply have no row in the later blocks.
  function deckCells() {
    const lists = decks
      .map((deck, slot) => ({ slot: slot + 1, copies: expandCopies(parseDecklist(deck.list)) }))
      .filter((list) => list.copies.length > 0);
    const blockCount = Math.max(0, ...lists.map((list) => list.copies.length));
    const cells = [];
    for (let j = 0; j < blockCount; j += 1) {
      cells.push(lists
        .filter((list) => j < list.copies.length)
        .map((list) => ({ slot: list.slot, name: list.copies[j] })));
    }
    return cells;
  }

  function cellElement(rowsData) {
    const block = document.createElement('div');
    block.className = 'deck-cell';

    const rows = document.createElement('ol');
    rows.className = 'cell-rows';
    rows.innerHTML = rowsData.map(({ slot, name }) => {
      const key = name.toLowerCase();
      const land = landByName.get(key);
      // Top of the right column: casting cost, or for lands the produced mana boxed with a {T} symbol.
      const cost = manaByName.get(key);
      const costHtml = cost
        ? manaPips(cost)
        : (land ? `<span class="land-mana">${manaPips(land.produced)}${manaPips('{T}')}</span>` : '');
      // Bottom of the right column, always in the same place: the land's entry condition, or the card's stat.
      let info = '';
      let infoClass = 'is-empty';
      if (land && land.condition) {
        info = land.condition;
        infoClass = 'is-condition';
      } else if (!land && statByName.get(key)) {
        info = statByName.get(key);
        // Numbers (P/T, loyalty, defense) get the solid stat box; spell notes get the small text box.
        infoClass = /^(\d+\/\d+|Loyalty \d+|Defense \d+)$/.test(info) ? 'is-stat' : 'is-condition';
      }
      return `<li class="cell-row">`
        + `<span class="cell-num">${slot}</span>`
        + `<span class="cell-text"><span class="cell-name">${esc(name)}</span>`
        + `<span class="cell-type">${esc(typeByName.get(key) || '')}</span></span>`
        + `<span class="cell-cost"><span class="cost-line">${costHtml}</span>`
        + `<span class="info-box ${infoClass}">${esc(info)}</span></span>`
        + `</li>`;
    }).join('');

    block.appendChild(rows);
    return block;
  }

  function renderDeckSheet() {
    const sheet = $('deck-sheet-body');
    sheet.replaceChildren();

    const filled = decks
      .map((deck, slot) => ({ slot: slot + 1, name: deck.name || `Deck ${slot + 1}`, list: deck.list }))
      .filter((deck) => parseDecklist(deck.list).total > 0);

    const head = document.createElement('header');
    head.className = 'deck-head';
    head.innerHTML = '<h1>Deck Sheet</h1>';
    if (filled.length) {
      const key = document.createElement('p');
      key.className = 'deck-key';
      key.textContent = `Row numbers: ${filled.map((deck) => `${deck.slot} ${deck.name}`).join(' · ')}. Cut along the dashed lines.`;
      head.appendChild(key);
    }
    sheet.appendChild(head);

    const cells = deckCells();
    if (!cells.length) {
      const empty = document.createElement('p');
      empty.className = 'hint';
      empty.textContent = 'Enter at least one decklist above to build the sheet.';
      sheet.appendChild(empty);
      return;
    }
    for (let i = 0; i < cells.length; i += CELLS_PER_SHEET) {
      const page = document.createElement('div');
      page.className = 'deck-page';
      cells.slice(i, i + CELLS_PER_SHEET).forEach((cell) => page.appendChild(cellElement(cell)));
      sheet.appendChild(page);
    }
    fitNames();
    fitConditions();
  }

  // Shrinks each land condition until it fits its fixed box (down to 4.5px).
  function fitConditions() {
    document.querySelectorAll('#deck-sheet .is-condition').forEach((el) => {
      if (!el.clientHeight) return;
      let size = 8.5;
      el.style.fontSize = `${size}px`;
      while ((el.scrollHeight > el.clientHeight || el.scrollWidth > el.clientWidth) && size > 4.5) {
        size -= 0.5;
        el.style.fontSize = `${size}px`;
      }
    });
  }

  // Shrinks each card name until it fits its title bar (down to 6px). Skipped while the sheet is hidden,
  // since nothing can be measured then; the next render on the Deck Sheet tab fits them.
  function fitNames() {
    document.querySelectorAll('#deck-sheet .cell-name').forEach((el) => {
      if (!el.clientWidth) return;
      let size = 12;
      el.style.fontSize = `${size}px`;
      while (el.scrollWidth > el.clientWidth && size > 6) {
        size -= 0.5;
        el.style.fontSize = `${size}px`;
      }
    });
  }

  function setDecksStatus(message) {
    $('decks-status').textContent = message;
  }

  let selectedDeck = 0;

  // Metadeck-style layout: numbered slots on the left, the selected deck's editor on the right.
  function renderDeckEditors() {
    const root = $('deck-editors');
    root.replaceChildren();

    const slots = document.createElement('nav');
    slots.className = 'deck-slots';
    slots.setAttribute('aria-label', 'Deck slots');
    const editor = document.createElement('div');
    editor.className = 'card deck-editor';
    root.append(slots, editor);

    function drawSlots() {
      slots.replaceChildren(...decks.map((deck, i) => {
        const button = document.createElement('button');
        button.type = 'button';
        const active = i === selectedDeck;
        button.className = `deck-slot${active ? ' is-active' : ''}`;
        button.classList.toggle('is-filled', parseDecklist(deck.list).total > 0);
        button.setAttribute('aria-current', String(active));
        button.textContent = `${i + 1}. ${deck.name || `Deck ${i + 1}`}`;
        button.addEventListener('click', () => {
          selectedDeck = i;
          drawSlots();
          drawEditor();
        });
        return button;
      }));
    }

    function drawEditor() {
      const deck = decks[selectedDeck];
      editor.replaceChildren();

      const title = document.createElement('h2');
      title.textContent = `Deck ${selectedDeck + 1}`;

      const nameLabel = document.createElement('label');
      nameLabel.className = 'field';
      const nameText = document.createElement('span');
      nameText.textContent = 'Deck name';
      const nameInput = document.createElement('input');
      nameInput.type = 'text';
      nameInput.value = deck.name;
      nameInput.placeholder = `Deck ${selectedDeck + 1}`;
      nameLabel.append(nameText, nameInput);

      const listLabel = document.createElement('label');
      listLabel.className = 'field';
      const listText = document.createElement('span');
      listText.textContent = 'Deck list (Magic Online or "4 Card Name" format)';
      const area = document.createElement('textarea');
      area.rows = 16;
      area.spellcheck = false;
      area.placeholder = '4 Arid Mesa\n4 Lightning Bolt\nSB: 2 Negate';
      area.value = deck.list;
      listLabel.append(listText, area);

      const count = document.createElement('p');
      count.className = 'hint';
      const describe = () => {
        const { total, unique } = parseDecklist(deck.list);
        count.textContent = total ? `${total} cards · ${unique} unique` : 'Empty slot';
      };
      describe();

      nameInput.addEventListener('input', () => {
        deck.name = nameInput.value;
        saveDecks();
        drawSlots();
        renderDeckSheet();
      });
      area.addEventListener('input', () => {
        deck.list = area.value;
        describe();
        saveDecks();
        drawSlots();
        renderDeckSheet();
      });

      const actions = document.createElement('div');
      actions.className = 'deck-actions';
      const note = document.createElement('p');
      note.className = 'hint buy-note';
      const buy = document.createElement('button');
      buy.type = 'button';
      buy.className = 'btn btn-primary';
      buy.textContent = 'Copy list & open TCGplayer';
      buy.addEventListener('click', () => buyDeckOnTcgplayer(deck, note));
      actions.append(note, buy);

      editor.append(title, nameLabel, listLabel, count, actions);
    }

    drawSlots();
    drawEditor();
  }
  async function loadDeckData() {
    const names = decks.flatMap((deck) => parseDecklist(deck.list).entries.map((entry) => entry.name));
    if (!names.length) {
      setDecksStatus('Enter a decklist first.');
      return;
    }
    $('decks-load').disabled = true;
    setDecksStatus('Fetching card data from Scryfall…');
    try {
      await loadSymbols().catch(() => {}); // symbols are optional; text pips are the fallback
      await fetchArt(names);
      renderDeckSheet();
      const missing = [...new Set(names.filter((name) => !artByName.get(name.toLowerCase())))];
      setDecksStatus(missing.length
        ? `Loaded card data. Not found: ${missing.slice(0, 8).join(', ')}${missing.length > 8 ? '…' : ''}.`
        : 'Loaded card data for every card.');
    } catch (err) {
      setDecksStatus(`Couldn't load card data (${err.message}). Check your connection and try again.`);
    } finally {
      $('decks-load').disabled = false;
    }
  }

  async function printDecks() {
    renderDeckSheet();
    // Wait for the symbol and card images so the print isn't missing them.
    const images = [...$('deck-sheet').querySelectorAll('img')];
    await Promise.all(images.map((img) => img.decode().catch(() => {})));
    printMode('print-decks', `Deck Sheet - ${todayIso()}`);
  }

  /* ---------- Buy on TCGplayer (button on each deck in the Deck Sheet) ---------- */

  const MASS_ENTRY_URL = 'https://www.tcgplayer.com/massentry';

  // Mass Entry takes one "qty name" line per card.
  function massEntryLines(list) {
    return uniqueCards(list).map((card) => `${card.qty} ${card.name}`).join('\n');
  }

  // Resolves true when the text reached the clipboard, falling back to a hidden textarea.
  function copyText(text) {
    return navigator.clipboard.writeText(text).then(() => true, () => {
      const area = document.createElement('textarea');
      area.value = text;
      area.setAttribute('readonly', '');
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.appendChild(area);
      area.select();
      const ok = document.execCommand('copy');
      area.remove();
      return ok;
    });
  }

  // Copies the deck's Mass Entry lines and opens TCGplayer Mass Entry in a new tab.
  // The tab opens first, so browsers treat it as a click and don't block it.
  function buyDeckOnTcgplayer(deck, note) {
    if (!uniqueCards(deck.list).length) {
      note.textContent = 'Enter a decklist first.';
      return;
    }
    const opened = window.open(MASS_ENTRY_URL, '_blank', 'noopener,noreferrer');
    note.textContent = opened
      ? 'Copying the list…'
      : 'Your browser blocked the tab. Allow pop-ups for this site, then try again.';
    copyText(massEntryLines(deck.list)).then((ok) => {
      if (opened) {
        note.textContent = ok
          ? 'List copied. Paste it into TCGplayer Mass Entry.'
          : 'Copy failed. Select the list and copy it by hand.';
      }
    });
  }

  /* ---------- Tabs ---------- */

  const TABS = {
    calc: { tab: 'tab-calc', panel: 'main' },
    art: { tab: 'tab-art', panel: 'art-sheet' },
    shop: { tab: 'tab-shop', panel: 'shop-panel' },
    decks: { tab: 'tab-decks', panel: ['decks-panel', 'deck-sheet'] },
    credits: { tab: 'tab-credits', panel: 'credits-panel' },
  };

  function setTab(name) {
    Object.entries(TABS).forEach(([key, ids]) => {
      const active = key === name;
      $(ids.tab).classList.toggle('is-active', active);
      $(ids.tab).setAttribute('aria-selected', String(active));
      [].concat(ids.panel).forEach((id) => { $(id).hidden = !active; });
      if (active && name === 'art') fitTextBoxes();
    });
  }

  document.querySelectorAll('[data-tab]').forEach((tab) => {
    tab.addEventListener('click', () => {
      setTab(tab.dataset.tab);
      history.replaceState(null, '', `#${tab.dataset.tab}`);
    });
  });

  applyListToDeck();
  syncInputs();
  loadChoices();
  renderDeckEditors();
  renderDeckSheet();
  renderArtSheet(state);
  renderShopCategories();
  commit();
  const startTab = window.location.hash.slice(1);
  setTab(TABS[startTab] ? startTab : 'calc');
})();


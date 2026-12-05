/* borsaitaliana.js — scraping read-only di www.borsaitaliana.it (uso personale)
 *
 * Nessuna dipendenza. Funziona nel browser (window.BorsaItaliana) e in Node (require).
 * Il trasporto è iniettato: passare una funzione fetchText(url) → Promise<string|null>
 * che segua i redirect (nel dashboard: fetchTextProxy, che passa da /api/proxy).
 *
 *   const bi = BorsaItaliana.create({ fetchText: fetchTextProxy });
 *   await bi.search('ferrari')                  → [{ name, isin, mic, type, url }]
 *   await bi.getQuote('NL0011585146')           → { name, ticker, isin, mic, segment, price, changePct, ... }
 *   await bi.getDividends('IT0003132476')       → { quote, dividends: [...], summary: {...} }
 *
 * Struttura HTML osservata (12/2026). Classi CSS e layout possono cambiare: i parser sono
 * esportati separatamente (parseSearch / parseQuote / parseDividends) per testarli su HTML salvato.
 *
 * Note di dominio:
 * - scheda.html?code={ISIN} SENZA mic reindirizza alla pagina del mercato principale
 *   (azioni MTAA, ETF ETFP, certificati SEDX…). Con mic si forza il mercato.
 * - Prezzi in EUR. Per gli ETF i proventi sono nella valuta del fondo (es. USD) → lo yield
 *   richiede conversione: summary.currency lo segnala, la libreria non converte.
 * - Certificati: se non ci sono contratti oggi il prezzo è vuoto → fallback "Prezzo di riferimento".
 *   Le cedole NON sono pubblicate nella scheda.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.BorsaItaliana = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const BASE = 'https://www.borsaitaliana.it';
  const DAY  = 86400000;

  const MIC_TYPE = {
    MTAA: 'Azione',        // Euronext Milan
    EXM:  'Azione',        // Euronext Growth Milan
    MTAH: 'Azione',        // mercato serale
    ETFP: 'ETF',           // ETFplus
    SEDX: 'Certificato',   // SeDeX (certificati e covered warrant)
    CRT:  'Certificato',
    ETLX: 'EuroTLX',
    MOTX: 'Obbligazione',
    MIVX: 'Fondo chiuso',
  };

  const FREQ_N = { MONTHLY: 12, QUARTERLY: 4, SEMI: 2, ANNUAL: 1, NO: 0 };

  // ── utility ──────────────────────────────────────────────
  const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', agrave: 'à', egrave: 'è', eacute: 'é', igrave: 'ì', ograve: 'ò', ugrave: 'ù' };
  function decode(s) {
    return String(s ?? '')
      .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n))
      .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCharCode(parseInt(n, 16)))
      .replace(/&([a-z]+);?/gi, (m, n) => ENT[n.toLowerCase()] ?? m);
  }
  const text  = s => decode(String(s ?? '').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
  /** "1.234,56" / "+0,07%" / "-" → number | null */
  function num(s) {
    const t = text(s).replace(/[%\s+]/g, '');
    if (!t || !/\d/.test(t)) return null;
    const v = parseFloat(t.replace(/\./g, '').replace(',', '.'));
    return isNaN(v) ? null : v;
  }
  /** "dd/mm/yy" o "dd/mm/yyyy" → ISO date string (UTC mezzanotte) | null */
  function date(s) {
    const m = text(s).match(/^(\d{2})\/(\d{2})\/(\d{2}|\d{4})$/);
    if (!m) return null;
    const y = m[3].length === 2 ? 2000 + +m[3] : +m[3];
    return new Date(Date.UTC(y, +m[2] - 1, +m[1])).toISOString();
  }
  const isIsin = s => /^[A-Z]{2}[A-Z0-9]{9}\d$/.test(s);

  // ── parser puri ──────────────────────────────────────────

  /** Pagina risultati ricerca → [{ name, isin, mic, type, url }] (deduplicati, ordine originale) */
  function parseSearch(html) {
    const out = [], seen = new Set();
    const re = /href="[^"]*\/borsa\/search\/scheda\.html\?code=([A-Z0-9]+)&(?:amp;)?mic=([A-Z0-9]+)[^"]*"\s+title="([^"]*)"/g;
    let m;
    while ((m = re.exec(html))) {
      const [, code, mic, title] = m;
      const k = code + '|' + mic;
      if (seen.has(k)) continue;          // ogni risultato compare 2 volte (mobile + desktop)
      seen.add(k);
      out.push({
        name: decode(title).trim(),
        isin: code,
        mic,
        type: MIC_TYPE[mic] || mic,
        url: `${BASE}/borsa/search/scheda.html?code=${code}&mic=${mic}&lang=it`,
      });
    }
    return out;
  }

  /** Coppie etichetta/valore delle tabelle scheda: <strong>Label</strong> … <span class="t-text -right">Valore</span> */
  function parseFields(html) {
    const f = {};
    const re = /<td[^>]*>\s*<span class="t-text">\s*<strong>([^<]+)<\/strong>\s*<\/span>\s*<\/td>\s*<td[^>]*>\s*<span class="t-text -right">([\s\S]*?)<\/span>/g;
    let m;
    while ((m = re.exec(html))) {
      const k = text(m[1]);
      if (!(k in f)) f[k] = text(m[2]);   // prima occorrenza = sessione diurna
    }
    return f;
  }

  /** Politica dividendi ETF ("CAPITALIZED", "QUATERLY" [sic], "MONTHLY"…) → codice frequenza */
  function etfPolicy(v) {
    const s = String(v || '').toUpperCase();
    if (!s) return null;
    if (/CAPITAL|ACCUM/.test(s)) return 'NO';
    if (/MONTH/.test(s))         return 'MONTHLY';
    if (/QUA?R?TER|QUATER/.test(s)) return 'QUARTERLY';
    if (/SEMI|HALF/.test(s))     return 'SEMI';
    if (/ANNU|YEAR/.test(s))     return 'ANNUAL';
    return null;
  }

  /** Scheda strumento → quote normalizzato */
  function parseQuote(html) {
    const h1 = html.match(/<h1[^>]*>\s*<a href="\/borsa\/([a-z-]+)\/scheda\/([A-Z0-9]{12})-([A-Z0-9]+)\.html[^"]*">([\s\S]*?)<\/a>/);
    if (!h1) return null;
    const [, segment, isin, mic, rawName] = h1;
    const fields = parseFields(html);

    const pM  = html.match(/-formatPrice">\s*<strong>([^<]*)<\/strong>/);
    const cM  = html.match(/-percPrice">\s*<strong>([^<]*)<\/strong>/);
    const ltM = html.match(/Ultimo Contratto:\s*<strong>([^<]*)<\/strong>/);
    const phM = html.match(/Fase:\s*<strong>([^<]*)<\/strong>/);

    let price = pM ? num(pM[1]) : null, priceSource = 'last';
    if (price == null && fields['Prezzo di riferimento']) { price = num(fields['Prezzo di riferimento']); priceSource = 'riferimento'; }
    if (price == null) priceSource = null;

    // "02/12/26  11.42.25" → ISO (ora locale italiana, lasciata come stringa per evitare fusi errati)
    const lt = ltM ? text(ltM[1]) : '';
    const ltParts = lt.match(/^(\d{2}\/\d{2}\/\d{2,4})\s+(\d{2})\.(\d{2})\.(\d{2})$/);

    return {
      name: text(rawName),
      ticker: fields['Codice Alfanumerico'] || null,   // ticker di Borsa (es. RACE, WBD, P2EPS1)
      isin, mic, segment,
      type: MIC_TYPE[mic] || segment,
      currency: 'EUR',
      price,
      priceSource,                     // 'last' | 'riferimento' | null
      changePct: cM ? num(cM[1]) : null,
      lastTrade: ltParts ? `${date(ltParts[1]).slice(0, 10)}T${ltParts[2]}:${ltParts[3]}:${ltParts[4]}` : null,  // ora di Milano
      phase: phM ? text(phM[1]) || null : null,
      open:     num(fields['Apertura']),
      high:     num(fields['Max oggi'] ?? fields['Max Oggi']),
      low:      num(fields['Min oggi'] ?? fields['Min Oggi']),
      refPrice: num(fields['Prezzo di riferimento']),
      // ETF
      fundCurrency:   fields['Valuta di Denominazione'] || null,
      dividendPolicy: etfPolicy(fields['Dividendi']),
      // Certificati
      issuer:     fields['Emittente'] || null,
      underlying: fields['Sottostante'] || null,
      barrierPct: num(fields['Barriera Capitale %']),
      maturity:   date(fields['Scadenza'] || ''),
      fields,                           // tutte le coppie grezze, per campi non mappati
      url: `${BASE}/borsa/${segment}/scheda/${isin}-${mic}.html?lang=it`,
      fetchedAt: new Date().toISOString(),
    };
  }

  /** Tabella dividendi (azioni: 7 colonne con Tipo Dividendo; ETF: 4 colonne) → lista normalizzata, ordine cronologico */
  function parseDividends(html) {
    const rows = html.match(/<tr class="-list">[\s\S]*?<\/tr>/g) || [];
    const out = [];
    for (const r of rows) {
      const td = (r.match(/<td[^>]*>[\s\S]*?<\/td>/g) || []).map(text);
      let d = null;
      if (td.length >= 7) {               // Azioni | Div.Cda | Div.Ass. | Divisa | Stacco | Pagamento | Tipo
        const cda = num(td[1]), ass = num(td[2]);
        d = { share: td[0], amount: ass ?? cda, approved: ass != null, currency: td[3] || null,
              exDate: date(td[4]), payDate: date(td[5]), kind: td[6] || null };
      } else if (td.length >= 4) {        // Data Dividendo | Provento | Valuta | Data Pagamento
        d = { share: null, amount: num(td[1]), approved: true, currency: td[2] || null,
              exDate: date(td[0]), payDate: date(td[3]), kind: null };
      }
      if (d && d.exDate && d.amount != null) out.push(d);
    }
    // Solo azioni ordinarie se presenti più categorie (risparmio, privilegiate…)
    const ord = out.filter(d => !d.share || /ordinari/i.test(d.share));
    return (ord.length ? ord : out).sort((a, b) => a.exDate.localeCompare(b.exDate));
  }

  const isSpecial = d => /straordinar/i.test(d.kind || '');

  /** Deduce frequenza e dividendo annuo. Gli straordinari sono esclusi dal calcolo e riportati a parte.
   *  policy: frequenza dichiarata (ETF) — se presente prevale sulla deduzione. */
  function summarize(divs, { now = Date.now(), policy = null } = {}) {
    const cutoff = new Date(now).toISOString();
    const ord    = divs.filter(d => !isSpecial(d));
    const past   = ord.filter(d => d.exDate <= cutoff);
    const recent = past.filter(d => Date.parse(d.exDate) > now - 730 * DAY);
    const last   = past[past.length - 1] || null;
    const next   = divs.find(d => d.exDate > cutoff) || null;
    const specialsLastYear = divs.filter(d => isSpecial(d) && d.exDate <= cutoff && Date.parse(d.exDate) > now - 365 * DAY);
    const currency = (last || next)?.currency || null;

    // Frequenza dichiarata (ETF) vince; altrimenti nessun ordinario negli ultimi 15 mesi → NO
    let freq = policy;
    if (!freq) {
      if (!last || Date.parse(last.exDate) < now - 455 * DAY) freq = 'NO';
      else {
        freq = 'ANNUAL';
        if (recent.length >= 2) {
          const gaps = recent.slice(1).map((d, i) => (Date.parse(d.exDate) - Date.parse(recent[i].exDate)) / DAY).sort((a, b) => a - b);
          const med  = gaps[Math.floor(gaps.length / 2)];
          freq = med <= 45 ? 'MONTHLY' : med <= 120 ? 'QUARTERLY' : med <= 240 ? 'SEMI' : 'ANNUAL';
        }
      }
    }
    const n = FREQ_N[freq] || 0;
    const annualAmount = n ? past.slice(-n).reduce((s, d) => s + d.amount, 0) : 0;

    return {
      freq,                                  // MONTHLY | QUARTERLY | SEMI | ANNUAL | NO
      annualAmount: Math.round(annualAmount * 1e6) / 1e6,
      currency,
      lastExDate: last?.exDate || null,
      next,                                  // prossimo stacco annunciato (anche straordinario)
      specialsLastYear,                      // straordinari esclusi dall'importo annuo
      source: policy ? 'policy+history' : 'history',
    };
  }

  // ── client ───────────────────────────────────────────────
  function create({ fetchText } = {}) {
    if (typeof fetchText !== 'function') throw new Error('BorsaItaliana.create: fetchText(url) richiesto');

    async function get(url) {
      const html = await fetchText(url);
      if (!html) throw new Error('Borsa Italiana non raggiungibile: ' + url);
      return html;
    }

    async function search(query, { types = null } = {}) {
      const q = String(query || '').trim();
      if (!q) return [];
      const html = await get(`${BASE}/borsa/searchengine/search.html?lang=it&q=${encodeURIComponent(q)}&Cerca=Search`);
      const res = parseSearch(html);
      return types ? res.filter(r => types.includes(r.type) || types.includes(r.mic)) : res;
    }

    async function getQuote(isin, { mic = null } = {}) {
      isin = String(isin || '').toUpperCase();
      if (!isIsin(isin)) throw new Error('ISIN non valido: ' + isin);
      const url = `${BASE}/borsa/search/scheda.html?code=${isin}${mic ? '&mic=' + encodeURIComponent(mic) : ''}&lang=it`;
      const q = parseQuote(await get(url));
      if (!q) throw new Error('Scheda non riconosciuta per ' + isin);
      return q;
    }

    async function getDividends(isinOrQuote, { mic = null, now = Date.now() } = {}) {
      const quote = typeof isinOrQuote === 'object' ? isinOrQuote : await getQuote(isinOrQuote, { mic });
      let url = null;
      if (quote.segment === 'azioni') url = `${BASE}/borsa/quotazioni/azioni/elenco-completo-dividendi.html?isin=${quote.isin}&mic=${quote.mic}&lang=it`;
      else if (quote.segment === 'etf') url = `${BASE}/borsa/etf/dividendi.html?isin=${quote.isin}&mic=${quote.mic}&lang=it`;
      const dividends = url && quote.dividendPolicy !== 'NO' ? parseDividends(await get(url)) : [];
      const summary = url ? summarize(dividends, { now, policy: quote.dividendPolicy }) : null;   // null = non applicabile (certificati…)
      return { quote, dividends, summary };
    }

    return { search, getQuote, getDividends };
  }

  return { create, parseSearch, parseQuote, parseDividends, parseFields, summarize, MIC_TYPE, BASE };
});

# CLAUDE.md — Progetto DIRECTA

Dashboard finanziario single-file per conto Directa SIM 75769.

## File principale

`E:\DOCUMENTI\Claude\Projects\DIRECTA\index.html` — tutto inline (HTML + CSS + JS), nessun backend, unica dipendenza Chart.js 4.4.1, servita in locale da `vendor/chart.umd.min.js` (nessuna CDN).

---

## Formato CSV Directa

- Encoding: UTF-8 con BOM
- Separatore: `;`
- Decimali: virgola (`1.234,56`)
- Date: `dd-mm-yyyy`
- 9 righe di intestazione da saltare (metadati account)
- Colonne rilevanti: Data, ISIN, Ticker, Descrizione, Tipo movimento, Quantità, Prezzo, Importo, Commissioni, Tasse, Saldo

### Categorie movimenti (`r.cat`)
| cat | significato |
|-----|-------------|
| `BUY` | acquisto |
| `SELL` | vendita |
| `DIVIDEND` | dividendo azione |
| `ETF_INCOME` | provento ETF |
| `COUPON` | cedola certificato (reddito diverso → compensa minusvalenze) |
| `COMMISSION` | commissione |
| `TAX` | ritenuta fiscale |
| `TOBIN` | tobin tax |

---

## Struttura JS principale

### Globale `G`
```js
G = {
  rows,            // tutti i movimenti parsati
  positions,       // posizioni aperte (array)
  closedPositions, // posizioni chiuse (array)
  realized,        // totale plusvalenze/minusvalenze realizzate
  realizedByYear,  // { year: { plus, minus, net } }
  monthly,         // { 'YYYY-MM': { inc, exp } }
  yearly,          // { year: { inc, exp } }
  payers,          // { ticker: totale_reddito }
  _lastPm,         // ultimo price map usato in renderTable
}
```

### `buildPositions(rows)` → `{ open, closed, realized }`
Calcola posizioni con metodo FIFO del prezzo medio.

### `renderTable(pm)`
`pm` = price map `{ yahooSymbol: { regularMarketPrice, regularMarketChange, regularMarketChangePercent, fetchedAt } }`

### `fetchPrices(forceRefresh = false)`
- Solo HTML scraping Yahoo Finance (`data-testid="qsp-price"`)
- Sequenziale, 500ms delay tra ticker
- Cache localStorage 24h (`directa_prices_v1`)
- `forceRefresh=true` → ignora cache (usato dal pulsante ↻ Aggiorna)
- Scrittura cache **sempre per voce** con `savePriceEntry(key, q)` (rilegge e salva): portafoglio e watchlist aggiornano in parallelo, salvare una copia intera cancella i prezzi dell'altro. Stessa regola per `directa_divs_v1`.

---

## localStorage keys

| chiave | contenuto |
|--------|-----------|
| `directa_rows_v1` | movimenti serializzati (date come ISO string) |
| `directa_meta_v1` | `{ savedAt, maxDate, rowCount }` |
| `directa_prices_v1` | `{ yahooSym: { regularMarketPrice, regularMarketChange, regularMarketChangePercent, fetchedAt } }` |
| `directa_watchlist_v1` | array watchlist `{ provider, yahoo, isin, ticker?, mic?, name, type, exchange, addedAt, priceAtAdd, divManual?, biInfo? }` |
| `directa_divs_v1` | dividendi auto per simbolo Yahoo `{ freq, amount, currency, lastDate, count, src, fetchedAt }` (TTL 7 giorni) |

Pulsante "Cancella dati" → svuota i dati dei movimenti; watchlist e dividendi restano.

---

## TICKER_ALIASES
```js
const TICKER_ALIASES = {
  'USOPA': 'US',  // UnipolSai: rinominato dopo fusione
};
```
Usato ovunque: `const t = TICKER_ALIASES[r.ticker] || r.ticker`.

## TMETA — metadati ticker
```js
const TMETA = {
  BAMI:  { y:'BAMI.MI',  t:'Azione', s:'Bancari',  g:'Italia' },
  // ... tutti i ticker del portafoglio
};
```
Campi: `y` = Yahoo symbol, `t` = tipo, `s` = settore, `g` = area geografica.
Certificati hanno `y: null` (nessun prezzo live).

### Tipo strumento — rilevato da `guessType(ticker, isin, desc)`
- Ticker `P1*`, `P2*`, `BT*`, `NL*` oppure ISIN `NLBNPIT*` → `Certif.`
- Descrizione contiene keyword ETF → `ETF`
- Altrimenti → `Azione`

---

## Tabella strumenti live — 14 colonne
Ticker | Strumento | Tipo | Q.tà | Prezzo Medio | Prezzo Live | Valore (€) | Peso % | P&L (€) | P&L % | Total Return | YoC % | Barra | Data Prezzo

- **Total Return** = P&L latente + tutti i redditi storici ricevuti da quel ticker
- **YoC %** = reddito totale ricevuto / prezzo medio di carico
- **Data Prezzo** = ora (se oggi) oppure `dd/mm` (se precedente)
- Colspan separator row e total row: **14**

---

## Import CSV — 3 modalità
1. **↑ Aggiorna** (`csvFileUpdate`) — sostituisce tutto il localStorage con il nuovo CSV
2. **↑ Incrementale** (`csvFileIncremental`) — merge: mantiene righe cache precedenti al `minDate(newCSV) - 1 giorno`, appende le nuove
3. **🗑 Cancella dati** — modale di conferma → svuota localStorage

All'avvio, se localStorage ha dati → carica automaticamente senza mostrare la drop zone.

---

## Scraping Yahoo Finance

```html
<!-- struttura attesa nella pagina -->
<span data-testid="qsp-price">14.86</span>
<span data-testid="qsp-price-change">+0.16</span>
<span data-testid="qsp-price-change-percent">(+1.06%)</span>
```

Regex chiave per il change%: `/data-testid="qsp-price-change-percent"[^>]*>\s*\(?([+-]?[\d.,]+)%/`  
Le classi CSS sono instabili — usare solo `data-testid`.

CORS proxy (in ordine di tentativo):
1. `/api/proxy?url={encoded_url}` — Vercel serverless (deployed), prima scelta
2. `https://corsproxy.io/?{encoded_url}`
3. `https://api.allorigins.win/raw?url={encoded_url}`
4. `https://api.codetabs.com/v1/proxy?quest={encoded_url}`

Il proxy Vercel (`api/proxy.js`) accetta URL Yahoo Finance, `investimenti.bnpparibas.it` e `www.borsaitaliana.it`.

### Prezzi certificati BNP Paribas
URL: `https://investimenti.bnpparibas.it/product-details/{ISIN}/`
Funzione: `scrapeBNPPrice(isin)` — estrae bid e ask, calcola mid.
Chiave nel price map: ISIN (es. `NLBNPIT2EPS1`) invece del simbolo Yahoo.
In `renderTable()`: `const q = pos.yahoo ? pm[pos.yahoo] : (pos.isin ? pm[pos.isin] : null)`
In `fetchPrices()`: i certificati `liveBNP = positions.filter(p => !p.yahoo && p.isin?.startsWith('NLBNPIT'))`

Struttura HTML reale della pagina BNP:
```html
<span class=" push-field" data-field="bid"  data-item="X0000010800{ISIN}">100,16</span>
<span class=" push-field" data-field="ask"  data-item="X0000010800{ISIN}">100,16</span>
```
Formato numeri: italiano (virgola decimale, punto migliaia) → `parseIT = s => parseFloat(s.replace(/\./g,'').replace(',','.'))`
Il campo `percentChange` potrebbe non essere presente — il fallback è `null`.

---

## Watchlist — dividendi/cedole
Colonne: Ticker | Strumento | Tipo | Prezzo | Var. Oggi | Perf. | Div./Cedola | Div. annuo | Yield | P.Aggiunto | Aggiunto il | Agg. | ✕ (**13**, `WL_COLS`).
- `fetchDividendInfo(sym)`: chart API `query1.finance.yahoo.com/v8/finance/chart/{sym}?range=2y&interval=1d&events=div`.
  Frequenza = intervallo **mediano** tra pagamenti (≤45g mensile, ≤120 trimestrale, ≤240 semestrale, altrimenti annuale).
  Importo annuo = somma ultimi N pagamenti (N = pagamenti/anno). Nessun pagamento negli ultimi 15 mesi → `NO`.
  Fallback: "Forward Dividend & Yield" dalla pagina quote (solo importo, frequenza `?`).
- Elementi BI: `item.ticker` = "Codice Alfanumerico" della scheda (es. WBD, NEXI, RACE), mostrato al posto dell'ISIN; se manca viene completato al primo refresh prezzi.
- Colonna Ticker: simbolo (Yahoo) o ticker BI in grassetto, **ISIN sotto** quando noto (elemento o portafoglio). Titoli esteri senza ISIN: niente seconda riga.
- `resolveIsinBI(item)`: ISIN dei simboli `.MI` cercando su BI per nome (poi prime 3 parole, poi ticker) e accettando un candidato
  **solo se** il "Codice Alfanumerico" della scheda = ticker senza `.MI`. Salvato in `item.isin`/`item.mic`; tentativo fallito ripetuto dopo 30 giorni (`isinCheckedAt`).
- Prezzo Yahoo mancante per un `.MI` con ISIN noto → fallback prezzo Borsa Italiana (`via: 'bi'`).
- Provider elemento (`item.provider`): `yahoo` | `bi` (Borsa Italiana, chiave cache `bi:ISIN`) | `bnp` (certificato). Elementi vecchi senza provider → dedotto.
- Fonte dividendi (`wlDivSource`): `bi` per elementi BI non certificati e per simboli `.MI` con ISIN noto dal portafoglio; `yahoo` altrimenti; certificati solo manuale.
  Ricerca BI per ticker inaffidabile (ISP → obbligazioni): l'ISIN si ricava solo da elemento o portafoglio. Cache dividendi: `bi:ISIN` o simbolo Yahoo.
- Ricerca watchlist: Yahoo + Borsa Italiana in parallelo (`WL_SEARCH`, onclick per indice). ISIN `NLBNPIT*` → pagina BNP.
- Yield con dividendo in valuta diversa dal prezzo (ETF in USD) → cambio Yahoo `{FROM}{TO}=X`, cache `directa_fx_v1` 24h; senza cambio → `n/c`.
- `item.divManual = { freq, amount }` vince sempre sull'automatico; ↺ nell'editor torna all'auto. Certificati: solo manuale.
- Yield = importo annuo / prezzo attuale (lordo, valuta nativa: nessuna conversione).
- Valuta: `meta.currency` del chart, altrimenti suffisso borsa EU → EUR; ignota → numero senza simbolo.
- Click su ticker → `openWatchlistModal(key)`: se lo strumento è (stato) in portafoglio apre `openTickerModal`, altrimenti modale watchlist.
- Testo esterno in HTML → `escHtml()`; argomenti stringa negli `onclick` → `jsAttr()`.

## Libreria Borsa Italiana — `lib/borsaitaliana.js`
Scraping read-only, nessuna dipendenza, browser (`window.BorsaItaliana`) + Node. Trasporto iniettato:
`const bi = BorsaItaliana.create({ fetchText: fetchTextProxy })`. Caricata in `index.html` dopo Chart.js; istanza globale `BI`.
- `search(q, {types})` → `[{ name, isin, mic, type, url }]` (prima pagina risultati, deduplicati)
- `getQuote(isin, {mic})` → ticker (Codice Alfanumerico), prezzo, var%, ultimo contratto, fase, campi scheda (`fields`), ETF `dividendPolicy`/`fundCurrency`, certificati emittente/barriera/scadenza
- `getDividends(isin|quote)` → `{ quote, dividends, summary }`; `summary = { freq, annualAmount, currency, lastExDate, next, specialsLastYear }`
- URL chiave: `scheda.html?code={ISIN}` senza mic → redirect al mercato principale (MTAA / ETFP / SEDX).
  Dividendi azioni: `/borsa/quotazioni/azioni/elenco-completo-dividendi.html?isin=&mic=` (colonna **Tipo Dividendo**: straordinari esclusi da `annualAmount`).
  Dividendi ETF: `/borsa/etf/dividendi.html?isin=&mic=ETFP` — importi in **valuta del fondo** (es. USD) mentre il prezzo è in EUR.
- Certificati: prezzo vuoto senza contratti → fallback "Prezzo di riferimento" (`priceSource`); cedole non presenti in scheda.

## Score Diversificazione (KPI + `openDivScoreModal()`)
`computeDiversification(positions, pm)` → 0–100, pesi a valore di mercato (fallback costo), N eff. = 1/Σw² (Herfindahl):
- Posizioni 40% (target N eff. 25): ETF ampio (multi-settore/Globale) = 10 titoli, altri ETF = 5, azioni/certificati = 1
- Settori 30% (target 8): ETF multi-settore spalmati su 10 settori virtuali
- Aree 30% (target 5): "Globale" ripartito ~62% USA / 16% Europa / 10% Pacifico / 12% Emergenti
- Settore/area `Altro` (ticker assente da TMETA) **escluso** dal calcolo e dichiarato; avviso se > 20%
- Avvisi: singolo titolo > 10%, settore > 30%, Italia > 40%, certificati > 25%
- La modale elenca i **ticker aperti assenti da TMETA** (ticker · ISIN · descrizione · peso), selezionabili per copia: è il modo per sapere cosa aggiungere
Ricalcolato a ogni `renderTable(pm)`.

## Etichette grafici (plugin inline, nessuna dipendenza)
- `stackTotalsPlugin` (yearlyChart): lordo sopra ogni colonna + "netto" sotto; serve `grace` sull'asse y
- `arcLabelsPlugin` (incPieChart): importo + % sugli spicchi ≥ 6%, totale al centro
- `yearlyChart` mostra importi **lordi** (`div_g`/`etf_g`/`coup_g`); il netto è in tooltip/etichetta

## Fiscalità italiana (risparmio amministrato)
- Minusvalenze compensabili entro **4 anni** (FIFO per anno)
- **Cedole certificati** = redditi diversi → compensano le minusvalenze
- Formula tabella PL: `compensato = plusv + cedole; net = compensato - minusv`
- Anni scaduti o con net ≥ 0 mostrano badge "Compensato" / "Scaduto"

---

## Sezioni del dashboard (ordine nel DOM)
1. Header con KPI (valore portafoglio, P&L totale, ultimo aggiornamento)
2. Filtro anno + pulsanti import/cache
3. Tabella strumenti live (`#liveTable`)
4. Grafici dinamici (movimenti mensili, redditi annuali, composizione)
5. Calendario dividendi (`renderDivCalendar`)
6. Tabella Plusvalenze/Minusvalenze unificata con cedole e scadenze
7. Modale dettaglio ticker (`openTickerModal(ticker)`)
8. Modale conferma cancellazione dati (`openClearModal()`)

// Cross-venue quote sampler: Kalshi vs Polymarket, same game, same side, once a
// minute while games are live. The question it answers is the one real-money
// question left for a US operator (Kalshi is legal to trade from the US via its
// own API): does Kalshi's quote lag Polymarket's by enough to pay Kalshi's
// 7% x p(1-p) taker fee, or is there room to quote on Kalshi around Polymarket's
// mid? Pregame scans (Oct 12 2026, 103 NCAAF/MLB/WNBA games) found a median
// |mid difference| of 0.5c and zero fee-clearing crossings - so the answer, if
// there is one, lives in-game, at minute resolution. Rows go to D1
// `xvenue_quotes`; `xvenueReport` reads them back.

import { KALSHI_API, kalshiHeaders, kalshiAuthConfigured, kalshiLevelsOf } from './kalshi.js';
const GAMMA_API = 'https://gamma-api.polymarket.com';
const CLOB_API = 'https://clob.polymarket.com';
const US_API = 'https://gateway.polymarket.us';   // Polymarket US public market data (no key)
// The gateway's market data is served from Cloudflare's edge cache (cache-control: public,
// max-age=30): on Nov 12 2026 /book and /bbo answered cf-cache-status HIT with age up to 29s,
// while global Polymarket (CLOB POST /books) and Kalshi are read live. A US quote up to 30s old
// next to a live global one reads as "the US book has not followed yet" when the venue already
// has: the US lane's 10 live FOK orders on Nov 11-12 all came back unfilled. A unique query
// string is a cache miss (cf-cache-status MISS, last-modified = now), i.e. the book as of now.
// Every US price read (sampler, fill probe, executor, scalp lane) goes through this.
export const freshUrl = (url) => `${url}${url.includes('?') ? '&' : '?'}_=${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

export const XV_KEYS = { PAIRS: 'xv_pairs', LAST: 'xv_last', BOOT: 'xv_boot', KALSHI_COOLDOWN: 'xv_kalshi_cooldown' };
export const XV_KALSHI_COOLDOWN_S = 300;           // after a 429 on the per-minute quote call, skip Kalshi for 5 minutes
export const XV_PAIRS_TTL_MS = 30 * 60e3;        // pairs change slowly; fewer Kalshi series calls
export const XV_LIVE_BEFORE_MS = 30 * 60e3;        // start sampling 30 min before kickoff
export const XV_LIVE_AFTER_MS = 4.5 * 3600e3;      // ... and stop 4.5h after it
export const XV_PRUNE_DAYS = 14;
export const KALSHI_TAKER_RATE = 0.07;             // per-contract taker fee = rate x p(1-p) (Kalshi fee schedule)
export const US_TAKER_RATE = 0.11;                 // Polymarket US taker fee = 0.11 x p(1-p) (the markets' own feeCoefficient: 0.0695 through October 2026, 0.095 to Nov 24, 0.11 from Nov 27)
export const US_MAX_BBO_CALLS = 40;                // per minute, one per live game
export const US_PARALLEL = 10;                     // of those, read at once (the gateway allows 25 requests a second per address)

export const XV_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS xvenue_quotes (
    ts INTEGER NOT NULL, sport TEXT NOT NULL, game TEXT NOT NULL, team TEXT NOT NULL, phase TEXT,
    k_ticker TEXT, k_bid REAL, k_ask REAL, k_last REAL,
    p_token TEXT, p_bid REAL, p_ask REAL, p_last REAL, p_fee_rate REAL)`,
  `CREATE INDEX IF NOT EXISTS idx_xv_ts ON xvenue_quotes(ts)`,
  `CREATE INDEX IF NOT EXISTS idx_xv_game ON xvenue_quotes(game, team, ts)`,
  `ALTER TABLE xvenue_quotes ADD COLUMN us_bid REAL`,
  `ALTER TABLE xvenue_quotes ADD COLUMN us_ask REAL`,
  `ALTER TABLE xvenue_quotes ADD COLUMN us_last REAL`,
  `ALTER TABLE xvenue_quotes ADD COLUMN us_bid_qty REAL`,    // shares shown at the US best bid / ask (from /book; null when only /bbo answered)
  `ALTER TABLE xvenue_quotes ADD COLUMN us_ask_qty REAL`,
];

export const XV_SPORTS = {
  nfl: { series: 'KXNFLGAME', tags: ['nfl'], us: 'nfl' },
  cfb: { series: 'KXNCAAFGAME', tags: ['cfb'], us: 'cfb' },
  nba: { series: 'KXNBAGAME', tags: ['nba'], us: 'nba' },
  nhl: { series: 'KXNHLGAME', tags: ['nhl'], us: 'nhl' },
  mlb: { series: 'KXMLBGAME', tags: ['mlb'], us: 'mlb' },
  wnba: { series: 'KXWNBAGAME', tags: ['wnba'], us: null },
};

// Kalshi names pro teams by city ("Calgary wins"); Polymarket by nickname
// ("Bills") or full name ("Cleveland Guardians"). City -> nicknames; cities
// with two teams list both and the opponent disambiguates.
const CITY = {
  nfl: { arizona: ['cardinals'], atlanta: ['falcons'], baltimore: ['ravens'], buffalo: ['bills'], carolina: ['panthers'], chicago: ['bears'], cincinnati: ['bengals'], cleveland: ['browns'], dallas: ['cowboys'], denver: ['broncos'], detroit: ['lions'], 'green bay': ['packers'], houston: ['texans'], indianapolis: ['colts'], jacksonville: ['jaguars'], 'kansas city': ['chiefs'], 'las vegas': ['raiders'], 'los angeles': ['rams', 'chargers'], la: ['rams', 'chargers'], miami: ['dolphins'], minnesota: ['vikings'], 'new england': ['patriots'], 'new orleans': ['saints'], 'new york': ['giants', 'jets'], ny: ['giants', 'jets'], philadelphia: ['eagles'], pittsburgh: ['steelers'], 'san francisco': ['49ers'], seattle: ['seahawks'], 'tampa bay': ['buccaneers'], tennessee: ['titans'], washington: ['commanders'] },
  nba: { atlanta: ['hawks'], boston: ['celtics'], brooklyn: ['nets'], charlotte: ['hornets'], chicago: ['bulls'], cleveland: ['cavaliers'], dallas: ['mavericks'], denver: ['nuggets'], detroit: ['pistons'], 'golden state': ['warriors'], houston: ['rockets'], indiana: ['pacers'], 'los angeles': ['lakers', 'clippers'], la: ['lakers', 'clippers'], memphis: ['grizzlies'], miami: ['heat'], milwaukee: ['bucks'], minnesota: ['timberwolves'], 'new orleans': ['pelicans'], 'new york': ['knicks'], ny: ['knicks'], 'oklahoma city': ['thunder'], orlando: ['magic'], philadelphia: ['76ers'], phoenix: ['suns'], portland: ['trail blazers', 'blazers'], sacramento: ['kings'], 'san antonio': ['spurs'], toronto: ['raptors'], utah: ['jazz'], washington: ['wizards'] },
  nhl: { anaheim: ['ducks'], boston: ['bruins'], buffalo: ['sabres'], calgary: ['flames'], carolina: ['hurricanes'], chicago: ['blackhawks'], colorado: ['avalanche'], columbus: ['blue jackets'], dallas: ['stars'], detroit: ['red wings'], edmonton: ['oilers'], florida: ['panthers'], 'los angeles': ['kings'], la: ['kings'], minnesota: ['wild'], montreal: ['canadiens'], nashville: ['predators'], 'new jersey': ['devils'], 'new york': ['rangers', 'islanders'], ny: ['rangers', 'islanders'], ottawa: ['senators'], philadelphia: ['flyers'], pittsburgh: ['penguins'], 'san jose': ['sharks'], seattle: ['kraken'], 'st louis': ['blues'], 'tampa bay': ['lightning'], toronto: ['maple leafs'], utah: ['mammoth', 'hockey club'], vancouver: ['canucks'], vegas: ['golden knights'], washington: ['capitals'], winnipeg: ['jets'] },
  mlb: { arizona: ['diamondbacks'], atlanta: ['braves'], baltimore: ['orioles'], boston: ['red sox'], chicago: ['cubs', 'white sox'], cincinnati: ['reds'], cleveland: ['guardians'], colorado: ['rockies'], detroit: ['tigers'], houston: ['astros'], 'kansas city': ['royals'], 'los angeles': ['dodgers', 'angels'], la: ['dodgers', 'angels'], miami: ['marlins'], milwaukee: ['brewers'], minnesota: ['twins'], 'new york': ['yankees', 'mets'], ny: ['yankees', 'mets'], oakland: ['athletics'], philadelphia: ['phillies'], pittsburgh: ['pirates'], 'san diego': ['padres'], 'san francisco': ['giants'], seattle: ['mariners'], 'st louis': ['cardinals'], 'tampa bay': ['rays'], texas: ['rangers'], toronto: ['blue jays'], washington: ['nationals'], athletics: ['athletics'] },
  wnba: { atlanta: ['dream'], chicago: ['sky'], connecticut: ['sun'], dallas: ['wings'], 'golden state': ['valkyries'], indiana: ['fever'], 'las vegas': ['aces'], 'los angeles': ['sparks'], la: ['sparks'], minnesota: ['lynx'], 'new york': ['liberty'], ny: ['liberty'], phoenix: ['mercury'], seattle: ['storm'], washington: ['mystics'] },
  cfb: {},
};

export const norm = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/['\u2019]/g, '').replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();

// Does a Kalshi team label name the same team as a Polymarket outcome label?
// Pro sports: exact, or city -> nickname via CITY, or one label is the other
// plus words on a word boundary ("Calgary" / "Calgary Flames", "49ers" /
// "San Francisco 49ers"). College: exact, same word count with per-word
// prefixes ("Kansas St" / "Kansas State"), or the same name plus a short
// qualifier ("Miami (FL)" / "Miami") - never a bare prefix, so "Kansas" is
// not "Kansas State".
export function teamMatch(sport, kalshiTeam, polyOutcome) {
  const k = norm(kalshiTeam).replace(/ wins?$/, ''), p = norm(polyOutcome);
  if (!k || !p) return false;
  if (k === p) return true;
  const kw = k.split(' '), pw = p.split(' ');
  if (sport === 'cfb') {
    if (kw.length === pw.length && kw.every((w, i) => w.length >= 2 && pw[i].length >= 2 && (w.startsWith(pw[i].slice(0, 3)) || pw[i].startsWith(w.slice(0, 3))))) return true;
    const [longer, shorter] = kw.length > pw.length ? [kw, pw] : [pw, kw];
    return shorter.length > 0 && shorter.every((w, i) => longer[i] === w) && longer.slice(shorter.length).every(w => w.length <= 2);
  }
  if (p.startsWith(k + ' ') || p.endsWith(' ' + k) || k.startsWith(p + ' ') || k.endsWith(' ' + p)) return true;
  const nicks = (CITY[sport] || {})[k] || [];
  for (const n of nicks) if (p === n || p.endsWith(' ' + n)) return true;
  return false;
}

// How strongly a label names a Polymarket outcome, 0 = not the same team.
// teamMatch alone can pass both ways round in one game: in college the
// per-word rule takes a shared three-letter start, so "Tulsa" passes for
// "Tulane" (Nov 8 2026: the sampler paired Kalshi's Tulsa leg with
// Polymarket's Tulane and read a 57c Kalshi/US cross for 176 minutes). So
// an exact name scores 100, a pro city / nickname / extra-word match 50, and
// a college per-word match sums 3 for the same word, 2 for an abbreviation
// (one word the start of the other: "St" / "State"), 1 for a shared start;
// the callers take the stronger pairing.
export function teamMatchScore(sport, kalshiTeam, polyOutcome) {
  const k = norm(kalshiTeam).replace(/ wins?$/, ''), p = norm(polyOutcome);
  if (!k || !p) return 0;
  if (k === p) return 100;
  if (!teamMatch(sport, kalshiTeam, polyOutcome)) return 0;
  const kw = k.split(' '), pw = p.split(' ');
  if (sport !== 'cfb' || kw.length !== pw.length) return 50;
  return kw.reduce((s, w, i) => s + (w === pw[i] ? 3 : (w.startsWith(pw[i]) || pw[i].startsWith(w)) ? 2 : 1), 0);
}

// Pure: which way two labels pair with two outcomes. { map: [0, 1] } = label
// i is outcome i, { map: [1, 0] } = crossed, with the pairing's score; null
// when neither way pairs both, or both ways score the same (ambiguous: the
// game is skipped rather than guessed).
export function orientLegs(sport, labels, outcomes) {
  const s = (i, j) => teamMatchScore(sport, labels[i], outcomes[j]);
  const a = s(0, 0) && s(1, 1) ? s(0, 0) + s(1, 1) : 0;
  const b = s(0, 1) && s(1, 0) ? s(0, 1) + s(1, 0) : 0;
  if (a === b) return null;
  return a > b ? { map: [0, 1], score: a } : { map: [1, 0], score: b };
}

const parseArr = (v) => { if (Array.isArray(v)) return v; try { return JSON.parse(v || '[]'); } catch { return []; } };

// Pure: Kalshi open game markets (two per event) + Polymarket moneyline
// markets -> matched legs. Both teams must match and the start times must be
// within 14h (Kalshi's expected_expiration is game end + settlement buffer);
// the strongest pairing wins (orientLegs), then the nearest start.
export function matchPairs(sport, kalshiMarkets, polyMarkets, nowMs = Date.now()) {
  const byEvent = new Map();
  for (const m of kalshiMarkets || []) {
    if (!m || !m.event_ticker) continue;
    (byEvent.get(m.event_ticker) || byEvent.set(m.event_ticker, []).get(m.event_ticker)).push(m);
  }
  const poly = [];
  for (const m of polyMarkets || []) {
    if (!m || m.closed || m.active === false) continue;
    if (m.sportsMarketType && m.sportsMarketType !== 'moneyline') continue;
    const outcomes = parseArr(m.outcomes), tokens = parseArr(m.clobTokenIds);
    if (outcomes.length !== 2 || tokens.length !== 2) continue;
    const start = Date.parse(m.gameStartTime || m.startDate || m.endDate || '');
    if (!Number.isFinite(start)) continue;
    const fee = m.feeSchedule && typeof m.feeSchedule.rate === 'number' ? m.feeSchedule.rate : null;
    poly.push({ m, outcomes, tokens, start, fee, title: m.question || m.slug || '' });
  }
  const pairs = [];
  for (const [evt, ms] of byEvent) {
    if (ms.length !== 2) continue;
    const teams = ms.map(x => String(x.yes_sub_title || x.title || '').replace(/ wins?$/i, ''));
    const kEnd = Date.parse(ms[0].expected_expiration_time || ms[0].close_time || '');
    let best = null;
    for (const p of poly) {
      if (Number.isFinite(kEnd) && Math.abs(p.start - kEnd) > 14 * 3600e3) continue;
      const o = orientLegs(sport, teams, p.outcomes);
      if (!o) continue;
      const dt = Number.isFinite(kEnd) ? Math.abs(p.start - kEnd) : 0;
      if (!best || o.score > best.score || (o.score === best.score && dt < best.dt)) best = { p, map: o.map, dt, score: o.score };
    }
    if (!best) continue;
    const { p, map } = best;
    pairs.push({
      sport, event: evt, game: p.title.slice(0, 60), startMs: p.start, feeRate: p.fee,
      legs: ms.map((k, i) => ({ team: p.outcomes[map[i]], kTicker: k.ticker, pToken: p.tokens[map[i]] })),
    });
  }
  return pairs;
}

export function isLive(pair, nowMs) {
  return pair.startMs - XV_LIVE_BEFORE_MS <= nowMs && nowMs <= pair.startMs + XV_LIVE_AFTER_MS;
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// Kalshi 429s most unauthenticated calls that arrive from Cloudflare's shared
// egress (the same calls from elsewhere return 200), so calls are signed with
// the operator's API key when KALSHI_API_KEY_ID / KALSHI_PRIVATE_KEY are set
// (src/kalshi.js, pushed by push-kalshi-key.yml). Either way: identify
// ourselves, honour Retry-After, back off 2s/4s/8s.
export { KALSHI_UA } from './kalshi.js';
export const KALSHI_RETRIES = 3;
async function kalshiJson(env, path, retry = KALSHI_RETRIES) {
  const { headers } = await kalshiHeaders(env, 'GET', path);
  const res = await fetch(`${KALSHI_API}${path}`, { headers });
  if (res.status === 429 && retry > 0) {
    const ra = Number(res.headers && typeof res.headers.get === 'function' ? res.headers.get('retry-after') : 0);
    await sleep(Number.isFinite(ra) && ra > 0 ? Math.min(ra, 10) * 1000 : 2000 * Math.pow(2, KALSHI_RETRIES - retry));
    return kalshiJson(env, path, retry - 1);
  }
  if (res.status === 401 || res.status === 403) throw new Error(`kalshi ${res.status} (check KALSHI_API_KEY_ID / KALSHI_PRIVATE_KEY) ${path.slice(0, 40)}`);
  if (!res.ok) throw new Error(`kalshi ${res.status} ${path.slice(0, 60)}`);
  return res.json();
}

async function gammaMarketsByTag(tag, nowMs = Date.now()) {
  const out = [];
  const endMin = new Date(nowMs - 6 * 3600e3).toISOString();
  for (let off = 0; off < 400; off += 100) {
    const res = await fetch(`${GAMMA_API}/events?tag_slug=${encodeURIComponent(tag)}&active=true&closed=false&limit=100&offset=${off}&order=endDate&ascending=true&end_date_min=${encodeURIComponent(endMin)}`);
    if (!res.ok) break;
    const events = await res.json();
    for (const e of events) for (const m of e.markets || []) {
      // keep only what matching needs: a page of sports events is megabytes of descriptions
      out.push({ question: m.question, slug: m.slug, outcomes: m.outcomes, clobTokenIds: m.clobTokenIds, gameStartTime: m.gameStartTime, startDate: m.startDate || e.startDate, endDate: m.endDate, sportsMarketType: m.sportsMarketType, feeSchedule: m.feeSchedule, active: m.active, closed: m.closed, _event: e.title });
    }
    if (events.length < 100) break;
  }
  return out;
}

// Polymarket US (gateway.polymarket.us/v2/leagues/{slug}/events): the league's
// upcoming games with their moneyline market. Pure matcher below; this fetch
// returns slim rows {slug, startMs, teams:[long, short]} where `long` is the
// side the US instrument quotes (bestBid/bestAsk belong to it).
async function usLeagueGames(league) {
  const res = await fetch(`${US_API}/v2/leagues/${encodeURIComponent(league)}/events?limit=100`);
  if (!res.ok) throw new Error(`polymarket.us ${res.status}`);
  const data = await res.json();
  const out = [];
  for (const e of data.events || []) {
    if (!e || e.closed || e.ended) continue;
    const ml = (e.markets || []).find(m => m && (m.sportsMarketTypeV2 === 'SPORTS_MARKET_TYPE_MONEYLINE' || /winner|moneyline/i.test(m.sportsMarketType || '')) && Array.isArray(m.marketSides) && m.marketSides.length === 2);
    if (!ml) continue;
    const sides = [...ml.marketSides].sort((a, b) => (b.long ? 1 : 0) - (a.long ? 1 : 0));   // long first
    out.push({ slug: ml.slug, startMs: Date.parse(e.startDate || e.startTime || ''), teams: sides.map(s => (s.team && s.team.name) || s.description || '') });
  }
  return out;
}

// Pure: attach each pair's Polymarket US market (slug + which leg is the US
// instrument's long side). Both teams must match and kickoffs be within 6h;
// the strongest pairing wins (orientLegs), so a long side is never mapped to
// the wrong leg on a shared-prefix match.
export function attachUs(sport, pairs, usGames) {
  let n = 0;
  for (const p of pairs || []) {
    if (!p || !Array.isArray(p.legs) || p.legs.length !== 2) continue;
    let best = null;
    for (const g of usGames || []) {
      if (!Number.isFinite(g.startMs) || Math.abs(g.startMs - p.startMs) > 6 * 3600e3) continue;
      const o = orientLegs(sport, g.teams || [], [p.legs[0].team, p.legs[1].team]);
      if (!o) continue;
      const dt = Math.abs(g.startMs - p.startMs);
      if (!best || o.score > best.score || (o.score === best.score && dt < best.dt)) best = { g, longIdx: o.map[0], score: o.score, dt };
    }
    if (!best) continue;
    p.usSlug = best.g.slug; p.usLongIdx = best.longIdx; n++;
  }
  return n;
}

// Rebuild the matched-pairs list (Kalshi game series x Polymarket tags, plus
// the Polymarket US moneyline where one exists), one Kalshi call and one
// Polymarket US call per sport. Cached in KV for XV_PAIRS_TTL_MS; games are
// kept while they are within 36h ahead or 6h behind.
export async function buildPairs(env, nowMs = Date.now()) {
  const pairs = []; const diag = {};
  for (const [sport, cfg] of Object.entries(XV_SPORTS)) {
    try {
      const k = await kalshiJson(env, `/markets?series_ticker=${cfg.series}&status=open&limit=1000`);
      const kal = (k.markets || []).filter(m => { const t = Date.parse(m.expected_expiration_time || m.close_time || ''); return !Number.isFinite(t) || (t > nowMs - 6 * 3600e3 && t < nowMs + 48 * 3600e3); });
      if (!kal.length) { diag[sport] = { kalshi: 0 }; continue; }
      let poly = [];
      for (const tag of cfg.tags) poly = poly.concat(await gammaMarketsByTag(tag, nowMs));
      const got = matchPairs(sport, kal, poly, nowMs).filter(p => p.startMs > nowMs - 6 * 3600e3 && p.startMs < nowMs + 36 * 3600e3);
      diag[sport] = { kalshi: kal.length, poly: poly.length, matched: got.length };
      if (cfg.us && got.length) {
        try { diag[sport].us = attachUs(sport, got, await usLeagueGames(cfg.us)); }
        catch (e) { diag[sport].usError = e.message.slice(0, 60); }
      }
      pairs.push(...got);
    } catch (e) { diag[sport] = { error: e.message.slice(0, 80) }; }
    await sleep(2500);   // pace the Kalshi series calls (6 sports x 2.5s fits the cron easily)
  }
  const blob = { builtAt: nowMs, pairs, diag, kalshiAuth: kalshiAuthConfigured(env) };
  try { await env.SIGNALS_CACHE.put(XV_KEYS.PAIRS, JSON.stringify(blob), { expirationTtl: 3600 }); } catch (e) {}
  return blob;
}

// Polymarket US top of book for one market: best bid/ask with the shares shown
// there (/book), else best bid/ask alone (/bbo). null when neither answers.
export async function usTopOfBook(slug, { fetchImpl } = {}) {
  const f = fetchImpl || fetch;
  const v = (x) => (x && x.value != null ? Number(x.value) : null);
  try {
    const res = await f(freshUrl(`${US_API}/v1/markets/${encodeURIComponent(slug)}/book`));
    if (res.ok) {
      const md = (await res.json()).marketData || {};
      const top = (lv, pick) => { const xs = (lv || []).map(l => ({ px: v(l.px), qty: l.qty != null ? Number(l.qty) : null })).filter(l => l.px > 0); if (!xs.length) return null; return xs.reduce((a, b) => (pick(b.px, a.px) ? b : a)); };
      // the gateway names the ask side `offers` (older docs: `asks`); either is accepted
      const b = top(md.bids, (x, y) => x > y), a = top(md.offers || md.asks, (x, y) => x < y);
      if (b || a) return { bid: b ? b.px : null, ask: a ? a.px : null, last: null, bidQty: b ? b.qty : null, askQty: a ? a.qty : null };
    }
  } catch (e) { /* fall through to /bbo */ }
  const res = await f(freshUrl(`${US_API}/v1/markets/${encodeURIComponent(slug)}/bbo`));
  if (!res.ok) return null;
  const md = (await res.json()).marketData || {};
  return { bid: v(md.bestBid), ask: v(md.bestAsk), last: v(md.lastTradePx), bidQty: null, askQty: null };
}

// Kalshi's top of book from one order book: the best YES bid, and the best YES offer, which is
// 1 - the best NO bid (Kalshi lists bids only). Sizes are the contracts at those levels.
export function kalshiTop(entry) {
  const lv = kalshiLevelsOf(entry);
  const yb = lv.yes[0] || null, nb = lv.no[0] || null;
  return { bid: yb ? yb.px : null, ask: nb ? Math.round((1 - nb.px) * 10000) / 10000 : null, last: null, bidQty: yb ? yb.qty : null, askQty: nb ? nb.qty : null };
}

const bestOf = (book) => {
  const asks = (book?.asks || []).map(a => Number(a.price)).filter(x => x > 0), bids = (book?.bids || []).map(a => Number(a.price)).filter(x => x > 0);
  return { bid: bids.length ? Math.max(...bids) : null, ask: asks.length ? Math.min(...asks) : null, last: book?.last_trade_price != null ? Number(book.last_trade_price) : null };
};

// One sample: Kalshi top-of-book (one call, ticker list) + Polymarket books
// (one POST) for every live leg -> D1 rows. Returns a small status object.
// `hooks.afterSample(sampledLiveLegs, nowMs)` runs once the rows are stored
// (the Polymarket US paper lane, src/us-lane.js, hangs off it); its result
// lands in status.usLane and its failure never fails the sample.
export async function sampleXvenue(env, nowMs = Date.now(), hooks = {}) {
  const mark = async (stage, extra) => { try { await env.SIGNALS_CACHE.put(XV_KEYS.BOOT, JSON.stringify({ at: new Date(nowMs).toISOString(), stage, ...(extra || {}) }), { expirationTtl: 86400 }); } catch (e) {} };
  await mark('start');
  let blob = null;
  try { blob = await env.SIGNALS_CACHE.get(XV_KEYS.PAIRS, { type: 'json' }); } catch (e) {}
  if (!blob || !Array.isArray(blob.pairs) || nowMs - (blob.builtAt || 0) > XV_PAIRS_TTL_MS) { await mark('build'); blob = await buildPairs(env, nowMs); }
  const live = blob.pairs.filter(p => isLive(p, nowMs));
  await mark('quotes', { pairs: blob.pairs.length, live: live.length });
  const status = { at: new Date(nowMs).toISOString(), pairs: blob.pairs.length, live: live.length, rows: 0, kalshiAuth: kalshiAuthConfigured(env), diag: blob.diag };
  if (!live.length) {
    // Nothing to sample, but the lane still has marks to fill and backfills to run between games.
    if (typeof hooks.afterSample === 'function') { try { status.usLane = await hooks.afterSample([], nowMs); } catch (e) { status.usLaneError = e.message.slice(0, 80); } }
    try { await env.SIGNALS_CACHE.put(XV_KEYS.LAST, JSON.stringify(status), { expirationTtl: 86400 }); } catch (e) {}
    await mark('done', { rows: 0, live: 0 }); return status;
  }
  const legs = live.flatMap(p => p.legs.map((l, i) => ({ ...l, sport: p.sport, game: p.game, startMs: p.startMs, feeRate: p.feeRate, usSlug: p.usSlug || null, usLong: p.usLongIdx === i })));
  // The three venues are read at the same moment (Nov 18 2026). They used to be read one after
  // another (Kalshi, then Polymarket, then Polymarket US one game at a time), so Kalshi's quote was
  // seconds older than the US one: a score landing in between read as a cross between the two
  // US-legal venues and as a stale Kalshi quote against Polymarket (the cross test's first two
  // nights: 34 of 34 sampled crosses gone on the real books, the US price exactly where the sample
  // had it and Kalshi's 8.6c away). status.readMs = when each venue's read finished, counted from
  // the start of the reads; skewMs = the spread between the first and the last.
  const kq = new Map(), pq = new Map(), uq = new Map();
  const readStart = Date.now(); const readMs = {};
  const chunks = (n) => Array.from({ length: Math.ceil(legs.length / n) }, (_, i) => legs.slice(i * n, i * n + n));
  const readKalshi = async () => {
    let kalshiCooldown = null; try { kalshiCooldown = await env.SIGNALS_CACHE.get(XV_KEYS.KALSHI_COOLDOWN); } catch (e) {}
    if (kalshiCooldown) { status.kalshiSkipped = 'cooldown after 429'; return; }
    // Kalshi's price comes from its ORDER BOOKS (Nov 19 2026), one call for 40 markets. The market
    // list (/markets?tickers=) the sampler used is served from a cache (cache-control: public,
    // max-age=15 at CloudFront, and Kalshi's own layer behind it: x-kalshi-cache-hits), so its
    // yes_bid / yes_ask could be many seconds old next to live Polymarket and Polymarket US prices:
    // in every one of 43 "crosses" the cross lane looked at, the US price was where the sample had
    // it, global Polymarket agreed with it, Kalshi's own order book agreed with both, and the list's
    // quote was 3-28c away. The list stays as the fallback when the order-book read fails (other
    // than a 429), flagged in status.kalshiSource.
    const n4 = (v) => (v == null || v === '' ? null : Number(v));
    const cooldown = async (e) => { if (/429/.test(e.message)) { try { await env.SIGNALS_CACHE.put(XV_KEYS.KALSHI_COOLDOWN, '1', { expirationTtl: XV_KALSHI_COOLDOWN_S }); } catch (e2) {} } };
    await Promise.all(chunks(40).map(async (ch) => {
      try {
        const r = await kalshiJson(env, `/markets/orderbooks?${ch.map(l => `tickers=${encodeURIComponent(l.kTicker)}`).join('&')}`);
        if (!r || !Array.isArray(r.orderbooks)) throw new Error('kalshi order books: unexpected reply');
        for (const o of r.orderbooks) if (o && o.ticker) kq.set(o.ticker, kalshiTop(o));
        status.kalshiSource = status.kalshiSource || 'orderbooks';
      } catch (e) {
        status.kalshiError = e.message.slice(0, 80);
        if (/429/.test(e.message)) { await cooldown(e); return; }
        try {
          const r = await kalshiJson(env, `/markets?tickers=${ch.map(l => l.kTicker).join(',')}&limit=100`);
          for (const m of r.markets || []) kq.set(m.ticker, { bid: n4(m.yes_bid_dollars), ask: n4(m.yes_ask_dollars), last: n4(m.last_price_dollars), bidQty: null, askQty: null });
          status.kalshiSource = 'market list (cached, fallback)';
        } catch (e2) { status.kalshiError = e2.message.slice(0, 80); await cooldown(e2); }
      }
    }));
    readMs.kalshi = Date.now() - readStart;
  };
  const readPoly = async () => {
    await Promise.all(chunks(40).map(async (ch) => {
      try {
        const res = await fetch(`${CLOB_API}/books`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(ch.map(l => ({ token_id: l.pToken }))) });
        if (res.ok) for (const b of await res.json()) pq.set(b.asset_id, b);
      } catch (e) { status.polyError = e.message.slice(0, 80); }
    }));
    readMs.poly = Date.now() - readStart;
  };
  // Polymarket US: one call per live game (the instrument quotes the long side), US_PARALLEL at a time.
  // /book gives the top of book with the shares shown there; /bbo (no sizes) is the fallback.
  const readUs = async () => {
    const usSlugs = [...new Set(live.map(p => p.usSlug).filter(Boolean))].slice(0, US_MAX_BBO_CALLS);
    for (let i = 0; i < usSlugs.length; i += US_PARALLEL) {
      await Promise.all(usSlugs.slice(i, i + US_PARALLEL).map(async (slug) => {
        try { const q = await usTopOfBook(slug); if (q) uq.set(slug, q); }
        catch (e) { status.usError = e.message.slice(0, 80); }
      }));
    }
    if (usSlugs.length) readMs.us = Date.now() - readStart;
  };
  await Promise.all([readKalshi(), readPoly(), readUs()]);
  status.kQuoted = kq.size;
  status.readMs = readMs;
  { const done = Object.values(readMs); status.skewMs = done.length > 1 ? Math.max(...done) - Math.min(...done) : null; }
  const ts = Math.floor(nowMs / 1000);
  const stmts = []; const sampled = [];
  for (const l of legs) {
    const k = kq.get(l.kTicker), b = pq.get(l.pToken), u = l.usSlug ? uq.get(l.usSlug) : null;
    if (!k && !b && !u) continue;
    const p = bestOf(b);
    const num = (v) => (v == null || v === '' ? null : Number(v));
    const c = (x) => (x == null ? null : Math.round((1 - x) * 10000) / 10000);
    // the US instrument quotes one side; the other leg's bid/ask are the complements (and its sizes swap)
    const us = !u ? { bid: null, ask: null, last: null, bidQty: null, askQty: null } : l.usLong ? u : { bid: c(u.ask), ask: c(u.bid), last: c(u.last), bidQty: u.askQty ?? null, askQty: u.bidQty ?? null };
    const phase = l.startMs > nowMs ? 'pre' : 'live';
    stmts.push(env.DB.prepare(`INSERT INTO xvenue_quotes (ts, sport, game, team, phase, k_ticker, k_bid, k_ask, k_last, p_token, p_bid, p_ask, p_last, p_fee_rate, us_bid, us_ask, us_last, us_bid_qty, us_ask_qty) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .bind(ts, l.sport, l.game, l.team, phase, l.kTicker, k ? k.bid : null, k ? k.ask : null, k ? k.last : null, l.pToken, p.bid, p.ask, p.last, l.feeRate, us.bid, us.ask, us.last, us.bidQty, us.askQty));
    if (phase === 'live') sampled.push({ ts, sport: l.sport, game: l.game, team: l.team, p_token: l.pToken, us_slug: l.usSlug, us_long: !!l.usLong, p_bid: p.bid, p_ask: p.ask, us_bid: us.bid, us_ask: us.ask, us_bid_qty: us.bidQty, us_ask_qty: us.askQty, k_ticker: l.kTicker || null, k_bid: k ? k.bid : null, k_ask: k ? k.ask : null, k_bid_qty: k ? k.bidQty : null, k_ask_qty: k ? k.askQty : null });
  }
  status.usQuoted = uq.size;
  if (stmts.length) {
    for (let i = 0; i < stmts.length; i += 50) await env.DB.batch(stmts.slice(i, i + 50));
    status.rows = stmts.length;
  }
  if (typeof hooks.afterSample === 'function') {
    try { status.usLane = await hooks.afterSample(sampled, nowMs); } catch (e) { status.usLaneError = e.message.slice(0, 80); }
  }
  if (new Date(nowMs).getUTCMinutes() === 7) {
    try { await env.DB.prepare(`DELETE FROM xvenue_quotes WHERE ts < ?`).bind(ts - XV_PRUNE_DAYS * 86400).run(); } catch (e) {}
  }
  try { await env.SIGNALS_CACHE.put(XV_KEYS.LAST, JSON.stringify(status), { expirationTtl: 86400 }); } catch (e) {}
  await mark('done', { rows: status.rows });
  return status;
}

export const usFee = (p, rate = US_TAKER_RATE) => rate * p * (1 - p);
export const kalshiFee = (p, rate = KALSHI_TAKER_RATE) => rate * p * (1 - p);

// Pure: turn ordered rows for one (game, team) into lead/lag evidence.
// For each minute where Polymarket's mid moved by >= moveC cents, was Kalshi's
// quote at that same minute still crossable after Kalshi's taker fee?
//   up-move  : Polymarket bid now above Kalshi's ask  -> buy Kalshi, hedge/sell on Polymarket
//   down-move: Kalshi's bid still above Polymarket ask -> sell Kalshi (buy its NO)
// Also: who moved first (sign agreement of this minute's Polymarket move with
// Kalshi's move this minute vs next minute), and the average mid gap/spreads.
export function analyzeSeries(rows, { moveC = 3, feeRate = KALSHI_TAKER_RATE, usRate = US_TAKER_RATE } = {}) {
  const out = { samples: 0, bothQuoted: 0, polyMoves: 0, staleKalshi: 0, staleEdgeC: 0, kalshiSameMin: 0, kalshiNextMin: 0, kalshiLeads: 0, gapAbsSumC: 0, kSpreadSumC: 0, pSpreadSumC: 0,
    usQuoted: 0, usGapAbsSumC: 0, usSpreadSumC: 0, staleUs: 0, staleUsEdgeC: 0, kUsCross: 0, kUsCrossEdgeC: 0 };
  const mid = (b, a) => (b != null && a != null ? (b + a) / 2 : null);
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]; out.samples++;
    const pm = mid(r.p_bid, r.p_ask);
    if (pm == null) continue;                       // Polymarket is the reference; nothing to compare without it
    const km = mid(r.k_bid, r.k_ask), um = mid(r.us_bid, r.us_ask);
    if (km != null) { out.bothQuoted++; out.gapAbsSumC += Math.abs(pm - km) * 100; out.kSpreadSumC += (r.k_ask - r.k_bid) * 100; out.pSpreadSumC += (r.p_ask - r.p_bid) * 100; }
    if (um != null) {
      out.usQuoted++; out.usGapAbsSumC += Math.abs(pm - um) * 100; out.usSpreadSumC += (r.us_ask - r.us_bid) * 100;
      if (km != null) {
        // the one fully US-legal pair: buy on one venue, sell on the other, both taker fees paid
        const c1 = r.k_bid - r.us_ask - kalshiFee(r.k_bid, feeRate) - usFee(r.us_ask, usRate);   // buy US, sell Kalshi
        const c2 = r.us_bid - r.k_ask - usFee(r.us_bid, usRate) - kalshiFee(r.k_ask, feeRate);   // buy Kalshi, sell US
        const c = Math.max(c1, c2);
        if (c > 0) { out.kUsCross++; out.kUsCrossEdgeC += c * 100; }
      }
    }
    const prev = i > 0 ? rows[i - 1] : null;
    const ppm = prev ? mid(prev.p_bid, prev.p_ask) : null;
    if (ppm == null || r.ts - prev.ts > 180) continue;
    const pkm = mid(prev.k_bid, prev.k_ask);
    const dP = (pm - ppm) * 100;
    const next = rows[i + 1]; const nextOk = next && next.ts - r.ts <= 180;
    if (Math.abs(dP) >= moveC) {
      out.polyMoves++;
      if (km != null) {
        const edge = dP > 0 ? r.p_bid - r.k_ask - kalshiFee(r.k_ask, feeRate) : r.k_bid - r.p_ask - kalshiFee(r.k_bid, feeRate);
        if (edge > 0) { out.staleKalshi++; out.staleEdgeC += edge * 100; }
        if (pkm != null) { const dK = (km - pkm) * 100; if (Math.sign(dK) === Math.sign(dP) && Math.abs(dK) >= moveC / 2) out.kalshiSameMin++; }
        const nkm = nextOk ? mid(next.k_bid, next.k_ask) : null;
        if (nkm != null && Math.sign((nkm - km) * 100) === Math.sign(dP) && Math.abs(nkm - km) * 100 >= moveC / 2) out.kalshiNextMin++;
      }
      if (um != null) {
        const ue = dP > 0 ? r.p_bid - r.us_ask - usFee(r.us_ask, usRate) : r.us_bid - r.p_ask - usFee(r.us_bid, usRate);
        if (ue > 0) { out.staleUs++; out.staleUsEdgeC += ue * 100; }
      }
    }
    if (km != null && pkm != null) {
      const dK = (km - pkm) * 100;
      const npm = nextOk ? mid(next.p_bid, next.p_ask) : null;
      if (Math.abs(dK) >= moveC && Math.abs(dP) < moveC / 2 && npm != null && Math.sign((npm - pm) * 100) === Math.sign(dK) && Math.abs(npm - pm) * 100 >= moveC / 2) out.kalshiLeads++;
    }
  }
  return out;
}

// Pure: every sampled minute where the two US-legal venues crossed each other
// after both taker fees (the kUsCross minutes), with whether the cross was
// still there on the next row. The sampler reads Kalshi a few seconds before
// Polymarket US inside the same minute, so a cross that is gone a minute
// later is most likely one book catching up between the two reads, or a
// one-off print; only a persisting cross is something two legs could take.
// One game supplying most of a sport's crosses is the signature of a
// mis-mapped Kalshi leg, so the summary names the games too. usQty = shares
// shown on the US side taken (Kalshi sizes are not sampled).
export function collectCrosses(groups, { feeRate = KALSHI_TAKER_RATE, usRate = US_TAKER_RATE, limit = 40 } = {}) {
  const crossOf = (r) => {
    if (r.k_bid == null || r.k_ask == null || r.us_bid == null || r.us_ask == null) return null;
    const c1 = r.k_bid - r.us_ask - kalshiFee(r.k_bid, feeRate) - usFee(r.us_ask, usRate);   // buy US, sell Kalshi
    const c2 = r.us_bid - r.k_ask - usFee(r.us_bid, usRate) - kalshiFee(r.k_ask, feeRate);   // buy Kalshi, sell US
    return c1 >= c2 ? { c: c1, dir: 'buy US, sell Kalshi', qty: r.us_ask_qty ?? null } : { c: c2, dir: 'buy Kalshi, sell US', qty: r.us_bid_qty ?? null };
  };
  const all = [];
  for (const series of groups.values()) {
    for (let i = 0; i < series.length; i++) {
      const r = series[i]; const x = crossOf(r);
      if (!x || x.c <= 0) continue;
      const next = series[i + 1]; const nx = next && next.ts - r.ts <= 180 ? crossOf(next) : null;
      const pm = r.p_bid != null && r.p_ask != null ? +((r.p_bid + r.p_ask) / 2).toFixed(4) : null;
      all.push({ ts: r.ts, at: new Date(r.ts * 1000).toISOString(), sport: r.sport, game: r.game, team: r.team, dir: x.dir, c: +(x.c * 100).toFixed(2), usQty: x.qty,
        k_bid: r.k_bid, k_ask: r.k_ask, us_bid: r.us_bid, us_ask: r.us_ask, p_mid: pm, nextC: nx ? +(nx.c * 100).toFixed(2) : null, persisted: !!(nx && nx.c > 0) });
    }
  }
  all.sort((a, b) => b.ts - a.ts);
  const persisted = all.filter(x => x.persisted);
  const avg = (xs) => (xs.length ? +(xs.reduce((a, b) => a + b, 0) / xs.length).toFixed(2) : null);
  const qtys = all.map(x => x.usQty).filter(q => typeof q === 'number').sort((a, b) => a - b);
  const byGame = new Map();
  for (const x of all) { const k = `${x.sport}|${x.game}`; const g = byGame.get(k) || byGame.set(k, { game: k, n: 0, persisted: 0, avgC: 0 }).get(k); g.n++; if (x.persisted) g.persisted++; g.avgC += x.c; }
  const games = [...byGame.values()].sort((a, b) => b.n - a.n || b.persisted - a.persisted || b.avgC - a.avgC).slice(0, 10).map(g => ({ ...g, avgC: +(g.avgC / g.n).toFixed(2) }));
  return { n: all.length, persisted: persisted.length, persistRate: all.length ? +(persisted.length / all.length).toFixed(2) : null, avgC: avg(all.map(x => x.c)), avgPersistedC: avg(persisted.map(x => x.c)),
    withUsQty: qtys.length, medUsQty: qtys.length ? qtys[Math.floor(qtys.length / 2)] : null, games, recent: all.slice(0, limit) };
}

// Read back the last `hours` of live-phase rows and aggregate per sport.
export async function xvenueReport(env, { hours = 48, moveC = 3 } = {}) {
  const since = Math.floor(Date.now() / 1000) - hours * 3600;
  const q = await env.DB.prepare(`SELECT ts, sport, game, team, k_bid, k_ask, p_bid, p_ask, us_bid, us_ask, us_bid_qty, us_ask_qty FROM xvenue_quotes WHERE ts >= ? AND phase = 'live' ORDER BY sport, game, team, ts LIMIT 60000`).bind(since).all();
  const rows = (q && q.results) || [];
  // Which venues actually delivered quotes (a 429 from Kalshi leaves k_* null while p_*/us_* fill).
  let quoted = {};
  try {
    const h = await env.DB.prepare(`SELECT sport, COUNT(*) AS n, SUM(k_bid IS NOT NULL) AS k, SUM(p_bid IS NOT NULL) AS p, SUM(us_bid IS NOT NULL) AS us FROM xvenue_quotes WHERE ts >= ? AND phase = 'live' GROUP BY sport`).bind(since).all();
    for (const r of (h && h.results) || []) quoted[r.sport] = { rows: r.n, kalshi: r.k, polymarket: r.p, polymarketUs: r.us };
  } catch (e) { quoted = { error: e.message.slice(0, 60) }; }
  const groups = new Map();
  for (const r of rows) { const k = `${r.sport}|${r.game}|${r.team}`; (groups.get(k) || groups.set(k, []).get(k)).push(r); }
  const bySport = {};
  for (const [k, series] of groups) {
    const sport = k.split('|')[0];
    const a = analyzeSeries(series, { moveC });
    const s = bySport[sport] || (bySport[sport] = { legs: 0, samples: 0, bothQuoted: 0, polyMoves: 0, staleKalshi: 0, staleEdgeC: 0, kalshiSameMin: 0, kalshiNextMin: 0, kalshiLeads: 0, gapAbsSumC: 0, kSpreadSumC: 0, pSpreadSumC: 0, usQuoted: 0, usGapAbsSumC: 0, usSpreadSumC: 0, staleUs: 0, staleUsEdgeC: 0, kUsCross: 0, kUsCrossEdgeC: 0 });
    s.legs++; for (const f of Object.keys(a)) s[f] += a[f];
  }
  for (const s of Object.values(bySport)) {
    s.avgGapC = s.bothQuoted ? +(s.gapAbsSumC / s.bothQuoted).toFixed(2) : null;
    s.avgKalshiSpreadC = s.bothQuoted ? +(s.kSpreadSumC / s.bothQuoted).toFixed(2) : null;
    s.avgPolySpreadC = s.bothQuoted ? +(s.pSpreadSumC / s.bothQuoted).toFixed(2) : null;
    s.staleRate = s.polyMoves ? +(s.staleKalshi / s.polyMoves).toFixed(3) : null;
    s.avgStaleEdgeC = s.staleKalshi ? +(s.staleEdgeC / s.staleKalshi).toFixed(2) : null;
    s.avgUsGapC = s.usQuoted ? +(s.usGapAbsSumC / s.usQuoted).toFixed(2) : null;
    s.avgUsSpreadC = s.usQuoted ? +(s.usSpreadSumC / s.usQuoted).toFixed(2) : null;
    s.staleUsRate = s.polyMoves && s.usQuoted ? +(s.staleUs / s.polyMoves).toFixed(3) : null;
    s.avgStaleUsEdgeC = s.staleUs ? +(s.staleUsEdgeC / s.staleUs).toFixed(2) : null;
    s.kUsCrossRate = s.usQuoted ? +(s.kUsCross / s.usQuoted).toFixed(4) : null;
    s.avgKUsCrossEdgeC = s.kUsCross ? +(s.kUsCrossEdgeC / s.kUsCross).toFixed(2) : null;
    delete s.gapAbsSumC; delete s.kSpreadSumC; delete s.pSpreadSumC; delete s.staleEdgeC; delete s.usGapAbsSumC; delete s.usSpreadSumC; delete s.staleUsEdgeC; delete s.kUsCrossEdgeC;
  }
  let last = null, boot = null; try { last = await env.SIGNALS_CACHE.get(XV_KEYS.LAST, { type: 'json' }); boot = await env.SIGNALS_CACHE.get(XV_KEYS.BOOT, { type: 'json' }); } catch (e) {}
  return {
    success: true, hours, moveC, rows: rows.length, legs: groups.size, quoted, bySport, crosses: collectCrosses(groups), last, boot,
    read: `polyMoves = minutes where Polymarket's mid moved >= ${moveC}c; staleKalshi = of those, Kalshi's same-minute quote was still crossable after its ${KALSHI_TAKER_RATE * 100}% x p(1-p) taker fee (avgStaleEdgeC = cents of edge per share); kalshiSameMin/NextMin = Kalshi moved the same way that minute / the next; kalshiLeads = Kalshi moved first and Polymarket followed. A Kalshi lane is worth building only if staleRate x avgStaleEdgeC is meaningfully positive over many games. us* = the same for Polymarket US (taker ${US_TAKER_RATE * 100}% x p(1-p)); kUsCross = minutes where buying on one US-legal venue and selling on the other cleared both taker fees (the only fully legal arbitrage pair for a US operator). crosses = those minutes listed (newest first, with the US shares shown on the side taken; Kalshi sizes are not sampled) and whether each was still there on the next row (persisted): the Kalshi read lands a few seconds before the US read inside a minute, so a cross gone a minute later is most likely a book catching up between the two reads; one game carrying most of a sport's crosses points at a mis-mapped Kalshi leg.`,
  };
}

// Claude のモデルを、系統（Sonnet・Haiku・Opus・Fable）で選んで、送る時にいちばん新しい版にする部品。
// 正本は src/claude_models.js。gohan/ などの別のページのフォルダにあるのは、tools/sync_claude_models.py が作る写し（同じ中身かは tests/test_claude_models.js で確かめる）。
// 版は GET /v1/models（新しい順に返る）で調べ、1 日覚える。取れないときは前に覚えた物、無ければ下の FALLBACK で送る。
// キーは見出しだけに入れて送る。URL・覚える中身・エラーの文には入れない。
// ブラウザでは window.CL_CLAUDE に、Node（テスト）では module.exports に出す。
(function (root) {
  "use strict";

  const MODELS_URL = "https://api.anthropic.com/v1/models?limit=1000";
  const STORE = "cl_claude_models.v1";      // crypto_lab. で始めない（箱庭の「控え」に入れない）
  const KEEP_MS = 24 * 60 * 60 * 1000;      // 調べた版を覚える長さ
  const RETRY_MS = 10 * 60 * 1000;          // 取れなかったあと、次に調べるまで
  const TIMEOUT_MS = 8000;                  // 一覧をこれ以上は待たない
  const DEFAULT_LINE = "sonnet";
  const MODEL_V = 2;                        // 保存した設定の印。これが無い設定の版つきの名前は、前の一覧から選んだ物として読む

  // 控え（2026-12-24 の時点の最新）。一覧が取れず、前に覚えた物も無いときだけ使う。ふだん使う版はここでは決めない。
  const FALLBACK = { sonnet: "claude-sonnet-5-6", haiku: "claude-haiku-5-5", opus: "claude-opus-5-6", fable: "claude-fable-5-2" };
  const LINES = Object.keys(FALLBACK);
  // 前の画面の一覧にあった名前（2026-12-24 まで）。同じ系統として読む。
  const PICKED = { "claude-sonnet-5-5": "sonnet", "claude-haiku-5-5": "haiku", "claude-opus-5-5": "opus", "claude-fable-5-2": "fable" };

  // 使った額の概算に使う、系統ごとの値段 [入力, 出力]（100 万トークンあたりのドル。2026-12-24 の公式の料金表）。新しい版が出ても同じ値段とみなす。
  const PRICES = { sonnet: [2, 10], haiku: [0.10, 0.50], opus: [4, 20], fable: [8, 40] };
  const HAIKU_LONG = { over: 100000, price: [0.50, 2.50] };   // Haiku は入力が 10 万トークンを超えると高くなる
  const PRICE_UNKNOWN = [8, 40];                              // 系統の分からない名前は、いちばん高い値段で数える（少なく見積もらない）

  const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
  const isLine = (m) => typeof m === "string" && own(FALLBACK, m);
  const validId = (m) => typeof m === "string" && /^[A-Za-z0-9._-]{1,100}$/.test(m);

  /** 一覧（GET /v1/models の返事）から { picks: 系統→いちばん新しい id, lines: id→系統 }。1 つも無ければ null。
   *  系統は返事の line で見る（id の字からは推測しない）。引退した版は選ばず、引退の予告が出た版は、ほかに無いときだけ選ぶ。 */
  function pickLatest(list) {
    const picks = {}, spare = {}, lines = {};
    for (const m of list && Array.isArray(list.data) ? list.data : []) {
      if (!m || !validId(m.id) || !isLine(m.line)) continue;
      lines[m.id] = m.line;
      if (m.lifecycle === "retired") continue;
      const to = m.lifecycle === "deprecated" ? spare : picks;
      if (!own(to, m.line)) to[m.line] = m.id;
    }
    const all = Object.assign({}, spare, picks);
    return Object.keys(all).length ? { picks: all, lines } : null;
  }

  // ---- 覚える（端末の localStorage。使えなければ、開いている間だけ） ----
  let mem = null, failedAt = 0, lastKey = "", pending = null;
  function storage() { try { return root.localStorage || null; } catch (e) { return null; } }
  function recall() {
    if (mem) return mem;
    let o = null;
    try { o = JSON.parse(storage().getItem(STORE)); } catch (e) { /* 無い・読めないときは、覚えていないのと同じ */ }
    if (!o || typeof o !== "object" || typeof o.at !== "number") return null;
    const clean = { at: o.at, picks: {}, lines: {} };
    for (const k of LINES) if (o.picks && validId(o.picks[k])) clean.picks[k] = o.picks[k];
    for (const id of Object.keys(o.lines || {})) if (validId(id) && isLine(o.lines[id])) clean.lines[id] = o.lines[id];
    return (mem = clean);
  }
  function remember(got, now) {
    const old = recall();
    // 一覧に出なかった系統・消えた版は、前に覚えた物を残す
    mem = { at: now, picks: Object.assign({}, old && old.picks, got.picks), lines: Object.assign({}, old && old.lines, got.lines) };
    try { storage().setItem(STORE, JSON.stringify(mem)); } catch (e) { /* 置けなくても、開いている間は覚えている */ }
  }

  async function fetchList(key, doFetch) {
    const ac = typeof AbortController === "function" ? new AbortController() : null;
    let timer;
    const late = new Promise((_, no) => { timer = setTimeout(() => { no(new Error("timeout")); if (ac) ac.abort(); }, TIMEOUT_MS); });
    const ask = (async () => {
      const res = await doFetch(MODELS_URL, {
        method: "GET", credentials: "omit", referrerPolicy: "no-referrer", cache: "no-store", signal: ac ? ac.signal : undefined,
        headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "anthropic-dangerous-direct-browser-access": "true" }
      });
      return res.ok ? pickLatest(await res.json()) : null;
    })();
    try { return await Promise.race([ask, late]); } finally { clearTimeout(timer); }
  }

  /** 今わかっている版（通信しない）。系統でない名前はそのまま返す。 */
  function known(model) {
    if (!isLine(model)) return model;
    const c = recall();
    return (c && c.picks[model]) || FALLBACK[model];
  }

  /** 送る時に使う版。系統なら最新の id、手で書いた名前ならそのまま。一覧が取れなくても落ちない。
   *  opts.fetch・opts.now はテスト用。 */
  async function resolve(model, key, opts) {
    if (!isLine(model)) return model;
    const o = opts || {};
    const now = typeof o.now === "number" ? o.now : Date.now();
    const doFetch = o.fetch || (typeof root.fetch === "function" ? root.fetch.bind(root) : null);
    const c = recall();
    const changed = !!lastKey && lastKey !== key;   // キーが変わったら、使える版も変わりうるので調べ直す
    const fresh = !changed && c && c.picks[model] && now >= c.at && now - c.at < KEEP_MS;
    const waiting = !changed && failedAt && now >= failedAt && now - failedAt < RETRY_MS;
    if (key && doFetch && !fresh && !waiting) {
      if (changed) pending = null;
      lastKey = key;
      if (!pending) {
        const p = pending = fetchList(key, doFetch).then((got) => {
          if (got) { remember(got, now); failedAt = 0; } else failedAt = now;
        }, () => { failedAt = now; }).then(() => { if (pending === p) pending = null; });
      }
      await pending;
    }
    return known(model);
  }

  /** id の系統（分からなければ ""）。前に作った物の名前を、呼び名で見せるとき用。 */
  function lineOf(id) {
    if (isLine(id)) return id;
    for (const k of LINES) if (FALLBACK[k] === id) return k;
    if (own(PICKED, id)) return PICKED[id];
    const c = recall();
    return (c && own(c.lines, id) && c.lines[id]) || "";
  }

  /** 値段 [入力, 出力]。系統の値段で数えるのは、系統から選んだ版だけ（手で書いた古い版は値段が違うことがある）。 */
  function priceOf(model, inTokens) {
    let line = isLine(model) ? model : own(PICKED, model) ? PICKED[model] : "";
    for (const k of LINES) if (!line && (known(k) === model || FALLBACK[k] === model)) line = k;
    if (line === "haiku" && inTokens > HAIKU_LONG.over) return HAIKU_LONG.price;
    return line ? PRICES[line] : PRICE_UNKNOWN;
  }

  /** 保存した設定 { model, modelV } から、使うモデル。印の無い前の設定で一覧から選んだ名前は、系統に読み替える。 */
  function loadModel(s) {
    const m = s && typeof s === "object" ? s.model : "";
    if (!validId(m)) return DEFAULT_LINE;
    return s.modelV !== MODEL_V && own(PICKED, m) ? PICKED[m] : m;
  }

  const api = { MODELS_URL, STORE, KEEP_MS, RETRY_MS, TIMEOUT_MS, DEFAULT_LINE, MODEL_V, FALLBACK, LINES, PICKED, PRICES, isLine, pickLatest, known, resolve, lineOf, priceOf, loadModel };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.CL_CLAUDE = api;
})(typeof window !== "undefined" ? window : globalThis);

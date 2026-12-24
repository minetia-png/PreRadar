// プレ値レーダー（Issue #80）の画面。決まりは core.js（window.CL_PRE）。
// 設定（API キーを含む）と調べた品は、この端末のブラウザの IndexedDB（crypto_lab_preradar）にだけ置く。
// AI へはこのブラウザから Anthropic の API へ直接送る（「📡 調べる」「調べ直す」を押したときだけ）。ウェブ検索は Anthropic のサーバーの側で行う。
// IndexedDB・最新か確かめる・iPhone のアイコンはモジカメを、止まった返事の続け方はたびすけを元にした（2026-12-05）。
"use strict";
(function () {
  const C = window.CL_PRE;
  const M = window.CL_CLAUDE;   // モデルの系統と版（claude_models.js）
  const $ = (id) => document.getElementById(id);
  const esc = C.esc;

  // ---- IndexedDB（kv・items）。開けないときは開いている間だけ覚える ----
  const DB_NAME = "crypto_lab_preradar";
  const STORES = ["kv", "items", "runs"];   // runs: 調べた記録（#111。版 2 で足した）
  const mem = Object.fromEntries(STORES.map((s) => [s, new Map()]));
  let dbp = null, memOnly = false;
  function db() {
    if (!dbp) {
      dbp = new Promise((resolve, reject) => {
        if (!window.indexedDB) { reject(new Error("IndexedDB がありません")); return; }
        const req = indexedDB.open(DB_NAME, 2);
        req.onupgradeneeded = () => {
          const d = req.result;
          if (!d.objectStoreNames.contains("kv")) d.createObjectStore("kv");
          for (const s of STORES.slice(1)) if (!d.objectStoreNames.contains(s)) d.createObjectStore(s, { keyPath: "id" });
        };
        req.onsuccess = () => { req.result.onversionchange = () => req.result.close(); resolve(req.result); };   // 新しい版のタブが開き直すのを止めない（#111 で版 2 に）
        req.onerror = () => reject(req.error);
        req.onblocked = () => reject(new Error("IndexedDB が開けません（ほかのタブが使っています）"));
        // iPhone の Safari で open の返事が来ないことがある。4 秒で見切る
        setTimeout(() => reject(new Error("IndexedDB の返事がありません")), 4000);
      }).catch((e) => { memOnly = true; throw e; });
    }
    return dbp;
  }
  async function tx(store, mode, fn) {
    let d;
    try { d = await db(); } catch (e) { return undefined; }
    return new Promise((resolve, reject) => {
      const t = d.transaction(store, mode);
      const r = fn(t.objectStore(store));
      t.oncomplete = () => resolve(r && "result" in r ? r.result : undefined);
      // 1 つの書き込みが失敗したときは t.error がまだ null のことがある。null で断ると、知らせが「null」になる（#82）
      t.onerror = (ev) => reject(t.error || (ev && ev.target && ev.target.error) || new Error("この端末に書き込めませんでした（IndexedDB）"));
      t.onabort = () => reject(t.error || new Error("この端末への書き込みが取り消されました（IndexedDB）"));
    });
  }
  const keyOf = (store, v, k) => (store === "kv" ? k : v.id);
  async function put(store, v, k) {
    mem[store].set(keyOf(store, v, k), v);
    await tx(store, "readwrite", (s) => (store === "kv" ? s.put(v, k) : s.put(v)));
  }
  async function get(store, k) {
    const v = await tx(store, "readonly", (s) => s.get(k));
    return memOnly ? mem[store].get(k) : v;
  }
  async function del(store, k) {
    mem[store].delete(k);
    await tx(store, "readwrite", (s) => s.delete(k));
  }
  async function all(store) {
    const v = await tx(store, "readonly", (s) => s.getAll());
    return memOnly ? [...mem[store].values()] : v || [];
  }
  async function clearStore(store) {
    mem[store].clear();
    await tx(store, "readwrite", (s) => s.clear());
  }

  // ---- 状態 ----
  // agg: ランキングの横のリンク先（#109）。shops: 使う買取屋の id の並び（#110。既定は全部）
  // shopsKnown: 選びを置いたときに一覧にあった店（#130。あとで一覧に足した店を、チェックした形で足すため）
  // base: ランキングの差の基準（#140）。"list" ＝ 定価との差（既定）、"sale" ＝ 販売価格との差
  let settings = { apiKey: "", model: C.DEFAULT_MODEL, modelV: M.MODEL_V, agg: C.AGG_DEFAULT, shops: C.SHOP_IDS.slice(), shopsKnown: C.SHOP_IDS.slice(), base: C.BASE_DEFAULT };
  let spend = { usd: 0, calls: 0 };
  let items = [];
  let runs = [];           // 調べた記録（#111）。新しい順
  let cands = [];          // 候補リスト（#117）: [{ jan, name, qty, on }]。kv の "cands" に置く
  let busy = false;
  let last = null;         // この前に調べた結果: { ids, note, sources }
  // look: ランキングの行の見え方（#120）。"one" = 1 行に収める（既定。長い品名は … で切り、店・%・買取との差の小さな行は隠す）、"all" = 全部出す
  const ui = { tab: "find", count: C.DEFAULT_COUNT, board: "over", sort: "pct", look: "one", q: "", open: null };

  // ---- AI に送る（ウェブ検索つき）。返すのは { text, sources } ----
  /** 送る時に使うモデルの版（系統を選んでいれば、いちばん新しい版）。 */
  const pickModel = () => M.resolve(settings.model, settings.apiKey);
  async function callAi(o) {
    const model = o.model || await pickModel();   // 続きを頼む間も同じ版のまま（前の返事の考えは、同じモデルにしか返せない）
    let messages = o.messages.slice();
    let text = "", sources = [], done = [];   // done: 止まるまでに返ってきた中身（続きを頼むときに、そのまま付けて返す）
    // 検索が長いと、サーバーが途中で止めて（pause_turn）続きを待つ。止まった返事をそのまま付けて 3 回まで続きを頼む
    for (let round = 0; round < 4; round++) {
      const r = C.buildRequest(Object.assign({}, settings, { model }), Object.assign({}, o, { messages }));
      let res;
      try {
        res = await fetch(r.url, { method: "POST", headers: r.headers, body: JSON.stringify(r.body), credentials: "omit", referrerPolicy: "no-referrer", cache: "no-store" });
      } catch (e) {
        throw new Error("AI に届きませんでした。ネットにつながっていないか、このページを配ったサイトの決まり（CSP）が Anthropic への通信を許していません: " + e.message);
      }
      const v = await res.json().catch(() => ({}));
      if (res.ok && v.usage) {
        spend = { usd: spend.usd + C.costOf(r.body.model, v.usage), calls: spend.calls + 1 };
        await put("kv", spend, "spend").catch(() => {});   // 使った額を残せなくても、届いた返事は捨てない（#82）
      }
      if (!res.ok) throw new Error("AI の返事がエラーでした（" + res.status + "）: " + ((v.error && v.error.message) || "（説明なし）") + "（ウェブ検索に対応していないモデルか、組織の設定で検索が止められていると送れません）");
      const rep = C.readReply(v);
      text += rep.text;
      for (const s of rep.sources) if (!sources.some((x) => x.url === s.url) && sources.length < 12) sources.push(s);
      if (rep.cut) throw new Error("AI の返事が長すぎて途中で切れました。品の数を減らして、もう一度調べてください");
      if (!rep.paused) break;
      if (round === 3) throw new Error("AI が調べものの途中で止まりました。もう一度調べてください");
      done = done.concat(Array.isArray(v.content) ? v.content : []);
      messages = o.messages.concat([{ role: "assistant", content: done }]);
    }
    if (!text.trim()) throw new Error("AI の返事に文がありませんでした");
    return { text, sources };
  }
  /** 調べて、この端末の品に混ぜる。返すのは { ids, note, sources }。 */
  async function research(query, count) {
    if (!settings.apiKey) throw new Error("🔑 先に ⚙️ 設定で API キーを入れてください");
    const known = count === 1 ? [] : items.slice().sort((a, b) => (b.at || 0) - (a.at || 0)).map((it) => it.name);
    // 調べる日（#119 の返事）。AI にはこの日にページを開いて確かめた値だけを頼み、返事もこの日の値だけを残す
    const today = C.localDate(Date.now());
    const model = await pickModel();
    const rep = await callAi({ model, system: C.SYSTEM, maxTokens: C.MAX_TOKENS, tools: C.researchTools(), messages: [{ role: "user", content: C.researchText(query, count, known, settings.shops, today) }] });
    const got = C.parseReply(rep.text, today);
    const before = new Map(items.map((it) => [it.id, it]));
    items = C.mergeItems(items, got.items, { at: Date.now(), model });
    const keys = new Set(got.items.map(C.itemKey));
    const ids = [];
    for (const it of items) if (keys.has(C.itemKey(it))) { ids.push(it.id); await put("items", it); }
    for (const id of before.keys()) if (!items.some((it) => it.id === id)) await del("items", id);   // 上限で落ちた古い品
    await keepRun(C.runOf(got, { at: Date.now(), query, count, model, shops: settings.shops, sources: rep.sources }));
    return { ids, note: got.note, sources: rep.sources, old: got.old || 0 };
  }
  /** 調べた記録（#111）を 1 つ足す。上限を超えたら古い記録から落とす。残せなくても、調べた品は捨てない。 */
  async function keepRun(run) {
    runs.unshift(run);
    try {
      await put("runs", run);
      while (runs.length > C.MAX_RUNS) await del("runs", runs.pop().id);
    } catch (e) { /* 記録だけ残せなかった */ }
  }

  // ---- タブ ----
  function show(tab) {
    ui.tab = tab;
    for (const b of document.querySelectorAll(".tabs button")) b.classList.toggle("on", b.dataset.tab === tab);
    $("findView").hidden = tab !== "find";
    $("rankView").hidden = tab !== "rank";
    $("settingsView").hidden = tab !== "settings";
    if (tab === "find") renderFind();
    if (tab === "rank") renderRank();
    if (tab === "settings") renderSettings();
    $("main").scrollTop = 0;
  }
  for (const b of document.querySelectorAll(".tabs button")) b.addEventListener("click", () => show(b.dataset.tab));

  function chipsHtml(list, on, attr) {
    return list.map((c) => '<button type="button" class="chip' + (String(c[0]) === String(on) ? " on" : "") + '" ' + attr + '="' + esc(c[0]) + '" aria-pressed="' + (String(c[0]) === String(on)) + '">' + esc(c[1]) + "</button>").join("");
  }
  const pctClass = (r) => (r.diff > 0 ? "up" : "down");
  function sourcesHtml(sources) {
    if (!sources || !sources.length) return "";
    return '<details class="sources"><summary>🔎 調べたページ（' + sources.length + "）</summary><ul>" +
      sources.map((s) => '<li><a href="' + esc(s.url) + '" target="_blank" rel="noopener noreferrer">' + esc(s.title) + "</a></li>").join("") + "</ul></details>";
  }

  // ---- しらべる ----
  function renderFind() {
    $("countChips").innerHTML = chipsHtml(C.COUNTS.map((n) => [n, n + " 品"]), ui.count, "data-count");
    $("goBtn").disabled = busy;
    $("keyHint").hidden = !!settings.apiKey;
    renderRuns();
    renderCands();
    if (!last) { $("findResult").innerHTML = ""; return; }
    const got = last.ids.map((id) => items.find((it) => it.id === id)).filter(Boolean);
    $("findResult").innerHTML = "<h2>📋 今回 調べた品（" + got.length + "）</h2>" +
      '<ul class="found">' + got.map((it) => {
        const fit = C.withShops(it, settings.shops), r = C.rowOf(fit), b = C.bestOffer(fit);
        if (!b) return '<li><button type="button" data-item="' + esc(it.id) + '"><b>' + esc(it.name) + "</b><small>選んだ買取屋の買取価格はありませんでした（⚙️ 設定の「使う買取屋」で外した店だけ）</small></button></li>";
        return '<li><button type="button" data-item="' + esc(it.id) + '"><b>' + esc(it.name) + "</b><small>" +
          (r ? "定価 " + esc(C.yen(r.listPrice)) + " → 買取 " + esc(C.yen(r.price)) + "（" + esc(r.shop) + '）　<span class="' + pctClass(r) + '">' + esc(C.signedYen(r.diff)) + "・" + esc(C.signedPctText(r.gap)) + "</span>" + (r.sale ? "　🛒 新品 " + esc(C.yen(r.sale)) + "（" + esc(r.saleShop) + "）" : "")
            : "買取 " + esc(C.yen(b ? b.price : null)) + "（" + esc(b ? b.shop : "") + "）　定価が分かりませんでした（品を開いて入れると表に出ます）") + "</small></button></li>";
      }).join("") + "</ul>" +
      (last.note ? '<p class="note">🤖 ' + esc(last.note) + "</p>" : "") + sourcesHtml(last.sources);
  }
  $("countChips").addEventListener("click", (e) => {
    const b = e.target.closest("[data-count]");
    if (!b) return;
    ui.count = +b.dataset.count;
    renderFind();
  });
  $("findResult").addEventListener("click", (e) => {
    const b = e.target.closest("[data-item]");
    if (!b) return;
    ui.open = b.dataset.item;
    show("rank");
  });
  $("goBtn").addEventListener("click", async () => {
    if (busy) return;
    $("findErr").textContent = "";
    const q = $("query").value.trim();
    if (!q) { $("findErr").textContent = "調べたいもの（品名・JAN・ジャンルなど）を書いてください"; return; }
    if (!settings.apiKey) { $("findErr").textContent = "🔑 先に ⚙️ 設定で API キーを入れてください"; return; }
    if (!settings.shops.length) { $("findErr").textContent = "🏪 先に ⚙️ 設定で、使う買取屋を 1 つ以上選んでください"; return; }
    busy = true;
    $("goBtn").disabled = true;
    const t0 = Date.now();
    const tick = setInterval(() => { $("findMsg").textContent = "📡 ウェブで調べています… " + Math.round((Date.now() - t0) / 1000) + " 秒（1〜3 分かかることがあります。画面を閉じないでください）"; }, 500);
    try {
      last = await research(q, ui.count);
      $("findMsg").textContent = "✅ " + last.ids.length + " 品を調べて、ランキングに足しました（今日ページで確かめた値だけ）" + (last.old ? "。前の日の値・日付の分からない値 " + last.old + " 件は外しました" : "");
    } catch (e) {
      $("findMsg").textContent = "";
      $("findErr").textContent = "調べられませんでした: " + ((e && e.message) || e);
    } finally {
      clearInterval(tick);
      busy = false;
      $("redo").disabled = false;   // 待つ間に品の詳細を開いていたら、押せなくした「調べ直す」を戻す（#82）
      if (ui.tab === "find") renderFind();
    }
  });

  // ---- 候補リスト（#117）: 在庫帳の書き出しなどから JAN を取り込み、選んだ品を調べる欄に入れる ----
  // ファイルはこの端末の中で読むだけ。AI へ送るのは、欄に入れたあと人が「📡 調べる」を押したときだけ（今までと同じ道）。
  const CANDS_SHOWN = 300;
  const doneJans = () => new Set(items.map((it) => it.jan).filter(Boolean));
  async function saveCands() { await put("kv", cands, "cands").catch(() => {}); }
  function renderCands() {
    const done = doneJans(), on = cands.filter((c) => c.on).length;
    $("candHead").textContent = "📥 候補リスト" + (cands.length ? "（" + cands.length + "・選んだ " + on + "・調べ済み " + cands.filter((c) => done.has(c.jan)).length + "）" : "");
    $("candClear").hidden = !cands.length;
    $("candTools").hidden = !cands.length;
    $("candPut").disabled = !on || busy;
    $("candList").innerHTML = cands.slice(0, CANDS_SHOWN).map((c, i) =>
      '<li><label><input type="checkbox" data-cand="' + i + '"' + (c.on ? " checked" : "") + '> <span class="candJan">' + esc(c.jan) + "</span>" +
      (c.name ? " " + esc(c.name) : "") + (c.qty !== null ? "<small>× " + c.qty + "</small>" : "") + (done.has(c.jan) ? '<small class="candDone">✓ 調べ済み</small>' : "") + "</label></li>").join("") +
      (cands.length > CANDS_SHOWN ? '<li class="note">ほか ' + (cands.length - CANDS_SHOWN) + " 品（「全部選ぶ」などは、ここに出ていない品にも効きます）</li>" : "");
  }
  $("candFile").addEventListener("change", async () => {
    const f = $("candFile").files && $("candFile").files[0];
    $("candFile").value = "";
    if (!f) return;
    if (f.size > C.IMPORT_MAX) { $("candMsg").textContent = "⚠️ ファイルが大きすぎます（20 MB まで）"; return; }
    let text;
    try { text = await f.text(); } catch (e) { $("candMsg").textContent = "⚠️ ファイルを読めませんでした"; return; }
    const got = C.parseJanList(text);
    if (!got.list.length) { $("candMsg").textContent = "⚠️ JAN が 1 つも見つかりませんでした（候補は変えていません）" + (got.skipped ? "。JAN でないコードが " + got.skipped + " 件ありました" : ""); return; }
    const m = C.mergeCands(cands, got.list);
    cands = m.list;
    await saveCands();
    $("candMsg").textContent = "📥 " + (got.kind === "stock" ? "在庫帳のファイル" : "ファイル") + "から JAN " + got.list.length + " 件を読み、" + m.added + " 件を候補に足しました" +
      (got.list.length > m.added ? "（ほかは、もう候補にあった品）" : "") + (got.skipped ? "。JAN でないコード・チェックの合わない数 " + got.skipped + " 件は外しました" : "") +
      (cands.length >= C.MAX_CANDS ? "。候補は " + C.MAX_CANDS + " 品までです" : "");
    renderCands();
  });
  $("candList").addEventListener("change", async (e) => {
    const b = e.target.closest("[data-cand]");
    const c = b && cands[+b.dataset.cand];
    if (!c) return;
    c.on = b.checked;
    await saveCands();
    renderCands();
  });
  async function pickCands(fn) {
    const done = doneJans();
    for (const c of cands) c.on = fn(c, done);
    await saveCands();
    renderCands();
  }
  $("candAll").addEventListener("click", () => pickCands(() => true));
  $("candNone").addEventListener("click", () => pickCands(() => false));
  $("candTodo").addEventListener("click", () => pickCands((c, done) => !done.has(c.jan)));
  $("candPut").addEventListener("click", async () => {
    const q = C.candQuery(cands.filter((c) => c.on));
    if (!q.jans.length) return;
    if ($("query").value.trim() && !confirm("調べる欄の今の文を、選んだ品（" + q.jans.length + " 品）に置き換えますか？")) return;
    $("query").value = q.text;
    ui.count = q.count;
    const put1 = new Set(q.jans);
    for (const c of cands) if (put1.has(c.jan)) c.on = false;
    await saveCands();
    renderFind();
    const left = cands.filter((c) => c.on).length;
    $("candMsg").textContent = "⬆ " + q.jans.length + " 品を調べる欄に入れ、品の数を " + q.count + " にしました。「📡 調べる」を押すと AI に送ります" + (left ? "（まだ選んだ品が " + left + " 品あります。調べ終えたら、もう一度押すと次の品）" : "");
    $("query").focus();
  });
  $("candClear").addEventListener("click", async () => {
    if (!confirm("候補リスト（" + cands.length + " 品）を消しますか？（調べた品・ランキングは残ります）")) return;
    cands = [];
    await saveCands();
    $("candMsg").textContent = "";
    renderCands();
  });

  // ---- 調べた記録（#111）: 1 回ごとにコピー（メールに貼る文）・Markdown・JSON。全部をまとめても書き出せる ----
  const RUNS_SHOWN = 30;
  function renderRuns() {
    $("runsBox").hidden = !runs.length;
    $("runsHead").textContent = "🗂️ 調べた記録（" + runs.length + "）";
    $("runList").innerHTML = runs.slice(0, RUNS_SHOWN).map((r) =>
      '<li><div class="runHead"><b>' + esc(C.localTime(r.at)) + "</b> " + esc(r.query) + "<small>" + r.items.length + " 品" + (r.shops ? "・使う買取屋を絞った" : "") + "</small></div>" +
      '<div class="row runBtns"><button type="button" data-run="' + esc(r.id) + '" data-act="text">📋 コピー</button><button type="button" data-run="' + esc(r.id) + '" data-act="md">📝 Markdown</button>' +
      '<button type="button" data-run="' + esc(r.id) + '" data-act="json">🧾 JSON</button><button type="button" class="danger" data-run="' + esc(r.id) + '" data-act="del" aria-label="この記録を消す">🗑️</button></div></li>').join("") +
      (runs.length > RUNS_SHOWN ? '<li class="note">ほか ' + (runs.length - RUNS_SHOWN) + " 回（上の「全部を」の書き出しには入ります）</li>" : "");
  }
  // 書き出す。kind: text（コピー）・md・json。list は記録の並び（新しい順）。書くときは古い順にする
  function outRuns(list, kind, base) {
    const ordered = list.slice().sort((a, b) => (a.at || 0) - (b.at || 0));
    if (kind === "text") return copyText(C.runsText(ordered), $("runsMsg"));
    if (kind === "md") return saveFile(C.runsMarkdown(ordered), C.fileName(base, "md"), "text/markdown", $("runsMsg"));
    return saveFile(C.runsJson(ordered), C.fileName(base, "json"), "application/json", $("runsMsg"));
  }
  $("runsAll").addEventListener("click", (e) => {
    const b = e.target.closest("[data-act]");
    if (b && runs.length) outRuns(runs, b.dataset.act, "preradar_runs_" + C.localDate(Date.now()));
  });
  $("runList").addEventListener("click", async (e) => {
    const b = e.target.closest("[data-run]");
    if (!b) return;
    const r = runs.find((x) => x.id === b.dataset.run);
    if (!r) return;
    if (b.dataset.act !== "del") { outRuns([r], b.dataset.act, "preradar_" + C.localDate(r.at) + "_" + r.query); return; }
    if (!confirm("この記録（" + C.localTime(r.at) + "）を消しますか？（ランキングの品は残ります）")) return;
    runs = runs.filter((x) => x.id !== r.id);
    await del("runs", r.id).catch(() => {});
    renderRuns();
  });

  // ---- ランキング ----
  // 行の横の比較サイトのリンク（#109）。人が押したときだけブラウザが開く。JAN の無い品は「—」
  function aggCell(jan) {
    const l = C.aggLink(jan, settings.agg);
    return l ? '<td class="agg"><a href="' + esc(l.url) + '" target="_blank" rel="noopener noreferrer" title="' + esc(l.name) + ' で開く">↗</a></td>'
      : '<td class="agg note" title="JAN が分からないのでリンクできません">—</td>';
  }
  // 販売価格（#119）の列: いちばん安い新品の値段と店、その下に買取との差（いちばん高い買取 − いちばん安い販売）。無い品は「—」
  function saleCell(r) {
    if (!r.sale) return '<td class="num note" title="信用できる店の新品の販売価格が見つかっていません">—</td>';
    const cls = r.saleDiff > 0 ? " up" : " down";
    const sd = C.signedYen(r.saleDiff) + "・" + C.signedPctText(r.saleGap);   // 差（%）は #140 で足した（差額 ÷ 販売価格）
    const tip = r.saleShop + (r.sales > 1 ? " ほか " + (r.sales - 1) + " 店" : "") + "／買取との差 " + sd;   // 1 行のときは下の小さな行を隠すので、ポインターを置くと出す
    return '<td class="num sale" title="' + esc(tip) + '">' + (r.saleUrl ? '<a href="' + esc(r.saleUrl) + '" target="_blank" rel="noopener noreferrer">' + esc(C.yen(r.sale)) + "</a>" : esc(C.yen(r.sale))) +
      "<small>" + esc(r.saleShop) + (r.sales > 1 ? " ほか " + (r.sales - 1) + " 店" : "") + '</small><small class="' + cls.trim() + '" title="いちばん高い買取 − いちばん安い販売">買取との差 ' + esc(sd) + "</small></td>";
  }
  // キーワードでしぼり、使う買取屋（#110）の買取価格だけを残した品。{ items, hidden }（hidden: 選んだ店の買取価格が無くて外した品の数）
  const shownItems = () => C.pickShops(C.searchItems(items, ui.q), settings.shops);
  // 表の名前は差の基準（#140）で変わる: 🔥 定価超え・🎯 定価に近い ／ 🔥 販売価格超え・🎯 販売価格に近い
  const BOARD_ICONS = { over: "🔥 ", near: "🎯 " };
  const LOOKS = [["one", "1 行で"], ["all", "全部出す"]];   // #120
  function renderRank() {
    $("listBox").hidden = !!ui.open;
    $("detail").hidden = !ui.open;
    if (ui.open) { renderDetail(); return; }
    const pk = shownItems(), base = C.validBase(settings.base), word = C.baseWord(base);
    const rk = C.rank(pk.items, 0, ui.sort, base);
    $("boardChips").innerHTML = chipsHtml(C.boardLabels(base).map(([id, label]) => [id, BOARD_ICONS[id] + label + "（" + (id === "over" ? rk.overAll : rk.nearAll) + "）"]), ui.board, "data-board");
    $("sortChips").innerHTML = "<small>並べ順</small>" + chipsHtml(C.SORTS, ui.sort, "data-sort") +
      '<small class="lookHead">見え方</small>' + chipsHtml(LOOKS, ui.look, "data-look");
    $("rankTable").classList.toggle("oneLine", ui.look === "one");
    const list = ui.board === "over" ? rk.over : rk.near;
    const total = ui.board === "over" ? rk.overAll : rk.nearAll;
    const w = base === "sale" ? "いちばん安い販売価格（新品）" : "定価";
    const by = ui.sort === "diff" ? "差額（円）" : "差（%。差額 ÷ " + word + "）";
    $("rankSum").textContent = (ui.board === "over" ? "買取価格が" + w + "より高い品を、" + by + "の大きい順に。" : "買取価格が" + w + "以下の品を、" + by + "で" + word + "に近い順に。") +
      (total > list.length ? "上位 " + list.length + " 品（全部で " + total + " 品）。" : "") +
      (rk.lacking ? "　" + (base === "sale" ? "販売価格が見つかっておらず" : "定価が分からず") + "並べていない品が " + rk.lacking + " 品あります（下）。" : "") +
      (base === "sale" ? "　⚖️ 差の基準は販売価格です（⚙️ 設定）。" : "") +
      (C.allShops(settings.shops) ? "" : "　🏪 使う買取屋を " + settings.shops.length + " / " + C.SHOP_IDS.length + " に絞っています（⚙️ 設定）" +
        (pk.hidden ? "。選んだ店の買取価格が無くて外した品が " + pk.hidden + " 品あります。" : "。"));
    $("aggHead").textContent = (C.AGGS.find((a) => a[0] === settings.agg) || C.AGGS[0])[1];
    $("diffHead").textContent = base === "sale" ? "販売との差" : "差額";
    $("diffHead").title = "買取価格 − " + (base === "sale" ? "いちばん安い販売価格（新品）" : "定価");
    $("gapHead").title = "差額 ÷ " + word;
    const hist = C.buildHistory(runs, settings.shops), byId = new Map(items.map((it) => [it.id, it]));
    $("rankBody").innerHTML = list.length ? list.map((r, i) =>
      "<tr><td class=\"num\">" + (i + 1) + '</td><td class="nameCell"><button type="button" class="link" data-item="' + esc(r.id) + '" title="' + esc(r.name) + '">' + esc(r.name) + "</button></td>" +
      (r.listPrice ? '<td class="num">' + esc(C.yen(r.listPrice)) + "</td>" : '<td class="num note" title="定価が分かりません">—</td>') + saleCell(r) + '<td class="num">' + esc(C.yen(r.price)) + '</td><td class="num ' + pctClass(r) + '">' + esc(C.signedYen(r.diff)) +
      '</td><td class="num ' + pctClass(r) + '" title="' + esc(word) + 'の ' + esc(C.pctText(r.pct)) + '"><b>' + esc(C.signedPctText(r.gap)) + "</b><small>" + esc(C.pctText(r.pct)) + "</small></td><td class=\"shopCell\" title=\"" + esc(r.shop + (r.shops > 1 ? " ほか " + (r.shops - 1) + " 店" : "")) + "\"><span class=\"shopName\">" + esc(r.shop) + "</span>" + (r.shops > 1 ? "<small>ほか " + (r.shops - 1) + " 店</small>" : "") + "</td>" +
      aggCell(r.jan) + sparkCell(r, hist, byId.get(r.id)) + "</tr>").join("")   // 推移はいちばん右（#120）
      : '<tr><td colspan="10" class="note">' + (!items.length ? "まだ品がありません。📡 しらべる で調べると、ここに並びます"
        : !settings.shops.length ? "使う買取屋が 1 つも選ばれていません（⚙️ 設定で選んでください）" : "この表に入る品がありません") + "</td></tr>";
    const lack = pk.items.filter((it) => !C.rowOf(it, base));
    $("listMsg").innerHTML = lack.length ? (base === "sale" ? "販売価格が見つかっていない品（🔁 調べ直すと入ることがあります）: " : "定価が分からない品: ") + lack.slice(0, 30).map((it) => '<button type="button" class="link" data-item="' + esc(it.id) + '">' + esc(it.name) + "</button>").join("、") : "";
    for (const id of ["outCsv", "outText", "outMd", "outJson"]) $(id).disabled = !rk.over.length && !rk.near.length;
  }
  $("boardChips").addEventListener("click", (e) => {
    const b = e.target.closest("[data-board]");
    if (!b) return;
    ui.board = b.dataset.board;
    renderRank();
  });
  $("sortChips").addEventListener("click", (e) => {
    const l = e.target.closest("[data-look]");
    if (l) { ui.look = l.dataset.look; renderRank(); return; }
    const b = e.target.closest("[data-sort]");
    if (!b) return;
    ui.sort = b.dataset.sort;
    renderRank();
  });
  $("search").addEventListener("input", () => { ui.q = $("search").value; renderRank(); });
  $("listBox").addEventListener("click", (e) => {
    const c = e.target.closest("[data-chart]");
    if (c) { openChart(c.dataset.chart); return; }
    const b = e.target.closest("[data-item]");
    if (!b) return;
    ui.open = b.dataset.item;
    renderRank();
    $("main").scrollTop = 0;
  });
  // 今の表（キーワード・使う買取屋・並べ順・差の基準〔#140〕のまま）を、CSV・メールに貼る文・Markdown・JSON に（#111）
  const rankOpt = () => ({ now: Date.now(), sort: ui.sort, shops: settings.shops, q: ui.q.trim() });
  const nowRank = () => C.rank(shownItems().items, 0, ui.sort, settings.base);
  $("outCsv").addEventListener("click", () => saveFile(C.toCsv(nowRank()), C.fileName("preradar_" + C.localDate(Date.now()), "csv"), "text/csv", $("listMsg")));
  $("outText").addEventListener("click", () => copyText(C.rankText(nowRank(), rankOpt()), $("listMsg")));
  $("outMd").addEventListener("click", () => saveFile(C.rankMarkdown(nowRank(), rankOpt()), C.fileName("preradar_rank_" + C.localDate(Date.now()), "md"), "text/markdown", $("listMsg")));
  $("outJson").addEventListener("click", () => saveFile(C.rankJson(nowRank(), rankOpt()), C.fileName("preradar_rank_" + C.localDate(Date.now()), "json"), "application/json", $("listMsg")));

  // ---- 買取価格の推移（#112）: 表にはサムネイル、押すと上に重ねて大きく。点は調べた記録（runs）から ----
  // 大きなグラフは入れ物の幅で描く（viewBox を固定して縮めると字も縮んで読めないため。tech_stack の「ライブラリ無しの折れ線グラフ」を元にした。2026-12-06）
  function sparkCell(r, hist, it) {
    const pts = it ? C.historyOf(hist, it, settings.shops) : [];
    if (!pts.length) return '<td class="note">—</td>';
    return '<td class="spkCell"><button type="button" class="spkBtn" data-chart="' + esc(r.id) + '" aria-label="' + esc(r.name) + ' の買取価格の推移を大きく出す（' + pts.length + ' 回）">' +
      C.sparkSvg(pts, r.listPrice) + "<small>" + pts.length + " 回</small></button></td>";
  }
  let chartPts = [];        // いま描いている点（説明を出すため）
  let chartList = null;     // その定価
  function chartHtml(it, width) {
    chartPts = C.historyOf(C.buildHistory(runs, settings.shops), it, settings.shops);
    chartList = it.listPrice || null;
    if (!chartPts.length) return '<p class="note">選んだ買取屋の買取価格がまだありません。</p>';
    const prices = chartPts.map((p) => p.price), first = chartPts[0], lastP = chartPts[chartPts.length - 1];
    const h = ['<p class="note">' + chartPts.length + " 回（" + esc(C.localTime(first.at)) + (chartPts.length > 1 ? " 〜 " + esc(C.localTime(lastP.at)) : "") + "）。いちばん高い買取価格" +
      (C.allShops(settings.shops) ? "" : "（使う買取屋で）") + "の動き。最高 " + esc(C.yen(Math.max(...prices))) + "・最低 " + esc(C.yen(Math.min(...prices))) +
      (chartPts.length > 1 ? "・はじめから " + esc(C.signedYen(lastP.price - first.price)) : "") + "</p>"];
    h.push('<div class="chartWrap">' + C.chartSvg(chartPts, chartList, { width: width - 2, height: Math.round(Math.min(320, Math.max(200, width * 0.55))) }) + "</div>");
    h.push('<p class="chartTip" role="status">' + esc("点を押すと、その回の値を出します。最新: " + C.pointText(lastP, chartList)) + "</p>");
    if (chartPts.length < 2) h.push('<p class="note">まだ 1 回だけです。📡 調べる・🔁 調べ直すをくり返すと、点が増えて線になります。</p>');
    h.push('<div class="tableWrap"><table class="rank chartTable"><thead><tr><th>調べた日時</th><th class="num">いちばん高い買取</th><th>買取屋</th><th class="num">差（%）</th></tr></thead><tbody>' +
      chartPts.slice().reverse().map((p) => {
        const g = chartList ? C.gapPctOf(p.price, chartList) : null;
        return "<tr><td>" + esc(C.localTime(p.at)) + '</td><td class="num">' + esc(C.yen(p.price)) + "</td><td>" + esc(p.shop) + '</td><td class="num' + (g === null ? "" : g > 0 ? " up" : " down") + '">' + esc(C.signedPctText(g)) + "</td></tr>";
      }).join("") + "</tbody></table></div>");
    h.push('<p class="note">点は「🗂️ 調べた記録」から作ります（同じ JAN か同じ品名の品）。記録を消すと、その回の点も消えます。定価は点線（' + (chartList ? esc(C.yen(chartList)) : "不明") + "）。</p>");
    return h.join("");
  }
  function renderDetailChart(it) {
    $("detailChart").innerHTML = chartHtml(it, Math.max(260, $("detailChart").clientWidth || $("itemBody").clientWidth || 600));
  }
  let chartId = null;
  function renderChart() {
    const it = items.find((x) => x.id === chartId);
    if (!it) { closeChart(); return; }
    $("chartHead").textContent = "📈 " + it.name;
    $("chartBody").innerHTML = chartHtml(it, Math.max(260, $("chartBody").clientWidth || 600));
  }
  function openChart(id) {
    chartId = id;
    $("chartBox").hidden = false;
    renderChart();
    $("chartClose").focus();
  }
  function closeChart() {
    const id = chartId;
    chartId = null;
    $("chartBox").hidden = true;
    const b = id && document.querySelector('[data-chart="' + CSS.escape(id) + '"]');
    if (b) b.focus();
  }
  $("chartClose").addEventListener("click", closeChart);
  $("chartBox").addEventListener("click", (e) => { if (e.target === $("chartBox")) closeChart(); });
  $("chartOpen").addEventListener("click", () => {
    const id = chartId;
    closeChart();
    ui.open = id;
    show("rank");
  });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !$("chartBox").hidden) closeChart(); });
  // 点を押す・指す・キーで選ぶと、その回の値を下に出す（大きなグラフと、品を開いたときのグラフの両方）
  function tipFor(e) {
    const g = e.target.closest && e.target.closest(".chartSvg [data-i]");
    if (!g) return;
    const p = chartPts[+g.dataset.i], tip = g.closest(".chartWrap") && g.closest(".chartWrap").nextElementSibling;
    if (!p || !tip) return;
    for (const x of document.querySelectorAll(".chartSvg .pt.on")) x.classList.remove("on");
    g.classList.add("on");
    tip.textContent = C.pointText(p, chartList);
  }
  for (const ev of ["click", "mouseover", "focusin"]) document.addEventListener(ev, tipFor);
  let resizeT = 0;
  window.addEventListener("resize", () => {
    clearTimeout(resizeT);
    resizeT = setTimeout(() => {
      if (chartId) renderChart();
      else if (ui.tab === "rank" && ui.open) { const it = openItem(); if (it) renderDetailChart(it); }   // 定価の欄は書き直さない（キーボードが出ても幅が変わるため）
    }, 200);
  });

  // ---- 1 つの品 ----
  const openItem = () => items.find((it) => it.id === ui.open) || null;
  const linkHtml = (url, label) => (url ? ' <a href="' + esc(url) + '" target="_blank" rel="noopener noreferrer">' + esc(label) + "</a>" : "");
  // 販売価格（#119）: いちばん安い新品の値段のカードと、店ごとの表（安い順）。買取との差は、いちばん高い買取（使う買取屋で）− その店の販売価格
  function saleCardHtml(it, best) {
    const s = C.bestSale(it);
    if (!s) return '<div class="card"><small>いちばん安い販売（新品）</small><b>なし</b><small>信用できる店の新品の値段は見つかっていません</small></div>';
    const d = best.price ? C.diffOf(best.price, s.price) : null;
    return '<div class="card' + (d === null ? "" : d > 0 ? " up" : " down") + '"><small>いちばん安い販売（新品）</small><b>' + esc(C.yen(s.price)) + "</b><small>" + esc(C.saleLabel(s)) + "</small>" +
      (d === null ? "" : "<small>買取との差 " + esc(C.signedYen(d)) + "・" + esc(C.signedPctText(C.gapPctOf(best.price, s.price))) + "</small>") + linkHtml(s.url, "↗ 見たページ") + "</div>";
  }
  function salesTableHtml(it, best) {
    const sales = (it.sales || []).slice().sort((a, b) => a.price - b.price);
    const head = "<h3>🛒 新品の販売価格（" + sales.length + "）</h3>";
    const foot = '<p class="note">家電量販店の通販・メーカーの公式ストアと、Amazon・楽天市場・Yahoo!ショッピングのうち販売元が Amazon 本体・メーカーの公式・家電量販店の出店の、新品の値段だけを出します（ほかの出品者・中古・開封品・並行輸入・価格の比較サイト・フリマは外します）。</p>';
    if (!sales.length) return head + '<p class="note">まだありません。「🔁 この品だけ、もう一度調べる」で調べ直すと、販売価格も調べます。</p>' + foot;
    return head + '<div class="tableWrap"><table class="rank"><thead><tr><th>店（販売元）</th><th class="num">販売価格</th><th class="num" title="いちばん高い買取 − この店の販売価格">買取との差</th></tr></thead><tbody>' +
      sales.map((s) => {
        const d = best.price ? C.diffOf(best.price, s.price) : null, cls = d === null ? "" : d > 0 ? " up" : " down";
        return "<tr><td>" + esc(C.saleLabel(s)) + (s.official ? "<small>メーカーの公式ストア</small>" : "") + linkHtml(s.url, "↗") + (s.cond ? "<small>" + esc(s.cond) + "</small>" : "") +
          '</td><td class="num">' + esc(C.yen(s.price)) + '</td><td class="num' + cls + '">' + esc(C.signedYen(d)) + "</td></tr>";
      }).join("") + "</tbody></table></div>" + foot;
  }
  function renderDetail() {
    const it = openItem();
    if (!it) { ui.open = null; renderRank(); return; }
    const fit = C.withShops(it, settings.shops);   // 使う買取屋（#110）の買取価格だけ。カードはこれで出す
    const r = C.rowOf(fit), best = C.bestOffer(fit) || {};
    const h = [];
    h.push('<div class="resHead"><h2>' + esc(it.name) + "</h2><p>" + [it.maker, it.jan ? "JAN " + it.jan : ""].filter(Boolean).map(esc).join("　") + "</p></div>");
    h.push('<div class="cards"><div class="card"><small>定価' + (it.listEdited ? "（自分で直した）" : "") + "</small><b>" + (it.listPrice ? esc(C.yen(it.listPrice)) : "不明") + "</b>" + (it.listNote ? "<small>" + esc(it.listNote) + "</small>" : "") + linkHtml(it.listUrl, "↗ 見たページ") + "</div>" +
      '<div class="card"><small>いちばん高い買取' + (C.allShops(settings.shops) ? "" : "（使う買取屋で）") + "</small><b>" + (best.price ? esc(C.yen(best.price)) : "なし") + "</b><small>" + esc(best.shop || "") + "</small></div>" +
      (r ? '<div class="card ' + pctClass(r) + '"><small>差額・差（%）</small><b>' + esc(C.signedYen(r.diff)) + "</b><small>" + esc(C.signedPctText(r.gap)) + "（買取 ÷ 定価 " + esc(C.pctText(r.pct)) + "）</small></div>" : "") +
      saleCardHtml(it, best) + "</div>");
    const offers = it.offers.slice().sort((a, b) => b.price - a.price);
    h.push("<h3>🏪 買取屋ごとの買取価格（" + offers.length + '）</h3><div class="tableWrap"><table class="rank"><thead><tr><th>買取屋</th><th class="num">買取価格</th><th class="num">差額</th><th class="num">差（%）</th></tr></thead><tbody>' +
      offers.map((o) => {
        const d = it.listPrice ? C.diffOf(o.price, it.listPrice) : null, p = it.listPrice ? C.gapPctOf(o.price, it.listPrice) : null;
        const cls = d === null ? "" : d > 0 ? " up" : " down";
        const off = !settings.shops.includes(C.shopIdOf(o));   // 使う買取屋で外した店（#110）は薄く
        return "<tr" + (off ? ' class="offShop" title="⚙️ 設定の「使う買取屋」で外した店"' : "") + "><td>" + esc(o.shop) + (off ? "<small>（外した店）</small>" : "") + linkHtml(o.url, "↗") + (o.cond ? "<small>" + esc(o.cond) + "</small>" : "") + '</td><td class="num">' + esc(C.yen(o.price)) + '</td><td class="num' + cls + '">' + esc(C.signedYen(d)) + '</td><td class="num' + cls + '">' + esc(C.signedPctText(p)) + "</td></tr>";
      }).join("") + "</tbody></table></div>");
    h.push(salesTableHtml(it, best));
    if (it.note) h.push('<p class="note">🤖 ' + esc(it.note) + "</p>");
    const links = C.checkLinks(it.jan);
    if (links.length) h.push('<h3>↗ 比較サイトで自分で確かめる</h3><p class="checkLinks">' + links.map((l) => '<a href="' + esc(l.url) + '" target="_blank" rel="noopener noreferrer">' + esc(l.name) + "</a>").join("") + '</p><p class="note">押すと、ブラウザがそのサイトを開きます（この app からは読みに行きません）。</p>');
    h.push('<p class="note">' + (it.at ? esc(new Date(it.at).toLocaleString("ja-JP")) + " に調べた" : "") + (it.model ? "（🤖 " + esc(it.model) + "）" : "") + "。AI の調べはまちがうこと・古いことがあります。売る前に、店のページで値段と条件を確かめてください。</p>");
    $("itemBody").innerHTML = h.join("");
    renderDetailChart(it);
    $("listEdit").value = it.listPrice ? String(it.listPrice) : "";
    $("redo").disabled = busy;
  }
  $("back").addEventListener("click", () => { ui.open = null; $("detailMsg").textContent = ""; renderRank(); });
  $("delItem").addEventListener("click", async () => {
    const it = openItem();
    if (!it || !confirm("この品を消しますか？")) return;
    items = items.filter((x) => x.id !== it.id);
    await del("items", it.id);
    if (last) last.ids = last.ids.filter((id) => id !== it.id);
    ui.open = null;
    renderRank();
  });
  $("saveList").addEventListener("click", async () => {
    const it = openItem();
    if (!it) return;
    const v = C.price($("listEdit").value);
    if (v === null) { $("detailMsg").textContent = "定価は、0 より大きい数で入れてください"; return; }
    it.listPrice = v;
    it.listEdited = true;
    await put("items", it);
    renderDetail();
    $("detailMsg").textContent = "✏️ 定価を直しました（調べ直しても、この値を残します）";
  });
  $("redo").addEventListener("click", async () => {
    const it = openItem();
    if (!it || busy) return;
    if (!confirm("この品を、もう一度 AI に調べてもらいます（そのぶん使った額が増えます）。買取価格は新しい中身に置き換わります。よいですか？")) return;
    busy = true;
    $("redo").disabled = true;
    $("detailMsg").textContent = "📡 調べ直しています…（1〜3 分かかることがあります）";
    try {
      const got = await research(it.name + (it.jan ? "（JAN " + it.jan + "）" : ""), 1);
      if (got.ids.length && !got.ids.includes(it.id)) ui.open = got.ids[0];   // 品名が変わって別の品になったとき
      renderDetail();
      $("detailMsg").textContent = "✅ 調べ直しました（今日ページで確かめた値だけ）" + (got.old ? "。前の日の値・日付の分からない値 " + got.old + " 件は外しました" : "");
    } catch (e) {
      $("detailMsg").textContent = "調べ直せませんでした: " + ((e && e.message) || e);
    } finally {
      busy = false;
      $("redo").disabled = false;
      $("goBtn").disabled = false;   // 待つ間に「しらべる」へ移っていたら、押せなくしたボタンを戻す（#82）
    }
  });

  // ファイルにする。共有できる端末（iPhone など）は共有の画面を出し、できなければダウンロード
  async function saveFile(text, name, type, msg) {
    try {
      const file = new File([text], name, { type });
      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        try { await navigator.share({ files: [file], title: name }); msg.textContent = "📤 共有の画面を出しました"; return; }
        catch (e) { if (e && e.name === "AbortError") { msg.textContent = "やめました"; return; } }
      }
      const a = document.createElement("a");
      a.href = URL.createObjectURL(file);
      a.download = name;
      document.body.appendChild(a);
      a.click();
      setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 2000);
      msg.textContent = "📥 " + name + " を保存しました";
    } catch (e) {
      msg.textContent = "書き出せませんでした: " + ((e && e.message) || e);
    }
  }

  // 文をコピーする（メールに貼るため）。クリップボードの API が使えないブラウザは、隠した欄を選んでコピー
  async function copyText(text, msg) {
    try {
      await navigator.clipboard.writeText(text);
      msg.textContent = "📋 コピーしました。メールなどに貼り付けられます";
      return;
    } catch (e) { /* 下のやり方で */ }
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand("copy"); } catch (e) { ok = false; }
    ta.remove();
    msg.textContent = ok ? "📋 コピーしました。メールなどに貼り付けられます" : "コピーできませんでした（Markdown か JSON のファイルで書き出してください）";
  }

  // ---- 設定 ----
  function renderSettings() {
    $("apiKey").value = settings.apiKey ? "••••••••" + settings.apiKey.slice(-4) : "";
    const known = C.MODELS.some((m) => m[0] === settings.model);
    $("model").innerHTML = C.MODELS.map((m) => '<option value="' + m[0] + '">' + esc(m[1]) + "</option>").join("") + '<option value="__other">その他（名前を書く）</option>';
    $("model").value = known ? settings.model : "__other";
    $("modelOther").hidden = known;
    if (!known) $("modelOther").value = settings.model;
    $("aggPick").innerHTML = C.AGGS.map((a) => '<option value="' + esc(a[0]) + '">' + esc(a[1]) + (a[0] === C.AGG_DEFAULT ? "（既定）" : "") + "</option>").join("");
    $("aggPick").value = C.validAgg(settings.agg);
    $("basePick").innerHTML = C.BASES.map((b) => '<option value="' + esc(b[0]) + '">' + esc(b[1]) + (b[0] === C.BASE_DEFAULT ? "（既定）" : "") + "</option>").join("");
    $("basePick").value = C.validBase(settings.base);
    renderShops();
    $("spendNow").textContent = C.usd(spend.usd) + "（" + spend.calls + " 回。返事に付く使ったトークン数と検索の回数から、この端末で数えた概算。本当の請求は Anthropic の Console で）";
    $("itemsNow").textContent = items.length + " 品（" + C.MAX_ITEMS + " 品まで。超えると古い品から落とします）";
    $("clearItems").disabled = !items.length;
    $("runsNow").textContent = "調べた記録 " + runs.length + " 回（" + C.MAX_RUNS + " 回まで。超えると古い記録から落とします。書き出しは 📡 しらべる の「🗂️ 調べた記録」から）";
    $("clearRuns").disabled = !runs.length;
    $("verNow").textContent = C.shortVersion(C.APP_VERSION);
  }
  async function saveSettings() { await put("kv", settings, "settings"); }
  // 使う買取屋（#110）: 買取X に載っている店と #130 で足した店のチェックボックスと「その他の店」。押すたびに端末の設定に残す
  function renderShops() {
    const on = new Set(settings.shops);
    $("shopPicks").innerHTML = C.SHOPS.map((s) => [s.id, s.name]).concat([[C.OTHER_SHOP, C.OTHER_NAME]]).map(([id, name]) =>
      '<label><input type="checkbox" data-shop="' + esc(id) + '"' + (on.has(id) ? " checked" : "") + "> " + esc(name) + "</label>").join("");
    shopsMsg();
  }
  function shopsMsg() {
    const n = settings.shops.length;
    $("shopsMsg").textContent = n === C.SHOP_IDS.length ? "全部の店を使います（絞り込みなし）"
      : n ? n + " / " + C.SHOP_IDS.length + " を使います" : "⚠️ 1 つも選ばれていません。ランキングに何も出ず、調べることもできません";
    $("shopsAll").disabled = n === C.SHOP_IDS.length;
    $("shopsNone").disabled = n === 0;
  }
  async function setShops(list) {
    settings.shops = C.validShops(list);
    await saveSettings();
  }
  $("shopPicks").addEventListener("change", async (e) => {
    const b = e.target.closest("[data-shop]");
    if (!b) return;
    const set = new Set(settings.shops);
    if (b.checked) set.add(b.dataset.shop); else set.delete(b.dataset.shop);
    await setShops([...set]);
    shopsMsg();
  });
  $("shopsAll").addEventListener("click", async () => { await setShops(C.SHOP_IDS); renderShops(); });
  $("shopsNone").addEventListener("click", async () => { await setShops([]); renderShops(); });
  $("saveKey").addEventListener("click", async () => {
    const v = $("apiKey").value.trim();
    if (v.startsWith("••••")) return;
    if (!C.validKey(v)) { alert("API キーの形が違います"); return; }
    settings.apiKey = v;
    await saveSettings();
    renderSettings();
  });
  $("clearKey").addEventListener("click", async () => {
    if (!confirm("API キーをこの端末から消しますか？")) return;
    settings.apiKey = "";
    await saveSettings();
    renderSettings();
  });
  $("apiKey").addEventListener("focus", () => { if ($("apiKey").value.startsWith("••••")) $("apiKey").value = ""; });
  $("model").addEventListener("change", async () => {
    const v = $("model").value;
    $("modelOther").hidden = v !== "__other";
    if (v !== "__other") { settings.model = v; await saveSettings(); }
    else $("modelOther").focus();
  });
  $("aggPick").addEventListener("change", async () => {
    settings.agg = C.validAgg($("aggPick").value);
    await saveSettings();
  });
  // ランキングの差の基準（#140）。ランキングへ戻ったときに、選んだ基準で並べ直す
  $("basePick").addEventListener("change", async () => {
    settings.base = C.validBase($("basePick").value);
    await saveSettings();
  });
  $("modelOther").addEventListener("change", async () => {
    const v = $("modelOther").value.trim();
    if (!C.validModel(v)) { alert("モデルの名前は、英数字と - . _ だけです"); return; }
    settings.model = v;
    await saveSettings();
  });
  $("clearItems").addEventListener("click", async () => {
    if (!confirm("調べた品（" + items.length + " 品）を、この端末から全部消します。API キーは残ります。よいですか？")) return;
    items = [];
    last = null;
    ui.open = null;
    await clearStore("items");
    renderSettings();
  });
  $("clearRuns").addEventListener("click", async () => {
    if (!confirm("調べた記録（" + runs.length + " 回）を、この端末から全部消します。ランキングの品は残ります。よいですか？")) return;
    runs = [];
    await clearStore("runs");
    renderSettings();
  });
  $("resetAll").addEventListener("click", async () => {
    if (!confirm("API キーと調べた品・調べた記録を、この端末から全部消します。よいですか？")) return;
    for (const s of STORES) mem[s].clear();
    try { (await db()).close(); } catch (e) { /* 開けていなければそのまま */ }
    await new Promise((resolve) => { const r = indexedDB.deleteDatabase(DB_NAME); r.onsuccess = r.onerror = r.onblocked = () => resolve(); });
    location.reload();
  });

  // ---- 最新か確かめる（モジカメ・たびすけと同じ形）----
  const PAGE_FILES = ["./", "index.html", "claude_models.js", "core.js", "app.js", "style.css", "manifest.webmanifest", "icon.svg", "icon-maskable.svg"];
  $("checkVer").addEventListener("click", async () => {
    const msg = $("verMsg");
    if (location.protocol === "file:") { msg.textContent = "📁 ファイルから開いているので確かめられません"; return; }
    $("checkVer").disabled = true;
    msg.textContent = "🔄 確かめています…";
    try {
      const res = await fetch("sw.js?fresh=" + Date.now(), { cache: "no-store", credentials: "omit" });
      if (!res.ok) throw new Error("HTTP " + res.status);
      const latest = C.parseSwVersion(await res.text());
      if (!latest) throw new Error("バージョンを読めませんでした");
      if (latest === C.APP_VERSION) { msg.textContent = "✅ 最新です（" + C.shortVersion(latest) + "）"; return; }
      // 出した直後は、配るサイトが前のファイルを返すことがある。古いほうへ「更新」しない（#196）
      if (C.isOlder(latest, C.APP_VERSION)) {
        msg.textContent = "⏳ 今動いているのは " + C.shortVersion(C.APP_VERSION) + " です。サイトからは前の " + C.shortVersion(latest) + " が返ってきたので、更新しませんでした。10 分ほどおいて、もう一度確かめてください";
        return;
      }
      msg.textContent = "🆕 " + C.shortVersion(latest) + " があります。更新しています…";
      await Promise.all(PAGE_FILES.map((u) => fetch(u, { cache: "reload", credentials: "omit" }).catch(() => null)));
      const reg = "serviceWorker" in navigator ? await navigator.serviceWorker.getRegistration().catch(() => null) : null;
      if (reg) await new Promise((resolve) => { navigator.serviceWorker.addEventListener("controllerchange", resolve, { once: true }); setTimeout(resolve, 5000); reg.update().catch(resolve); });
      location.reload();
    } catch (e) {
      msg.textContent = "⚠️ 確かめられませんでした（" + ((e && e.message) || e) + "）";
    } finally {
      $("checkVer").disabled = false;
    }
  });

  // ---- iPhone のホーム画面のアイコン（icon.svg を 180px の PNG に描いて差し替える） ----
  function touchIcon() {
    const img = new Image();
    img.onload = () => {
      try {
        const cv = document.createElement("canvas");
        cv.width = cv.height = 180;
        const g = cv.getContext("2d");
        g.fillStyle = "#e8590c";
        g.fillRect(0, 0, 180, 180);
        g.drawImage(img, -12, -12, 204, 204);   // 角の丸い地の外の余白を切って、四角いっぱいにする（角は iPhone が丸める）
        $("touchIcon").href = cv.toDataURL("image/png");
      } catch (e) { /* 描けなければ SVG のまま */ }
    };
    img.src = "icon.svg";
  }

  // ---- 新しい版を自分で見つける（#88。ゲーム工房と同じ形）----
  // iPhone のホーム画面から開いた app は、裏から戻るだけでページを読み直さないので、新しい版を見に行くきっかけが無い。
  // 開いたとき・表に戻ったときに自分の sw.js を見に行き（同じ住所だけ）、新しい Service Worker に入れ替わったら「更新」のボタンを出す。
  // 使っている途中で勝手に開き直さないよう、開き直すのはボタンを押したときだけ。
  function showUpdateBar() {
    if (document.getElementById("updateBar")) return;
    const b = document.createElement("button");
    b.type = "button";
    b.id = "updateBar";
    b.className = "updateBar";
    b.textContent = "🆕 新しいバージョンがあります。押すと更新します";
    b.addEventListener("click", () => location.reload());
    document.body.appendChild(b);
  }
  function watchUpdate() {
    if (!("serviceWorker" in navigator) || location.protocol === "file:") return;
    const sw = navigator.serviceWorker;
    let had = !!sw.controller;   // はじめて入れたときの入れ替わりでは知らせない
    sw.addEventListener("controllerchange", () => { if (had) showUpdateBar(); had = true; });
    sw.register("sw.js").then((reg) => {
      const look = () => { if (document.visibilityState === "visible") reg.update().catch(() => {}); };
      document.addEventListener("visibilitychange", look);
      window.addEventListener("pageshow", look);
    }).catch(() => {});
  }

  // ---- はじめ ----
  async function start() {
    watchUpdate();
    touchIcon();
    const s = await get("kv", "settings").catch(() => null);
    if (s && typeof s === "object") settings = { apiKey: typeof s.apiKey === "string" ? s.apiKey : "", model: M.loadModel(s), modelV: M.MODEL_V, agg: C.validAgg(s.agg), shops: C.loadShops(s.shops, s.shopsKnown), shopsKnown: C.SHOP_IDS.slice(), base: C.validBase(s.base) };
    const sp = await get("kv", "spend").catch(() => null);
    if (sp && typeof sp === "object") spend = { usd: +sp.usd || 0, calls: +sp.calls || 0 };
    items = ((await all("items").catch(() => [])) || []).map(C.loadItem).filter(Boolean);
    runs = ((await all("runs").catch(() => [])) || []).map(C.loadRun).filter(Boolean).sort((a, b) => (b.at || 0) - (a.at || 0));
    const cs = await get("kv", "cands").catch(() => null);
    cands = Array.isArray(cs) ? cs.map(C.loadCand).filter(Boolean).slice(0, C.MAX_CANDS) : [];
    show(items.length ? "rank" : "find");
  }
  start().catch((err) => { document.body.textContent = "起動できませんでした: " + err; });
})();

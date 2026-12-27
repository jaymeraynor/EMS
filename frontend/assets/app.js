"use strict";
/* EMS frontend — vanilla JS, no external dependencies.
 * Rules: every API string goes into the DOM through textContent / setAttribute (never innerHTML),
 * all calls go through api(), a 401 sends the user back to the login page. */

const API = "/api/v1";
const TOKEN_KEY = "ems_token";
const TZ = "Asia/Taipei";

// ---------- helpers ----------
const $ = (sel, root = document) => root.querySelector(sel);

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") node.className = v;
    else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v);
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined) continue;
    node.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return node;
}

function clear(node) { while (node.firstChild) node.removeChild(node.firstChild); return node; }
const fmt = (n, d = 1) => Number(n).toLocaleString("zh-TW", { minimumFractionDigits: d, maximumFractionDigits: d });
const pct = (x) => (x * 100).toFixed(1) + "%";

function taipeiToday() {
  // Assemble from numeric parts; locale-formatted strings are not guaranteed to be YYYY-MM-DD.
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
    timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(new Date()).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}`;
}
function taipeiBlockIndex() {
  // 15-minute block currently in progress today (0..95), Asia/Taipei.
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: TZ, hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
    .formatToParts(new Date()).map((x) => [x.type, x.value]));
  return Math.floor((Number(p.hour) * 60 + Number(p.minute)) / 15);
}
function addDays(iso, n) {
  const d = new Date(iso + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

// ---------- session / api ----------
const getToken = () => sessionStorage.getItem(TOKEN_KEY);
function logout() { sessionStorage.removeItem(TOKEN_KEY); location.href = "index.html"; }

async function api(path, { method = "GET", body, form } = {}) {
  const headers = {};
  const token = getToken();
  if (token) headers["Authorization"] = "Bearer " + token;
  let payload;
  if (form) payload = new URLSearchParams(form);
  else if (body !== undefined) { headers["Content-Type"] = "application/json"; payload = JSON.stringify(body); }
  const res = await fetch(API + path, { method, headers, body: payload });
  if (res.status === 401 && !path.startsWith("/auth/login")) { logout(); throw new Error("登入已過期"); }
  let data = null;
  try { data = await res.json(); } catch (_) { /* empty body */ }
  if (!res.ok) {
    const d = data && data.detail;
    const msg = typeof d === "string" ? d : d && d.detail ? d.detail : Array.isArray(d) ? d.map((e) => e.msg || e.error || JSON.stringify(e)).join("；") : "請求失敗 (" + res.status + ")";
    const err = new Error(msg); err.status = res.status; err.data = data; throw err;
  }
  return data;
}

function requireLogin() {
  if (!getToken()) { location.href = "index.html"; return false; }
  const btn = $("#logout");
  if (btn) btn.addEventListener("click", logout);
  return true;
}

// ---------- shared widgets ----------
async function fillMeterPicker(siteSel, meterSel, onChange) {
  const sites = await api("/sites");
  clear(siteSel);
  for (const s of sites) siteSel.append(el("option", { value: s.id }, s.name));
  let gen = 0;
  async function loadMeters() {
    const mine = ++gen;
    // Drop the previous site's meter and results immediately (also invalidates pending calculations).
    clear(meterSel);
    meterSel._meters = [];
    onChange();
    if (!siteSel.value) return;
    let meters;
    try {
      meters = await api("/meters?site_id=" + encodeURIComponent(siteSel.value));
    } catch (e) {
      if (mine === gen) $("#err").textContent = e.message;   // only for the still-selected site
      return;
    }
    if (mine !== gen) return;           // a newer site selection superseded this response
    meterSel._meters = meters;
    for (const m of meters) meterSel.append(el("option", { value: m.id }, m.name + (m.is_demo && !m.name.includes("模擬") ? "（模擬）" : "")));
    onChange();
  }
  siteSel.addEventListener("change", loadMeters);
  meterSel.addEventListener("change", onChange);
  await loadMeters();
}
const selectedMeter = (meterSel) => (meterSel._meters || []).find((m) => String(m.id) === meterSel.value);

function notes(items, cls) {
  return items && items.length ? el("ul", { class: "notes " + (cls || "") }, items.map((t) => el("li", {}, t))) : null;
}

// ---------- shared UI helpers ----------
const num = (n, d = 1) => (n === null || n === undefined || Number.isNaN(Number(n)) ? "—" : fmt(n, d));
const hhmm = (iso) => iso.slice(11, 16);
const PERIOD = { peak: "尖峰", semi_peak: "半尖峰", sat_semi_peak: "週六半尖峰", off_peak: "離峰" };
const PERIOD_COLOR = { peak: "#f87171", semi_peak: "#fbbf24", sat_semi_peak: "#818cf8", off_peak: "#3b82f6" };
const CONTRACT_KEY = { peak: "contract_regular_kw", semi_peak: "contract_semi_peak_kw",
  sat_semi_peak: "contract_sat_semi_peak_kw", off_peak: "contract_off_peak_kw" };

/** Run a promise and never throw: {ok, value} | {ok:false, error}. */
const settle = (p) => p.then((value) => ({ ok: true, value }), (error) => ({ ok: false, error }));

function setKpi(id, value, sub, tone, pill) {
  const card = $("#" + id);
  const empty = value === null || value === undefined;
  card.classList.toggle("is-empty", empty);
  for (const t of ["ok", "warn", "bad"]) card.classList.remove("tone-" + t);
  if (tone) card.classList.add("tone-" + tone);
  const v = $(".k-value", card);
  clear(v);
  if (empty) v.textContent = "—";
  else if (Array.isArray(value)) v.append(value[0], el("small", {}, value[1]));
  else v.textContent = value;
  const s = $(".k-sub", card);
  if (s) s.textContent = sub || "";
  const p = $(".pill", card);
  if (p) {
    p.hidden = !pill;
    p.className = "pill" + (pill && pill.tone ? " " + pill.tone : "");
    p.textContent = pill ? pill.text : "";
  }
}

function kpiCard(label, value, unit, sub, tone) {
  const card = el("div", { class: "kpi" + (value === null ? " is-empty" : "") + (tone ? " tone-" + tone : "") },
    el("div", { class: "k-label" }, label),
    el("div", { class: "k-value num" }, value === null ? "—" : value, unit && value !== null ? el("small", {}, unit) : null),
    el("div", { class: "k-foot" }, el("span", { class: "k-sub" }, sub || "")));
  return card;
}

function showWho() {
  const who = $("#who");
  if (!who) return;
  api("/auth/me").then((u) => { who.textContent = u.email; }).catch(() => {});
}

function demoBadge(isDemo) { return isDemo ? el("span", { class: "badge" }, "模擬資料") : null; }

// ---------- pages ----------
function loginPage() {
  const form = $("#login-form"), msg = $("#msg");
  if (getToken()) { location.href = "dashboard.html"; return; }
  form.querySelector("button[type=submit]").disabled = false;  // enabled only once this handler exists
  form.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    msg.textContent = "";
    try {
      const r = await api("/auth/login", { method: "POST", form: { username: form.email.value, password: form.password.value } });
      sessionStorage.setItem(TOKEN_KEY, r.access_token);
      location.href = "dashboard.html";
    } catch (e) { msg.textContent = e.status === 401 ? "帳號或密碼錯誤" : e.message; }
  });
}

async function dashboardPage() {
  if (!requireLogin()) return;
  showWho();
  const siteSel = $("#site"), meterSel = $("#meter");
  const state = { range: 7, res: 15, gen: 0, dem: null, meter: null, sitesGen: 0 };

    function resetKpis() {
    setKpi("k-today", null); setKpi("k-month", null); setKpi("k-current", null); setKpi("k-peak", null);
    setKpi("k-pf", null); setKpi("k-bill", null); setKpi("k-carbon", null);
    for (const id of ["sp-today", "sp-current", "sp-month"]) clear($("#" + id));
    $("#incomplete").textContent = "";
  }

  function drawDemand() {
    const dem = state.dem, m = state.meter;
    if (!dem) return;
    const cap = m && m.contract_regular_kw > 0 ? m.contract_regular_kw : 0;
    const contract = cap ? { value: cap, label: "經常契約", text: `契約容量 ${num(cap, 0)} kW（100%）` } : null;
    let points;
    if (state.res === 15) {
      points = dem.blocks.map((b, i) => ({
        label: String(Math.floor(i / 4)).padStart(2, "0") + ":" + String((i % 4) * 15).padStart(2, "0"),
        y: b.complete ? b.demand_kw : null, tick: i % 8 === 0,
        tip: [hhmm(b.start) + "（15 分鐘）", b.complete ? `需量 ${num(b.demand_kw)} kW` : "資料不完整，不繪值", `用電 ${num(b.kwh, 2)} kWh`],
      }));
    } else {
      points = [];
      for (let hr = 0; hr < 24; hr++) {
        const bl = dem.blocks.slice(hr * 4, hr * 4 + 4);
        const ok = bl.length === 4 && bl.every((b) => b.complete);
        const kwh = bl.reduce((a, b) => a + b.kwh, 0);
        points.push({
          label: String(hr).padStart(2, "0") + ":00", y: ok ? kwh : null, tick: hr % 3 === 0,
          tip: [String(hr).padStart(2, "0") + ":00–" + String(hr + 1).padStart(2, "0") + ":00（每小時）",
            ok ? `平均需量 ${num(kwh)} kW（${num(kwh, 2)} kWh）` : "該小時資料不完整，不繪值"],
        });
      }
    }
    const unit = state.res === 15 ? "kW" : "kW（每小時平均）";
    Charts.line($("#demand-chart"), { points, unit, threshold: contract, minMax: 0,
      peakText: (p) => `最高 ${num(p.y, 0)} kW` + (cap ? `（${num((p.y / cap) * 100, 0)}%）` : "") });
  }

  function alertsList(items) {
    const ul = clear($("#alerts"));
    if (!items.length) items = [{ tone: "ok", title: "目前沒有告警", text: "依現有資料未偵測到超約或資料品質問題。" }];
    for (const a of items) ul.append(el("li", { class: a.tone }, el("div", {}, el("div", { class: "a-title" }, a.title), a.text ? el("div", { class: "a-text" }, a.text) : null)));
  }

  function renderTou(bill) {
    const target = $("#tou-chart");
    if (!bill.ok) { $("#tou-sub").textContent = ""; Charts.empty(target, "無法取得時段資料：" + bill.error.message); return; }
    const b = bill.value;
    $("#tou-sub").textContent = b.month + "（" + num(b.total_kwh, 0) + " kWh）";
    Charts.donut(target, {
      slices: Object.keys(PERIOD).filter((p) => b.kwh_by_period[p] > 0).map((p) => ({ label: PERIOD[p], value: b.kwh_by_period[p], color: PERIOD_COLOR[p] })),
      formatValue: (v) => num(v, 0) + " kWh", centerTop: num(b.total_kwh, 0), centerBottom: "kWh",
    });
  }

  function groupItems(list, tone) {
    // Share = within this group only; bar length is normalised to the largest entry (design spec).
    const total = list.reduce((a, x) => a + x.kwh, 0), top = Math.max(...list.map((x) => x.kwh), 0);
    return list.map((x, i) => ({
      label: x.name, pctText: total > 0 ? num((x.kwh / total) * 100, 0) + "%" : "—", valueText: `${num(x.kwh, 0)} kWh`,
      ratio: top > 0 ? x.kwh / top : 0, tone, color: tone === "sim" ? null : Charts.SERIES[i % Charts.SERIES.length],
    }));
  }
  function renderGroups(target, real, sim, emptyMsg) {
    // Real and simulated data are never mixed into one share calculation.
    if (!real.length && !sim.length) { Charts.empty(target, emptyMsg); return; }
    clear(target);
    if (real.length) { target.append(el("div", { class: "group-title" }, "實際資料"), el("div", {})); Charts.hbars(target.lastChild, groupItems(real, "blue")); }
    if (sim.length) { target.append(el("div", { class: "group-title sim" }, "模擬資料（不計入實際合計）"), el("div", {})); Charts.hbars(target.lastChild, groupItems(sim, "sim")); }
  }

  function renderMeterTable(meters) {
    const box = clear($("#meter-table"));
    if (!meters.length) { Charts.empty(box, "此案場尚無電表"); return; }
    const real = meters.filter((x) => !x.is_demo), sim = meters.filter((x) => x.is_demo);
    const body = el("tbody");
    const section = (list, isSim, title) => {
      if (!list.length) return;
      const total = list.reduce((a, x) => a + x.kwh, 0), top = Math.max(...list.map((x) => x.kwh), 0);
      if (sim.length && real.length) body.append(el("tr", { class: "group-row" + (isSim ? "" : " real") }, el("td", { colspan: 5 }, title)));
      for (const x of list) {
        const mini = el("span", { class: "mini" }, (() => { const i = el("i", { class: isSim ? "sim" : "" }); i.style.width = (top > 0 ? (x.kwh / top) * 100 : 0) + "%"; return i; })());
        const status = isSim ? { text: "模擬資料", tone: "sim" } : x.kwh > 0 ? { text: "有資料", tone: "ok" } : { text: "今日無資料", tone: "mute" };
        body.append(el("tr", {},
          el("td", {}, x.name), el("td", {}, num(x.kwh)),
          el("td", { class: "share" }, mini, total > 0 ? num((x.kwh / total) * 100, 0) + "%" : "—"),
          el("td", {}, pct(x.coverage)),
          el("td", { class: "txt" }, el("span", { class: "pill " + status.tone }, status.text))));
      }
    };
    section(real, false, "實際資料");
    section(sim, true, "模擬資料（不計入實際合計）");
    box.append(el("table", {}, el("thead", {}, el("tr", {}, ["電表", "用電 kWh", "占比", "今日資料覆蓋率", "狀態"].map((x) => el("th", {}, x)))), body));
  }

  async function renderSites(today, gen) {
    // One summary per visible site (bounded); real and simulated totals are separate fields.
    const sites = [...siteSel.options].slice(0, 20).map((o) => ({ id: o.value, name: o.textContent }));
    const res = await Promise.all(sites.map((s) => settle(api(`/sites/${encodeURIComponent(s.id)}/summary?date=${today}`))));
    if (gen !== state.gen) return null;
    const real = [], sim = [];
    res.forEach((r, i) => {
      if (!r.ok) return;
      if (r.value.kwh > 0) real.push({ name: sites[i].name, kwh: r.value.kwh });
      if (r.value.simulated_kwh > 0) sim.push({ name: sites[i].name, kwh: r.value.simulated_kwh });
    });
    renderGroups($("#sites-bars"), real, sim, "今日尚無各案場用電資料");
    return res;
  }

  async function refresh() {
    // Only the latest request may render: a slower response for a previous meter is dropped.
    const gen = ++state.gen;
    const m = selectedMeter(meterSel);
    clear($("#demo-badge"));
    resetKpis();
    for (const id of ["#demand-sub", "#meters-sub", "#tou-sub", "#today-date"]) $(id).textContent = "";
    for (const id of ["#demand-chart", "#tou-chart", "#meters-bars", "#sites-bars", "#daily-chart", "#daily-body", "#alerts", "#usage-bars", "#meter-table"]) clear($(id));
    $("#err").textContent = "";
    state.dem = null; state.meter = m || null;
    if (!m) return;
    if (m.is_demo) $("#demo-badge").append(demoBadge(true));
    const today = taipeiToday(), monthStart = today.slice(0, 8) + "01", month = today.slice(0, 7), year = today.slice(0, 4);
    $("#today-date").textContent = today + "（Asia/Taipei）" + (siteSel.selectedOptions[0] ? "　" + siteSel.selectedOptions[0].textContent : "");
    const mid = encodeURIComponent(m.id);
    // Core calls must succeed; bill / carbon / site summaries degrade to empty states on their own.
    const core = Promise.all([
      api(`/meters/${mid}/daily?start=${today}&end=${today}`),
      api(`/meters/${mid}/demand?date=${today}`),
      api(`/meters/${mid}/daily?start=${addDays(today, -(state.range - 1))}&end=${today}`),
      api(`/meters/${mid}/daily?start=${monthStart}&end=${today}`),
    ]);
    const bill = settle(api(`/meters/${mid}/bill?month=${month}`));
    const carbon = settle(api(`/meters/${mid}/scope2?year=${year}`));
    const sitesDone = renderSites(today, gen);
    try {
      const [dayRes, dem, hist, mtd] = await core;
      if (gen !== state.gen) return;
      const contract = m.contract_regular_kw > 0 ? m.contract_regular_kw : 0;

      setKpi("k-today", [num(dayRes[0].kwh), "kWh"], "資料覆蓋率 " + pct(dayRes[0].coverage));
      // sparklines: only complete days (coverage 100%) are drawn; incomplete days are gaps, never filled.
      const dayLine = (list) => list.map((d) => (d.coverage >= 1 ? d.kwh : null));
      Charts.spark($("#sp-today"), dayLine(hist), Charts.C.blue);
      const mk = mtd.reduce((a, d) => a + d.kwh, 0), mcov = mtd.length ? mtd.reduce((a, d) => a + d.coverage, 0) / mtd.length : 0;
      setKpi("k-month", [num(mk), "kWh"], `${month} 月累計　平均覆蓋率 ${pct(mcov)}`);
      Charts.spark($("#sp-month"), dayLine(mtd), Charts.C.cyan);

      const done = dem.blocks.filter((b) => b.complete);
      const last = done.length ? done[done.length - 1] : null;
      if (last) {
        const r = contract ? last.demand_kw / contract : 0;
        setKpi("k-current", [num(last.demand_kw), "kW"], hhmm(last.start) + " 起 15 分鐘" + (contract ? `　契約 ${num(contract, 0)} kW` : "　未設定契約容量"), null,
          contract ? { text: `${num(r * 100)}% 契約`, tone: r >= 1 ? "bad" : r >= 0.85 ? "warn" : "" } : null);
        Charts.spark($("#sp-current"), dem.blocks.map((b) => (b.complete ? b.demand_kw : null)), Charts.C.blue);
      }
      const pr = contract ? dem.max_demand_kw / contract : 0;
      if (done.length) {
        setKpi("k-peak", [num(dem.max_demand_kw), "kW"], contract ? `契約 ${num(contract, 0)} kW` : "未設定契約容量（無法比較）", pr >= 1 ? "bad" : pr >= 0.85 ? "warn" : null,
          contract ? { text: `${num(pr * 100)}% 契約`, tone: pr >= 1 ? "bad" : pr >= 0.85 ? "warn" : "" } : null);
      }
      $("#incomplete").textContent = `不完整區間 ${dem.incomplete_blocks} / 96（不納入最高需量）`;
      // contract-usage card: only what the API can support (current + today's max; month max per period comes with the bill)
      const usageItems = [];
      if (contract && last) usageItems.push({ label: `目前需量 ${num(last.demand_kw, 0)} kW`, ratio: last.demand_kw / contract, sub: `契約容量 ${num(contract, 0)} kW` });
      if (contract && done.length) usageItems.push({ label: `今日最高 ${num(dem.max_demand_kw, 0)} kW`, ratio: pr });
      state.dem = dem;
      $("#demand-sub").textContent = dem.date;
      drawDemand();

      // daily chart + table
      Charts.bar($("#daily-chart"), {
        unit: "kWh", bars: hist.map((d, i) => ({
          label: d.date.slice(5), value: d.kwh, muted: d.coverage < 1, tick: i % Math.ceil(hist.length / 8) === 0,
          tip: [d.date, `${num(d.kwh)} kWh`, `覆蓋率 ${pct(d.coverage)}` + (d.coverage < 1 ? "（資料不完整）" : "")],
        })),
      });
      const body = clear($("#daily-body"));
      for (const d of [...hist].reverse()) body.append(el("tr", {}, el("td", {}, d.date), el("td", {}, fmt(d.kwh)), el("td", {}, pct(d.coverage))));

      // dependent panels
      const [b, c] = await Promise.all([bill, carbon]);
      if (gen !== state.gen) return;
      const alerts = [];
      if (m.is_demo) alerts.push({ tone: "warn", title: "模擬資料", text: "此電表為模擬（示範）資料，數字不代表真實用電。" });
      if (contract && dem.max_demand_kw > contract) alerts.push({ tone: "bad", title: "需量超過經常契約容量", text: `今日最高需量 ${num(dem.max_demand_kw)} kW，高於經常契約 ${num(contract, 0)} kW（實際超約依各時段契約計算）。` });
      else if (contract && pr >= 0.85) alerts.push({ tone: "warn", title: "需量接近契約容量", text: `今日最高需量為契約的 ${num(pr * 100)}%，超過 85% 預警線。` });
      const missed = dem.blocks.slice(0, taipeiBlockIndex()).filter((x) => !x.complete).length;   // future blocks are not "missing"
      if (missed > 0) alerts.push({ tone: "warn", title: "今日資料不完整", text: `截至目前有 ${missed} 個 15 分鐘區間缺資料，未納入最高需量。` });
      if (b.ok) {
        const bv = b.value;
        setKpi("k-bill", [num(bv.total, 0), "元"], `${bv.month}　覆蓋率 ${pct(bv.coverage)}（本月累計，尚未結算）`, bv.over_contract.amount > 0 ? "warn" : null, bv.over_contract.amount > 0 ? { text: "有超約", tone: "bad" } : null);
        if (bv.pf_adjustment.available && bv.pf_adjustment.average_pf !== null) {
          const pfv = bv.pf_adjustment.average_pf;
          setKpi("k-pf", num(pfv, 2), `調整 ${bv.pf_adjustment.points}%（金額 ${num(bv.pf_adjustment.amount, 0)} 元）`, pfv < 0.8 ? "bad" : pfv < 0.9 ? "warn" : null, { text: pfv < 0.9 ? "偏低" : "正常", tone: pfv < 0.8 ? "bad" : pfv < 0.9 ? "warn" : "ok" });
          if (pfv < 0.9) alerts.push({ tone: "warn", title: "功率因數偏低", text: `本月平均功率因數 ${num(pfv, 2)}，低於 0.90 將產生電費加成。` });
        } else setKpi("k-pf", null, "無 kVARh 資料");
        for (const p of Object.keys(PERIOD)) {
          const cap = Number(m[CONTRACT_KEY[p]]) || 0, v = bv.max_demand_kw_by_period[p];
          if (cap > 0 && v > 0) usageItems.push({ label: `本月最高（${PERIOD[p]}） ${num(v, 0)} kW`, ratio: v / cap, sub: `契約容量 ${num(cap, 0)} kW` });
        }
        if (bv.over_contract.amount > 0) alerts.push({ tone: "bad", title: "本月有超約附加費", text: `超約附加費 ${num(bv.over_contract.amount, 0)} 元（${bv.over_contract.items.length} 個時段項目）。` });
        if (bv.coverage < 0.95) alerts.push({ tone: "warn", title: "本月資料覆蓋率偏低", text: `覆蓋率 ${pct(bv.coverage)}，缺資料時段未估算，電費可能偏低。` });
        for (const w of bv.warnings) if (!/覆蓋率/.test(w)) alerts.push({ tone: "warn", title: "電費警告", text: w });
      } else {
        setKpi("k-bill", null, "無法試算：" + b.error.message);
        setKpi("k-pf", null, "無資料");
      }
      Charts.usage($("#usage-bars"), usageItems, contract ? "尚無需量資料" : "未設定契約容量，無法計算使用率");
      renderTou(b);
      if (c.ok) {
        const cv = c.value;
        setKpi("k-carbon", [num(cv.scope2_tco2e, 3), "tCO2e"], `${cv.year} 年　${num(cv.kwh, 0)} kWh　${cv.factor_kg_per_kwh} kg/kWh` + (cv.provisional ? "　暫用係數" : ""));
        if (cv.provisional) alerts.push({ tone: "warn", title: "碳排係數為暫用值", text: "尚未公告該年度係數，結果僅供參考。" });
      } else setKpi("k-carbon", null, "無法計算：" + c.error.message);
      alertsList(alerts);

      // this-site meter breakdown (today)
      await sitesDone;
      if (gen !== state.gen) return;
      const sum = await settle(api(`/sites/${encodeURIComponent(m.site_id)}/summary?date=${today}`));
      if (gen !== state.gen) return;
      if (sum.ok) {
        const real = sum.value.meters.filter((x) => !x.is_demo && x.kwh > 0), sim = sum.value.meters.filter((x) => x.is_demo && x.kwh > 0);
        $("#meters-sub").textContent = sum.value.max_simultaneous_demand_kw > 0 ? `同時最高需量 ${num(sum.value.max_simultaneous_demand_kw)} kW` : "";
        renderGroups($("#meters-bars"), real, sim, "今日尚無電表用電資料");
        renderMeterTable(sum.value.meters);
      } else { Charts.empty($("#meters-bars"), "無法取得：" + sum.error.message); Charts.empty($("#meter-table"), "無法取得：" + sum.error.message); }
    } catch (e) { if (gen === state.gen) { $("#err").textContent = e.message; alertsList([{ tone: "bad", title: "資料載入失敗", text: e.message }]); } }
  }

  for (const b of $("#days").querySelectorAll("button")) {
    b.addEventListener("click", () => {
      state.range = Number(b.dataset.days);
      for (const o of $("#days").querySelectorAll("button")) o.setAttribute("aria-pressed", String(o === b));
      refresh();
    });
  }
  for (const b of $("#res").querySelectorAll("button")) {
    b.addEventListener("click", () => {
      state.res = Number(b.dataset.res);
      for (const o of $("#res").querySelectorAll("button")) o.setAttribute("aria-pressed", String(o === b));
      drawDemand();
    });
  }
  try { await fillMeterPicker(siteSel, meterSel, refresh); } catch (e) { $("#err").textContent = e.message; }
}

async function billPage() {
  if (!requireLogin()) return;
  showWho();
  const siteSel = $("#site"), meterSel = $("#meter");
  const now = taipeiToday();
  $("#month").value = now.slice(0, 7);
  $("#year").value = now.slice(0, 4);
  let gen = 0;
  async function run() {
    // One generation per run(): all panels render only if this is still the latest selection.
    const mine = ++gen;
    const m = selectedMeter(meterSel);
    clear($("#bill")); clear($("#carbon")); clear($("#bill-kpis")); clear($("#demo-badge")); $("#err").textContent = "";
    if (!m) return;
    if (m.is_demo) $("#demo-badge").append(demoBadge(true));
    const month = $("#month").value, year = $("#year").value;
    const current = () => mine === gen;
    const slotB = el("div", { class: "kpis-slot" }), slotC = el("div", { class: "kpis-slot" });
    $("#bill-kpis").append(slotB, slotC);
    const bill = (async () => {
      try {
        const b = await api(`/meters/${m.id}/bill?month=${encodeURIComponent(month)}`);
        if (current()) renderBill(b, m, slotB);
      } catch (e) { if (current()) $("#bill").append(el("section", { class: "card" }, el("p", { class: "err" }, "電費：" + e.message))); }
    })();
    const carbon = (async () => {
      try {
        const c = await api(`/meters/${m.id}/scope2?year=${encodeURIComponent(year)}`);
        if (current()) await renderCarbon(c, m, slotC, current);
      } catch (e) { if (current()) $("#carbon").append(el("section", { class: "card" }, el("p", { class: "err" }, "碳排：" + e.message))); }
    })();
    await Promise.all([bill, carbon]);
  }
  $("#run").addEventListener("click", run);
  try { await fillMeterPicker(siteSel, meterSel, run); } catch (e) { $("#err").textContent = e.message; }
}

function card(title, body, sub) {
  return el("section", { class: "card" }, el("div", { class: "card-head" }, el("h2", {}, title), sub ? el("span", { class: "sub" }, sub) : null), body);
}

function renderBill(b, meter, kpiSlot) {
  const t = clear($("#bill"));
  const coefNote = b.coefficient.defaulted ? "（預設 1.0，待確認）" : "";
  if (kpiSlot) kpiSlot.append(
    kpiCard("本月電費合計（含 5% 營業稅）", fmt(b.total, 0), "元", `${b.month}　覆蓋率 ${pct(b.coverage)}`),
    kpiCard("基本電費", fmt(b.basic_charge, 0), "元", "未乘行業別係數"),
    kpiCard("流動電費", fmt(b.energy_charge, 0), "元", `${fmt(b.total_kwh, 0)} kWh`),
    kpiCard("功率因數", b.pf_adjustment.available ? fmt(b.pf_adjustment.average_pf, 2) : null, "", b.pf_adjustment.available ? `調整 ${b.pf_adjustment.points}%（${fmt(b.pf_adjustment.amount, 0)} 元）` : "無 kVARh 資料"),
    kpiCard("超約附加費", fmt(b.over_contract.amount, 0), "元", b.over_contract.items.length ? `${b.over_contract.items.length} 個項目` : "無超約", b.over_contract.amount > 0 ? "bad" : "ok"),
  );

  // --- composition + period charts ---
  const compBox = el("div", { class: "chart-box" }), kwhBox = el("div", { class: "chart-box" }), demBox = el("div", { class: "chart-box" });
  const grid = el("div", { class: "grid-3" },
    card("電費組成", compBox, b.coefficient.value !== 1 ? "未乘行業別係數" : ""),
    card("各時段用電量占比", kwhBox, "kWh"),
    card("各時段最高需量 vs 契約", demBox, "kW"));
  t.append(grid);
  const comp = [
    { label: "流動電費（用電）", value: b.energy_charge, color: "#3b82f6" },
    { label: "基本電費（契約容量）", value: b.basic_charge, color: "#22d3ee" },
    { label: "超約附加費", value: b.over_contract.amount, color: "#f87171" },
    { label: "功率因數加成", value: Math.max(b.pf_adjustment.amount, 0), color: "#fbbf24" },
  ].filter((x) => x.value > 0);
  Charts.donut(compBox, { slices: comp, formatValue: (v) => fmt(v, 0) + " 元", centerTop: fmt(b.total, 0), centerBottom: "元（含稅）" });
  Charts.donut(kwhBox, {
    slices: Object.keys(PERIOD).filter((p) => b.kwh_by_period[p] > 0).map((p) => ({ label: PERIOD[p], value: b.kwh_by_period[p], color: PERIOD_COLOR[p] })),
    formatValue: (v) => fmt(v, 0) + " kWh", centerTop: fmt(b.total_kwh, 0), centerBottom: "kWh",
  });
  const dem = Object.keys(PERIOD).filter((p) => b.max_demand_kw_by_period[p] > 0).map((p) => {
    const cap = Number(meter[CONTRACT_KEY[p]]) || 0, v = b.max_demand_kw_by_period[p], r = cap > 0 ? v / cap : 0;
    return { label: PERIOD[p] + " " + `${fmt(v)} kW`, sub: cap > 0 ? `契約容量 ${fmt(cap, 0)} kW` : "未設契約容量（無法計算使用率）",
      ratio: cap > 0 ? r : 0 };
  });
  Charts.usage(demBox, dem, "本月尚無需量資料");

  // --- detailed table ---
  const rows = [
    ["基本電費", b.basic_charge], ["流動電費", b.energy_charge],
    ["行業別調整係數" + coefNote, b.coefficient.value, true],
    ["功率因數調整" + (b.pf_adjustment.available ? `（${b.pf_adjustment.points}%）` : "（無資料）"), b.pf_adjustment.amount],
    ["超約附加費", b.over_contract.amount],
  ];
  const tbl = el("table", {}, el("tbody", {}, rows.map(([k, v, raw]) => el("tr", {}, el("td", {}, k), el("td", {}, raw ? String(v) : fmt(v, 2))))));
  tbl.append(el("tfoot", {}, el("tr", {}, el("th", {}, "合計（新台幣，含 5% 營業稅）"), el("th", {}, fmt(b.total, 2)))));
  const per = el("table", {}, el("thead", {}, el("tr", {}, el("th", {}, "時段"), el("th", {}, "度數 kWh"), el("th", {}, "占比"), el("th", {}, "最高需量 kW"))),
    el("tbody", {}, Object.keys(PERIOD).filter((p) => b.kwh_by_period[p] || b.max_demand_kw_by_period[p]).map((p) =>
      el("tr", {}, el("td", {}, PERIOD[p]), el("td", {}, fmt(b.kwh_by_period[p])),
        el("td", {}, b.total_kwh > 0 ? pct(b.kwh_by_period[p] / b.total_kwh) : "—"), el("td", {}, fmt(b.max_demand_kw_by_period[p]))))));
  const meta = el("p", { class: "muted" }, `電價版本：${b.tariff_versions.join("、")}　${b.voltage === "high" ? "高壓" : "特高壓"}／${b.scheme === "two_stage" ? "二段式" : "三段式"}　資料覆蓋率 ${pct(b.coverage)}`);
  const detail = el("div", { class: "table-wrap" }, tbl);
  t.append(el("section", { class: "card" }, el("div", { class: "card-head" }, el("h2", {}, `電費試算 ${b.month}`, demoBadge(meter.is_demo))), meta, detail));
  t.append(el("section", { class: "card" }, el("div", { class: "card-head" }, el("h2", {}, "各時段")), el("div", { class: "table-wrap" }, per)));

  if (b.over_contract.items.length) {
    const ov = el("table", {}, el("thead", {}, el("tr", {}, ["時段", "最高需量 kW", "累計契約 kW", "超約 kW", "金額"].map((x) => el("th", {}, x)))),
      el("tbody", {}, b.over_contract.items.map((i) => el("tr", {}, el("td", {}, PERIOD[i.period] || i.period), el("td", {}, fmt(i.max_demand_kw)),
        el("td", {}, fmt(i.cumulative_contract_kw)), el("td", {}, fmt(i.excess_kw)), el("td", {}, fmt(i.amount, 2))))));
    t.append(card("超約明細", el("div", { class: "table-wrap" }, ov)));
  }
  const bw = notes(b.warnings, "warn"), ba = notes(b.assumptions);
  if (bw) t.append(card("警告 / TODO", bw));
  if (ba) t.append(card("假設與待核實", ba));
}

async function renderCarbon(c, meter, kpiSlot, current = () => true) {
  const t = clear($("#carbon"));
  if (kpiSlot) kpiSlot.append(kpiCard(`${c.year} 年範疇二排碳`, fmt(c.scope2_tco2e, 3), "tCO2e", `用電 ${fmt(c.kwh, 0)} kWh　覆蓋率 ${pct(c.coverage)}`));
  const cat = c.customer_category === "industrial" ? "產業" : "民生";
  const head = el("div", {},
    el("div", { class: "kpi" }, el("div", { class: "k-label" }, `範疇二排碳 ${c.year}`, demoBadge(c.is_demo)), el("div", { class: "k-value" }, fmt(c.scope2_tco2e, 3), el("small", {}, "tCO2e"))),
    el("p", { class: "muted" }, `用電 ${fmt(c.kwh)} kWh　資料覆蓋率 ${pct(c.coverage)}　係數 ${c.factor_kg_per_kwh} kgCO2e/kWh（${c.factor_year} 年度，${cat}）` + (c.provisional ? "　⚠ 暫用係數（provisional）" : "")));
  const chartBox = el("div", { class: "chart-box" });
  const w = notes(c.warnings, "warn");
  t.append(el("div", { class: "grid-main" },
    card("範疇二排碳", head),
    card(`${c.year} 年逐月排碳趨勢`, chartBox, "tCO2e（依年度係數換算）")));
  if (w) t.append(card("碳排警告", w));
  if (!meter) return;   // summary only (no meter context => no monthly trend)
  // Monthly trend = monthly kWh from the daily endpoint x the factor the API returned for this year.
  Charts.empty(chartBox, "載入中…");
  try {
    const daily = await api(`/meters/${meter.id}/daily?start=${c.year}-01-01&end=${c.year}-12-31`);
    if (!current()) return;
    const months = Array.from({ length: 12 }, () => ({ kwh: 0, cov: 0, n: 0 }));
    for (const d of daily) { const mm = months[Number(d.date.slice(5, 7)) - 1]; mm.kwh += d.kwh; mm.cov += d.coverage; mm.n += 1; }
    Charts.bar(chartBox, {
      unit: "tCO2e", color: "#34d399",
      bars: months.map((mm, i) => {
        const cov = mm.n ? mm.cov / mm.n : 0, tco2e = (mm.kwh * c.factor_kg_per_kwh) / 1000;
        return { label: `${i + 1}月`, value: tco2e, muted: cov < 1, tick: true,
          tip: [`${c.year}-${String(i + 1).padStart(2, "0")}`, `${fmt(tco2e, 3)} tCO2e`, `${fmt(mm.kwh, 0)} kWh`, `覆蓋率 ${pct(cov)}` + (cov < 1 ? "（資料不完整，灰色）" : "")] };
      }),
    });
  } catch (e) { if (current()) Charts.empty(chartBox, "無法取得逐月資料：" + e.message); }
}

document.addEventListener("DOMContentLoaded", () => {
  const page = document.body.dataset.page;
  if (page === "login") loginPage();
  else if (page === "dashboard") dashboardPage();
  else if (page === "bill") billPage();
});

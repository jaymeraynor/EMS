"use strict";
/* EMS charts — small dependency-free SVG/DOM chart helpers.
 * Rules: all text goes in through textContent / setAttribute (never innerHTML); no inline <style>;
 * the only dynamic geometry on HTML elements is set through the CSSOM (el.style.x = ...), which
 * the CSP (style-src 'self') permits. Charts re-render when their container is resized. */

const Charts = (() => {
  const NS = "http://www.w3.org/2000/svg";
  const C = {
    blue: "#3b82f6", cyan: "#22d3ee", indigo: "#818cf8", green: "#34d399", amber: "#fbbf24",
    red: "#f87171", violet: "#a78bfa", grid: "#1e2d4d", axis: "#8496b6", text: "#eaf0fa", sim: "#f59e0b", gray: "#8496b6",
  };
  const num = (n, d = 1) => Number(n).toLocaleString("zh-TW", { minimumFractionDigits: d, maximumFractionDigits: d });

  function svg(tag, attrs, text) {
    const n = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs || {})) n.setAttribute(k, String(v));
    if (text !== undefined) n.textContent = text;
    return n;
  }
  function h(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  }
  const clear = (n) => { while (n.firstChild) n.removeChild(n.firstChild); return n; };

  // ----- tooltip (one shared element) -----
  let tipEl = null;
  function tip() {
    if (!tipEl) { tipEl = h("div", "chart-tip"); tipEl.setAttribute("role", "tooltip"); tipEl.hidden = true; document.body.append(tipEl); }
    return tipEl;
  }
  function showTip(ev, lines) {
    const t = tip();
    clear(t);
    lines.forEach((l, i) => t.append(h("div", i === 0 ? "tip-head" : "tip-line", l)));
    t.hidden = false;
    const pad = 12, w = t.offsetWidth, hh = t.offsetHeight;
    let x = ev.clientX + pad, y = ev.clientY + pad;
    if (x + w > window.innerWidth - 4) x = ev.clientX - w - pad;
    if (y + hh > window.innerHeight - 4) y = ev.clientY - hh - pad;
    t.style.left = Math.max(4, x) + "px";
    t.style.top = Math.max(4, y) + "px";
  }
  const hideTip = () => { if (tipEl) tipEl.hidden = true; };

  /** Render `draw(width)` into target now and again whenever the container width changes. */
  function mount(target, draw) {
    clear(target);
    if (target._ro) { target._ro.disconnect(); target._ro = null; }
    let last = 0;
    const render = () => {
      const w = Math.max(240, Math.floor(target.clientWidth));
      if (w === last) return;
      last = w; hideTip();
      clear(target).append(draw(w));
    };
    render();
    if (window.ResizeObserver) { target._ro = new ResizeObserver(render); target._ro.observe(target); }
  }

  function empty(target, message) {
    if (target._ro) { target._ro.disconnect(); target._ro = null; }
    clear(target).append(h("div", "empty", message));
  }

  function niceMax(v) {
    if (!(v > 0)) return 1;
    const p = Math.pow(10, Math.floor(Math.log10(v)));
    for (const m of [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) if (m * p >= v) return m * p;
    return 10 * p;
  }

  function frame(w, height, yMax, unit, left = 46) {
    const pad = { l: left, r: 12, t: 16, b: 26 };
    const s = svg("svg", { class: "chart", viewBox: `0 0 ${w} ${height}`, width: w, height, role: "img" });
    const iw = w - pad.l - pad.r, ih = height - pad.t - pad.b;
    const y = (v) => pad.t + ih - (ih * Math.min(Math.max(v, 0), yMax)) / yMax;
    for (let i = 0; i <= 4; i++) {
      const gy = pad.t + ih - (ih * i) / 4;
      s.append(svg("line", { x1: pad.l, x2: w - pad.r, y1: gy, y2: gy, stroke: C.grid, "stroke-width": 1 }));
      s.append(svg("text", { x: pad.l - 6, y: gy + 4, "text-anchor": "end", "font-size": 12, fill: C.axis }, num((yMax * i) / 4, yMax < 10 ? 1 : 0)));
    }
    if (unit) s.append(svg("text", { x: pad.l, y: 10, "font-size": 12, fill: C.axis }, unit));
    return { s, pad, iw, ih, y };
  }

  function thresholdLine(f, w, threshold, yMax) {
    if (!threshold || !(threshold.value > 0)) return;
    const y = f.y(threshold.value);
    // area above the contract line: faint red
    if (y > f.pad.t) f.s.append(svg("rect", { x: f.pad.l, y: f.pad.t, width: f.iw, height: y - f.pad.t, fill: C.red, opacity: 0.07 }));
    f.s.append(svg("line", { x1: f.pad.l, x2: w - f.pad.r, y1: y, y2: y, stroke: C.amber, "stroke-width": 1.6, "stroke-dasharray": "6 4" }));
    f.s.append(svg("text", { x: f.pad.l + 6, y: Math.max(y - 5, f.pad.t + 10), "text-anchor": "start", "font-size": 12, "font-weight": 600, fill: C.amber },
      threshold.text || `${threshold.label} ${num(threshold.value, 0)}`));
  }

  /** Line + area. points: [{label, y (number|null = no data), tip: [lines], tick (bool)}] */
  function line(target, { points, unit, threshold, height = 260, color = C.blue, area = true, minMax = 0, peakText = null }) {
    if (!points.some((p) => p.y !== null && p.y !== undefined)) return empty(target, "尚無資料");
    mount(target, (w) => {
      const vals = points.map((p) => p.y).filter((v) => v !== null && v !== undefined);
      const yMax = niceMax(Math.max(minMax, ...vals, threshold && threshold.value > 0 ? threshold.value : 0) * 1.08);
      const f = frame(w, height, yMax, unit);
      const n = points.length;
      const x = (i) => f.pad.l + (n === 1 ? f.iw / 2 : (f.iw * i) / (n - 1));
      // x ticks (thin them out so labels never overlap)
      const ticks = points.map((p, i) => [p, i]).filter(([p]) => p.tick);
      const every = Math.max(1, Math.ceil(ticks.length / Math.max(2, Math.floor(f.iw / 56))));
      ticks.forEach(([p, i], k) => { if (k % every === 0) f.s.append(svg("text", { x: x(i), y: height - 8, "text-anchor": "middle", "font-size": 12, fill: C.axis }, p.label)); });
      // continuous segments (gaps where y is null)
      const segs = []; let cur = [];
      points.forEach((p, i) => {
        if (p.y === null || p.y === undefined) { if (cur.length) segs.push(cur); cur = []; } else cur.push(i);
      });
      if (cur.length) segs.push(cur);
      const defsId = "g" + Math.random().toString(36).slice(2, 8);
      const defs = svg("defs");
      const grad = svg("linearGradient", { id: defsId, x1: 0, y1: 0, x2: 0, y2: 1 });
      grad.append(svg("stop", { offset: "0%", "stop-color": color, "stop-opacity": 0.45 }));
      grad.append(svg("stop", { offset: "100%", "stop-color": color, "stop-opacity": 0.02 }));
      defs.append(grad); f.s.append(defs);
      const base = f.pad.t + f.ih;
      for (const seg of segs) {
        const d = seg.map((i, k) => `${k ? "L" : "M"}${x(i).toFixed(1)},${f.y(points[i].y).toFixed(1)}`).join("");
        if (area && seg.length > 1) f.s.append(svg("path", { d: `${d}L${x(seg[seg.length - 1]).toFixed(1)},${base}L${x(seg[0]).toFixed(1)},${base}Z`, fill: `url(#${defsId})` }));
        if (seg.length > 1) f.s.append(svg("path", { d, fill: "none", stroke: color, "stroke-width": 2.2, "stroke-linejoin": "round" }));
        else f.s.append(svg("circle", { cx: x(seg[0]), cy: f.y(points[seg[0]].y), r: 3, fill: color }));
      }
      thresholdLine(f, w, threshold, yMax);
      // peak annotation: hollow cyan ring + label on the highest drawn point
      if (peakText) {
        let pi = -1;
        points.forEach((p, i) => { if (p.y !== null && p.y !== undefined && (pi < 0 || p.y > points[pi].y)) pi = i; });
        if (pi >= 0) {
          const px = x(pi), py = f.y(points[pi].y), txt = peakText(points[pi]);
          f.s.append(svg("circle", { cx: px, cy: py, r: 4.5, fill: C.bg || "#0a1120", stroke: C.cyan, "stroke-width": 2 }));
          const half = txt.length * 6.5 + 4;
          const tx = Math.min(w - f.pad.r - half, Math.max(f.pad.l + half, px));
          f.s.append(svg("text", { x: tx, y: Math.max(py - 11, f.pad.t + 22), "text-anchor": "middle", "font-size": 12, "font-weight": 600, fill: C.cyan }, txt));
        }
      }
      // hover layer
      const cross = svg("line", { y1: f.pad.t, y2: base, stroke: C.axis, "stroke-width": 1, "stroke-dasharray": "3 3", visibility: "hidden" });
      const dot = svg("circle", { r: 4.5, fill: color, stroke: "#0a1120", "stroke-width": 2, visibility: "hidden" });
      f.s.append(cross, dot);
      const hit = svg("rect", { x: f.pad.l, y: f.pad.t, width: f.iw, height: f.ih, fill: "transparent" });
      const move = (ev) => {
        const r = f.s.getBoundingClientRect();
        const px = ((ev.clientX - r.left) / r.width) * w;
        let i = n === 1 ? 0 : Math.round(((px - f.pad.l) / f.iw) * (n - 1));
        i = Math.min(n - 1, Math.max(0, i));
        const p = points[i];
        cross.setAttribute("x1", x(i)); cross.setAttribute("x2", x(i)); cross.setAttribute("visibility", "visible");
        if (p.y !== null && p.y !== undefined) { dot.setAttribute("cx", x(i)); dot.setAttribute("cy", f.y(p.y)); dot.setAttribute("visibility", "visible"); }
        else dot.setAttribute("visibility", "hidden");
        showTip(ev, p.tip || [p.label, p.y === null ? "無資料" : num(p.y)]);
      };
      const leave = () => { cross.setAttribute("visibility", "hidden"); dot.setAttribute("visibility", "hidden"); hideTip(); };
      hit.addEventListener("pointermove", move); hit.addEventListener("pointerdown", move);
      hit.addEventListener("pointerleave", leave);
      f.s.append(hit);
      return f.s;
    });
  }

  /** Vertical bars. bars: [{label, value, muted, tip:[lines], tick}] */
  function bar(target, { bars, unit, threshold, height = 240, color = C.blue }) {
    if (!bars.some((b) => b.value > 0)) return empty(target, "尚無資料");
    mount(target, (w) => {
      const yMax = niceMax(Math.max(...bars.map((b) => b.value), threshold && threshold.value > 0 ? threshold.value : 0) * 1.08);
      const f = frame(w, height, yMax, unit);
      const n = bars.length, slot = f.iw / n, bw = Math.max(2, Math.min(slot - 2, 40));
      const every = Math.max(1, Math.ceil(n / Math.max(2, Math.floor(f.iw / 52))));
      bars.forEach((b, i) => {
        const cx = f.pad.l + slot * i + slot / 2, y = f.y(b.value), base = f.pad.t + f.ih;
        const r = svg("rect", { x: cx - bw / 2, y, width: bw, height: Math.max(0, base - y), rx: Math.min(3, bw / 2),
          fill: b.muted ? "#3d4f70" : (b.color || color), opacity: b.muted ? 0.8 : 1, class: "bar" });
        const tipLines = b.tip || [b.label, num(b.value)];
        r.addEventListener("pointermove", (ev) => showTip(ev, tipLines));
        r.addEventListener("pointerdown", (ev) => showTip(ev, tipLines));
        r.addEventListener("pointerleave", hideTip);
        f.s.append(r);
        if (b.tick && i % every === 0) f.s.append(svg("text", { x: cx, y: height - 8, "text-anchor": "middle", "font-size": 12, fill: C.axis }, b.label));
      });
      thresholdLine(f, w, threshold, yMax);
      return f.s;
    });
  }

  /** Donut with legend (stroke-dasharray ring, circumference 100 => values are percentages). slices: [{label, value, color}] */
  function donut(target, { slices, centerTop, centerBottom, formatValue = (v) => num(v) }) {
    const total = slices.reduce((a, s) => a + s.value, 0);
    if (!(total > 0)) return empty(target, "尚無資料");
    clear(target);
    if (target._ro) { target._ro.disconnect(); target._ro = null; }
    const live = slices.filter((x) => x.value > 0);
    const s = svg("svg", { class: "donut", viewBox: "0 0 42 42", width: 176, height: 176, role: "img",
      "aria-label": "占比環圈圖：" + live.map((x) => `${x.label} ${num((x.value / total) * 100, 1)}%`).join("、") });
    const R = 15.9155;
    s.append(svg("circle", { cx: 21, cy: 21, r: R, fill: "none", stroke: "#0a1326", "stroke-width": 3.6 }));
    let acc = 0;
    live.forEach((sl) => {
      const pctv = (sl.value / total) * 100;
      const len = live.length > 1 ? Math.max(pctv - 0.8, 0.2) : 100;
      const node = svg("circle", { cx: 21, cy: 21, r: R, fill: "none", stroke: sl.color, "stroke-width": 3.6,
        "stroke-dasharray": `${len.toFixed(2)} ${(100 - len).toFixed(2)}`, "stroke-dashoffset": (25 - acc + (live.length > 1 ? -0.4 : 0)).toFixed(2), class: "slice" });
      acc += pctv;
      const lines = [sl.label, `${formatValue(sl.value)}（${num(pctv, 1)}%）`];
      node.addEventListener("pointermove", (ev) => showTip(ev, lines));
      node.addEventListener("pointerdown", (ev) => showTip(ev, lines));
      node.addEventListener("pointerleave", hideTip);
      s.append(node);
    });
    if (centerTop) {
      const fs = centerTop.length > 8 ? 3.9 : centerTop.length > 6 ? 4.8 : 6;
      s.append(svg("text", { x: 21, y: 21.6, "text-anchor": "middle", "font-size": fs, "font-weight": 700, "font-family": "JetBrains Mono, Consolas, monospace", fill: C.text }, centerTop));
    }
    if (centerBottom) s.append(svg("text", { x: 21, y: 26.6, "text-anchor": "middle", "font-size": 2.9, fill: C.axis }, centerBottom));
    const wrap = h("div", "donut-wrap");
    const legend = h("ul", "legend");
    for (const sl of slices) {
      const li = h("li");
      const dot = h("span", "dot"); dot.style.background = sl.color;
      li.append(dot, h("span", "lg-name", sl.label), h("span", "lg-pct", num((sl.value / total) * 100, 0) + "%"), h("span", "lg-val", formatValue(sl.value)));
      legend.append(li);
    }
    wrap.append(s, legend);
    target.append(wrap);
  }

  const SERIES = [C.blue, C.cyan, C.indigo, C.green, C.amber, C.gray];

  /** Horizontal bars (DOM). items: [{label, valueText, pctText, ratio 0..1, tone, color, sub, badge}] */
  function hbars(target, items, emptyMsg = "尚無資料") {
    clear(target);
    if (target._ro) { target._ro.disconnect(); target._ro = null; }
    if (!items.length) return empty(target, emptyMsg);
    const list = h("ul", "hbars");
    for (const it of items) {
      const li = h("li");
      const head = h("div", "hb-head");
      const name = h("span", "hb-name", it.label);
      if (it.badge) name.append(" ", h("span", "badge", it.badge));
      const val = h("span", "hb-val");
      if (it.pctText) val.append(h("b", "hb-pct", it.pctText));
      val.append(it.valueText);
      head.append(name, val);
      const track = h("div", "track");
      const fill = h("div", "fill tone-" + (it.tone || "blue"));
      fill.style.width = Math.max(0, Math.min(1, it.ratio || 0)) * 100 + "%";
      if (it.color) fill.style.background = it.color;
      track.append(fill);
      li.append(head, track);
      if (it.sub) li.append(h("div", "hb-sub", it.sub));
      list.append(li);
    }
    target.append(list);
  }

  /** Contract-usage bars with an 85% warning marker. items: [{label, valueText, ratio (may exceed 1), sub}] */
  function usage(target, items, emptyMsg = "尚無資料") {
    clear(target);
    if (target._ro) { target._ro.disconnect(); target._ro = null; }
    if (!items.length) return empty(target, emptyMsg);
    const list = h("ul", "hbars usage");
    for (const it of items) {
      const r = it.ratio || 0, tone = r >= 1 ? "bad" : r >= 0.85 ? "warn" : "blue";
      const li = h("li");
      const head = h("div", "hb-head");
      const pc = h("span", "hb-pct" + (r >= 1 ? " bad" : r >= 0.85 ? " warn" : ""), num(r * 100, 1) + "%");
      head.append(h("span", "hb-name", it.label), pc);
      const track = h("div", "track");
      const fill = h("div", "fill tone-" + tone);
      fill.style.width = Math.max(0, Math.min(1, r)) * 100 + "%";
      const mark = h("span", "mark"); mark.style.left = "85%";
      track.append(fill, mark);
      li.append(head, track);
      if (it.sub) li.append(h("div", "hb-sub", it.sub));
      list.append(li);
    }
    const note = h("div", "legend-note"); note.append(h("i"), "85% 預警線");
    target.append(list, note);
  }

  /** Tiny sparkline. values: numbers or null (null = gap, never interpolated). Draws nothing if < 2 points. */
  function spark(target, values, color = C.blue) {
    clear(target);
    const idx = values.map((v, i) => [v, i]).filter(([v]) => v !== null && v !== undefined);
    if (idx.length < 2) return;
    const lo = Math.min(...idx.map(([v]) => v)), hi = Math.max(...idx.map(([v]) => v)), n = values.length;
    const X = (i) => (n === 1 ? 0 : (120 * i) / (n - 1)), Y = (v) => (hi === lo ? 17 : 31 - ((v - lo) / (hi - lo)) * 26);
    const s = svg("svg", { viewBox: "0 0 120 34", preserveAspectRatio: "none", role: "img", "aria-label": "近期趨勢" });
    let d = "", prev = -2;
    for (const [v, i] of idx) { d += `${i === prev + 1 ? "L" : "M"}${X(i).toFixed(1)},${Y(v).toFixed(1)}`; prev = i; }
    s.append(svg("path", { d, fill: "none", stroke: color, "stroke-width": 1.8, "vector-effect": "non-scaling-stroke", "stroke-linejoin": "round" }));
    target.append(s);
  }

  return { C, num, line, bar, donut, hbars, usage, spark, empty, SERIES };
})();

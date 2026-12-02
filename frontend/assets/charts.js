"use strict";
/* EMS charts — small dependency-free SVG/DOM chart helpers.
 * Rules: all text goes in through textContent / setAttribute (never innerHTML); no inline <style>;
 * the only dynamic geometry on HTML elements is set through the CSSOM (el.style.x = ...), which
 * the CSP (style-src 'self') permits. Charts re-render when their container is resized. */

const Charts = (() => {
  const NS = "http://www.w3.org/2000/svg";
  const C = {
    blue: "#38bdf8", cyan: "#22d3ee", indigo: "#818cf8", green: "#34d399", amber: "#fbbf24",
    red: "#f87171", violet: "#a78bfa", grid: "#24344d", axis: "#8fa3bf", text: "#e2e8f0", sim: "#f59e0b",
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
      s.append(svg("text", { x: pad.l - 6, y: gy + 4, "text-anchor": "end", "font-size": 11, fill: C.axis }, num((yMax * i) / 4, yMax < 10 ? 1 : 0)));
    }
    if (unit) s.append(svg("text", { x: pad.l, y: 10, "font-size": 11, fill: C.axis }, unit));
    return { s, pad, iw, ih, y };
  }

  function thresholdLine(f, w, threshold, yMax) {
    if (!threshold || !(threshold.value > 0)) return;
    const y = f.y(threshold.value);
    f.s.append(svg("line", { x1: f.pad.l, x2: w - f.pad.r, y1: y, y2: y, stroke: C.red, "stroke-width": 1.5, "stroke-dasharray": "6 4" }));
    f.s.append(svg("text", { x: w - f.pad.r - 2, y: Math.max(y - 4, 20), "text-anchor": "end", "font-size": 11, fill: C.red },
      `${threshold.label} ${num(threshold.value, 0)}`));
  }

  /** Line + area. points: [{label, y (number|null = no data), tip: [lines], tick (bool)}] */
  function line(target, { points, unit, threshold, height = 260, color = C.blue, area = true, minMax = 0 }) {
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
      ticks.forEach(([p, i], k) => { if (k % every === 0) f.s.append(svg("text", { x: x(i), y: height - 8, "text-anchor": "middle", "font-size": 11, fill: C.axis }, p.label)); });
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
        if (seg.length > 1) f.s.append(svg("path", { d, fill: "none", stroke: color, "stroke-width": 2, "stroke-linejoin": "round" }));
        else f.s.append(svg("circle", { cx: x(seg[0]), cy: f.y(points[seg[0]].y), r: 3, fill: color }));
      }
      thresholdLine(f, w, threshold, yMax);
      // hover layer
      const cross = svg("line", { y1: f.pad.t, y2: base, stroke: C.axis, "stroke-width": 1, "stroke-dasharray": "3 3", visibility: "hidden" });
      const dot = svg("circle", { r: 4.5, fill: color, stroke: "#0b1220", "stroke-width": 2, visibility: "hidden" });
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
          fill: b.muted ? "#475569" : (b.color || color), opacity: b.muted ? 0.8 : 1, class: "bar" });
        const tipLines = b.tip || [b.label, num(b.value)];
        r.addEventListener("pointermove", (ev) => showTip(ev, tipLines));
        r.addEventListener("pointerdown", (ev) => showTip(ev, tipLines));
        r.addEventListener("pointerleave", hideTip);
        f.s.append(r);
        if (b.tick && i % every === 0) f.s.append(svg("text", { x: cx, y: height - 8, "text-anchor": "middle", "font-size": 11, fill: C.axis }, b.label));
      });
      thresholdLine(f, w, threshold, yMax);
      return f.s;
    });
  }

  /** Donut with legend. slices: [{label, value, color}] ; formatValue(v) -> string */
  function donut(target, { slices, centerTop, centerBottom, formatValue = (v) => num(v) }) {
    const total = slices.reduce((a, s) => a + s.value, 0);
    if (!(total > 0)) return empty(target, "尚無資料");
    clear(target);
    if (target._ro) { target._ro.disconnect(); target._ro = null; }
    const size = 190, cx = size / 2, cy = size / 2, r = 70, sw = 26;
    const s = svg("svg", { class: "donut", viewBox: `0 0 ${size} ${size}`, width: size, height: size, role: "img" });
    const live = slices.filter((x) => x.value > 0);
    const polar = (a) => [cx + r * Math.cos(a - Math.PI / 2), cy + r * Math.sin(a - Math.PI / 2)];
    let acc = 0;
    live.forEach((sl) => {
      const frac = sl.value / total, a0 = acc * 2 * Math.PI, a1 = (acc + frac) * 2 * Math.PI;
      acc += frac;
      let node;
      if (frac > 0.9999) node = svg("circle", { cx, cy, r, fill: "none", stroke: sl.color, "stroke-width": sw });
      else {
        const [x0, y0] = polar(a0), [x1, y1] = polar(a1);
        node = svg("path", { d: `M${x0.toFixed(2)},${y0.toFixed(2)}A${r},${r} 0 ${frac > 0.5 ? 1 : 0} 1 ${x1.toFixed(2)},${y1.toFixed(2)}`,
          fill: "none", stroke: sl.color, "stroke-width": sw });
      }
      node.setAttribute("class", "slice");
      const lines = [sl.label, `${formatValue(sl.value)}（${num(frac * 100, 1)}%）`];
      node.addEventListener("pointermove", (ev) => showTip(ev, lines));
      node.addEventListener("pointerdown", (ev) => showTip(ev, lines));
      node.addEventListener("pointerleave", hideTip);
      s.append(node);
    });
    if (centerTop) s.append(svg("text", { x: cx, y: cy - 2, "text-anchor": "middle", "font-size": 20, "font-weight": 700, fill: C.text }, centerTop));
    if (centerBottom) s.append(svg("text", { x: cx, y: cy + 16, "text-anchor": "middle", "font-size": 11, fill: C.axis }, centerBottom));
    const wrap = h("div", "donut-wrap");
    const legend = h("ul", "legend");
    for (const sl of slices) {
      const li = h("li");
      const dot = h("span", "dot"); dot.style.background = sl.color;
      li.append(dot, h("span", "lg-name", sl.label), h("span", "lg-val", formatValue(sl.value)),
        h("span", "lg-pct", num((sl.value / total) * 100, 1) + "%"));
      legend.append(li);
    }
    wrap.append(s, legend);
    target.append(wrap);
  }

  /** Horizontal bars (DOM). items: [{label, valueText, ratio 0..1, tone: "blue|green|amber|red|sim", sub, badge}] */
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
      head.append(name, h("span", "hb-val", it.valueText));
      const track = h("div", "track");
      const fill = h("div", "fill tone-" + (it.tone || "blue"));
      fill.style.width = Math.max(0, Math.min(1, it.ratio || 0)) * 100 + "%";
      track.append(fill);
      li.append(head, track);
      if (it.sub) li.append(h("div", "hb-sub", it.sub));
      list.append(li);
    }
    target.append(list);
  }

  /** Fill a .track > .fill element with a ratio and a state colour. */
  function setBar(fillEl, ratio, tone) {
    fillEl.style.width = Math.max(0, Math.min(1, ratio || 0)) * 100 + "%";
    fillEl.className = "fill tone-" + tone;
  }

  return { C, num, line, bar, donut, hbars, setBar, empty };
})();

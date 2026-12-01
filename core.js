"use strict";
/* Общая логика для админки и страницы партнёра: утилиты, связь с сервером, смены, часы, опоздания, табель Excel.
   Ожидает от страницы глобальные S (settings, employees), AUTH, rep, admin(), findEmp(). */

/* ================= утилиты ================= */
function $(sel, root) { return (root || document).querySelector(sel); }
function esc(s) {
  return String(s === undefined || s === null ? "" : s).replace(/[&<>"']/g, function (c) {
    return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
  });
}
function lsGet(k, d) { try { var v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch (e) { return d; } }
function lsSet(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} }
function lsDel(k) { try { localStorage.removeItem(k); } catch (e) {} }
function pad(n) { return String(n).padStart(2, "0"); }
function dayKey(d) { d = new Date(d); return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()); }
function hhmm(d) { d = new Date(d); return pad(d.getHours()) + ":" + pad(d.getMinutes()); }
function dmy(d) { d = new Date(d); return pad(d.getDate()) + "." + pad(d.getMonth() + 1) + "." + d.getFullYear(); }
function initials(name) {
  var p = String(name || "").trim().split(/\s+/);
  return ((p[0] || "?")[0] + (p[1] ? p[1][0] : "")).toUpperCase();
}
var toastTimer = null;
function toast(msg) {
  var t = $("#toast");
  t.textContent = msg;
  t.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(function () { t.classList.remove("show"); }, 3000);
}
function validServer(u) { return /^https:\/\/script\.google\.com\/macros\/s\/[\w-]+\/exec$/.test(String(u || "").trim()); }


function call(params, server) {
  server = server || (AUTH && AUTH.server);
  return new Promise(function (resolve, reject) {
    if (!validServer(server)) return reject(new Error("Ссылка должна быть вида https://script.google.com/macros/s/…/exec"));
    var cb = "__tt" + Math.random().toString(36).slice(2, 10);
    var url = server.trim() + "?callback=" + cb;
    Object.keys(params).forEach(function (k) {
      if (params[k] !== undefined && params[k] !== null) url += "&" + encodeURIComponent(k) + "=" + encodeURIComponent(params[k]);
    });
    var sc = document.createElement("script"), done = false;
    var timer = setTimeout(function () { finish(function () { reject(new Error("Сервер не ответил за 20 секунд")); }); }, 20000);
    function finish(fn) {
      if (done) return;
      done = true; clearTimeout(timer);
      try { delete window[cb]; } catch (e) { window[cb] = undefined; }
      if (sc.parentNode) sc.parentNode.removeChild(sc);
      fn();
    }
    window[cb] = function (d) { finish(function () { resolve(d || {}); }); };
    sc.onerror = function () { finish(function () { reject(new Error("Не удалось связаться с сервером. Проверьте ссылку и что доступ к веб-приложению — «Все».")); }); };
    sc.src = url;
    document.head.appendChild(sc);
  });
}

function pairsFor(list) {
  var by = {}, out = [];
  list.slice().sort(function (a, b) { return a.ts < b.ts ? -1 : 1; }).forEach(function (r) {
    (by[r.code] = by[r.code] || []).push(r);
  });
  Object.keys(by).forEach(function (code) {
    var open = null;
    by[code].forEach(function (r) {
      if (r.type === "in") {
        if (open) out.push({ code: code, name: open.name, day: dayKey(open.ts), in: open, out: null, broken: "no-out" });
        open = r;
      } else if (r.source === "авто") {
        /* смену закрыл сервер ночью: выхода не было, часы не считаем */
        if (open) { out.push({ code: code, name: open.name, day: dayKey(open.ts), in: open, out: r, broken: "auto" }); open = null; }
      } else if (open && dayKey(r.ts) === dayKey(open.ts)) {
        out.push({ code: code, name: open.name, day: dayKey(open.ts), in: open, out: r });
        open = null;
      } else if (open && new Date(r.ts) - new Date(open.ts) < 16 * 3600000) {
        /* ночная смена: выход на следующий день, но не позже 16 часов */
        out.push({ code: code, name: open.name, day: dayKey(open.ts), in: open, out: r });
        open = null;
      } else {
        if (open) { out.push({ code: code, name: open.name, day: dayKey(open.ts), in: open, out: null, broken: "no-out" }); open = null; }
        out.push({ code: code, name: r.name, day: dayKey(r.ts), in: null, out: r, broken: "no-in" });
      }
    });
    if (open) {
      var still = dayKey(open.ts) === dayKey(new Date());
      out.push({ code: code, name: open.name, day: dayKey(open.ts), in: open, out: null, broken: still ? "open" : "no-out" });
    }
  });
  return out;
}
function hoursOf(p) {
  if (!p.in || !p.out || p.broken) return 0;
  var h = (new Date(p.out.ts) - new Date(p.in.ts)) / 3600000;
  var lunch = Number(S.settings.lunchMinutes) || 0;
  if (h > 6 && lunch > 0) h -= lunch / 60;
  return h > 0 ? h : 0;
}
/* ================= график по дням недели ================= */
var DAY_NAMES = ["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"];
/** {1:{start,end}, …, 6:{…}} — из настройки schedule, а если её нет — из старых workStart/workEnd/workDays */
function scheduleMap(s) {
  s = s || S.settings;
  var map = {};
  if (s.schedule) {
    String(s.schedule).split(";").forEach(function (part) {
      var m = /^([1-7])=(\d{1,2}:\d{2})-(\d{1,2}:\d{2})$/.exec(part);
      if (m) map[m[1]] = { start: m[2], end: m[3] };
    });
  } else {
    String(s.workDays || "12345").split("").forEach(function (d) { map[d] = { start: s.workStart || "09:00", end: s.workEnd || "18:00" }; });
  }
  return map;
}
function schedFor(date) {
  var d = new Date(date), wd = d.getDay() === 0 ? 7 : d.getDay();
  return scheduleMap()[String(wd)] || null;
}
function scheduleText() {
  var map = scheduleMap(), groups = [];
  for (var i = 1; i <= 7; i++) {
    var x = map[String(i)];
    if (!x) continue;
    var last = groups[groups.length - 1];
    if (last && last.start === x.start && last.end === x.end && last.to === i - 1) last.to = i;
    else groups.push({ from: i, to: i, start: x.start, end: x.end });
  }
  return groups.map(function (g) {
    return DAY_NAMES[g.from - 1] + (g.to > g.from ? "–" + DAY_NAMES[g.to - 1] : "") + " " + g.start + "–" + g.end;
  }).join(", ") || "не задан";
}

function isLate(p) {
  if (!p.in) return false;
  var d = new Date(p.in.ts);
  var sc = schedFor(d);
  if (!sc) return false; /* выходной */
  var st = String(sc.start).split(":");
  var limit = new Date(d.getFullYear(), d.getMonth(), d.getDate(), Number(st[0]) || 0, Number(st[1]) || 0);
  return d.getTime() > limit.getTime() + (Number(S.settings.lateTolerance) || 0) * 60000;
}
function fmtHours(h) { return (Math.round(h * 10) / 10).toFixed(1).replace(".", ","); }
function zoneBadge(r) {
  if (!r) return "";
  if (r.zone === "в зоне") return '<span class="badge green">в зоне</span>';
  if (r.zone === "вне зоны") return '<span class="badge red">' + (r.distance ? r.distance + " м" : "вне зоны") + "</span>";
  if (r.zone === "без координат") return '<span class="badge amber">без гео</span>';
  return "";
}

function brokenText(p) {
  return { "no-in": "нет входа", "no-out": "нет выхода", "auto": "нет выхода (закрыто автоматически)", "open": "на смене" }[p.broken] || "";
}

/* ================= табель Excel ================= */
/** Геометка одной отметки словами: подтверждена / не подтверждена / нет геопозиции … */
function geoText(r) {
  if (!r) return "";
  var d = r.distance !== null && r.distance !== undefined && r.distance !== "" ? " · " + r.distance + " м" : "";
  if (r.zone === "в зоне") return "подтверждена" + d;
  if (r.zone === "вне зоны") return "НЕ подтверждена" + d;
  if (r.zone === "без координат") return "НЕ подтверждена · нет геопозиции";
  if (r.zone === "вручную") return "вручную (администратор)";
  if (r.zone === "не настроена") return "геозона не была настроена";
  return "";
}
/** Итог по смене: подтверждена, только если все отметки смены сделаны в зоне. */
function geoShift(p) {
  var list = [p.in, p.broken === "auto" ? null : p.out].filter(Boolean);
  if (!list.length) return "";
  if (list.some(function (r) { return r.zone === "вне зоны" || r.zone === "без координат"; })) return "НЕ подтверждена";
  if (list.every(function (r) { return r.zone === "в зоне"; })) return "подтверждена";
  if (list.some(function (r) { return r.zone === "вручную"; })) return "вручную";
  return "не проверялась";
}
var MONTHS = ["Январь", "Февраль", "Март", "Апрель", "Май", "Июнь", "Июль", "Август", "Сентябрь", "Октябрь", "Ноябрь", "Декабрь"];
async function exportXlsx() {
  if (!window.XLSX) throw new Error("Модуль Excel не загрузился — обновите страницу");
  var base = rep.from || new Date();
  var y = base.getFullYear(), m = base.getMonth();
  var first = new Date(y, m, 1), last = new Date(y, m + 1, 0, 23, 59, 59, 999);
  var nDays = last.getDate();
  toast("Готовим табель за " + MONTHS[m].toLowerCase() + "…");
  var recs = (await admin({ action: "read", from: first.toISOString(), to: last.toISOString() })).rows || [];
  var pairs = pairsFor(recs);
  var isOff = function (d) { return !schedFor(new Date(y, m, d)); };
  var WD = ["вс", "пн", "вт", "ср", "чт", "пт", "сб"];

  var codes = S.employees.map(function (e) { return e.code; });
  pairs.forEach(function (p) { if (codes.indexOf(p.code) < 0) codes.push(p.code); });
  var nameOf = function (code) { var e = findEmp(code); if (e) return e.name; var p = pairs.filter(function (x) { return x.code === code; })[0]; return p ? p.name : code; };

  var head = ["№", "Сотрудник", "Код"];
  var headStyled = head.map(function (h) { return { v: h, s: 1 }; });
  for (var d = 1; d <= nDays; d++) headStyled.push({ v: d + "\n" + WD[new Date(y, m, d).getDay()], s: isOff(d) ? 3 : 1 });
  ["Дней", "Часов", "Опозданий", "Без пары", "Геометка не подтв."].forEach(function (h) { headStyled.push({ v: h, s: 1 }); });

  var rows = [
    [{ v: "Табель учёта рабочего времени — " + MONTHS[m] + " " + y, s: 5 }],
    [{ v: "График: " + scheduleText() + ". Обед " + (S.settings.lunchMinutes || 0) +
      " мин (вычитается из смен длиннее 6 ч), опоздание — позже начала дня + " + (S.settings.lateTolerance || 0) + " мин. Сформировано " +
      dmy(new Date()) + " " + hhmm(new Date()), s: 7 }],
    [],
    headStyled
  ];
  var dayTotals = new Array(nDays + 1).fill(0), grand = 0;
  codes.forEach(function (code, idx) {
    var own = pairs.filter(function (p) { return p.code === code; });
    var hours = {}, broken = {}, daysSet = {}, late = 0, bad = 0, total = 0, geoBad = 0;
    own.forEach(function (p) {
      var dd = new Date((p.in || p.out).ts).getDate();
      if (p.in && p.out && !p.broken) { var h = hoursOf(p); hours[dd] = (hours[dd] || 0) + h; total += h; }
      if (p.in) daysSet[dd] = 1;
      if (p.broken === "no-in" || p.broken === "no-out" || p.broken === "auto") { broken[dd] = 1; bad++; }
      if (isLate(p)) late++;
      if (geoShift(p) === "НЕ подтверждена") geoBad++;
    });
    var row = [{ v: idx + 1, s: 0 }, { v: nameOf(code), s: 9 }, { v: code, s: 0 }];
    for (var d2 = 1; d2 <= nDays; d2++) {
      var hv = hours[d2] ? Math.round(hours[d2] * 10) / 10 : null;
      if (hv) dayTotals[d2] += hv;
      if (broken[d2] && !hv) row.push({ v: "?", s: 8 });
      else row.push({ v: hv, s: isOff(d2) ? 4 : 2 });
    }
    grand += total;
    row.push({ v: Object.keys(daysSet).length, s: 0 }, { v: Math.round(total * 10) / 10, s: 6 }, { v: late, s: 0 }, { v: bad, s: bad ? 8 : 0 }, { v: geoBad, s: geoBad ? 8 : 0 });
    rows.push(row);
  });
  var tot = [{ v: "", s: 9 }, { v: "Итого", s: 9 }, { v: "", s: 9 }];
  for (var d3 = 1; d3 <= nDays; d3++) tot.push({ v: dayTotals[d3] ? Math.round(dayTotals[d3] * 10) / 10 : null, s: 6 });
  tot.push({ v: "", s: 9 }, { v: Math.round(grand * 10) / 10, s: 6 });
  rows.push(tot, [], [{ v: "Числа — отработанные часы. «?» — нет входа или выхода, нужна проверка. Закрашены выходные дни.", s: 7 }],
    [{ v: "Геометка подтверждена — отметка сделана не дальше " + (S.settings.radius || 100) + " м от рабочего места (" +
      (S.settings.lat !== null && S.settings.lat !== undefined ? S.settings.lat + ", " + S.settings.lng : "координаты не заданы") +
      "). Подробности по каждой смене — на листе «Смены».", s: 7 }]);
  var cols = [5, 28, 10];
  for (var d4 = 1; d4 <= nDays; d4++) cols.push(5.5);
  cols.push(7, 8, 11, 9, 12);

  var shiftRows = [["Дата", "Сотрудник", "Код", "Вход", "Геометка входа", "Выход", "Геометка выхода", "Геометка смены", "Часы", "Опоздание", "Замечание", "Примечание"]
    .map(function (h) { return { v: h, s: 1 }; })];
  pairs.slice().sort(function (a, b) { return a.day === b.day ? nameOf(a.code).localeCompare(nameOf(b.code), "ru") : a.day < b.day ? -1 : 1; })
    .forEach(function (p) {
      var notes = [p.in && p.in.note, p.out && p.out.note].filter(Boolean).join("; ");
      shiftRows.push([dmy((p.in || p.out).ts), nameOf(p.code), p.code,
        p.in ? hhmm(p.in.ts) : "", { v: geoText(p.in), s: /НЕ/.test(geoText(p.in)) ? 8 : 0 },
        p.out && p.broken !== "auto" ? hhmm(p.out.ts) : "",
        { v: p.broken === "auto" ? "" : geoText(p.out), s: p.broken !== "auto" && /НЕ/.test(geoText(p.out)) ? 8 : 0 },
        { v: geoShift(p), s: geoShift(p) === "НЕ подтверждена" ? 8 : 0 },
        { v: p.in && p.out && !p.broken ? Math.round(hoursOf(p) * 100) / 100 : null, s: 2 },
        isLate(p) ? "да" : "", { v: brokenText(p), s: p.broken && p.broken !== "open" ? 8 : 0 }, notes]);
    });

  var blob = XLSX.build([
    { name: "Табель", rows: rows, cols: cols, freeze: { row: 4, col: 2 } },
    { name: "Смены", rows: shiftRows, cols: [11, 28, 10, 8, 26, 8, 26, 17, 7, 11, 30, 50], freeze: { row: 1, col: 0 } }
  ]);
  var url = URL.createObjectURL(blob);
  var a = document.createElement("a");
  a.href = url; a.download = "tabel-" + y + "-" + pad(m + 1) + ".xlsx";
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(function () { URL.revokeObjectURL(url); }, 3000);
  toast("Табель за " + MONTHS[m].toLowerCase() + " скачан");
  return blob;
}


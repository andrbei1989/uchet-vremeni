"use strict";
/* Страница партнёра: только просмотр. Свой пароль, который партнёр задаёт сам по ссылке-приглашению. */

var DEFAULT_SERVER = "https://script.google.com/macros/s/AKfycby5_KTl2-IpW_wwsVHOQJ9Pb1IEfW_BpI2LPGkfRcZuRUk9XyasibLjQX-TkBq4W8xP/exec";
var VIEW_KEY = "tt4_viewer";
var AUTH = null;
var S = { settings: {}, employees: [], board: null, today: [], records: [] };
var rep = { from: null, to: null, emp: "" };
var invite = "";

var ERR = {
  bad_password: "Неверный пароль",
  locked: "Слишком много неверных попыток. Подождите 15 минут.",
  weak_password: "Пароль должен быть не короче 6 символов",
  same_as_admin: "Этот пароль занят — придумайте другой",
  bad_invite: "Ссылка-приглашение уже использована или устарела. Попросите владельца прислать новую.",
  unknown_action: "Сервер ещё не обновлён для страницы обзора. Сообщите владельцу.",
  busy: "Сервер занят, попробуйте ещё раз"
};
function errText(e) { return ERR[e] || String(e || "ошибка"); }

/* запрос «только просмотр» с паролем партнёра; core.js вызывает admin() для выгрузки Excel */
async function admin(params) {
  var r = await call(Object.assign({ pw: AUTH && AUTH.pw }, params), DEFAULT_SERVER);
  if (!r.ok && (r.error === "bad_password" || r.error === "not_configured")) { logout(); throw new Error(errText(r.error)); }
  if (!r.ok) throw new Error(errText(r.error));
  return r;
}
function findEmp(code) { return S.employees.filter(function (e) { return e.code === code; })[0] || null; }

/* ================= вход ================= */
function showLogin(mode) {
  $("#v-main").classList.add("hidden");
  $("#v-login").classList.remove("hidden");
  $("#logoutBtn").classList.add("hidden");
  var setup = mode === "setup";
  $("#loginTitle").textContent = setup ? "Добро пожаловать" : "Вход";
  $("#loginText").textContent = setup
    ? "Придумайте пароль для просмотра (не короче 6 символов). Он будет только у вас — запишите его."
    : "Введите пароль для просмотра.";
  $("#pw2Box").classList.toggle("hidden", !setup);
  $("#loginBtn").textContent = setup ? "Сохранить пароль и войти" : "Войти";
  $("#pw").setAttribute("autocomplete", setup ? "new-password" : "current-password");
  setTimeout(function () { $("#pw").focus(); }, 50);
}
async function doLogin() {
  var pw = $("#pw").value;
  var btn = $("#loginBtn");
  btn.disabled = true;
  try {
    if (invite) {
      if (pw.length < 6) throw new Error(errText("weak_password"));
      if (pw !== $("#pw2").value) throw new Error("Пароли не совпадают");
      var su = await call({ action: "viewerSetup", invite: invite, pw: pw }, DEFAULT_SERVER);
      if (!su.ok) throw new Error(errText(su.error));
      invite = "";
      try { history.replaceState(null, "", location.pathname); } catch (e) {}
    } else {
      var li = await call({ action: "viewerLogin", pw: pw }, DEFAULT_SERVER);
      if (!li.ok) throw new Error(errText(li.error));
    }
    AUTH = { pw: pw };
    lsSet(VIEW_KEY, AUTH);
    $("#pw").value = ""; $("#pw2").value = "";
    await enter();
  } catch (e) { toast(e.message); }
  finally { btn.disabled = false; }
}
function logout() {
  AUTH = null; lsDel(VIEW_KEY);
  if (timer) clearInterval(timer);
  showLogin("login");
}

/* ================= «Сейчас» ================= */
var timer = null;
function todayRange() {
  var d = new Date();
  return { from: new Date(d.getFullYear(), d.getMonth(), d.getDate()), to: new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23, 59, 59, 999) };
}
async function loadNow() {
  var tr = todayRange();
  var res = await Promise.all([admin({ action: "board" }), admin({ action: "read", from: tr.from.toISOString(), to: tr.to.toISOString() })]);
  S.board = res[0]; S.today = res[1].rows || [];
  renderNow();
}
function renderNow() {
  var rows = (S.board && S.board.rows) || [];
  var active = rows.filter(function (r) { return r.status !== "заблокирован"; });
  var byCode = {};
  S.today.forEach(function (r) { (byCode[r.code] = byCode[r.code] || []).push(r); });
  var present = [], left = [], absent = [];
  active.forEach(function (r) {
    var list = (byCode[r.code] || []).slice().sort(function (a, b) { return a.ts < b.ts ? -1 : 1; });
    var ins = list.filter(function (x) { return x.type === "in"; });
    var outs = list.filter(function (x) { return x.type === "out" && x.source !== "авто"; });
    var geoBad = list.some(function (x) { return x.zone === "вне зоны" || x.zone === "без координат"; });
    var mark = geoBad ? ' <span class="badge red">геометка не подтв.</span>' : "";
    if (r.onShift) {
      var since = ins.length ? hhmm(ins[ins.length - 1].ts) : (r.lastIso ? hhmm(r.lastIso) : "");
      var late = ins.length && isLate({ in: ins[0] }) ? ' <span class="badge amber">опоздал</span>' : "";
      present.push({ name: r.name, t: "с " + since, extra: late + mark });
    } else if (ins.length) {
      left.push({ name: r.name, t: hhmm(ins[0].ts) + "–" + (outs.length ? hhmm(outs[outs.length - 1].ts) : "?"), extra: mark });
    } else {
      absent.push({ name: r.name, t: r.bound ? "" : "телефон не привязан", extra: "" });
    }
  });
  var workday = !!schedFor(new Date());
  $("#tiles").innerHTML =
    '<div class="tile g"><div class="v">' + present.length + '</div><div class="l">на работе</div></div>' +
    '<div class="tile b"><div class="v">' + left.length + '</div><div class="l">отработали и ушли</div></div>' +
    '<div class="tile ' + (workday && absent.length ? "r" : "") + '"><div class="v">' + absent.length + '</div><div class="l">' + (workday ? "не приходили сегодня" : "не приходили (выходной)") + "</div></div>" +
    '<div class="tile"><div class="v">' + active.length + '</div><div class="l">всего сотрудников</div></div>';
  function list(title, arr, empty) {
    return '<div class="col"><h4>' + title + " · " + arr.length + "</h4>" + (arr.length ? arr.map(function (p) {
      return '<div class="person"><span>' + esc(p.name) + p.extra + '</span><span class="t">' + esc(p.t) + "</span></div>";
    }).join("") : '<div class="muted small">' + empty + "</div>") + "</div>";
  }
  $("#cols").innerHTML = list("На работе", present, "никого") + list("Ушли", left, "пока никто") + list("Не приходили", absent, "все пришли");
  $("#nowAt").textContent = "обновлено в " + hhmm(new Date());
}

/* ================= статистика за период ================= */
function setPeriod(mode) {
  var n = new Date(), d0 = new Date(n.getFullYear(), n.getMonth(), n.getDate());
  if (mode === "day") { rep.from = d0; rep.to = d0; }
  if (mode === "week") { rep.from = new Date(d0.getFullYear(), d0.getMonth(), d0.getDate() - ((d0.getDay() + 6) % 7)); rep.to = d0; }
  if (mode === "month") { rep.from = new Date(d0.getFullYear(), d0.getMonth(), 1); rep.to = d0; }
  if (mode === "prev") { rep.from = new Date(d0.getFullYear(), d0.getMonth() - 1, 1); rep.to = new Date(d0.getFullYear(), d0.getMonth(), 0); }
}
function parseDay(v) { var p = String(v).split("-"); return new Date(Number(p[0]), Number(p[1]) - 1, Number(p[2])); }
function dayNorm(date) {
  var sc = schedFor(date);
  if (!sc) return 0;
  var a = String(sc.start).split(":"), b = String(sc.end).split(":");
  var h = (Number(b[0]) * 60 + Number(b[1]) - Number(a[0]) * 60 - Number(a[1])) / 60;
  var lunch = Number(S.settings.lunchMinutes) || 0;
  if (h > 6 && lunch > 0) h -= lunch / 60;
  return h > 0 ? h : 0;
}
async function loadStats() {
  $("#from").value = dayKey(rep.from); $("#to").value = dayKey(rep.to);
  $("#stats").innerHTML = '<div class="muted small" style="padding:10px 0">Загрузка…</div>';
  var from = new Date(rep.from.getFullYear(), rep.from.getMonth(), rep.from.getDate());
  var to = new Date(rep.to.getFullYear(), rep.to.getMonth(), rep.to.getDate(), 23, 59, 59, 999);
  try {
    S.records = (await admin({ action: "read", from: from.toISOString(), to: to.toISOString() })).rows || [];
  } catch (e) { $("#stats").innerHTML = '<div class="muted small">' + esc(e.message) + "</div>"; return; }
  renderStats();
}
function renderStats() {
  var pairs = pairsFor(S.records);
  var today = dayKey(new Date());
  var codes = S.employees.map(function (e) { return e.code; });
  pairs.forEach(function (p) { if (codes.indexOf(p.code) < 0) codes.push(p.code); });
  var tot = { hours: 0, shifts: 0, late: 0, forgot: 0, geo: 0, under: 0 };
  var rows = codes.map(function (code) {
    var own = pairs.filter(function (p) { return p.code === code; });
    var e = findEmp(code);
    var a = { name: e ? e.name : (own[0] ? own[0].name : code), hours: 0, shifts: 0, late: 0, forgot: 0, geo: 0, under: 0, perDay: {} };
    var firstDay = null, openToday = false;
    own.forEach(function (p) {
      var d = p.day;
      if (!firstDay || d < firstDay) firstDay = d;
      if (p.in && p.out && !p.broken) { var h = hoursOf(p); a.hours += h; a.shifts++; a.perDay[d] = (a.perDay[d] || 0) + h; }
      if (p.broken === "no-out" || p.broken === "auto") a.forgot++;
      if (p.broken === "open" && d === today) openToday = true;
      if (isLate(p)) a.late++;
      if (geoShift(p) === "НЕ подтверждена") a.geo++;
    });
    /* недоработка: рабочие дни периода начиная с привязки телефона (раньше сотрудник не мог отмечаться);
       сегодняшний день — только если смена уже закрыта */
    var sinceDay = e && e.since ? dayKey(e.since) : firstDay;
    var start = new Date(rep.from);
    if (sinceDay && sinceDay > dayKey(start)) start = parseDay(sinceDay);
    for (var d = new Date(start); dayKey(d) <= dayKey(rep.to) && dayKey(d) <= today; d.setDate(d.getDate() + 1)) {
      var k = dayKey(d);
      if (k === today && (openToday || !a.perDay[k])) continue;
      var norm = dayNorm(d);
      if (norm) a.under += Math.max(0, norm - (a.perDay[k] || 0));
    }
    if (!sinceDay) a.under = 0; /* телефон не привязан и отметок нет — норму не считаем */
    ["hours", "shifts", "late", "forgot", "geo", "under"].forEach(function (f) { tot[f] += a[f]; });
    return a;
  }).sort(function (x, y) { return x.name.localeCompare(y.name, "ru"); });

  function td(v, bad) { return '<td class="num' + (bad ? " bad" : "") + '">' + v + "</td>"; }
  $("#stats").innerHTML = '<table class="tbl"><thead><tr><th>Сотрудник</th><th class="num">Часы</th><th class="num">Смен</th>' +
    '<th class="num">Опозданий</th><th class="num">Забыл выход</th><th class="num">Геометка не подтв.</th><th class="num">Недоработано, ч</th></tr></thead><tbody>' +
    rows.map(function (a) {
      return "<tr><td>" + esc(a.name) + "</td>" + td(fmtHours(a.hours)) + td(a.shifts) + td(a.late, a.late) + td(a.forgot, a.forgot) +
        td(a.geo, a.geo) + td(fmtHours(a.under), a.under > 0.05) + "</tr>";
    }).join("") +
    "</tbody><tfoot><tr><td>Итого</td>" + td(fmtHours(tot.hours)) + td(tot.shifts) + td(tot.late) + td(tot.forgot) + td(tot.geo) + td(fmtHours(tot.under)) + "</tr></tfoot></table>";
  $("#statsHint").innerHTML = "График: " + esc(scheduleText()) + ". Обед " + (S.settings.lunchMinutes || 0) +
    " мин вычитается из смен длиннее 6 ч. Опоздание — вход позже начала дня + " + (S.settings.lateTolerance || 0) + " мин. " +
    "Геометка не подтверждена — отметка дальше " + (S.settings.radius || 100) + " м от рабочего места или без геопозиции. " +
    "Недоработано — сколько часов не хватило до нормы в рабочие дни (считается с дня привязки телефона).";
}

/* ================= запуск ================= */
async function enter() {
  $("#v-login").classList.add("hidden");
  $("#v-main").classList.remove("hidden");
  $("#logoutBtn").classList.remove("hidden");
  $("#topSub").textContent = "Только просмотр · " + dmy(new Date());
  try {
    var r = await Promise.all([admin({ action: "staff" }), admin({ action: "viewSettings" })]);
    S.employees = r[0].rows || []; S.settings = r[1].settings || {};
  } catch (e) { toast(e.message); return; }
  if (!rep.from) setPeriod("month");
  loadNow().catch(function (e) { toast(e.message); });
  loadStats();
  if (timer) clearInterval(timer);
  timer = setInterval(function () { if (!document.hidden && AUTH) loadNow().catch(function () {}); }, 60000);
}

document.addEventListener("click", function (ev) {
  var el = ev.target.closest ? ev.target.closest("[data-action]") : null;
  if (!el) return;
  var a = el.dataset.action;
  if (a === "login") doLogin();
  if (a === "logout") logout();
  if (a === "refresh") loadNow().then(function () { toast("Обновлено"); }).catch(function (e) { toast(e.message); });
  if (a === "period") { setPeriod(el.dataset.period); loadStats(); }
  if (a === "xlsx") exportXlsx().catch(function (e) { toast(e.message); });
});
document.addEventListener("change", function (ev) {
  var t = ev.target;
  if (t.id === "from" && t.value) { rep.from = parseDay(t.value); if (rep.to < rep.from) rep.to = rep.from; loadStats(); }
  if (t.id === "to" && t.value) { rep.to = parseDay(t.value); if (rep.to < rep.from) rep.from = rep.to; loadStats(); }
});
document.addEventListener("keydown", function (ev) {
  if (ev.key === "Enter" && (ev.target.id === "pw" || ev.target.id === "pw2")) doLogin();
});
document.addEventListener("visibilitychange", function () { if (!document.hidden && AUTH) loadNow().catch(function () {}); });

(async function boot() {
  var m = /[#&]invite=([A-Za-z0-9]+)/.exec(location.hash);
  if (m) {
    invite = m[1];
    var st = await call({ action: "viewerStatus", invite: invite }, DEFAULT_SERVER).catch(function () { return {}; });
    if (st.inviteValid) { lsDel(VIEW_KEY); return showLogin("setup"); }
    invite = "";
    try { history.replaceState(null, "", location.pathname); } catch (e) {}
    toast(errText("bad_invite"));
  }
  AUTH = lsGet(VIEW_KEY, null);
  if (AUTH && AUTH.pw) enter(); else showLogin("login");
})();

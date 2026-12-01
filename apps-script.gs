/**
 * Учёт рабочего времени — сервер на Google Apps Script.
 * Версия 8.
 *
 * Установка (один раз):
 * 1. Создайте Google Таблицу.
 * 2. Расширения → Apps Script. Удалите всё, что там есть, вставьте этот код целиком, сохраните.
 * 3. Развернуть → Новое развёртывание → тип «Веб-приложение».
 *    «Запуск от имени»: Я.  «У кого есть доступ»: Все.
 * 4. Скопируйте ссылку на /exec и вставьте её в приложении администратора.
 *    При первом входе приложение попросит придумать пароль администратора.
 *
 * Обновление кода: Развернуть → Управление развёртываниями → ✎ → Версия: «Новая версия» → Развернуть.
 * Так ссылка /exec останется прежней и QR-коды перепечатывать не придётся.
 *
 * Листы «Сотрудники», «Отметки» и «Настройки» создаются автоматически.
 *
 * Автоматика (резервные копии, автозакрытие смен, Telegram): один раз выберите вверху
 * функцию installAutomation → «Выполнить» → разрешите доступ. Или нажмите кнопку в админке
 * (Настройки → Автоматика), когда доступ уже разрешён.
 */

var VERSION = 8;

var SHEET_EMP = 'Сотрудники';
var SHEET_ATT = 'Отметки';
var SHEET_SET = 'Настройки';

var HEAD_EMP = ['Код', 'ФИО', 'Ключ QR', 'Статус', 'Телефон', 'Привязан', 'Секрет телефона', 'Обновлено'];
var HEAD_ATT = ['Дата', 'Время', 'Код', 'ФИО', 'Тип', 'Широта', 'Долгота',
  'Точность (м)', 'Расстояние (м)', 'В зоне', 'Источник', 'Устройство', 'Метка ISO', 'Примечание'];
/* колонки листа «Отметки» (с нуля) */
var A_DATE = 0, A_TIME = 1, A_CODE = 2, A_NAME = 3, A_TYPE = 4, A_LAT = 5, A_LNG = 6, A_ACC = 7,
  A_DIST = 8, A_ZONE = 9, A_SRC = 10, A_DEV = 11, A_ISO = 12, A_NOTE = 13;
var SRC_QR = 'QR', SRC_ADMIN = 'администратор', SRC_AUTO = 'авто', SRC_VOID = 'аннулировано';
var BACKUP_FOLDER = 'Учёт рабочего времени — резервные копии';
var BACKUP_KEEP = 8;

/* колонки листа «Сотрудники» (с нуля) */
var E_CODE = 0, E_NAME = 1, E_KEY = 2, E_STATUS = 3, E_DEVICE = 4, E_BOUND = 5, E_SECRET = 6, E_UPD = 7;

var ST_ACTIVE = 'активен';
var ST_BLOCKED = 'заблокирован';

var DUP_WINDOW_MS = 2 * 60 * 1000;   /* повторный скан того же постера в течение 2 минут не создаёт новую строку */

var PUBLIC_ACTIONS = { ping: 1, setup: 1, register: 1, punch: 1, viewerSetup: 1, viewerStatus: 1 };
/* партнёр (только просмотр): свой пароль, который он задаёт сам по ссылке-приглашению */
var VIEWER_ACTIONS = { viewerLogin: 1, board: 1, read: 1, staff: 1, viewSettings: 1 };
var ADMIN_ACTIONS = {
  login: 1, changePassword: 1, employees: 1, addEmployee: 1, updateEmployee: 1,
  regenKey: 1, board: 1, read: 1, getSettings: 1, saveSettings: 1,
  addPunch: 1, voidPunch: 1, deleteEmployee: 1, viewerInvite: 1, viewerReset: 1, backupNow: 1, tgLink: 1, tgTest: 1, installAutomation: 1
};

function doGet(e) {
  var p = (e && e.parameter) || {};
  var cb = String(p.callback || '');
  if (cb && !/^[A-Za-z_$][\w$]{0,63}$/.test(cb)) cb = '';
  var res;
  var lock = LockService.getScriptLock();
  try {
    if (!lock.tryLock(25000)) throw new Error('busy');
    res = ttRoute(String(p.action || ''), p);
  } catch (err) {
    res = { ok: false, error: String(err && err.message || err) };
  } finally {
    try { lock.releaseLock(); } catch (ignore) {}
  }
  var out = cb ? cb + '(' + JSON.stringify(res) + ')' : JSON.stringify(res);
  return ContentService.createTextOutput(out)
    .setMimeType(cb ? ContentService.MimeType.JAVASCRIPT : ContentService.MimeType.JSON);
}

function ttRoute(a, p) {
  if (PUBLIC_ACTIONS[a]) {
    if (a === 'ping') return { ok: true, version: VERSION, configured: ttHasPassword(), ts: new Date().toISOString() };
    if (a === 'setup') return ttSetup(p);
    if (a === 'register') return ttRegister(p);
    if (a === 'punch') return ttPunch(p);
    if (a === 'viewerSetup') return ttViewerSetup(p);
    if (a === 'viewerStatus') return ttViewerStatus(p);
  }
  if (VIEWER_ACTIONS[a] && !(ADMIN_ACTIONS[a] && ttIsAdminPw(p.pw))) {
    var va = ttAuth(p, true);
    if (!va.ok) return va;
    if (a === 'viewerLogin') return { ok: true, version: VERSION, role: va.role };
    if (a === 'board') { var b = ttBoard(); b.rows.forEach(function (r) { delete r.device; }); return b; }
    if (a === 'read') return ttRead(p);
    if (a === 'staff') return { ok: true, rows: ttEmployeeList().map(function (e) { return { code: e.code, name: e.name, status: e.status, bound: e.bound, since: e.boundIso }; }) };
    if (a === 'viewSettings') return { ok: true, settings: ttViewSettings() };
  }
  if (ADMIN_ACTIONS[a]) {
    var auth = ttAuth(p);
    if (!auth.ok) return auth;
    if (a === 'login') return { ok: true, version: VERSION };
    if (a === 'changePassword') return ttChangePassword(p);
    if (a === 'employees') return { ok: true, rows: ttEmployeeList() };
    if (a === 'addEmployee') return ttAddEmployee(p);
    if (a === 'updateEmployee') return ttUpdateEmployee(p);
    if (a === 'regenKey') return ttRegenKey(p);
    if (a === 'deleteEmployee') return ttDeleteEmployee(p);
    if (a === 'viewerInvite') return ttViewerInvite();
    if (a === 'viewerReset') return ttViewerReset();
    if (a === 'board') return ttBoard();
    if (a === 'read') return ttRead(p);
    if (a === 'getSettings') return { ok: true, settings: ttSettingsFull() };
    if (a === 'addPunch') return ttAddPunch(p);
    if (a === 'voidPunch') return ttVoidPunch(p);
    if (a === 'backupNow') return ttBackupReply();
    if (a === 'tgLink') return ttTgLink();
    if (a === 'tgTest') return ttTgTest();
    if (a === 'installAutomation') return ttInstallReply();
    if (a === 'saveSettings') return ttSaveSettings(p);
  }
  return { ok: false, error: 'unknown_action' };
}

/* ================= пароль администратора ================= */
function ttProps() { return PropertiesService.getScriptProperties(); }
function ttHash(s) {
  var bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, String(s), Utilities.Charset.UTF_8);
  return bytes.map(function (b) { return ('0' + (b & 255).toString(16)).slice(-2); }).join('');
}
function ttHasPassword() { return !!ttProps().getProperty('admin_hash'); }
function ttSetPassword(pw) {
  var salt = Utilities.getUuid();
  ttProps().setProperties({ admin_salt: salt, admin_hash: ttHash(salt + '|' + pw) });
}

function ttSetup(p) {
  if (ttHasPassword()) return { ok: false, error: 'already_configured' };
  var pw = String(p.pw || '');
  if (pw.length < 6) return { ok: false, error: 'weak_password' };
  ttSetPassword(pw);
  ttEmp(); ttAtt(); ttSet();
  return { ok: true, version: VERSION };
}

/** Проверка пароля + защита от подбора: после 10 ошибок вход закрыт на 15 минут. */
function ttIsAdminPw(pw) {
  var props = ttProps();
  return !!props.getProperty('admin_hash') && ttHash(props.getProperty('admin_salt') + '|' + String(pw || '')) === props.getProperty('admin_hash');
}
function ttIsViewerPw(pw) {
  var props = ttProps();
  return !!props.getProperty('viewer_hash') && ttHash(props.getProperty('viewer_salt') + '|' + String(pw || '')) === props.getProperty('viewer_hash');
}
/** allowViewer: пароль партнёра тоже подходит (только для действий просмотра). */
function ttAuth(p, allowViewer) {
  if (!ttHasPassword()) return { ok: false, error: 'not_configured' };
  var cache = CacheService.getScriptCache();
  var fails = Number(cache.get('auth_fails') || 0);
  if (fails >= 10) return { ok: false, error: 'locked' };
  var role = ttIsAdminPw(p.pw) ? 'admin' : (allowViewer && ttIsViewerPw(p.pw) ? 'viewer' : '');
  if (role) {
    if (fails) cache.remove('auth_fails'); /* удачный вход обнуляет счётчик ошибок */
    return { ok: true, role: role };
  }
  cache.put('auth_fails', String(fails + 1), 900);
  return { ok: false, error: 'bad_password' };
}

/* ================= доступ партнёра ================= */
function ttViewerStatus(p) {
  var props = ttProps();
  var inv = props.getProperty('viewer_invite');
  return { ok: true, configured: !!props.getProperty('viewer_hash'),
    inviteValid: !!(inv && p.invite && ttHash(String(p.invite)) === inv) };
}
/** Партнёр сам задаёт пароль по одноразовой ссылке-приглашению. */
function ttViewerSetup(p) {
  var props = ttProps();
  var inv = props.getProperty('viewer_invite');
  if (!inv || !p.invite || ttHash(String(p.invite)) !== inv) return { ok: false, error: 'bad_invite' };
  var pw = String(p.pw || '');
  if (pw.length < 6) return { ok: false, error: 'weak_password' };
  if (ttIsAdminPw(pw)) return { ok: false, error: 'same_as_admin' };
  var salt = Utilities.getUuid();
  props.setProperties({ viewer_salt: salt, viewer_hash: ttHash(salt + '|' + pw), viewer_since: new Date().toISOString() });
  props.deleteProperty('viewer_invite');
  return { ok: true, version: VERSION };
}
/** Админ: новое приглашение. Старый пароль партнёра при этом перестаёт работать. */
function ttViewerInvite() {
  var props = ttProps();
  var token = ttSecret();
  ['viewer_hash', 'viewer_salt', 'viewer_since'].forEach(function (k) { props.deleteProperty(k); });
  props.setProperty('viewer_invite', ttHash(token));
  return { ok: true, invite: token };
}
function ttViewerReset() {
  var props = ttProps();
  ['viewer_hash', 'viewer_salt', 'viewer_since', 'viewer_invite'].forEach(function (k) { props.deleteProperty(k); });
  return { ok: true };
}
function ttViewSettings() {
  var s = ttSettings();
  return { schedule: s.schedule, workStart: s.workStart, workEnd: s.workEnd, workDays: s.workDays,
    lunchMinutes: s.lunchMinutes, lateTolerance: s.lateTolerance, radius: s.radius, lat: s.lat, lng: s.lng };
}

function ttChangePassword(p) {
  var np = String(p.newpw || '');
  if (np.length < 6) return { ok: false, error: 'weak_password' };
  ttSetPassword(np);
  return { ok: true };
}

/* ================= листы ================= */
function ttSheet(name, headers, textCols) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sh = ss.getSheetByName(name);
  if (sh && sh.getLastColumn() > 0) {
    /* лист от старой версии приложения с другими столбцами — не трогаем его данные, а откладываем в сторону */
    var head = sh.getRange(1, 1, 1, headers.length).getValues()[0].map(ttStr);
    var filled = head.filter(function (h) { return h; }).length;
    var isPrefix = filled > 0 && head.slice(0, filled).join('|') === headers.slice(0, filled).join('|') &&
      head.slice(filled).every(function (h) { return !h; });
    if (isPrefix && filled < headers.length) {
      /* та же таблица из предыдущей версии — просто дописываем новые столбцы */
      sh.getRange(1, 1, 1, headers.length).setValues([headers]).setFontWeight('bold');
    } else if (head.join('|') !== headers.join('|')) {
      var old = name + ' (старая версия)', n = 2;
      while (ss.getSheetByName(old)) old = name + ' (старая версия ' + (n++) + ')';
      sh.setName(old);
      sh = null;
    }
  }
  if (!sh) {
    sh = ss.insertSheet(name);
    sh.getRange(1, 1, 1, headers.length).setValues([headers]).setFontWeight('bold');
    sh.setFrozenRows(1);
    /* текстовый формат, чтобы Таблица не превращала «21.11.2026» и коды в даты и числа */
    (textCols || []).forEach(function (c) { sh.getRange(2, c, sh.getMaxRows() - 1, 1).setNumberFormat('@'); });
  }
  return sh;
}
function ttEmp() { return ttSheet(SHEET_EMP, HEAD_EMP, [1, 3, 6, 7, 8]); }
function ttAtt() { return ttSheet(SHEET_ATT, HEAD_ATT, [1, 2, 3, 13]); }
function ttSet() { return ttSheet(SHEET_SET, ['Параметр', 'Значение'], [1, 2]); }

function ttRows(sh) {
  var last = sh.getLastRow();
  if (last < 2) return [];
  return sh.getRange(2, 1, last - 1, Math.max(sh.getLastColumn(), 1)).getValues();
}
function ttStr(v) { return v === null || v === undefined ? '' : String(v).trim(); }
function ttTz() { return Session.getScriptTimeZone(); }
function ttFmt(d, pattern) { return Utilities.formatDate(d, ttTz(), pattern); }
function ttWhen(v) {
  if (!v) return '';
  var d = v instanceof Date ? v : new Date(String(v));
  return isNaN(d.getTime()) ? ttStr(v) : ttFmt(d, 'dd.MM.yyyy HH:mm');
}
function ttRand(n) {
  var a = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789', s = '';
  var raw = Utilities.getUuid().replace(/-/g, '') + Utilities.getUuid().replace(/-/g, '');
  for (var i = 0; i < n; i++) s += a[parseInt(raw.substr(i * 2, 2), 16) % a.length];
  return s;
}
function ttSecret() { return (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, ''); }
function ttNum(v) {
  if (v === null || v === undefined || v === '') return null;
  var n = Number(String(v).replace(',', '.'));
  return isFinite(n) ? n : null;
}

/* ================= настройки ================= */
var SETTING_KEYS = {
  office_lat: 'lat', office_lng: 'lng', radius_m: 'radius',
  work_start: 'workStart', work_end: 'workEnd', lunch_min: 'lunchMinutes', late_min: 'lateTolerance',
  work_days: 'workDays', tg_out_zone: 'tgOutZone', tg_absent: 'tgAbsent', tg_daily: 'tgDaily',
  schedule: 'schedule'
};
var TEXT_SETTINGS = { workStart: 1, workEnd: 1, workDays: 1, tgOutZone: 1, tgAbsent: 1, tgDaily: 1, schedule: 1 };
/* график по дням недели: «1=08:00-17:00;2=…;6=08:00-14:00», 1 — понедельник … 7 — воскресенье */
var SCHEDULE_RE = /^([1-7]=\d{1,2}:\d{2}-\d{1,2}:\d{2})(;[1-7]=\d{1,2}:\d{2}-\d{1,2}:\d{2})*$/;
function ttSettings() {
  var out = { lat: null, lng: null, radius: 100, workStart: '09:00', workEnd: '18:00', lunchMinutes: 60, lateTolerance: 10,
    workDays: '12345', tgOutZone: '1', tgAbsent: '1', tgDaily: '1', schedule: '' };
  ttRows(ttSet()).forEach(function (r) {
    var k = SETTING_KEYS[ttStr(r[0])];
    if (!k) return;
    var v = ttStr(r[1]);
    if (v === '') return;
    if (TEXT_SETTINGS[k]) out[k] = v;
    else { var n = ttNum(v); if (n !== null) out[k] = n; }
  });
  return out;
}
function ttWriteSetting(key, value) {
  var sh = ttSet();
  var data = ttRows(sh);
  for (var i = 0; i < data.length; i++) {
    if (ttStr(data[i][0]) === key) { sh.getRange(i + 2, 2).setValue(String(value)); return; }
  }
  sh.appendRow([key, String(value)]);
}
function ttSaveSettings(p) {
  Object.keys(SETTING_KEYS).forEach(function (key) {
    var field = SETTING_KEYS[key];
    if (p[field] === undefined) return;
    var v = ttStr(p[field]);
    if (field === 'workStart' || field === 'workEnd') {
      if (v && !/^\d{1,2}:\d{2}$/.test(v)) return;
    } else if (field === 'workDays') {
      if (!/^[1-7]{0,7}$/.test(v)) return;
    } else if (field === 'schedule') {
      if (v && !SCHEDULE_RE.test(v)) return;
    } else if (TEXT_SETTINGS[field]) {
      v = v === '1' || v === 'true' ? '1' : '0';
    } else if (v !== '' && ttNum(v) === null) return;
    ttWriteSetting(key, v);
  });
  if (p.tgToken !== undefined) {
    var tok = ttStr(p.tgToken);
    if (tok && !/^\d{5,}:[\w-]{30,}$/.test(tok)) return { ok: false, error: 'bad_tg_token' };
    var props = ttProps();
    if (tok) props.setProperty('tg_token', tok); else props.deleteProperty('tg_token');
    props.deleteProperty('tg_chat');
  }
  return { ok: true, settings: ttSettingsFull() };
}

/* ================= сотрудники ================= */
function ttFindEmp(code) {
  var sh = ttEmp();
  var data = ttRows(sh);
  code = ttStr(code).toUpperCase();
  for (var i = 0; i < data.length; i++) {
    if (ttStr(data[i][E_CODE]).toUpperCase() === code && code) return { sh: sh, row: i + 2, r: data[i] };
  }
  return null;
}
function ttEmpPublic(r) {
  return {
    code: ttStr(r[E_CODE]),
    name: ttStr(r[E_NAME]),
    key: ttStr(r[E_KEY]),
    status: ttStr(r[E_STATUS]) || ST_ACTIVE,
    device: ttStr(r[E_DEVICE]),
    boundAt: ttWhen(r[E_BOUND]),
    boundIso: r[E_BOUND] instanceof Date ? r[E_BOUND].toISOString() : ttStr(r[E_BOUND]),
    bound: !!ttStr(r[E_SECRET])
  };
}
function ttEmployeeList() {
  return ttRows(ttEmp()).filter(function (r) { return ttStr(r[E_CODE]); }).map(ttEmpPublic);
}
function ttAddEmployee(p) {
  var name = ttStr(p.name).slice(0, 80);
  if (!name) return { ok: false, error: 'name_required' };
  /* код никогда не выдаётся повторно: учитываем текущих, удалённых (по отметкам) и счётчик */
  var max = Number(ttProps().getProperty('emp_seq') || 0);
  var bump = function (code) {
    var m = /^EMP-(\d+)$/i.exec(ttStr(code));
    if (m) max = Math.max(max, Number(m[1]));
  };
  ttRows(ttEmp()).forEach(function (r) { bump(r[E_CODE]); });
  ttRows(ttAtt()).forEach(function (r) { bump(r[A_CODE]); });
  var n = max + 1;
  var code = 'EMP-' + (n < 1000 ? ('00' + n).slice(-3) : String(n));
  var row = [code, name, ttRand(8), ST_ACTIVE, '', '', '', new Date().toISOString()];
  ttEmp().appendRow(row);
  ttProps().setProperty('emp_seq', String(n));
  return { ok: true, employee: ttEmpPublic(row) };
}

/** Удаление сотрудника: строка из листа «Сотрудники» убирается, его отметки остаются для табеля. */
function ttDeleteEmployee(p) {
  var f = ttFindEmp(p.code);
  if (!f) return { ok: false, error: 'not_found' };
  var m = /^EMP-(\d+)$/i.exec(ttStr(f.r[E_CODE]));
  if (m) {
    var props = ttProps();
    props.setProperty('emp_seq', String(Math.max(Number(props.getProperty('emp_seq') || 0), Number(m[1]))));
  }
  f.sh.deleteRow(f.row);
  return { ok: true, code: ttStr(f.r[E_CODE]), name: ttStr(f.r[E_NAME]) };
}
function ttUpdateEmployee(p) {
  var f = ttFindEmp(p.code);
  if (!f) return { ok: false, error: 'not_found' };
  if (p.name !== undefined) {
    var nm = ttStr(p.name).slice(0, 80);
    if (!nm) return { ok: false, error: 'name_required' };
    f.r[E_NAME] = nm;
  }
  if (p.status !== undefined) {
    if (p.status !== ST_ACTIVE && p.status !== ST_BLOCKED) return { ok: false, error: 'bad_status' };
    f.r[E_STATUS] = p.status;
  }
  f.r[E_UPD] = new Date().toISOString();
  f.sh.getRange(f.row, 1, 1, HEAD_EMP.length).setValues([f.r.slice(0, HEAD_EMP.length)]);
  return { ok: true, employee: ttEmpPublic(f.r) };
}
/** Новый QR-ключ: старый QR перестаёт работать, телефон отвязывается. */
function ttRegenKey(p) {
  var f = ttFindEmp(p.code);
  if (!f) return { ok: false, error: 'not_found' };
  f.r[E_KEY] = ttRand(8);
  f.r[E_DEVICE] = ''; f.r[E_BOUND] = ''; f.r[E_SECRET] = '';
  f.r[E_UPD] = new Date().toISOString();
  f.sh.getRange(f.row, 1, 1, HEAD_EMP.length).setValues([f.r.slice(0, HEAD_EMP.length)]);
  return { ok: true, employee: ttEmpPublic(f.r) };
}

/* ================= привязка телефона ================= */
function ttRegister(p) {
  var f = ttFindEmp(p.code);
  if (!f) return { ok: false, error: 'unknown_code' };
  var r = f.r;
  if (ttStr(r[E_KEY]) !== ttStr(p.key).toUpperCase()) return { ok: false, error: 'old_qr' };
  if (ttStr(r[E_STATUS]) === ST_BLOCKED) return { ok: false, error: 'blocked' };
  var secret = ttStr(r[E_SECRET]);
  if (secret) {
    /* тот же телефон сканирует код повторно — просто подтверждаем */
    if (ttStr(p.secret) && ttStr(p.secret) === secret) {
      return { ok: true, repeat: true, code: ttStr(r[E_CODE]), name: ttStr(r[E_NAME]), secret: secret, boundAt: ttWhen(r[E_BOUND]) };
    }
    return { ok: false, error: 'used', boundAt: ttWhen(r[E_BOUND]) };
  }
  secret = ttSecret();
  var now = new Date();
  r[E_DEVICE] = ttStr(p.device).slice(0, 60) || 'Телефон';
  r[E_BOUND] = now.toISOString();
  r[E_SECRET] = secret;
  r[E_UPD] = now.toISOString();
  f.sh.getRange(f.row, 1, 1, HEAD_EMP.length).setValues([r.slice(0, HEAD_EMP.length)]);
  return { ok: true, first: true, code: ttStr(r[E_CODE]), name: ttStr(r[E_NAME]), secret: secret, boundAt: ttWhen(now) };
}

/* ================= отметка ================= */
function ttHaversine(lat1, lon1, lat2, lon2) {
  var R = 6371000, toR = Math.PI / 180;
  var dLat = (lat2 - lat1) * toR, dLon = (lon2 - lon1) * toR;
  var a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1 * toR) * Math.cos(lat2 * toR) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
  return Math.round(2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
}

function ttPunch(p) {
  var type = p.type === 'out' ? 'out' : (p.type === 'in' ? 'in' : '');
  if (!type) return { ok: false, error: 'bad_type' };
  var f = ttFindEmp(p.code);
  if (!f) return { ok: false, error: 'not_registered' };
  var r = f.r;
  var secret = ttStr(r[E_SECRET]);
  if (!secret || secret !== ttStr(p.secret)) return { ok: false, error: 'not_registered' };
  if (ttStr(r[E_STATUS]) === ST_BLOCKED) return { ok: false, error: 'blocked' };

  var code = ttStr(r[E_CODE]), name = ttStr(r[E_NAME]);
  var typeRu = type === 'out' ? 'выход' : 'вход';
  var now = new Date();

  /* повторный скан того же постера */
  var att = ttAtt();
  var last = ttLastPunch(att, code);
  if (last && last.type === typeRu && now.getTime() - last.ts.getTime() < DUP_WINDOW_MS) {
    var dup = ttPunchReply(type, name, code, last.ts, last.zone, last.distance, true);
    dup.stats = ttSafeStats(code, now);
    return dup;
  }

  var lat = ttNum(p.lat), lng = ttNum(p.lng), acc = ttNum(p.acc);
  var sett = ttSettings();
  var distance = '', zone;
  if (lat === null || lng === null) zone = 'без координат';
  else if (sett.lat === null || sett.lng === null) zone = 'не настроена';
  else {
    distance = ttHaversine(sett.lat, sett.lng, lat, lng);
    zone = distance <= (sett.radius || 100) ? 'в зоне' : 'вне зоны';
  }

  att.appendRow([ttFmt(now, 'dd.MM.yyyy'), ttFmt(now, 'HH:mm:ss'), code, name, typeRu,
    lat === null ? '' : lat, lng === null ? '' : lng, acc === null ? '' : Math.round(acc),
    distance, zone, SRC_QR, ttStr(r[E_DEVICE]), now.toISOString(), '']);

  if ((zone === 'вне зоны' || zone === 'без координат') && sett.tgOutZone !== '0') {
    ttTgSafe((type === 'in' ? '🟢 Вход' : '🔵 Выход') + ' <b>' + ttHtml(name) + '</b> в ' + ttFmt(now, 'HH:mm') + ' — ' +
      (zone === 'вне зоны' ? '⚠️ вне рабочего места, ' + distance + ' м' : '⚠️ без геопозиции'));
  }

  var reply = ttPunchReply(type, name, code, now, zone, distance, false, last);
  reply.stats = ttSafeStats(code, now);
  return reply;
}

/* ================= статистика сотрудника за месяц ================= */
/** Статистика никогда не должна мешать отметке: при любой ошибке просто не показываем её. */
function ttSafeStats(code, now) {
  try { return ttMonthStats(code, now); } catch (err) { return null; }
}

/** Пары «вход — выход» по тем же правилам, что и табель в админке. */
function ttPairs(punches, now) {
  var out = [], open = null;
  var today = ttFmt(now, 'yyyy-MM-dd');
  punches.forEach(function (r) {
    if (r.type === 'in') {
      if (open) out.push({ in: open, out: null, broken: 'no-out' });
      open = r;
    } else if (r.source === SRC_AUTO) {
      if (open) { out.push({ in: open, out: r, broken: 'auto' }); open = null; }
    } else if (open && (r.day === open.day || r.ts - open.ts < 16 * 3600000)) {
      out.push({ in: open, out: r });
      open = null;
    } else {
      if (open) { out.push({ in: open, out: null, broken: 'no-out' }); open = null; }
      out.push({ in: null, out: r, broken: 'no-in' });
    }
  });
  if (open) out.push({ in: open, out: null, broken: open.day === today ? 'open' : 'no-out' });
  return out;
}

function ttMonthStats(code, now) {
  var sett = ttSettings();
  var lunch = Number(sett.lunchMinutes) || 0;
  var tol = Number(sett.lateTolerance) || 0;
  var monthKey = ttFmt(now, 'yyyy-MM');
  var today = ttFmt(now, 'yyyy-MM-dd');

  var all = [];
  ttRows(ttAtt()).forEach(function (row) {
    if (ttStr(row[A_CODE]) !== code || ttVoid(row)) return;
    var ts = ttParseTs(row);
    if (!ts) return;
    all.push({ ts: ts.getTime(), day: ttFmt(ts, 'yyyy-MM-dd'), type: ttStr(row[A_TYPE]) === 'выход' ? 'out' : 'in', source: ttStr(row[A_SRC]) });
  });
  all.sort(function (a, b) { return a.ts - b.ts; });
  var firstDay = all.length ? all[0].day : today;

  var hoursOf = function (p) {
    var h = (p.out.ts - p.in.ts) / 3600000;
    if (h > 6 && lunch > 0) h -= lunch / 60;
    return h > 0 ? h : 0;
  };
  var pairs = ttPairs(all, now).filter(function (p) { return (p.in || p.out).day.slice(0, 7) === monthKey; });

  var hours = 0, shifts = 0, forgotten = 0, perDay = {}, firstIn = {}, todayClosed = false;
  pairs.forEach(function (p) {
    var d = (p.in || p.out).day;
    if (p.in && p.out && !p.broken) {
      var h = hoursOf(p);
      hours += h; shifts++;
      perDay[d] = (perDay[d] || 0) + h;
      if (d === today) todayClosed = true;
    }
    if (p.broken === 'auto' || p.broken === 'no-out') forgotten++;
    if (p.in && (!firstIn[d] || p.in.ts < firstIn[d])) firstIn[d] = p.in.ts;
  });
  if (pairs.some(function (p) { return (p.in || p.out).day === today && p.broken === 'open'; })) todayClosed = false;

  var late = 0;
  Object.keys(firstIn).forEach(function (d) {
    var t = new Date(firstIn[d]);
    var sc = ttDaySched(sett, ttFmt(t, 'u'));
    if (!sc) return; /* в выходной опозданий не бывает */
    if (ttMin(ttFmt(t, 'HH:mm')) > sc.startMin + tol) late++;
  });

  /* недоработка по дням: норма каждого рабочего дня по графику */
  var under = 0, workdays = 0, normTotal = 0;
  var parts = monthKey.split('-');
  var d0 = new Date(Number(parts[0]), Number(parts[1]) - 1, 1, 12);
  for (var d = new Date(d0); ttFmt(d, 'yyyy-MM') === monthKey; d.setDate(d.getDate() + 1)) {
    var key = ttFmt(d, 'yyyy-MM-dd');
    if (key > today) break;
    if (key < firstDay) continue;
    if (key === today && !todayClosed) continue;
    var dayNorm = ttDayNorm(ttDaySched(sett, ttFmt(d, 'u')), lunch);
    if (!dayNorm) continue;
    workdays++;
    normTotal += dayNorm;
    under += Math.max(0, dayNorm - (perDay[key] || 0));
  }

  var r1 = function (x) { return Math.round(x * 10) / 10; };
  return {
    month: Number(parts[1]), year: Number(parts[0]),
    hours: r1(hours), shifts: shifts, late: late, forgotten: forgotten,
    under: r1(under), norm: r1(normTotal), workdays: workdays
  };
}

function ttPunchReply(type, name, code, ts, zone, distance, duplicate, prev) {
  var out = {
    ok: true, type: type, name: name, code: code, duplicate: !!duplicate,
    date: ttFmt(ts, 'dd.MM.yyyy'), time: ttFmt(ts, 'HH:mm'),
    zone: zone, distance: distance === '' || distance === null ? null : Number(distance)
  };
  /* подсказка сотруднику: забыл отметить выход вчера / выход без входа */
  if (!duplicate && prev) {
    if (type === 'in' && prev.type === 'вход') out.warning = 'prev_open';
    if (type === 'out' && prev.type === 'выход') out.warning = 'no_in';
  } else if (!duplicate && !prev && type === 'out') out.warning = 'no_in';
  return out;
}

function ttVoid(row) { return ttStr(row[A_SRC]) === SRC_VOID; }
function ttParseTs(row) {
  var iso = row[A_ISO];
  if (iso instanceof Date) return iso;
  if (iso) { var d = new Date(String(iso)); if (!isNaN(d.getTime())) return d; }
  return null;
}

function ttLastPunch(att, code) {
  var data = ttRows(att);
  for (var i = data.length - 1; i >= 0; i--) {
    if (ttStr(data[i][2]) !== code || ttVoid(data[i])) continue;
    var ts = ttParseTs(data[i]);
    if (!ts) continue;
    return { ts: ts, type: ttStr(data[i][4]), zone: ttStr(data[i][9]), distance: ttNum(data[i][8]), source: ttStr(data[i][A_SRC]) };
  }
  return null;
}

/* ================= для администратора ================= */
/** Кто сейчас на работе: последняя отметка каждого сотрудника. */
function ttBoard() {
  var last = {};
  ttRows(ttAtt()).forEach(function (row) {
    var code = ttStr(row[2]);
    var ts = ttParseTs(row);
    if (!code || !ts || ttVoid(row)) return;
    if (!last[code] || ts.getTime() >= last[code].ts.getTime()) {
      last[code] = { ts: ts, type: ttStr(row[4]), zone: ttStr(row[9]), distance: ttNum(row[8]), source: ttStr(row[A_SRC]) };
    }
  });
  var rows = ttEmployeeList().map(function (e) {
    var l = last[e.code];
    return {
      code: e.code, name: e.name, status: e.status, bound: e.bound, device: e.device,
      onShift: !!(l && l.type === 'вход'),
      lastType: l ? (l.type === 'выход' ? 'out' : 'in') : '',
      lastIso: l ? l.ts.toISOString() : '',
      lastText: l ? ttFmt(l.ts, 'dd.MM.yyyy HH:mm') : '',
      zone: l ? l.zone : '',
      distance: l ? l.distance : null,
      autoClosed: !!(l && l.source === SRC_AUTO)
    };
  });
  rows.sort(function (a, b) {
    if (a.onShift !== b.onShift) return a.onShift ? -1 : 1;
    return String(b.lastIso).localeCompare(String(a.lastIso));
  });
  return { ok: true, rows: rows, now: new Date().toISOString() };
}

/** Все отметки за период — для табеля. */
function ttRead(p) {
  var from = p.from ? new Date(String(p.from)) : null;
  var to = p.to ? new Date(String(p.to)) : null;
  var out = [];
  ttRows(ttAtt()).forEach(function (row, i) {
    var ts = ttParseTs(row);
    if (!ts || ttVoid(row)) return;
    if (from && !isNaN(from) && ts < from) return;
    if (to && !isNaN(to) && ts > to) return;
    out.push({
      code: ttStr(row[2]), name: ttStr(row[3]),
      type: ttStr(row[4]) === 'выход' ? 'out' : 'in',
      ts: ts.toISOString(),
      lat: ttNum(row[5]), lng: ttNum(row[6]), accuracy: ttNum(row[7]), distance: ttNum(row[8]),
      zone: ttStr(row[9]), device: ttStr(row[11]),
      row: i + 2, source: ttStr(row[A_SRC]), note: ttStr(row[A_NOTE])
    });
  });
  out.sort(function (a, b) { return a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0; });
  return { ok: true, rows: out };
}

/* ================= правки администратора ================= */
/** Отметка, добавленная администратором (забыл отметиться, сел телефон и т.п.). */
function ttAddPunch(p) {
  var f = ttFindEmp(p.code);
  if (!f) return { ok: false, error: 'not_found' };
  var type = p.type === 'out' ? 'out' : (p.type === 'in' ? 'in' : '');
  if (!type) return { ok: false, error: 'bad_type' };
  var ts = new Date(ttStr(p.ts));
  if (isNaN(ts.getTime())) return { ok: false, error: 'bad_time' };
  if (ts.getTime() > Date.now() + 5 * 60 * 1000) return { ok: false, error: 'future_time' };
  var note = ttStr(p.note).slice(0, 200);
  ttAtt().appendRow([ttFmt(ts, 'dd.MM.yyyy'), ttFmt(ts, 'HH:mm:ss'), ttStr(f.r[E_CODE]), ttStr(f.r[E_NAME]),
    type === 'out' ? 'выход' : 'вход', '', '', '', '', 'вручную', SRC_ADMIN, '', ts.toISOString(),
    'Добавил администратор' + (note ? ': ' + note : '')]);
  return { ok: true };
}

/** Аннулировать отметку: строка остаётся в таблице, но не учитывается. */
function ttVoidPunch(p) {
  var sh = ttAtt();
  var row = Number(p.row);
  if (!row || row < 2 || row > sh.getLastRow()) return { ok: false, error: 'not_found' };
  var r = sh.getRange(row, 1, 1, HEAD_ATT.length).getValues()[0];
  var ts = ttParseTs(r);
  /* защита: строка могла сместиться, если таблицу правили руками */
  if (!ts || ts.toISOString() !== ttStr(p.ts) || ttStr(r[A_CODE]) !== ttStr(p.code)) return { ok: false, error: 'row_changed' };
  if (ttVoid(r)) return { ok: true };
  var note = ttStr(p.note).slice(0, 200);
  sh.getRange(row, A_SRC + 1).setValue(SRC_VOID);
  sh.getRange(row, A_NOTE + 1).setValue('Аннулировано администратором ' + ttFmt(new Date(), 'dd.MM.yyyy HH:mm') +
    (note ? ': ' + note : '') + (ttStr(r[A_NOTE]) ? ' | ' + ttStr(r[A_NOTE]) : ''));
  return { ok: true };
}

/* ================= настройки для админки ================= */
function ttSettingsFull() {
  var s = ttSettings();
  var props = ttProps();
  s.tgToken = !!props.getProperty('tg_token');
  s.tgChat = props.getProperty('tg_chat_name') || '';
  s.tgLinked = !!props.getProperty('tg_chat');
  s.lastBackup = ttWhen(props.getProperty('last_backup'));
  s.lastBackupUrl = props.getProperty('last_backup_url') || '';
  s.lastTick = ttWhen(props.getProperty('last_tick'));
  s.viewerConfigured = !!props.getProperty('viewer_hash');
  s.viewerSince = ttWhen(props.getProperty('viewer_since'));
  s.viewerInvitePending = !!props.getProperty('viewer_invite');
  try {
    s.automation = ScriptApp.getProjectTriggers().some(function (t) { return t.getHandlerFunction() === 'ttTick'; });
  } catch (err) {
    s.automation = null; /* доступ к расписанию ещё не разрешён */
  }
  return s;
}

/* ================= резервные копии ================= */
function ttBackup() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var it = DriveApp.getFoldersByName(BACKUP_FOLDER);
  var folder = it.hasNext() ? it.next() : DriveApp.createFolder(BACKUP_FOLDER);
  var name = ss.getName() + ' — копия ' + ttFmt(new Date(), 'yyyy-MM-dd HH:mm');
  var copy = DriveApp.getFileById(ss.getId()).makeCopy(name, folder);
  /* храним последние BACKUP_KEEP копий */
  var files = [], fi = folder.getFiles();
  while (fi.hasNext()) files.push(fi.next());
  files.sort(function (a, b) { return b.getDateCreated().getTime() - a.getDateCreated().getTime(); });
  files.slice(BACKUP_KEEP).forEach(function (f) { f.setTrashed(true); });
  var props = ttProps();
  props.setProperty('last_backup', new Date().toISOString());
  props.setProperty('last_backup_url', copy.getUrl());
  return { name: name, url: copy.getUrl() };
}
function ttBackupReply() {
  try {
    var b = ttBackup();
    return { ok: true, name: b.name, url: b.url };
  } catch (err) {
    return { ok: false, error: 'needs_authorization', detail: String(err && err.message || err) };
  }
}
/** Запускается по расписанию раз в неделю. */
function ttWeeklyBackup() {
  try { ttBackup(); } catch (err) { ttTgSafe('⚠️ Не удалось сделать резервную копию таблицы: ' + ttHtml(String(err && err.message || err))); }
}

/* ================= Telegram ================= */
function ttHtml(s) { return String(s === null || s === undefined ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
function ttTgApi(method, payload) {
  var token = ttProps().getProperty('tg_token');
  if (!token) throw new Error('tg_not_configured');
  var res = UrlFetchApp.fetch('https://api.telegram.org/bot' + token + '/' + method, {
    method: 'post', contentType: 'application/json', payload: JSON.stringify(payload || {}), muteHttpExceptions: true
  });
  var data = JSON.parse(res.getContentText() || '{}');
  if (!data.ok) throw new Error('tg_error: ' + (data.description || res.getResponseCode()));
  return data.result;
}
function ttTgSend(text) {
  var chat = ttProps().getProperty('tg_chat');
  if (!chat) throw new Error('tg_not_linked');
  return ttTgApi('sendMessage', { chat_id: chat, text: text, parse_mode: 'HTML', disable_web_page_preview: true });
}
/** Уведомление, которое никогда не ломает основную работу (отметку сотрудника и т.п.). */
function ttTgSafe(text) {
  var props = ttProps();
  if (!props.getProperty('tg_token') || !props.getProperty('tg_chat')) return false;
  try { ttTgSend(text); return true; } catch (err) { return false; }
}
/** Находит чат, в котором администратор написал боту, и запоминает его. */
function ttTgLink() {
  var updates;
  try { updates = ttTgApi('getUpdates', { allowed_updates: ['message'] }); }
  catch (err) {
    var m = String(err && err.message || err);
    if (/not_configured/.test(m)) return { ok: false, error: 'tg_not_configured' };
    if (/Unauthorized|401|Not Found|404/.test(m)) return { ok: false, error: 'bad_tg_token' };
    if (/permission|authoriz|разреш/i.test(m)) return { ok: false, error: 'needs_authorization', detail: m };
    return { ok: false, error: m };
  }
  var chat = null;
  (updates || []).forEach(function (u) { if (u.message && u.message.chat) chat = u.message.chat; });
  if (!chat) return { ok: false, error: 'tg_no_messages' };
  var name = chat.title || [chat.first_name, chat.last_name].filter(Boolean).join(' ') || chat.username || String(chat.id);
  var props = ttProps();
  props.setProperty('tg_chat', String(chat.id));
  props.setProperty('tg_chat_name', name);
  ttTgSend('✅ Уведомления учёта рабочего времени подключены к этому чату.');
  return { ok: true, chat: name };
}
function ttTgTest() {
  try { ttTgSend('🔔 Проверка: уведомления работают.'); return { ok: true }; }
  catch (err) { return { ok: false, error: String(err && err.message || err) }; }
}

/* ================= автоматика по расписанию ================= */
function ttMin(hm) { var m = /^(\d{1,2}):(\d{2})$/.exec(String(hm || '')); return m ? Number(m[1]) * 60 + Number(m[2]) : null; }

/** График на день недели u (1 — пн … 7 — вс): { start:'08:00', end:'17:00', startMin, endMin } или null, если выходной. */
function ttDaySched(sett, u) {
  u = String(u);
  var start = null, end = null;
  if (sett.schedule) {
    String(sett.schedule).split(';').forEach(function (part) {
      var m = /^([1-7])=(\d{1,2}:\d{2})-(\d{1,2}:\d{2})$/.exec(part);
      if (m && m[1] === u) { start = m[2]; end = m[3]; }
    });
  } else if (String(sett.workDays || '').indexOf(u) >= 0) {
    start = sett.workStart; end = sett.workEnd;
  }
  if (!start || ttMin(start) === null || ttMin(end) === null) return null;
  return { start: start, end: end, startMin: ttMin(start), endMin: ttMin(end) };
}
/** Норма часов за день по графику: длительность минус обед, если день длиннее 6 часов. */
function ttDayNorm(sched, lunch) {
  if (!sched || sched.endMin <= sched.startMin) return 0;
  var h = (sched.endMin - sched.startMin) / 60;
  if (h > 6 && lunch > 0) h -= lunch / 60;
  return h;
}

/** Ставит расписание: проверка каждые 15 минут и резервная копия по воскресеньям в 3:00. */
function installAutomation() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    var h = t.getHandlerFunction();
    if (h === 'ttTick' || h === 'ttWeeklyBackup') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('ttTick').timeBased().everyMinutes(15).create();
  ScriptApp.newTrigger('ttWeeklyBackup').timeBased().onWeekDay(ScriptApp.WeekDay.SUNDAY).atHour(3).create();
  /* вызываем без перехвата ошибок, чтобы редактор сразу запросил доступ к Диску и к внешним сервисам */
  DriveApp.getRootFolder();
  UrlFetchApp.fetch('https://api.telegram.org/', { muteHttpExceptions: true });
  return 'Автоматика установлена';
}
function ttInstallReply() {
  try { installAutomation(); return { ok: true, settings: ttSettingsFull() }; }
  catch (err) { return { ok: false, error: 'needs_authorization', detail: String(err && err.message || err) }; }
}

/** Каждые 15 минут: автозакрытие забытых смен, «кто не пришёл», вечерняя сводка. */
function ttTick() {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(30000)) return;
  try { ttTickAt(new Date()); } finally { try { lock.releaseLock(); } catch (ignore) {} }
}

function ttTickAt(now) {
  var props = ttProps();
  props.setProperty('last_tick', now.toISOString());
  var sett = ttSettings();
  var today = ttFmt(now, 'yyyy-MM-dd');
  var nowMin = ttMin(ttFmt(now, 'HH:mm'));
  var sched = ttDaySched(sett, ttFmt(now, 'u'));
  var workday = !!sched;
  var out = {};

  /* 1. Ночью закрываем смены, у которых нет выхода за прошлые дни */
  if (props.getProperty('autoclose_day') !== today) {
    props.setProperty('autoclose_day', today);
    out.autoClosed = ttAutoClose(now);
    if (out.autoClosed.length && sett.tgDaily !== '0') {
      ttTgSafe('🌙 Не отметили выход (смена закрыта автоматически, часы не засчитаны — поправьте в табеле):\n' +
        out.autoClosed.map(function (x) { return '• ' + ttHtml(x.name) + ' — вход ' + x.when; }).join('\n'));
    }
  }

  var emps = ttEmployeeList().filter(function (e) { return e.status !== ST_BLOCKED && e.bound; });
  var start = sched ? sched.startMin : null, end = sched ? sched.endMin : null;

  /* 2. Кто не пришёл к началу дня (с учётом допуска на опоздание) */
  if (workday && start !== null && nowMin >= start + (Number(sett.lateTolerance) || 0) && props.getProperty('absent_day') !== today) {
    props.setProperty('absent_day', today);
    var dayIn = ttTodayPunches(now);
    out.absent = emps.filter(function (e) { return !dayIn[e.code] || !dayIn[e.code].firstIn; }).map(function (e) { return e.name; });
    if (out.absent.length && sett.tgAbsent !== '0') {
      ttTgSafe('⏰ К ' + sched.start + ' не отметили вход (' + out.absent.length + ' из ' + emps.length + '):\n' +
        out.absent.map(function (n) { return '• ' + ttHtml(n); }).join('\n'));
    }
  }

  /* 3. Сводка через час после конца рабочего дня */
  if (workday && end !== null && nowMin >= end + 60 && props.getProperty('daily_day') !== today) {
    props.setProperty('daily_day', today);
    out.daily = ttDailySummary(now, sett, emps);
    if (sett.tgDaily !== '0') ttTgSafe(out.daily);
  }
  return out;
}

/** Первая/последняя отметка каждого сотрудника за сегодня. */
function ttTodayPunches(now) {
  var today = ttFmt(now, 'yyyy-MM-dd'), res = {};
  ttRows(ttAtt()).forEach(function (row) {
    var ts = ttParseTs(row);
    if (!ts || ttVoid(row) || ttFmt(ts, 'yyyy-MM-dd') !== today) return;
    var code = ttStr(row[A_CODE]);
    var x = res[code] = res[code] || { firstIn: null, last: null, outZone: false };
    var type = ttStr(row[A_TYPE]);
    if (type === 'вход' && (!x.firstIn || ts < x.firstIn)) x.firstIn = ts;
    if (!x.last || ts >= x.last.ts) x.last = { ts: ts, type: type };
    if (ttStr(row[A_ZONE]) === 'вне зоны' || ttStr(row[A_ZONE]) === 'без координат') x.outZone = true;
  });
  return res;
}

function ttDailySummary(now, sett, emps) {
  var t = ttTodayPunches(now);
  var sc = ttDaySched(sett, ttFmt(now, 'u'));
  var start = sc ? sc.startMin : null, tol = Number(sett.lateTolerance) || 0;
  var came = [], late = [], absent = [], still = [], zone = [];
  emps.forEach(function (e) {
    var x = t[e.code];
    if (!x || !x.firstIn) { absent.push(e.name); return; }
    came.push(e.name);
    var inMin = ttMin(ttFmt(x.firstIn, 'HH:mm'));
    if (start !== null && inMin > start + tol) late.push(e.name + ' (' + ttFmt(x.firstIn, 'HH:mm') + ')');
    if (x.last && x.last.type === 'вход') still.push(e.name);
    if (x.outZone) zone.push(e.name);
  });
  var lines = ['📋 <b>Итоги дня ' + ttFmt(now, 'dd.MM.yyyy') + '</b>', 'Пришли: ' + came.length + ' из ' + emps.length];
  function block(title, list) { if (list.length) lines.push(title + '\n' + list.map(function (n) { return '• ' + ttHtml(n); }).join('\n')); }
  block('⏰ Опоздали:', late);
  block('❌ Не пришли:', absent);
  block('📍 Отметки вне зоны или без геопозиции:', zone);
  block('🕘 Ещё не отметили выход:', still);
  return lines.join('\n');
}

/** Закрывает смены без выхода за прошлые дни. Выход ставится через секунду после входа: часы = 0. */
function ttAutoClose(now) {
  var today = ttFmt(now, 'yyyy-MM-dd');
  var last = {};
  ttRows(ttAtt()).forEach(function (row) {
    var ts = ttParseTs(row);
    var code = ttStr(row[A_CODE]);
    if (!ts || !code || ttVoid(row)) return;
    if (!last[code] || ts.getTime() >= last[code].ts.getTime()) last[code] = { ts: ts, type: ttStr(row[A_TYPE]), name: ttStr(row[A_NAME]) };
  });
  var closed = [], att = ttAtt();
  Object.keys(last).forEach(function (code) {
    var l = last[code];
    if (l.type !== 'вход' || ttFmt(l.ts, 'yyyy-MM-dd') >= today) return;
    var ts = new Date(l.ts.getTime() + 1000);
    att.appendRow([ttFmt(ts, 'dd.MM.yyyy'), ttFmt(ts, 'HH:mm:ss'), code, l.name, 'выход', '', '', '', '', '', SRC_AUTO, '',
      ts.toISOString(), 'Выход не отмечен — смена закрыта автоматически']);
    closed.push({ code: code, name: l.name, when: ttFmt(l.ts, 'dd.MM HH:mm') });
  });
  return closed;
}

// Три независимых пути к одному и тому же бэкенду (схема из Дойла):
// - PHP-прокси /sb на самом сайте (reg.ru) — основной для HTTP/RPC: на мобильном
//   интернете (в частности МТС) ТСПУ режет или замораживает TLS к Timeweb VPS,
//   а соединение с самим сайтом у браузера уже открыто — по нему загрузилась страница;
// - прямой API на Timeweb VPS — запасной для HTTP и единственный для websocket (realtime);
// - gw через Cloudflare — быстрый путь при VPN и из-за границы.
window.SUPABASE_HOSTS = [
  "https://vyatkapoker.ru/sb",   // PHP-прокси на самом сайте (sb/) — основной для HTTP/RPC
  "https://api.vyatkapoker.ru",  // свой Supabase напрямую — fallback и websocket (realtime)
  "https://gw.vyatkapoker.ru"    // тот же бэкенд через Cloudflare — быстрый путь при VPN / из-за границы
];
// Websocket (realtime) через PHP-прокси не ходит — админка и дисплей открывают
// клиент supabase-js на прямом хосте, а все HTTP-запросы всё равно идут через sbFetchFailover.
window.SUPABASE_DIRECT_URL = window.SUPABASE_HOSTS.find(h => !h.endsWith('/sb') && !h.includes('//gw.')) || window.SUPABASE_HOSTS[0];
window.SUPABASE_URL = (() => {
  try {
    const s = localStorage.getItem('vp_sb_host3');
    if (window.SUPABASE_HOSTS.filter(h => !h.includes('//gw.')).includes(s)) return s;
  } catch(_){}
  return window.SUPABASE_HOSTS[0];
})();
// ANON_KEY из `node deploy/gen-keys.mjs` — тот же, что уехал в /opt/vyatka/.env.
// Ключ публичный по назначению: он уходит в браузер каждому игроку, и всё, что
// им можно, ограничено RLS. Секретный — SERVICE_ROLE_KEY, он живёт только на
// сервере и в репозиторий не попадает никогда.
window.SUPABASE_ANON_KEY = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJyb2xlIjoiYW5vbiIsImlzcyI6InN1cGFiYXNlIiwiaWF0IjoxNzg5OTQ1MzM3LCJleHAiOjIxMDUzMDUzMzd9.oV8xwj1bBXYc6DwH_9GfmPRiIGd6BtNMoCy4dTS72uI";
if (window.SUPABASE_ANON_KEY.indexOf("PASTE_") === 0) {
  // Иначе первый же запрос падает с невнятным 401, и полчаса уходит на поиск
  // опечатки там, где ключ просто не вставили.
  console.error("[vyatka] SUPABASE_ANON_KEY не заполнен — см. deploy/README.md, шаг 2");
}

// ── Вход игрока ───────────────────────────────────────────────────────────────
// id приложения VK ID (id.vk.com → «Мои приложения» → ваше приложение). Число
// публичное — оно и так уходит в браузер вместе с кнопкой входа; секрет
// приложения в браузере не нужен вовсе, обмен кода делает SDK по PKCE.
//
// Тот же id надо положить в app_secrets('vk_client_id') на сервере: сервер
// спрашивает у VK, кому принадлежит присланный токен, и сверяет ответ со своим
// id. Разъехались — вход отвечает auth_token_invalid, а причина выглядит как
// «VK сломался». Ноль здесь = кнопка VK не показывается вовсе.
window.VP_VKID_APP = 54782171;

// ── Карта таблиц ──────────────────────────────────────────────────────────────
// Переезд состоялся: инсталляция своя, имена таблиц свои — те, что заводит
// migrations/001_init.sql. Префикс doyle_ остался в истории вместе с общей базой.
//
// branch отделял вятские комнаты от дойловских в общей таблице rooms. В своей
// базе чужих комнат нет, колонки branch тоже нет — null выключает фильтр.
window.VP_ROOMS_BRANCH = null;

window.VP_TABLES = {
  rooms: "rooms",
  profiles: "profiles",
  operators: "tournament_operators",
  tournaments: "tournaments",
  registrations: "registrations",
  players: "players",
  // Итоги турниров — хранилище CRM (migrations/004_results.sql).
  results: "tournament_results",
  resultPlayers: "tournament_result_players",
};

// ── Макеты турниров ──────────────────────────────────────────────────────────
// Своя таблица (migrations/003_blueprints.sql). Пока таблицы Вятки не было,
// макеты жили служебной строкой в общей rooms — этот путь в админке ещё
// поддержан, но включается только через VP_BLUEPRINTS_ROOM, и здесь он выключен.
window.VP_BLUEPRINTS = "tournament_blueprints";
window.VP_BLUEPRINTS_ROOM = null;

// Редакция документов клуба, под которой игрок впервые дал согласие. Нужна для
// журнала и аудита; само приложение спрашивает согласие только один раз.
window.VP_CONSENT_VERSION = "1.0";

// Drop-in fetch for supabase-js: createClient(url, key, { global: { fetch: window.sbFetchFailover } }).
// Tries the current host, fails over to the other on a timeout / connection error, swapping the
// host in the request URL. The whole BODY is read under the timeout (the throttle slows the body,
// not the headers), then handed back as a buffered Response so the SDK never re-reads a slow stream.
// ── Server clock sync ─────────────────────────────────────────────────────────
// levelEndAt в rooms.state — абсолютный timestamp, записанный часами админского
// устройства; дисплей считает остаток своими часами. Сбитые на десятки секунд часы
// ТВ/мини-ПК напрямую искажают таймер уровня. Оцениваем offset (server − local)
// через RPC server_time_ms с поправкой на RTT/2 и отдаём скорректированное время.
window.__serverClockOffsetMs = 0;
window.serverNowMs = function(){ return Math.round(Date.now() + window.__serverClockOffsetMs); };
window.syncServerClock = async function(){
  try{
    const t0 = Date.now();
    const resp = await window.sbFetchFailover(window.SUPABASE_URL + '/rest/v1/rpc/server_time_ms', {
      method: 'POST',
      headers: { 'apikey': window.SUPABASE_ANON_KEY, 'Authorization': 'Bearer ' + window.SUPABASE_ANON_KEY, 'Content-Type': 'application/json' },
      body: '{}'
    });
    const t1 = Date.now();
    if (!resp.ok) return false;
    const rtt = t1 - t0;
    if (rtt > 5000) return false;                 // слишком шумное измерение — не доверяем
    const serverMs = Number(await resp.text());
    if (!Number.isFinite(serverMs) || serverMs < 1000000000000) return false;
    window.__serverClockOffsetMs = serverMs - (t0 + rtt / 2);
    return true;
  }catch(_){ return false; }
};

window.__sbHostBadUntil = {};
window.sbFetchFailover = async function(input, init) {
  init = init || {};
  const urlStr = (typeof input === 'string') ? input : (input && input.url) || '';
  const curHost = window.SUPABASE_HOSTS.find(h => urlStr.indexOf(h) === 0);
  if (!curHost) return fetch(input, init);            // not one of our hosts — passthrough
  const path = urlStr.slice(curHost.length);
  const method = (init.method || (typeof input !== 'string' && input.method) || 'GET').toUpperCase();
  // Читающие RPC, вход и обновление токена идут через POST, но ничего не ломают
  // при повторе на запасном хосте. Без этого списка зависший хост держал бы
  // загрузку профиля/рейтинга/входа 15 с и падал, не попробовав другие пути.
  const READ_RPCS = new Set([
    'server_time_ms', 'net_probe', 'try_acquire_room_lock',
    'vp_app_me', 'vp_app_rating', 'vp_app_player_public', 'vp_app_helper_search',
    'vp_app_final_excluded', 'vp_tournament_roster', 'vp_tournament_results',
    'vp_display_rooms', 'vp_final_roster', 'vp_final_excluded',
    'vp_levels_for', 'vp_operator_rooms', 'vp_room_players'
  ]);
  const rpcName = path.match(/^\/rest\/v1\/rpc\/([^?]+)(?:\?|$)/)?.[1];
  const retryable = /^\/auth\/v1\/token\b/.test(path) || (rpcName && READ_RPCS.has(rpcName));
  const isWrite = method !== 'GET' && method !== 'HEAD' && !retryable;
  const timeoutMs = isWrite ? 15000 : 8000;
  await window.__sbHostPick;
  // Хост, не ответивший хоть раз, минуту стоит в конце очереди: мобильная сеть
  // замораживает соединение с одним из хостов, и браузер шлёт туда следующие запросы.
  const now = Date.now(), bad = window.__sbHostBadUntil;
  const all = [window.SUPABASE_URL, ...window.SUPABASE_HOSTS.filter(h => h !== window.SUPABASE_URL)];
  const order = [...all.filter(h => !(bad[h] > now)), ...all.filter(h => bad[h] > now)];
  let lastErr;
  for (let i = 0; i < order.length; i++) {
    const base = order[i];
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    // Замороженное соединение не отдаёт даже заголовки — повторяемый запрос бросаем раньше
    const tHead = isWrite ? null : setTimeout(() => ctrl.abort(), 4000);
    try {
      const resp = await fetch(base + path, { ...init, signal: ctrl.signal });
      clearTimeout(tHead);
      const buf = await resp.arrayBuffer();           // read body under the same timeout
      clearTimeout(t);
      // 502/503/504 от /sb-прокси или 520–526 от Cloudflare — хост недоступен, пробуем следующий.
      const isGatewayErr = resp.status === 502 || resp.status === 503 || resp.status === 504 || (resp.status >= 520 && resp.status <= 526);
      if (!isWrite && isGatewayErr && i < order.length - 1) {
        bad[base] = Date.now() + 60000;
        if (base === window.SUPABASE_URL) {
          const next = window.SUPABASE_HOSTS.find(h => h !== base && !(bad[h] > Date.now()));
          if (next) window.SUPABASE_URL = next;
        }
        continue;
      }
      const h = new Headers(resp.headers);
      h.delete('content-encoding'); h.delete('content-length');  // body is already decoded
      if (base !== window.SUPABASE_URL) {
        window.SUPABASE_URL = base;
        if (!base.includes('//gw.')) { try { localStorage.setItem('vp_sb_host3', base); } catch(_){} }
      }
      // Null-body statuses (204/205/304/101/103) forbid ANY body — even an empty buffer throws
      // "Response with null body status cannot have body". PostgREST returns 204 on writes.
      const nullBody = [101, 103, 204, 205, 304].includes(resp.status);
      return new Response(nullBody ? null : buf, { status: resp.status, statusText: resp.statusText, headers: h });
    } catch(e) {
      clearTimeout(t); clearTimeout(tHead);
      lastErr = e;
      const isAbort = e && e.name === 'AbortError';   // our timeout fired (throttled/hung)
      const isNetwork = e instanceof TypeError;        // never connected (blocked / DNS)
      if (!isAbort && !isNetwork) throw e;             // real HTTP/business error — authoritative
      bad[base] = Date.now() + 60000;
      if (base === window.SUPABASE_URL) {
        const next = window.SUPABASE_HOSTS.find(h => h !== base && !(bad[h] > Date.now()));
        if (next) window.SUPABASE_URL = next;
      }
      if (isWrite && isAbort) throw e;                 // never retry a write that timed out mid-flight
      // else: try the next host
    }
  }
  throw lastErr || new Error('all_endpoints_unreachable');
};

// Выбор хоста при загрузке и после смены сети: спрашиваем все пути (включая Cloudflare gw)
// одновременно через net_probe(40000) (~23 КБ в gzip, выше 16 КБ порога ТСПУ).
// Основной (/sb) берём сразу, как только он ответил (или ждём его до 1,5 с);
// с VPN gw отдаёт 23 КБ быстрее РФ-хостов и забирает запросы на сессию (не закрепляясь в localStorage).
window.pickFastestHost = function() {
  const racers = window.SUPABASE_HOSTS.slice();
  const preferred = racers[0];
  const ctrls = racers.map(() => new AbortController());
  const answered = new Set();
  return new Promise(resolve => {
    let fallback = null, waited = false, preferredDown = false, failed = 0, settled = false;
    const choose = base => {
      if (settled) return;
      settled = true;
      racers.forEach(h => { if (!answered.has(h)) window.__sbHostBadUntil[h] = Date.now() + 60000; });
      if (base) {
        window.SUPABASE_URL = base;
        if (!base.includes('//gw.')) { try { localStorage.setItem('vp_sb_host3', base); } catch(_){} }
      }
      resolve();
    };
    setTimeout(() => { waited = true; if (fallback) choose(fallback); }, 1500);
    setTimeout(() => choose(fallback), 4500);
    racers.forEach((base, i) => {
      fetch(base + '/rest/v1/rpc/net_probe', {
        method: 'POST', cache: 'no-store', signal: ctrls[i].signal,
        headers: { 'apikey': window.SUPABASE_ANON_KEY, 'Authorization': 'Bearer ' + window.SUPABASE_ANON_KEY, 'Content-Type': 'application/json' },
        body: '{"p_size":40000}'
      }).then(r => r.ok ? r.text() : Promise.reject(r.status)).then(txt => {
        if (!txt || txt.length < 20000) throw new Error('short_probe');
        answered.add(base);
        if (base === preferred) return choose(base);
        if (!fallback) fallback = base;
        if (waited || preferredDown) choose(fallback);
      }).catch(() => {
        if (base === preferred) { preferredDown = true; if (fallback) choose(fallback); }
        if (++failed === racers.length) choose(null);
      });
    });
  }).finally(() => ctrls.forEach(c => c.abort()));
};
window.__sbHostPick = window.pickFastestHost();

// Аватарки в БД хранятся с абсолютным URL прямого хоста (api.vyatkapoker.ru/storage/v1/...).
// Переписываем на текущий рабочий хост (обычно /sb), чтобы фото грузились и на МТС;
// внешние ссылки (VK, TG) не трогаем.
window.vpAvatarSrc = function(url) {
  if (typeof url !== 'string' || !url) return url;
  const host = window.SUPABASE_HOSTS.find(h => url.indexOf(h + '/') === 0);
  return host ? window.SUPABASE_URL + url.slice(host.length) : url;
};

window.vpRetryAvatar = function(img) {
  if (!img) return;
  const src = img.getAttribute('src') || '';
  const host = window.SUPABASE_HOSTS.find(h => src.indexOf(h + '/') === 0);
  if (!host) { img.style.visibility = 'hidden'; return; }
  const tried = new Set((img.dataset.avatarTried || '').split('|').filter(Boolean));
  tried.add(host);
  img.dataset.avatarTried = [...tried].join('|');
  const next = [window.SUPABASE_URL, ...window.SUPABASE_HOSTS].find(h => !tried.has(h));
  if (!next) { img.style.visibility = 'hidden'; return; }
  img.style.visibility = '';
  img.src = next + src.slice(host.length);
};

// При смене сети (Wi-Fi ↔ МТС) сбрасываем штрафы, возвращаемся к /sb и заново прогоняем гонку хостов.
window.resetNetworkHost = function() {
  window.__sbHostBadUntil = {};
  window.SUPABASE_URL = window.SUPABASE_HOSTS[0];
  try { localStorage.removeItem('vp_sb_host3'); } catch(_) {}
  window.__sbHostPick = window.pickFastestHost();
  if (typeof document !== 'undefined' && typeof document.querySelectorAll === 'function') {
    document.querySelectorAll('img[data-vp-avatar]').forEach(img => {
      delete img.dataset.avatarTried;
      if (img.style.visibility === 'hidden' || !img.complete || !img.naturalWidth) {
        img.style.visibility = '';
        img.src = window.vpAvatarSrc(img.getAttribute('src') || '');
      }
    });
  }
};
if (typeof window.addEventListener === 'function') {
  window.addEventListener('online', window.resetNetworkHost);
}
if (typeof navigator !== 'undefined' && navigator.connection && typeof navigator.connection.addEventListener === 'function') {
  navigator.connection.addEventListener('change', window.resetNetworkHost);
}

// ── Диагностика связи (net_probe_log, миграция 042_net_probe.sql) ─────────────
// Раз в 6 часов замеряем каждый API-хост по очереди (TTFB и скорость 20 КБ) и шлём
// результат в net_probe_log (RPC report_net_probe): по нему видно, у каких операторов
// и сетей какой хост душится. Профиль игрока не используется, device_id случайный.
const VP_NETPROBE_EVERY_MS = 6 * 3600 * 1000;
async function _vpNetProbeHost(base) {
  const host = base.replace(/^https:\/\//, '').replace(/\.vyatkapoker\.ru$/, '').replace(/^vyatkapoker\.ru/, '') || base;
  const res = { host, ok: false };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 10000);
  const t0 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
  const nowMs = () => (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
  try {
    const r = await fetch(base + '/rest/v1/rpc/net_probe', {
      method: 'POST', cache: 'no-store', signal: ctrl.signal,
      headers: { 'apikey': window.SUPABASE_ANON_KEY, 'Authorization': 'Bearer ' + window.SUPABASE_ANON_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ p_size: 20000 })
    });
    res.status = r.status;
    res.ttfb = Math.round(nowMs() - t0);
    const text = await r.text();
    res.total = Math.round(nowMs() - t0);
    res.bytes = text.length;
    res.ok = r.ok;
  } catch (e) {
    res.total = Math.round(nowMs() - t0);
    res.err = e && e.name === 'AbortError' ? 'timeout' : 'network';
  } finally { clearTimeout(timer); }
  return res;
}

window.vpNetProbe = async function(tg) {
  try {
    const last = Number(localStorage.getItem('vp_netprobe_t') || 0);
    if (Date.now() - last < VP_NETPROBE_EVERY_MS) return false;
    localStorage.setItem('vp_netprobe_t', String(Date.now()));
  } catch (_) { return false; }
  try {
    await window.__sbHostPick;
    let dev = null;
    try {
      dev = localStorage.getItem('vp_device_id');
      if (!dev) { dev = Math.random().toString(36).slice(2, 12) + Date.now().toString(36); localStorage.setItem('vp_device_id', dev); }
    } catch (_) {}
    const results = [];
    for (const h of window.SUPABASE_HOSTS) results.push(await _vpNetProbeHost(h));
    const c = (typeof navigator !== 'undefined' && navigator.connection) || {};
    const payload = {
      device_id: dev, active_host: window.SUPABASE_URL, results,
      platform: tg?.platform || (tg ? 'tg' : 'web'), tg_version: tg?.version || null,
      conn_type: c.type || null, conn_eff: c.effectiveType || null, downlink: c.downlink ?? null
    };
    let pending = [];
    try { pending = JSON.parse(localStorage.getItem('vp_netprobe_q') || '[]'); } catch (_) {}
    if (!Array.isArray(pending)) pending = [];
    pending.push(payload);
    const left = [];
    for (const item of pending) {
      try {
        const resp = await window.sbFetchFailover(window.SUPABASE_URL + '/rest/v1/rpc/report_net_probe', {
          method: 'POST',
          headers: { 'apikey': window.SUPABASE_ANON_KEY, 'Authorization': 'Bearer ' + window.SUPABASE_ANON_KEY, 'Content-Type': 'application/json' },
          body: JSON.stringify({ p_payload: { ...item, via_host: window.SUPABASE_URL } })
        });
        if (!resp.ok) left.push(item);
      } catch (_) { left.push(item); }
    }
    try { localStorage.setItem('vp_netprobe_q', JSON.stringify(left.slice(-5))); } catch (_) {}
    return true;
  } catch (_) { return false; }
};

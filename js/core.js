/* Ядро таймера клуба «Вятка».
   Модель состояния и расчёты повторяют doyle timer: комната живёт в таблице
   rooms (JSONB state), admin.html пишет, display.html читает.
   Общий файл, чтобы админка и дисплей считали уровни и места одинаково —
   в Дойле этот код продублирован в двух файлах и расходится при правках. */
(function (global) {
  "use strict";

  const NF = new Intl.NumberFormat("ru-RU");
  const BREAK_MINUTES = 15;          // длительность брейка по кнопке
  const BRANCH = "VYATKA";           // rooms.branch — отделяет комнаты клуба от дойловских

  const clampInt = (x, min = 0) => {
    x = parseInt(x ?? 0, 10);
    return Number.isFinite(x) ? Math.max(min, x) : min;
  };
  const fmtInt = (n) => NF.format(clampInt(n, 0));
  const fmtTime = (sec) => {
    sec = Math.max(0, sec | 0);
    return `${String(Math.floor(sec / 60)).padStart(2, "0")}:${String(sec % 60).padStart(2, "0")}`;
  };
  // Часы, скорректированные на серверный offset (js/config.js): levelEndAt пишется
  // часами админского устройства, часы ТВ могут врать на десятки секунд.
  const nowMs = () => (global.serverNowMs ? global.serverNowMs() : Date.now());
  const escHtml = (s) =>
    String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;")
      .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  // Русское склонение после числа: «1 перерыв», «2 перерыва», «5 перерывов».
  // Раньше везде стояла форма родительного множественного, и админка писала
  // «1 перерывов», «3 уровней», «Применить 4 строк?».
  const plural = (n, one, few, many) => {
    const a = Math.abs(clampInt(n, 0)) % 100, b = a % 10;
    if (a > 10 && a < 20) return many;
    if (b > 1 && b < 5) return few;
    if (b === 1) return one;
    return many;
  };
  const withPlural = (n, one, few, many) => `${fmtInt(n)} ${plural(n, one, few, many)}`;
  const normName = (s) => (s || "").replace(/ /g, " ").replace(/\s+/g, " ").trim();
  const keyName = (s) => normName(s).toLowerCase();

  function initials(name) {
    const parts = String(name || "").trim().split(/\s+/).filter(Boolean);
    if (!parts.length) return "?";
    if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
    return (parts[0][0] + parts[1][0]).toUpperCase();
  }

  // ── Уровни игроков ────────────────────────────────────────────────────────
  // Опыт считает сервер (migrations/019_levels.sql) и отдаёт готовые level и
  // rank_key. Здесь — подписи рангов и копия порогов для песочницы и тестов:
  // меняешь vp_levels — поменяй и LEVEL_XP.
  const RANKS = {
    novice:  { name: "Новичок",       from: 1 },
    habitue: { name: "Завсегдатай",   from: 6 },
    regular: { name: "Регуляр",       from: 11 },
    shark:   { name: "Акула",         from: 16 },
    legend:  { name: "Легенда клуба", from: 21 },
  };
  const RANK_KEYS = Object.keys(RANKS);
  const LEVEL_XP = [
    0, 200, 450, 750, 1100,
    1500, 2000, 2600, 3300, 4100,
    5000, 6000, 7100, 8300, 9600,
    11000, 12500, 14100, 15800, 17600,
    19500, 21500, 23600, 25800, 28000,
  ];
  // Правила для листа «Как получить опыт» — те же числа, что в vp_xp_ledger.
  const XP_RULES = [
    ["Сыграть турнир", 100],
    ["Первый турнир в клубе", 150],
    ["Записаться заранее в приложении и прийти", 20],
    ["Нокаут", 10, "за каждый"],
    ["Победа", 150],
    ["2-е место", 100],
    ["3-е место", 75],
    ["Другое призовое место", 40],
    ["4-й турнир за месяц", 200, "раз в месяц"],
    ["Заполнить ФИО и телефон в профиле", 100, "один раз"],
  ];
  const rankKeyOfLevel = (level) =>
    RANK_KEYS.reduce((k, key) => (level >= RANKS[key].from ? key : k), "novice");

  // Та же форма, что vp_level_json на сервере.
  function levelFromXp(xp) {
    xp = Math.max(0, Math.floor(Number(xp) || 0));
    let i = 0;
    while (i + 1 < LEVEL_XP.length && LEVEL_XP[i + 1] <= xp) i++;
    const rank_key = rankKeyOfLevel(i + 1);
    return { xp, level: i + 1, rank_key, rank_name: RANKS[rank_key].name,
      xp_from: LEVEL_XP[i], xp_next: LEVEL_XP[i + 1] ?? null };
  }

  // Доля пути до следующего уровня, 0…1; на последнем — 1.
  function levelProgress(lv) {
    if (!lv || lv.xp_next == null) return 1;
    const span = lv.xp_next - lv.xp_from;
    return span > 0 ? Math.min(1, Math.max(0, (lv.xp - lv.xp_from) / span)) : 1;
  }

  // «Регуляр · 12 ур.» — подпись под именем в списках.
  function levelLine(lv) {
    if (!lv || !lv.level) return "";
    const rk = RANKS[lv.rank_key] || RANKS[rankKeyOfLevel(lv.level)];
    return `${rk.name} · ${lv.level} ур.`;
  }

  // Аватарка игрока: фото из TG/VK, если есть, иначе инициалы — как раньше.
  // С уровнем (lv = { level, rank_key }) аватарка заворачивается в рамку ранга
  // и получает бейдж с номером уровня; без него — прежняя разметка.
  function avatarHtml(name, photoUrl, cls = "avatar", lv = null, badge = true) {
    const src = photoUrl && typeof window !== "undefined" && typeof window.vpAvatarSrc === "function"
      ? window.vpAvatarSrc(photoUrl)
      : photoUrl;
    const inner = src
      ? `<span class="${cls}"><img src="${escHtml(src)}" alt="" loading="lazy" data-vp-avatar="1" referrerpolicy="no-referrer" onerror="window.vpRetryAvatar&&window.vpRetryAvatar(this)"/></span>`
      : `<span class="${cls}">${escHtml(initials(name))}</span>`;
    const level = clampInt(lv?.level, 0);
    if (!level) return inner;
    const rank = RANKS[lv.rank_key] ? lv.rank_key : rankKeyOfLevel(level);
    return `<span class="lvWrap rk-${rank}" title="${escHtml(RANKS[rank].name)} · ${level} уровень">${inner}${
      badge ? `<b class="lvBadge">${level}</b>` : ""}</span>`;
  }

  // ── Структура блайндов ────────────────────────────────────────────────────
  // Формат клуба «Классика»: те же уровни, что в макете tournament_blueprints
  // (миграция 014_blueprint_classic.sql). Здесь — только запасной вариант на
  // случай, если таблица макетов недоступна (см. loadBlueprints в admin.html).
  const FALLBACK_LEVELS = [
    { min: 20, sb: 100, bb: 200, anteMode: "BB" }, { min: 20, sb: 200, bb: 400, anteMode: "BB" },
    { min: 20, sb: 300, bb: 600, anteMode: "BB" }, { min: 20, sb: 400, bb: 800, anteMode: "BB" },
    { isBreak: true, min: 12, label: "Перерыв" },
    { min: 18, sb: 500, bb: 1000, anteMode: "BB" }, { min: 18, sb: 600, bb: 1200, anteMode: "BB" },
    { min: 18, sb: 800, bb: 1600, anteMode: "BB" }, { min: 16, sb: 1000, bb: 2000, anteMode: "BB" },
    { isBreak: true, min: 15, label: "Перерыв" },
    { min: 16, sb: 1500, bb: 3000, anteMode: "BB" }, { min: 16, sb: 2000, bb: 4000, anteMode: "BB" },
    { min: 16, sb: 3000, bb: 6000, anteMode: "BB" }, { min: 14, sb: 4000, bb: 8000, anteMode: "BB" },
    { min: 14, sb: 5000, bb: 10000, anteMode: "BB" },
    { isBreak: true, min: 10, label: "Перерыв" },
    { min: 12, sb: 6000, bb: 12000, anteMode: "BB" }, { min: 12, sb: 7000, bb: 14000, anteMode: "BB" },
    { min: 12, sb: 8000, bb: 16000, anteMode: "BB" }, { min: 12, sb: 10000, bb: 20000, anteMode: "BB" },
    { min: 10, sb: 15000, bb: 30000, anteMode: "BB" },
    { isBreak: true, min: 10, label: "Перерыв" },
    { min: 10, sb: 20000, bb: 40000, anteMode: "BB" }, { min: 10, sb: 30000, bb: 60000, anteMode: "BB" },
    { min: 8, sb: 40000, bb: 80000, anteMode: "BB" }, { min: 8, sb: 50000, bb: 100000, anteMode: "BB" },
    { min: 8, sb: 75000, bb: 150000, anteMode: "BB" },
    { min: 6, sb: 100000, bb: 200000, anteMode: "BB" }, { min: 6, sb: 150000, bb: 300000, anteMode: "BB" },
    { min: 6, sb: 200000, bb: 400000, anteMode: "BB" },
  ];

  // Макеты турниров. Настоящие лежат в таблице tournament_blueprints и
  // правятся из админки; это только запасной макет на случай сбоя таблицы.
  const PRESETS = {
    classic: { id: "classic", name: "Классика", startStack: 40000, lateRegUntilLevel: 8, defaultBuyIn: 700, reentryCost: 500, addonStack: 80000, addonCost: 700, levels: FALLBACK_LEVELS.map((l) => ({ ...l })) },
  };

  function normalizeLevels(levels) {
    return (Array.isArray(levels) ? levels : []).map((l) => {
      const x = { ...l };
      x.isBreak = !!x.isBreak;
      x.label = (x.label ?? "").toString().slice(0, 40);
      x.min = clampInt(x.min, 0);
      x.sb = clampInt(x.sb, 0);
      x.bb = clampInt(x.bb, 0);
      x.anteMode = x.anteMode === "BB" ? "BB" : "NONE";
      return x;
    });
  }

  const defaultLevels = () => FALLBACK_LEVELS.map((l) => ({ ...l }));

  const DEFAULT_BONUS_HAND = "T♥ 2♣";
  const DEFAULT_BONUS_COMMENT = "Победа с 10-2 на вскрытии — бонус 12 ББ!";

  function initialState() {
    return {
      tournament: { createdAt: new Date().toISOString(), name: "", startStack: 30000, defaultBuyIn: 800, reentryCost: 500, lateRegUntilLevel: 0 },
      stats: { registered: 0, busted: 0, alive: 0, reentries: 0 },
      structure: { levels: defaultLevels() },
      timer: { isRunning: false, isPaused: false, levelIndex: 0, levelEndAt: null, pauseRemainingSec: null },
      players: [],
      info: { bonusHand: DEFAULT_BONUS_HAND, comment: DEFAULT_BONUS_COMMENT },
      display: { theme: "dark" },
    };
  }

  function normalizeState(st) {
    if (!st) return null;
    st.tournament = st.tournament || { createdAt: new Date().toISOString(), startStack: 0 };
    st.stats = st.stats || { registered: 0, alive: 0, busted: 0, reentries: 0 };
    st.structure = st.structure || { levels: [] };
    st.timer = st.timer || { isRunning: false, isPaused: false, levelIndex: 0, levelEndAt: null, pauseRemainingSec: null };
    st.rating = st.rating || { isActive: false, entries: null, r: 0.8, guarantee: 0, P: 0, TOTAL: 0, KO_POOL: 0, ITM_POOL: 0, payouts: [], calculatedAt: null };

    const t = st.tournament;
    t.name = (t.name ?? "").toString().slice(0, 80);
    t.startStack = clampInt(t.startStack, 0);
    t.lateRegUntilLevel = clampInt(t.lateRegUntilLevel ?? 0, 0);
    t.defaultBuyIn = clampInt(t.defaultBuyIn ?? 800, 0);
    // Турниры, сохранённые до отдельной цены реентри, продолжают считать реентри
    // по взносу — иначе деньги в уже идущем турнире пересчитались бы задним числом.
    t.reentryCost = clampInt(t.reentryCost ?? t.defaultBuyIn, 0);
    t.addonEnabled = !!t.addonEnabled;
    t.addon1Stack = clampInt(t.addon1Stack ?? 0, 0);
    t.addon1Cost = clampInt(t.addon1Cost ?? 0, 0);
    t.addon2Stack = clampInt(t.addon2Stack ?? 0, 0);
    t.addon2Cost = clampInt(t.addon2Cost ?? 0, 0);
    t.addon3Stack = clampInt(t.addon3Stack ?? 0, 0);
    t.addon3Cost = clampInt(t.addon3Cost ?? 0, 0);

    const ti = st.timer;
    // Битые/протухшие метки времени — сбрасываем, иначе таймер «зависает» в прошлом.
    if (ti.breakUntil != null) {
      const ts = Number(ti.breakUntil);
      if (!Number.isFinite(ts) || ts < 1e12 || ts > nowMs() + 7200000) ti.breakUntil = null;
    }
    if (ti.levelEndAt != null) {
      const ts = Number(ti.levelEndAt);
      if (!Number.isFinite(ts) || ts < 1e12 || ts > nowMs() + 86400000) { ti.levelEndAt = null; ti.isRunning = false; }
    }
    ti.finalTableActive = !!ti.finalTableActive;

    if (!Array.isArray(st.structure.levels)) st.structure.levels = [];
    st.structure.levels = normalizeLevels(st.structure.levels);
    ti.levelIndex = clampInt(ti.levelIndex, 0);
    ti.levelIndex = st.structure.levels.length ? Math.min(ti.levelIndex, st.structure.levels.length - 1) : 0;

    ensurePlayers(st);
    if (st.players.length) computeStatsFromPlayers(st);
    else {
      st.stats.registered = clampInt(st.stats.registered, 0);
      st.stats.reentries = clampInt(st.stats.reentries, 0);
      st.stats.busted = Math.min(clampInt(st.stats.busted, 0), st.stats.registered);
      st.stats.alive = Math.max(0, st.stats.registered - st.stats.busted);
    }

    const r = st.rating;
    r.isActive = !!r.isActive;
    r.entries = r.entries == null ? null : clampInt(r.entries, 1);
    r.r = Number(r.r ?? 0.8);
    if (!Number.isFinite(r.r) || r.r <= 0 || r.r >= 1) r.r = 0.8;
    r.guarantee = clampInt(r.guarantee ?? 0, 0);
    if (!Array.isArray(r.payouts)) r.payouts = [];
    r.autoShown = !!r.autoShown;
    if (r.isActive && r.KO_POOL === 0 && knockoutPointsPerKo(st)) {
      r.entries = calcEntries(st) || 1;
      Object.assign(r, calcPayouts(r.entries, r.r, r.guarantee, calcPresent(st)));
    }

    if (st.info == null || typeof st.info !== "object") st.info = { bonusHand: DEFAULT_BONUS_HAND, comment: DEFAULT_BONUS_COMMENT };
    st.info.bonusHand = (st.info.bonusHand ?? "").toString().slice(0, 20);
    st.info.comment = (st.info.comment ?? "").toString().slice(0, 200);
    // Тема ТВ. По умолчанию тёмная: светлая на большом экране в тёмном зале слепит,
    // поэтому и комнаты, созданные до выбора темы, открываются тёмными.
    if (st.display == null || typeof st.display !== "object") st.display = {};
    st.display.theme = st.display.theme === "light" ? "light" : "dark";
    st.presetKey = st.presetKey || "";
    return st;
  }

  // ── Игроки ────────────────────────────────────────────────────────────────
  function ensurePlayers(st) {
    if (!Array.isArray(st.players)) st.players = [];
    st.players = st.players
      .map((p) => ({
        name: normName(p?.name || ""),
        present: !!p?.present,
        reentries: clampInt(p?.reentries ?? 0, 0),
        status: p?.status || "registered",
        ...(p?.present && p.status !== "busted" && TABLE_COUNTS.includes(p.seatTable)
          ? { seatTable: p.seatTable } : {}),
        bustOrder: p?.bustOrder ?? null,
        place: p?.place ?? null,
        ko: clampInt(p?.ko ?? 0, 0),
        // прибавка последнего вылета — чтобы «отменить вылет» сняло только её
        koDelta: p?.koDelta && typeof p.koDelta === "object"
          ? { ko: clampInt(p.koDelta.ko ?? 0, 0) }
          : null,
        // 0 = без аддона, 1/2/3 = выбранный размер (аддон/двойной/тройной)
        addon: [0, 1, 2, 3].includes(clampInt(p?.addon ?? 0, 0)) ? clampInt(p?.addon ?? 0, 0) : 0,
        addonFree: !!p?.addonFree && [1, 2, 3].includes(clampInt(p?.addon ?? 0, 0)),
        // ── оплата ──
        buyIn: p?.buyIn == null ? null : clampInt(p.buyIn, 0),   // null = взнос турнира
        // Тариф, которым он был выбран: без неё "50%" от взноса 0 ₽ и "Free"
        // дают одну и ту же сумму (0) и неотличимы друг от друга по buyIn.
        // null — старые записи без явного тарифа, тогда угадываем по buyIn.
        tariff: ["full", "half", "free"].includes(p?.tariff) ? p.tariff : null,
        freeEntries: clampInt(p?.freeEntries ?? 0, 0),
        payments: normalizePayments(p?.payments),
        player_id: p?.player_id ?? null,
      }))
      .filter((p) => p.name);
    return st;
  }

  // Хронология вылетов — источник правды для мест. У старых состояний её может
  // не быть, только place: восстанавливаем порядок из мест (хуже место = раньше вылет).
  function backfillBustOrder(st) {
    const busted = st.players.filter((p) => p.present && p.status === "busted");
    if (!busted.length) return;
    const hasOrder = (p) => Number.isFinite(Number(p.bustOrder)) && Number(p.bustOrder) > 0;
    if (busted.every(hasOrder)) return;
    busted.slice().sort((a, b) => {
      const ap = Number.isFinite(Number(a.place)) ? Number(a.place) : -1;
      const bp = Number.isFinite(Number(b.place)) ? Number(b.place) : -1;
      if (ap !== bp) return bp - ap;
      return (Number(a.bustOrder) || 0) - (Number(b.bustOrder) || 0);
    }).forEach((p, i) => { p.bustOrder = i + 1; });
  }

  // place выводится из bustOrder, а не хранится снимком «сколько было живых»:
  // снимок ломался при реентри и не переживал исправление вылета.
  function recomputePlaces(st) {
    backfillBustOrder(st);
    const present = st.players.filter((p) => p.present);
    st.players.forEach((p) => { if (!p.present || p.status !== "busted") p.place = null; });
    present.filter((p) => p.status === "busted")
      .sort((a, b) => (Number(a.bustOrder) || 0) - (Number(b.bustOrder) || 0))
      .forEach((p, i) => { p.place = present.length - i; });
    return st;
  }

  function computeStatsFromPlayers(st) {
    ensurePlayers(st);
    const present = st.players.filter((p) => p.present).length;
    const busted = st.players.filter((p) => p.present && p.status === "busted").length;
    st.stats.registered = present;
    st.stats.busted = busted;
    st.stats.alive = Math.max(0, present - busted);
    st.stats.reentries = st.players.reduce((a, p) => a + clampInt(p.reentries ?? 0, 0), 0);
    recomputePlaces(st);
    return st;
  }

  function nextBustOrder(st) {
    return st.players.reduce((m, p) => Math.max(m, clampInt(p.bustOrder ?? 0, 0)), 0) + 1;
  }

  const TABLE_COUNTS = [1, 2, 3, 4, 5];

  function seatWaitingPlayers(st, tableCount = st.seating?.tableCount, redraw = false) {
    if (!TABLE_COUNTS.includes(tableCount) || st.tournament?.finishedAt) return st;
    const counts = Array(tableCount).fill(0);
    const waiting = [];
    for (const player of st.players) {
      if (!player.present || player.status === "busted") {
        delete player.seatTable;
      } else if (!redraw && Number.isInteger(player.seatTable) && player.seatTable >= 1 && player.seatTable <= tableCount) {
        counts[player.seatTable - 1]++;
      } else {
        waiting.push(player);
      }
    }
    // Случайный порядок игроков и случайный выбор между одинаково свободными столами.
    for (let i = waiting.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [waiting[i], waiting[j]] = [waiting[j], waiting[i]];
    }
    for (const player of waiting) {
      const min = Math.min(...counts);
      const tables = TABLE_COUNTS.slice(0, tableCount).filter((table) => counts[table - 1] === min);
      player.seatTable = tables[Math.floor(Math.random() * tables.length)];
      counts[player.seatTable - 1]++;
    }
    st.seating = { tableCount };
    return st;
  }

  // ── Поиск по базе игроков ─────────────────────────────────────────────────
  // В базе одного человека пишут то кириллицей, то латиницей («Пётр» и «Petr»),
  // поэтому запрос уходит в БД тремя вариантами: как набрали и два транслита.
  const TRANSLIT_RU2EN = {
    а:"a",б:"b",в:"v",г:"g",д:"d",е:"e",ё:"e",ж:"zh",з:"z",и:"i",й:"y",к:"k",л:"l",
    м:"m",н:"n",о:"o",п:"p",р:"r",с:"s",т:"t",у:"u",ф:"f",х:"kh",ц:"ts",ч:"ch",
    ш:"sh",щ:"sch",ъ:"",ы:"y",ь:"",э:"e",ю:"yu",я:"ya",
  };
  // Порядок важен: диграфы разбираются раньше одиночных букв, иначе «sh» станет «сх».
  const TRANSLIT_EN2RU = [
    ["shch","щ"],["sch","щ"],["zh","ж"],["kh","х"],["ch","ч"],["sh","ш"],["ts","ц"],
    ["yu","ю"],["ya","я"],["yo","ё"],["iy","ий"],["y","й"],["a","а"],["b","б"],["v","в"],
    ["g","г"],["d","д"],["e","е"],["z","з"],["i","и"],["k","к"],["l","л"],["m","м"],
    ["n","н"],["o","о"],["p","п"],["r","р"],["s","с"],["t","т"],["u","у"],["f","ф"],
    ["h","х"],["c","к"],["j","дж"],["w","в"],["x","кс"],["q","к"],
  ];
  const translitRuToEn = (s) => String(s ?? "").toLowerCase().split("")
    .map((ch) => (Object.prototype.hasOwnProperty.call(TRANSLIT_RU2EN, ch) ? TRANSLIT_RU2EN[ch] : ch)).join("");
  const translitEnToRu = (s) => {
    let out = String(s ?? "").toLowerCase();
    for (const [from, to] of TRANSLIT_EN2RU) out = out.split(from).join(to);
    return out;
  };
  // Шаблоны для ilike: символы % , ( ) вырезаем — они ломают фильтр PostgREST.
  function searchVariants(q) {
    const base = String(q ?? "").trim();
    const seen = new Set(), out = [];
    for (const v of [base, translitRuToEn(base), translitEnToRu(base)]) {
      const p = v.replace(/[%,()]/g, " ").trim();
      const k = p.toLowerCase();
      if (p.length >= 2 && !seen.has(k)) { seen.add(k); out.push(p); }
    }
    return out;
  }

  // ── Разбор поста с результатами ───────────────────────────────────────────
  // Обратная операция к buildTelegramPost: вечер вели в чате, а не в админке —
  // готовый пост возвращает места и ноки в состояние.
  // Понимает обе нумерации своего же поста: «1️⃣ Имя» и «4. Имя», плюс «1) Имя».
  function parseResultsPost(text) {
    const rows = [];
    for (const raw of String(text || "").split(/\r?\n/)) {
      const line = raw.trim();
      if (!line) continue;
      const m = line.match(/^(\d{1,3})\s*(?:[️⃣]+|[.)])\s*(.+)$/u);
      if (!m) continue;
      const place = parseInt(m[1], 10);
      if (!Number.isFinite(place) || place <= 0) continue;
      let rest = m[2].trim();
      let ko = 0;
      const km = rest.match(/\(\s*(\d{1,3})\s*ko\s*\)/i);
      if (km) {
        ko = parseInt(km[1], 10) || 0;
        rest = rest.replace(km[0], "").trim();
      }
      rest = rest.replace(/[–—-]\s*@\S+$/, "").trim();   // хвост с телеграм-ником
      const name = normName(rest);
      if (!name) continue;
      rows.push({ place, name, ko });
    }
    return rows;
  }

  // Места в Вятке выводятся из bustOrder, а не хранятся: записываем хронологию,
  // а place пересчитает recomputePlaces — иначе проставленное место тут же затрут.
  // Пришедшие, которых в посте нет, уходят в конец (худшие места): в итоговом
  // списке их не было, и молча смешать их с разобранными — исказить места.
  function applyResults(st, results) {
    ensurePlayers(st);
    const byKey = new Map(st.players.map((p) => [keyName(p.name), p]));
    const rows = (results || []).slice().sort((a, b) => a.place - b.place);
    const applied = [], notFound = [], seen = new Set();
    for (const r of rows) {
      const p = byKey.get(keyName(r.name));
      if (!p) { notFound.push(r.name); continue; }
      if (seen.has(p)) continue;                        // дубль строки в посте
      seen.add(p);
      applied.push({ p, r });
    }
    // Пришедший, которого в посте нет, — главная ловушка этой операции: он
    // остаётся в игре и забирает первое место, а весь список едет на единицу.
    // Молчать об этом нельзя, поэтому возвращаем такие имена наверх.
    const missing = st.players.filter((p) => p.present && !seen.has(p));
    // Худшее место вылетело первым: bustOrder растёт к победителю.
    const chain = [...missing.filter((p) => p.status === "busted"),
                   ...applied.map((a) => a.p).reverse()];
    chain.forEach((p, i) => { p.bustOrder = i + 1; p.place = null; });
    applied.forEach(({ p, r }) => {
      p.present = true;
      p.status = "busted";
      p.ko = clampInt(r.ko ?? 0, 0);
    });
    return { applied: applied.length, notFound, missing: missing.map((p) => p.name) };
  }

  // Откат ошибочного BUSTED: ноки накопительные за турнир, поэтому снимаем
  // только прибавку отменяемого вылета.
  function rollbackBustKo(p) {
    const d = p.koDelta;
    if (d) p.ko = Math.max(0, clampInt(p.ko ?? 0, 0) - clampInt(d.ko ?? 0, 0));
    else p.ko = 0;
    p.koDelta = null;
    return p;
  }

  // ── Оплата ────────────────────────────────────────────────────────────────
  // Перевод идёт первым и стоит по умолчанию: в клубе платят переводом,
  // карта и наличные — исключения.
  const PAY_METHODS = [
    { key: "transfer", label: "📲", title: "Перевод" },
    { key: "cash", label: "💵", title: "Наличные" },
    { key: "card", label: "💳", title: "Карта" },
  ];
  const DEFAULT_PAY_METHOD = "transfer";
  const isPayMethod = (m) => PAY_METHODS.some((x) => x.key === m);
  const payMethodTitle = (m) => PAY_METHODS.find((x) => x.key === m)?.title || m;
  const payMethodLabel = (m) => PAY_METHODS.find((x) => x.key === m)?.label || "";

  // Нулевые и битые платежи выкидываем: они не влияют на суммы, но ломают
  // разбивку «1000 📲 + 0 💳» в подписи и отчёте.
  function normalizePayments(list) {
    if (!Array.isArray(list)) return [];
    return list
      .map((x) => ({ method: isPayMethod(x?.method) ? x.method : DEFAULT_PAY_METHOD, amount: clampInt(x?.amount, 0) }))
      .filter((x) => x.amount > 0);
  }

  const getPayments = (p) => (Array.isArray(p?.payments) ? p.payments : []);
  const totalPaid = (p) => getPayments(p).reduce((s, x) => s + clampInt(x.amount, 0), 0);
  const entriesOf = (p) => 1 + clampInt(p?.reentries ?? 0, 0);

  // tour передаётся явно: внутри мутатора saveWithReload считать надо по свежему
  // клону состояния, а не по глобальному state.
  function effectiveBuyIn(p, tour) {
    const def = clampInt(tour?.defaultBuyIn ?? 800, 0);
    return p?.buyIn == null ? def : clampInt(p.buyIn, 0);
  }
  // Реентри дешевле входа, поэтому цена своя. У старых турниров поля нет — там взнос.
  function effectiveReentryCost(tour) {
    const def = clampInt(tour?.defaultBuyIn ?? 800, 0);
    return clampInt(tour?.reentryCost ?? def, 0);
  }
  // Бесплатных входов не может быть больше, чем самих входов.
  function effectiveFreeEntries(p) {
    return Math.max(0, Math.min(entriesOf(p), clampInt(p?.freeEntries ?? 0, 0)));
  }
  // Аддон — отдельная докупка фишек: free entry на неё не действует,
  // а тариф Free обнуляет стоимость вместе со входом и реентри.
  function addonStackFor(p, tour) {
    if (!tour?.addonEnabled) return 0;
    const tier = clampInt(p?.addon ?? 0, 0);
    if (tier === 1) return clampInt(tour?.addon1Stack ?? 0, 0);
    if (tier === 2) return clampInt(tour?.addon2Stack ?? 0, 0);
    if (tier === 3) return clampInt(tour?.addon3Stack ?? 0, 0);
    return 0;
  }
  function addonCostFor(p, tour) {
    if (!tour?.addonEnabled) return 0;
    if (p?.addonFree || tariffOf(p, tour) === "free") return 0;
    const tier = clampInt(p?.addon ?? 0, 0);
    if (tier === 1) return clampInt(tour?.addon1Cost ?? 0, 0);
    if (tier === 2) return clampInt(tour?.addon2Cost ?? 0, 0);
    if (tier === 3) return clampInt(tour?.addon3Cost ?? 0, 0);
    return 0;
  }
  // Цены входов игрока по порядку: сам вход — по тарифу, реентри — по цене реентри.
  // Тариф free обнуляет всё: «играет бесплатно» значит и реентри тоже. Смотрим
  // именно на выбранный тариф (tariffOf), а не на сумму buyIn — при взносе
  // турнира 0 ₽ "50%" и "Free" дают одно и то же число и по сумме неразличимы.
  function entryPrices(p, tour) {
    const buyIn = effectiveBuyIn(p, tour);
    const reentries = clampInt(p?.reentries ?? 0, 0);
    const re = tariffOf(p, tour) === "free" ? 0 : effectiveReentryCost(tour);
    return [buyIn, ...Array.from({ length: reentries }, () => re)];
  }
  function calcExpected(p, tour) {
    // Free entry гасит самые дорогие входы: комп не должен съедать дешёвое реентри,
    // оставляя игроку полный взнос.
    const billable = entryPrices(p, tour).sort((x, y) => y - x).slice(effectiveFreeEntries(p));
    return billable.reduce((a, b) => a + b, 0) + addonCostFor(p, tour);
  }
  function remainingAmount(p, tour) {
    return Math.max(0, calcExpected(p, tour) - totalPaid(p));
  }
  function payStatus(p, tour) {
    const expected = calcExpected(p, tour);
    if (expected === 0) return "free";
    const paid = totalPaid(p);
    if (paid <= 0) return "none";
    if (paid >= expected) return "paid";
    return "part";
  }

  const halfBuyIn = (tour) => Math.round(clampInt(tour?.defaultBuyIn ?? 800, 0) / 2);
  // Тариф хранится явно (p.tariff) с тех пор, как выяснилось, что "50%" от
  // взноса 0 ₽ и "Free" дают одну и ту же сумму — по buyIn их не различить.
  // У записей без tariff (старее этого поля) угадываем по сумме, как раньше.
  function tariffOf(p, tour) {
    if (p?.tariff === "full" || p?.tariff === "half" || p?.tariff === "free") return p.tariff;
    if (p?.buyIn == null) return "full";
    const b = clampInt(p.buyIn, 0);
    if (b === 0) return "free";
    if (b === halfBuyIn(tour)) return "half";
    return "custom";
  }
  function buyInForTariff(tariff, tour) {
    if (tariff === "half") return halfBuyIn(tour);
    if (tariff === "free") return 0;
    return null;                                  // full → взнос турнира
  }

  // Итоги по способам оплаты — считаются только по пришедшим.
  function calcPayTotals(st) {
    const tour = st?.tournament;
    const out = { transfer: 0, cash: 0, card: 0, total: 0, expected: 0, paid: 0, debt: 0, players: 0, settled: 0 };
    (Array.isArray(st?.players) ? st.players : []).filter((p) => p.present).forEach((p) => {
      out.players += 1;
      const expected = calcExpected(p, tour);
      const paid = totalPaid(p);
      out.expected += expected;
      out.paid += paid;
      out.debt += Math.max(0, expected - paid);
      if (paid >= expected) out.settled += 1;
      getPayments(p).forEach((x) => {
        const amt = clampInt(x.amount, 0);
        if (isPayMethod(x.method)) out[x.method] += amt;
        out.total += amt;
      });
    });
    return out;
  }

  // ── Счётчики ──────────────────────────────────────────────────────────────
  function calcEntries(st) {
    if (Array.isArray(st?.players) && st.players.length > 0) {
      const present = st.players.filter((p) => p.present).length;
      const byPlayer = st.players.filter((p) => p.present).reduce((a, p) => a + clampInt(p.reentries ?? 0, 0), 0);
      // максимум — защита от реентри, внесённых только в общий счётчик
      return present + Math.max(byPlayer, clampInt(st?.stats?.reentries ?? 0, 0));
    }
    return clampInt(st?.stats?.registered ?? 0, 0) + clampInt(st?.stats?.reentries ?? 0, 0);
  }
  function calcAddonChips(st) {
    const tour = st?.tournament;
    if (!tour?.addonEnabled || !Array.isArray(st?.players)) return 0;
    return st.players.reduce((a, p) => a + addonStackFor(p, tour), 0);
  }
  function calcTotalChips(st) {
    const reg = clampInt(st?.stats?.registered ?? 0, 0);
    const re = clampInt(st?.stats?.reentries ?? 0, 0);
    const ss = clampInt(st?.tournament?.startStack ?? 0, 0);
    return (reg + re) * ss + calcAddonChips(st);
  }
  function calcAvg(st) {
    const alive = clampInt(st?.stats?.alive ?? 0, 0);
    const avg = alive > 0 ? Math.floor(calcTotalChips(st) / alive) : 0;
    return Number.isFinite(avg) ? avg : 0;
  }
  function curLevel(st) {
    return st?.structure?.levels?.[st?.timer?.levelIndex ?? 0] || { min: 0, sb: 0, bb: 0, anteMode: "NONE" };
  }
  // Порядковый номер игрового уровня (перерывы не считаются), 1-based.
  function playLevelNum(levels, idx) {
    let n = 0;
    for (let i = 0; i <= idx && i < (levels?.length || 0); i++) if (!levels[i].isBreak) n++;
    return n;
  }
  // Индекс n-го игрового уровня; levels.length, если такого нет.
  function playLevelIdx(levels, n) {
    let c = 0;
    for (let i = 0; i < levels.length; i++) { if (!levels[i].isBreak) c++; if (c >= n) return i; }
    return levels.length;
  }

  // ── Призовая зона (очки рейтинга) ────────────────────────────────────────
  // Из 100 очков за вход 20 отводятся на нокауты, остаток идёт по местам.
  //
  // Мест в зоне — 15% входов, но не меньше десяти: на обычном вечере в 20–40
  // входов иначе очки забирали бы 3–6 человек и рейтинг месяца держался бы на
  // горстке. Больше, чем пришло людей, мест не бывает — лишнее место осталось
  // бы без владельца, и его очки пропали бы из банка. Реентри людей не
  // добавляют, поэтому потолок — пришедшие, а не входы.
  const PT_ENTRY = 100;
  const PT_KO = 20;
  const DEFAULT_GUARANTEE = 0;
  const MIN_ITM_PLACES = 10;
  function knockoutPointsPerKo(st, alreadyPast = false) {
    const tour = st?.tournament;
    return tour?.ratingKo || !(alreadyPast || tour?.finishedAt) ? PT_KO : 0;
  }
  function calcItmPlaces(entries, players) {
    const E = clampInt(entries, 1);
    const cap = clampInt(players, 0) || E;
    return Math.max(1, Math.min(cap, Math.max(MIN_ITM_PLACES, Math.floor(0.15 * E))));
  }
  function calcPayouts(entries, r = 0.8, guarantee = DEFAULT_GUARANTEE, players = 0, koPoints = PT_KO) {
    const E = clampInt(entries, 1), rr = Number(r);
    if (!Number.isFinite(rr) || rr <= 0 || rr >= 1) throw new Error("r должен быть между 0 и 1");
    const guar = Math.max(0, Math.floor(Number(guarantee) || 0));
    const P = calcItmPlaces(E, players);
    const TOTAL = Math.max(guar, PT_ENTRY * E);
    const KO_POOL = koPoints * E;
    const ITM_POOL = TOTAL - KO_POOL;
    const weights = Array.from({ length: P }, (_, i) => Math.pow(rr, i));
    const wsum = weights.reduce((a, b) => a + b, 0);
    const base = weights.map((w) => Math.round(ITM_POOL * w / wsum));
    const payouts = base.slice();
    payouts[0] += ITM_POOL - base.reduce((a, b) => a + b, 0);
    return { P, TOTAL, KO_POOL, ITM_POOL, r: rr, payouts };
  }

  function calcPresent(st) {
    return (Array.isArray(st?.players) ? st.players : []).filter((p) => p && p.present).length;
  }

  function recalcRating(st) {
    if (!st?.rating?.isActive) return st;
    const ent = calcEntries(st) || 1;
    const rr = Number.isFinite(Number(st?.rating?.r)) ? Number(st.rating.r) : 0.8;
    const guar = clampInt(st?.rating?.guarantee ?? DEFAULT_GUARANTEE, 0);
    const res = calcPayouts(ent, rr, guar, calcPresent(st), knockoutPointsPerKo(st));
    st.rating = { ...st.rating, entries: ent, r: rr, guarantee: guar, P: res.P,
      TOTAL: res.TOTAL, KO_POOL: res.KO_POOL, ITM_POOL: res.ITM_POOL,
      payouts: res.payouts, calculatedAt: new Date().toISOString() };
    return st;
  }

  // ── Действия таймера ──────────────────────────────────────────────────────
  const T = {
    start(st) {
      const ti = st.timer; ti.isRunning = true; ti.isPaused = false; ti.pauseRemainingSec = null;
      ti.levelEndAt = nowMs() + clampInt((st.structure.levels[ti.levelIndex] || {}).min, 0) * 60000;
      return st;
    },
    pause(st) {
      const ti = st.timer; if (!ti.isRunning || ti.isPaused) return st;
      ti.isPaused = true;
      ti.pauseRemainingSec = Math.max(0, Math.floor((ti.levelEndAt - nowMs()) / 1000));
      ti.levelEndAt = null; return st;
    },
    resume(st) {
      const ti = st.timer; if (!ti.isRunning || !ti.isPaused) return st;
      ti.isPaused = false;
      ti.levelEndAt = nowMs() + clampInt(ti.pauseRemainingSec, 0) * 1000;
      ti.pauseRemainingSec = null; return st;
    },
    next(st) {
      const ti = st.timer;
      ti.levelIndex = Math.min(st.structure.levels.length - 1, (ti.levelIndex ?? 0) + 1);
      if (ti.isRunning && !ti.isPaused)
        ti.levelEndAt = nowMs() + clampInt((st.structure.levels[ti.levelIndex] || {}).min, 0) * 60000;
      return st;
    },
    prev(st) {
      const ti = st.timer;
      ti.levelIndex = Math.max(0, (ti.levelIndex ?? 0) - 1);
      if (ti.isRunning && !ti.isPaused)
        ti.levelEndAt = nowMs() + clampInt((st.structure.levels[ti.levelIndex] || {}).min, 0) * 60000;
      return st;
    },
    reset(st) {
      st.timer = { isRunning: false, isPaused: false, levelIndex: 0, levelEndAt: null, pauseRemainingSec: null };
      if (st.rating) st.rating.autoShown = false;
      return st;
    },
    minus60(st) {
      const ti = st.timer; if (!ti.isRunning) return st;
      if (ti.isPaused) ti.pauseRemainingSec = Math.max(0, (ti.pauseRemainingSec ?? 0) - 60);
      else if (ti.levelEndAt) ti.levelEndAt = Number(ti.levelEndAt) - 60000;
      return st;
    },
    plus60(st) {
      const ti = st.timer; if (!ti.isRunning) return st;
      if (ti.isPaused) ti.pauseRemainingSec = (ti.pauseRemainingSec ?? 0) + 60;
      else if (ti.levelEndAt) ti.levelEndAt = Number(ti.levelEndAt) + 60000;
      return st;
    },
    // Брейк: замораживаем остаток уровня и запускаем отдельный отсчёт.
    breakStart(st) {
      const ti = st.timer;
      if (!ti.isRunning) return st;
      if (ti.breakUntil && nowMs() < ti.breakUntil) return st;
      if (!ti.isPaused && ti.levelEndAt) ti.savedRemainingSec = Math.max(0, Math.floor((Number(ti.levelEndAt) - nowMs()) / 1000));
      else if (ti.isPaused) ti.savedRemainingSec = Math.max(0, clampInt(ti.pauseRemainingSec, 0));
      else ti.savedRemainingSec = 0;
      ti.breakUntil = nowMs() + BREAK_MINUTES * 60 * 1000;
      ti.isPaused = true; ti.pauseRemainingSec = ti.savedRemainingSec; ti.levelEndAt = null;
      return st;
    },
    breakFinish(st) {
      const ti = st.timer;
      if (!ti.breakUntil) return st;
      ti.breakUntil = null;
      const rem = clampInt(ti.savedRemainingSec ?? ti.pauseRemainingSec ?? 0, 0);
      ti.savedRemainingSec = null;
      ti.isPaused = false; ti.isRunning = true;
      ti.levelEndAt = nowMs() + rem * 1000; ti.pauseRemainingSec = null;
      return st;
    },
    finalTableOn(st) { st.timer.finalTableActive = true; return st; },
    finalTableOff(st) { st.timer.finalTableActive = false; return st; },
  };

  const isOnBreak = (st) => !!(st?.timer?.isPaused && st?.timer?.savedRemainingSec != null);
  const breakRemainingSec = (st) => {
    const ti = st?.timer; if (!ti?.breakUntil) return null;
    return Math.max(0, Math.floor((Number(ti.breakUntil) - nowMs()) / 1000));
  };
  const remainingSec = (st) => {
    const ti = st?.timer; if (!ti?.isRunning) return null;
    if (ti.isPaused) return ti.pauseRemainingSec ?? null;
    if (!ti.levelEndAt) return null;
    return Math.max(0, Math.floor((ti.levelEndAt - nowMs()) / 1000));
  };
  // Остаток уровня — во время брейка он заморожен на savedRemainingSec.
  const levelRemainingSec = (st) => {
    const ti = st?.timer; if (!ti?.isRunning) return null;
    if (ti.breakUntil) return clampInt(ti.savedRemainingSec ?? ti.pauseRemainingSec ?? 0, 0);
    return remainingSec(st);
  };

  // Сколько ещё открыта поздняя регистрация (сек).
  function lateRegRemainingSec(st) {
    const levels = Array.isArray(st?.structure?.levels) ? st.structure.levels : [];
    const lateRegLvl = clampInt(st?.tournament?.lateRegUntilLevel ?? 0, 0);
    if (!lateRegLvl || !levels.length) return 0;
    const lastIdx = playLevelIdx(levels, lateRegLvl);
    const curIdx = clampInt(st?.timer?.levelIndex ?? 0, 0);
    if (curIdx > lastIdx) return 0;
    let total = Math.max(0, (breakRemainingSec(st) !== null || levels[curIdx]?.isBreak)
      ? (levelRemainingSec(st) ?? 0) : (remainingSec(st) ?? 0));
    for (let i = curIdx + 1; i <= lastIdx && i < levels.length; i++) total += clampInt(levels[i]?.min ?? 0, 0) * 60;
    return total;
  }

  // Сколько до ближайшего перерыва по структуре (сек) или null.
  function nextBreakInSec(st) {
    const ti = st?.timer;
    if (!ti?.isRunning || ti.isPaused) return null;
    const levels = st.structure.levels;
    const cur = ti.levelIndex ?? 0;
    let brk = -1;
    for (let i = cur + 1; i < levels.length; i++) if (levels[i]?.isBreak) { brk = i; break; }
    if (brk < 0) return null;
    let total = Math.max(0, remainingSec(st) ?? 0);
    for (let i = cur + 1; i < brk; i++) total += clampInt(levels[i]?.min ?? 0, 0) * 60;
    return total;
  }

  function fmtDuration(sec) {
    const mins = Math.ceil(Math.max(0, sec) / 60);
    if (mins >= 60) {
      const h = Math.floor(mins / 60), m = mins % 60;
      return m > 0 ? `${h} ч ${m} мин` : `${h} ч`;
    }
    return `${mins} мин`;
  }

  // Локальное продвижение уровня: когда levelEndAt истёк, не ждём БД.
  // Новый уровень отсчитывается от ГРАНИЦЫ предыдущего, а не от now — иначе
  // опоздавший тик растягивает уровень и дисплей расходится с админкой.
  function advanceExpiredLevels(st) {
    const ti = st?.timer;
    if (!ti?.isRunning) return false;
    let changed = false;
    // Ручной перерыв (кнопка «☕ Перерыв») истёк, а запись T.breakFinish из
    // админки ещё не доехала (или админку вовсе никто не держит открытой) —
    // дисплей иначе навсегда замирал на 00:00. Досчитываем локально, как и
    // обычные уровни: снимаем брейк и возвращаем уровню его замороженный остаток.
    if (ti.breakUntil && nowMs() >= Number(ti.breakUntil)) {
      const breakEnd = Number(ti.breakUntil);
      const rem = clampInt(ti.savedRemainingSec ?? ti.pauseRemainingSec ?? 0, 0);
      ti.breakUntil = null; ti.savedRemainingSec = null;
      ti.isPaused = false; ti.pauseRemainingSec = null;
      ti.levelEndAt = breakEnd + rem * 1000;
      changed = true;
    }
    if (ti.isPaused || ti.breakUntil || !ti.levelEndAt) return changed;
    const levels = st.structure.levels;
    let end = Number(ti.levelEndAt);
    while (nowMs() >= end) {
      const nextIdx = (ti.levelIndex ?? 0) + 1;
      if (!levels[nextIdx]) {
        ti.isRunning = false; ti.isPaused = false; ti.levelEndAt = null; ti.pauseRemainingSec = null;
        return true;
      }
      ti.levelIndex = nextIdx;
      end += clampInt(levels[nextIdx].min, 0) * 60000;
      ti.levelEndAt = end;
      changed = true;
    }
    return changed;
  }

  // ── Пост для Telegram ─────────────────────────────────────────────────────
  // Порядок строк — от победителя вниз: сначала оставшиеся в игре, потом
  // вылетевшие по bustOrder убыванием (позже вылетел — выше в списке).
  // place не используем: при реентри он расходится с хронологией.
  function buildTelegramPost(raw) {
    const st = normalizeState(structuredClone(raw || {}));
    const entries = calcEntries(st);
    const present = st.players.filter((p) => p.present);
    const sorted = present.slice().sort((a, b) => {
      const aAlive = a.status !== "busted", bAlive = b.status !== "busted";
      if (aAlive !== bAlive) return aAlive ? -1 : 1;
      return (Number(b.bustOrder) || 0) - (Number(a.bustOrder) || 0);
    });
    // Граница призовой зоны: считанная зона, иначе то же правило, что в calcPayouts.
    const itmCount = (st.rating?.isActive && st.rating?.payouts?.length)
      ? st.rating.payouts.length
      : calcItmPlaces(entries, present.length);
    const fmtPlace = (n) => (n === 1 ? "1\u20e3" : n === 2 ? "2\u20e3" : n === 3 ? "3\u20e3" : `${n}.`)
      .replace(/^(\d)\u20e3$/, "$1\ufe0f\u20e3");
    const lines = sorted.map((p, i) => {
      const place = i + 1;
      const ko = clampInt(p.ko ?? 0, 0);
      const koStr = ko > 0 ? ` (${ko} ko)` : "";
      let line = `${fmtPlace(place)} ${p.name}${koStr}`;
      // Пустая строка отбивает призовую зону от остальных
      if (place === itmCount && itmCount > 0 && place < sorted.length) line += "\n";
      return line;
    }).join("\n");
    return lines || "(Пока нет пришедших игроков)";
  }

  // Слияние списков. replace сохраняет пришедших и вылетевших — иначе повторный
  // импорт из TG стирал бы уже отмеченных за столом.
  function mergePlayers(st, incoming, mode) {
    ensurePlayers(st);
    const raw = (Array.isArray(incoming) ? incoming : [])
      .map((p) => ({ name: normName(p.name || ""), player_id: p.player_id ?? null,
        photo_url: p.photo_url || null,
        present: !!p.present, reentries: 0, status: "registered", ko: 0 }))
      .filter((p) => p.name);
    // Одно имя — одна строка. Список из TG легко приносит человека дважды, а
    // дальше всё в админке ходит по имени: вылет, оплата и разбор поста берут
    // разные строки, дубль получает место и уезжает лишним входом в CRM.
    const list = [];
    const seenIncoming = new Map();
    for (const p of raw) {
      const k = keyName(p.name);
      const first = seenIncoming.get(k);
      if (first) {
        if (p.player_id && !first.player_id) first.player_id = p.player_id;
        if (p.photo_url && !first.photo_url) first.photo_url = p.photo_url;
        continue;
      }
      seenIncoming.set(k, p);
      list.push(p);
    }
    const byKey = new Map(st.players.map((p) => [keyName(p.name), p]));
    if (mode === "replace") {
      const keep = st.players.filter((p) => p.present || p.status === "busted");
      const keepKeys = new Set(keep.map((p) => keyName(p.name)));
      st.players = [...keep, ...list.filter((p) => !keepKeys.has(keyName(p.name)))];
    } else {
      for (const p of list) {
        const k = keyName(p.name);
        const old = byKey.get(k);
        if (!old) { st.players.push(p); byKey.set(k, p); }
        else {
          if (p.player_id && !old.player_id) old.player_id = p.player_id; // доклеиваем id из БД
          if (p.photo_url && !old.photo_url) old.photo_url = p.photo_url;
        }
      }
    }
    return computeStatsFromPlayers(st);
  }

  // ── Комнаты (Supabase, та же схема rooms, что у Дойла) ───────────────────
  function genRoomId(len = 6) {
    const abc = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    const arr = new Uint8Array(len);
    crypto.getRandomValues(arr);
    let out = "";
    for (const v of arr) out += abc[v % abc.length];
    return out;
  }

  global.VP = {
    NF, BRANCH, BREAK_MINUTES, PRESETS, DEFAULT_BONUS_HAND, DEFAULT_BONUS_COMMENT,
    clampInt, fmtInt, fmtTime, fmtDuration, nowMs, escHtml, normName, keyName, initials, avatarHtml,
    plural, withPlural,
    RANKS, LEVEL_XP, XP_RULES, levelFromXp, levelProgress, levelLine,
    defaultLevels, normalizeLevels, initialState, normalizeState,
    ensurePlayers, recomputePlaces, computeStatsFromPlayers, nextBustOrder, rollbackBustKo, TABLE_COUNTS, seatWaitingPlayers,
    buildTelegramPost, parseResultsPost, applyResults, mergePlayers,
    translitRuToEn, translitEnToRu, searchVariants,
    PAY_METHODS, DEFAULT_PAY_METHOD, isPayMethod, payMethodTitle, payMethodLabel,
    normalizePayments, getPayments, totalPaid, entriesOf, effectiveBuyIn, effectiveReentryCost, entryPrices, effectiveFreeEntries,
    addonStackFor, addonCostFor, calcExpected, remainingAmount, payStatus, tariffOf, buyInForTariff, calcPayTotals,
    calcEntries, calcAddonChips, calcTotalChips, calcAvg,
    curLevel, playLevelNum, playLevelIdx, calcPayouts, calcItmPlaces, calcPresent, recalcRating, PT_KO, knockoutPointsPerKo,
    PT_ENTRY, DEFAULT_GUARANTEE, MIN_ITM_PLACES,
    T, isOnBreak, breakRemainingSec, remainingSec, levelRemainingSec,
    lateRegRemainingSec, nextBreakInSec, advanceExpiredLevels, genRoomId,
  };

  // Самопроверка призовой зоны: 100 входов без гарантии → 10 000 очков в ITM.
  try {
    const t = calcPayouts(100, 0.8);
    console.assert(t.TOTAL === 10000 && t.KO_POOL === 2000 && t.ITM_POOL === 8000 && t.P === 15
      && t.payouts.reduce((a, b) => a + b, 0) === 8000, "[rating] self-test FAILED");
  } catch (e) { console.error("[rating] self-test FAILED", e); }
})(window);

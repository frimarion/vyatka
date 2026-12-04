global.window={};global.crypto=require('crypto').webcrypto;
require(require('path').join(__dirname,'..','js','core.js'));
const VP=window.VP; const A=require('assert');

let st=VP.normalizeState(VP.initialState());
st.players=['A','B','C','D'].map(n=>({name:n,present:true,status:'registered'}));
VP.computeStatsFromPlayers(st);
A.equal(st.stats.registered,4); A.equal(st.stats.alive,4);

// старт → пауза → продолжение
VP.T.start(st);
A.ok(st.timer.isRunning && st.timer.levelEndAt>Date.now());
VP.T.pause(st);
A.ok(st.timer.isPaused && st.timer.levelEndAt===null && st.timer.pauseRemainingSec>0);
const remA=st.timer.pauseRemainingSec;
VP.T.plus60(st); A.equal(st.timer.pauseRemainingSec,remA+60);
VP.T.resume(st); A.ok(!st.timer.isPaused && st.timer.levelEndAt);

// брейк замораживает остаток уровня и возвращает его
VP.T.breakStart(st);
A.ok(VP.isOnBreak(st) && st.timer.breakUntil>Date.now());
const saved=st.timer.savedRemainingSec;
VP.T.breakFinish(st);
A.ok(!VP.isOnBreak(st) && Math.abs(VP.remainingSec(st)-saved)<=1);

// авто-переход: уровень просрочен на 3 уровня подряд
st.timer.levelEndAt = Date.now() - (st.structure.levels[1].min+st.structure.levels[2].min)*60000 - 1000;
const before=st.timer.levelIndex;
VP.advanceExpiredLevels(st);
A.ok(st.timer.levelIndex>before, 'levelIndex продвинулся');
A.ok(st.timer.levelEndAt>Date.now(), 'новый дедлайн в будущем');

// места считаются от bustOrder, реентри не ломает нумерацию
const p=n=>st.players.find(x=>x.name===n);
p('A').status='busted'; p('A').bustOrder=VP.nextBustOrder(st);
VP.computeStatsFromPlayers(st);
A.equal(p('A').place,4); A.equal(st.stats.alive,3);
p('B').status='busted'; p('B').bustOrder=VP.nextBustOrder(st);
VP.computeStatsFromPlayers(st);
A.equal(p('B').place,3);
// A возвращается по реентри → его место освобождается, у B оно пересчитывается
p('A').status='registered'; p('A').bustOrder=null; p('A').reentries=1;
VP.computeStatsFromPlayers(st);
A.equal(p('A').place,null); A.equal(p('B').place,4); A.equal(st.stats.alive,3);
A.equal(VP.calcEntries(st),5,'входы = пришедшие + реентри');

// откат вылета снимает только прибавку последнего вылета
const c=p('C'); c.ko=3; c.koDelta={ko:1};
VP.rollbackBustKo(c); A.equal(c.ko,2);

// Из 100 очков за вход 80 идут на места и 20 на нокауты.
const r=VP.calcPayouts(100,0.8);
A.equal(r.TOTAL,10000); A.equal(r.KO_POOL,2000); A.equal(r.ITM_POOL,8000); A.equal(r.P,15);
A.equal(r.payouts.reduce((a,b)=>a+b,0),8000);
// гарантия поднимает банк только если она выше входов
A.equal(VP.calcPayouts(10,0.8,5000).ITM_POOL,4800);
A.equal(VP.calcPayouts(10,0.8,0).TOTAL,1000);

// мест в зоне не меньше десяти, но не больше пришедших
A.equal(VP.calcPayouts(20,0.8).P,10,'20 входов → 10 мест, а не 3');
A.equal(VP.calcPayouts(40,0.8,0,30).P,10);
A.equal(VP.calcPayouts(100,0.8,0,80).P,15,'выше десяти — по-прежнему 15% входов');
A.equal(VP.calcPayouts(9,0.8,0,6).P,6,'6 человек → очки всем шестерым');
A.equal(VP.calcPayouts(14,0.8,0,8).P,8,'реентри людей не добавляют');
{ const z=VP.calcPayouts(20,0.8,0,20); A.equal(z.payouts.reduce((a,b)=>a+b,0),1600);
  A.ok(z.payouts.every((x,i)=>x>0&&(!i||x<=z.payouts[i-1])),'очки убывают и все больше нуля'); }

// поздняя регистрация: остаток = текущий уровень + следующие до ПР
st.tournament.lateRegUntilLevel=6; st.timer.levelIndex=0; st.timer.isRunning=true; st.timer.isPaused=false;
st.timer.levelEndAt=Date.now()+60000;
const lr=VP.lateRegRemainingSec(st);
A.ok(lr>60 && lr<6*20*60, 'ПР считается по уровням: '+lr);

console.log('все проверки прошли');

// Рассадка сохраняет ручные назначения и заполняет самые свободные столы.
{
  const s = VP.normalizeState(VP.initialState());
  s.players = Array.from({ length: 12 }, (_, i) => ({ name: 'Игрок ' + i, present: i < 10 }));
  VP.seatWaitingPlayers(s);
  A.ok(s.players.every(p => p.seatTable == null), 'до жеребьёвки мест нет');
  VP.seatWaitingPlayers(s, 5, true);
  A.deepEqual(VP.TABLE_COUNTS.map(table => s.players.filter(p => p.seatTable === table).length), [2, 2, 2, 2, 2]);
  const moved = s.players[0];
  const emptied = moved.seatTable;
  moved.seatTable = emptied === 5 ? 1 : 5;
  const originalTables = s.players.slice(0, 10).map(p => p.seatTable);
  s.players[10].present = true;
  VP.seatWaitingPlayers(s);
  A.equal(s.players[10].seatTable, emptied);
  A.deepEqual(s.players.slice(0, 10).map(p => p.seatTable), originalTables);
  s.players[0].status = 'busted';
  VP.seatWaitingPlayers(VP.normalizeState(s));
  A.equal(s.players[0].seatTable, undefined, 'вылетевший освобождает стол');
  A.equal(s.players[11].seatTable, undefined, 'непришедший остаётся вне рассадки');
  VP.seatWaitingPlayers(s, 2, true);
  A.deepEqual([1, 2].map(table => s.players.filter(p => p.seatTable === table).length), [5, 5]);
}

// ── Пост для Telegram ──────────────────────────────────────────────────────
{
  const s2 = VP.normalizeState(VP.initialState());
  s2.players = ['Аня','Боря','Вова','Гена','Дима','Женя','Зина'].map(n=>({name:n,present:true,status:'registered'}));
  VP.computeStatsFromPlayers(s2);
  const g = n => s2.players.find(x => x.name === n);
  // вылеты по хронологии: Зина первой, Женя второй
  g('Зина').status='busted'; g('Зина').bustOrder=1;
  g('Женя').status='busted'; g('Женя').bustOrder=2; g('Женя').ko=1;
  VP.computeStatsFromPlayers(s2);
  const post = VP.buildTelegramPost(s2);
  const lines = post.split('\n');
  A.ok(lines[0].endsWith('Аня'), 'первым идёт оставшийся в игре');
  A.ok(post.includes('6. Женя (1 ko)'), 'ноки в строке: ' + post);
  A.ok(post.endsWith('7. Зина'), 'первый вылетевший — последним');
  A.ok(!post.includes('\n\n'), 'семеро пришли — в зоне все, отбивать нечего');
}
{
  const s3 = VP.normalizeState(VP.initialState());
  s3.players = Array.from({length:12},(_,i)=>({name:'Игрок'+(i+1),present:true,status:'busted',bustOrder:12-i}));
  s3.players[0].status='registered'; delete s3.players[0].bustOrder;
  VP.computeStatsFromPlayers(s3);
  const lines = VP.buildTelegramPost(s3).split('\n');
  A.equal(lines[10], '', 'зона из 12 пришедших — 10 мест, отбивка после десятого');
}

// ── Склонение после числа ──────────────────────────────────────────────────
{
  const p = (n) => VP.plural(n, 'уровень', 'уровня', 'уровней');
  A.equal(p(1), 'уровень', '1 уровень');
  A.equal(p(2), 'уровня', '2 уровня');
  A.equal(p(4), 'уровня', '4 уровня');
  A.equal(p(5), 'уровней', '5 уровней');
  A.equal(p(11), 'уровней', '11 — исключение');
  A.equal(p(12), 'уровней', '12 — исключение');
  A.equal(p(21), 'уровень', '21 уровень');
  A.equal(p(22), 'уровня', '22 уровня');
  A.equal(p(0), 'уровней', '0 уровней');
  A.equal(p(111), 'уровней', '111 — исключение');
  A.equal(VP.withPlural(1, 'перерыв', 'перерыва', 'перерывов'), '1 перерыв', 'withPlural склеивает число');
}

// ── Слияние списков ────────────────────────────────────────────────────────
{
  const s3 = VP.normalizeState(VP.initialState());
  s3.players = [
    {name:'Пришёл', present:true, status:'registered'},
    {name:'Вылетел', present:true, status:'busted', bustOrder:1},
    {name:'Не пришёл', present:false, status:'registered'},
  ];
  VP.computeStatsFromPlayers(s3);
  VP.mergePlayers(s3, [{name:'Новый', player_id:7}, {name:'Пришёл', player_id:3}], 'replace');
  const names = s3.players.map(p=>p.name);
  A.ok(names.includes('Пришёл') && names.includes('Вылетел'), 'replace сохраняет пришедших и вылетевших');
  A.ok(!names.includes('Не пришёл'), 'replace выкидывает неотмеченных');
  A.ok(names.includes('Новый'), 'replace добавляет новых из списка');
  A.equal(s3.players.find(p=>p.name==='Пришёл').present, true, 'отметка «пришёл» не сбилась');
  VP.mergePlayers(s3, [{name:'Вылетел', player_id:9}], 'add');
  A.equal(s3.players.find(p=>p.name==='Вылетел').player_id, 9, 'add доклеивает player_id');
  A.equal(s3.players.filter(p=>p.name==='Вылетел').length, 1, 'add не дублирует');

  // Список из TG приносит человека дважды — в руме он должен быть один.
  const s3b = VP.normalizeState(VP.initialState());
  VP.mergePlayers(s3b, [{name:'Андрей Кузнецов'}, {name:'Мария Петрова'}, {name:'андрей  кузнецов', player_id:5}], 'replace');
  A.equal(s3b.players.length, 2, 'replace схлопывает дубли внутри списка');
  A.equal(s3b.players.find(p=>p.name==='Андрей Кузнецов').player_id, 5, 'дубль отдаёт свой player_id первой строке');
  VP.mergePlayers(s3b, [{name:'Олег Волков'}, {name:'Олег Волков'}], 'add');
  A.equal(s3b.players.filter(p=>p.name==='Олег Волков').length, 1, 'add схлопывает дубли внутри списка');
}

// ── Оплата ─────────────────────────────────────────────────────────────────
{
  const s4 = VP.normalizeState(VP.initialState());
  s4.tournament.defaultBuyIn = 1000;
  s4.tournament.reentryCost = 1000;
  s4.players = [{name:'Игрок', present:true, status:'registered'}];
  VP.computeStatsFromPlayers(s4);
  const t = s4.tournament;
  const p = () => s4.players[0];

  A.equal(VP.DEFAULT_PAY_METHOD, 'transfer', 'по умолчанию платят переводом');
  A.equal(VP.PAY_METHODS[0].key, 'transfer', 'перевод — первый в списке способов');

  A.equal(VP.calcExpected(p(), t), 1000, 'один вход по взносу турнира');
  p().reentries = 1;
  A.equal(VP.calcExpected(p(), t), 2000, 'реентри удваивает сумму');
  p().freeEntries = 1;
  A.equal(VP.calcExpected(p(), t), 1000, 'free entry снимает один вход');

  // Реентри дешевле входа
  t.reentryCost = 500;
  p().freeEntries = 0;
  A.equal(VP.calcExpected(p(), t), 1500, 'вход 1000 + реентри 500');
  p().freeEntries = 1;
  A.equal(VP.calcExpected(p(), t), 500, 'free entry гасит вход, остаётся реентри');
  t.reentryCost = 1000;

  p().buyIn = VP.buyInForTariff('half', t);
  A.equal(VP.tariffOf(p(), t), 'half', 'половинный тариф распознаётся');
  A.equal(VP.calcExpected(p(), t), 500, 'половинный взнос');
  p().buyIn = VP.buyInForTariff('free', t);
  A.equal(VP.calcExpected(p(), t), 0, 'free-тариф обнуляет сумму');
  t.reentryCost = 500;
  A.equal(VP.calcExpected(p(), t), 0, 'free-тариф обнуляет и реентри');
  t.reentryCost = 1000;
  p().buyIn = VP.buyInForTariff('full', t);
  A.equal(p().buyIn, null, 'полный тариф = взнос турнира');

  // Взнос турнира сам по себе 0 — это не тариф free, реентри остаётся платным
  p().freeEntries = 0; p().reentries = 1;
  t.defaultBuyIn = 0; t.reentryCost = 500;
  A.equal(VP.calcExpected(p(), t), 500, 'бесплатный вход в турнир не гасит реентри');

  // При взносе 0 ₽ "50%" тоже даёт сумму 0 — без явного p.tariff это было
  // неотличимо от Free и гасило реентри. Тариф хранится явно, поэтому "50%"
  // остаётся "half", а не превращается в "free".
  p().buyIn = VP.buyInForTariff('half', t);
  p().tariff = 'half';
  A.equal(VP.tariffOf(p(), t), 'half', '50% при взносе 0 ₽ — не free');
  A.equal(VP.calcExpected(p(), t), 500, '50% при взносе 0 ₽ не гасит реентри');
  p().buyIn = VP.buyInForTariff('free', t);
  p().tariff = 'free';
  A.equal(VP.calcExpected(p(), t), 0, 'настоящий free-тариф всё же гасит реентри');
  p().tariff = 'full'; p().buyIn = null;

  t.defaultBuyIn = 1000; t.reentryCost = 1000;
  p().reentries = 0;

  // Аддон: не вход, отдельная цена/стек по выбранному размеру
  t.addonEnabled = true;
  t.addon1Stack = 10000; t.addon1Cost = 500;
  t.addon2Stack = 20000; t.addon2Cost = 900;
  t.addon3Stack = 30000; t.addon3Cost = 1200;
  A.equal(VP.addonCostFor(p(), t), 0, 'без выбора аддона цена 0');
  p().addon = 1;
  A.equal(VP.addonStackFor(p(), t), 10000, 'стек аддона 1×');
  A.equal(VP.calcExpected(p(), t), 1500, 'вход 1000 + аддон 500');
  p().addon = 2;
  A.equal(VP.calcExpected(p(), t), 1900, 'вход 1000 + двойной аддон 900');
  p().addonFree = true;
  VP.normalizeState(s4);
  A.equal(p().addonFree, true, 'бесплатность аддона сохраняется при нормализации');
  A.equal(VP.calcExpected(p(), t), 1000, 'бесплатный аддон не увеличивает долг');
  A.equal(VP.addonStackFor(p(), t), 20000, 'бесплатный двойной аддон выдаёт все фишки');
  A.equal(VP.calcAddonChips(s4), 20000, 'бесплатный аддон входит в общее число фишек');
  p().addonFree = false;
  p().buyIn = VP.buyInForTariff('free', t);
  p().tariff = 'free';
  p().reentries = 2;
  for (const tier of [1, 2, 3]) {
    p().addon = tier;
    A.equal(VP.calcExpected(p(), t), 0, `Free обнуляет вход, реентри и аддон ${tier}×`);
    A.equal(VP.addonStackFor(p(), t), t[`addon${tier}Stack`], 'Free сохраняет фишки аддона');
  }
  p().addon = 2;
  p().tariff = 'full';
  A.equal(VP.calcExpected(p(), t), 2900, 'возврат с Free восстанавливает цену реентри и аддона');
  p().reentries = 0;
  p().tariff = null;
  A.equal(VP.calcExpected(p(), t), 0, 'старый Free без явного тарифа также обнуляет аддон');
  p().tariff = 'full';
  p().buyIn = VP.buyInForTariff('full', t);
  t.addonEnabled = false;
  A.equal(VP.calcExpected(p(), t), 1000, 'выключенный аддон не считается, даже если у игрока выбран размер');
  t.addonEnabled = true;
  p().addon = 0;

  p().payments = [{method:'transfer', amount:600}];
  A.equal(VP.totalPaid(p()), 600);
  A.equal(VP.remainingAmount(p(), t), 400, 'остаток после частичной оплаты');
  A.equal(VP.payStatus(p(), t), 'part');
  p().payments.push({method:'cash', amount:400});
  A.equal(VP.payStatus(p(), t), 'paid', 'две части закрывают сумму');

  const totals = VP.calcPayTotals(s4);
  A.equal(totals.transfer, 600); A.equal(totals.cash, 400); A.equal(totals.card, 0);
  A.equal(totals.total, 1000); A.equal(totals.debt, 0); A.equal(totals.settled, 1);

  // нормализация: битый способ чинится на перевод, нулевые платежи отбрасываются
  s4.players[0].payments = [{method:'btc', amount:100}, {method:'card', amount:0}];
  VP.normalizeState(s4);
  A.deepEqual(s4.players[0].payments, [{method:'transfer', amount:100}], 'платежи нормализуются');
}

console.log('пост, слияние и оплата — проверки прошли');

// ── Разбор поста с результатами ─────────────────────────────────────────────
// Ключевое свойство: пост, разобранный обратно, даёт те же места.
{
  const s = VP.normalizeState(VP.initialState());
  s.players = ['Пётр Иванов','Сергей Втюрин','Олег Русских','Илья Метелёв','Павел Огородов']
    .map((n) => ({ name:n, present:true, status:'registered' }));
  VP.computeStatsFromPlayers(s);
  // вылетают четверо: Павел первым (5 место), Пётр последним из них (2 место)
  ['Павел Огородов','Илья Метелёв','Олег Русских','Пётр Иванов'].forEach((n, i) => {
    const p = s.players.find((x) => x.name === n);
    p.status = 'busted'; p.bustOrder = i + 1; p.ko = i;
  });
  VP.computeStatsFromPlayers(s);
  const post = VP.buildTelegramPost(s);
  A.ok(post.includes('Сергей Втюрин'), 'победитель в посте');

  // разбираем тот же пост в чистое состояние — места должны совпасть
  const s2 = VP.normalizeState(VP.initialState());
  s2.players = s.players.map((p) => ({ name:p.name, present:true, status:'registered' }));
  const rows = VP.parseResultsPost(post);
  A.equal(rows.length, 5, 'разобраны все пять строк');
  A.equal(rows[0].name, 'Сергей Втюрин');
  const res = VP.applyResults(s2, rows);
  A.equal(res.applied, 5); A.equal(res.notFound.length, 0); A.equal(res.missing.length, 0);
  VP.computeStatsFromPlayers(s2);
  // У вылетевших место обязано совпасть; победитель в исходном состоянии ещё
  // в игре (place=null) — пост объявляет его первым, это и проверяем отдельно.
  s.players.filter((p) => p.status === 'busted').forEach((p) => {
    const q = s2.players.find((x) => x.name === p.name);
    A.equal(q.place, p.place, `место ${p.name} пережило круг пост → разбор`);
    A.equal(q.ko, p.ko, `ноки ${p.name} пережили круг`);
  });
  A.equal(s2.players.find((x) => x.name === 'Сергей Втюрин').place, 1, 'победитель — первое место');
  A.equal(s2.stats.alive, 0, 'после разбора поста живых не осталось');

  // имя не из этой комнаты уходит в notFound, а не молча теряется
  const s3 = VP.normalizeState(VP.initialState());
  s3.players = [{ name:'Сергей Втюрин', present:true, status:'registered' }];
  const r3 = VP.applyResults(s3, VP.parseResultsPost(post));
  A.equal(r3.applied, 1);
  A.equal(r3.notFound.length, 4, 'остальные четверо — notFound');

  // «4. Имя (2 ko)» — вторая нумерация своего же поста
  const plain = VP.parseResultsPost('1. Анна Ш. (3 ko)\n2) Борис К.\nмусор\n3. Вера Л.');
  A.equal(plain.length, 3);
  A.equal(plain[0].ko, 3);
  A.equal(plain[1].name, 'Борис К.');
}

console.log('разбор поста — проверки прошли');

// Пришедший, которого нет в посте, остаётся в игре и сдвигает места — про него
// обязаны сказать, иначе оператор увидит «победитель на 2 месте» без причины.
{
  const s = VP.normalizeState(VP.initialState());
  s.players = ['Анна','Борис','Вера'].map((n) => ({ name:n, present:true, status:'registered' }));
  const res = VP.applyResults(s, VP.parseResultsPost('1. Борис\n2. Вера'));
  VP.computeStatsFromPlayers(s);
  A.deepEqual(res.missing, ['Анна'], 'не упомянутый в посте попал в missing');
  A.equal(s.players.find((p) => p.name === 'Борис').place, 2, 'места сдвинулись на живую Анну');
  A.equal(s.stats.alive, 1);
}

console.log('пропущенные в посте — проверки прошли');

// ── Транслит-поиск по базе игроков ──────────────────────────────────────────
// Одного человека в базе пишут и кириллицей, и латиницей — запрос обязан
// уходить обоими вариантами, иначе «Petr» не найдёт «Пётр».
{
  A.equal(VP.translitRuToEn('Пётр'), 'petr');
  A.equal(VP.translitRuToEn('Щукин'), 'schukin');
  A.equal(VP.translitEnToRu('shabalin'), 'шабалин');
  A.equal(VP.translitEnToRu('zhukov'), 'жуков', 'диграф zh разбирается раньше z');

  const v = VP.searchVariants('Петр');
  A.ok(v.includes('Петр') && v.includes('petr'), 'оба варианта в наборе: ' + v.join('|'));
  A.ok(VP.searchVariants('petr').includes('петр'), 'латиница даёт кириллический вариант');

  // Дубли не плодим: для латиницы транслит ru→en совпадает с исходником
  A.equal(new Set(VP.searchVariants('ivan')).size, VP.searchVariants('ivan').length);
  // Короткие запросы и спецсимволы ilike отсекаются
  A.deepEqual(VP.searchVariants('п'), [], 'один символ — не ищем');
  A.ok(VP.searchVariants('пет%р(').every((p) => !/[%,()]/.test(p)), 'спецсимволы вырезаны');
}

console.log('транслит-поиск — проверки прошли');

// ── Умолчания нового турнира ───────────────────────────────────────────────
{
  const s5 = VP.normalizeState(VP.initialState());
  A.equal(s5.tournament.startStack, 30000, 'стартовый стек по умолчанию');
  A.equal(s5.tournament.defaultBuyIn, 800, 'взнос по умолчанию');
  A.equal(s5.tournament.reentryCost, 500, 'реентри по умолчанию');
  // Старый турнир без цены реентри: реентри считается по взносу
  const old = VP.normalizeState({ tournament: { startStack: 30000, defaultBuyIn: 1000 } });
  A.equal(old.tournament.reentryCost, 1000, 'у старых турниров реентри = взнос');
}

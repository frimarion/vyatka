"use strict";

const fs = require("node:fs");
const vm = require("node:vm");
const assert = require("node:assert/strict");

const configSource = fs.readFileSync("js/config.js", "utf8");
const BIG_PROBE = "a".repeat(40000);

function makeContext(fetchImpl, storageData = {}) {
  const store = new Map(Object.entries(storageData));
  const localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)); },
    removeItem: (k) => { store.delete(k); },
  };
  const ctx = {
    window: {},
    navigator: {},
    localStorage,
    fetch: fetchImpl,
    AbortController,
    Headers,
    Response,
    TypeError,
    Set,
    Date,
    console,
    setTimeout: (fn) => setTimeout(fn, 5),
    clearTimeout,
  };
  ctx.window = ctx;
  ctx.window.addEventListener = () => {};
  vm.createContext(ctx);
  vm.runInContext(configSource, ctx);
  return { ctx, store };
}

const hang = (_url, opts) => new Promise((_, reject) => {
  opts.signal.addEventListener("abort", () => {
    const e = new Error("aborted");
    e.name = "AbortError";
    reject(e);
  });
});

const okJson = (body = '{"ok":true}') => new Response(body, {
  status: 200,
  headers: { "content-type": "application/json" },
});

(async () => {
  // 1. Стартовые адреса: /sb — основной для HTTP, api — прямой для realtime, gw — для VPN.
  {
    const { ctx } = makeContext(async () => new Response(BIG_PROBE));
    await ctx.__sbHostPick;
    assert.equal(ctx.SUPABASE_URL, "https://vyatkapoker.ru/sb");
    assert.equal(ctx.SUPABASE_DIRECT_URL, "https://api.vyatkapoker.ru");
    assert.deepEqual(Array.from(ctx.SUPABASE_HOSTS), [
      "https://vyatkapoker.ru/sb",
      "https://api.vyatkapoker.ru",
      "https://gw.vyatkapoker.ru",
    ]);
  }

  // 2. Гонка net_probe: при зависших РФ-хостах выбирается gw, но не закрепляется в localStorage.
  {
    const { ctx, store } = makeContext((url, opts) => {
      if (url.startsWith("https://gw.vyatkapoker.ru/rest/v1/rpc/net_probe")) {
        return Promise.resolve(new Response(BIG_PROBE));
      }
      return hang(url, opts);
    });
    await ctx.__sbHostPick;
    assert.equal(ctx.SUPABASE_URL, "https://gw.vyatkapoker.ru");
    assert.equal(store.has("vp_sb_host3"), false);
  }

  // 3. Read-only POST RPC и /auth/v1/token переключаются на запасной хост при таймауте.
  for (const path of [
    "/rest/v1/rpc/vp_app_me",
    "/rest/v1/rpc/vp_app_rating",
    "/rest/v1/rpc/vp_tournament_roster",
    "/rest/v1/rpc/vp_tournament_results",
    "/rest/v1/rpc/vp_app_final_excluded",
    "/rest/v1/rpc/vp_display_rooms",
    "/rest/v1/rpc/server_time_ms",
    "/auth/v1/token?grant_type=password",
  ]) {
    const calls = [];
    const { ctx } = makeContext((url, opts) => {
      if (url.includes("/rpc/net_probe")) return Promise.resolve(new Response(BIG_PROBE));
      calls.push(url);
      return calls.length === 1 ? hang(url, opts) : Promise.resolve(okJson());
    });
    await ctx.__sbHostPick;
    const res = await ctx.sbFetchFailover("https://api.vyatkapoker.ru" + path, { method: "POST", body: "{}" });
    assert.equal(res.status, 200);
    assert.equal(calls.length, 2);
    assert.ok(calls[0].startsWith("https://vyatkapoker.ru/sb/"), path);
    assert.ok(calls[1].startsWith("https://api.vyatkapoker.ru/"), path);
    assert.equal(ctx.SUPABASE_URL, "https://api.vyatkapoker.ru");
  }

  // 4. Таймаут на записи не повторяет запрос на запасном хосте (защита от двойной регистрации).
  {
    let calls = 0;
    const { ctx } = makeContext((url, opts) => {
      if (url.includes("/rpc/net_probe")) return Promise.resolve(new Response(BIG_PROBE));
      calls++;
      return hang(url, opts);
    });
    await ctx.__sbHostPick;
    await assert.rejects(
      ctx.sbFetchFailover("https://vyatkapoker.ru/sb/rest/v1/rpc/vp_app_register", { method: "POST", body: "{}" }),
      { name: "AbortError" },
    );
    assert.equal(calls, 1);
  }

  // 5. Немедленная сетевая ошибка (TypeError) на записи переключает хост.
  {
    const calls = [];
    const { ctx } = makeContext(async (url) => {
      if (url.includes("/rpc/net_probe")) return new Response(BIG_PROBE);
      calls.push(url);
      if (calls.length === 1) throw new TypeError("Failed to fetch");
      return okJson();
    });
    await ctx.__sbHostPick;
    const res = await ctx.sbFetchFailover("https://vyatkapoker.ru/sb/rest/v1/rpc/vp_app_register", { method: "POST", body: "{}" });
    assert.equal(res.status, 200);
    assert.equal(calls.length, 2);
  }

  // 6. 502/522 на повторяемом запросе переключают на запасной хост; 403 — нет.
  for (const status of [502, 522]) {
    const calls = [];
    const { ctx } = makeContext(async (url) => {
      if (url.includes("/rpc/net_probe")) return new Response(BIG_PROBE);
      calls.push(url);
      return calls.length === 1 ? new Response("gateway error", { status }) : okJson();
    });
    await ctx.__sbHostPick;
    const res = await ctx.sbFetchFailover("https://vyatkapoker.ru/sb/rest/v1/rpc/vp_app_rating", { method: "POST", body: "{}" });
    assert.equal(res.status, 200);
    assert.equal(calls.length, 2);
  }
  {
    let calls = 0;
    const { ctx } = makeContext(async (url) => {
      if (url.includes("/rpc/net_probe")) return new Response(BIG_PROBE);
      calls++;
      return new Response('{"message":"forbidden"}', { status: 403 });
    });
    await ctx.__sbHostPick;
    const res = await ctx.sbFetchFailover("https://vyatkapoker.ru/sb/rest/v1/rpc/vp_app_me", { method: "POST", body: "{}" });
    assert.equal(res.status, 403);
    assert.equal(calls, 1);
  }

  // 7. Null-body статус 204 не падает при создании Response.
  {
    const { ctx } = makeContext(async (url) => {
      if (url.includes("/rpc/net_probe")) return new Response(BIG_PROBE);
      return new Response(null, { status: 204 });
    });
    await ctx.__sbHostPick;
    const res = await ctx.sbFetchFailover("https://vyatkapoker.ru/sb/rest/v1/rooms?id=eq.1", { method: "PATCH", body: "{}" });
    assert.equal(res.status, 204);
  }

  // 8. Переписывание и фоллбек URL аватарок + resetNetworkHost.
  {
    const { ctx, store } = makeContext(async () => new Response(BIG_PROBE));
    await ctx.__sbHostPick;
    assert.equal(
      ctx.vpAvatarSrc("https://api.vyatkapoker.ru/storage/v1/object/public/avatars/1.jpg"),
      "https://vyatkapoker.ru/sb/storage/v1/object/public/avatars/1.jpg",
    );
    assert.equal(
      ctx.vpAvatarSrc("https://sun9-1.userapi.com/photo.jpg"),
      "https://sun9-1.userapi.com/photo.jpg",
    );
    const img = {
      src: "https://vyatkapoker.ru/sb/storage/v1/object/public/avatars/1.jpg",
      dataset: {},
      style: {},
      getAttribute() { return this.src; },
    };
    ctx.vpRetryAvatar(img);
    assert.equal(img.src, "https://api.vyatkapoker.ru/storage/v1/object/public/avatars/1.jpg");
    ctx.vpRetryAvatar(img);
    assert.equal(img.src, "https://gw.vyatkapoker.ru/storage/v1/object/public/avatars/1.jpg");
    ctx.vpRetryAvatar(img);
    assert.equal(img.style.visibility, "hidden");

    ctx.SUPABASE_URL = "https://api.vyatkapoker.ru";
    store.set("vp_sb_host3", "https://api.vyatkapoker.ru");
    ctx.resetNetworkHost();
    await ctx.__sbHostPick;
    assert.equal(ctx.SUPABASE_URL, "https://vyatkapoker.ru/sb");
  }

  // 9. Диагностика связи vpNetProbe: замеряет все 3 хоста, шлёт report_net_probe и соблюдает интервал 6 ч.
  {
    const reports = [];
    const { ctx, store } = makeContext(async (url, opts) => {
      if (url.includes("/rpc/net_probe")) return new Response(BIG_PROBE);
      if (url.includes("/rpc/report_net_probe")) {
        reports.push(JSON.parse(opts.body).p_payload);
        return new Response(null, { status: 204 });
      }
      return okJson();
    });
    await ctx.__sbHostPick;
    assert.equal(await ctx.vpNetProbe({ platform: "ios", version: "7.10" }), true);
    assert.equal(reports.length, 1);
    assert.deepEqual(reports[0].results.map((r) => r.host), ["/sb", "api", "gw"]);
    assert.equal(reports[0].platform, "ios");
    assert.equal(reports[0].via_host, "https://vyatkapoker.ru/sb");
    assert.equal(store.get("vp_netprobe_q"), "[]");
    // Повторный запуск в пределах 6 часов пропускается.
    assert.equal(await ctx.vpNetProbe({ platform: "ios" }), false);
    assert.equal(reports.length, 1);
  }

  console.log("network-failover: all checks passed");
})();

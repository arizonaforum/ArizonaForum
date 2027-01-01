import { existsSync } from "node:fs";
import { runGerstlix, closeGerstlix } from "./gerstlix.mjs";
import { runCheckJb } from "./checkjb.mjs";

const API_VERSION = "5.199";
const { WORKER_URL, API_KEY, VK_TOKEN } = process.env;
const FORUM_COOKIE = process.env.FORUM_COOKIE || "";
const USER_AGENT =
  process.env.USER_AGENT ||
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";

// Куки: принимаем строку «имя=значение; имя=значение» или JSON-экспорт из Cookie Editor
function parseCookies(raw) {
  const str = String(raw || "").trim();
  if (!str) return [];
  if (str.startsWith("[") || str.startsWith("{")) {
    try {
      const j = JSON.parse(str);
      const arr = Array.isArray(j) ? j : j.cookies || [];
      return arr.filter((c) => c && c.name && c.value !== undefined).map((c) => ({ name: String(c.name), value: String(c.value) }));
    } catch {
      return [];
    }
  }
  return str
    .replace(/^cookie:\s*/i, "")
    .split(";")
    .map((c) => c.trim())
    .filter((c) => c.includes("="))
    .map((c) => ({ name: c.slice(0, c.indexOf("=")).trim(), value: c.slice(c.indexOf("=") + 1).trim() }));
}
// В разделах (жалобы) не присылаем темы, у которых уже есть тег: «Рассмотрено», «Отказано», «На рассмотрении» и т.п.
// Отключить: переменная SKIP_PREFIXED=0
const SKIP_PREFIXED = process.env.SKIP_PREFIXED !== "0";
const COOKIES = parseCookies(FORUM_COOKIE);
const COOKIE_HEADER = COOKIES.map((c) => `${c.name}=${c.value}`).join("; ");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Раздел жалоб на администрацию, который проверяет /checkjb
const JB_FORUM = (process.env.JB_FORUM || "https://forum.arizona-rp.com/forums/3870").replace(/\/+$/, "");
const MAX_IMAGE_BYTES = 12 * 1024 * 1024;

// ====================== Воркер (настройки) ======================

async function workerCall(path, method = "GET", body) {
  const r = await fetch(WORKER_URL.replace(/\/+$/, "") + path, {
    method,
    headers: { Authorization: `Bearer ${API_KEY}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!r.ok) throw new Error(`воркер ответил ${r.status} (проверьте WORKER_URL и API_KEY)`);
  return r.json();
}

// ====================== ВКонтакте ======================

async function vk(method, params) {
  const body = new URLSearchParams({ ...params, access_token: VK_TOKEN, v: API_VERSION });
  const r = await fetch(`https://api.vk.com/method/${method}`, { method: "POST", body });
  const data = await r.json();
  if (data.error) {
    const err = new Error(`VK ${data.error.error_code}: ${data.error.error_msg}`);
    err.code = data.error.error_code;
    throw err;
  }
  return data.response;
}

const send = (peer, message) =>
  vk("messages.send", {
    peer_id: peer,
    random_id: Math.floor(Math.random() * 2147483647),
    message: String(message).slice(0, 4000),
    dont_parse_links: 1,
    disable_mentions: 1,
  });

// Отправка одному получателю через peer_ids: так ВК возвращает conversation_message_id, по нему сообщение можно изменить
async function sendRaw(peer, message, keyboard) {
  const params = {
    peer_ids: String(peer),
    random_id: Math.floor(Math.random() * 2147483647),
    message: String(message).slice(0, 4000),
    dont_parse_links: 1,
    disable_mentions: 1,
  };
  if (keyboard) params.keyboard = keyboard;
  const res = await vk("messages.send", params);
  const item = Array.isArray(res) ? res[0] : null;
  if (item && item.error) {
    const err = new Error(`VK ${item.error.code}: ${item.error.description}`);
    err.code = item.error.code;
    throw err;
  }
  return item ? item.conversation_message_id || null : null;
}

// Сообщение с кнопкой-ссылкой. Если в сообществе выключены кнопки, шлём обычным текстом (ссылка есть и в тексте).
// С wantId возвращает id сообщения в беседе (нужен, чтобы потом дописать статус жалобы), иначе null
async function sendButton(peer, message, link, label, wantId = false) {
  const keyboard = link ? JSON.stringify({ inline: true, buttons: [[{ action: { type: "open_link", link, label: label.slice(0, 40) } }]] }) : null;
  if (wantId) {
    try {
      return await sendRaw(peer, message, keyboard);
    } catch (e) {
      if (e.code === 917 || e.code === 945) throw e;
      if (keyboard && (e.code === 911 || e.code === 912)) {
        try {
          return await sendRaw(peer, message, null);
        } catch (e2) {
          if (e2.code === 917 || e2.code === 945) throw e2;
        }
      }
      // способ отправки не подошёл: шлём обычным образом, но без отслеживания
    }
  }
  if (!keyboard) {
    await send(peer, message);
    return null;
  }
  try {
    await vk("messages.send", {
      peer_id: peer,
      random_id: Math.floor(Math.random() * 2147483647),
      message: String(message).slice(0, 4000),
      keyboard,
      dont_parse_links: 1,
      disable_mentions: 1,
    });
  } catch (e) {
    if (e.code !== 911 && e.code !== 912) throw e;
    await send(peer, message);
  }
  return null;
}

// ====================== Проверка ======================

// Если воркер не смог сохранить состояние (например, закончился суточный лимит записей Cloudflare), помним сделанное в этом процессе:
// иначе каждую минуту одни и те же уведомления отправлялись бы заново
const localCursor = new Map(); // `${peer}|${id}` → курсор
const localTrack = new Set(); // `${peer}|${cmid}|${статус}`: жалобы, у которых мы уже обновили сообщение

// Подключившиеся к /checkjb админы: спрашиваем у воркера один раз и держим в памяти, раз в несколько минут обновляем
const JB_REFRESH_MS = 3 * 60 * 1000;
let jbCache = null; // { admins, tests, cursor, retries, at }
async function loadJb(force = false) {
  const now = Date.now();
  if (!force && jbCache && now - jbCache.at < JB_REFRESH_MS) return jbCache;
  const c = ((await workerCall("/api/jb")) || {}).checkjb;
  const local = jbCache ? jbCache.cursor : null;
  if (!c) {
    jbCache = { admins: [], tests: [], cursor: null, retries: {}, at: now };
  } else {
    // Если воркер не смог сохранить наш прошлый курсор, верим своему (он новее)
    const newer = c.cursor !== null && c.cursor !== undefined && local !== null && local > c.cursor;
    jbCache = {
      admins: c.admins || [],
      tests: c.tests || [],
      cursor: c.cursor === null || c.cursor === undefined ? null : newer ? local : c.cursor,
      retries: newer ? jbCache.retries : c.retries || {},
      at: now,
    };
  }
  return jbCache;
}
const withLocal = (peer, id, cursor) => {
  const l = localCursor.get(`${peer}|${id}`);
  return cursor !== null && cursor !== undefined && l !== undefined && l > cursor ? l : cursor;
};

const DEFAULT_STALE_MS = 18 * 60 * 60 * 1000; // режим 2 по умолчанию: предупредить через 18 часов
const DEADLINE_MS = 24 * 60 * 60 * 1000; // из скольких часов считаем просрочку

// Кто проверяет жалобы. Покраска это надпись под ником автора (Хелпер, Администратор и так далее)
const REVIEWER_RANK = /хелпер|администратор|куратор/; // «Мл. Администратор» тоже подходит, он содержит слово «администратор»
const CHECKER_RANK = /хелпер|администратор|куратор|лидер/; // для просрочки к ним добавляются лидеры
// У заместителей лидеров покраски нет, их узнаём по словам в сообщении
const VERDICT_WORDS = /одобрен|отказан|являюсь заместител|вердикт|примечани|рассмотрено|закрыто|одобряю|отказываю/;
const normRank = (t) => String(t || "").toLowerCase().replace(/ё/g, "е").replace(/[.\s]+/g, " ").trim();
const isReviewer = (p) => REVIEWER_RANK.test(normRank(p.banner));
// Сообщение уже от проверяющего? В первом сообщении темы слова-признаки не ищем: это сама жалоба
const isChecked = (p, isFirst) => CHECKER_RANK.test(normRank(p.banner)) || (!isFirst && VERDICT_WORDS.test(normRank(p.text)));

const TRACK_TTL_MS = 7 * 24 * 60 * 60 * 1000; // сколько дней ждём решения по жалобе
const MAX_TRACK_CHECKS = 30; // сколько жалоб проверяем за один заход, чтобы не нагружать форум

const statusLine = (w) => (w.st === 1 ? "🔎 Жалоба была взята на рассмотрение" : w.st === 2 ? `✅ РАССМОТРЕЛ ${w.nick}` : "✅ ЖАЛОБА РАССМОТРЕНА");

async function runOnce() {
  const state = await workerCall("/api/state");
  const report = { subs: 0, checked: 0, sent: 0, errors: [] };

  // Одну и ту же ссылку, за которой следят несколько бесед, читаем один раз
  const groups = new Map();
  for (const c of state.chats) {
    for (const sub of c.subs) {
      if (!groups.has(sub.id)) groups.set(sub.id, { sub, members: [] });
      groups.get(sub.id).members.push({ peer: c.peer, sub, cursor: withLocal(c.peer, sub.id, sub.cursor), track: Array.isArray(sub.track) ? sub.track.slice() : [], trackChanged: false });
    }
  }
  report.subs = groups.size;

  const updates = [];
  const drop = new Set();
  let n = 0;

  // Подписки на leaders.gerstlix.com обрабатывает отдельный модуль
  const glGroups = new Map([...groups].filter(([, g]) => g.sub.kind.startsWith("gl_")));
  if (glGroups.size) await runGerstlix({ groups: glGroups, send, vk, report, updates, drop });

  for (const [id, g] of groups) {
    if (glGroups.has(id)) continue;
    n++;
    const origin = new URL(g.sub.url).origin;
    let minCursor = null;
    for (const m of g.members) {
      if (g.sub.kind === "thread" && m.sub.mode === 2) continue; // режим 2 смотрит только на последнее сообщение
      if (m.cursor !== null && (minCursor === null || m.cursor < minCursor)) minCursor = m.cursor;
    }

    let data;
    try {
      data = g.sub.kind === "forum" ? await readForum(g.sub.url) : await readThread(g.sub.url, minCursor);
    } catch (e) {
      report.errors.push(`ссылка №${n}: ${e.message}`);
      continue;
    }
    report.checked++;
    const latest = data.items[data.items.length - 1].id;

    for (const mem of g.members) {
      // Режим 2 (только темы): предупредить, если в теме давно нет новых сообщений
      if (g.sub.kind === "thread" && mem.sub.mode === 2) {
        const last = data.items[data.items.length - 1];
        const done = mem.cursor || 0; // id последнего сообщения, о котором уже предупредили
        // Последним ответил проверяющий (покраска или слова вердикта): проверено, предупреждать не нужно
        if (isChecked(last, last.id === data.firstId)) {
          if (data.title && data.title !== mem.sub.title) updates.push({ peer: mem.peer, id, cursor: done, title: data.title });
          continue;
        }
        if (!last.time) {
          report.errors.push(`ссылка №${n}: не удалось определить время последнего сообщения. ${(last.debug || "").replace(/\s+/g, " ").slice(0, 1500)}`);
          continue;
        }
        const limit = Number(mem.sub.staleMs) || DEFAULT_STALE_MS;
        if (Date.now() - last.time <= limit || last.id === done) {
          if (data.title && data.title !== mem.sub.title) updates.push({ peer: mem.peer, id, cursor: done, title: data.title });
          continue;
        }
        try {
          await sendButton(mem.peer, staleText(data.title, last, limit, origin), `${origin}/posts/${last.id}/`, "🔗 Открыть тему");
          report.sent++;
        } catch (e) {
          if (e.code === 917 || e.code === 945) drop.add(mem.peer);
          else report.errors.push(`не удалось написать в беседу: ${e.message}`);
          continue;
        }
        updates.push({ peer: mem.peer, id, cursor: last.id, title: data.title });
        continue;
      }

      // Первый раз: просто запоминаем, что уже есть, ничего не отправляем
      if (mem.cursor === null) {
        updates.push({ peer: mem.peer, id, cursor: latest, title: data.title });
        continue;
      }
      const fresh = data.items.filter((i) => i.id > mem.cursor);
      if (!fresh.length) {
        if (data.title && data.title !== mem.sub.title) updates.push({ peer: mem.peer, id, cursor: mem.cursor, title: data.title });
        continue;
      }

      const kw = mem.sub.kw || [];
      const candidates = g.sub.kind === "forum" && SKIP_PREFIXED ? fresh.filter((i) => !i.prefix) : fresh;
      const shown = kw.length ? candidates.filter((i) => matches(i, kw)) : candidates;

      let cursor = fresh[fresh.length - 1].id;
      if (shown.length) {
        const out = buildMessages(g.sub, data.title, shown, origin);
        let lastOkId = null;
        let failed = false;
        for (const m of out) {
          try {
            const cmid = await sendButton(mem.peer, m.text, m.link, m.label, !!m.thread);
            report.sent++;
            lastOkId = m.upTo;
            // Жалобу берём под наблюдение: когда её рассмотрят, допишем статус к этому сообщению
            if (cmid && m.thread) {
              mem.track.push({ t: m.thread, cmid, title: m.title, text: m.text, link: m.link, at: Date.now(), st: 0, fresh: true });
              mem.trackChanged = true;
            }
            await sleep(350);
          } catch (e) {
            if (e.code === 917 || e.code === 945) drop.add(mem.peer); // бота убрали из беседы
            else report.errors.push(`не удалось написать в беседу: ${e.message}`);
            failed = true;
            break;
          }
        }
        if (failed) {
          if (lastOkId === null) continue; // ничего не ушло: отметку не двигаем, попробуем снова
          cursor = lastOkId; // часть ушла: двигаем только до последнего отправленного
        }
      }
      updates.push({ peer: mem.peer, id, cursor, title: data.title });
    }
  }

  await processTracking(groups, glGroups, report, drop);
  for (const [id, g] of groups) {
    if (g.sub.kind !== "forum") continue;
    for (const mem of g.members) {
      if (mem.trackChanged) updates.push({ peer: mem.peer, id, track: mem.track.map(({ fresh, ...e }) => e) });
    }
  }

  // Жалобы на администрацию: ищем в них ники и тэги админов, подключившихся командой /checkjb.
  // Список админов берём из памяти, а жалобы разбираем по одной за заход
  let jb = null;
  try {
    const cur = await loadJb();
    if (cur.admins.length || cur.tests.length) {
      jb = await runCheckJb({
        state: cur,
        deps: { getHtml, readForum, sendButton, downloadImages, sleep, forumUrl: JB_FORUM, refreshAdmins: () => loadJb(true) },
        report,
        drop,
        skipPrefixed: SKIP_PREFIXED,
      });
      if (jb) {
        jbCache.cursor = jb.cursor;
        jbCache.retries = jb.retries;
        jbCache.tests = jbCache.tests.filter((t) => !jb.testsDone.some((d) => String(d.peer) === String(t.peer) && d.url === t.url));
      }
    }
  } catch (e) {
    report.errors.push(`checkjb: ${e.message}`);
  }

  for (const u of updates) if (u.cursor !== null && u.cursor !== undefined && Number.isFinite(Number(u.cursor))) localCursor.set(`${u.peer}|${u.id}`, Number(u.cursor));
  if (updates.length || drop.size || jb) {
    const body = { updates, drop: [...drop], ...(jb ? { checkjb: jb } : {}) };
    try {
      await workerCall("/api/state", "POST", body);
    } catch (e) {
      await sleep(2000); // одна повторная попытка
      try {
        await workerCall("/api/state", "POST", body);
      } catch (e2) {
        report.errors.push(`не удалось сохранить состояние в воркере: ${e2.message}`);
      }
    }
  }
  return report;
}

// ====================== Жалобы: ждём решения и дописываем статус ======================

// Заходит в жалобу и смотрит: взяли ли на рассмотрение (метка темы), ответил ли проверяющий
async function analyzeComplaint(origin, tid) {
  const base = `${origin}/threads/${tid}`;
  const first = await getHtml(`${base}/`);
  const prefix = parsePrefix(first.html);
  let posts = parsePosts(first.html, Infinity);
  if (!posts.length) throw new Error("сообщения не найдены");
  const complaint = posts[0]; // первое сообщение темы: жалоба от обычного игрока, его пропускаем
  const lastPage = maxPage(first.html);
  let reviewer = posts.slice(1).find(isReviewer);
  // Ответов могло набежать на несколько страниц: ищем проверяющего дальше, пока не найдём
  for (const pg of lastPage > 2 ? [2, lastPage] : lastPage > 1 ? [2] : []) {
    if (reviewer) break;
    await sleep(250);
    const more = parsePosts((await getHtml(`${base}/page-${pg}`)).html, Infinity);
    posts = posts.concat(more);
    reviewer = more.find(isReviewer);
  }
  const p = normRank(prefix);
  return {
    prefix,
    reviewer: reviewer ? { nick: reviewer.nick || reviewer.author || "неизвестно" } : null,
    taking: /на рассмотрени/.test(p),
    finalPrefix: !/на рассмотрени/.test(p) && /одобрен|отказан|рассмотрен|закрыт|решен/.test(p),
    noBanner: !complaint.banner && !posts.some((x) => x.banner),
    debug: complaint.bannerDebug || "",
  };
}

// Меняет отправленное сообщение. Если нельзя (например, прошло больше суток), пишет новое
async function updateComplaintMessage(peer, e, w) {
  const text = `${e.text}\n\n${statusLine(w)}`.slice(0, 4000);
  const label = "🔗 Открыть жалобу";
  const keyboard = JSON.stringify({ inline: true, buttons: [[{ action: { type: "open_link", link: e.link, label } }]] });
  const base = { peer_id: peer, conversation_message_id: e.cmid, message: text, dont_parse_links: 1 };
  try {
    try {
      await vk("messages.edit", { ...base, keyboard });
    } catch (err) {
      if (err.code !== 911 && err.code !== 912) throw err;
      await vk("messages.edit", base);
    }
  } catch (err) {
    if (err.code === 917 || err.code === 945) throw err;
    await sendButton(peer, `${statusLine(w)}\n\n📝 Жалоба: ${e.title}\n🔗 ${e.link}`, e.link, label);
  }
}

async function processTracking(groups, glGroups, report, drop) {
  const jobs = new Map();
  for (const [id, g] of groups) {
    if (glGroups.has(id) || g.sub.kind !== "forum") continue;
    const origin = new URL(g.sub.url).origin;
    for (const mem of g.members) {
      const before = mem.track.length;
      mem.track = mem.track.filter((e) => Date.now() - e.at < TRACK_TTL_MS); // слишком старые не ждём
      if (mem.track.length !== before) mem.trackChanged = true;
      for (const e of mem.track) if (!e.fresh) jobs.set(`${origin}|${e.t}`, { origin, tid: e.t, res: null });
    }
  }

  // Если жалоб больше лимита, каждую минуту берём следующую порцию, чтобы дошла очередь до всех
  const all = [...jobs.values()];
  const start = all.length > MAX_TRACK_CHECKS ? (Math.floor(Date.now() / 60000) * MAX_TRACK_CHECKS) % all.length : 0;
  const batch = all.length > MAX_TRACK_CHECKS ? Array.from({ length: MAX_TRACK_CHECKS }, (_, i) => all[(start + i) % all.length]) : all;
  for (const job of batch) {
    try {
      job.res = await analyzeComplaint(job.origin, job.tid);
      if (job.res.noBanner) report.errors.push(`жалоба ${job.tid}: не нашёл покраску (надпись под ником) у авторов. ${job.res.debug}`.slice(0, 1500));
    } catch (e) {
      job.res = { error: e.message };
    }
    await sleep(250);
  }

  for (const [id, g] of groups) {
    if (glGroups.has(id) || g.sub.kind !== "forum") continue;
    const origin = new URL(g.sub.url).origin;
    for (const mem of g.members) {
      for (const e of mem.track) {
        const res = jobs.get(`${origin}|${e.t}`)?.res;
        if (e.fresh || !res || localTrack.has(`${mem.peer}|${e.cmid}|${res.reviewer ? 2 : res.taking ? 1 : 3}`)) continue;
        if (res.error) {
          if (/ответил (404|410)/.test(res.error)) {
            e.done = true; // тему удалили
            mem.trackChanged = true;
          } else report.errors.push(`жалоба ${e.t}: ${res.error}`);
          continue;
        }
        const w = res.reviewer ? { st: 2, nick: res.reviewer.nick } : res.taking ? { st: 1 } : res.finalPrefix ? { st: 3 } : null;
        if (!w || w.st <= (e.st || 0)) continue;
        try {
          await updateComplaintMessage(mem.peer, e, w);
          report.sent++;
        } catch (err) {
          if (err.code === 917 || err.code === 945) drop.add(mem.peer);
          else {
            e.f = (e.f || 0) + 1; // не получилось: попробуем снова, но не бесконечно
            if (e.f >= 5) e.done = true;
            report.errors.push(`не удалось обновить жалобу ${e.t}: ${err.message}`);
          }
          mem.trackChanged = true;
          continue;
        }
        e.st = w.st;
        localTrack.add(`${mem.peer}|${e.cmid}|${w.st}`);
        if (w.st >= 2) e.done = true; // рассмотрена: больше не следим
        mem.trackChanged = true;
      }
      if (mem.track.some((e) => e.done)) {
        mem.track = mem.track.filter((e) => !e.done);
        mem.trackChanged = true;
      }
    }
  }
}

async function getHtml(url) {
  if (process.env.USE_BROWSER === "1") return getHtmlBrowser(url);
  const headers = {
    "User-Agent": USER_AGENT,
    Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
    "Accept-Language": "ru-RU,ru;q=0.9,en-US;q=0.8,en;q=0.7",
    "Upgrade-Insecure-Requests": "1",
  };
  if (COOKIE_HEADER) headers["Cookie"] = COOKIE_HEADER;
  const r = await fetch(url, { headers, redirect: "follow" });
  if (!r.ok) {
    throw new Error(`форум ответил ${r.status}` + ([401, 403, 503].includes(r.status) ? " (возможно, блокирует этот сервер)" : ""));
  }
  return { html: await r.text(), url: r.url };
}

// ====================== Настоящий браузер (Playwright) ======================
// Нужен, когда форум показывает «Проверку браузера»: обычный запрос её не проходит.

let browserState = null;

async function openBrowser(origin) {
  if (browserState) return browserState;
  const { chromium } = await import("playwright");
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROME_PATH && existsSync(process.env.CHROME_PATH) ? process.env.CHROME_PATH : undefined,
    args: ["--disable-blink-features=AutomationControlled", "--no-sandbox"],
  });
  const context = await browser.newContext({
    userAgent: process.env.USER_AGENT || undefined,
    locale: "ru-RU",
    viewport: { width: 1366, height: 768 },
  });
  await context.addInitScript(() => {
    Object.defineProperty(navigator, "webdriver", { get: () => undefined });
  });
  if (COOKIES.length) {
    await context.addCookies(COOKIES.map((c) => ({ name: c.name, value: c.value, url: origin })));
  }
  browserState = { browser, context };
  return browserState;
}

async function closeBrowser() {
  if (browserState) {
    await browserState.browser.close().catch(() => {});
    browserState = null;
  }
}

const CHALLENGE = /Проверка браузера|Just a moment|Checking your browser/i;

async function getHtmlBrowser(url) {
  const { context } = await openBrowser(new URL(url).origin);
  const page = await context.newPage();
  try {
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
    // Ждём, пока проверка браузера пройдёт и страница перезагрузится (до ~25 секунд)
    for (let i = 0; i < 25; i++) {
      const title = await page.title().catch(() => "");
      if (title && !CHALLENGE.test(title)) break;
      await page.waitForTimeout(1000);
    }
    await page.waitForLoadState("domcontentloaded").catch(() => {});
    // Даём списку тем или сообщений появиться (если он подгружается с задержкой)
    await page.waitForSelector(".structItem--thread, article.message", { timeout: 8000 }).catch(() => {});
    return { html: await page.content(), url: page.url() };
  } finally {
    await page.close().catch(() => {});
  }
}

// ====================== Картинки жалоб ======================

const MAX_PER_LINK = 3; // сколько картинок берём с одной страницы-галереи
const VIDEO = /youtu\.?be|rutube|twitch\.tv|tiktok\.com|vk\.com\/video|vkvideo|\.(mp4|mov|avi|webm)(\?|#|$)/i;
// Не скриншоты: логотипы, иконки, превью, счётчики
const JUNK = /logo|favicon|icon|avatar|sprite|banner|pixel|spacer|emoji|smilie|\/thumbs?\/|\.th\.|_th\.|[-_]thumb|counter|mc\.yandex|\.svg(\?|$)|\.ico(\?|$)/i;
const IMG_EXT = /\.(?:png|jpe?g|webp|gif|bmp)(?:[?#]|$)/i;
const regDomain = (h) => h.split(".").slice(-2).join(".");

// Скачивает файл. Для картинок на самом форуме нужны куки (и браузер, если форум закрыт проверкой)
async function fetchBinary(url, referer) {
  const origin = new URL(url).origin;
  const sameSite = origin === new URL(JB_FORUM).origin;
  if (sameSite && process.env.USE_BROWSER === "1") {
    const { context } = await openBrowser(origin);
    const r = await context.request.get(url, { timeout: 30000 });
    if (!r.ok()) throw new Error(`картинка ответила ${r.status()}`);
    return { buf: await r.body(), type: r.headers()["content-type"] || "" };
  }
  const headers = { "User-Agent": USER_AGENT, Accept: "image/*,text/html;q=0.8,*/*;q=0.5", "Accept-Language": "ru-RU,ru;q=0.9", Referer: referer || JB_FORUM + "/" };
  if (sameSite && COOKIE_HEADER) headers["Cookie"] = COOKIE_HEADER;
  const r = await fetch(url, { headers, redirect: "follow", signal: AbortSignal.timeout(30000) });
  if (!r.ok) throw new Error(`картинка ответила ${r.status}`);
  const buf = Buffer.from(await r.arrayBuffer());
  return { buf, type: r.headers.get("content-type") || "" };
}

const isImageRes = (res, url) => res.type.startsWith("image/") || (IMG_EXT.test(url) && !res.type.includes("html"));

// Адреса картинок на странице галереи: метаданные (og:image), теги <img> и ссылки на файлы на том же сайте.
// Так читаются и yapx.ru (там картинка лежит в <img> на i.yapx.ru), и imgur, и fotora.ru
function imageCandidates(html, pageUrl) {
  const pageHost = new URL(pageUrl).hostname;
  const out = [];
  const add = (raw, trusted) => {
    if (!raw) return;
    let u;
    try {
      u = new URL(decodeEntities(String(raw)).replace(/\\\//g, "/"), pageUrl);
    } catch {
      return;
    }
    if (!/^https?:$/.test(u.protocol) || JUNK.test(u.href) || out.includes(u.href)) return;
    if (!trusted && !(IMG_EXT.test(u.href) && regDomain(u.hostname) === regDomain(pageHost))) return;
    out.push(u.href);
  };
  for (const m of html.matchAll(/<meta[^>]+(?:property|name)="(?:og:image(?::secure_url)?|twitter:image(?::src)?)"[^>]*>/gi)) add((m[0].match(/content="([^"]+)"/i) || [])[1], true);
  for (const m of html.matchAll(/<link[^>]+rel="image_src"[^>]*>/gi)) add((m[0].match(/href="([^"]+)"/i) || [])[1], true);
  for (const m of html.matchAll(/<img\b[^>]*>/gi)) add((m[0].match(/\bdata-(?:src|original|full)="([^"]+)"/i) || m[0].match(/\bsrc="([^"]+)"/i) || [])[1], false);
  for (const m of html.matchAll(/https?:\\?\/\\?\/[^"'\s<>()]+?\.(?:png|jpe?g|webp)(?:\?[^"'\s<>()]*)?/gi)) add(m[0], false);
  return out;
}

// Картинки по ссылке из жалобы: прямая ссылка на файл или страница галереи (imgur, yapx.ru, fotora.ru и т. п.).
// Возвращает [{ buf, url }], пустой список, если там не картинка (видео и подобное)
async function downloadImages(url) {
  const abs = new URL(url, JB_FORUM + "/").href;
  if (!/^https?:/i.test(abs) || VIDEO.test(abs)) return [];
  const checked = (b) => {
    if (b.length > MAX_IMAGE_BYTES) throw new Error("картинка слишком большая");
    return b;
  };

  // imgur.com/AbCdEf1 это страница, а файл лежит на i.imgur.com/AbCdEf1.png
  const imgur = abs.match(/^https?:\/\/(?:www\.|m\.)?imgur\.com\/(?!a\/|gallery\/)([A-Za-z0-9]{5,8})\/?(?:[?#].*)?$/);
  if (imgur) {
    for (const ext of ["png", "jpg"]) {
      try {
        const r = await fetchBinary(`https://i.imgur.com/${imgur[1]}.${ext}`, abs);
        if (r.type.startsWith("image/") && r.buf.length > 3000) return [{ buf: checked(r.buf), url: `https://i.imgur.com/${imgur[1]}.${ext}` }];
      } catch {}
    }
  }

  const res = await fetchBinary(abs, JB_FORUM + "/");
  if (isImageRes(res, abs)) return [{ buf: checked(res.buf), url: abs }];
  if (!res.type.includes("html")) return [];

  const found = [];
  let firstError = null;
  for (const u of imageCandidates(res.buf.toString("utf8"), abs).slice(0, 8)) {
    if (found.length >= MAX_PER_LINK) break;
    try {
      const r = await fetchBinary(u, abs);
      if (isImageRes(r, u) && r.buf.length > 5000) found.push({ buf: checked(r.buf), url: u }); // совсем маленькие файлы это иконки
    } catch (e) {
      firstError ||= e;
    }
  }
  if (!found.length && firstError) throw firstError;
  return found;
}

async function readThread(base, minCursor) {
  let first = await getHtml(`${base}/page-9999`); // XenForo перекидывает на последнюю страницу
  let page = pageOf(first.url);
  // Подстраховка: если нас не перекинуло, берём номер последней страницы из навигации (1 2 3 ... 20)
  const lastPage = maxPage(first.html);
  if (lastPage <= 1 || page >= 9999) page = Math.max(1, lastPage); // навигации нет: страница одна; адрес не сменился: мы на последней
  if (lastPage > page && lastPage < 9999) {
    first = await getHtml(`${base}/page-${lastPage}`);
    page = Math.max(pageOf(first.url), lastPage);
  }
  let items = parsePosts(first.html, minCursor);
  if (!items.length) throw new Error("сообщения не найдены (защита форума, нужен вход или неверная ссылка). " + pageInfo(first));
  const title = parseTitle(first.html);

  // Если набежало больше, чем на одной странице, заходим на предыдущие
  let extra = 0;
  while (page > 1 && minCursor !== null && Math.min(...items.map((p) => p.id)) > minCursor && extra < 3) {
    page--;
    extra++;
    const prev = await getHtml(`${base}/page-${page}`);
    items = items.concat(parsePosts(prev.html, minCursor));
  }
  items.sort((a, b) => a.id - b.id);
  return { title, items, firstId: page === 1 ? items[0].id : null }; // firstId: id первого сообщения темы, если оно на этой странице
}

async function readForum(base) {
  const r = await getHtml(`${base}/?order=post_date&direction=desc`); // новые темы сверху
  const items = parseThreads(r.html, new URL(base).origin);
  if (!items.length) throw new Error("темы не найдены (защита форума, нужен вход или неверная ссылка). " + pageInfo(r));
  return { title: parseTitle(r.html), items: items.sort((a, b) => a.id - b.id) };
}

// ====================== Разбор страниц ======================

// Для диагностики: что за страница пришла вместо списка (без текстов и имён, только структура)
function pageInfo(r) {
  const t = (r.html.match(/<title>([\s\S]*?)<\/title>/) || [])[1];
  const count = (re) => (r.html.match(re) || []).length;
  let out = `Получена страница «${t ? clean(t).slice(0, 80) : "без заголовка"}», ${r.html.length} символов, адрес ${new URL(r.url).pathname}. `;
  const logged = (r.html.match(/data-logged-in="(true|false)"/) || [])[1];
  const names = COOKIES.map((c) => c.name).join(", ");
  out += `Вошли в аккаунт: ${logged === "true" ? "да" : logged === "false" ? "НЕТ (гость)" : "не определено"}. `;
  out += COOKIES.length
    ? `Передано куки: ${COOKIES.length} (${names}). `
    : `КУКИ НЕ РАСПОЗНАНЫ: секрет FORUM_COOKIE должен быть в виде имя=значение; имя=значение (или JSON-экспорт из Cookie Editor). `;
  out += `Найдено: structItem=${count(/structItem/g)}, js-threadListItem=${count(/js-threadListItem-\d+/g)}, ссылок /threads/=${count(/href="[^"]*\/threads\//g)}, article=${count(/<article/g)}.`;
  const i = r.html.search(/href="[^"]*\/threads\//);
  if (i > -1) {
    const around = r.html.slice(Math.max(0, i - 1800), i + 100);
    const tags = [...around.matchAll(/<(\w+)([^>]*)>/g)].slice(-12).map((m) => {
      const cls = (m[2].match(/class="([^"]*)"/) || [])[1];
      const attrs = [...m[2].matchAll(/\s([\w:-]+)=/g)].map((a) => a[1]).filter((a) => a !== "class");
      return `<${m[1]}${cls ? ` class="${cls.slice(0, 90)}"` : ""}${attrs.length ? ` [${attrs.join(",")}]` : ""}>`;
    });
    out += ` Теги перед первой ссылкой на тему: ${tags.join(" ")}`;
  }
  return out;
}

// Время из тега: data-timestamp, data-time (секунды) или datetime (ISO). Тег может быть любым (<time>, <span>…)
function timeOfTag(tag) {
  const sec = (tag.match(/\bdata-timestamp="(\d{9,})"/) || tag.match(/\bdata-time="(\d{9,})"/) || [])[1];
  if (sec) return Number(sec) * 1000;
  const iso = (tag.match(/\bdatetime="([^"]+)"/) || [])[1];
  const ms = iso ? Date.parse(iso.replace(/([+-]\d{2})(\d{2})$/, "$1:$2")) : NaN;
  return Number.isFinite(ms) ? ms : null;
}

const DATE_TAG = /<[a-z][a-z0-9]*\b[^>]*\b(?:data-timestamp|data-time|datetime)="[^"]*"[^>]*>/gi;

// Время самого сообщения. В начале сообщения стоит блок автора с датой регистрации,
// поэтому первую дату брать нельзя: ищем ту, что в ссылке на сообщение, потом в шапке
function postTime(chunk, id) {
  const own = chunk.match(new RegExp(`<a[^>]+href="[^"]*post-${id}[^"]*"[^>]*>\\s*(<[a-z][a-z0-9]*\\b[^>]*>)`, "i"));
  if (own && timeOfTag(own[1])) return timeOfTag(own[1]);
  const head = chunk.indexOf("message-attribution");
  if (head > -1) {
    const t = chunk.slice(head).match(DATE_TAG);
    if (t && timeOfTag(t[0])) return timeOfTag(t[0]);
  }
  // Запасной вариант: самая поздняя дата в основной части сообщения (без блока автора с датой регистрации).
  // Если границу блока автора найти нельзя, лучше промолчать, чем принять дату регистрации за время сообщения
  const main = chunk.search(/message-cell--main|class="message-main|message-content/);
  if (main === -1) return null;
  const all = [...chunk.slice(main).matchAll(DATE_TAG)].map((m) => timeOfTag(m[0])).filter((t) => t && t <= Date.now() + 5 * 60 * 1000);
  return all.length ? Math.max(...all) : null;
}

// Для диагностики: как выглядит шапка сообщения, если время найти не удалось (текст сообщения не показываем)
function debugHead(chunk) {
  const body = chunk.replace(/<div class="bbWrapper"[\s\S]*?<div[^>]*js-selectToQuoteEnd/i, "<bbWrapper/>");
  const tags = [...body.matchAll(/<[a-z][^>]*\b(?:time|date|stamp|ago)[^>]*>/gi)].slice(0, 6).map((m) => m[0].slice(0, 200));
  const rel = [...body.matchAll(/[^<>]{0,50}(?:назад|только что|Сегодня|Вчера)[^<>]{0,30}/gi)].slice(0, 3).map((m) => m[0].trim());
  const attribution = body.indexOf("message-attribution") > -1 ? "есть" : "нет";
  return `теги с датой: ${tags.join(" ") || "нет"}; текст: ${rel.join(" / ") || "нет"}; message-attribution: ${attribution}`;
}

// Номер последней страницы из навигации темы (кнопки 1 2 3 ... 20)
function maxPage(html) {
  const nav = (html.match(/<(?:div|nav)[^>]*class="[^"]*\bpageNav\b[^"]*"[\s\S]*?<\/(?:div|nav)>\s*<\/(?:div|nav)>|<ul[^>]*class="[^"]*pageNav-main[^"]*"[\s\S]*?<\/ul>/i) || [])[0] || "";
  let max = 1;
  for (const m of nav.matchAll(/\/page-(\d+)/g)) max = Math.max(max, Number(m[1]));
  return max;
}

function pageOf(url) {
  const m = url.match(/\/page-(\d+)/);
  return m ? Number(m[1]) : 1;
}

// Метка темы («На рассмотрении», «Одобрено» и т. п.) из заголовка
function parsePrefix(html) {
  const h1 = (html.match(/<h1 class="p-title-value">([\s\S]*?)<\/h1>/) || [])[1] || "";
  return [...h1.matchAll(/<span class="label[^"]*"[^>]*>([\s\S]*?)<\/span>/g)].map((m) => clean(m[1])).filter(Boolean).join(" ");
}

// Ник и покраска автора сообщения. Ник стоит над покраской («Администратор», «Хелпер»…)
function userInfo(art, author) {
  const nameBlock = (art.match(/<h4[^>]*class="[^"]*\bmessage-name\b[^"]*"[^>]*>([\s\S]*?)<\/h4>/i) || [])[1];
  const nick = (nameBlock && clean(nameBlock)) || author;
  const b = art.match(/<(em|div|span|strong)\b[^>]*class="(?:[^"]*\s)?userBanner(?:\s[^"]*)?"[^>]*>([\s\S]*?)<\/\1>/i);
  let banner = b ? clean(b[2]) : "";
  const cut = art.search(/message-cell--main|message-main|<div class="bbWrapper"/);
  const region = art.slice(0, cut > -1 ? cut : 4000);
  if (!banner) {
    // Запасной вариант: надпись с рангом в блоке автора (ник и подпись пользователя не считаем)
    const text = clean(region.replace(/<h4[\s\S]*?<\/h4>/i, "").replace(/<h5[\s\S]*?<\/h5>/i, ""));
    banner = (text.match(/(?:мл\.?|гл\.?|зам\.?)?\s*(?:администратор|хелпер|куратор|лидер|пользователь)/i) || [""])[0].trim();
  }
  let debug = "";
  if (!banner) {
    const tags = [...region.matchAll(/<(\w+)([^>]*)>/g)].slice(0, 40).map((m) => {
      const cls = (m[2].match(/class="([^"]*)"/) || [])[1];
      return cls ? `<${m[1]} ${cls.slice(0, 70)}>` : "";
    });
    debug = `блок автора: ${tags.filter(Boolean).slice(0, 14).join(" ")}`;
  }
  return { nick, banner, debug };
}

function parseTitle(html) {
  const h1 = html.match(/<h1 class="p-title-value">([\s\S]*?)<\/h1>/);
  if (h1) return clean(h1[1]) || "без названия";
  const t = html.match(/<title>([\s\S]*?)<\/title>/);
  return t ? clean(t[1]).split(" | ")[0] : "без названия";
}

// Сообщения темы. Тексты разбираем только у новых (id > minId)
function parsePosts(html, minId) {
  const re = /<article[^>]*\bdata-content="post-(\d+)"[^>]*>/g;
  const starts = [];
  let m;
  while ((m = re.exec(html))) starts.push({ id: Number(m[1]), index: m.index, tag: m[0] });

  const posts = [];
  for (let i = 0; i < starts.length; i++) {
    const s = starts[i];
    const post = { id: s.id };
    const end = html.indexOf("</article>", s.index);
    const info = userInfo(html.slice(s.index, end > -1 ? end : s.index + 30000), decodeEntities((s.tag.match(/data-author="([^"]*)"/) || [])[1] || ""));
    post.nick = info.nick;
    post.banner = info.banner;
    if (info.debug) post.bannerDebug = info.debug;
    const time = postTime(html.slice(s.index, end > -1 ? end : s.index + 30000), s.id);
    if (time) post.time = time;
    else if (i === starts.length - 1) post.debug = debugHead(html.slice(s.index, end > -1 ? end : s.index + 30000));
    // Текст разбираем у новых сообщений и у последнего на странице (он нужен для режима 2)
    if (minId === null || minId === undefined || s.id > minId || i === starts.length - 1) {
      post.author = decodeEntities((s.tag.match(/data-author="([^"]*)"/) || [])[1] || "неизвестно");
      post.text = "";
      const chunk = html.slice(s.index, i + 1 < starts.length ? starts[i + 1].index : html.length);
      const open = chunk.match(/<div class="bbWrapper"[^>]*>/);
      if (open) {
        const from = open.index + open[0].length;
        const endMatch = chunk.slice(from).match(/<div[^>]*js-selectToQuoteEnd/);
        post.text = toText(chunk.slice(from, endMatch ? from + endMatch.index : chunk.length));
      }
    }
    posts.push(post);
  }
  return posts;
}

// Темы раздела
function parseThreads(html, origin) {
  const re = /<div[^>]*\bjs-threadListItem-(\d+)[^>]*>/g;
  const starts = [];
  let m;
  while ((m = re.exec(html))) starts.push({ id: Number(m[1]), index: m.index, tag: m[0] });

  const items = [];
  for (let i = 0; i < starts.length; i++) {
    const s = starts[i];
    const chunk = html.slice(s.index, i + 1 < starts.length ? starts[i + 1].index : html.length);
    const item = { id: s.id };
    item.author = decodeEntities((s.tag.match(/data-author="([^"]*)"/) || [])[1] || "неизвестно");
    item.title = "(без названия)";
    item.link = `${origin}/threads/${s.id}/`;
    item.prefix = "";
    const block = (chunk.match(/<div class="structItem-title">([\s\S]*?)<\/div>/) || [])[1] || "";
    const a = block.match(/<a href="([^"]*\/threads\/[^"]*)"[^>]*>([\s\S]*?)<\/a>/);
    if (a) item.title = clean(a[2]) || item.title;
    const created = chunk.match(/structItem-startDate[\s\S]*?<time[^>]*\btitle="([^"]*)"/);
    item.created = created ? decodeEntities(created[1]) : "";
    const label = block.match(/<span class="label[^"]*"[^>]*>([\s\S]*?)<\/span>/);
    if (label) item.prefix = clean(label[1]);
    items.push(item);
  }
  return items;
}

function toText(h) {
  let prev;
  do {
    prev = h;
    h = h.replace(/<blockquote[^>]*>(?:(?!<blockquote)[\s\S])*?<\/blockquote>/gi, ""); // цитаты
  } while (h !== prev);
  h = h
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li)>/gi, "\n")
    .replace(/<img[^>]*>/gi, (tag) => (/smilie/i.test(tag) ? (tag.match(/alt="([^"]*)"/) || [, ""])[1] : " [фото] "))
    .replace(/<[^>]+>/g, "");
  return decodeEntities(h)
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function clean(h) {
  return decodeEntities(h.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
}

function decodeEntities(s) {
  return s
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&amp;/g, "&");
}

// ====================== Прочее ======================

function matches(item, kw) {
  const hay = `${item.text || ""} ${item.title || ""} ${item.author || ""}`.toLowerCase();
  return kw.some((k) => hay.includes(k.toLowerCase()));
}

function trunc(s, n) {
  return s.length > n ? s.slice(0, n - 1) + "…" : s;
}

// ====================== Оформление сообщений ======================

const MAX_MESSAGES_PER_CHECK = 6; // если новых больше, остальные придут одним списком

function complaintText(it) {
  const lines = [
    "🚨 Поступила новая жалоба!",
    "",
    `📝 Тема: ${it.prefix ? `[${it.prefix}] ` : ""}${it.title}`,
    `👤 Автор: ${it.author}`,
  ];
  if (it.created) lines.push(`🕐 Создана: ${it.created}`);
  lines.push("", `🔗 Рассмотреть: ${it.link}`);
  return lines.join("\n");
}

// 18 ч 5 мин, 2 дн 3 ч, 40 мин
function fmtDuration(ms) {
  const m = Math.max(1, Math.round(ms / 60000));
  const d = Math.floor(m / 1440);
  const h = Math.floor((m % 1440) / 60);
  const min = m % 60;
  if (d) return `${d} дн${h ? ` ${h} ч` : ""}`;
  if (h) return `${h} ч${min ? ` ${min} мин` : ""}`;
  return `${min} мин`;
}

function staleText(title, last, limit, origin) {
  return [
    "⏳ ПРОСРОЧКА",
    `Сообщение находится без проверки уже ${fmtDuration(Date.now() - last.time)}`,
    "",
    `📌 Тема: ${title}`,
    `👤 Автор: ${last.author || "неизвестно"}`,
    "",
    `✉️ ${trunc(last.text || "(без текста, возможно, только фото)", 500)}`,
    "",
    `🔗 Открыть: ${origin}/posts/${last.id}/`,
  ].join("\n");
}

function postText(threadTitle, it, origin) {
  return [
    "💬 Новое сообщение в теме!",
    "",
    `📌 Тема: ${threadTitle}`,
    `👤 Автор: ${it.author}`,
    "",
    `✉️ ${trunc(it.text || "(без текста, возможно, только фото)", 1200)}`,
    "",
    `🔗 Открыть: ${origin}/posts/${it.id}/`,
  ].join("\n");
}

// Возвращает список сообщений; upTo: до какого id всё считается отправленным после этого сообщения
function buildMessages(sub, title, items, origin) {
  const single = items.slice(0, MAX_MESSAGES_PER_CHECK);
  const rest = items.slice(MAX_MESSAGES_PER_CHECK);
  const msgs = single.map((it) => ({
    text: sub.kind === "forum" ? withSection(complaintText(it), title) : postText(title, it, origin),
    upTo: it.id,
    link: sub.kind === "forum" ? it.link : `${origin}/posts/${it.id}/`,
    label: sub.kind === "forum" ? "📝 Рассмотреть жалобу" : "💬 Открыть сообщение",
    thread: sub.kind === "forum" ? it.id : null,
    title: it.title,
  }));
  if (rest.length) {
    const lines = rest.slice(0, 12).map((it) =>
      sub.kind === "forum" ? `• ${it.title} (${it.author})\n   ${it.link}` : `• ${it.author}: ${trunc((it.text || "").replace(/\s+/g, " "), 80)}\n   ${origin}/posts/${it.id}/`
    );
    const more = rest.length > 12 ? `\n…и ещё ${rest.length - 12}. Откройте: ${sub.url}` : "";
    msgs.push({
      text: `📋 И ещё ${sub.kind === "forum" ? "жалоб" : "сообщений"}: ${rest.length}\n\n${lines.join("\n")}${more}`,
      upTo: rest[rest.length - 1].id,
      link: sub.url,
      label: sub.kind === "forum" ? "📂 Открыть раздел" : "🔗 Открыть тему",
    });
  }
  return msgs;
}

// Название раздела добавляем второй строкой после заголовка
function withSection(text, title) {
  const [head, ...tail] = text.split("\n");
  return [head, "", `📂 Раздел: ${title}`, ...tail.slice(1)].join("\n");
}

// ====================== Запуск ======================

export { runOnce, closeBrowser, parsePosts, parsePrefix };

async function main() {
  for (const k of ["WORKER_URL", "API_KEY", "VK_TOKEN"]) {
    if (!process.env[k]) {
      console.error(`Не задана переменная ${k}`);
      process.exit(1);
    }
  }
  const argNum = (name) => {
    const i = process.argv.indexOf(name);
    return i > -1 ? Number(process.argv[i + 1]) || 0 : 0;
  };
  const every = argNum("--loop") ? Math.max(30, argNum("--loop")) : 0; // проверять каждые N секунд
  const forSec = argNum("--for"); // и так не дольше M секунд (для GitHub Actions)
  const startedAt = Date.now();

  try {
    while (true) {
      try {
        const r = await runOnce();
        console.log(`Ссылок: ${r.subs}, проверено: ${r.checked}, отправлено уведомлений: ${r.sent}`);
        for (const e of r.errors) console.log(`::warning::${e}`);
      } catch (e) {
        console.log(`::warning::${e.message}`);
      }
      if (!every) break;
      if (forSec && Date.now() - startedAt + every * 1000 > forSec * 1000) break;
      await sleep(every * 1000);
    }
  } finally {
    await closeBrowser();
    await closeGerstlix();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) main();

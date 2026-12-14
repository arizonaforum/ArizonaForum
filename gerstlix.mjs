// Проверка leaders.gerstlix.com: анти-блат (audit), проверка мемберса, неактивы лидеров и замов.
// Подключается из checker.mjs. Включается в беседе командой /gerstlix

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";

const ORIGIN = "https://leaders.gerstlix.com";

// Нужные организации. Можно переопределить переменной GERSTLIX_ORGS (через запятую)
const ORGS = (process.env.GERSTLIX_ORGS || "Федеральная тюрьма Лас Вентурас, San-Fierro Army, Los-Santos Army")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

const MAX_PER_CHECK = 8; // остальные придут при следующей проверке

// ТЕСТ: присылать и рассмотренные заявки (с пометкой). После теста поставьте false
const TEST_MODE = true;
const TEST_LIMIT = 3; // сколько последних записей каждого раздела прислать при тесте

// Как часто заходить на gerstlix (минуты). Форум проверяется как раньше
const INTERVAL_MIN = Math.max(1, Number(process.env.GERSTLIX_INTERVAL) || 1); // ТЕСТ: после теста верните 15
const MAX_SEEN = 3000;
const REVIEWED = /одобрен|отказан|отклон[её]н|принят|^(?!не\s).*проверено/i; // уже рассмотренные не присылаем

const UA =
  process.env.USER_AGENT ||
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ====================== Куки и загрузка страниц ======================

function parseCookies(raw) {
  const str = String(raw || "").trim();
  if (!str) return [];
  if (str.startsWith("[") || str.startsWith("{")) {
    try {
      const j = JSON.parse(str);
      return (Array.isArray(j) ? j : j.cookies || []).filter((c) => c && c.name).map((c) => ({ name: String(c.name), value: String(c.value) }));
    } catch {
      return [];
    }
  }
  return str
    .replace(/^cookie:\s*/i, "")
    .split(";")
    .map((c) => c.trim())
    .filter((c) => c.includes("="))
    .map((c) => ({ name: c.slice(0, c.indexOf("=")), value: c.slice(c.indexOf("=") + 1) }));
}

const COOKIES = parseCookies(process.env.GERSTLIX_COOKIE);

class AuthError extends Error {}

const CHALLENGE = /Проверка браузера|Just a moment|Checking your browser|DDoS-Guard/i;

let useBrowser = false;
let browser = null;
let tab = null;

async function browserGet(path) {
  if (!tab) {
    const { chromium } = await import("playwright");
    const chrome = process.env.CHROME_PATH;
    browser = await chromium.launch({
      executablePath: chrome && existsSync(chrome) ? chrome : undefined,
      args: ["--disable-blink-features=AutomationControlled", "--no-sandbox"],
    });
    const context = await browser.newContext({ userAgent: UA, locale: "ru-RU" });
    await context.addCookies(COOKIES.map((c) => ({ ...c, url: ORIGIN })));
    tab = await context.newPage();
  }
  // Страница с проверкой браузера сама перезагружается, поэтому ответ навигации читать нельзя.
  // Берём HTML отдельным запросом изнутри вкладки, а переходим на страницу только чтобы пройти проверку.
  let last = null;
  let lastError = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      if (tab.url().startsWith(ORIGIN)) {
        last = await tab.evaluate(async (p) => {
          const r = await fetch(p, {
            credentials: "include",
            headers: p.startsWith("/tables/") ? { "X-Requested-With": "XMLHttpRequest" } : {},
          });
          return { status: r.status, url: r.url, html: await r.text() };
        }, path);
        const blocked = [403, 503].includes(last.status) || CHALLENGE.test(last.html.slice(0, 3000));
        // Заглушка без содержимого (скрипт защиты или переадресации): даём ей отработать
        const stub = !/<table\b|<form\b|\$\.get\(/i.test(last.html);
        if (!blocked && !stub) return last;
      }
    } catch (e) {
      lastError = e; // страница в этот момент перезагружалась
    }
    await tab.goto(ORIGIN + path, { waitUntil: "domcontentloaded", timeout: 30000 }).catch((e) => (lastError = e));
    for (let i = 0; i < 20 && CHALLENGE.test(await tab.title().catch(() => "Just a moment")); i++) await tab.waitForTimeout(1000);
    await tab.waitForLoadState("load", { timeout: 10000 }).catch(() => {});
    await tab.waitForTimeout(3000);
    if (/\/(login|auth|no-access)\b/i.test(tab.url())) return { status: 401, url: tab.url(), html: "" };
    // Увели на другой сайт (страница входа)
    if (/^https?:/.test(tab.url()) && !tab.url().startsWith(ORIGIN)) return { status: 401, url: tab.url(), html: "" };
  }
  // Возможно, таблицу рисует скрипт: берём то, что видно во вкладке
  const dom = await tab.content().catch(() => "");
  if (/<table\b/i.test(dom)) return { status: 200, url: tab.url(), html: dom };
  if (last) return last;
  throw lastError || new Error("не удалось открыть страницу в браузере");
}

export async function closeGerstlix() {
  if (browser) await browser.close().catch(() => {});
  browser = null;
  tab = null;
}

async function plainGet(path) {
  const r = await fetch(ORIGIN + path, {
    headers: {
      "User-Agent": UA,
      "Accept-Language": "ru-RU,ru;q=0.9",
      Cookie: COOKIES.map((c) => `${c.name}=${c.value}`).join("; "),
    },
    signal: AbortSignal.timeout(30000),
  });
  return { status: r.status, url: r.url, html: await r.text() };
}

async function get(path) {
  let r = useBrowser ? await browserGet(path) : await plainGet(path);
  // Защита от ботов: переключаемся на настоящий браузер
  if (!useBrowser && process.env.USE_BROWSER === "1" && ([403, 503].includes(r.status) || CHALLENGE.test(r.html.slice(0, 3000)) || (/<script\b/i.test(r.html) && !/<table\b|<form\b|\$\.get\(/i.test(r.html)))) {
    useBrowser = true;
    r = await browserGet(path);
  }
  const where = new URL(r.url || ORIGIN + path).pathname;
  if (r.status === 401 || /\/(login|auth|no-access)\b/i.test(where) || /<input[^>]+type=["']?password/i.test(r.html)) {
    throw new AuthError("нет входа в аккаунт gerstlix");
  }
  if (r.status >= 400) throw new Error(`gerstlix ответил ${r.status}`);
  return r.html;
}

// ====================== Разбор таблиц ======================

function decode(s) {
  return s
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&amp;/g, "&");
}

const text = (h) => decode(h.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
const norm = (s) => String(s).toLowerCase().replace(/ё/g, "е").replace(/[\s\-–—]+/g, " ").trim();
const absolute = (link) => {
  try {
    return new URL(decode(link), ORIGIN + "/").href;
  } catch {
    return decode(link);
  }
};

// Ссылка из ячейки: обычная, картинка или спрятанная в кнопке (data-атрибут, onclick)
function findLink(h) {
  const patterns = [
    /<a\b[^>]*\bhref\s*=\s*["'](?!javascript|#)([^"']+)["']/i,
    /<img\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/i,
    /(https?:\/\/[^\s"'<>()\\]+?)(?=&quot;|&#0?39;|[\s"'<>()\\])/i,
    /\bdata-[\w-]*(?:src|url|href|link|image|img|proof|screen|file)[\w-]*\s*=\s*["']([^"']*[/.][^"']*)["']/i,
    /\bonclick\s*=\s*["'][^>]*?(?:'|&#0?39;|&quot;)(\/?[^'"&<>]+(?:\/[^'"&<>]*|\.(?:png|jpe?g|webp|gif)))(?:'|&#0?39;|&quot;)/i,
  ];
  for (const p of patterns) {
    const m = h.match(p);
    if (m) return m[1];
  }
  return "";
}

// Возвращает { headers, rows } или null, если таблицы с заголовками нет
export function parseTable(html) {
  const clean = html.replace(/<!--[\s\S]*?-->/g, "").replace(/<script\b[\s\S]*?<\/script>/gi, "");
  const table = (clean.match(/<table\b[\s\S]*?<\/table>/i) || [])[0];
  if (!table) return null;
  const headers = [...table.matchAll(/<th\b[^>]*>([\s\S]*?)<\/th>/gi)].map((m) => text(m[1]));
  if (!headers.length) return null;

  const rows = [];
  for (const tr of table.split(/<tr\b/i).slice(1)) {
    const raw = [...tr.matchAll(/<td\b[^>]*>([\s\S]*?)(?=<\/td>)/gi)].map((m) => m[1]);
    if (raw.length < 3) continue; // пустая таблица («нет записей»)
    const cells = raw.map((h) => {
      const link = findLink(h);
      const isMenu = /dropdown-menu/.test(h);
      return { text: isMenu ? "" : text(h), link: link && !isMenu ? absolute(link) : "", html: h };
    });
    const id = (tr.match(/(?:accept|decline)\w*\(\s*['"]?(\d+)/i) || tr.match(/\/edit-[\w-]+\/\?id=(\d+)/i) || [])[1];
    rows.push({ cells, id: id ? Number(id) : null });
  }
  return { headers, rows };
}

// Ищем колонку по названию заголовка
function column(headers, ...patterns) {
  for (const p of patterns) {
    const i = headers.findIndex((h) => p.test(h));
    if (i > -1) return i;
  }
  return -1;
}

const cell = (row, i) => (i > -1 && row.cells[i] ? row.cells[i].text : "");

// Ключ записи: id с сайта, а если его нет, отпечаток строки без статуса и проверяющего
function rowKey(row, headers) {
  if (row.id !== null) return String(row.id);
  const skip = /статус|провер|^#?$/i;
  const data = row.cells.map((c, i) => (skip.test(headers[i] || "") ? "" : `${c.text}|${c.link}`)).join("§");
  return "h" + createHash("sha1").update(data).digest("hex").slice(0, 14);
}

// Открываем страницу, узнаём, откуда она берёт таблицу, и читаем таблицу
const endpoints = new Map();
async function loadTable(path) {
  let endpoint = endpoints.get(path);
  if (endpoint) {
    const t = parseTable(await get(endpoint));
    if (t) return t;
    endpoints.delete(path); // возможно, слетел вход: перепроверяем через саму страницу
  }
  const page = await get(path);
  endpoint = (page.match(/\$\.get\(\s*['"](\/tables\/[^'"]+)['"]/) || [])[1];
  const t = parseTable(endpoint ? await get(endpoint) : page);
  if (!t) {
    const count = (re) => (page.match(re) || []).length;
    const title = text((page.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || "") || "нет";
    const visible = text(page.replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, " ").replace(/<title[\s\S]*?<\/title>/i, " "));
    const script = text((page.match(/<script\b[^>]*>([\s\S]*?)<\/script>/i) || [])[1] || "");
    throw new Error(
      `${path}: таблица не найдена (table=${count(/<table/g)}, ajax=${endpoint || "нет"}).\n` +
        `Заголовок: ${title.slice(0, 80)}; размер: ${page.length}; браузер: ${useBrowser ? "да" : "нет"}; куки: ${COOKIES.map((c) => c.name).join(", ")}\n` +
        `Текст: ${visible.slice(0, 200) || "пусто"}\nСкрипт: ${script.slice(0, 200) || "нет"}`
    );
  }
  if (endpoint) endpoints.set(path, endpoint);
  return t;
}

// ====================== Лидеры и заместители ======================

let rosterCache = null;

async function loadRoster() {
  if (rosterCache && Date.now() - rosterCache.at < 4 * 60 * 1000) return rosterCache.map;
  const map = new Map();
  const wanted = new Map(ORGS.map((o) => [norm(o), o]));
  for (const [path, role] of [["/leaders", "Лидер"], ["/deputy", "Заместитель"]]) {
    const t = await loadTable(path);
    if (!t.rows.length) throw new Error(`${path}: список пуст, неактивы пока не проверяю`);
    const iOrg = column(t.headers, /фракц|организац/i);
    const iNick = column(t.headers, /ник/i);
    for (const row of t.rows) {
      const org = wanted.get(norm(cell(row, iOrg)));
      if (org) map.set(norm(cell(row, iNick)), { org, role });
    }
  }
  rosterCache = { at: Date.now(), map };
  return map;
}

// ====================== Три проверки ======================

const proofText = (proof) => (proof && (proof.link || (/^открыть$/i.test(proof.text) ? "по кнопке ниже, на сайте" : proof.text))) || "нет";

function orgOf(row, headers) {
  const i = column(headers, /фракц|организац/i);
  const candidates = i > -1 ? [cell(row, i)] : row.cells.map((c) => c.text);
  return ORGS.find((o) => candidates.some((c) => norm(c) === norm(o))) || null;
}

const isReviewed = (row, headers) => REVIEWED.test(cell(row, column(headers, /статус/i)));

function weekday(value) {
  if (/понедельник|вторник|сред|четверг|пятниц|суббот|воскресен/i.test(value)) return value;
  const m = value.match(/(\d{2})\.(\d{2})\.(\d{4})/);
  if (!m) return value;
  const name = new Intl.DateTimeFormat("ru-RU", { weekday: "long", timeZone: "UTC" }).format(new Date(Date.UTC(+m[3], +m[2] - 1, +m[1])));
  return name[0].toUpperCase() + name.slice(1);
}

const SOURCES = {
  gl_audit: {
    path: "/audit/?sphere=REAL_SPHERE",
    name: "анти-блат",
    async message(row, h) {
      const org = orgOf(row, h);
      if (!org || (!TEST_MODE && isReviewed(row, h))) return null;
      const proof = row.cells[column(h, /док/i)];
      return [
        "🚨 Поступила новая заявка на анти-блат. 🚨",
        "",
        `🏛 Организация: ${org}`,
        `👤 Ник повышаемого: ${cell(row, column(h, /^ник/i)) || "не указан"}`,
        `⭐ Ранг: ${cell(row, column(h, /ранг/i)) || "не указан"}`,
        `📝 Причина: ${cell(row, column(h, /причин/i)) || "не указана"}`,
        `📎 Доказательства: ${proofText(proof)}`,
      ].join("\n");
    },
  },

  gl_members: {
    path: "/members-check/?sphere=102",
    name: "проверка мемберса",
    async message(row, h) {
      const org = orgOf(row, h);
      if (!org || (!TEST_MODE && isReviewed(row, h))) return null;
      const iCount = column(h, /мемберс|количеств|кол-?во|онлайн|человек/i);
      const iDay = column(h, /день/i, /^дата/i);
      const iProof = column(h, /док|скрин|ссылк/i);
      const proof = row.cells[iProof] || row.cells.find((c) => /fotora|imgur|yapx|\.(png|jpe?g)/i.test(c.link + c.text));
      const lines = ["🔔 Поступила новая проверка мемберса!", "", `🏛 Организация: ${org}`];
      if (iCount > -1) lines.push(`👥 Мемберс: ${cell(row, iCount)}`);
      if (iDay > -1) lines.push(`📅 День недели: ${weekday(cell(row, iDay))}`);
      // Если названия колонок не совпали с ожидаемыми, показываем всё, что есть в строке
      if (iCount === -1 || iDay === -1) {
        h.forEach((name, i) => {
          if (name && !/^#$|фракц|организац|статус|док|скрин|ссылк/i.test(name) && cell(row, i)) lines.push(`▫️ ${name}: ${cell(row, i)}`);
        });
      }
      lines.push(`📎 Доказательство: ${proofText(proof)}`);
      // Временно: показываем разметку кнопки, чтобы понять, где сайт прячет ссылку
      if (proof && !proof.link && proof.html) lines.push(`🔧 ${proof.html.replace(/\s+/g, " ").trim().slice(0, 500)}`);
      return lines.join("\n");
    },
  },

  gl_inactive: {
    path: "/inactives/?show=all",
    name: "неактивы",
    async message(row, h) {
      const nick = cell(row, column(h, /ник/i));
      const who = (await loadRoster()).get(norm(nick));
      if (!who || (!TEST_MODE && isReviewed(row, h))) return null;
      return [
        "💤 Поступила новая заявка на неактив!",
        "",
        `🏛 Организация: ${who.org}`,
        `👤 Ник: ${nick} (${who.role.toLowerCase()})`,
        `📅 Срок: с ${cell(row, column(h, /начало/i))} по ${cell(row, column(h, /окончан/i))}`,
        `📝 Причина: ${cell(row, column(h, /причин/i)) || "не указана"}`,
      ].join("\n");
    },
  },
};

// ====================== Отправка ======================

async function sendWithButton(send, vk, peer, message, link) {
  const keyboard = JSON.stringify({ inline: true, buttons: [[{ action: { type: "open_link", link, label: "🔗 Открыть Gerstlix" } }]] });
  try {
    await vk("messages.send", {
      peer_id: peer,
      random_id: Math.floor(Math.random() * 2147483647),
      message: message.slice(0, 4000),
      keyboard,
      dont_parse_links: 1,
      disable_mentions: 1,
    });
  } catch (e) {
    if (e.code !== 911 && e.code !== 912) throw e;
    // Кнопки выключены в настройках сообщества: шлём ссылку обычным текстом
    await send(peer, `${message}\n\n🔗 Сайт: ${link}`);
  }
}

// Память на время одного запуска: защищает от повторов, если хранилище воркера обновилось с задержкой
const memory = new Map();

// Метка версии: после нового коммита или замены куки/USER_AGENT беседа один раз получает отчёт о запуске
const RUN_FLAG = `!run:${createHash("sha1")
  .update([process.env.GITHUB_SHA, process.env.GERSTLIX_COOKIE, process.env.USER_AGENT].join("|"))
  .digest("hex")
  .slice(0, 10)}`;

export async function runGerstlix({ groups, send, vk, report, updates, drop }) {
  const warned = new Set();

  for (const [kind, g] of groups) {
    const source = SOURCES[kind];
    if (!source) continue;

    // Заходим на сайт, только если в этом 15-минутном окне ещё не проверяли (или вышла новая версия)
    const slot = `!t:${Math.floor(Date.now() / (INTERVAL_MIN * 60 * 1000))}`;
    const due = g.members.filter((mem) => {
      const memKey = `${mem.peer}:${kind}`;
      if (mem.sub.seen === null) memory.delete(memKey);
      const done = [...(mem.sub.seen || []), ...(memory.get(memKey) || [])];
      return !done.includes(slot) || !done.includes(RUN_FLAG);
    });
    if (!due.length) continue;

    let table = null;
    let authFailed = false;
    let failure = "";
    try {
      if (!COOKIES.length) throw new AuthError("не задан секрет GERSTLIX_COOKIE");
      table = await loadTable(source.path);
      if (kind === "gl_inactive") await loadRoster();
      report.checked++;
    } catch (e) {
      authFailed = e instanceof AuthError;
      failure = e.message;
      report.errors.push(`gerstlix, ${source.name}: ${e.message}`);
    }

    for (const mem of due) {
      const memKey = `${mem.peer}:${kind}`;
      // Если беседу только что подписали заново (seen пуст), память этого запуска сбрасываем
      if (mem.sub.seen === null) memory.delete(memKey);
      const seen = new Set([...(mem.sub.seen || []), ...(memory.get(memKey) || [])]);
      const before = [...seen].join();
      // Отмечаем время проверки, даже если она не удалась, чтобы не долбить сайт каждую минуту
      for (const k of seen) if (k.startsWith("!t:")) seen.delete(k);
      seen.add(slot);

      try {
        if (!seen.has(RUN_FLAG)) {
          await send(
            mem.peer,
            failure
              ? `⚠️ Бот запустился, но gerstlix, ${source.name} не работает: ${failure}`
              : `✅ Бот успешно запустился. gerstlix, ${source.name}: подключено, записей на сайте: ${table.rows.length}.`
          );
          for (const k of seen) if (k.startsWith("!run:")) seen.delete(k);
          seen.add(RUN_FLAG);
          if (authFailed) seen.add("!auth"); // об этом уже сообщили
          // ТЕСТ: забываем старые записи, чтобы прислать последние ещё раз
          if (TEST_MODE && !failure) {
            for (const k of seen) if (!k.startsWith("!")) seen.delete(k);
            seen.add("!init");
          }
        }

        if (failure && !authFailed) {
          // временная ошибка сайта: попробуем при следующей проверке
        } else if (authFailed) {
          if (!seen.has("!auth")) {
            if (!warned.has(mem.peer)) {
              await send(mem.peer, "⚠️ Не могу войти на leaders.gerstlix.com: куки не заданы или устарели. Обновите секрет GERSTLIX_COOKIE на GitHub.");
              warned.add(mem.peer);
            }
            seen.add("!auth");
          }
        } else if (!seen.has("!init")) {
          // Первый раз: запоминаем всё, что уже есть, и сообщаем, что связь работает
          table.rows.forEach((r) => seen.add(rowKey(r, table.headers)));
          seen.add("!init");
          seen.delete("!auth");
        } else {
          seen.delete("!auth");
          // В тесте начинаем с новых записей
          const rows = [...table.rows].sort((a, b) => (TEST_MODE ? (b.id || 0) - (a.id || 0) : (a.id || 0) - (b.id || 0)));
          let sent = 0;
          for (const row of rows) {
            const key = rowKey(row, table.headers);
            if (seen.has(key)) continue;
            let msg = await source.message(row, table.headers);
            if (msg && TEST_MODE && isReviewed(row, table.headers)) {
              msg += `\n\n☑️ УЖЕ РАССМОТРЕНО: ${cell(row, column(table.headers, /статус/i))}`;
            }
            const kw = mem.sub.kw || [];
            if (msg && (!kw.length || kw.some((k) => norm(msg).includes(norm(k))))) {
              if (TEST_MODE && sent >= TEST_LIMIT) {
                seen.add(key); // остальную историю не присылаем
                continue;
              }
              if (sent >= MAX_PER_CHECK) break;
              await sendWithButton(send, vk, mem.peer, msg, ORIGIN + source.path);
              sent++;
              report.sent++;
              await sleep(350);
            }
            seen.add(key);
          }
        }
      } catch (e) {
        if (e.code === 917 || e.code === 945) drop.add(mem.peer);
        else report.errors.push(`gerstlix, ${source.name}: ${e.message}`);
      }

      if ([...seen].join() !== before) {
        const list = [...seen];
        const flags = list.filter((k) => k.startsWith("!"));
        const keys = list.filter((k) => !k.startsWith("!")).slice(-MAX_SEEN);
        memory.set(memKey, [...flags, ...keys]);
        updates.push({ peer: mem.peer, id: kind, seen: [...flags, ...keys] });
      }
    }
  }
}

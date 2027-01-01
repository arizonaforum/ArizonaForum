// Проверка жалоб на администрацию (раздел forums/3870).
// Админ включает её командой /checkjb в личных сообщениях бота (команду принимает worker.js).
// Бот берёт новую жалобу, ищет ник или тэг админа в названии и описании, а потом на скриншотах
// (пункты «Скриншот выдачи наказания» и «Скриншот при входе в игру») и, если нашёл, пишет админу в личку.
// Подключается из checker.mjs.

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const run = promisify(execFile);

const MAX_PER_RUN = 1; // новые жалобы разбираем по одной за заход (распознавание небыстрое), остальные ждут следующего захода
const MAX_IMAGES = 5; // сколько картинок из одной жалобы распознаём
const HISTORY_DAYS = 14; // на скриншоте истории наказаний смотрим строки только за последние 2 недели
const MAX_RETRIES = 3; // сколько раз пробуем жалобу, если форум или картинки не открылись
const MAX_IMAGE_BYTES = 12 * 1024 * 1024;

// ====================== Нечёткий поиск ника и тэга ======================

// Похожие по виду буквы: русская «К» вместо латинской K и так далее
const LOOK = { а: "a", в: "b", е: "e", ё: "e", к: "k", м: "m", н: "h", о: "o", р: "p", с: "c", т: "t", у: "y", х: "x", і: "i", ї: "i", ѕ: "s", ј: "j" };
// Транслитерация: ник написан по-русски («Кирилл Миллер»)
const TRANS = {
  а: "a", б: "b", в: "v", г: "g", д: "d", е: "e", ё: "e", ж: "zh", з: "z", и: "i", й: "i", к: "k", л: "l", м: "m", н: "n", о: "o", п: "p", р: "r",
  с: "s", т: "t", у: "u", ф: "f", х: "h", ц: "ts", ч: "ch", ш: "sh", щ: "sh", ъ: "", ы: "y", ь: "", э: "e", ю: "yu", я: "ya",
};

function normText(s, variant, ocr) {
  let out = "";
  for (const ch of String(s).toLowerCase()) {
    const m = (variant === "translit" ? TRANS : LOOK)[ch];
    out += m !== undefined ? m : ch;
  }
  // Распознавание путает цифры и буквы
  return ocr ? out.replace(/0/g, "o").replace(/1/g, "l").replace(/5/g, "s") : out;
}

// Только буквы и цифры, подряд идущие одинаковые буквы сжимаем: «KRRRRRill» и «Kirill» становятся близки
const collapse = (s) => s.replace(/[^a-z0-9]/g, "").replace(/(.)\1+/g, "$1");
const tokenize = (text) => String(text).split(/[^\p{L}\p{N}]+/u).filter(Boolean);

// Есть ли в строке подстрока, отличающаяся от образца не больше чем на k правок
function approxSub(needle, hay, k) {
  const n = needle.length;
  if (!n || hay.length + k < n) return false;
  let col = Array.from({ length: n + 1 }, (_, i) => i);
  for (let j = 0; j < hay.length; j++) {
    const next = [0];
    for (let i = 1; i <= n; i++) {
      next[i] = Math.min(col[i] + 1, next[i - 1] + 1, col[i - 1] + (needle[i - 1] === hay[j] ? 0 : 1));
    }
    if (next[n] <= k) return true;
    col = next;
  }
  return false;
}

// Ищет ник (Имя_Фамилия) в тексте. Прощает опечатки, регистр, пробел вместо «_», повторы букв, похожие русские буквы.
// В тексте с распознанной картинки допускает больше ошибок
export function findNick(nick, text, { ocr = false } = {}) {
  const need = collapse(String(nick).toLowerCase());
  const len = need.length;
  if (len < 5) return null;
  const k = len < 6 ? 0 : Math.min(3, Math.floor(len * (ocr ? 0.22 : 0.2)));
  const tokens = tokenize(text);
  // Русскую транслитерацию применяем только к тексту жалобы: на скриншотах ники латиницей, а транслит русских слов даёт ложные совпадения
  for (const variant of ocr ? ["look"] : ["look", "translit"]) {
    const norm = tokens.map((t) => collapse(normText(t, variant, ocr)));
    // Сначала короткие окна из 1 слова, потом из 2 и 3: так в ответ попадает сам ник, без соседнего мусора
    for (let w = 1; w <= 3; w++) {
      for (let i = 0; i + w <= norm.length; i++) {
        const joined = norm.slice(i, i + w).join("");
        if (joined && approxSub(need, joined, k)) return { snippet: tokens.slice(i, i + w).join(" ").slice(0, 80) };
      }
    }
  }
  return null;
}

// Тэг короткий, поэтому ищем его только как отдельное слово (или несколько слов подряд, если в тэге есть «_»)
export function findTag(tag, text, { ocr = false } = {}) {
  const squash = (x, o) => normText(x, "look", o).replace(/[^\p{L}\p{N}]/gu, "");
  const want = squash(tag, false);
  if (want.length < 2 || (ocr && want.length < 3)) return null;
  const k = want.length >= 6 ? 1 : 0;
  const parts = Math.min(3, Math.max(1, tokenize(tag).length));
  const toks = tokenize(text);
  for (let i = 0; i < toks.length; i++) {
    for (let w = 1; w <= parts && i + w <= toks.length; w++) {
      const t = squash(toks.slice(i, i + w).join(""), ocr);
      if (t === want || (k && Math.abs(t.length - want.length) <= k && approxSub(want, t, k) && approxSub(t, want, k))) {
        return { snippet: toks.slice(i, i + w).join(" ").slice(0, 40) };
      }
    }
  }
  return null;
}

export const findAdmin = (admin, text, opts) => {
  const n = findNick(admin.nick, text, opts);
  if (n) return { what: "ник", ...n };
  const t = admin.tag ? findTag(admin.tag, text, opts) : null;
  return t ? { what: "тэг", ...t } : null;
};

// ====================== Разбор жалобы ======================

const decode = (s) =>
  String(s)
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&amp;/g, "&");
const attr = (tag, name) => decode((tag.match(new RegExp(`\\b${name}="([^"]*)"`, "i")) || [])[1] || "");
const imgUrl = (tag) => attr(tag, "data-url") || attr(tag, "data-src") || attr(tag, "src");

// Пункты жалобы, в которых лежат скриншоты
const H_PUNISH = /скрин(?:шот)?[а-яё]*\s*выдач[а-яё]*\s*наказани[а-яё]*/i;
const H_LOGIN = /скрин(?:шот)?[а-я]*\s*при\s*вход[а-я]*(?:\s*в\s*игр[а-я]*)?/i;

// Первое сообщение темы (сама жалоба)
export function firstPost(html) {
  const re = /<article[^>]*\bdata-content="post-(\d+)"[^>]*>/g;
  const m = re.exec(html);
  if (!m) return null;
  const next = re.exec(html);
  const chunk = html.slice(m.index, next ? next.index : html.length);
  const open = chunk.match(/<div class="bbWrapper"[^>]*>/);
  if (!open) return null;
  const from = open.index + open[0].length;
  const end = chunk.slice(from).match(/<div[^>]*js-selectToQuoteEnd/);
  return {
    id: Number(m[1]),
    author: decode((m[0].match(/data-author="([^"]*)"/) || [])[1] || "неизвестно"),
    bodyHtml: chunk.slice(from, end ? from + end.index : chunk.length),
  };
}

export function titleOf(html) {
  const h1 = (html.match(/<h1 class="p-title-value">([\s\S]*?)<\/h1>/) || [])[1] || "";
  return decode(h1.replace(/<span class="label[\s\S]*?<\/span>/g, " ").replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
}

// Текст жалобы с пометками на месте картинок и ссылок: ⟦IMG адрес⟧ и ⟦LINK адрес⟧
function markedText(bodyHtml) {
  let h = bodyHtml;
  let prev;
  do {
    prev = h;
    h = h.replace(/<blockquote[^>]*>(?:(?!<blockquote)[\s\S])*?<\/blockquote>/gi, ""); // цитаты
  } while (h !== prev);
  h = h.replace(/<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, (m, href, inner) => {
    const img = inner.match(/<img\b[^>]*>/i);
    if (img) return `\n⟦IMG ${imgUrl(img[0]) || decode(href)}⟧\n`;
    return `${inner.replace(/<[^>]+>/g, " ")} ⟦LINK ${decode(href)}⟧`;
  });
  h = h
    .replace(/<img\b[^>]*>/gi, (tag) => (/smilie|emoji/i.test(tag) ? "" : `\n⟦IMG ${imgUrl(tag)}⟧\n`))
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li)>/gi, "\n")
    .replace(/<[^>]+>/g, "");
  return decode(h).replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

const markers = (s) => [...s.matchAll(/⟦(IMG|LINK) ([^⟧]+)⟧/g)].map((m) => ({ type: m[1], url: m[2].trim() }));
const plain = (s) => s.replace(/⟦(?:IMG|LINK) [^⟧]*⟧/g, " ").replace(/\s+/g, " ").trim();

// Делит жалобу на текст и два пункта со скриншотами
export function parseComplaint(bodyHtml) {
  const text = markedText(bodyHtml);
  const heads = [
    { kind: "punish", m: text.match(H_PUNISH) },
    { kind: "login", m: text.match(H_LOGIN) },
  ].filter((h) => h.m);
  const sections = { punish: [], login: [] };
  let fallback = false;
  if (heads.length) {
    heads.sort((a, b) => a.m.index - b.m.index);
    heads.forEach((h, i) => {
      const from = h.m.index + h.m[0].length;
      let to = i + 1 < heads.length ? heads[i + 1].m.index : text.length;
      // Пункт кончается там, где начинается следующий («5. …»)
      const nextItem = text.slice(from, to).search(/\n\s*\d+\s*[.)]\s/);
      if (nextItem > -1) to = from + nextItem;
      sections[h.kind] = markers(text.slice(from, to));
    });
  } else {
    sections.punish = markers(text); // пунктов не нашли: смотрим все картинки в жалобе
    fallback = true;
  }
  return { text: plain(text), sections, fallback, found: { punish: !!heads.find((h) => h.kind === "punish"), login: !!heads.find((h) => h.kind === "login") } };
}

// ====================== Строки истории наказаний ======================
// На скриншоте обычно окно «История наказаний»: [2026-12-31 01:09:52] A: NICK[429] ЗАГЛУШИЛ ИГРОКА X НА 120 МИНУТ. ПРИЧИНА: … // ТЭГ

const DAY = 24 * 60 * 60 * 1000;
const DATE_RE = /(20\d\d)\s*[-–.~:]\s*(\d{1,2})\s*[-–.~:]\s*(\d{1,2})/;

function lineDate(line) {
  const m = line.match(DATE_RE);
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  return Date.UTC(y, mo - 1, d);
}

// Строка не старше двух недель (день в день плюс сутки запаса на часовые пояса)
function recentDay(d, now) {
  const age = (Math.floor(now / DAY) * DAY - d) / DAY;
  return age <= HISTORY_DAYS && age >= -1;
}

const squash = (x, ocr = false) => normText(x, "look", ocr).replace(/[^\p{L}\p{N}]/gu, "");

function lev(a, b) {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cur = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = cur;
    }
  }
  return row[b.length];
}

// После последнего «//», «/», «|» и подобных знаков идёт тэг администратора
const TAIL = /(?:[\/\\|~#@*]+|\s[-–—]+\s)\s*([^\/\\|~#@*]{1,40})$/;

// Тэг в конце строки. Допускает обрезанный конец («K.Mil» вместо «K.Miller») и одну ошибку распознавания
export function tagAtEnd(tag, line) {
  const want = squash(tag);
  if (want.length < 2) return null;
  const m = String(line).trim().match(TAIL);
  if (!m) return null;
  const got = squash(m[1], true);
  if (got.length < 2) return null;
  if (got === want) return { kind: "точно" };
  if (got.length >= 3 && got.length < want.length && want.startsWith(got)) return { kind: "начало тэга, строка обрезана" };
  if (got.length >= 4 && want.length > got.length && lev(want.slice(0, got.length), got) <= 1) return { kind: "начало тэга, строка обрезана" };
  if (got.length >= 4 && want.length >= 4 && Math.abs(got.length - want.length) <= 1 && lev(got, want) <= 1) return { kind: "похоже" };
  return null;
}

const oneLine = (l) => l.replace(/\s+/g, " ").trim().slice(0, 170);

// Ищет администратора на распознанном скриншоте.
// История наказаний (несколько строк с датами): смотрим строки за последние 2 недели, ищем ник администратора
// или его тэг в конце причины. Остальные скриншоты (чат, окно блокировки): ищем ник или тэг по всему тексту.
export function findInShot(admin, text, now = Date.now()) {
  const lines = String(text).split("\n").map((l) => l.trim()).filter(Boolean);
  const dated = lines.map((l) => ({ l, d: lineDate(l) })).filter((x) => x.d !== null);
  const day = (d) => new Date(d).toISOString().slice(0, 10);
  if (dated.length >= 2) {
    for (const { l, d } of dated) {
      if (!recentDay(d, now)) continue;
      const n = findNick(admin.nick, l, { ocr: true });
      if (n) return { what: "ник", via: "ник администратора в строке наказания", snippet: oneLine(l), date: day(d) };
      const t = admin.tag ? tagAtEnd(admin.tag, l) : null;
      if (t) return { what: "тэг", via: `тэг в конце причины (${t.kind})`, snippet: oneLine(l), date: day(d) };
    }
    return null;
  }
  const n = findNick(admin.nick, text, { ocr: true });
  if (n) return { what: "ник", via: "ник на скриншоте", snippet: n.snippet };
  for (const l of lines) {
    const t = admin.tag ? tagAtEnd(admin.tag, l) : null;
    if (t) return { what: "тэг", via: `тэг в конце строки (${t.kind})`, snippet: oneLine(l) };
  }
  const t = admin.tag ? findTag(admin.tag, text, { ocr: true }) : null;
  return t ? { what: "тэг", via: "тэг на скриншоте", snippet: t.snippet } : null;
}

// Сколько строк с датами и сколько из них свежих (для отчёта проверки)
function historyStats(text, now = Date.now()) {
  const dated = String(text).split("\n").map(lineDate).filter((d) => d !== null);
  return { dated: dated.length, recent: dated.filter((d) => recentDay(d, now)).length };
}

// ====================== Распознавание картинок ======================

let tools = null;

async function works(cmd, args) {
  try {
    await run(cmd, args, { timeout: 15000 });
    return true;
  } catch {
    return false;
  }
}

const listLangs = async () => {
  try {
    return (await run("tesseract", ["--list-langs"], { timeout: 15000 })).stdout;
  } catch {
    return "";
  }
};

// Находит tesseract (английский и русский словари) и ImageMagick. В GitHub Actions при необходимости устанавливает (один раз за запуск)
async function ensureTools() {
  if (tools) return tools;
  tools = (async () => {
    let langs = await listLangs();
    if ((!langs || !/\brus\b/.test(langs)) && process.env.GITHUB_ACTIONS) {
      try {
        await run("sudo", ["apt-get", "update", "-qq"], { timeout: 120000 });
        await run("sudo", ["apt-get", "install", "-y", "-qq", "tesseract-ocr", "tesseract-ocr-rus", "imagemagick"], { timeout: 240000 });
      } catch {}
      langs = await listLangs();
    }
    const convert = (await works("convert", ["-version"])) ? "convert" : (await works("magick", ["-version"])) ? "magick" : null;
    return { tesseract: /\beng\b/.test(langs), lang: /\brus\b/.test(langs) ? "eng+rus" : "eng", convert };
  })();
  return tools;
}

// Картинка → текст. Две версии (обычная и негатив) и два режима распознавания, все четыре запуска параллельно:
// на скриншотах игры светлый текст на тёмном фоне, а выделенные строки списка читаются только в одном из вариантов
export async function ocrImage(buffer) {
  const t = await ensureTools();
  if (!t.tesseract) throw new Error("не установлен tesseract (распознавание текста)");
  const dir = await mkdtemp(join(tmpdir(), "jb-"));
  try {
    const src = join(dir, "in");
    await writeFile(src, buffer);
    const files = [];
    if (t.convert) {
      let scale = "250%";
      try {
        const w = Number((await run(t.convert, [src + "[0]", "-format", "%w", "info:"], { timeout: 30000 })).stdout);
        scale = w >= 3000 ? "100%" : w >= 1900 ? "200%" : w >= 1200 ? "250%" : "300%";
      } catch {}
      for (const [name, extra] of [
        ["a", []],
        ["b", ["-negate"]],
      ]) {
        const out = join(dir, `${name}.png`);
        try {
          await run(t.convert, [src + "[0]", "-colorspace", "Gray", ...extra, "-filter", "Lanczos", "-resize", scale, "-contrast-stretch", "1%x1%", "-sharpen", "0x1", out], { timeout: 60000 });
          files.push(out);
        } catch {}
      }
    }
    if (!files.length) files.push(src);
    const env = { ...process.env, OMP_THREAD_LIMIT: "1" };
    const jobs = [];
    for (const f of files) {
      for (const psm of ["6", "11"]) {
        jobs.push(run("tesseract", [f, "stdout", "-l", t.lang, "--psm", psm], { timeout: 120000, maxBuffer: 20 * 1024 * 1024, env }).then((r) => r.stdout, () => ""));
      }
    }
    const texts = (await Promise.all(jobs)).filter(Boolean);
    if (!texts.length) throw new Error("не удалось распознать картинку");
    return texts.join("\n");
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

// ====================== Сообщения ======================

const KIND = { punish: "скриншоте выдачи наказания", login: "скриншоте при входе в игру", any: "скриншоте" }; // «на …»
const KIND_NAME = { punish: "скриншот выдачи наказания", login: "скриншот при входе в игру", any: "скриншот" }; // «картинка …»

function snip(s, n = 160) {
  const t = String(s).replace(/\s+/g, " ").trim();
  return t.length > n ? t.slice(0, n) + "…" : t || "(текст не распознан)";
}

// Что с картинками жалобы: none — не приложены, unreadable — не открылись или текст не прочитан, checked — прочитаны
function shotsState(c) {
  if (!c.shots.length) return "none";
  return c.shots.some((s) => s.text) ? "checked" : "unreadable";
}

const WHY_NO_SHOT = {
  none: "Скриншотов в жалобе нет, поэтому проверить по ним не удалось.",
  unreadable: "Скриншоты не удалось открыть или прочитать, поэтому проверить по ним не удалось.",
  checked: `На скриншотах вашего ника или тэга не нашёл. В истории наказаний я учитываю только строки за последние ${HISTORY_DAYS} дней.`,
};

// Письмо администратору. Уверенность: sure — есть и в тексте, и на скриншоте; likely — только на скриншоте; unsure — только в тексте
function adminMessage(admin, c, r) {
  const lines = ["🚨 Здравствуйте! На вас пришла жалоба."];
  if (r.tier === "unsure") lines.push("⚠️ Но бот не уверен, на вас ли она или вы просто фигурируете в ней.");
  if (r.tier === "likely") lines.push("⚠️ В названии и описании вас нет, но на скриншоте есть наказание от вас или с вашим тэгом, поэтому похоже, что жалоба на вас.");
  lines.push("", `📌 ${c.title}`, `👤 Автор: ${c.author}`);
  if (r.text) lines.push(`🔎 В тексте жалобы нашёл ${r.text.what}: «${r.text.snippet}»`);
  for (const s of r.shots) lines.push(`🖼 На ${KIND[s.kind]} нашёл ${s.what}${s.date ? ` (строка от ${s.date})` : ""}: «${s.snippet}»`);
  if (r.tier === "unsure") lines.push(`ℹ️ ${WHY_NO_SHOT[shotsState(c)]}`);
  lines.push("", `🔗 ${c.link}`);
  return lines.join("\n");
}

// ====================== Основной разбор одной жалобы ======================

// Скачивает и распознаёт картинки жалобы (ссылки на imgur, yapx.ru, fotora.ru и т. п. открывает и берёт картинки со страницы).
// Возвращает список { kind, url, text|error }
async function readShots(complaint, deps) {
  const targets = [];
  const seen = new Set();
  for (const kind of ["punish", "login"]) {
    for (const m of complaint.sections[kind]) {
      if (seen.has(m.url)) continue;
      seen.add(m.url);
      targets.push({ kind: complaint.fallback ? "any" : kind, url: m.url });
    }
  }
  const shots = [];
  for (const t of targets) {
    if (shots.length >= MAX_IMAGES) break;
    try {
      const imgs = await deps.downloadImages(t.url);
      if (!imgs.length) {
        shots.push({ kind: t.kind, url: t.url, skipped: "это не картинка (видео или страница без картинок)" });
        continue;
      }
      for (const img of imgs) {
        if (shots.length >= MAX_IMAGES) break;
        const shot = { kind: t.kind, url: img.url || t.url };
        try {
          shot.text = await ocrImage(img.buf);
        } catch (e) {
          shot.error = e.message;
        }
        shots.push(shot);
      }
    } catch (e) {
      shots.push({ kind: t.kind, url: t.url, error: e.message, transient: !/не картинка|слишком|404|410|403/.test(e.message) });
    }
  }
  return shots;
}

// Читает жалобу и проверяет её по всем админам. admins: [{peer, nick, tag}]
export async function analyzeComplaint(link, admins, deps) {
  const page = await deps.getHtml(link);
  const post = firstPost(page.html);
  if (!post) throw new Error("в теме не нашёл первое сообщение");
  const parsed = parseComplaint(post.bodyHtml);
  const c = { link, title: titleOf(page.html) || "(без названия)", author: post.author, parsed };

  const haystack = `${c.title}\n${parsed.text}`;
  const now = Date.now();
  c.results = admins.map((admin) => ({ admin, text: findAdmin(admin, haystack), shots: [] }));
  c.shots = await readShots(parsed, deps);
  for (const s of c.shots) {
    if (!s.text) continue;
    s.stats = historyStats(s.text, now);
    for (const r of c.results) {
      const hit = findInShot(r.admin, s.text, now);
      if (hit) {
        r.shots.push({ kind: s.kind, ...hit });
        (s.hits ||= {})[r.admin.peer] = hit;
      }
    }
  }
  for (const r of c.results) r.tier = r.text && r.shots.length ? "sure" : r.shots.length ? "likely" : r.text ? "unsure" : null;
  c.transientFail = c.shots.length > 0 && c.shots.every((s) => s.transient);
  return c;
}

// Отчёт по проверке командой /checkjb test: что нашёл и дошла бы ли жалоба
function testReport(c, r) {
  const sec = (name, kind) => {
    const found = c.parsed.found[kind];
    const n = c.parsed.sections[kind].length;
    return `▫️ Пункт «${name}»: ${!found ? "не нашёл в жалобе" : n ? `картинок/ссылок: ${n}` : "ничего не приложено"}`;
  };
  const lines = ["🧪 Проверка жалобы", `📌 ${c.title}`, `🔗 ${c.link}`, ""];
  if (c.parsed.fallback) lines.push("▫️ Пунктов «Скриншот выдачи наказания» и «Скриншот при входе» в жалобе не нашёл, смотрю все картинки.");
  else lines.push(sec("Скриншот выдачи наказания", "punish"), sec("Скриншот при входе в игру", "login"));
  lines.push(`▫️ В названии и описании: ${r.text ? `нашёл ${r.text.what} «${r.text.snippet}»` : "вас не нашёл"}`);
  c.shots.forEach((s, i) => {
    const hit = s.hits && s.hits[r.admin.peer];
    const hist = s.stats && s.stats.dated >= 2 ? ` Строк истории с датами: ${s.stats.dated}, за последние ${HISTORY_DAYS} дн.: ${s.stats.recent}.` : "";
    lines.push(
      `▫️ Картинка ${i + 1} (${KIND_NAME[s.kind]}): ` +
        (s.error ? `ошибка: ${s.error}` : s.skipped ? s.skipped : hit ? `нашёл ${hit.what}${hit.date ? ` (строка от ${hit.date})` : ""}: «${snip(hit.snippet, 110)}»${hist}` : `вас не нашёл.${hist} Распознано: «${snip(s.text, 110)}»`)
    );
  });
  const verdict = { sure: "✅ Итог: жалоба дошла бы до вас, бот уверен.", likely: "✅ Итог: жалоба дошла бы до вас (нашёл только на скриншоте).", unsure: "✅ Итог: жалоба дошла бы до вас, но с пометкой, что бот не уверен (вы найдены только в тексте).", null: "❌ Итог: до вас такая жалоба не дошла бы: вашего ника и тэга нет ни в тексте, ни на скриншотах." };
  lines.push("", verdict[r.tier]);
  return lines.join("\n");
}

// ====================== Запуск из checker.mjs ======================

// state: { admins:[{peer,nick,tag}], cursor, retries:{}, tests:[{peer,url}] }
// deps: { getHtml, readForum, sendButton, downloadImages, sleep, forumUrl }
// Возвращает то, что нужно сохранить в воркере
export async function runCheckJb({ state, deps, report, drop, skipPrefixed }) {
  const valid = (list) => (list || []).filter((a) => a && a.peer && a.nick);
  let admins = valid(state.admins);
  const out = { cursor: state.cursor ?? null, retries: { ...(state.retries || {}) }, testsDone: [] };

  // Проверки командой /checkjb test <ссылка>
  for (const t of (state.tests || []).slice(0, 2)) {
    const admin = admins.find((a) => String(a.peer) === String(t.peer));
    out.testsDone.push({ peer: t.peer, url: t.url });
    if (!admin) continue;
    try {
      const c = await analyzeComplaint(t.url, [admin], deps);
      await deps.sendButton(t.peer, testReport(c, c.results[0]), c.link, "🔗 Открыть жалобу");
    } catch (e) {
      report.errors.push(`checkjb test: ${e.message}`);
      await deps.sendButton(t.peer, `🧪 Не удалось проверить жалобу: ${e.message}`, null, "").catch(() => {});
    }
  }
  if (!admins.length) return changed(out, state);

  const list = await deps.readForum(deps.forumUrl);
  const items = list.items.sort((a, b) => a.id - b.id);
  if (out.cursor === null) {
    out.cursor = items.length ? items[items.length - 1].id : 0; // первый запуск: старые жалобы не трогаем
    return changed(out, state);
  }

  let done = 0;
  let refreshed = false;
  for (const it of items) {
    if (it.id <= out.cursor) continue;
    if (done >= MAX_PER_RUN) break;
    if (skipPrefixed && it.prefix) {
      out.cursor = it.id;
      continue;
    }
    // Перед разбором новой жалобы один раз обновляем список админов, чтобы не пропустить только что подключившихся
    if (!refreshed && deps.refreshAdmins) {
      refreshed = true;
      try {
        admins = valid((await deps.refreshAdmins()).admins);
      } catch {}
      if (!admins.length) break;
    }
    try {
      const c = await analyzeComplaint(it.link, admins, deps);
      done++;
      const attempt = (out.retries[it.id] || 0) + 1;
      // Картинки не скачались из-за сбоя сети: письма не шлём (чтобы не было повторов) и пробуем ещё. С последней попытки шлём что есть
      if (c.transientFail && attempt < MAX_RETRIES) throw new Error("картинки не скачались");
      for (const r of c.results) {
        if (!r.tier) continue;
        try {
          await deps.sendButton(r.admin.peer, adminMessage(r.admin, c, r), c.link, "🔗 Открыть жалобу");
          report.sent++;
        } catch (e) {
          if (e.code === 917 || e.code === 945) drop.add(String(r.admin.peer));
          else report.errors.push(`checkjb: не удалось написать ${r.admin.nick}: ${e.message}`);
        }
      }
    } catch (e) {
      out.retries[it.id] = (out.retries[it.id] || 0) + 1;
      report.errors.push(`checkjb: жалоба ${it.id}: ${e.message} (попытка ${out.retries[it.id]} из ${MAX_RETRIES})`);
      if (out.retries[it.id] < MAX_RETRIES) break; // попробуем в следующий раз, новее не трогаем
    }
    out.cursor = it.id;
    delete out.retries[it.id];
    await deps.sleep(300);
  }
  for (const id of Object.keys(out.retries)) if (Number(id) <= out.cursor) delete out.retries[id];
  return changed(out, state);
}

// Воркеру отправляем только изменения: каждая запись в его хранилище на счету (у бесплатного плана 1000 записей в сутки)
function changed(out, state) {
  const same = out.cursor === (state.cursor ?? null) && JSON.stringify(out.retries) === JSON.stringify(state.retries || {}) && !out.testsDone.length;
  return same ? null : out;
}

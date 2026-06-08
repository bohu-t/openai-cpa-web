/**
 * ====================================================================
 * Author: 轩灵 (wenfxl)
 * Source: [https://github.com/wenfxl/openai-cpa-email]
 * Core Platform: [https://github.com/wenfxl/openai-cpa]
 * ====================================================================
 * LICENSE: Non-Commercial & Mandatory Attribution
 * 本代码仅供学习交流，严禁商业用途。
 * 任何 Fork 或修改版本必须保留此完整注释，并遵循相同的非商业授权。
 * ====================================================================
 */

const DEFAULT_WEBHOOK_PATH = "/api/webhook/email";
const DEFAULT_TIMEOUT_MS = 10000;
const DEFAULT_POOL_SIZE = 100;
const MAX_POOL_SIZE_LIMIT = 1000;
const KV_INDEX_KEY = "meta:index";
const KV_STATS_KEY = "meta:stats";
const KV_MAIL_PREFIX = "mail:";

const state = globalThis.__OPENAI_CPA_EMAIL_MEMORY_POOL__ ||= {
  emails: [],
  index: new Map(),
  stats: {
    received: 0,
    forwarded: 0,
    failed: 0,
    lastReceivedAt: null,
  },
};

export default {
  async email(message, env, ctx) {
    const rawContent = await readRawEmail(message);
    const mail = await buildMailRecord(message, rawContent, "cloudflare-email");

    await rememberMail(mail, env);

    console.log(
      `[OpenAI-CPA Email] received id=${mail.id} to=${mail.to_addr || "-"} subject=${mail.subject || "-"}`,
    );

    const tasks = [];

    // 1) 保留原项目能力：继续转发给 openai-cpa 本地项目。
    tasks.push(forwardToOpenAICpa(mail, env));

    // 2) 可选：如果你把 Web 页面拆到了另一个 Worker/服务，也可以额外发一份。
    //    如果 Web 页面就跑在当前 Worker，这里不用配置；邮件已进入本 Worker 内存池。
    tasks.push(forwardToCopyPage(mail, env));

    ctx?.waitUntil?.(Promise.allSettled(tasks));
    if (!ctx?.waitUntil) {
      await Promise.allSettled(tasks);
    }
  },

  async fetch(request, env) {
    const url = new URL(request.url);
    const pathname = normalizePath(url.pathname);

    if (request.method === "OPTIONS") return cors(new Response(null, { status: 204 }));

    if (request.method === "GET" && ["/", "/mail", "/inbox"].includes(pathname)) {
      return htmlResponse(renderInboxPage(env));
    }

    if (request.method === "GET" && pathname === "/api/health") {
      return jsonResponse({
        ok: true,
        service: "openai-cpa-email-memory-pool",
        total: await getStoredTotal(env),
        stats: await getStoredStats(env),
        storage: getStorageMode(env),
        auth: Boolean(getPageSecret(env)),
      });
    }

    if (pathname === DEFAULT_WEBHOOK_PATH && request.method === "POST") {
      const auth = requireSecret(request, env, "webhook");
      if (auth) return auth;

      let payload;
      try {
        payload = await request.json();
      } catch {
        return jsonResponse({ ok: false, error: "invalid_json" }, 400);
      }

      const rawContent = String(payload.raw_content || payload.raw || "");
      if (!rawContent) return jsonResponse({ ok: false, error: "missing_raw_content" }, 400);

      const mail = await buildMailRecordFromPayload(payload, rawContent, "webhook");
      await rememberMail(mail, env);
      return jsonResponse({ ok: true, id: mail.id, total: await getStoredTotal(env) });
    }

    if (pathname === "/api/emails" && request.method === "GET") {
      const auth = requireSecret(request, env, "page");
      if (auth) return auth;

      const limit = clampNumber(url.searchParams.get("limit"), 1, getPoolSize(env), 50);
      const q = (url.searchParams.get("q") || "").trim().toLowerCase();
      const to = (url.searchParams.get("to") || "").trim().toLowerCase();

      const { total, emails, stats, storage } = await listStoredMails(env, { limit, q, to });

      return jsonResponse({ ok: true, total, emails, stats, storage });
    }

    if (pathname.startsWith("/api/emails/") && request.method === "GET") {
      const auth = requireSecret(request, env, "page");
      if (auth) return auth;

      const id = decodeURIComponent(pathname.slice("/api/emails/".length));
      const mail = await getStoredMail(env, id);
      if (!mail) return jsonResponse({ ok: false, error: "not_found" }, 404);
      return jsonResponse({ ok: true, email: mail, storage: getStorageMode(env) });
    }

    if (pathname.startsWith("/api/emails/") && request.method === "DELETE") {
      const auth = requireSecret(request, env, "page");
      if (auth) return auth;

      const id = decodeURIComponent(pathname.slice("/api/emails/".length));
      const removed = await forgetMail(id, env);
      return jsonResponse({ ok: true, removed, total: await getStoredTotal(env) });
    }

    if (pathname === "/api/emails" && request.method === "DELETE") {
      const auth = requireSecret(request, env, "page");
      if (auth) return auth;

      await clearStoredMails(env);
      return jsonResponse({ ok: true, total: 0 });
    }

    return new Response("Not Found", { status: 404 });
  },
};

async function readRawEmail(message) {
  try {
    return await new Response(message.raw).text();
  } catch (error) {
    console.error("[OpenAI-CPA Email] read raw email failed:", error);
    return "";
  }
}

async function buildMailRecord(message, rawContent, source) {
  const parsed = parseRawHeaders(rawContent);
  const messageId =
    getHeader(message.headers, "message-id") ||
    parsed.headers["message-id"] ||
    `<${crypto.randomUUID()}@openai-cpa-email>`;

  const toAddr = String(message.to || parsed.headers.to || "").trim().toLowerCase();
  const fromAddr = String(message.from || parsed.headers.from || "").trim();

  return normalizeMailRecord({
    source,
    message_id: messageId,
    to_addr: toAddr,
    from_addr: fromAddr,
    subject: parsed.headers.subject || "",
    date: parsed.headers.date || "",
    raw_content: rawContent,
  });
}

async function buildMailRecordFromPayload(payload, rawContent, source) {
  const parsed = parseRawHeaders(rawContent);
  return normalizeMailRecord({
    source,
    message_id: payload.message_id || parsed.headers["message-id"] || `<${crypto.randomUUID()}@openai-cpa-email>`,
    to_addr: payload.to_addr || parsed.headers.to || "",
    from_addr: payload.from_addr || parsed.headers.from || "",
    subject: payload.subject || parsed.headers.subject || "",
    date: payload.date || parsed.headers.date || "",
    raw_content: rawContent,
  });
}

async function normalizeMailRecord(input) {
  const rawContent = String(input.raw_content || "");
  const messageId = String(input.message_id || "").trim();
  const id = await stableId(messageId, rawContent);
  const receivedAt = new Date().toISOString();

  const derived = deriveMailContent(rawContent);

  return {
    id,
    source: String(input.source || "unknown"),
    received_at: receivedAt,
    message_id: messageId,
    to_addr: String(input.to_addr || "").trim().toLowerCase(),
    from_addr: decodeMimeWords(String(input.from_addr || "").trim()),
    subject: decodeMimeWords(String(input.subject || "").trim()),
    date: String(input.date || "").trim(),
    size: rawContent.length,
    verification_code: derived.verification_code,
    preview: derived.preview,
    text_content: derived.text_content,
    raw_content: rawContent,
  };
}

async function rememberMail(mail, env) {
  rememberMailInMemory(mail, env);
  await persistMailToKv(mail, env);
}

function rememberMailInMemory(mail, env) {
  const old = state.index.get(mail.id);
  if (old) {
    Object.assign(old, mail);
  } else {
    state.emails.unshift(mail);
    state.index.set(mail.id, mail);
  }

  const max = getPoolSize(env);
  while (state.emails.length > max) {
    const dropped = state.emails.pop();
    if (dropped) state.index.delete(dropped.id);
  }

  state.stats.received += 1;
  state.stats.lastReceivedAt = mail.received_at;
}

async function persistMailToKv(mail, env) {
  const kv = getEmailKv(env);
  if (!kv) return;

  const max = getPoolSize(env);
  const allIds = [mail.id, ...(await getKvIndex(kv)).filter((id) => id !== mail.id)];
  const ids = allIds.slice(0, max);
  const dropped = allIds.slice(max);

  await kv.put(KV_MAIL_PREFIX + mail.id, JSON.stringify(mail));
  await kv.put(KV_INDEX_KEY, JSON.stringify(ids));

  const stats = await getKvStats(kv);
  stats.received = Number(stats.received || 0) + 1;
  stats.lastReceivedAt = mail.received_at;
  await kv.put(KV_STATS_KEY, JSON.stringify(stats));

  await Promise.all(dropped.map((id) => kv.delete(KV_MAIL_PREFIX + id)));
}

async function forgetMail(id, env) {
  const removedFromMemory = forgetMailInMemory(id);
  const kv = getEmailKv(env);
  if (!kv) return removedFromMemory;

  const ids = await getKvIndex(kv);
  const next = ids.filter((item) => item !== id);
  const removedFromKv = next.length !== ids.length || Boolean(await kv.get(KV_MAIL_PREFIX + id));
  await kv.delete(KV_MAIL_PREFIX + id);
  await kv.put(KV_INDEX_KEY, JSON.stringify(next));
  return removedFromMemory || removedFromKv;
}

function forgetMailInMemory(id) {
  if (!state.index.has(id)) return false;
  state.index.delete(id);
  const index = state.emails.findIndex((mail) => mail.id === id);
  if (index >= 0) state.emails.splice(index, 1);
  return true;
}

async function clearStoredMails(env) {
  state.emails.length = 0;
  state.index.clear();

  const kv = getEmailKv(env);
  if (!kv) return;

  const ids = await getKvIndex(kv);
  await Promise.all(ids.map((id) => kv.delete(KV_MAIL_PREFIX + id)));
  await kv.put(KV_INDEX_KEY, JSON.stringify([]));
  await kv.put(KV_STATS_KEY, JSON.stringify({ received: 0, forwarded: 0, failed: 0, lastReceivedAt: null }));
}

async function forwardToOpenAICpa(mail, env) {
  const targets = parseTargetUrls(env.EMAIL_WEBHOOK_URL).map(resolveWebhookUrl);
  const secret = String(env.EMAIL_WEBHOOK_SECRET || "").trim();
  if (targets.length === 0 || !secret) return;

  const result = await postToTargets(targets, secret, toWebhookPayload(mail), env);
  state.stats.forwarded += result.fulfilled;
  state.stats.failed += result.rejected;
  await incrementStoredForwardStats(env, result);
  console.log(`[OpenAI-CPA Email] webhook forwarded=${result.fulfilled} failed=${result.rejected}`);
}

async function forwardToCopyPage(mail, env) {
  const targets = parseTargetUrls(env.EMAIL_COPY_WEBHOOK_URL || env.EMAIL_PAGE_WEBHOOK_URL).map(resolveWebhookUrl);
  if (targets.length === 0) return;

  const secret = String(env.EMAIL_COPY_WEBHOOK_SECRET || env.EMAIL_WEB_PAGE_SECRET || env.EMAIL_WEBHOOK_SECRET || "").trim();
  if (!secret) {
    console.warn("[OpenAI-CPA Email] EMAIL_COPY_WEBHOOK_URL set but no copy/page secret configured");
    return;
  }

  const result = await postToTargets(targets, secret, toWebhookPayload(mail), env);
  console.log(`[OpenAI-CPA Email] copy-page forwarded=${result.fulfilled} failed=${result.rejected}`);
}

async function postToTargets(targets, secret, payload, env) {
  const timeoutMs = clampNumber(env.EMAIL_WEBHOOK_TIMEOUT_MS, 1000, 60000, DEFAULT_TIMEOUT_MS);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort("timeout"), timeoutMs);

  try {
    const settled = await Promise.allSettled(
      targets.map((target) =>
        fetch(target, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Webhook-Secret": secret,
          },
          body: JSON.stringify(payload),
          signal: controller.signal,
        }).then((response) => {
          if (!response.ok) throw new Error(`HTTP ${response.status} -> ${target}`);
          return { target, status: response.status };
        }),
      ),
    );

    return {
      fulfilled: settled.filter((item) => item.status === "fulfilled").length,
      rejected: settled.filter((item) => item.status === "rejected").length,
    };
  } finally {
    clearTimeout(timer);
  }
}

function toWebhookPayload(mail) {
  return {
    message_id: mail.message_id,
    to_addr: mail.to_addr,
    raw_content: mail.raw_content,
  };
}

function resolveWebhookUrl(input) {
  const value = String(input || "").trim();
  if (!value) return "";

  try {
    const url = new URL(value);
    if (!url.pathname || url.pathname === "/") url.pathname = DEFAULT_WEBHOOK_PATH;
    return url.toString();
  } catch {
    return value;
  }
}

function parseTargetUrls(value) {
  return String(value || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function requireSecret(request, env, mode) {
  const expected = mode === "webhook" ? getWebhookSecret(env) : getPageSecret(env);
  if (!expected) return jsonResponse({ ok: false, error: "secret_not_configured" }, 401);

  const url = new URL(request.url);
  const supplied =
    request.headers.get("X-Webhook-Secret") ||
    bearerToken(request.headers.get("Authorization")) ||
    url.searchParams.get("secret") ||
    "";

  if (supplied !== expected) return jsonResponse({ ok: false, error: "unauthorized" }, 401);
  return null;
}

function getWebhookSecret(env) {
  return String(env.EMAIL_WEBHOOK_SECRET || env.EMAIL_WEB_PAGE_SECRET || "").trim();
}

function getPageSecret(env) {
  return String(env.EMAIL_WEB_PAGE_SECRET || env.EMAIL_WEBHOOK_SECRET || "").trim();
}

function bearerToken(value) {
  const match = String(value || "").match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : "";
}

function getHeader(headers, name) {
  try {
    return headers?.get?.(name) || headers?.get?.(name.toLowerCase()) || "";
  } catch {
    return "";
  }
}

function parseRawHeaders(raw) {
  const head = String(raw || "").split(/\r?\n\r?\n/, 1)[0] || "";
  const unfolded = head.replace(/\r?\n[\t ]+/g, " ");
  const headers = {};

  for (const line of unfolded.split(/\r?\n/)) {
    const index = line.indexOf(":");
    if (index <= 0) continue;
    const key = line.slice(0, index).trim().toLowerCase();
    const value = line.slice(index + 1).trim();
    if (!headers[key]) headers[key] = value;
  }

  return { headers };
}

function decodeMimeWords(value) {
  return String(value || "").replace(/=\?([^?]+)\?([bqBQ])\?([^?]*)\?=/g, (_, charset, encoding, text) => {
    try {
      let bytes;
      if (encoding.toUpperCase() === "B") {
        const binary = atob(text.replace(/\s/g, ""));
        bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
      } else {
        const decoded = text
          .replace(/_/g, " ")
          .replace(/=([0-9A-Fa-f]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
        bytes = Uint8Array.from(decoded, (char) => char.charCodeAt(0));
      }
      return new TextDecoder(charset).decode(bytes);
    } catch {
      return text;
    }
  });
}

async function stableId(messageId, rawContent) {
  const seed = `${messageId}\n${rawContent.length}\n${rawContent.slice(0, 512)}`;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(seed));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("").slice(0, 24);
}

function makePreview(raw) {
  const body = String(raw || "").split(/\r?\n\r?\n/).slice(1).join("\n\n") || String(raw || "");
  return body.replace(/\s+/g, " ").trim().slice(0, 240);
}


function extractReadableBody(raw) {
  const value = String(raw || "");
  if (!value) return "";

  const { headers } = parseRawHeaders(value);
  let body = value.split(/\r?\n\r?\n/).slice(1).join("\n\n");

  const multipartBody = extractBestMultipartBody(value);
  if (multipartBody) body = multipartBody.body;

  const transferEncoding = (multipartBody?.transferEncoding || headers["content-transfer-encoding"] || "").toLowerCase();
  const contentType = (multipartBody?.contentType || headers["content-type"] || "").toLowerCase();

  body = decodeTransferBody(body, transferEncoding);
  if (contentType.includes("text/html") || /<html[\s>]/i.test(body) || /<body[\s>]/i.test(body)) {
    body = stripHtml(body);
  }

  return body
    .replace(/\r/g, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function extractBestMultipartBody(raw) {
  const { headers } = parseRawHeaders(raw);
  const contentType = headers["content-type"] || "";
  const boundary = contentType.match(/boundary="?([^";]+)"?/i)?.[1];
  if (!boundary) return null;

  const parts = String(raw).split("--" + boundary).slice(1, -1);
  const parsed = parts.map((part) => {
    const [head = "", ...bodyParts] = part.replace(/^\r?\n/, "").split(/\r?\n\r?\n/);
    const partHeaders = {};
    for (const line of head.replace(/\r?\n[\t ]+/g, " ").split(/\r?\n/)) {
      const index = line.indexOf(":");
      if (index > 0) partHeaders[line.slice(0, index).trim().toLowerCase()] = line.slice(index + 1).trim();
    }
    return {
      contentType: partHeaders["content-type"] || "",
      transferEncoding: partHeaders["content-transfer-encoding"] || "",
      body: bodyParts.join("\n\n"),
    };
  });

  return parsed.find((part) => /text\/plain/i.test(part.contentType)) ||
    parsed.find((part) => /text\/html/i.test(part.contentType)) ||
    null;
}

function decodeTransferBody(body, encoding) {
  const value = String(body || "");
  if (encoding.includes("quoted-printable")) return decodeQuotedPrintable(value);
  if (encoding.includes("base64")) {
    try {
      const binary = atob(value.replace(/\s/g, ""));
      return new TextDecoder("utf-8").decode(Uint8Array.from(binary, (char) => char.charCodeAt(0)));
    } catch {
      return value;
    }
  }
  return value;
}

function decodeQuotedPrintable(value) {
  const normalized = String(value || "").replace(/=\r?\n/g, "");
  const bytes = [];
  for (let i = 0; i < normalized.length; i++) {
    if (normalized[i] === "=" && /^[0-9A-Fa-f]{2}$/.test(normalized.slice(i + 1, i + 3))) {
      bytes.push(parseInt(normalized.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      bytes.push(normalized.charCodeAt(i));
    }
  }
  try {
    return new TextDecoder("utf-8").decode(Uint8Array.from(bytes));
  } catch {
    return normalized.replace(/=([0-9A-Fa-f]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
  }
}

function stripHtml(html) {
  return htmlDecode(String(html || "")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<br\s*\/?\s*>/gi, "\n")
    .replace(/<\/p>/gi, "\n")
    .replace(/<\/div>/gi, "\n")
    .replace(/<\/tr>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n[ \t]+/g, "\n"));
}

function htmlDecode(value) {
  return String(value || "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#039;/gi, "'")
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCharCode(parseInt(code, 16)));
}

function extractVerificationCode(text) {
  const value = String(text || "");
  const preferred = value.match(/(?:code|verification|验证码|login)[\s\S]{0,160}?\b(\d{4,8})\b/i);
  if (preferred) return preferred[1];
  const generic = value.match(/\b\d{6}\b/);
  return generic ? generic[0] : "";
}

function deriveMailContent(rawContent) {
  const textContent = extractReadableBody(rawContent);
  return {
    text_content: textContent,
    verification_code: extractVerificationCode(`${textContent}
${rawContent}`),
    preview: makePreview(textContent || rawContent),
  };
}

function enrichMailRecord(mail) {
  if (!mail || !mail.raw_content) return mail;
  const currentText = String(mail.text_content || "").trim();
  const currentPreview = String(mail.preview || "").trim();
  const looksLikeEncodedHtml = /<html[\s>]/i.test(currentText || currentPreview) || /(?:=3D|=\r?\n)/i.test(currentText || currentPreview);
  const missingDerived = !currentText || !mail.verification_code || looksLikeEncodedHtml;
  if (!missingDerived) return mail;

  const derived = deriveMailContent(mail.raw_content);
  return {
    ...mail,
    text_content: derived.text_content || currentText,
    verification_code: mail.verification_code || derived.verification_code,
    preview: derived.preview || currentPreview,
  };
}

function isLegacyMailRecord(original, enriched) {
  return Boolean(
    original &&
      enriched &&
      (original.text_content !== enriched.text_content ||
        original.verification_code !== enriched.verification_code ||
        original.preview !== enriched.preview),
  );
}

function filterMail(mail, { q, to }) {
  if (to && !mail.to_addr.toLowerCase().includes(to)) return false;
  if (!q) return true;
  return [mail.message_id, mail.to_addr, mail.from_addr, mail.subject, mail.preview, mail.raw_content]
    .join("\n")
    .toLowerCase()
    .includes(q);
}

function toMailSummary(mail) {
  const enriched = enrichMailRecord(mail);
  return {
    id: enriched.id,
    source: enriched.source,
    received_at: enriched.received_at,
    message_id: enriched.message_id,
    to_addr: enriched.to_addr,
    from_addr: enriched.from_addr,
    subject: enriched.subject,
    date: enriched.date,
    size: enriched.size,
    verification_code: enriched.verification_code || "",
    preview: enriched.preview,
  };
}


function getEmailKv(env) {
  return env.EMAIL_STORE || env.EMAIL_KV || env.MAIL_STORE || null;
}

function getStorageMode(env) {
  return getEmailKv(env) ? "kv" : "memory";
}

async function getKvIndex(kv) {
  try {
    const ids = await kv.get(KV_INDEX_KEY, "json");
    return Array.isArray(ids) ? ids.filter(Boolean) : [];
  } catch (error) {
    console.error("[OpenAI-CPA Email] read KV index failed:", error);
    return [];
  }
}

async function getKvStats(kv) {
  try {
    return (await kv.get(KV_STATS_KEY, "json")) || { received: 0, forwarded: 0, failed: 0, lastReceivedAt: null };
  } catch (error) {
    console.error("[OpenAI-CPA Email] read KV stats failed:", error);
    return { received: 0, forwarded: 0, failed: 0, lastReceivedAt: null };
  }
}

async function listStoredMails(env, { limit, q, to }) {
  const kv = getEmailKv(env);
  if (!kv) {
    const emails = state.emails
      .map((mail) => enrichMailRecord(mail))
      .filter((mail) => filterMail(mail, { q, to }))
      .slice(0, limit)
      .map((mail) => toMailSummary(mail));
    return { total: state.emails.length, emails, stats: state.stats, storage: "memory" };
  }

  const ids = await getKvIndex(kv);
  const records = [];
  for (const id of ids) {
    if (records.length >= limit) break;
    const mail = enrichMailRecord(await kv.get(KV_MAIL_PREFIX + id, "json"));
    if (mail && filterMail(mail, { q, to })) records.push(toMailSummary(mail));
  }

  return { total: ids.length, emails: records, stats: await getKvStats(kv), storage: "kv" };
}

async function getStoredMail(env, id) {
  const kv = getEmailKv(env);
  if (kv) {
    const mail = await kv.get(KV_MAIL_PREFIX + id, "json");
    if (mail) {
      const enriched = enrichMailRecord(mail);
      if (isLegacyMailRecord(mail, enriched)) {
        await kv.put(KV_MAIL_PREFIX + id, JSON.stringify(enriched));
      }
      return enriched;
    }
  }
  const mail = state.index.get(id) || null;
  return mail ? enrichMailRecord(mail) : null;
}

async function getStoredStats(env) {
  const kv = getEmailKv(env);
  return kv ? await getKvStats(kv) : state.stats;
}

async function getStoredTotal(env) {
  const kv = getEmailKv(env);
  return kv ? (await getKvIndex(kv)).length : state.emails.length;
}

async function incrementStoredForwardStats(env, result) {
  const kv = getEmailKv(env);
  if (!kv) return;
  const stats = await getKvStats(kv);
  stats.forwarded = Number(stats.forwarded || 0) + Number(result.fulfilled || 0);
  stats.failed = Number(stats.failed || 0) + Number(result.rejected || 0);
  await kv.put(KV_STATS_KEY, JSON.stringify(stats));
}

function getPoolSize(env) {
  return clampNumber(env.EMAIL_MEMORY_POOL_SIZE, 1, MAX_POOL_SIZE_LIMIT, DEFAULT_POOL_SIZE);
}

function clampNumber(value, min, max, fallback) {
  const number = Number.parseInt(String(value ?? ""), 10);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, number));
}

function normalizePath(pathname) {
  const path = pathname.replace(/\/+$/, "");
  return path || "/";
}

function jsonResponse(data, status = 200) {
  return cors(
    new Response(JSON.stringify(data, null, 2), {
      status,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
      },
    }),
  );
}

function htmlResponse(html) {
  return new Response(html, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "no-referrer",
    },
  });
}

function cors(response) {
  const next = new Response(response.body, response);
  next.headers.set("Access-Control-Allow-Origin", "*");
  next.headers.set("Access-Control-Allow-Methods", "GET,POST,DELETE,OPTIONS");
  next.headers.set("Access-Control-Allow-Headers", "Content-Type,Authorization,X-Webhook-Secret");
  next.headers.set("Access-Control-Max-Age", "86400");
  return next;
}

function renderInboxPage() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>OpenAI-CPA 极简内存池邮箱</title>
  <style>
    :root { color-scheme: dark; --bg:#080b12; --panel:#101724; --panel2:#0c111b; --text:#e7edf7; --muted:#8ea0b8; --line:#243044; --brand:#7dd3fc; --danger:#fb7185; --ok:#86efac; }
    * { box-sizing: border-box; }
    body { margin:0; font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: radial-gradient(circle at top left, #172554 0, transparent 36rem), var(--bg); color:var(--text); }
    header { padding: 28px 22px 18px; max-width: 1240px; margin: 0 auto; }
    h1 { margin: 0 0 8px; font-size: 24px; letter-spacing: .02em; }
    .sub { color: var(--muted); font-size: 14px; }
    main { max-width: 1240px; margin: 0 auto; padding: 0 22px 28px; display: grid; grid-template-columns: 380px 1fr; gap: 16px; }
    .card { background: color-mix(in srgb, var(--panel) 92%, transparent); border: 1px solid var(--line); border-radius: 18px; box-shadow: 0 18px 80px rgba(0,0,0,.25); overflow: hidden; }
    .toolbar { display:flex; gap:8px; padding: 12px; border-bottom: 1px solid var(--line); background: rgba(255,255,255,.02); }
    input, button { border: 1px solid var(--line); border-radius: 12px; background: var(--panel2); color: var(--text); padding: 10px 12px; font-size: 14px; outline: none; }
    input { min-width: 0; width: 100%; }
    button { cursor: pointer; white-space: nowrap; }
    button:hover { border-color: var(--brand); }
    button.danger:hover { border-color: var(--danger); color: #fecdd3; }
    .stats { display:grid; grid-template-columns: repeat(3, 1fr); gap: 8px; padding: 12px; border-bottom: 1px solid var(--line); }
    .stat { background: var(--panel2); border: 1px solid var(--line); border-radius: 14px; padding: 10px; }
    .stat b { display:block; font-size: 18px; }
    .stat span { color:var(--muted); font-size: 12px; }
    .list { height: calc(100vh - 230px); min-height: 420px; overflow:auto; }
    .item { padding: 12px 14px; border-bottom:1px solid var(--line); cursor:pointer; }
    .item:hover, .item.active { background: rgba(125,211,252,.08); }
    .item-title { font-weight: 650; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
    .item-meta, .item-preview { color: var(--muted); font-size: 12px; margin-top: 4px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
    .viewer-head { padding: 14px 16px; border-bottom: 1px solid var(--line); display:flex; justify-content:space-between; gap:12px; align-items:start; }
    .viewer-title { font-weight: 700; font-size: 16px; word-break: break-word; }
    .viewer-meta { color: var(--muted); font-size: 12px; margin-top: 6px; line-height: 1.7; word-break: break-word; }
    .code-box { display:none; margin-top: 10px; padding: 12px 14px; border:1px solid rgba(134,239,172,.35); border-radius: 14px; background: rgba(134,239,172,.08); }
    .code-box span { color: var(--muted); font-size: 12px; margin-right: 10px; }
    .code-box b { color: var(--ok); font-size: 28px; letter-spacing: .14em; font-family: Menlo, Monaco, Consolas, monospace; }
    .tabs { display:flex; gap:8px; padding: 10px 12px; border-bottom:1px solid var(--line); }
    .tabs button.active { border-color: var(--brand); color: var(--brand); }
    pre { margin:0; padding: 16px; height: calc(100vh - 290px); min-height:360px; overflow:auto; white-space: pre-wrap; word-break: break-word; font-size: 13px; line-height: 1.55; background: rgba(0,0,0,.22); }
    .empty { color: var(--muted); padding: 28px; text-align:center; }
    .pill { color: var(--brand); border: 1px solid rgba(125,211,252,.35); border-radius: 999px; padding: 2px 8px; font-size: 12px; }
    @media (max-width: 860px) { main { grid-template-columns: 1fr; } .list, pre { height: 48vh; } }
  </style>
</head>
<body>
  <header>
    <h1>OpenAI-CPA 专属极简内存池邮箱 <span class="pill">raw mail</span></h1>
    <div class="sub">Worker 收到邮件后会读取原始邮件，先放进当前 Worker 内存池，同时继续推送给 OpenAI-CPA Webhook。</div>
  </header>
  <main>
    <section class="card">
      <div class="toolbar">
        <input id="secret" type="password" placeholder="访问密钥：EMAIL_WEB_PAGE_SECRET / EMAIL_WEBHOOK_SECRET" autocomplete="current-password" />
        <button id="saveSecret">保存</button>
      </div>
      <div class="toolbar">
        <input id="search" placeholder="搜索 subject/from/to/raw" />
        <button id="refresh">刷新</button>
        <button id="clear" class="danger">清空</button>
      </div>
      <div class="stats">
        <div class="stat"><b id="total">0</b><span>内存池邮件</span></div>
        <div class="stat"><b id="received">0</b><span>累计收到</span></div>
        <div class="stat"><b id="last">-</b><span>最近收件</span></div>
      </div>
      <div id="list" class="list"><div class="empty">输入密钥后点刷新。</div></div>
    </section>
    <section class="card">
      <div class="viewer-head">
        <div>
          <div id="viewerTitle" class="viewer-title">还没选邮件</div>
          <div id="viewerMeta" class="viewer-meta">原始邮件会完整显示在这里。</div>
          <div id="codeBox" class="code-box"><span>验证码</span><b id="codeValue"></b></div>
        </div>
        <button id="copyRaw">复制 Raw</button>
      </div>
      <div class="tabs">
        <button id="showText" class="active">正文</button>
        <button id="showRaw">Raw</button>
      </div>
      <pre id="raw"></pre>
    </section>
  </main>
<script>
const $ = (id) => document.getElementById(id);
const state = { emails: [], selected: null, raw: '', text: '', view: 'text' };
$('secret').value = localStorage.getItem('email_pool_secret') || '';

function api(path, options = {}) {
  const secret = $('secret').value.trim();
  const joiner = path.includes('?') ? '&' : '?';
  return fetch(path + joiner + 'secret=' + encodeURIComponent(secret), options).then(async (res) => {
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
    return data;
  });
}

function fmtTime(value) {
  if (!value) return '-';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return value;
  return d.toLocaleString();
}

function renderList() {
  const box = $('list');
  if (!state.emails.length) {
    box.innerHTML = '<div class="empty">内存池现在是空的。发一封测试邮件试试。</div>';
    return;
  }
  box.innerHTML = state.emails.map((mail) =>
    '<div class="item ' + (state.selected === mail.id ? 'active' : '') + '" data-id="' + escapeHtml(mail.id) + '">' +
      '<div class="item-title">' + escapeHtml(mail.subject || '(无主题)') + '</div>' +
      '<div class="item-meta">' + escapeHtml(mail.from_addr || '-') + ' → ' + escapeHtml(mail.to_addr || '-') + '</div>' +
      '<div class="item-meta">' + fmtTime(mail.received_at) + ' · ' + mail.size + ' bytes' + (mail.verification_code ? ' · 验证码 ' + escapeHtml(mail.verification_code) : '') + '</div>' +
      '<div class="item-preview">' + escapeHtml(mail.preview || '') + '</div>' +
    '</div>'
  ).join('');
  box.querySelectorAll('.item').forEach((el) => el.addEventListener('click', () => loadOne(el.dataset.id)));
}

async function loadList() {
  try {
    const q = $('search').value.trim();
    const data = await api('/api/emails?limit=100' + (q ? '&q=' + encodeURIComponent(q) : ''));
    state.emails = data.emails || [];
    $('total').textContent = data.total ?? state.emails.length;
    $('received').textContent = data.stats?.received ?? 0;
    $('last').textContent = data.stats?.lastReceivedAt ? fmtTime(data.stats.lastReceivedAt).replace(/^.*?(\d{1,2}:\d{2}).*$/, '$1') : '-';
    renderList();
  } catch (error) {
    $('list').innerHTML = '<div class="empty">读取失败：' + escapeHtml(error.message) + '</div>';
  }
}

async function loadOne(id) {
  try {
    const data = await api('/api/emails/' + encodeURIComponent(id));
    const mail = data.email;
    state.selected = id;
    state.raw = mail.raw_content || '';
    state.text = mail.text_content || mail.preview || '';
    $('viewerTitle').textContent = mail.subject || '(无主题)';
    $('viewerMeta').innerHTML = [
      'From: ' + escapeHtml(mail.from_addr || '-'),
      'To: ' + escapeHtml(mail.to_addr || '-'),
      'Message-ID: ' + escapeHtml(mail.message_id || '-'),
      'Received: ' + escapeHtml(fmtTime(mail.received_at)),
    ].join('<br>');
    if (mail.verification_code) {
      $('codeValue').textContent = mail.verification_code;
      $('codeBox').style.display = 'block';
    } else {
      $('codeValue').textContent = '';
      $('codeBox').style.display = 'none';
    }
    renderViewer();
    renderList();
  } catch (error) {
    $('raw').textContent = '读取失败：' + error.message;
  }
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#039;' }[char]));
}

function renderViewer() {
  $('showText').classList.toggle('active', state.view === 'text');
  $('showRaw').classList.toggle('active', state.view === 'raw');
  $('raw').textContent = state.view === 'raw' ? state.raw : (state.text || state.raw || '');
}

$('showText').addEventListener('click', () => { state.view = 'text'; renderViewer(); });
$('showRaw').addEventListener('click', () => { state.view = 'raw'; renderViewer(); });

$('saveSecret').addEventListener('click', () => {
  localStorage.setItem('email_pool_secret', $('secret').value.trim());
  loadList();
});
$('refresh').addEventListener('click', loadList);
$('search').addEventListener('keydown', (event) => { if (event.key === 'Enter') loadList(); });
$('copyRaw').addEventListener('click', async () => {
  if (!state.raw) return;
  await navigator.clipboard.writeText(state.raw);
  $('copyRaw').textContent = '已复制';
  setTimeout(() => $('copyRaw').textContent = '复制 Raw', 1200);
});
$('clear').addEventListener('click', async () => {
  if (!confirm('清空当前 Worker 内存池里的所有邮件？')) return;
  await api('/api/emails', { method: 'DELETE' });
  state.selected = null; state.raw = '';
  state.text = '';
  $('raw').textContent = '';
  $('viewerTitle').textContent = '还没选邮件';
  $('viewerMeta').textContent = '原始邮件会完整显示在这里。';
  $('codeBox').style.display = 'none';
  $('codeValue').textContent = '';
  loadList();
});
loadList();
</script>
</body>
</html>`;
}

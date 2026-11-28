"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { promisify } = require("util");
const { RateLimiter } = require("./rate-limit");

const scrypt = promisify(crypto.scrypt);

const SESSION_COOKIE = "sid";
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 日
const VERIFY_EMAIL_TOKEN_TTL_MS = 24 * 60 * 60 * 1000; // 24 時間
const RESET_PASSWORD_TOKEN_TTL_MS = 60 * 60 * 1000; // 1 時間
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_TASK_LENGTH = 200;
const MAX_COMMENT_LENGTH = 2000;
const MAX_IMPORT_TASKS = 1000;
const MAX_BULK_DELETE_IDS = 1000;
/** タスクの状態。並びは画面の表示順と同じ（public/localBackend.js の TASK_STATUSES と同じ） */
const TASK_STATUSES = ["todo", "doing", "paused", "onhold", "done"];
const MIN_PASSWORD_LENGTH = 8;
const MAX_PASSWORD_LENGTH = 128;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const MINUTE = 60 * 1000;
/** ログイン・登録などの API（IP アドレスごとの回数制限の対象） */
const AUTH_PATHS = new Set([
  "/api/register",
  "/api/login",
  "/api/verify-email",
  "/api/verify-email/resend",
  "/api/password-reset/request",
  "/api/password-reset/confirm",
]);

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

class HttpError extends Error {
  /** @param {{ code?: string, retryAfterSeconds?: number }} [extra] */
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = extra.code;
    this.retryAfterSeconds = extra.retryAfterSeconds;
  }
}

const invalidRequest = () => new HttpError(400, "リクエストの形式が正しくありません");
const invalidLink = () => new HttpError(400, "リンクが無効か、有効期限が切れています。もう一度やり直してください");

async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(password, salt, 64);
  return `scrypt$${salt.toString("hex")}$${key.toString("hex")}`;
}

async function verifyPassword(password, stored) {
  const [, saltHex, keyHex] = stored.split("$");
  const expected = Buffer.from(keyHex, "hex");
  const actual = await scrypt(password, Buffer.from(saltHex, "hex"), expected.length);
  return crypto.timingSafeEqual(actual, expected);
}

/** 長さや先頭の一致具合から中身を推測されないよう、一定時間で文字列を比べる */
function timingSafeEqual(a, b) {
  const left = Buffer.from(String(a), "utf8");
  const right = Buffer.from(String(b), "utf8");
  // 長さが違うと crypto.timingSafeEqual が例外を投げるので、同じ長さに畳んでから比べる
  const leftHash = crypto.createHash("sha256").update(left).digest();
  const rightHash = crypto.createHash("sha256").update(right).digest();
  return crypto.timingSafeEqual(leftHash, rightHash);
}

function sha256(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function randomToken() {
  return crypto.randomBytes(32).toString("base64url");
}

function parseCookies(header = "") {
  const cookies = {};
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index === -1) continue;
    cookies[part.slice(0, index).trim()] = part.slice(index + 1).trim();
  }
  return cookies;
}

function sendJson(res, status, body) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(body));
}

function sendNoContent(res) {
  res.writeHead(204, { "Cache-Control": "no-store" });
  res.end();
}

function sendText(res, status, text) {
  res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8" });
  res.end(text);
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, "リクエストが大きすぎます");
    chunks.push(chunk);
  }
  if (size === 0) return {};
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (body && typeof body === "object" && !Array.isArray(body)) return body;
  } catch {
    // 下で 400 を返す
  }
  throw invalidRequest();
}

function parseEmail(value) {
  const email = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (!EMAIL_RE.test(email) || email.length > 254) {
    throw new HttpError(400, "メールアドレスの形式が正しくありません");
  }
  return email;
}

function parseCredentials(body) {
  const email = parseEmail(body.email);
  const password = typeof body.password === "string" ? body.password : "";
  if (!password || password.length > MAX_PASSWORD_LENGTH) {
    throw new HttpError(400, "パスワードを入力してください");
  }
  return { email, password };
}

/** 新しく設定するパスワードの長さを確認する */
function parseNewPassword(value) {
  const password = typeof value === "string" ? value : "";
  if (password.length < MIN_PASSWORD_LENGTH) {
    throw new HttpError(400, `パスワードは ${MIN_PASSWORD_LENGTH} 文字以上にしてください`);
  }
  if (password.length > MAX_PASSWORD_LENGTH) {
    throw new HttpError(400, `パスワードは ${MAX_PASSWORD_LENGTH} 文字以内にしてください`);
  }
  return password;
}

function parseToken(value) {
  if (typeof value !== "string" || !value || value.length > 100) throw invalidLink();
  return value;
}

function parseTaskText(value) {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) throw new HttpError(400, "タスクを入力してください");
  if (text.length > MAX_TASK_LENGTH) {
    throw new HttpError(400, `タスクは ${MAX_TASK_LENGTH} 文字以内で入力してください`);
  }
  return text;
}

function parseComment(value) {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") throw invalidRequest();
  if (value.length > MAX_COMMENT_LENGTH) {
    throw new HttpError(400, `コメントは ${MAX_COMMENT_LENGTH} 文字以内で入力してください`);
  }
  return value;
}

function parseStatus(value) {
  if (typeof value !== "string" || !TASK_STATUSES.includes(value)) {
    throw new HttpError(400, "状態の値が正しくありません", { code: "invalid_status" });
  }
  return value;
}

/**
 * 書き出した本文を読み込むときの状態。作業記録は持ち込まないので、
 * 進行中だったものは一時停止として入れる（計時中のまま入れても、いつ始めたのか分からない）。
 */
function importedStatus(item) {
  if (item.completed === true || item.status === "done") return "done";
  if (item.status === "onhold") return "onhold";
  if (item.status === "paused" || item.status === "doing") return "paused";
  return "todo";
}

function formatDuration(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(Math.floor(total / 3600))}:${pad(Math.floor((total % 3600) / 60))}:${pad(total % 60)}`;
}

/**
 * 「終了」を押したときのコメント追記。今回の作業時間を「N回目: HH:MM:SS」の行として足し、
 * 最後の行を「合計: HH:MM:SS」（終了済みの全回の合計）に置き換える。
 * public/localBackend.js の appendWorkTime と同じ処理。
 */
function appendWorkTime(comment, closedDurations) {
  const lines = comment.split("\n");
  while (lines.length && (lines[lines.length - 1] === "" || lines[lines.length - 1].startsWith("合計: "))) {
    lines.pop();
  }
  const last = closedDurations[closedDurations.length - 1];
  lines.push(`${closedDurations.length}回目: ${formatDuration(last)}`);
  lines.push(`合計: ${formatDuration(closedDurations.reduce((a, b) => a + b, 0))}`);
  return lines.join("\n");
}

/**
 * 期日は "YYYY-MM-DD" のみ受け付ける。未指定・空文字は「期日なし」。
 * 実在する日付かまで確かめる（2026-02-31 のような値を弾く）。
 */
function parseDueDate(value) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new HttpError(400, "期日は YYYY-MM-DD の形式で指定してください");
  }
  const [y, m, d] = value.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  if (
    date.getUTCFullYear() !== y ||
    date.getUTCMonth() !== m - 1 ||
    date.getUTCDate() !== d
  ) {
    throw new HttpError(400, "存在しない日付です");
  }
  return value;
}

/**
 * まとめて削除するタスクの id 一覧を受け取る。
 * 同じ id が2回来ても1回として扱う（画面の選択が重複しても結果を変えない）。
 */
function parseTaskIds(value) {
  if (!Array.isArray(value) || value.length === 0) throw invalidRequest();
  if (value.length > MAX_BULK_DELETE_IDS) {
    throw new HttpError(400, `一度に削除できるのは ${MAX_BULK_DELETE_IDS} 件までです`);
  }
  for (const id of value) {
    if (typeof id !== "string" || !id) throw invalidRequest();
  }
  return [...new Set(value)];
}

function toTask(row, sessions = []) {
  return {
    id: row.id,
    text: row.text,
    completed: Boolean(row.completed),
    // todo / doing / paused / onhold / done。completed は status === "done" と常に同じ
    status: row.status,
    createdAt: row.created_at,
    dueDate: row.due_date || null,
    comment: row.comment || "",
    // 作業記録（開始・終了のミリ秒）。進行中は endedAt が null
    sessions: sessions.map((s) => ({ startedAt: s.started_at, endedAt: s.ended_at })),
  };
}

function toPublicUser(row) {
  return {
    email: row.email,
    emailVerified: row.email_verified_at !== null,
    // 画面の出し分けに使う。実際の可否はサーバー側で毎回確かめる
    isAdmin: Boolean(row.is_admin),
  };
}

/**
 * HTTP リクエストハンドラーを作成する。
 * @param {{
 *   db: import("node:sqlite").DatabaseSync,
 *   publicDir: string,
 *   mailer: { send(message: { to: string, subject: string, text: string }): Promise<void> },
 *   appBaseUrl: string,
 *   secureCookies?: boolean,
 *   trustProxy?: boolean,
 *   clientIpHeader?: string,
 *   authRateLimitPerIp?: number,
 *   adminEmails?: string[],
 *   deletePassword?: string,
 * }} options
 */
function createApp({
  db,
  publicDir,
  mailer,
  appBaseUrl,
  secureCookies = false,
  trustProxy = false,
  clientIpHeader = "",
  authRateLimitPerIp = 60,
  adminEmails = [],
  deletePassword = "",
}) {
  const rootDir = path.resolve(publicDir);
  // 存在しないユーザーでもパスワード照合と同じ時間をかけ、登録有無を推測されにくくする
  const dummyHashPromise = hashPassword(randomToken());

  const limiters = {
    // 登録・ログインなど認証系 API へのリクエスト数（IP アドレスごと）
    authPerIp: new RateLimiter({ max: authRateLimitPerIp, windowMs: 15 * MINUTE }),
    // ログインの失敗回数（IP アドレス + メールアドレスごと）
    loginFailures: new RateLimiter({ max: 5, windowMs: 15 * MINUTE }),
    // 確認メール・再設定メールの送信回数（大量送信の防止）
    verifyEmails: new RateLimiter({ max: 3, windowMs: 60 * MINUTE }),
    resetEmails: new RateLimiter({ max: 3, windowMs: 60 * MINUTE }),
    // 削除パスワードの誤り回数（IP アドレス + ユーザーごと）。
    // 短い合言葉なので、総当たりされないようにここで止める。
    deleteFailures: new RateLimiter({ max: 5, windowMs: 15 * MINUTE }),
  };
  setInterval(() => Object.values(limiters).forEach((limiter) => limiter.prune()), MINUTE).unref();

  const stmts = {
    insertUser: db.prepare("INSERT INTO users (email, password_hash, created_at) VALUES (?, ?, ?)"),
    findUserById: db.prepare("SELECT id, email, email_verified_at, is_admin FROM users WHERE id = ?"),
    findUserByEmail: db.prepare(
      "SELECT id, email, password_hash, email_verified_at, is_admin FROM users WHERE email = ?"
    ),
    markEmailVerified: db.prepare(
      "UPDATE users SET email_verified_at = ? WHERE id = ? AND email_verified_at IS NULL"
    ),
    updatePassword: db.prepare("UPDATE users SET password_hash = ? WHERE id = ?"),
    setAdmin: db.prepare("UPDATE users SET is_admin = ? WHERE id = ? AND is_admin != ?"),
    firstUserId: db.prepare("SELECT MIN(id) AS id FROM users"),

    insertSession: db.prepare("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)"),
    findSessionUser: db.prepare(`
      SELECT users.id, users.email, users.email_verified_at, users.is_admin FROM sessions
      JOIN users ON users.id = sessions.user_id
      WHERE sessions.token_hash = ? AND sessions.expires_at > ?
    `),
    deleteSession: db.prepare("DELETE FROM sessions WHERE token_hash = ?"),
    deleteUserSessions: db.prepare("DELETE FROM sessions WHERE user_id = ?"),
    deleteExpiredSessions: db.prepare("DELETE FROM sessions WHERE expires_at <= ?"),

    insertEmailToken: db.prepare(
      "INSERT INTO email_tokens (token_hash, user_id, purpose, expires_at) VALUES (?, ?, ?, ?)"
    ),
    findEmailToken: db.prepare(`
      SELECT users.id, users.email FROM email_tokens
      JOIN users ON users.id = email_tokens.user_id
      WHERE email_tokens.token_hash = ? AND email_tokens.purpose = ? AND email_tokens.expires_at > ?
    `),
    deleteEmailTokens: db.prepare("DELETE FROM email_tokens WHERE user_id = ? AND purpose = ?"),
    deleteAllEmailTokens: db.prepare("DELETE FROM email_tokens WHERE user_id = ?"),
    deleteExpiredEmailTokens: db.prepare("DELETE FROM email_tokens WHERE expires_at <= ?"),

    listTasks: db.prepare(`
      SELECT id, text, completed, status, created_at, due_date, comment FROM tasks
      WHERE user_id = ? ORDER BY created_at DESC, rowid DESC
    `),
    findTask: db.prepare("SELECT id, text, completed, status, created_at, due_date, comment FROM tasks WHERE id = ? AND user_id = ?"),
    insertTask: db.prepare(
      "INSERT INTO tasks (id, user_id, text, completed, status, created_at, due_date) VALUES (?, ?, ?, ?, ?, ?, ?)"
    ),
    updateTaskText: db.prepare("UPDATE tasks SET text = ? WHERE id = ? AND user_id = ?"),
    // completed は status から決める（2つがずれないよう、必ず一緒に書く）
    updateTaskStatus: db.prepare(
      "UPDATE tasks SET status = ?, completed = (? = 'done') WHERE id = ? AND user_id = ?"
    ),
    updateTaskDueDate: db.prepare("UPDATE tasks SET due_date = ? WHERE id = ? AND user_id = ?"),
    updateTaskComment: db.prepare("UPDATE tasks SET comment = ? WHERE id = ? AND user_id = ?"),
    listSessions: db.prepare(`
      SELECT s.task_id, s.started_at, s.ended_at FROM task_sessions s
      JOIN tasks t ON t.id = s.task_id WHERE t.user_id = ? ORDER BY s.started_at, s.id
    `),
    listTaskSessions: db.prepare(
      "SELECT task_id, started_at, ended_at FROM task_sessions WHERE task_id = ? ORDER BY started_at, id"
    ),
    openTaskSession: db.prepare("SELECT id FROM task_sessions WHERE task_id = ? AND ended_at IS NULL"),
    insertTaskSession: db.prepare("INSERT INTO task_sessions (task_id, started_at) VALUES (?, ?)"),
    closeTaskSession: db.prepare("UPDATE task_sessions SET ended_at = ? WHERE task_id = ? AND ended_at IS NULL"),
    deleteTask: db.prepare("DELETE FROM tasks WHERE id = ? AND user_id = ? AND completed = 1"),
    deleteCompletedTasks: db.prepare("DELETE FROM tasks WHERE user_id = ? AND completed = 1"),
  };

  /** ADMIN_EMAILS に載っているか。"@example.com" 形式ならドメイン全体が対象 */
  function isAdminEmail(email) {
    const value = String(email).toLowerCase();
    return adminEmails.some((entry) =>
      entry.startsWith("@") ? value.endsWith(entry) : value === entry
    );
  }

  /** 最初に登録したユーザーの id（まだ誰もいなければ null） */
  function firstUserId() {
    const row = stmts.firstUserId.get();
    return row && row.id !== null ? Number(row.id) : null;
  }

  /** ADMIN_EMAILS に載っているユーザーを管理者にする（外れたら外す）。起動時とログイン・登録時に呼ぶ */
  function syncAdmin(user) {
    if (!user) return user;
    // ADMIN_EMAILS が未設定のときは触らない（最初に登録したユーザーが管理者のまま）
    if (adminEmails.length === 0) return user;
    // 設定されているときは、その一覧だけが管理者。ここで増減を反映する
    const shouldBeAdmin = isAdminEmail(user.email) ? 1 : 0;
    if (Boolean(user.is_admin) !== Boolean(shouldBeAdmin)) {
      stmts.setAdmin.run(shouldBeAdmin, user.id, shouldBeAdmin);
      return { ...user, is_admin: shouldBeAdmin };
    }
    return user;
  }

  function transaction(fn) {
    db.exec("BEGIN");
    try {
      const result = fn();
      db.exec("COMMIT");
      return result;
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  }

  function setSecurityHeaders(res) {
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'"
    );
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "same-origin");
    if (secureCookies) res.setHeader("Strict-Transport-Security", "max-age=31536000");
  }

  // ---- 回数制限 ----

  function clientIp(req) {
    if (clientIpHeader) {
      const value = req.headers[clientIpHeader];
      if (typeof value === "string" && value.trim()) return value.trim();
    }
    if (trustProxy) {
      // リバースプロキシが末尾に追加した値を使う（先頭側はクライアントが偽装できる）
      const forwarded = String(req.headers["x-forwarded-for"] || "")
        .split(",")
        .map((part) => part.trim())
        .filter(Boolean);
      if (forwarded.length > 0) return forwarded[forwarded.length - 1];
    }
    return req.socket.remoteAddress || "unknown";
  }

  /** 回数制限に達していたら 429 を返す */
  function enforceLimit(limiter, key) {
    const ms = limiter.retryAfterMs(key);
    if (ms > 0) {
      throw new HttpError(
        429,
        `試行回数が多すぎます。${Math.ceil(ms / MINUTE)} 分ほど待ってからもう一度お試しください`,
        { retryAfterSeconds: Math.ceil(ms / 1000) }
      );
    }
  }

  // ---- セッション ----

  function sessionCookie(value, maxAgeSeconds) {
    return [
      `${SESSION_COOKIE}=${value}`,
      "Path=/",
      "HttpOnly",
      "SameSite=Lax",
      `Max-Age=${maxAgeSeconds}`,
      secureCookies && "Secure",
    ]
      .filter(Boolean)
      .join("; ");
  }

  function sessionToken(req) {
    return parseCookies(req.headers.cookie)[SESSION_COOKIE] || null;
  }

  function currentUser(req) {
    const token = sessionToken(req);
    if (!token) return null;
    const user = stmts.findSessionUser.get(sha256(token), Date.now()) || null;
    return syncAdmin(user);
  }

  function startSession(req, res, userId) {
    // 以前のセッションは破棄する（セッション固定攻撃の対策）
    const previous = sessionToken(req);
    if (previous) stmts.deleteSession.run(sha256(previous));

    const now = Date.now();
    stmts.deleteExpiredSessions.run(now);
    const token = randomToken();
    stmts.insertSession.run(sha256(token), userId, now + SESSION_TTL_MS);
    res.setHeader("Set-Cookie", sessionCookie(token, SESSION_TTL_MS / 1000));
  }

  // ---- メール ----

  /** メール内リンク用のトークンを発行する（同じ用途の古いリンクは無効になる） */
  function issueEmailToken(userId, purpose, ttlMs) {
    const now = Date.now();
    stmts.deleteExpiredEmailTokens.run(now);
    stmts.deleteEmailTokens.run(userId, purpose);
    const token = randomToken();
    stmts.insertEmailToken.run(sha256(token), userId, purpose, now + ttlMs);
    return token;
  }

  /** メールを送る。送信の成否や所要時間から登録有無を推測されないよう、完了を待たずに応答する */
  function deliver(message) {
    mailer.send(message).catch((err) => console.error("Failed to send email:", err));
  }

  function sendVerificationEmail(user) {
    limiters.verifyEmails.hit(String(user.id));
    const token = issueEmailToken(user.id, "verify_email", VERIFY_EMAIL_TOKEN_TTL_MS);
    deliver({
      to: user.email,
      subject: "【タスク管理】メールアドレスの確認",
      text: [
        "タスク管理アプリへのご登録ありがとうございます。",
        "",
        "以下のリンクを開いて、メールアドレスの確認を完了してください（24 時間有効）。",
        `${appBaseUrl}/#verify=${token}`,
        "",
        "お心当たりがない場合は、このメールを破棄してください。",
      ].join("\n"),
    });
  }

  function sendPasswordResetEmail(user) {
    const token = issueEmailToken(user.id, "reset_password", RESET_PASSWORD_TOKEN_TTL_MS);
    deliver({
      to: user.email,
      subject: "【タスク管理】パスワードの再設定",
      text: [
        "パスワード再設定のリクエストを受け付けました。",
        "",
        "以下のリンクを開いて、新しいパスワードを設定してください（1 時間有効）。",
        `${appBaseUrl}/#reset=${token}`,
        "",
        "お心当たりがない場合は、このメールを破棄してください。パスワードは変更されません。",
      ].join("\n"),
    });
  }

  // ---- 認証 API ----

  async function register(req, res) {
    const body = await readJson(req);
    const { email } = parseCredentials(body);
    const password = parseNewPassword(body.password);
    const alreadyRegistered = new HttpError(409, "このメールアドレスは既に登録されています");
    if (stmts.findUserByEmail.get(email)) throw alreadyRegistered;

    const passwordHash = await hashPassword(password);
    let userId;
    try {
      userId = Number(stmts.insertUser.run(email, passwordHash, Date.now()).lastInsertRowid);
    } catch (err) {
      if (/UNIQUE/.test(String(err.message))) throw alreadyRegistered;
      throw err;
    }
    // ADMIN_EMAILS が無い環境では、最初に登録したユーザーを管理者にする。
    // そうしないと誰もタスクを削除できないアプリになってしまう。
    if (adminEmails.length === 0 && firstUserId() === userId) stmts.setAdmin.run(1, userId, 1);
    startSession(req, res, userId);
    const user = syncAdmin(stmts.findUserById.get(userId));
    sendVerificationEmail(user);
    sendJson(res, 201, { user: toPublicUser(user) });
  }

  async function login(req, res) {
    const { email, password } = parseCredentials(await readJson(req));
    const failureKey = `${clientIp(req)}|${email}`;
    enforceLimit(limiters.loginFailures, failureKey);

    const user = stmts.findUserByEmail.get(email);
    const valid = await verifyPassword(password, user ? user.password_hash : await dummyHashPromise);
    if (!user || !valid) {
      limiters.loginFailures.hit(failureKey);
      throw new HttpError(401, "メールアドレスまたはパスワードが違います");
    }
    limiters.loginFailures.reset(failureKey);
    startSession(req, res, user.id);
    sendJson(res, 200, { user: toPublicUser(syncAdmin(user)) });
  }

  function logout(req, res) {
    const token = sessionToken(req);
    if (token) stmts.deleteSession.run(sha256(token));
    res.setHeader("Set-Cookie", sessionCookie("", 0));
    sendNoContent(res);
  }

  async function verifyEmail(req, res) {
    const token = parseToken((await readJson(req)).token);
    const user = stmts.findEmailToken.get(sha256(token), "verify_email", Date.now());
    if (!user) throw invalidLink();
    transaction(() => {
      stmts.markEmailVerified.run(Date.now(), user.id);
      stmts.deleteEmailTokens.run(user.id, "verify_email");
    });
    sendJson(res, 200, { email: user.email });
  }

  function resendVerification(res, user) {
    if (user.email_verified_at !== null) throw new HttpError(400, "メールアドレスは確認済みです");
    enforceLimit(limiters.verifyEmails, String(user.id));
    sendVerificationEmail(user);
    sendNoContent(res);
  }

  async function requestPasswordReset(req, res) {
    const email = parseEmail((await readJson(req)).email);
    // 登録の有無にかかわらず同じ回数で制限し、同じ応答を返す（登録有無を推測されないようにする）
    enforceLimit(limiters.resetEmails, email);
    limiters.resetEmails.hit(email);
    const user = stmts.findUserByEmail.get(email);
    if (user) sendPasswordResetEmail(user);
    sendNoContent(res);
  }

  async function confirmPasswordReset(req, res) {
    const body = await readJson(req);
    const token = parseToken(body.token);
    const passwordHash = await hashPassword(parseNewPassword(body.password));

    const user = transaction(() => {
      const found = stmts.findEmailToken.get(sha256(token), "reset_password", Date.now());
      if (!found) return null;
      stmts.updatePassword.run(passwordHash, found.id);
      // メールのリンクを開けた = メールアドレスの持ち主なので、確認済みにする
      stmts.markEmailVerified.run(Date.now(), found.id);
      stmts.deleteAllEmailTokens.run(found.id);
      // 他の端末に残っているログインはすべて無効にする
      stmts.deleteUserSessions.run(found.id);
      return found;
    });
    if (!user) throw invalidLink();

    limiters.loginFailures.reset(`${clientIp(req)}|${user.email}`);
    startSession(req, res, user.id);
    sendJson(res, 200, { user: toPublicUser(stmts.findUserById.get(user.id)) });
  }

  // ---- タスク API ----

  async function createTask(req, res, user) {
    const body = await readJson(req);
    const text = parseTaskText(body.text);
    const dueDate = parseDueDate(body.dueDate);
    const id = crypto.randomUUID();
    stmts.insertTask.run(id, user.id, text, 0, "todo", Date.now(), dueDate);
    sendJson(res, 201, { task: findTaskDto(id, user.id) });
  }

  /** ブラウザの localStorage に残っていた以前のタスクをアカウントに取り込む */
  async function importTasks(req, res, user) {
    const { tasks } = await readJson(req);
    if (!Array.isArray(tasks)) throw invalidRequest();
    if (tasks.length > MAX_IMPORT_TASKS) {
      throw new HttpError(400, `一度に取り込めるのは ${MAX_IMPORT_TASKS} 件までです`);
    }

    const now = Date.now();
    transaction(() => {
      for (const item of tasks) {
        if (!item || typeof item.text !== "string" || !item.text.trim()) continue;
        const createdAt = Number(item.createdAt);
        // 取り込み元の期日が壊れていても、そのタスク自体は取り込む
        let dueDate = null;
        try {
          dueDate = parseDueDate(item.dueDate);
        } catch (err) {
          dueDate = null;
        }
        const status = importedStatus(item);
        stmts.insertTask.run(
          crypto.randomUUID(),
          user.id,
          item.text.trim().slice(0, MAX_TASK_LENGTH),
          status === "done" ? 1 : 0,
          status,
          Number.isFinite(createdAt) && createdAt > 0 && createdAt <= now ? createdAt : now,
          dueDate
        );
      }
    });
    sendJson(res, 200, { tasks: listTasks(user.id) });
  }

  function listTasks(userId) {
    const byTask = new Map();
    for (const s of stmts.listSessions.all(userId)) {
      if (!byTask.has(s.task_id)) byTask.set(s.task_id, []);
      byTask.get(s.task_id).push(s);
    }
    return stmts.listTasks.all(userId).map((row) => toTask(row, byTask.get(row.id)));
  }

  function findTaskDto(id, userId) {
    return toTask(stmts.findTask.get(id, userId), stmts.listTaskSessions.all(id));
  }

  /** 進行中の作業を終える。今回ぶんの作業時間と合計をコメントに書き足す */
  function closeSession(id, userId) {
    stmts.closeTaskSession.run(Date.now(), id);
    const durations = stmts.listTaskSessions
      .all(id)
      .filter((s) => s.ended_at !== null)
      .map((s) => s.ended_at - s.started_at);
    const current = stmts.findTask.get(id, userId).comment || "";
    stmts.updateTaskComment.run(appendWorkTime(current, durations), id, userId);
  }

  /**
   * 状態を target に移す。「進行中の記録があるのは doing のときだけ」を保つため、
   *   - doing 以外へ移すとき、計時中なら先に終了する（「終了」と同じくコメントも追記）
   *   - doing へ移すとき、計時していなければ開始する
   * 規則は docs/task-status.md。public/localBackend.js の moveStatus と同じ処理。
   */
  function moveStatus(id, userId, target) {
    const running = Boolean(stmts.openTaskSession.get(id));
    if (running && target !== "doing") closeSession(id, userId);
    if (!running && target === "doing") stmts.insertTaskSession.run(id, Date.now());
    stmts.updateTaskStatus.run(target, target, id, userId);
  }

  /**
   * タスクの内容・状態・期日・コメントを変える。
   * 書き換えは取り消せる操作なので、削除と違って管理者でなくてもよい（自分のタスクだけ）。
   */
  async function updateTask(req, res, user, id) {
    const body = await readJson(req);
    const hasText = Object.prototype.hasOwnProperty.call(body, "text");
    const hasCompleted = body.completed !== undefined;
    const hasStatus = body.status !== undefined;
    const hasDueDate = Object.prototype.hasOwnProperty.call(body, "dueDate");
    const hasComment = Object.prototype.hasOwnProperty.call(body, "comment");
    // timer: "start" で作業開始、"end" で作業終了。時刻はサーバーが記録する
    const hasTimer = body.timer !== undefined;
    // どれも来ていない更新は、何をしたいのか決まらないので受け付けない
    if (!hasText && !hasCompleted && !hasStatus && !hasDueDate && !hasComment && !hasTimer) throw invalidRequest();
    if (hasTimer && body.timer !== "start" && body.timer !== "end") throw invalidRequest();
    if (hasCompleted && typeof body.completed !== "boolean") throw invalidRequest();
    const status = hasStatus ? parseStatus(body.status) : null;
    // 状態と計時を一度に変えると、どちらを優先するのか決まらない
    if (hasStatus && hasTimer) throw invalidRequest();
    // 食い違う completed と status は受け付けない（どちらが正しいのか決まらない）
    if (hasStatus && hasCompleted && body.completed !== (status === "done")) throw invalidRequest();

    // 値を確かめ終えてから書く。途中で 400 になって半端に書き換わらないように
    const text = hasText ? parseTaskText(body.text) : null;
    const dueDate = hasDueDate ? parseDueDate(body.dueDate) : null;
    const comment = hasComment ? parseComment(body.comment) : null;

    const task = stmts.findTask.get(id, user.id);
    if (!task) throw new HttpError(404, "タスクが見つかりません");

    transaction(() => {
      if (hasText) stmts.updateTaskText.run(text, id, user.id);
      if (hasDueDate) stmts.updateTaskDueDate.run(dueDate, id, user.id);
      // コメントは状態の変更より先に書く。完了にしたときの作業時間の追記を、送られてきた本文に足すため
      if (hasComment) stmts.updateTaskComment.run(comment, id, user.id);

      if (hasTimer) {
        const running = Boolean(stmts.openTaskSession.get(id));
        if (body.timer === "start") {
          if (running) throw new HttpError(409, "すでに開始しています", { code: "already_started" });
          if (task.status === "onhold") {
            throw new HttpError(409, "保留中のタスクは開始できません", { code: "task_on_hold" });
          }
          if (task.status === "done") {
            throw new HttpError(409, "完了したタスクは開始できません", { code: "task_done" });
          }
          moveStatus(id, user.id, "doing");
        } else {
          if (!running) throw new HttpError(409, "開始していません", { code: "not_started" });
          // 終了すると一時停止。保留・完了のまま計時が残っていた古いデータは、状態をそのままにする
          closeSession(id, user.id);
          if (task.status === "doing") stmts.updateTaskStatus.run("paused", "paused", id, user.id);
        }
      }

      let target = status;
      if (!hasStatus && hasCompleted) {
        if (body.completed) target = "done";
        // 完了を外したら、作業したことがあれば一時停止、なければ未着手に戻す
        else if (task.status === "done") target = stmts.listTaskSessions.all(id).length > 0 ? "paused" : "todo";
      }
      if (target) moveStatus(id, user.id, target);
    });
    sendJson(res, 200, { task: findTaskDto(id, user.id) });
  }

  /**
   * タスクを削除してよいかを確かめる。3つとも満たさないと削除させない。
   *   1. 管理者であること
   *   2. （個別削除のとき）そのタスクが完了していること
   *   3. 削除用パスワードが合っていること
   * 画面側でもボタンを出し分けるが、判定はここが本番。API を直接叩かれても通らない。
   */
  function authorizeDelete(req, user, body) {
    if (!user.is_admin) {
      throw new HttpError(403, "タスクを削除できるのは管理者だけです", { code: "not_admin" });
    }
    // 短い合言葉なので、誤りが続いたらしばらく受け付けない
    const failureKey = `${clientIp(req)}|${user.id}`;
    enforceLimit(limiters.deleteFailures, failureKey);

    const given = typeof body?.password === "string" ? body.password : "";
    if (!timingSafeEqual(given, deletePassword)) {
      limiters.deleteFailures.hit(failureKey);
      throw new HttpError(403, "削除用パスワードが違います", { code: "bad_delete_password" });
    }
    limiters.deleteFailures.reset(failureKey);
  }

  async function deleteTask(req, res, user, id) {
    authorizeDelete(req, user, await readJson(req));

    const task = stmts.findTask.get(id, user.id);
    if (!task) throw new HttpError(404, "タスクが見つかりません");
    if (!task.completed) {
      throw new HttpError(409, "完了していないタスクは削除できません", { code: "task_not_completed" });
    }

    // SQL 側でも completed = 1 を条件にしてある（確認と削除の間に未完了へ戻された場合の保険）
    const { changes } = stmts.deleteTask.run(id, user.id);
    if (changes === 0) throw new HttpError(409, "完了していないタスクは削除できません", { code: "task_not_completed" });
    sendNoContent(res);
  }

  /**
   * 選んだタスクをまとめて削除する。1件ずつの削除と同じ条件で判定する。
   * 未完了が1つでも混ざっていたら、何も消さずに断る（一部だけ消えるほうが分かりにくい）。
   */
  async function deleteSelectedTasks(req, res, user) {
    const body = await readJson(req);
    authorizeDelete(req, user, body);
    const ids = parseTaskIds(body.ids);

    const deleted = transaction(() => {
      let count = 0;
      for (const id of ids) {
        const task = stmts.findTask.get(id, user.id);
        // 別の端末で既に消えていたものは飛ばす（結果は同じなので失敗にしない）
        if (!task) continue;
        if (!task.completed) {
          throw new HttpError(409, "完了していないタスクは削除できません", { code: "task_not_completed" });
        }
        count += stmts.deleteTask.run(id, user.id).changes;
      }
      return count;
    });
    sendJson(res, 200, { tasks: listTasks(user.id), deleted });
  }

  async function clearCompleted(req, res, user) {
    // まとめて消すほうも同じ扱いにしないと、1件ずつの制限を素通りできてしまう
    authorizeDelete(req, user, await readJson(req));
    stmts.deleteCompletedTasks.run(user.id);
    sendJson(res, 200, { tasks: listTasks(user.id) });
  }

  // ---- ルーティング ----

  async function handleApi(req, res, pathname) {
    const { method } = req;

    if (pathname === "/api/health" && method === "GET") {
      db.prepare("SELECT 1").get();
      return sendJson(res, 200, { ok: true });
    }

    // CSRF 対策: 変更系リクエストはカスタムヘッダー必須（クロスサイトからは CORS で送れない）
    if (method !== "GET" && method !== "HEAD" && req.headers["x-requested-with"] !== "fetch") {
      throw new HttpError(403, "不正なリクエストです");
    }

    if (AUTH_PATHS.has(pathname) && method === "POST") {
      const ip = clientIp(req);
      enforceLimit(limiters.authPerIp, ip);
      limiters.authPerIp.hit(ip);
    }

    if (method === "POST") {
      if (pathname === "/api/register") return register(req, res);
      if (pathname === "/api/login") return login(req, res);
      if (pathname === "/api/logout") return logout(req, res);
      if (pathname === "/api/verify-email") return verifyEmail(req, res);
      if (pathname === "/api/password-reset/request") return requestPasswordReset(req, res);
      if (pathname === "/api/password-reset/confirm") return confirmPasswordReset(req, res);
    }

    const user = currentUser(req);
    if (pathname === "/api/me" && method === "GET") {
      return sendJson(res, 200, { user: user ? toPublicUser(user) : null });
    }
    if (!user) throw new HttpError(401, "ログインしてください");

    if (pathname === "/api/verify-email/resend" && method === "POST") return resendVerification(res, user);

    if (user.email_verified_at === null) {
      throw new HttpError(403, "メールアドレスの確認が必要です", { code: "email_unverified" });
    }

    if (pathname === "/api/tasks") {
      if (method === "GET") return sendJson(res, 200, { tasks: listTasks(user.id) });
      if (method === "POST") return createTask(req, res, user);
    }
    if (pathname === "/api/tasks/import" && method === "POST") return importTasks(req, res, user);
    if (pathname === "/api/tasks/bulk-delete" && method === "POST") return deleteSelectedTasks(req, res, user);
    if (pathname === "/api/tasks/clear-completed" && method === "POST") return clearCompleted(req, res, user);

    const match = pathname.match(/^\/api\/tasks\/([^/]+)$/);
    if (match) {
      const id = decodeURIComponent(match[1]);
      if (method === "PATCH") return updateTask(req, res, user, id);
      if (method === "DELETE") return deleteTask(req, res, user, id);
    }

    throw new HttpError(404, "見つかりません");
  }

  function serveStatic(req, res, pathname) {
    let decoded;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      return sendText(res, 400, "Bad Request");
    }
    if (decoded.includes("\0")) return sendText(res, 400, "Bad Request");

    const filePath = path.resolve(rootDir, "." + (decoded === "/" ? "/index.html" : decoded));
    // public ディレクトリ外（DB ファイルやサーバーコード）へのアクセスを拒否する
    if (!filePath.startsWith(rootDir + path.sep)) return sendText(res, 403, "Forbidden");

    fs.readFile(filePath, (err, data) => {
      if (err) return sendText(res, 404, "Not Found");
      res.writeHead(200, {
        "Content-Type": MIME[path.extname(filePath)] || "application/octet-stream",
        "Cache-Control": "no-cache",
      });
      res.end(req.method === "HEAD" ? undefined : data);
    });
  }

  return async function handleRequest(req, res) {
    setSecurityHeaders(res);
    try {
      const { pathname } = new URL(req.url, "http://localhost");
      if (pathname.startsWith("/api/")) {
        await handleApi(req, res, pathname);
      } else if (req.method === "GET" || req.method === "HEAD") {
        serveStatic(req, res, pathname);
      } else {
        sendText(res, 405, "Method Not Allowed");
      }
    } catch (err) {
      const known = err instanceof HttpError;
      if (!known) console.error(err);
      if (res.headersSent) return res.end();
      if (known && err.retryAfterSeconds) res.setHeader("Retry-After", String(err.retryAfterSeconds));
      sendJson(res, known ? err.status : 500, {
        error: known ? err.message : "サーバーでエラーが発生しました",
        ...(known && err.code ? { code: err.code } : {}),
      });
    }
  };
}

module.exports = { createApp };

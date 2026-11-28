/**
 * サーバーを使わない版（GitHub Pages 用）の「API」。
 *
 * server/app.js と同じ method + URL + 本文を受け取り、同じ形の応答を返す。
 * そうすることで、画面まわりのコード（script.js）は2つのモードで共通にできる。
 * 失敗時は status と code を持つ Error を投げる。これも server/app.js に合わせてある。
 *
 * 保存先は localStorage の "taskManagerApp.tasks"。
 * 以前 GitHub Pages で配信していた版と同じキー・同じ形なので、
 * すでに端末に入っているタスクはそのまま引き継がれる（dueDate は後から足した任意項目）。
 */
(() => {
  "use strict";

  const STORAGE_KEY = "taskManagerApp.tasks";
  const DELETE_STATE_KEY = "taskManagerApp.deleteState";
  const MAX_TASK_LENGTH = 200;
  const MAX_COMMENT_LENGTH = 2000;
  // サーバー版の MAX_IMPORT_TASKS と同じ
  const MAX_IMPORT_TASKS = 1000;
  // サーバー版の MAX_BULK_DELETE_IDS と同じ
  const MAX_BULK_DELETE_IDS = 1000;
  // サーバー版の TASK_STATUSES と同じ
  const TASK_STATUSES = ["todo", "doing", "paused", "onhold", "done"];

  // サーバー版の DELETE_PASSWORD にあたるもの。
  // 静的配信では値を隠せない（このファイルを読めば分かる）。
  // 「うっかり消さないための合言葉」であって、秘密ではない。
  const DELETE_PASSWORD = "123456";

  // 合言葉を続けて間違えたらしばらく受け付けない。サーバー版と同じ回数・時間にしてある
  const MAX_DELETE_FAILURES = 5;
  const DELETE_LOCK_MS = 15 * 60 * 1000;

  function fail(status, message, code) {
    throw Object.assign(new Error(message), { status, code });
  }

  // ---- 保存 ----

  function readTasks() {
    let raw = null;
    try {
      raw = localStorage.getItem(STORAGE_KEY);
    } catch {
      // プライベートモードなどで localStorage が使えない
      return [];
    }
    if (!raw) return [];
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return [];
    }
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((t) => t && typeof t.id === "string" && typeof t.text === "string").map(normalize);
  }

  /**
   * 状態を持たない古いデータの状態を推し量る。サーバー版のマイグレーション 7 と同じ規則:
   * 完了済み → done / 進行中の記録あり → doing / 記録あり → paused / それ以外 → todo
   */
  function inferStatus(completed, sessions) {
    if (completed) return "done";
    if (sessions.some((s) => s.endedAt === null)) return "doing";
    if (sessions.length > 0) return "paused";
    return "todo";
  }

  /** 古い版が書いた項目にも dueDate・createdAt・status を補う */
  function normalize(task) {
    const completed = task.completed === true;
    const sessions = normalizeSessions(task.sessions);
    // 状態が無い・壊れている・completed と食い違う（古い版で完了を切り替えた）ときは推し量り直す
    const status =
      TASK_STATUSES.includes(task.status) && (task.status === "done") === completed
        ? task.status
        : inferStatus(completed, sessions);
    return {
      id: task.id,
      text: task.text,
      completed,
      status,
      createdAt: Number.isFinite(task.createdAt) ? task.createdAt : 0,
      dueDate: isValidDueDate(task.dueDate) ? task.dueDate : null,
      comment: typeof task.comment === "string" ? task.comment : "",
      sessions,
    };
  }

  /** 書き出した本文を読み込むときの状態。server/app.js の importedStatus と同じ */
  function importedStatus(item) {
    if (item.completed === true || item.status === "done") return "done";
    if (item.status === "onhold") return "onhold";
    if (item.status === "paused" || item.status === "doing") return "paused";
    return "todo";
  }

  /** 進行中の作業を終え、コメントに作業時間を書き足す。server/app.js の closeSession と同じ */
  function closeSession(task) {
    const open = task.sessions.find((s) => s.endedAt === null);
    if (!open) return;
    open.endedAt = Date.now();
    const durations = task.sessions.filter((s) => s.endedAt !== null).map((s) => s.endedAt - s.startedAt);
    task.comment = appendWorkTime(task.comment, durations);
  }

  /** 状態を target に移す。server/app.js の moveStatus と同じ（doing のときだけ計時中にする） */
  function moveStatus(task, target) {
    const running = task.sessions.some((s) => s.endedAt === null);
    if (running && target !== "doing") closeSession(task);
    if (!running && target === "doing") task.sessions.push({ startedAt: Date.now(), endedAt: null });
    task.status = target;
    task.completed = target === "done";
  }

  /** 作業記録。壊れた行は捨てる（進行中は endedAt が null） */
  function normalizeSessions(value) {
    if (!Array.isArray(value)) return [];
    return value
      .filter((s) => s && Number.isFinite(s.startedAt) && (s.endedAt === null || Number.isFinite(s.endedAt)))
      .map((s) => ({ startedAt: s.startedAt, endedAt: s.endedAt }));
  }

  function writeTasks(tasks) {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(tasks));
    } catch {
      fail(507, "端末の保存領域がいっぱいで保存できません");
    }
  }

  /** 一覧はサーバー版と同じ並び（新しいものが上） */
  function sorted(tasks) {
    return [...tasks].sort((a, b) => b.createdAt - a.createdAt);
  }

  function makeId() {
    return `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
  }

  // ---- 入力の確かめ（server/app.js の parseTaskText / parseDueDate と同じ条件） ----

  function parseTaskText(value) {
    const text = typeof value === "string" ? value.trim() : "";
    if (!text) fail(400, "タスクを入力してください");
    if (text.length > MAX_TASK_LENGTH) fail(400, `タスクは ${MAX_TASK_LENGTH} 文字以内で入力してください`);
    return text;
  }

  function isValidDueDate(value) {
    if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const [y, m, d] = value.split("-").map(Number);
    const date = new Date(Date.UTC(y, m - 1, d));
    return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
  }

  function parseComment(value) {
    if (value === undefined || value === null) return "";
    if (typeof value !== "string") fail(400, "リクエストの形式が正しくありません");
    if (value.length > MAX_COMMENT_LENGTH) fail(400, `コメントは ${MAX_COMMENT_LENGTH} 文字以内で入力してください`);
    return value;
  }

  function formatDuration(ms) {
    const total = Math.max(0, Math.floor(ms / 1000));
    const pad = (n) => String(n).padStart(2, "0");
    return `${pad(Math.floor(total / 3600))}:${pad(Math.floor((total % 3600) / 60))}:${pad(total % 60)}`;
  }

  /** 終了時のコメント追記。server/app.js の appendWorkTime と同じ処理 */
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

  function parseDueDate(value) {
    if (value === undefined || value === null || value === "") return null;
    if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
      fail(400, "期日は YYYY-MM-DD の形式で指定してください");
    }
    if (!isValidDueDate(value)) fail(400, "存在しない日付です");
    return value;
  }

  /** まとめて削除する id 一覧。server/app.js の parseTaskIds と同じ条件 */
  function parseTaskIds(value) {
    if (!Array.isArray(value) || value.length === 0) fail(400, "リクエストの形式が正しくありません");
    if (value.length > MAX_BULK_DELETE_IDS) {
      fail(400, `一度に削除できるのは ${MAX_BULK_DELETE_IDS} 件までです`);
    }
    for (const id of value) {
      if (typeof id !== "string" || !id) fail(400, "リクエストの形式が正しくありません");
    }
    return [...new Set(value)];
  }

  // ---- 削除の可否 ----

  function readDeleteState() {
    try {
      const parsed = JSON.parse(localStorage.getItem(DELETE_STATE_KEY) || "{}");
      return {
        failures: Number.isFinite(parsed.failures) ? parsed.failures : 0,
        lockedUntil: Number.isFinite(parsed.lockedUntil) ? parsed.lockedUntil : 0,
      };
    } catch {
      return { failures: 0, lockedUntil: 0 };
    }
  }

  function writeDeleteState(state) {
    try {
      localStorage.setItem(DELETE_STATE_KEY, JSON.stringify(state));
    } catch {
      // 記録できなくても削除の判定自体は続ける
    }
  }

  /**
   * 合言葉を確かめる。
   *
   * サーバー版の1つ目の条件「管理者であること」は、アカウントが無いこの版では
   * 判定しようがない。この版では「合言葉を知っている人＝消してよい人」として扱う。
   * 端末に入っているデータなので、本当に守りたいものはサーバー版を使うこと。
   */
  function authorizeDelete(body) {
    const state = readDeleteState();
    if (state.lockedUntil > Date.now()) {
      const minutes = Math.ceil((state.lockedUntil - Date.now()) / 60000);
      fail(429, `間違いが続いたため、あと約${minutes}分は削除できません`, "too_many_requests");
    }

    const given = typeof body?.password === "string" ? body.password : "";
    if (given !== DELETE_PASSWORD) {
      const failures = state.failures + 1;
      writeDeleteState({
        failures: failures >= MAX_DELETE_FAILURES ? 0 : failures,
        lockedUntil: failures >= MAX_DELETE_FAILURES ? Date.now() + DELETE_LOCK_MS : 0,
      });
      fail(403, "削除用パスワードが違います", "bad_delete_password");
    }
    writeDeleteState({ failures: 0, lockedUntil: 0 });
  }

  // ---- 振り分け ----

  const TASK_ID_PATTERN = /^\/api\/tasks\/(.+)$/;

  function request(method, url, body) {
    const path = url.split("?")[0];

    if (path === "/api/me" && method === "GET") {
      // ログインが無いので、常に「この端末の利用者」として扱う
      return { user: { email: "この端末", emailVerified: true, isAdmin: true } };
    }

    if (path === "/api/tasks/import" && method === "POST") {
      // サーバー版の importTasks と同じ扱い。既存は消さず、読み込んだぶんを足す。
      // 壊れた期日は捨ててタスク自体は取り込む
      const incoming = Array.isArray(body?.tasks) ? body.tasks : null;
      if (!incoming) fail(400, "リクエストの形式が正しくありません");
      if (incoming.length > MAX_IMPORT_TASKS) {
        fail(400, `一度に取り込めるのは ${MAX_IMPORT_TASKS} 件までです`);
      }

      const now = Date.now();
      const tasks = readTasks();
      for (const item of incoming) {
        if (!item || typeof item.text !== "string" || !item.text.trim()) continue;
        const createdAt = Number(item.createdAt);
        const status = importedStatus(item);
        tasks.push({
          id: makeId(),
          text: item.text.trim().slice(0, MAX_TASK_LENGTH),
          completed: status === "done",
          status,
          createdAt: Number.isFinite(createdAt) && createdAt > 0 && createdAt <= now ? createdAt : now,
          dueDate: isValidDueDate(item.dueDate) ? item.dueDate : null,
          comment: "",
          sessions: [],
        });
      }
      writeTasks(tasks);
      return { tasks: sorted(tasks) };
    }

    if (path === "/api/tasks/bulk-delete" && method === "POST") {
      // サーバー版の deleteSelectedTasks と同じ。未完了が混ざっていたら何も消さない
      authorizeDelete(body);
      const ids = parseTaskIds(body?.ids);
      const target = new Set(ids);
      const tasks = readTasks();
      for (const task of tasks) {
        if (target.has(task.id) && !task.completed) {
          fail(409, "完了していないタスクは削除できません", "task_not_completed");
        }
      }
      const remaining = tasks.filter((t) => !target.has(t.id));
      writeTasks(remaining);
      return { tasks: sorted(remaining), deleted: tasks.length - remaining.length };
    }

    if (path === "/api/tasks/clear-completed" && method === "POST") {
      authorizeDelete(body);
      const remaining = readTasks().filter((t) => !t.completed);
      writeTasks(remaining);
      return { tasks: sorted(remaining) };
    }

    if (path === "/api/tasks") {
      if (method === "GET") return { tasks: sorted(readTasks()) };
      if (method === "POST") {
        const text = parseTaskText(body?.text);
        const dueDate = parseDueDate(body?.dueDate);
        const task = { id: makeId(), text, completed: false, status: "todo", createdAt: Date.now(), dueDate, comment: "", sessions: [] };
        const tasks = readTasks();
        tasks.push(task);
        writeTasks(tasks);
        return { task };
      }
      fail(405, "この操作には対応していません");
    }

    const matched = TASK_ID_PATTERN.exec(path);
    if (matched) {
      const id = decodeURIComponent(matched[1]);
      const tasks = readTasks();
      const index = tasks.findIndex((t) => t.id === id);

      if (method === "PATCH") {
        // 確かめる順番と結果は server/app.js の updateTask と同じ
        const has = (key) => body && Object.prototype.hasOwnProperty.call(body, key);
        const hasText = has("text");
        const hasCompleted = body && body.completed !== undefined;
        const hasStatus = body && body.status !== undefined;
        const hasDueDate = has("dueDate");
        const hasComment = has("comment");
        const hasTimer = body && body.timer !== undefined;
        const invalid = "リクエストの形式が正しくありません";
        if (!hasText && !hasCompleted && !hasStatus && !hasDueDate && !hasComment && !hasTimer) {
          fail(400, "変更する内容がありません");
        }
        if (hasTimer && body.timer !== "start" && body.timer !== "end") fail(400, invalid);
        if (hasCompleted && typeof body.completed !== "boolean") fail(400, invalid);
        if (hasStatus && !TASK_STATUSES.includes(body.status)) fail(400, "状態の値が正しくありません", "invalid_status");
        if (hasStatus && hasTimer) fail(400, invalid);
        if (hasStatus && hasCompleted && body.completed !== (body.status === "done")) fail(400, invalid);

        const text = hasText ? parseTaskText(body.text) : null;
        const dueDate = hasDueDate ? parseDueDate(body.dueDate) : null;
        const comment = hasComment ? parseComment(body.comment) : null;
        if (index === -1) fail(404, "タスクが見つかりません");

        // 途中で失敗しても半端に書き換わらないよう、写しを直してから保存する
        const task = { ...tasks[index], sessions: tasks[index].sessions.map((s) => ({ ...s })) };
        const before = task.status;
        if (hasText) task.text = text;
        if (hasDueDate) task.dueDate = dueDate;
        if (hasComment) task.comment = comment;

        if (hasTimer) {
          const open = task.sessions.find((s) => s.endedAt === null);
          if (body.timer === "start") {
            if (open) fail(409, "すでに開始しています", "already_started");
            if (before === "onhold") fail(409, "保留中のタスクは開始できません", "task_on_hold");
            if (before === "done") fail(409, "完了したタスクは開始できません", "task_done");
            moveStatus(task, "doing");
          } else {
            if (!open) fail(409, "開始していません", "not_started");
            closeSession(task);
            if (before === "doing") moveStatus(task, "paused");
          }
        }

        let target = hasStatus ? body.status : null;
        if (!hasStatus && hasCompleted) {
          if (body.completed) target = "done";
          else if (before === "done") target = task.sessions.length > 0 ? "paused" : "todo";
        }
        if (target) moveStatus(task, target);

        tasks[index] = task;
        writeTasks(tasks);
        return { task };
      }

      if (method === "DELETE") {
        // 合言葉を先に確かめる。どのタスクがあるかを当てさせないため、順番はサーバー版と同じ
        authorizeDelete(body);
        if (index === -1) fail(404, "タスクが見つかりません");
        if (!tasks[index].completed) {
          fail(409, "完了していないタスクは削除できません", "task_not_completed");
        }
        tasks.splice(index, 1);
        writeTasks(tasks);
        return null;
      }
    }

    fail(404, "この操作には対応していません");
  }

  window.TaskAppLocalBackend = {
    // script.js の api() と同じく Promise を返す
    request: (method, url, body) => Promise.resolve().then(() => request(method, url, body)),
    STORAGE_KEY,
  };
})();

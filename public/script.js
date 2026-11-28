(() => {
  "use strict";

  /**
   * 動作モード（mode.js が決める）。
   *   "server" … server/ の API を使う。ログインあり、端末をまたいで同じデータ
   *   "local"  … localBackend.js が localStorage を読み書きする。ログインなし、端末ごと
   * GitHub Pages のような静的配信ではサーバーを動かせないので "local" を使う。
   */
  const LOCAL_MODE = window.TASK_APP_MODE === "local";

  /** 以前のバージョンがタスクを保存していた localStorage のキー（初回ログイン時にアカウントへ取り込む） */
  const LEGACY_STORAGE_KEY = "taskManagerApp.tasks";
  const REQUEST_TIMEOUT_MS = 15000;

  const $ = (id) => document.getElementById(id);

  const views = {
    loading: $("loading"),
    auth: $("auth-view"),
    forgot: $("forgot-view"),
    reset: $("reset-view"),
    verify: $("verify-view"),
    task: $("task-view"),
  };
  const notice = $("notice");

  const authTabs = document.querySelectorAll("[data-mode]");
  const authForm = $("auth-form");
  const authEmail = $("auth-email");
  const authPassword = $("auth-password");
  const authHint = $("auth-hint");
  const authError = $("auth-error");
  const authSubmit = $("auth-submit");

  const forgotForm = $("forgot-form");
  const forgotEmail = $("forgot-email");
  const forgotError = $("forgot-error");
  const forgotSubmit = $("forgot-submit");

  const resetForm = $("reset-form");
  const resetPassword = $("reset-password");
  const resetError = $("reset-error");
  const resetSubmit = $("reset-submit");

  const verifyEmail = $("verify-email");
  const verifyError = $("verify-error");
  const verifyResend = $("verify-resend");

  const userEmail = $("user-email");
  const userBar = document.querySelector(".user-bar");
  const localNote = $("local-note");
  const form = $("task-form");
  const input = $("task-input");
  const dueInput = $("task-due");
  const taskError = $("task-error");
  const list = $("task-list");
  const emptyState = $("empty-state");
  const countLabel = $("task-count");
  const historyDialog = $("history-dialog");
  const historyDate = $("history-date");
  const historyTotal = $("history-total");
  const historyList = $("history-list");
  const historyEmpty = $("history-empty");
  const clearCompletedBtn = $("clear-completed");
  const selectModeBtn = $("select-mode");
  const selectionBar = $("selection-bar");
  const selectionCount = $("selection-count");
  const selectVisibleBtn = $("select-visible");
  const selectionClearBtn = $("selection-clear");
  const deleteSelectedBtn = $("delete-selected");
  const editDialog = $("edit-dialog");
  const editForm = $("edit-form");
  const editText = $("edit-text");
  const editDue = $("edit-due");
  const editComment = $("edit-comment");
  const editStatus = $("edit-status");
  const editError = $("edit-error");
  const editSave = $("edit-save");
  const editCancel = $("edit-cancel");
  const exportBtn = $("export-tasks");
  const importBtn = $("import-tasks");
  const exportDialog = $("export-dialog");
  const exportText = $("export-text");
  const exportNote = $("export-note");
  const exportCopyBtn = $("export-copy");
  const exportDownloadBtn = $("export-download");
  const exportCloseBtn = $("export-close");
  const importDialog = $("import-dialog");
  const importFile = $("import-file");
  const importText = $("import-text");
  const importError = $("import-error");
  const importConfirmBtn = $("import-confirm");
  const importCancelBtn = $("import-cancel");
  const deleteHint = $("delete-hint");
  const deleteDialog = $("delete-dialog");
  const deleteForm = $("delete-form");
  const deleteTarget = $("delete-target");
  const deletePassword = $("delete-password");
  const deleteError = $("delete-error");
  const deleteConfirm = $("delete-confirm");
  const deleteCancel = $("delete-cancel");
  const filterButtons = document.querySelectorAll("[data-filter]");
  const dueFilterSelect = $("due-filter");
  const sortOrderSelect = $("sort-order");
  const viewResetBtn = $("view-reset");
  const statusFilterSelect = $("status-filter");

  /** タスクの状態と画面での呼び名。並びは絞り込み・編集のメニューと同じ */
  const STATUS_LABELS = {
    todo: "未着手",
    doing: "進行中",
    paused: "一時停止",
    onhold: "保留",
    done: "完了",
  };

  /** @type {{id: string, text: string, completed: boolean, status: string, createdAt: number}[]} */
  let tasks = [];
  let currentFilter = "all";
  /** 期日での絞り込み（all / overdue / today / week / none）とその中の並び順（created / due） */
  let currentDue = "all";
  let currentSort = "created";
  /** 状態での絞り込み（all か STATUS_LABELS のキー） */
  let currentStatus = "all";
  let authMode = "login";
  let signedIn = false;
  /** 管理者だけがタスクを削除できる。実際の可否はサーバーが毎回判定する */
  let isAdmin = false;
  /** 削除ダイアログで「はい」が押されたときに実行する処理 */
  let pendingDelete = null;
  /** まとめて削除するための選択モード（削除できる管理者だけが使える） */
  let selectMode = false;
  /** 選択中のタスクの id。未完了に戻された・消えたものは render が取り除く */
  const selectedIds = new Set();
  /** 編集ダイアログで開いているタスクの id */
  let editingId = null;
  /** メールのリンクから受け取ったパスワード再設定用トークン */
  let resetToken = null;

  // 同じブラウザの別タブへ変更を通知する
  const channel = "BroadcastChannel" in window ? new BroadcastChannel("taskManagerApp") : null;

  function notifyOtherTabs(type) {
    if (channel) channel.postMessage(type);
  }

  // ---- API ----

  async function api(method, url, body) {
    // サーバーを使わない版では、同じ呼び出しを localStorage 側で処理する
    if (LOCAL_MODE) return window.TaskAppLocalBackend.request(method, url, body);

    const headers = { "X-Requested-With": "fetch" };
    if (body !== undefined) headers["Content-Type"] = "application/json";

    let res;
    try {
      res = await fetch(url, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        credentials: "same-origin",
        // 応答が返らないまま画面が止まらないよう、一定時間で打ち切る
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      throw Object.assign(new Error("サーバーに接続できません。通信環境を確認してください"), { status: 0 });
    }

    const data = res.status === 204 ? null : await res.json().catch(() => null);
    if (!res.ok) {
      const message = (data && data.error) || "通信に失敗しました";
      throw Object.assign(new Error(message), { status: res.status, code: data && data.code });
    }
    return data;
  }

  // ---- 画面切り替え ----

  function showMessage(el, message) {
    el.textContent = message || "";
    el.hidden = !message;
  }

  /** 画面を切り替える。画面上部のお知らせは切り替えのたびに差し替える */
  function showView(name, { message = "", kind = "success" } = {}) {
    for (const [key, el] of Object.entries(views)) el.hidden = key !== name;
    notice.dataset.kind = kind;
    showMessage(notice, message);
  }

  function showAuth(options) {
    signedIn = false;
    isAdmin = false;
    closeDeleteDialog();
    closeEditDialog();
    setSelectMode(false);
    tasks = [];
    list.innerHTML = "";
    showMessage(authError, "");
    showView("auth", options);
  }

  function showVerify(user, options) {
    signedIn = false;
    verifyEmail.textContent = user.email;
    showMessage(verifyError, "");
    showView("verify", options);
  }

  async function showTasks(user, options) {
    signedIn = true;
    isAdmin = user.isAdmin === true;
    // 管理者以外には削除の導線そのものを見せない（サーバー側でも弾いている）
    clearCompletedBtn.hidden = !isAdmin;
    // まとめて削除も削除なので、管理者以外には導線を出さない
    selectModeBtn.hidden = !isAdmin;
    setSelectMode(false);
    deleteHint.hidden = !isAdmin;
    userEmail.textContent = user.email;
    // ログインが無い版では、アカウント関係の導線を出さない
    userBar.hidden = LOCAL_MODE;
    localNote.hidden = !LOCAL_MODE;
    // 「管理者だけ」はアカウントのある版だけの話。静的版で言うと事実と違う
    deleteHint.textContent = LOCAL_MODE
      ? "完了したタスクのみ、合言葉を入力すると削除できます。"
      : "タスクを削除できるのは管理者だけです。完了したタスクのみ、合言葉を入力すると削除できます。";
    showMessage(taskError, "");
    await run(async () => {
      // 引き継ぎに失敗しても、サーバー上のタスクは表示する（localStorage 側は残るので次回再試行される）
      const importFailed = await importLegacyTasks().then(
        () => false,
        (err) => {
          if (err.status === 401 || err.status === 403) throw err;
          return true;
        }
      );
      await refreshTasks();
      if (importFailed) {
        showMessage(taskError, "以前のタスクの引き継ぎに失敗しました。再読み込みすると再試行します");
      }
    });
    if (!signedIn) return;
    showView("task", options);
  }

  /** タスク画面での操作を実行し、失敗したらメッセージを表示する */
  async function run(action) {
    showMessage(taskError, "");
    try {
      await action();
    } catch (err) {
      if (err.status === 401) {
        showAuth({ message: "ログインの有効期限が切れました。もう一度ログインしてください", kind: "error" });
      } else if (err.code === "email_unverified") {
        await init();
      } else {
        showMessage(taskError, err.message);
      }
    }
  }

  /** フォーム送信中はボタンを無効にし、失敗したらフォーム内にメッセージを表示する */
  async function submitForm(button, errorEl, action) {
    showMessage(errorEl, "");
    button.disabled = true;
    try {
      await action();
    } catch (err) {
      showMessage(errorEl, err.message);
    } finally {
      button.disabled = false;
    }
  }

  /** ログイン状態を確認して、適切な画面を表示する */
  async function init(options) {
    try {
      const { user } = await api("GET", "/api/me");
      if (!user) showAuth(options);
      else if (!user.emailVerified) showVerify(user, options);
      else await showTasks(user, options);
    } catch (err) {
      showView("loading");
      showMessage(views.loading, err.message);
    }
  }

  /** URL の # 以降に付いたメールのリンク（確認・再設定）を処理してから画面を表示する */
  async function start() {
    // メールの確認・再設定リンクはサーバー版だけの仕組み
    if (LOCAL_MODE) return init();

    const params = new URLSearchParams(location.hash.slice(1));
    const verifyToken = params.get("verify");
    const passwordResetToken = params.get("reset");
    if (verifyToken !== null || passwordResetToken !== null) {
      // トークンを履歴やブックマークに残さない
      history.replaceState(null, "", location.pathname + location.search);
    }

    if (passwordResetToken) {
      resetToken = passwordResetToken;
      resetPassword.value = "";
      showMessage(resetError, "");
      showView("reset");
      return;
    }

    if (verifyToken) {
      try {
        await api("POST", "/api/verify-email", { token: verifyToken });
        notifyOtherTabs("auth");
        await init({ message: "メールアドレスを確認しました" });
      } catch (err) {
        await init({ message: err.message, kind: "error" });
      }
      return;
    }

    await init();
  }

  // ---- ログイン / 新規登録 ----

  function setAuthMode(mode) {
    authMode = mode;
    authTabs.forEach((btn) => btn.classList.toggle("active", btn.dataset.mode === mode));
    const isRegister = mode === "register";
    authSubmit.textContent = isRegister ? "登録する" : "ログイン";
    authPassword.autocomplete = isRegister ? "new-password" : "current-password";
    if (isRegister) authPassword.minLength = 8;
    else authPassword.removeAttribute("minlength");
    authHint.hidden = !isRegister;
    showMessage(authError, "");
  }

  authTabs.forEach((btn) => btn.addEventListener("click", () => setAuthMode(btn.dataset.mode)));

  authForm.addEventListener("submit", (e) => {
    e.preventDefault();
    submitForm(authSubmit, authError, async () => {
      const { user } = await api("POST", authMode === "register" ? "/api/register" : "/api/login", {
        email: authEmail.value,
        password: authPassword.value,
      });
      authPassword.value = "";
      notifyOtherTabs("auth");
      if (user.emailVerified) await showTasks(user);
      else showVerify(user);
    });
  });

  document.querySelectorAll("[data-logout]").forEach((btn) =>
    btn.addEventListener("click", async () => {
      try {
        await api("POST", "/api/logout");
      } catch {
        // 通信に失敗しても画面上はログアウトする
      }
      notifyOtherTabs("auth");
      showAuth();
    })
  );

  document.querySelectorAll("[data-back-to-login]").forEach((btn) =>
    btn.addEventListener("click", () => {
      resetToken = null;
      init();
    })
  );

  // ---- メールアドレスの確認 ----

  verifyResend.addEventListener("click", () =>
    submitForm(verifyResend, verifyError, async () => {
      try {
        await api("POST", "/api/verify-email/resend");
      } catch (err) {
        if (err.status === 401) return showAuth();
        throw err;
      }
      showView("verify", { message: "確認メールを再送しました" });
    })
  );

  // ---- パスワード再設定 ----

  $("forgot-link").addEventListener("click", () => {
    forgotEmail.value = authEmail.value;
    showMessage(forgotError, "");
    showView("forgot");
  });

  forgotForm.addEventListener("submit", (e) => {
    e.preventDefault();
    submitForm(forgotSubmit, forgotError, async () => {
      await api("POST", "/api/password-reset/request", { email: forgotEmail.value });
      showAuth({
        message:
          "入力したメールアドレスが登録されていれば、パスワード再設定用のメールを送信しました。届かない場合は迷惑メールフォルダも確認してください",
      });
    });
  });

  resetForm.addEventListener("submit", (e) => {
    e.preventDefault();
    submitForm(resetSubmit, resetError, async () => {
      const { user } = await api("POST", "/api/password-reset/confirm", {
        token: resetToken,
        password: resetPassword.value,
      });
      resetToken = null;
      resetPassword.value = "";
      notifyOtherTabs("auth");
      await showTasks(user, { message: "パスワードを変更しました" });
    });
  });

  // ---- タスク ----

  /** 以前のバージョンで localStorage に保存したタスクを、ログイン中のアカウントに移す */
  async function importLegacyTasks() {
    // サーバーを使わない版では、この localStorage のキーそのものが保存先。
    // 取り込んで消す相手がいない（消すとタスクが全部なくなる）
    if (LOCAL_MODE) return;

    let legacy;
    try {
      legacy = JSON.parse(localStorage.getItem(LEGACY_STORAGE_KEY) || "null");
    } catch {
      return; // 読めないデータは消さずに残しておく
    }
    if (!Array.isArray(legacy)) return;
    if (legacy.length > 0) await api("POST", "/api/tasks/import", { tasks: legacy });
    try {
      localStorage.removeItem(LEGACY_STORAGE_KEY);
    } catch {
      // localStorage が使えない環境では何もしない
    }
  }

  async function refreshTasks() {
    const data = await api("GET", "/api/tasks");
    tasks = data.tasks;
    render();
  }

  /** タスクを変更した後、画面と別タブを最新にする */
  function afterChange() {
    render();
    notifyOtherTabs("tasks");
  }

  async function addTask(text, dueDate) {
    const data = await api("POST", "/api/tasks", { text, dueDate: dueDate || null });
    tasks.unshift(data.task);
    afterChange();
  }

  async function toggleTask(id) {
    const task = tasks.find((t) => t.id === id);
    if (!task) return;
    try {
      const data = await api("PATCH", `/api/tasks/${encodeURIComponent(id)}`, { completed: !task.completed });
      tasks = tasks.map((t) => (t.id === id ? data.task : t));
      afterChange();
    } catch (err) {
      // 別の端末で削除済みなら最新の一覧を取り直す
      if (err.status === 404) return refreshTasks();
      throw err;
    }
  }

  /** 作業の開始（"start"）か終了（"end"）を記録する。時刻は記録した側（サーバー／この端末）が決める */
  async function setTimer(id, action) {
    try {
      const data = await api("PATCH", `/api/tasks/${encodeURIComponent(id)}`, { timer: action });
      tasks = tasks.map((t) => (t.id === id ? data.task : t));
      afterChange();
    } catch (err) {
      // 別の端末で先に押された・削除済みのときは、最新の状態に合わせ直す
      if (err.status === 404 || err.status === 409) return refreshTasks();
      throw err;
    }
  }

  // ---- 学習履歴 ----

  function runningSession(task) {
    return (task.sessions || []).find((s) => s.endedAt === null) || null;
  }

  function pad2(n) {
    return String(n).padStart(2, "0");
  }

  function dateKeyOf(ms) {
    const d = new Date(ms);
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  }

  function timeOf(ms) {
    const d = new Date(ms);
    return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }

  function durationLabel(ms) {
    const minutes = Math.floor(ms / 60000);
    const h = Math.floor(minutes / 60);
    return h > 0 ? `${h}時間${minutes % 60}分` : `${minutes}分`;
  }

  /** 指定の日（端末の時刻で判定）に開始した作業を、開始が早い順に返す */
  function sessionsOnDay(key) {
    const rows = [];
    for (const task of tasks) {
      for (const s of task.sessions || []) {
        if (dateKeyOf(s.startedAt) === key) rows.push({ text: task.text, ...s });
      }
    }
    return rows.sort((a, b) => a.startedAt - b.startedAt);
  }

  function renderHistory() {
    const key = historyDate.value || todayKey();
    const rows = sessionsOnDay(key);
    historyList.innerHTML = "";
    let total = 0;
    for (const row of rows) {
      const li = document.createElement("li");
      li.className = "history-item";
      const name = document.createElement("span");
      name.className = "history-text";
      name.textContent = row.text;
      const time = document.createElement("span");
      time.className = "history-time";
      if (row.endedAt === null) {
        time.textContent = `${timeOf(row.startedAt)} 〜 進行中`;
      } else {
        total += row.endedAt - row.startedAt;
        time.textContent = `${timeOf(row.startedAt)} 〜 ${timeOf(row.endedAt)}（${durationLabel(row.endedAt - row.startedAt)}）`;
      }
      li.append(name, time);
      historyList.appendChild(li);
    }
    historyEmpty.hidden = rows.length !== 0;
    historyTotal.textContent = rows.length > 0 ? `合計 ${durationLabel(total)}（終了したぶん）` : "";
  }

  async function deleteTask(id, password) {
    try {
      await api("DELETE", `/api/tasks/${encodeURIComponent(id)}`, { password });
    } catch (err) {
      // 既に消えている場合だけは成功扱いにする。権限・未完了・合言葉の誤りは呼び出し元に返す
      if (err.status !== 404) throw err;
    }
    tasks = tasks.filter((t) => t.id !== id);
    afterChange();
  }

  async function clearCompleted(password) {
    const data = await api("POST", "/api/tasks/clear-completed", { password });
    tasks = data.tasks;
    afterChange();
  }

  // ---- 編集 ----

  function openEdit(task) {
    editingId = task.id;
    editText.value = task.text;
    editDue.value = task.dueDate || "";
    editComment.value = task.comment || "";
    editStatus.value = task.status;
    // 開いたときの状態を覚えておき、変えたときだけ送る（変えていないのに計時を止めたりしない）
    editStatus.dataset.initial = task.status;
    showMessage(editError, "");
    editDialog.showModal();
  }

  function closeEditDialog() {
    editingId = null;
    if (editDialog.open) editDialog.close();
  }

  async function saveEdit(id, text, dueDate, comment, status) {
    try {
      const body = { text, dueDate: dueDate || null, comment };
      if (status) body.status = status;
      const data = await api("PATCH", `/api/tasks/${encodeURIComponent(id)}`, body);
      tasks = tasks.map((t) => (t.id === id ? data.task : t));
      afterChange();
    } catch (err) {
      // 別の端末で削除済みなら、書き戻す先が無いので一覧を取り直す
      if (err.status === 404) {
        await refreshTasks();
        throw new Error("このタスクは見つかりません。一覧を最新にしました");
      }
      throw err;
    }
  }

  editForm.addEventListener("submit", (e) => {
    e.preventDefault();
    const id = editingId;
    if (!id) return closeEditDialog();
    submitForm(editSave, editError, async () => {
      const status = editStatus.value !== editStatus.dataset.initial ? editStatus.value : null;
      await saveEdit(id, editText.value.trim(), editDue.value, editComment.value, status);
      closeEditDialog();
    });
  });

  editCancel.addEventListener("click", closeEditDialog);
  editDialog.addEventListener("close", () => {
    editingId = null;
  });

  // ---- まとめて削除 ----

  /** 選択モードを切り替える。切り替えるたびに選択は空にする（消す相手を持ち越さない） */
  function setSelectMode(on) {
    selectMode = on && isAdmin;
    selectedIds.clear();
    selectModeBtn.textContent = selectMode ? "選択をやめる" : "選択";
    selectModeBtn.classList.toggle("active", selectMode);
    render();
  }

  function toggleSelected(id) {
    if (selectedIds.has(id)) selectedIds.delete(id);
    else selectedIds.add(id);
    render();
  }

  function updateSelectionBar() {
    selectionBar.hidden = !selectMode;
    const count = selectedIds.size;
    selectionCount.textContent = `${count} 件を選択中`;
    deleteSelectedBtn.disabled = count === 0;
    deleteSelectedBtn.textContent = count === 0 ? "選択したぶんを削除" : `選択した ${count} 件を削除`;
  }

  async function deleteSelected(ids, password) {
    const data = await api("POST", "/api/tasks/bulk-delete", { ids, password });
    tasks = data.tasks;
    // 消し終わったら選ぶものが無いので、選択モードからも抜ける（render もここで走る）
    setSelectMode(false);
    notifyOtherTabs("tasks");
  }

  selectModeBtn.addEventListener("click", () => {
    showMessage(taskError, "");
    setSelectMode(!selectMode);
  });

  // 「すべて」ではなく表示中のぶんだけ選ぶ。絞り込み中に見えていないものまで消えると分からない
  selectVisibleBtn.addEventListener("click", () => {
    for (const task of getFilteredTasks()) {
      if (task.completed) selectedIds.add(task.id);
    }
    render();
  });

  selectionClearBtn.addEventListener("click", () => {
    selectedIds.clear();
    render();
  });

  deleteSelectedBtn.addEventListener("click", () => {
    const ids = [...selectedIds];
    if (ids.length === 0) return;
    showMessage(taskError, "");
    confirmDelete(`選択した ${ids.length} 件を削除します。`, (password) => deleteSelected(ids, password));
  });

  // ---- 削除の確認ダイアログ ----

  /**
   * 合言葉を聞いてから削除する。
   * @param {string} message 何を消すのかの説明
   * @param {(password: string) => Promise<void>} action
   */
  // ---- 書き出し / 読み込み ----

  /** 書き出す形。version を持たせて、後で形を変えたときに見分けられるようにする */
  const EXPORT_FORMAT = "task-manager-app";
  const EXPORT_VERSION = 1;
  /** サーバー側の MAX_IMPORT_TASKS と同じ。読み込む前に画面側でも弾く */
  const MAX_IMPORT_TASKS = 1000;

  function buildExport() {
    return JSON.stringify(
      {
        format: EXPORT_FORMAT,
        version: EXPORT_VERSION,
        exportedAt: new Date().toISOString(),
        tasks: tasks.map((t) => ({
          text: t.text,
          completed: t.completed,
          status: t.status,
          createdAt: t.createdAt,
          dueDate: t.dueDate || null,
        })),
      },
      null,
      2
    );
  }

  function openExport() {
    exportText.value = buildExport();
    showMessage(exportNote, "");
    exportDialog.showModal();
    // showModal() が textarea に焦点を当てると末尾が見えるので、先頭に戻す
    exportText.scrollTop = 0;
  }

  function downloadExport() {
    const stamp = todayKey();
    const blob = new Blob([exportText.value], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `tasks-${stamp}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    // すぐ解放すると保存前に切れる環境があるため、少し待ってから開放する
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }

  async function copyExport() {
    try {
      await navigator.clipboard.writeText(exportText.value);
      exportNote.dataset.kind = "success";
      showMessage(exportNote, "コピーしました");
    } catch {
      // 権限が無い環境では選択だけしておき、利用者が自分でコピーする
      exportText.select();
      exportNote.dataset.kind = "error";
      showMessage(exportNote, "コピーできませんでした。選択してあるので手動でコピーしてください");
    }
  }

  /**
   * 読み込む本文を解釈する。書き出した形のほか、タスクの配列だけでも受ける
   * （古い版が localStorage に持っていた形がそれなので、手で移したい人のため）。
   */
  function parseImport(raw) {
    const text = raw.trim();
    if (!text) throw new Error("読み込む内容がありません");
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      throw new Error("ファイルの形式が正しくありません");
    }
    const list = Array.isArray(data) ? data : data && data.tasks;
    if (!Array.isArray(list)) throw new Error("タスクが見つかりません");
    const usable = list.filter((t) => t && typeof t.text === "string" && t.text.trim());
    if (usable.length === 0) throw new Error("取り込めるタスクがありません");
    if (usable.length > MAX_IMPORT_TASKS) {
      throw new Error(`一度に読み込めるのは ${MAX_IMPORT_TASKS} 件までです`);
    }
    return usable;
  }

  function openImport() {
    importFile.value = "";
    importText.value = "";
    showMessage(importError, "");
    importDialog.showModal();
  }

  async function runImport() {
    showMessage(importError, "");
    let raw = importText.value;
    if (importFile.files && importFile.files[0]) raw = await importFile.files[0].text();

    let list;
    try {
      list = parseImport(raw);
    } catch (err) {
      showMessage(importError, err.message);
      return;
    }

    importConfirmBtn.disabled = true;
    try {
      const data = await api("POST", "/api/tasks/import", { tasks: list });
      tasks = data.tasks;
      importDialog.close();
      afterChange();
      showMessage(taskError, "");
    } catch (err) {
      showMessage(importError, err.message);
    } finally {
      importConfirmBtn.disabled = false;
    }
  }

  exportBtn.addEventListener("click", openExport);
  exportCopyBtn.addEventListener("click", copyExport);
  exportDownloadBtn.addEventListener("click", downloadExport);
  exportCloseBtn.addEventListener("click", () => exportDialog.close());
  importBtn.addEventListener("click", openImport);
  importCancelBtn.addEventListener("click", () => importDialog.close());
  importConfirmBtn.addEventListener("click", runImport);

  function confirmDelete(message, action) {
    pendingDelete = action;
    deleteTarget.textContent = message;
    deletePassword.value = "";
    showMessage(deleteError, "");
    deleteDialog.showModal();
    deletePassword.focus();
  }

  function closeDeleteDialog() {
    pendingDelete = null;
    deletePassword.value = "";
    if (deleteDialog.open) deleteDialog.close();
  }

  /** きょうの日付を "YYYY-MM-DD" で返す（UTCではなく端末のローカル日付） */
  function todayKey() {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

  /** 期日の見出し。きょう・あすは日付より言葉のほうが早く読める */
  function dueLabel(dueDate) {
    const today = todayKey();
    if (dueDate === today) return "きょうまで";
    const tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate() + 1);
    const pad = (n) => String(n).padStart(2, "0");
    const tKey = `${tomorrow.getFullYear()}-${pad(tomorrow.getMonth() + 1)}-${pad(tomorrow.getDate())}`;
    if (dueDate === tKey) return "あすまで";
    const [y, m, d] = dueDate.split("-");
    return `${Number(m)}/${Number(d)} まで`;
  }

  /** 表示条件はこの端末に覚えておく。サーバーには送らない（見え方だけの話なので） */
  const VIEW_KEY = "taskManagerApp.view";

  function loadViewState() {
    try {
      const raw = localStorage.getItem(VIEW_KEY);
      if (!raw) return;
      const saved = JSON.parse(raw);
      if (DUE_FILTERS[saved.due]) currentDue = saved.due;
      if (saved.sort === "created" || saved.sort === "due") currentSort = saved.sort;
    } catch {
      // 壊れていたら既定のまま使う
    }
  }

  function saveViewState() {
    try {
      localStorage.setItem(VIEW_KEY, JSON.stringify({ due: currentDue, sort: currentSort }));
    } catch {
      // 保存できなくても表示は動く
    }
  }

  /** きょうから n 日後の YYYY-MM-DD */
  function dayKey(offset) {
    const d = new Date();
    d.setDate(d.getDate() + offset);
    const pad = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

  /**
   * 期日での絞り込み。「期限切れ」だけは完了済みを外す
   * （終わったタスクを期限切れとして数えても意味がないため）。
   */
  const DUE_FILTERS = {
    all: () => true,
    overdue: (t) => !!t.dueDate && !t.completed && t.dueDate < todayKey(),
    today: (t) => !!t.dueDate && t.dueDate <= todayKey(),
    week: (t) => !!t.dueDate && t.dueDate <= dayKey(6),
    none: (t) => !t.dueDate,
  };

  /** 期日順は「近いものが上、期日なしは最後」。同じ日なら追加順のまま */
  function byDueDate(a, b) {
    if (a.dueDate === b.dueDate) return 0;
    if (!a.dueDate) return 1;
    if (!b.dueDate) return -1;
    return a.dueDate < b.dueDate ? -1 : 1;
  }

  function getFilteredTasks() {
    let list = tasks;
    if (currentFilter === "active") list = list.filter((t) => !t.completed);
    else if (currentFilter === "completed") list = list.filter((t) => t.completed);
    if (currentStatus !== "all") list = list.filter((t) => t.status === currentStatus);
    const dueMatch = DUE_FILTERS[currentDue] || DUE_FILTERS.all;
    if (currentDue !== "all") list = list.filter(dueMatch);
    // 並べ替えるときだけ写す。元の配列（＝追加順）は崩さない
    if (currentSort === "due") list = [...list].sort(byDueDate);
    return list;
  }

  function overdueCount() {
    return tasks.filter(DUE_FILTERS.overdue).length;
  }

  function render() {
    // 消された・未完了に戻されたタスクは選択から外す（消せない相手を数えないため）
    if (selectedIds.size > 0) {
      const deletable = new Set(tasks.filter((t) => t.completed).map((t) => t.id));
      for (const id of [...selectedIds]) {
        if (!deletable.has(id)) selectedIds.delete(id);
      }
    }

    const filtered = getFilteredTasks();
    list.innerHTML = "";

    filtered.forEach((task) => {
      const li = document.createElement("li");
      li.className = "task-item" + (task.completed ? " completed" : "");
      li.dataset.id = task.id;

      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.className = "task-checkbox";
      checkbox.checked = task.completed;
      checkbox.setAttribute("aria-label", "完了にする");
      checkbox.addEventListener("change", () => run(() => toggleTask(task.id)));

      const span = document.createElement("span");
      span.className = "task-text";
      span.textContent = task.text;
      span.addEventListener("click", () => {
        // 選択モードのあいだは、うっかり完了状態を変えないよう選択の切り替えにする
        if (!selectMode) return run(() => toggleTask(task.id));
        if (task.completed) toggleSelected(task.id);
      });

      const badge = document.createElement("span");
      badge.className = `task-status status-${task.status}`;
      badge.textContent = STATUS_LABELS[task.status] || task.status;

      li.appendChild(checkbox);
      li.appendChild(badge);
      li.appendChild(span);

      if (task.dueDate) {
        const due = document.createElement("span");
        due.className = "task-due";
        // 未完了で期日を過ぎたものだけ目立たせる。完了済みを赤くしても意味が無い
        if (!task.completed && task.dueDate < todayKey()) {
          due.classList.add("overdue");
          due.title = "期日を過ぎています";
        } else if (!task.completed && task.dueDate === todayKey()) {
          due.classList.add("today");
        }
        due.textContent = dueLabel(task.dueDate);
        li.appendChild(due);
      }

      const running = runningSession(task);
      if (running) {
        const since = document.createElement("span");
        since.className = "task-running";
        since.textContent = `${timeOf(running.startedAt)} から進行中`;
        li.appendChild(since);
      }

      // 保留・完了のあいだは開始させない。ただし古いデータで計時が残っていれば終了はできるようにする
      if (!selectMode && (running || (task.status !== "onhold" && task.status !== "done"))) {
        const timerBtn = document.createElement("button");
        timerBtn.type = "button";
        timerBtn.className = "task-timer" + (running ? " running" : "");
        timerBtn.textContent = running ? "終了" : "開始";
        timerBtn.title = running ? "終了時間を記録する" : "開始時間を記録する";
        timerBtn.addEventListener("click", () => run(() => setTimer(task.id, running ? "end" : "start")));
        li.appendChild(timerBtn);
      }

      if (selectMode) {
        // 選択できるのは完了済みだけ。未完了は押せないチェックを置いて理由を出す
        const select = document.createElement("input");
        select.type = "checkbox";
        select.className = "task-select";
        select.checked = selectedIds.has(task.id);
        select.setAttribute("aria-label", "削除するタスクに選ぶ");
        if (task.completed) {
          select.addEventListener("change", () => toggleSelected(task.id));
        } else {
          select.disabled = true;
          select.title = "完了していないタスクは削除できません";
        }
        if (selectedIds.has(task.id)) li.classList.add("selected");
        li.appendChild(select);
      } else {
        // 編集は書き戻せる操作なので、削除と違って管理者でなくても使える
        const editBtn = document.createElement("button");
        editBtn.type = "button";
        editBtn.className = "task-edit";
        // 記号（✎）は環境によってクリップのような字形になるので、文字で書く
        editBtn.textContent = "編集";
        editBtn.title = "内容と期日を変える";
        editBtn.addEventListener("click", () => openEdit(task));
        li.appendChild(editBtn);

        // 削除は「管理者」かつ「完了済み」のときだけ。未完了のあいだはボタンを押せなくして
        // 理由を出す（消えていると、なぜ消せないのか分からないため）
        if (isAdmin) {
          const deleteBtn = document.createElement("button");
          deleteBtn.type = "button";
          deleteBtn.className = "task-delete";
          deleteBtn.textContent = "✕";
          deleteBtn.setAttribute("aria-label", "削除");
          if (!task.completed) {
            deleteBtn.disabled = true;
            deleteBtn.title = "完了していないタスクは削除できません";
          } else {
            deleteBtn.addEventListener("click", () =>
              confirmDelete(`「${task.text}」を削除します。`, (password) => deleteTask(task.id, password))
            );
          }
          li.appendChild(deleteBtn);
        }
      }

      list.appendChild(li);
    });

    emptyState.hidden = filtered.length !== 0;
    // 絞り込みで消えているのか、そもそも無いのかが分かるようにする
    const narrowed = currentFilter !== "all" || currentDue !== "all" || currentStatus !== "all";
    emptyState.textContent = narrowed && tasks.length > 0 ? "この条件に合うタスクはありません" : "タスクはまだありません";

    const activeCount = tasks.filter((t) => !t.completed).length;
    const overdue = overdueCount();
    countLabel.textContent =
      `${tasks.length} 件のタスク（未完了 ${activeCount} 件）` + (overdue > 0 ? ` · 期限切れ ${overdue} 件` : "");
    viewResetBtn.hidden = !narrowed;
    updateStatusCounts();
    updateSelectionBar();
  }

  /** 状態の絞り込みメニューに、状態ごとの件数を出す */
  function updateStatusCounts() {
    for (const option of statusFilterSelect.options) {
      const key = option.value;
      const count = key === "all" ? tasks.length : tasks.filter((t) => t.status === key).length;
      option.textContent = `${key === "all" ? "すべて" : STATUS_LABELS[key]}（${count}）`;
    }
  }

  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const text = input.value.trim();
    if (!text) return;
    const dueDate = dueInput.value;
    input.value = "";
    dueInput.value = "";
    input.focus();
    run(async () => {
      try {
        await addTask(text, dueDate);
      } catch (err) {
        // 失敗したら入力内容を戻す（期日も一緒に戻さないと入れ直しになる）
        if (!input.value) {
          input.value = text;
          dueInput.value = dueDate;
        }
        throw err;
      }
    });
  });

  clearCompletedBtn.addEventListener("click", () => {
    const done = tasks.filter((t) => t.completed).length;
    if (done === 0) return showMessage(taskError, "完了済みのタスクがありません");
    showMessage(taskError, "");
    confirmDelete(`完了済みの ${done} 件をまとめて削除します。`, (password) => clearCompleted(password));
  });

  deleteForm.addEventListener("submit", (e) => {
    e.preventDefault();
    const action = pendingDelete;
    const password = deletePassword.value;
    if (!action) return closeDeleteDialog();
    submitForm(deleteConfirm, deleteError, async () => {
      await action(password);
      closeDeleteDialog();
    });
  });

  deleteCancel.addEventListener("click", closeDeleteDialog);
  // Esc で閉じたときも、入力した合言葉を残さない
  deleteDialog.addEventListener("close", () => {
    pendingDelete = null;
    deletePassword.value = "";
  });

  filterButtons.forEach((btn) => {
    btn.addEventListener("click", () => {
      filterButtons.forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      currentFilter = btn.dataset.filter;
      render();
    });
  });

  statusFilterSelect.addEventListener("change", () => {
    currentStatus = STATUS_LABELS[statusFilterSelect.value] ? statusFilterSelect.value : "all";
    render();
  });

  dueFilterSelect.addEventListener("change", () => {
    currentDue = DUE_FILTERS[dueFilterSelect.value] ? dueFilterSelect.value : "all";
    saveViewState();
    render();
  });

  sortOrderSelect.addEventListener("change", () => {
    currentSort = sortOrderSelect.value === "due" ? "due" : "created";
    saveViewState();
    render();
  });

  viewResetBtn.addEventListener("click", () => {
    currentFilter = "all";
    currentDue = "all";
    currentStatus = "all";
    statusFilterSelect.value = "all";
    filterButtons.forEach((b) => b.classList.toggle("active", b.dataset.filter === "all"));
    dueFilterSelect.value = "all";
    saveViewState();
    render();
  });

  $("open-history").addEventListener("click", () => {
    historyDate.value = todayKey();
    renderHistory();
    historyDialog.showModal();
  });
  historyDate.addEventListener("change", renderHistory);
  $("history-close").addEventListener("click", () => historyDialog.close());

  loadViewState();
  dueFilterSelect.value = currentDue;
  sortOrderSelect.value = currentSort;

  // ---- 他のタブ・端末との同期 ----

  if (channel) {
    channel.addEventListener("message", (e) => {
      // パスワード再設定の入力中は画面を切り替えない
      if (e.data === "auth" && views.reset.hidden && views.forgot.hidden) init();
      else if (e.data === "tasks" && signedIn) run(refreshTasks);
    });
  }

  // 画面に戻ってきたとき、別の端末での変更やメールアドレスの確認を取り込む
  function refreshOnReturn() {
    if (document.visibilityState !== "visible") return;
    if (signedIn) run(refreshTasks);
    else if (!views.verify.hidden) init();
  }
  window.addEventListener("focus", refreshOnReturn);
  document.addEventListener("visibilitychange", refreshOnReturn);
  window.addEventListener("hashchange", start);

  start();
})();

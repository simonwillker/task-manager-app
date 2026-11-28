// @ts-check
const fs = require("fs");
const path = require("path");
const { test, expect } = require("@playwright/test");
const { RateLimiter } = require("../server/rate-limit");

const PASSWORD = "password123";
const API_HEADERS = { "X-Requested-With": "fetch" };
/** playwright.config.js の MAIL_OUTBOX_DIR と同じ場所 */
const MAIL_OUTBOX_DIR = path.join(__dirname, "..", "test-results", "mail-outbox");

const DELETE_PASSWORD = "123456";

/** テストごとに重複しないメールアドレスを作る */
function uniqueEmail() {
  return `user-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@example.com`;
}

/**
 * 管理者になるメールアドレス。playwright.config.js の ADMIN_EMAILS が
 * "@admins.test" を管理者として扱う設定になっている。
 */
function uniqueAdminEmail() {
  return `admin-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@admins.test`;
}

/** テスト用サーバーが指定アドレス宛に送ったメールを、送信順に返す */
function readMails(to, subject) {
  let files;
  try {
    files = fs.readdirSync(MAIL_OUTBOX_DIR).sort();
  } catch {
    return [];
  }
  return files
    .map((file) => {
      try {
        return JSON.parse(fs.readFileSync(path.join(MAIL_OUTBOX_DIR, file), "utf8"));
      } catch {
        return null; // 書き込み途中のファイルは次の確認で読む
      }
    })
    .filter((mail) => mail && mail.to === to && mail.subject.includes(subject));
}

/** 指定アドレス宛のメールが count 通届くまで待ち、最後のメールに書かれたリンクを返す */
async function waitForMailLink(to, subject, count = 1) {
  let link = "";
  await expect
    .poll(
      () => {
        const mails = readMails(to, subject);
        if (mails.length < count) return "";
        link = mails[mails.length - 1].text.match(/https?:\/\/\S+/)[0];
        return link;
      },
      { message: `${to} 宛の「${subject}」メールが ${count} 通届く` }
    )
    .toBeTruthy();
  return link;
}

/** 画面から新規登録し、メールアドレスの確認待ち画面が表示されるまで待つ */
async function registerUnverified(page, email = uniqueEmail(), password = PASSWORD) {
  await page.goto("/");
  await page.click('[data-mode="register"]');
  await page.fill("#auth-email", email);
  await page.fill("#auth-password", password);
  await page.click("#auth-submit");
  await expect(page.locator("#verify-view")).toBeVisible();
  return { email, password };
}

/** 画面から新規登録し、確認メールのリンクを開いてタスク画面が表示されるまで待つ */
async function register(page, email = uniqueEmail(), password = PASSWORD) {
  await registerUnverified(page, email, password);
  await page.goto(await waitForMailLink(email, "メールアドレスの確認"));
  await expect(page.locator("#task-view")).toBeVisible();
  return { email, password };
}

/** API で新規登録する（メールアドレスは未確認のまま） */
async function registerViaApi(request, email = uniqueEmail(), password = PASSWORD) {
  const res = await request.post("/api/register", { headers: API_HEADERS, data: { email, password } });
  expect(res.status()).toBe(201);
  return { email, password };
}

/** API で新規登録し、確認メールのリンクも API 経由で消化して使える状態にする */
async function registerVerifiedViaApi(request, email = uniqueEmail(), password = PASSWORD) {
  await registerViaApi(request, email, password);
  const link = await waitForMailLink(email, "メールアドレスの確認");
  const token = new URLSearchParams(new URL(link).hash.slice(1)).get("verify");
  const res = await request.post("/api/verify-email", { headers: API_HEADERS, data: { token } });
  expect(res.status()).toBe(200);
  return { email, password };
}

function loginViaApi(request, email, password) {
  return request.post("/api/login", { headers: API_HEADERS, data: { email, password } });
}

/** 画面からログインし、タスク画面が表示されるまで待つ */
async function login(page, email, password = PASSWORD) {
  await page.goto("/");
  await page.fill("#auth-email", email);
  await page.fill("#auth-password", password);
  await page.click("#auth-submit");
  await expect(page.locator("#task-view")).toBeVisible();
}

/** タスクを順番に追加し、それぞれがサーバーに保存されて表示されるまで待つ */
async function addTasks(page, texts) {
  for (const text of texts) {
    await page.fill("#task-input", text);
    await page.click("#task-form .btn-primary");
    await expect(page.locator(".task-text").first()).toHaveText(text);
  }
}

/** 期日を指定してタスクを1件追加する */
async function addTaskWithDue(page, text, dueDate) {
  await page.fill("#task-input", text);
  await page.fill("#task-due", dueDate);
  await page.click("#task-form .btn-primary");
  await expect(page.locator(".task-text").first()).toHaveText(text);
}

/** きょうから offset 日後の日付を "YYYY-MM-DD" で返す */
function dateKey(offsetDays = 0) {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** 管理者として登録し、メールアドレスの確認まで済ませる */
function registerAdmin(page) {
  return register(page, uniqueAdminEmail());
}

/** 削除の確認ダイアログに合言葉を入れて実行する */
async function confirmDelete(page, password = DELETE_PASSWORD) {
  await expect(page.locator("#delete-dialog")).toBeVisible();
  await page.fill("#delete-password", password);
  await page.click("#delete-confirm");
}

/** n 番目のタスクを完了にし、保存されるまで待つ */
async function completeTask(page, index) {
  const item = page.locator(".task-item").nth(index);
  await item.locator(".task-checkbox").check();
  await expect(item).toHaveClass(/completed/);
}

test.describe("認証", () => {
  test("未ログインのときはログイン画面が表示される", async ({ page }) => {
    await page.goto("/");

    await expect(page.locator("#auth-view")).toBeVisible();
    await expect(page.locator("#task-view")).toBeHidden();
  });

  test("新規登録するとタスク画面に切り替わり、メールアドレスが表示される", async ({ page }) => {
    const { email } = await register(page);

    await expect(page.locator("#user-email")).toHaveText(email);
  });

  test("登録済みのメールアドレスでは登録できない", async ({ page, browser, baseURL }) => {
    const { email } = await register(page);

    const other = await browser.newContext({ baseURL });
    const otherPage = await other.newPage();
    await otherPage.goto("/");
    await otherPage.click('[data-mode="register"]');
    await otherPage.fill("#auth-email", email);
    await otherPage.fill("#auth-password", PASSWORD);
    await otherPage.click("#auth-submit");

    await expect(otherPage.locator("#auth-error")).toHaveText("このメールアドレスは既に登録されています");
    await other.close();
  });

  test("8 文字未満のパスワードは登録できない", async ({ request }) => {
    const res = await request.post("/api/register", {
      headers: API_HEADERS,
      data: { email: uniqueEmail(), password: "short" },
    });

    expect(res.status()).toBe(400);
  });

  test("パスワードが違うとログインできない", async ({ page, browser, baseURL }) => {
    const { email } = await register(page);

    const other = await browser.newContext({ baseURL });
    const otherPage = await other.newPage();
    await otherPage.goto("/");
    await otherPage.fill("#auth-email", email);
    await otherPage.fill("#auth-password", "wrong-password");
    await otherPage.click("#auth-submit");

    await expect(otherPage.locator("#auth-error")).toHaveText("メールアドレスまたはパスワードが違います");
    await expect(otherPage.locator("#task-view")).toBeHidden();
    await other.close();
  });

  test("ログアウトするとログイン画面に戻り、リロードしてもログアウトしたまま", async ({ page }) => {
    await register(page);
    await page.click("#task-view [data-logout]");

    await expect(page.locator("#auth-view")).toBeVisible();
    await page.reload();
    await expect(page.locator("#auth-view")).toBeVisible();
    await expect(page.locator("#task-view")).toBeHidden();
  });

  test("未ログインでは API からタスクを取得できない", async ({ request }) => {
    const res = await request.get("/api/tasks");

    expect(res.status()).toBe(401);
  });

  test("X-Requested-With ヘッダーの無い変更リクエストは拒否される (CSRF 対策)", async ({ page }) => {
    await register(page);

    const res = await page.request.post("/api/tasks", { data: { text: "不正なタスク" } });

    expect(res.status()).toBe(403);
  });
});

test.describe("メールアドレスの確認", () => {
  test("登録直後は確認待ち画面になり、タスク API は使えない", async ({ page }) => {
    const { email } = await registerUnverified(page);

    await expect(page.locator("#verify-email")).toHaveText(email);
    const res = await page.request.get("/api/tasks");
    expect(res.status()).toBe(403);
  });

  test("確認メールのリンクを別タブで開くと、元のタブもタスク画面に切り替わる", async ({ page, context }) => {
    const { email } = await registerUnverified(page);
    const link = await waitForMailLink(email, "メールアドレスの確認");

    const mailTab = await context.newPage();
    await mailTab.goto(link);

    await expect(mailTab.locator("#task-view")).toBeVisible();
    await expect(mailTab.locator("#notice")).toHaveText("メールアドレスを確認しました");
    expect(new URL(mailTab.url()).hash).toBe(""); // トークンを URL に残さない
    await expect(page.locator("#task-view")).toBeVisible();
  });

  test("ログインしていない端末で確認リンクを開くと、ログイン画面に確認完了が表示される", async ({
    page,
    browser,
    baseURL,
  }) => {
    const { email } = await registerUnverified(page);
    const link = await waitForMailLink(email, "メールアドレスの確認");

    const device = await browser.newContext({ baseURL });
    const devicePage = await device.newPage();
    await devicePage.goto(link);

    await expect(devicePage.locator("#auth-view")).toBeVisible();
    await expect(devicePage.locator("#notice")).toHaveText("メールアドレスを確認しました");
    await device.close();
  });

  test("無効な確認リンクではエラーが表示される", async ({ page }) => {
    await page.goto("/#verify=invalid-token");

    await expect(page.locator("#notice")).toContainText("リンクが無効");
    await expect(page.locator("#auth-view")).toBeVisible();
  });

  test("確認メールを再送でき、送りすぎると制限される", async ({ page }) => {
    const { email } = await registerUnverified(page);
    const resend = async () => {
      const response = page.waitForResponse("**/api/verify-email/resend");
      await page.click("#verify-resend");
      return (await response).status();
    };

    expect(await resend()).toBe(204);
    await expect(page.locator("#notice")).toHaveText("確認メールを再送しました");
    expect(await resend()).toBe(204);
    // 登録時の 1 通 + 再送 2 通で、1 時間の上限 3 通に達する
    expect(await resend()).toBe(429);
    await expect(page.locator("#verify-error")).toContainText("試行回数が多すぎます");

    // 最新のリンクで確認できる
    await page.goto(await waitForMailLink(email, "メールアドレスの確認", 3));
    await expect(page.locator("#task-view")).toBeVisible();
  });
});

test.describe("パスワード再設定", () => {
  test("メールのリンクから新しいパスワードを設定すると、ログインされ他の端末はログアウトされる", async ({
    page,
    browser,
    baseURL,
    request,
  }) => {
    const { email } = await register(page);
    await addTasks(page, ["消えてはいけないタスク"]);

    const device = await browser.newContext({ baseURL });
    const devicePage = await device.newPage();
    await devicePage.goto("/");
    await devicePage.click("#forgot-link");
    await devicePage.fill("#forgot-email", email);
    await devicePage.click("#forgot-submit");
    await expect(devicePage.locator("#auth-view")).toBeVisible();
    await expect(devicePage.locator("#notice")).toContainText("パスワード再設定用のメールを送信しました");

    await devicePage.goto(await waitForMailLink(email, "パスワードの再設定"));
    await expect(devicePage.locator("#reset-view")).toBeVisible();
    await devicePage.fill("#reset-password", "new-password-456");
    await devicePage.click("#reset-submit");

    await expect(devicePage.locator("#task-view")).toBeVisible();
    await expect(devicePage.locator("#notice")).toHaveText("パスワードを変更しました");
    await expect(devicePage.locator(".task-text")).toHaveText(["消えてはいけないタスク"]);
    await device.close();

    // 元の端末のログインは無効になる
    await page.reload();
    await expect(page.locator("#auth-view")).toBeVisible();

    expect((await loginViaApi(request, email, PASSWORD)).status()).toBe(401);
    expect((await loginViaApi(request, email, "new-password-456")).status()).toBe(200);
  });

  test("再設定リンクは 1 回しか使えず、使うとメールアドレスも確認済みになる", async ({ request }) => {
    const { email } = await registerViaApi(request);
    await request.post("/api/password-reset/request", { headers: API_HEADERS, data: { email } });
    const token = new URL(await waitForMailLink(email, "パスワードの再設定")).hash.replace("#reset=", "");

    const first = await request.post("/api/password-reset/confirm", {
      headers: API_HEADERS,
      data: { token, password: "new-password-456" },
    });
    expect(first.status()).toBe(200);
    expect((await first.json()).user.emailVerified).toBe(true);

    const second = await request.post("/api/password-reset/confirm", {
      headers: API_HEADERS,
      data: { token, password: "another-password-789" },
    });
    expect(second.status()).toBe(400);
  });

  test("未登録のメールアドレスでも同じ応答を返し、メールは送らない", async ({ request }) => {
    const email = uniqueEmail();
    const res = await request.post("/api/password-reset/request", { headers: API_HEADERS, data: { email } });

    expect(res.status()).toBe(204);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(readMails(email, "パスワードの再設定")).toHaveLength(0);
  });
});

test.describe("回数制限", () => {
  test("ログインに 5 回失敗すると、正しいパスワードでもしばらくログインできない", async ({ request }) => {
    const { email } = await registerViaApi(request);

    for (let i = 0; i < 5; i++) {
      expect((await loginViaApi(request, email, "wrong-password")).status()).toBe(401);
    }
    const locked = await loginViaApi(request, email, PASSWORD);

    expect(locked.status()).toBe(429);
    expect(Number(locked.headers()["retry-after"])).toBeGreaterThan(0);
    expect((await locked.json()).error).toContain("試行回数が多すぎます");
  });

  test("ログインに成功すると失敗回数はリセットされる", async ({ request }) => {
    const { email } = await registerViaApi(request);

    for (let round = 0; round < 2; round++) {
      for (let i = 0; i < 4; i++) {
        expect((await loginViaApi(request, email, "wrong-password")).status()).toBe(401);
      }
      expect((await loginViaApi(request, email, PASSWORD)).status()).toBe(200);
    }
  });

  test("ロック中はログイン画面にメッセージが表示される", async ({ page, request }) => {
    const { email } = await registerViaApi(request);
    for (let i = 0; i < 5; i++) await loginViaApi(request, email, "wrong-password");

    await page.goto("/");
    await page.fill("#auth-email", email);
    await page.fill("#auth-password", PASSWORD);
    await page.click("#auth-submit");

    await expect(page.locator("#auth-error")).toContainText("試行回数が多すぎます");
  });

  test("パスワード再設定メールは同じアドレスに 1 時間 3 回まで", async ({ request }) => {
    const email = uniqueEmail();
    const requestReset = () =>
      request.post("/api/password-reset/request", { headers: API_HEADERS, data: { email } });

    for (let i = 0; i < 3; i++) expect((await requestReset()).status()).toBe(204);
    expect((await requestReset()).status()).toBe(429);
  });

  test("CLIENT_IP_HEADER（Fly.io の Fly-Client-IP）の IP アドレスごとに回数を数える", async () => {
    const http = require("http");
    const { openDatabase } = require("../server/db");
    const { createApp } = require("../server/app");

    const server = http.createServer(
      createApp({
        db: openDatabase(":memory:"),
        publicDir: path.join(__dirname, "..", "public"),
        mailer: { send: async () => {} },
        appBaseUrl: "http://127.0.0.1",
        clientIpHeader: "fly-client-ip",
        authRateLimitPerIp: 2,
      })
    );
    await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(undefined)));
    const address = /** @type {import("net").AddressInfo} */ (server.address());
    const loginFrom = async (ip) => {
      const res = await fetch(`http://127.0.0.1:${address.port}/api/login`, {
        method: "POST",
        headers: { ...API_HEADERS, "Content-Type": "application/json", "Fly-Client-IP": ip },
        body: JSON.stringify({ email: uniqueEmail(), password: "wrong-password" }),
      });
      return res.status;
    };

    try {
      expect(await loginFrom("198.51.100.1")).toBe(401);
      expect(await loginFrom("198.51.100.1")).toBe(401);
      expect(await loginFrom("198.51.100.1")).toBe(429);
      // 同じ接続元（127.0.0.1）でも、ヘッダーの IP が違えば別に数える
      expect(await loginFrom("198.51.100.2")).toBe(401);
    } finally {
      server.close();
    }
  });

  test("RateLimiter は上限に達するとウィンドウが終わるまで拒否する", () => {
    const limiter = new RateLimiter({ max: 2, windowMs: 1000 });

    limiter.hit("ip", 0);
    expect(limiter.retryAfterMs("ip", 10)).toBe(0);
    limiter.hit("ip", 20);
    expect(limiter.retryAfterMs("ip", 500)).toBe(500);
    expect(limiter.retryAfterMs("other-ip", 500)).toBe(0);
    expect(limiter.retryAfterMs("ip", 1000)).toBe(0);

    limiter.prune(1000);
    expect(limiter.entries.size).toBe(0);
  });
});

test.describe("初期状態", () => {
  test("タスクが無いとき空メッセージと 0 件表示になる", async ({ page }) => {
    await register(page);

    await expect(page.locator("#empty-state")).toBeVisible();
    await expect(page.locator("#task-count")).toHaveText("0 件のタスク（未完了 0 件）");
    await expect(page.locator(".task-item")).toHaveCount(0);
  });
});

test.describe("タスクの追加", () => {
  test.beforeEach(async ({ page }) => {
    await register(page);
  });

  test("追加したタスクが先頭に積まれ、件数表示が更新される", async ({ page }) => {
    await addTasks(page, ["牛乳を買う", "レポートを書く", "ジムに行く"]);

    await expect(page.locator(".task-item")).toHaveCount(3);
    await expect(page.locator(".task-text").first()).toHaveText("ジムに行く");
    await expect(page.locator("#task-count")).toHaveText("3 件のタスク（未完了 3 件）");
    await expect(page.locator("#empty-state")).toBeHidden();
  });

  test("空白のみの入力は追加されない", async ({ page }) => {
    await page.fill("#task-input", "   ");
    await page.click("#task-form .btn-primary");

    await expect(page.locator(".task-item")).toHaveCount(0);
  });

  test("追加後に入力欄がクリアされる", async ({ page }) => {
    await addTasks(page, ["牛乳を買う"]);

    await expect(page.locator("#task-input")).toHaveValue("");
  });
});

test.describe("完了状態の切り替え", () => {
  test.beforeEach(async ({ page }) => {
    await register(page);
  });

  test("チェックすると完了スタイルが付き、未完了数が減る", async ({ page }) => {
    await addTasks(page, ["牛乳を買う", "レポートを書く"]);
    await completeTask(page, 0);

    await expect(page.locator("#task-count")).toHaveText("2 件のタスク（未完了 1 件）");
  });

  test("テキストのクリックでも切り替えられる", async ({ page }) => {
    await addTasks(page, ["牛乳を買う"]);
    await page.locator(".task-text").first().click();

    await expect(page.locator(".task-item").first()).toHaveClass(/completed/);
  });
});

test.describe("フィルタ", () => {
  test.beforeEach(async ({ page }) => {
    await register(page);
    await addTasks(page, ["牛乳を買う", "レポートを書く", "ジムに行く"]);
    await completeTask(page, 1);
  });

  test("[未完了] は未完了のタスクのみ表示する", async ({ page }) => {
    await page.click('[data-filter="active"]');

    await expect(page.locator(".task-item")).toHaveCount(2);
    await expect(page.locator(".task-item.completed")).toHaveCount(0);
  });

  test("[完了済み] は完了したタスクのみ表示する", async ({ page }) => {
    await page.click('[data-filter="completed"]');

    await expect(page.locator(".task-item")).toHaveCount(1);
    await expect(page.locator(".task-text").first()).toHaveText("レポートを書く");
  });

  test("[すべて] で全件表示に戻る", async ({ page }) => {
    await page.click('[data-filter="completed"]');
    await page.click('[data-filter="all"]');

    await expect(page.locator(".task-item")).toHaveCount(3);
  });

  test("選択したフィルタに active クラスが付く", async ({ page }) => {
    await page.click('[data-filter="active"]');

    await expect(page.locator('[data-filter="active"]')).toHaveClass(/active/);
    await expect(page.locator('[data-filter="all"]')).not.toHaveClass(/active/);
  });
});

test.describe("期日", () => {
  test("期日を指定して追加すると、タスクに表示される", async ({ page }) => {
    await register(page);
    await addTaskWithDue(page, "請求書を送る", dateKey(3));

    const due = page.locator(".task-item").first().locator(".task-due");
    await expect(due).toBeVisible();
    const [, m, d] = dateKey(3).split("-");
    await expect(due).toHaveText(`${Number(m)}/${Number(d)} まで`);
  });

  test("きょうが期日なら「きょうまで」と出る", async ({ page }) => {
    await register(page);
    await addTaskWithDue(page, "きょうの用事", dateKey(0));

    const due = page.locator(".task-item").first().locator(".task-due");
    await expect(due).toHaveText("きょうまで");
    await expect(due).toHaveClass(/today/);
  });

  test("期日を過ぎた未完了タスクは強調され、完了にすると外れる", async ({ page }) => {
    await register(page);
    await addTaskWithDue(page, "遅れている仕事", dateKey(-1));

    const item = page.locator(".task-item").first();
    await expect(item.locator(".task-due")).toHaveClass(/overdue/);

    await completeTask(page, 0);
    await expect(item.locator(".task-due")).not.toHaveClass(/overdue/);
  });

  test("期日を指定しなければ表示されない", async ({ page }) => {
    await register(page);
    await addTasks(page, ["期日なしのタスク"]);
    await expect(page.locator(".task-item").first().locator(".task-due")).toHaveCount(0);
  });

  test("期日はリロード後も保持される", async ({ page }) => {
    await register(page);
    await addTaskWithDue(page, "来週の準備", dateKey(7));
    await page.reload();
    await expect(page.locator(".task-item").first().locator(".task-due")).toBeVisible();
  });

  test("追加に失敗したとき、入力した期日も戻る", async ({ page, context }) => {
    await register(page);
    await context.setOffline(true);
    await page.fill("#task-input", "通信できないタスク");
    await page.fill("#task-due", dateKey(2));
    await page.click("#task-form .btn-primary");
    await expect(page.locator("#task-error")).toBeVisible();
    await expect(page.locator("#task-input")).toHaveValue("通信できないタスク");
    await expect(page.locator("#task-due")).toHaveValue(dateKey(2));
    await context.setOffline(false);
  });

  test("不正な日付は API が拒否する", async ({ request }) => {
    await registerVerifiedViaApi(request);
    for (const bad of ["2026-02-31", "2026/01/01", "01-01-2026", "きょう"]) {
      const res = await request.post("/api/tasks", {
        headers: API_HEADERS,
        data: { text: "だめな期日", dueDate: bad },
      });
      expect(res.status(), `${bad} は拒否されるべき`).toBe(400);
    }
  });

  test("API から期日を後付け・削除できる", async ({ request }) => {
    await registerVerifiedViaApi(request);
    const created = await request.post("/api/tasks", {
      headers: API_HEADERS,
      data: { text: "あとで期日をつける" },
    });
    const { task } = await created.json();
    expect(task.dueDate).toBeNull();

    const set = await request.patch(`/api/tasks/${task.id}`, {
      headers: API_HEADERS,
      data: { dueDate: dateKey(5) },
    });
    expect((await set.json()).task.dueDate).toBe(dateKey(5));

    const cleared = await request.patch(`/api/tasks/${task.id}`, {
      headers: API_HEADERS,
      data: { dueDate: null },
    });
    expect((await cleared.json()).task.dueDate).toBeNull();
  });

  test("localStorage からの引き継ぎでも期日が残る", async ({ page }) => {
    await page.goto("/");
    await page.evaluate((due) => {
      localStorage.setItem("taskManagerApp.tasks", JSON.stringify([
        { id: "x1", text: "引き継ぐタスク", completed: false, createdAt: Date.now(), dueDate: due },
      ]));
    }, dateKey(4));
    await register(page);
    await expect(page.locator(".task-item").first().locator(".task-due")).toBeVisible();
  });
});

test.describe("削除", () => {
  test("管理者は完了済みのタスクを合言葉つきで削除できる", async ({ page }) => {
    await registerAdmin(page);
    await addTasks(page, ["牛乳を買う", "レポートを書く"]);
    await completeTask(page, 0);

    await page.locator(".task-item").first().locator(".task-delete").click();
    await confirmDelete(page);

    await expect(page.locator(".task-item")).toHaveCount(1);
    await expect(page.locator(".task-text").first()).toHaveText("牛乳を買う");
  });

  test("未完了のタスクは削除ボタンを押せない", async ({ page }) => {
    await registerAdmin(page);
    await addTasks(page, ["牛乳を買う"]);

    const deleteBtn = page.locator(".task-item").first().locator(".task-delete");
    await expect(deleteBtn).toBeDisabled();
    await expect(deleteBtn).toHaveAttribute("title", "完了していないタスクは削除できません");
  });

  test("未完了のタスクは API を直接呼んでも削除できない", async ({ page, request }) => {
    const { email } = await registerVerifiedViaApi(request, uniqueAdminEmail());
    expect(email).toContain("@admins.test");
    const created = await request.post("/api/tasks", {
      headers: API_HEADERS,
      data: { text: "まだ終わっていない" },
    });
    const { task } = await created.json();

    const res = await request.delete(`/api/tasks/${task.id}`, {
      headers: API_HEADERS,
      data: { password: DELETE_PASSWORD },
    });
    expect(res.status()).toBe(409);
    expect((await res.json()).error).toBe("完了していないタスクは削除できません");

    const list = await (await request.get("/api/tasks", { headers: API_HEADERS })).json();
    expect(list.tasks).toHaveLength(1);
  });

  test("管理者でないユーザーには削除の導線が出ず、API も拒否される", async ({ page, request }) => {
    await register(page);
    await addTasks(page, ["牛乳を買う"]);
    await completeTask(page, 0);

    await expect(page.locator(".task-item").first().locator(".task-delete")).toHaveCount(0);
    await expect(page.locator("#clear-completed")).toBeHidden();

    // 画面に出ていないだけでなく、API を直接呼んでも通らない
    const id = await page.locator(".task-item").first().getAttribute("data-id");
    const res = await page.request.delete(`/api/tasks/${id}`, {
      headers: API_HEADERS,
      data: { password: DELETE_PASSWORD },
    });
    expect(res.status()).toBe(403);
    expect((await res.json()).error).toBe("タスクを削除できるのは管理者だけです");
  });

  test("合言葉が違うと削除されない", async ({ page }) => {
    await registerAdmin(page);
    await addTasks(page, ["牛乳を買う"]);
    await completeTask(page, 0);

    await page.locator(".task-item").first().locator(".task-delete").click();
    await confirmDelete(page, "wrong-password");

    await expect(page.locator("#delete-error")).toHaveText("削除用パスワードが違います");
    await expect(page.locator(".task-item")).toHaveCount(1);
  });

  test("合言葉なしの DELETE は拒否される", async ({ request }) => {
    await registerVerifiedViaApi(request, uniqueAdminEmail());
    const created = await request.post("/api/tasks", {
      headers: API_HEADERS,
      data: { text: "終わったタスク" },
    });
    const { task } = await created.json();
    await request.patch(`/api/tasks/${task.id}`, { headers: API_HEADERS, data: { completed: true } });

    expect((await request.delete(`/api/tasks/${task.id}`, { headers: API_HEADERS })).status()).toBe(403);
    expect(
      (await request.delete(`/api/tasks/${task.id}`, { headers: API_HEADERS, data: { password: DELETE_PASSWORD } }))
        .status()
    ).toBe(204);
  });

  test("完了済みの一括削除も管理者と合言葉が要る", async ({ page, request }) => {
    await registerAdmin(page);
    await addTasks(page, ["牛乳を買う", "レポートを書く", "ジムに行く"]);
    await completeTask(page, 0);
    await completeTask(page, 2);

    // 合言葉なしで API を直接叩いても消えない
    const res = await page.request.post("/api/tasks/clear-completed", { headers: API_HEADERS });
    expect(res.status()).toBe(403);

    await page.click("#clear-completed");
    await confirmDelete(page);

    await expect(page.locator(".task-item")).toHaveCount(1);
    await expect(page.locator("#task-count")).toHaveText("1 件のタスク（未完了 1 件）");
  });

  test("やめるを押すと削除されない", async ({ page }) => {
    await registerAdmin(page);
    await addTasks(page, ["牛乳を買う"]);
    await completeTask(page, 0);

    await page.locator(".task-item").first().locator(".task-delete").click();
    await page.click("#delete-cancel");

    await expect(page.locator("#delete-dialog")).toBeHidden();
    await expect(page.locator(".task-item")).toHaveCount(1);
  });
});

test.describe("編集", () => {
  test("内容と期日をまとめて書き換えられる", async ({ page }) => {
    await register(page);
    await addTasks(page, ["牛乳を買う"]);

    await page.locator(".task-item").first().locator(".task-edit").click();
    await expect(page.locator("#edit-dialog")).toBeVisible();
    await expect(page.locator("#edit-text")).toHaveValue("牛乳を買う");
    await page.fill("#edit-text", "低脂肪乳を買う");
    await page.fill("#edit-due", dateKey(0));
    await page.click("#edit-save");

    await expect(page.locator("#edit-dialog")).toBeHidden();
    await expect(page.locator(".task-text").first()).toHaveText("低脂肪乳を買う");
    await expect(page.locator(".task-due").first()).toHaveText("きょうまで");

    // 画面の書き換えではなく、保存されていることを確かめる
    await page.reload();
    await expect(page.locator(".task-text").first()).toHaveText("低脂肪乳を買う");
  });

  test("期日を空にすると期日が外れる", async ({ page }) => {
    await register(page);
    await addTaskWithDue(page, "レポートを書く", dateKey(3));
    await expect(page.locator(".task-due")).toHaveCount(1);

    await page.locator(".task-item").first().locator(".task-edit").click();
    await page.fill("#edit-due", "");
    await page.click("#edit-save");

    await expect(page.locator(".task-due")).toHaveCount(0);
  });

  test("やめるを押すと書き換えられない", async ({ page }) => {
    await register(page);
    await addTasks(page, ["牛乳を買う"]);

    await page.locator(".task-item").first().locator(".task-edit").click();
    await page.fill("#edit-text", "別の内容");
    await page.click("#edit-cancel");

    await expect(page.locator("#edit-dialog")).toBeHidden();
    await expect(page.locator(".task-text").first()).toHaveText("牛乳を買う");
  });

  test("空白だけの内容には書き換えられない", async ({ page }) => {
    await register(page);
    await addTasks(page, ["牛乳を買う"]);

    await page.locator(".task-item").first().locator(".task-edit").click();
    await page.fill("#edit-text", "   ");
    await page.click("#edit-save");

    await expect(page.locator("#edit-error")).toHaveText("タスクを入力してください");
    await expect(page.locator(".task-text").first()).toHaveText("牛乳を買う");
  });

  test("編集は管理者でなくてもでき、合言葉も要らない", async ({ page, request }) => {
    await register(page);
    await addTasks(page, ["牛乳を買う"]);

    // 一般ユーザーにも編集ボタンは出る（削除ボタンは出ない）
    await expect(page.locator(".task-item").first().locator(".task-edit")).toHaveCount(1);
    await expect(page.locator(".task-item").first().locator(".task-delete")).toHaveCount(0);

    const id = await page.locator(".task-item").first().getAttribute("data-id");
    const res = await page.request.patch(`/api/tasks/${id}`, {
      headers: API_HEADERS,
      data: { text: "API から書き換えた" },
    });
    expect(res.status()).toBe(200);
    expect((await res.json()).task.text).toBe("API から書き換えた");
  });

  test("200 文字を超える内容は受け付けない", async ({ request }) => {
    await registerVerifiedViaApi(request);
    const created = await request.post("/api/tasks", { headers: API_HEADERS, data: { text: "短い" } });
    const { task } = await created.json();

    const res = await request.patch(`/api/tasks/${task.id}`, {
      headers: API_HEADERS,
      data: { text: "あ".repeat(201) },
    });
    expect(res.status()).toBe(400);
  });

  test("変更する内容が無い PATCH は受け付けない", async ({ request }) => {
    await registerVerifiedViaApi(request);
    const created = await request.post("/api/tasks", { headers: API_HEADERS, data: { text: "短い" } });
    const { task } = await created.json();

    const res = await request.patch(`/api/tasks/${task.id}`, { headers: API_HEADERS, data: {} });
    expect(res.status()).toBe(400);
  });
});

test.describe("選んでまとめて削除", () => {
  test("選んだ完了済みのタスクだけがまとめて消える", async ({ page }) => {
    await registerAdmin(page);
    await addTasks(page, ["牛乳を買う", "レポートを書く", "ジムに行く"]);
    // 一覧は新しい順なので ジムに行く / レポートを書く / 牛乳を買う の並び
    await completeTask(page, 0);
    await completeTask(page, 1);
    await completeTask(page, 2);

    await page.click("#select-mode");
    await expect(page.locator("#selection-bar")).toBeVisible();
    await page.locator(".task-item").nth(0).locator(".task-select").check();
    await page.locator(".task-item").nth(2).locator(".task-select").check();
    await expect(page.locator("#selection-count")).toHaveText("2 件を選択中");
    await expect(page.locator("#delete-selected")).toHaveText("選択した 2 件を削除");

    await page.click("#delete-selected");
    await confirmDelete(page);

    await expect(page.locator(".task-item")).toHaveCount(1);
    await expect(page.locator(".task-text").first()).toHaveText("レポートを書く");
    // 消し終わったら選択モードから抜ける
    await expect(page.locator("#selection-bar")).toBeHidden();
  });

  test("未完了のタスクは選べない", async ({ page }) => {
    await registerAdmin(page);
    await addTasks(page, ["牛乳を買う"]);

    await page.click("#select-mode");
    const select = page.locator(".task-item").first().locator(".task-select");
    await expect(select).toBeDisabled();
    await expect(select).toHaveAttribute("title", "完了していないタスクは削除できません");
    await expect(page.locator("#delete-selected")).toBeDisabled();
  });

  test("表示中の完了済みをまとめて選べる", async ({ page }) => {
    await registerAdmin(page);
    await addTasks(page, ["牛乳を買う", "レポートを書く", "ジムに行く"]);
    await completeTask(page, 0);
    await completeTask(page, 2);

    await page.click("#select-mode");
    await page.click("#select-visible");
    await expect(page.locator("#selection-count")).toHaveText("2 件を選択中");

    await page.click("#selection-clear");
    await expect(page.locator("#selection-count")).toHaveText("0 件を選択中");
  });

  test("絞り込み中は表示されていないタスクを選ばない", async ({ page }) => {
    await registerAdmin(page);
    await addTasks(page, ["牛乳を買う", "レポートを書く"]);
    await completeTask(page, 0);
    await completeTask(page, 1);

    await page.click('[data-filter="active"]');
    await page.click("#select-mode");
    await page.click("#select-visible");

    // 未完了だけを表示しているので、選ばれるものは無い
    await expect(page.locator("#selection-count")).toHaveText("0 件を選択中");
  });

  test("選択モードでは文字を押しても完了状態が変わらない", async ({ page }) => {
    await registerAdmin(page);
    await addTasks(page, ["牛乳を買う"]);
    await completeTask(page, 0);

    await page.click("#select-mode");
    await page.locator(".task-item").first().locator(".task-text").click();

    await expect(page.locator(".task-item").first()).toHaveClass(/completed/);
    await expect(page.locator("#selection-count")).toHaveText("1 件を選択中");
  });

  test("選択モードをやめると選択は残らない", async ({ page }) => {
    await registerAdmin(page);
    await addTasks(page, ["牛乳を買う"]);
    await completeTask(page, 0);

    await page.click("#select-mode");
    await page.locator(".task-item").first().locator(".task-select").check();
    await expect(page.locator("#selection-count")).toHaveText("1 件を選択中");

    await page.click("#select-mode");
    await expect(page.locator("#selection-bar")).toBeHidden();

    await page.click("#select-mode");
    await expect(page.locator("#selection-count")).toHaveText("0 件を選択中");
  });

  test("合言葉が違うとまとめて削除されない", async ({ page }) => {
    await registerAdmin(page);
    await addTasks(page, ["牛乳を買う"]);
    await completeTask(page, 0);

    await page.click("#select-mode");
    await page.locator(".task-item").first().locator(".task-select").check();
    await page.click("#delete-selected");
    await confirmDelete(page, "wrong-password");

    await expect(page.locator("#delete-error")).toHaveText("削除用パスワードが違います");
    await expect(page.locator(".task-item")).toHaveCount(1);
  });

  test("管理者でないユーザーには選択の導線が出ず、API も拒否される", async ({ page }) => {
    await register(page);
    await addTasks(page, ["牛乳を買う"]);
    await completeTask(page, 0);

    await expect(page.locator("#select-mode")).toBeHidden();

    const id = await page.locator(".task-item").first().getAttribute("data-id");
    const res = await page.request.post("/api/tasks/bulk-delete", {
      headers: API_HEADERS,
      data: { ids: [id], password: DELETE_PASSWORD },
    });
    expect(res.status()).toBe(403);
    expect((await res.json()).code).toBe("not_admin");
  });

  test("未完了が混ざっていると1件も消えない", async ({ request }) => {
    await registerVerifiedViaApi(request, uniqueAdminEmail());
    const ids = [];
    for (const text of ["終わった", "まだ終わっていない"]) {
      const created = await request.post("/api/tasks", { headers: API_HEADERS, data: { text } });
      ids.push((await created.json()).task.id);
    }
    await request.patch(`/api/tasks/${ids[0]}`, { headers: API_HEADERS, data: { completed: true } });

    const res = await request.post("/api/tasks/bulk-delete", {
      headers: API_HEADERS,
      data: { ids, password: DELETE_PASSWORD },
    });
    expect(res.status()).toBe(409);
    expect((await res.json()).code).toBe("task_not_completed");

    // 完了していたほうも残っている（一部だけ消えない）
    const list = await (await request.get("/api/tasks", { headers: API_HEADERS })).json();
    expect(list.tasks).toHaveLength(2);
  });

  test("合言葉なしのまとめて削除は拒否される", async ({ request }) => {
    await registerVerifiedViaApi(request, uniqueAdminEmail());
    const created = await request.post("/api/tasks", { headers: API_HEADERS, data: { text: "終わった" } });
    const { task } = await created.json();
    await request.patch(`/api/tasks/${task.id}`, { headers: API_HEADERS, data: { completed: true } });

    const res = await request.post("/api/tasks/bulk-delete", { headers: API_HEADERS, data: { ids: [task.id] } });
    expect(res.status()).toBe(403);
    expect((await res.json()).code).toBe("bad_delete_password");
  });

  test("既に消えている id が混ざっていても成功する", async ({ request }) => {
    await registerVerifiedViaApi(request, uniqueAdminEmail());
    const created = await request.post("/api/tasks", { headers: API_HEADERS, data: { text: "終わった" } });
    const { task } = await created.json();
    await request.patch(`/api/tasks/${task.id}`, { headers: API_HEADERS, data: { completed: true } });

    const res = await request.post("/api/tasks/bulk-delete", {
      headers: API_HEADERS,
      data: { ids: [task.id, "存在しない-id", task.id], password: DELETE_PASSWORD },
    });
    expect(res.status()).toBe(200);
    // 同じ id を2回渡しても1件として数える
    expect((await res.json()).deleted).toBe(1);
  });

  test("id が空の配列は受け付けない", async ({ request }) => {
    await registerVerifiedViaApi(request, uniqueAdminEmail());

    const res = await request.post("/api/tasks/bulk-delete", {
      headers: API_HEADERS,
      data: { ids: [], password: DELETE_PASSWORD },
    });
    expect(res.status()).toBe(400);
  });

  test("他人のタスクはまとめて削除できない", async ({ request, browser, baseURL }) => {
    // 別のブラウザコンテキストで作ったタスクは、こちらからは見えない＝消せない
    const other = await browser.newContext({ baseURL });
    const otherRequest = other.request;
    await registerVerifiedViaApi(otherRequest, uniqueAdminEmail());
    const created = await otherRequest.post("/api/tasks", { headers: API_HEADERS, data: { text: "他人のタスク" } });
    const { task } = await created.json();
    await otherRequest.patch(`/api/tasks/${task.id}`, { headers: API_HEADERS, data: { completed: true } });

    await registerVerifiedViaApi(request, uniqueAdminEmail());
    const res = await request.post("/api/tasks/bulk-delete", {
      headers: API_HEADERS,
      data: { ids: [task.id], password: DELETE_PASSWORD },
    });
    // 見えないので「消す相手が無かった」扱いになり、相手のタスクは残る
    expect(res.status()).toBe(200);
    expect((await res.json()).deleted).toBe(0);

    const list = await (await otherRequest.get("/api/tasks", { headers: API_HEADERS })).json();
    expect(list.tasks).toHaveLength(1);
    await other.close();
  });
});

test.describe("データベースへの保存", () => {
  test("リロードしてもタスクと完了状態が保持される", async ({ page }) => {
    await register(page);
    await addTasks(page, ["牛乳を買う", "レポートを書く"]);
    await completeTask(page, 0);

    await page.reload();

    await expect(page.locator(".task-item")).toHaveCount(2);
    await expect(page.locator(".task-item.completed")).toHaveCount(1);
    await expect(page.locator("#task-count")).toHaveText("2 件のタスク（未完了 1 件）");
  });

  test("別の端末（別ブラウザ）でログインしても同じタスクが表示される", async ({ page, browser, baseURL }) => {
    const { email } = await register(page);
    await addTasks(page, ["牛乳を買う", "レポートを書く"]);
    await completeTask(page, 1);

    const device = await browser.newContext({ baseURL });
    const devicePage = await device.newPage();
    await login(devicePage, email);

    await expect(devicePage.locator(".task-text")).toHaveText(["レポートを書く", "牛乳を買う"]);
    await expect(devicePage.locator(".task-item.completed")).toHaveCount(1);
    await device.close();
  });

  test("他のユーザーのタスクは表示・操作できない", async ({ page, browser, baseURL }) => {
    // 削除の条件（管理者・完了済み・合言葉）をすべて満たしたうえで、
    // それでも他人のタスクには手が届かないことを確かめる
    await registerAdmin(page);
    await addTasks(page, ["自分だけのタスク"]);
    await completeTask(page, 0);
    const taskId = await page.locator(".task-item").first().getAttribute("data-id");

    const other = await browser.newContext({ baseURL });
    const otherPage = await other.newPage();
    await registerAdmin(otherPage);
    await expect(otherPage.locator("#empty-state")).toBeVisible();

    const res = await otherPage.request.delete(`/api/tasks/${taskId}`, {
      headers: API_HEADERS,
      data: { password: DELETE_PASSWORD },
    });
    expect(res.status()).toBe(404);
    await other.close();

    await page.reload();
    await expect(page.locator(".task-text")).toHaveText(["自分だけのタスク"]);
  });

  test("同じブラウザの別タブでの変更がリロードなしで反映される", async ({ page, context }) => {
    await register(page);
    const other = await context.newPage();
    await other.goto("/");
    await expect(other.locator("#task-view")).toBeVisible();

    await addTasks(other, ["別タブのタスク"]);

    await expect(page.locator(".task-text")).toHaveText(["別タブのタスク"]);
    await expect(page.locator("#task-count")).toHaveText("1 件のタスク（未完了 1 件）");
  });

  test("以前 localStorage に保存していたタスクがログイン後にアカウントへ引き継がれる", async ({ page }) => {
    await page.goto("/");
    await page.evaluate(() =>
      localStorage.setItem(
        "taskManagerApp.tasks",
        JSON.stringify([
          { id: "a", text: "以前のタスク", completed: true, createdAt: 2 },
          null,
          { id: "b", text: "もっと前のタスク", completed: false, createdAt: 1 },
        ])
      )
    );

    await register(page);

    await expect(page.locator(".task-text")).toHaveText(["以前のタスク", "もっと前のタスク"]);
    await expect(page.locator(".task-item.completed")).toHaveCount(1);
    expect(await page.evaluate(() => localStorage.getItem("taskManagerApp.tasks"))).toBeNull();

    await page.reload();
    await expect(page.locator(".task-item")).toHaveCount(2);
  });
});

test.describe("運用", () => {
  test("ヘルスチェック API が応答する", async ({ request }) => {
    const res = await request.get("/api/health");

    expect(res.status()).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });
});

test.describe("セキュリティ", () => {
  test("HTML を含む入力はテキストとして表示される (XSS 対策)", async ({ page }) => {
    await register(page);
    const payload = "<img src=x onerror=alert(1)>";
    await addTasks(page, [payload]);

    await expect(page.locator(".task-text").first()).toHaveText(payload);
    await expect(page.locator(".task-list img")).toHaveCount(0);
  });

  test("public ディレクトリ外のファイルは配信されない", async ({ request }) => {
    for (const path of ["/../server/app.js", "/%2e%2e/package.json", "/..%2fserver%2fdb.js"]) {
      const res = await request.get(path);
      expect([403, 404]).toContain(res.status());
    }
  });
});

test.describe("レイアウト", () => {
  test("モバイル幅で横スクロールが発生しない", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await register(page, `very-long-email-address-for-layout-${Date.now()}@example.com`);
    await addTasks(page, ["とても長いタスク名のテストでレイアウトが崩れないことを確認する"]);

    const overflows = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth + 1
    );
    expect(overflows).toBe(false);
  });
});

test.describe("コンソール", () => {
  test("一連の操作で JS エラーが発生しない", async ({ page }) => {
    const errors = [];
    page.on("pageerror", (e) => errors.push(String(e)));
    page.on("console", (m) => {
      if (m.type() === "error") errors.push(m.text());
    });

    await registerAdmin(page);
    await addTasks(page, ["牛乳を買う", "レポートを書く"]);
    await completeTask(page, 0);
    await page.click('[data-filter="active"]');
    await page.click('[data-filter="completed"]');
    await page.click('[data-filter="all"]');
    await page.click("#clear-completed");
    await confirmDelete(page);
    await expect(page.locator(".task-item")).toHaveCount(1);
    await completeTask(page, 0);
    await page.locator(".task-item").first().locator(".task-delete").click();
    await confirmDelete(page);
    await expect(page.locator(".task-item")).toHaveCount(0);
    await page.click("#task-view [data-logout]");
    await expect(page.locator("#auth-view")).toBeVisible();

    expect(errors).toEqual([]);
  });
});

test.describe("書き出し・読み込み（サーバー版）", () => {
  test("書き出した本文に自分のタスクだけが入っている", async ({ page }) => {
    await register(page);
    await addTasks(page, ["自分のタスク"]);

    await page.click("#export-tasks");
    const data = JSON.parse(await page.inputValue("#export-text"));
    expect(data.format).toBe("task-manager-app");
    expect(data.tasks).toHaveLength(1);
    expect(data.tasks[0]).toMatchObject({ text: "自分のタスク", completed: false });
  });

  test("読み込んだタスクが追加され、期日も引き継がれる", async ({ page }) => {
    await register(page);
    await addTasks(page, ["もとからあるもの"]);

    await page.click("#import-tasks");
    await page.fill(
      "#import-text",
      JSON.stringify({
        format: "task-manager-app",
        version: 1,
        tasks: [{ text: "読み込んだもの", completed: false, createdAt: 1758000000000, dueDate: "2030-05-06" }],
      })
    );
    await page.click("#import-confirm");

    await expect(page.locator(".task-item")).toHaveCount(2);
    const item = page.locator(".task-item", { hasText: "読み込んだもの" });
    await expect(item.locator(".task-due")).toHaveText("5/6 まで");
  });

  test("壊れた期日は捨てて、タスク自体は取り込む", async ({ page }) => {
    await register(page);
    await page.click("#import-tasks");
    await page.fill(
      "#import-text",
      JSON.stringify({ tasks: [{ text: "期日が壊れたもの", completed: false, dueDate: "2026-02-30" }] })
    );
    await page.click("#import-confirm");

    const item = page.locator(".task-item", { hasText: "期日が壊れたもの" });
    await expect(item).toBeVisible();
    await expect(item.locator(".task-due")).toHaveCount(0);
  });

  test("読み込んだタスクは他のアカウントからは見えない", async ({ page, browser }) => {
    await register(page);
    await page.click("#import-tasks");
    await page.fill("#import-text", JSON.stringify({ tasks: [{ text: "秘密のタスク" }] }));
    await page.click("#import-confirm");
    await expect(page.locator(".task-text", { hasText: "秘密のタスク" })).toBeVisible();

    const other = await browser.newPage();
    await register(other);
    await expect(other.locator(".task-item")).toHaveCount(0);
    await other.close();
  });

  test("壊れた本文はサーバーに送らずに弾く", async ({ page }) => {
    await register(page);
    await page.click("#import-tasks");
    await page.fill("#import-text", "{ これは JSON ではない");
    await page.click("#import-confirm");
    await expect(page.locator("#import-error")).toContainText("形式が正しくありません");
  });
});

test.describe("期日での絞り込みと並べ替え（サーバー版）", () => {
  /** きょうから n 日後の YYYY-MM-DD */
  function dayKey(offset) {
    const d = new Date();
    d.setDate(d.getDate() + offset);
    const pad = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

  test("期限切れで絞りこみ、期日順に並べ替えられる", async ({ page }) => {
    await register(page);
    await addTaskWithDue(page, "来週のもの", dayKey(7));
    await addTaskWithDue(page, "過ぎたもの", dayKey(-1));
    await addTaskWithDue(page, "きょうのもの", dayKey(0));

    await page.selectOption("#due-filter", "overdue");
    expect(await page.locator(".task-text").allInnerTexts()).toEqual(["過ぎたもの"]);
    await expect(page.locator("#task-count")).toContainText("期限切れ 1 件");

    await page.selectOption("#due-filter", "all");
    await page.selectOption("#sort-order", "due");
    expect(await page.locator(".task-text").allInnerTexts()).toEqual(["過ぎたもの", "きょうのもの", "来週のもの"]);
  });

  test("絞りこみは端末に残り、ログインし直しても効いたままになる", async ({ page }) => {
    const { email, password } = await register(page);
    await addTaskWithDue(page, "期日つき", dayKey(3));
    await addTasks(page, ["期日なし"]);

    await page.selectOption("#due-filter", "none");
    expect(await page.locator(".task-text").allInnerTexts()).toEqual(["期日なし"]);

    await page.click("#task-view [data-logout]");
    await login(page, email, password);
    await expect(page.locator("#due-filter")).toHaveValue("none");
    expect(await page.locator(".task-text").allInnerTexts()).toEqual(["期日なし"]);
  });
});

test.describe("開始・終了と学習履歴", () => {
  test("開始・終了を記録し、再読み込みしても残り、履歴に出る", async ({ page }) => {
    await register(page);
    await addTasks(page, ["英語の勉強", "数学の勉強"]);

    const item = page.locator(".task-item", { hasText: "英語の勉強" });
    await item.locator(".task-timer").click();
    await expect(item.locator(".task-running")).toBeVisible();
    await expect(item.locator(".task-timer")).toHaveText("終了");

    await page.reload();
    await expect(item.locator(".task-running")).toBeVisible();

    await item.locator(".task-timer").click();
    await expect(item.locator(".task-running")).toHaveCount(0);
    await expect(item.locator(".task-timer")).toHaveText("開始");

    await page.click("#open-history");
    await expect(page.locator("#history-list .history-item")).toHaveCount(1);
    await expect(page.locator("#history-list")).toContainText("英語の勉強");
  });

  test("終了するたびにコメントへ作業時間と合計が追記され、編集画面で見られる", async ({ page }) => {
    await register(page);
    await addTasks(page, ["英語の勉強"]);

    const item = page.locator(".task-item", { hasText: "英語の勉強" });
    for (let i = 0; i < 2; i++) {
      await item.locator(".task-timer").click();
      await expect(item.locator(".task-timer")).toHaveText("終了");
      await item.locator(".task-timer").click();
      await expect(item.locator(".task-timer")).toHaveText("開始");
    }

    await item.locator(".task-edit").click();
    await expect(page.locator("#edit-comment")).toHaveValue(
      /^1回目: \d{2}:\d{2}:\d{2}\n2回目: \d{2}:\d{2}:\d{2}\n合計: \d{2}:\d{2}:\d{2}$/
    );
  });

  test("API: 二重の開始・開始前の終了・不正な値は受け付けない", async ({ request }) => {
    await registerVerifiedViaApi(request);
    const created = await request.post("/api/tasks", { headers: API_HEADERS, data: { text: "記録用" } });
    const { task } = await created.json();
    const url = `/api/tasks/${task.id}`;
    const patch = (timer) => request.patch(url, { headers: API_HEADERS, data: { timer } });

    expect((await patch("end")).status()).toBe(409);
    expect((await patch("pause")).status()).toBe(400);

    const started = await patch("start");
    expect(started.status()).toBe(200);
    expect((await started.json()).task.sessions).toEqual([{ startedAt: expect.any(Number), endedAt: null }]);
    expect((await patch("start")).status()).toBe(409);

    const ended = (await (await patch("end")).json()).task;
    expect(ended.sessions).toHaveLength(1);
    expect(ended.sessions[0].endedAt).toBeGreaterThanOrEqual(ended.sessions[0].startedAt);
  });
});

test.describe("タスクの状態（5段階）", () => {
  const badge = (item) => item.locator(".task-status");

  test("開始・終了・完了で自動的に切り替わる", async ({ page }) => {
    await register(page);
    await addTasks(page, ["英語の勉強", "買い物"]);

    const item = page.locator(".task-item", { hasText: "英語の勉強" });
    await expect(badge(item)).toHaveText("未着手");
    await item.locator(".task-timer").click();
    await expect(badge(item)).toHaveText("進行中");
    await item.locator(".task-timer").click();
    await expect(badge(item)).toHaveText("一時停止");
    await item.locator(".task-checkbox").check();
    await expect(badge(item)).toHaveText("完了");
    // 完了したタスクは開始できない
    await expect(item.locator(".task-timer")).toHaveCount(0);
    // 作業記録があるので、完了を外すと一時停止に戻る
    await item.locator(".task-checkbox").uncheck();
    await expect(badge(item)).toHaveText("一時停止");

    // 作業記録が無ければ未着手に戻る
    const other = page.locator(".task-item", { hasText: "買い物" });
    await other.locator(".task-checkbox").check();
    await expect(badge(other)).toHaveText("完了");
    await other.locator(".task-checkbox").uncheck();
    await expect(badge(other)).toHaveText("未着手");

    await page.reload();
    await expect(badge(item)).toHaveText("一時停止");
    await expect(badge(other)).toHaveText("未着手");
  });

  test("編集画面で保留・完了に切り替えられる。進行中に完了すると計時を終えてコメントに残す", async ({ page }) => {
    await register(page);
    await addTasks(page, ["返事待ち", "英語の勉強"]);

    const waiting = page.locator(".task-item", { hasText: "返事待ち" });
    await waiting.locator(".task-edit").click();
    await page.selectOption("#edit-status", "onhold");
    await page.click("#edit-save");
    await expect(badge(waiting)).toHaveText("保留");
    // 保留中は開始させない
    await expect(waiting.locator(".task-timer")).toHaveCount(0);

    const item = page.locator(".task-item", { hasText: "英語の勉強" });
    await item.locator(".task-timer").click();
    await expect(badge(item)).toHaveText("進行中");
    await item.locator(".task-edit").click();
    await expect(page.locator("#edit-status")).toHaveValue("doing");
    await page.selectOption("#edit-status", "done");
    await page.click("#edit-save");
    await expect(badge(item)).toHaveText("完了");
    await expect(item.locator(".task-running")).toHaveCount(0);
    await expect(item.locator(".task-checkbox")).toBeChecked();

    await item.locator(".task-edit").click();
    await expect(page.locator("#edit-comment")).toHaveValue(/^1回目: \d{2}:\d{2}:\d{2}\n合計: \d{2}:\d{2}:\d{2}$/);
  });

  test("状態で絞り込め、状態ごとの件数が出る", async ({ page }) => {
    await register(page);
    await addTasks(page, ["A", "B", "C"]);
    await page.locator(".task-item", { hasText: "A" }).locator(".task-timer").click();
    await expect(page.locator(".task-item", { hasText: "A" }).locator(".task-status")).toHaveText("進行中");
    await page.locator(".task-item", { hasText: "B" }).locator(".task-checkbox").check();
    await expect(page.locator(".task-item", { hasText: "B" }).locator(".task-status")).toHaveText("完了");

    const options = page.locator("#status-filter option");
    await expect(options).toHaveText(["すべて（3）", "未着手（1）", "進行中（1）", "一時停止（0）", "保留（0）", "完了（1）"]);

    await page.selectOption("#status-filter", "doing");
    expect(await page.locator(".task-text").allInnerTexts()).toEqual(["A"]);
    await page.selectOption("#status-filter", "onhold");
    await expect(page.locator("#empty-state")).toHaveText("この条件に合うタスクはありません");
    await page.click("#view-reset");
    await expect(page.locator("#status-filter")).toHaveValue("all");
    await expect(page.locator(".task-item")).toHaveCount(3);
  });

  test("API: status の変更と、不正な値・食い違いの拒否", async ({ request }) => {
    await registerVerifiedViaApi(request);
    const { task } = await (await request.post("/api/tasks", { headers: API_HEADERS, data: { text: "API" } })).json();
    expect(task).toMatchObject({ status: "todo", completed: false });
    const url = `/api/tasks/${task.id}`;
    const patch = (data) => request.patch(url, { headers: API_HEADERS, data });

    const bad = await patch({ status: "waiting" });
    expect(bad.status()).toBe(400);
    expect((await bad.json()).code).toBe("invalid_status");
    expect((await patch({ status: "done", completed: false })).status()).toBe(400);
    expect((await patch({ status: "doing", timer: "start" })).status()).toBe(400);

    // 保留は開始できない
    expect((await (await patch({ status: "onhold" })).json()).task.status).toBe("onhold");
    const onHoldStart = await patch({ timer: "start" });
    expect(onHoldStart.status()).toBe(409);
    expect((await onHoldStart.json()).code).toBe("task_on_hold");

    // 手で進行中にすると計時が始まり、完了にすると終わる
    const doing = (await (await patch({ status: "doing" })).json()).task;
    expect(doing.sessions).toEqual([{ startedAt: expect.any(Number), endedAt: null }]);
    const done = (await (await patch({ status: "done" })).json()).task;
    expect(done).toMatchObject({ status: "done", completed: true });
    expect(done.sessions[0].endedAt).toEqual(expect.any(Number));
    expect(done.comment).toMatch(/^1回目: .+\n合計: .+$/);
    expect((await patch({ timer: "start" })).status()).toBe(409);

    // 読み込みでは書き出した状態を引き継ぐ（進行中は計時を持ち込まないので一時停止）
    const imported = await request.post("/api/tasks/import", {
      headers: API_HEADERS,
      data: { tasks: [{ text: "保留もの", status: "onhold" }, { text: "途中", status: "doing" }, { text: "古い", completed: true }] },
    });
    const byText = Object.fromEntries((await imported.json()).tasks.map((t) => [t.text, t]));
    expect(byText["保留もの"]).toMatchObject({ status: "onhold", completed: false });
    expect(byText["途中"]).toMatchObject({ status: "paused", completed: false });
    expect(byText["古い"]).toMatchObject({ status: "done", completed: true });
  });

  test("マイグレーション: 既存のタスクの状態を記録から推し量る", () => {
    const { DatabaseSync } = require("node:sqlite");
    const { openDatabase, MIGRATIONS } = require("../server/db");
    const file = path.join(__dirname, "..", "test-results", `migrate-${Date.now()}.db`);
    fs.mkdirSync(path.dirname(file), { recursive: true });

    // 状態の列が無かったころ（マイグレーション 6 まで）の DB を作る
    const old = new DatabaseSync(file);
    for (let v = 1; v <= 6; v++) old.exec(MIGRATIONS[v - 1]);
    old.exec("PRAGMA user_version = 6");
    old.exec("INSERT INTO users (email, password_hash, created_at) VALUES ('m@example.com', 'x', 0)");
    const insert = old.prepare("INSERT INTO tasks (id, user_id, text, completed, created_at) VALUES (?, 1, ?, ?, 0)");
    insert.run("done", "完了済み", 1);
    insert.run("doing", "進行中", 0);
    insert.run("paused", "記録あり", 0);
    insert.run("todo", "記録なし", 0);
    old.exec(`
      INSERT INTO task_sessions (task_id, started_at, ended_at) VALUES ('doing', 1, NULL);
      INSERT INTO task_sessions (task_id, started_at, ended_at) VALUES ('paused', 1, 2);
      INSERT INTO task_sessions (task_id, started_at, ended_at) VALUES ('done', 1, 2);
    `);
    old.close();

    const db = openDatabase(file);
    try {
      const rows = db.prepare("SELECT id, status, completed FROM tasks ORDER BY id").all();
      expect(rows.map((r) => [r.id, r.status, r.completed])).toEqual([
        ["doing", "doing", 0],
        ["done", "done", 1],
        ["paused", "paused", 0],
        ["todo", "todo", 0],
      ]);
      expect(() => db.exec("UPDATE tasks SET status = 'bogus' WHERE id = 'todo'")).toThrow();
    } finally {
      db.close();
      for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(file + suffix, { force: true });
    }
  });
});

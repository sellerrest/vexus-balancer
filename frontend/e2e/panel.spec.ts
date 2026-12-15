import { test, expect } from "@playwright/test";
import { readFileSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
const screenshots = resolve("..", "screenshots");
mkdirSync(screenshots, { recursive: true });

test.afterEach(async ({ page }) => {
  const response = await page.request.get("/api/state");
  if (response.status() !== 200) return;
  const state = await response.json();
  for (const kind of ["cores", "backends"])
    for (const item of state[kind]) {
      if (["E2E temporary core", "E2E temporary pool"].includes(item.name))
        await page.request.delete(`/api/${kind}/${item.id}`, {
          headers: { "X-Vexus-Request": "panel" },
        });
    }
});

test("real local node, all pages, node certificate editor and mobile layout", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto("/");
  await page.screenshot({
    path: resolve(screenshots, "00-login.png"),
    fullPage: true,
  });
  await page
    .getByLabel("Пароль", { exact: true })
    .fill(
      readFileSync(resolve("..", "data/admin-password.txt"), "utf8").trim(),
    );
  await page.getByRole("button", { name: "Войти в панель" }).click();
  await expect(
    page.getByRole("heading", { name: "Панель управления" }),
  ).toBeVisible();
  await expect(
    page.getByText("Local node · 01", { exact: true }).first(),
  ).toBeVisible();
  await page.screenshot({
    path: resolve(screenshots, "01-dashboard.png"),
    fullPage: true,
  });
  const tabs = [
    ["Статистика", "02-statistics.png"],
    ["Узлы", "03-nodes.png"],
    ["Ядра (Правила)", "04-cores.png"],
    ["Бекенды", "05-backends.png"],
  ];
  for (const [name, file] of tabs) {
    await page
      .locator("nav")
      .getByRole("button", { name: new RegExp(name.replace(/[()]/g, "\\$&")) })
      .click();
    await expect(
      page.getByRole("heading", { name, exact: true }),
    ).toBeVisible();
    await page.screenshot({ path: resolve(screenshots, file), fullPage: true });
  }
  await page.locator("nav").getByRole("button", { name: /Узлы/ }).click();
  await page.getByRole("button", { name: "Настроить Local node · 01" }).click();
  await expect(
    page.getByRole("heading", { name: "Редактировать узел" }),
  ).toBeVisible();
  await expect(page.getByLabel("Сертификат узла · PEM")).toHaveValue(
    /BEGIN CERTIFICATE/,
  );
  await page.screenshot({
    path: resolve(screenshots, "06-node-editor.png"),
    fullPage: true,
  });
  await page.getByRole("button", { name: "Сохранить", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Редактировать узел" }),
  ).not.toBeVisible();
  await page.locator("nav").getByRole("button", { name: /Ядра/ }).click();
  await page.getByRole("button", { name: "Настроить", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Настроить ядро" }),
  ).toBeVisible();
  await page.getByRole("button", { name: /HTTPS termination/ }).click();
  await page.screenshot({
    path: resolve(screenshots, "07-l7-tls-editor.png"),
    fullPage: true,
  });
  await page.getByRole("button", { name: "Отмена", exact: true }).click();
  await page
    .locator("nav")
    .getByRole("button", { name: /Бекенды/ })
    .click();
  await page
    .locator(".entity-card")
    .filter({
      has: page.getByRole("heading", { name: "Web upstreams", exact: true }),
    })
    .getByRole("button", { name: "Настроить", exact: true })
    .click();
  await page.screenshot({
    path: resolve(screenshots, "08-backend-editor.png"),
    fullPage: true,
  });
  await page.getByRole("button", { name: "Отмена", exact: true }).click();
  await page
    .locator("nav")
    .getByRole("button", { name: "Главная", exact: true })
    .click();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator(".sidebar")).not.toBeInViewport();
  const dismiss = page.getByRole("button", { name: "Закрыть уведомление" });
  if (await dismiss.isVisible()) await dismiss.click();
  await expect(
    page.getByRole("heading", { name: "Панель управления" }),
  ).toBeVisible();
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(390);
  await page.screenshot({
    path: resolve(screenshots, "09-mobile.png"),
    fullPage: true,
    animations: "disabled",
  });
  await page.getByRole("button", { name: "Открыть меню" }).click();
  await expect(page.locator(".sidebar")).toBeInViewport();
  expect(errors).toEqual([]);
});

test("create and delete a backend and a ruleset through real forms", async ({
  page,
}) => {
  await page.goto("/");
  await page
    .getByLabel("Пароль", { exact: true })
    .fill(
      readFileSync(resolve("..", "data/admin-password.txt"), "utf8").trim(),
    );
  await page.getByRole("button", { name: "Войти в панель" }).click();
  await expect(
    page.getByRole("heading", { name: "Панель управления" }),
  ).toBeVisible();
  await page
    .locator("nav")
    .getByRole("button", { name: /Бекенды/ })
    .click();
  await page
    .getByRole("button", { name: "Создать backend", exact: true })
    .first()
    .click();
  await page.getByLabel("Название backend").fill("E2E temporary pool");
  await page
    .getByLabel("Адрес сервера", { exact: true })
    .fill("127.0.0.1:18080");
  await page.getByLabel("Алгоритм балансировки").selectOption("ip-hash");
  await page.getByLabel("Период привязки IP, сек").fill("120");
  await page.getByRole("button", { name: "Сохранить", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "E2E temporary pool", exact: true }),
  ).toBeVisible();
  await page.locator("nav").getByRole("button", { name: /Ядра/ }).click();
  await page
    .getByRole("button", { name: "Создать ядро", exact: true })
    .first()
    .click();
  await page.getByLabel("Название конфигурации").fill("E2E temporary core");
  await page
    .getByRole("button", { name: "Создать слушатель", exact: true })
    .click();
  await page
    .getByRole("combobox", { name: "Режим", exact: true })
    .selectOption("l7-http");
  await page.getByLabel("Название", { exact: true }).fill("Test HTTP");
  await page
    .getByRole("combobox", { name: "Backend", exact: true })
    .selectOption({ label: "E2E temporary pool" });
  await expect(page.getByLabel("Host", { exact: true })).toHaveCount(0);
  await expect(
    page.getByRole("combobox", { name: "HTTP-метод", exact: true }),
  ).toHaveCount(0);
  await page
    .getByRole("combobox", { name: "Протокол backend", exact: true })
    .selectOption("https");
  await page
    .getByRole("combobox", { name: /^ALPN backend/ })
    .selectOption("h2");
  await expect(
    page.getByRole("switch", { name: "Проверять сертификат backend" }),
  ).toHaveAttribute("aria-checked", "true");
  await page
    .getByRole("switch", { name: "Проверять сертификат backend" })
    .click();
  await page
    .getByLabel("TLS SNI backend", { exact: false })
    .fill("origin.example.com");
  await page.getByLabel("Префикс пути", { exact: true }).fill("/ws");
  await page.getByRole("button", { name: "Условие по заголовку" }).click();
  await page.getByRole("textbox", { name: "Имя заголовка" }).fill("Referer");
  await page
    .getByRole("textbox", { name: "Значение заголовка" })
    .fill("https://google.com/");
  await page.getByRole("button", { name: "Сохранить", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "E2E temporary core", exact: true }),
  ).toBeVisible();
  const saved = await page.request.get("/api/state");
  const core = (await saved.json()).cores.find(
    (item: { name: string }) => item.name === "E2E temporary core",
  );
  expect(core.listeners[0].routes[0]).toMatchObject({
    scheme: "https",
    alpn: "h2",
    tls_verify: false,
    tls_server_name: "origin.example.com",
    path: "/ws",
  });
  expect(core.listeners[0].routes[0]).not.toHaveProperty("host");
  expect(core.listeners[0].routes[0]).not.toHaveProperty("method");
  await page
    .locator(".entity-card")
    .filter({
      has: page.getByRole("heading", {
        name: "E2E temporary core",
        exact: true,
      }),
    })
    .getByRole("button", { name: "Настроить", exact: true })
    .click();
  await page.getByRole("switch", { name: "Расшифровывать TLS-трафик" }).click();
  await page
    .getByRole("combobox", { name: /^ALPN клиента/ })
    .selectOption("both");
  await page
    .getByLabel("Путь до сертификата (PEM)", { exact: true })
    .fill("/etc/tls/fullchain.pem");
  await page
    .getByLabel("Путь до приватного ключа", { exact: true })
    .fill("/etc/tls/privkey.pem");
  await page.screenshot({
    path: resolve(screenshots, "10-l7-http-https-alpn.png"),
    fullPage: true,
  });
  await page.getByRole("button", { name: "Сохранить", exact: true }).click();
  await page
    .getByRole("button", { name: "Удалить E2E temporary core", exact: true })
    .click();
  await page.getByRole("button", { name: "Удалить", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "E2E temporary core", exact: true }),
  ).not.toBeVisible();
  await page
    .locator("nav")
    .getByRole("button", { name: /Бекенды/ })
    .click();
  await page
    .getByRole("button", { name: "Удалить E2E temporary pool", exact: true })
    .click();
  await page.getByRole("button", { name: "Удалить", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "E2E temporary pool", exact: true }),
  ).not.toBeVisible();
});

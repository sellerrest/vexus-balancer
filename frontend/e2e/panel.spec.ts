import { test, expect } from "@playwright/test";
import { readFileSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
const screenshots = resolve("..", "screenshots");
mkdirSync(screenshots, { recursive: true });
async function login(page: any) {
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
}

test("three tabs, unified theme, node management and mobile layout", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await login(page);
  await expect(page.locator("nav").getByRole("button")).toHaveCount(3);
  await expect(page.locator("nav").getByText(/Бекенды|Ядра/)).toHaveCount(0);
  await page.screenshot({
    path: resolve(screenshots, "15-unified-dashboard.png"),
    fullPage: true,
  });
  for (const [name, file] of [
    ["Статистика", "16-unified-statistics.png"],
    ["Узлы", "17-unified-nodes.png"],
  ]) {
    await page
      .locator("nav")
      .getByRole("button", { name: new RegExp(name) })
      .click();
    await expect(
      page.getByRole("heading", { name, exact: true }),
    ).toBeVisible();
    await page.screenshot({ path: resolve(screenshots, file), fullPage: true });
  }
  await page.getByRole("button", { name: "Настроить Local node · 01" }).click();
  const dialog = page.getByRole("dialog", { name: "Редактировать узел" });
  await expect(dialog.getByLabel("Конфигурация ядра")).toHaveCount(0);
  await expect(dialog.getByLabel("Сертификат узла · PEM")).toHaveValue(
    /BEGIN CERTIFICATE/,
  );
  await page.screenshot({
    path: resolve(screenshots, "18-unified-node-settings.png"),
  });
  await dialog.getByRole("button", { name: "Сохранить", exact: true }).click();
  await expect(dialog).not.toBeVisible();
  await page.getByRole("button", { name: "Маршруты Local node · 01" }).click();
  await expect(page.getByRole("dialog", { name: "Каналы узла" })).toBeVisible();
  await page.screenshot({ path: resolve(screenshots, "19-node-channels.png") });
  await page
    .getByRole("button", { name: "Настройки канала HTTPS termination" })
    .click();
  const settings = page.getByRole("dialog", { name: "Настройки канала" });
  await expect(
    settings.getByLabel("Путь к сертификату", { exact: true }),
  ).not.toHaveValue("");
  await expect(settings.getByLabel("Входящий ALPN")).toBeVisible();
  await page.screenshot({
    path: resolve(screenshots, "20-channel-tls-settings.png"),
  });
  await settings.getByRole("button", { name: "Отмена", exact: true }).click();
  await page
    .locator("nav")
    .getByRole("button", { name: "Главная", exact: true })
    .click();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator(".sidebar")).not.toBeInViewport();
  const toast = page.getByRole("button", { name: "Закрыть уведомление" });
  if (await toast.isVisible()) await toast.click();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  await page.screenshot({
    path: resolve(screenshots, "21-unified-mobile.png"),
    fullPage: true,
  });
  await page.getByRole("button", { name: "Открыть меню" }).click();
  await expect(page.locator(".sidebar")).toBeInViewport();
  expect(errors).toEqual([]);
});

test("create an empty node and configure and delete its channel entirely through GUI", async ({
  page,
}) => {
  await login(page);
  const connection = JSON.parse(
    readFileSync(resolve("..", "node/data/connection.json"), "utf8"),
  );
  const headers = { "X-Vexus-Request": "panel" };
  let nodeID = "";
  let coreID = "";
  try {
    await page
      .getByRole("button", { name: "Добавить узел", exact: true })
      .first()
      .click();
    const node = page.getByRole("dialog", { name: "Добавить узел" });
    await node
      .getByLabel("Название узла", { exact: true })
      .fill("E2E GUI node");
    await node.getByLabel("IP-адрес узла", { exact: true }).fill("127.0.0.1");
    await node.getByLabel("Порт HTTPS API", { exact: true }).fill("19944");
    await node
      .getByLabel("API-ключ", { exact: false })
      .fill("e2e-disabled-node-no-real-key");
    await node.getByLabel("Сертификат узла · PEM").fill(connection.certificate);
    await node
      .getByRole("switch", { name: "Автоматический опрос узла" })
      .click();
    await node.getByRole("button", { name: "Сохранить", exact: true }).click();
    await expect(node).not.toBeVisible();
    let state = await (await page.request.get("/api/state")).json();
    nodeID = state.nodes.find((n: any) => n.name === "E2E GUI node").id;
    expect(state.nodes.find((n: any) => n.id === nodeID).core_id).toBe("");
    await page
      .getByRole("button", { name: "Добавить канал", exact: true })
      .click();
    const form = page.getByRole("dialog", { name: "Новый канал" });
    await form.getByLabel("Узел канала", { exact: true }).selectOption(nodeID);
    await form
      .getByLabel("Название канала", { exact: true })
      .fill("E2E TLS channel");
    await form
      .getByLabel("Режим канала", { exact: true })
      .selectOption("l7-http");
    await form.getByLabel("Входящий порт", { exact: true }).fill("18098");
    await form.getByLabel("Расшифровывать TLS", { exact: true }).check();
    await form
      .getByLabel("Путь к сертификату", { exact: true })
      .fill(resolve("..", "node/data/api-cert.pem"));
    await form
      .getByLabel("Путь к приватному ключу", { exact: true })
      .fill(resolve("..", "node/data/api-key.pem"));
    await form
      .getByLabel("Входящий ALPN", { exact: true })
      .selectOption("both");
    await form
      .getByLabel("Первый домен SNI", { exact: true })
      .fill("gui.vexus.test");
    await form
      .getByLabel("Адрес первой цели", { exact: true })
      .fill("127.0.0.1");
    await form.getByLabel("Порт первой цели", { exact: true }).fill("18080");
    await page.screenshot({
      path: resolve(screenshots, "22-create-channel.png"),
    });
    await form
      .getByRole("button", { name: "Создать и настроить маршруты" })
      .click();
    const rules = page.getByRole("dialog", { name: "Домены и цели" });
    await expect(rules).toBeVisible();
    await rules
      .getByText("HTTP, TLS и условия маршрута", { exact: false })
      .click();
    await rules
      .getByRole("combobox", { name: "Протокол backend", exact: true })
      .selectOption("https");
    await rules
      .getByRole("combobox", { name: "ALPN backend", exact: true })
      .selectOption("h1");
    await rules
      .getByLabel("Проверять сертификат backend", { exact: true })
      .uncheck();
    await rules
      .getByLabel("TLS SNI backend", { exact: true })
      .fill("origin.vexus.test");
    await rules.getByLabel("Префикс пути", { exact: true }).fill("/ws");
    await rules.getByRole("button", { name: "Условие по заголовку" }).click();
    await rules
      .getByLabel("Заголовок 1", { exact: true })
      .fill("X-Vexus-Location");
    await rules.getByLabel("Значение заголовка 1", { exact: true }).fill("eu");
    await rules.getByRole("button", { name: "Сохранить маршруты" }).click();
    await expect(rules).not.toBeVisible();
    state = await (await page.request.get("/api/state")).json();
    coreID = state.nodes.find((n: any) => n.id === nodeID).core_id;
    const saved = state.cores.find((c: any) => c.id === coreID).listeners[0];
    expect(saved).toMatchObject({
      name: "E2E TLS channel",
      tls: true,
      alpn: ["h2", "http/1.1"],
    });
    expect(saved.routes[0]).toMatchObject({
      sni: "gui.vexus.test",
      scheme: "https",
      alpn: "h1",
      tls_verify: false,
      path: "/ws",
      headers: { "X-Vexus-Location": "eu" },
    });
    await page.locator("nav").getByRole("button", { name: /Узлы/ }).click();
    await page
      .getByRole("button", { name: "Настроить E2E GUI node", exact: true })
      .click();
    await page
      .getByRole("dialog", { name: "Редактировать узел" })
      .getByRole("button", { name: "Сохранить", exact: true })
      .click();
    const managed = await (await page.request.get("/api/state")).json();
    expect(managed.nodes.find((n: any) => n.id === nodeID).core_id).toBe(
      coreID,
    );
    await page
      .getByRole("button", { name: "Маршруты E2E GUI node", exact: true })
      .click();
    const manager = page.getByRole("dialog", { name: "Каналы узла" });
    await manager
      .getByRole("button", {
        name: "Удалить канал E2E TLS channel",
        exact: true,
      })
      .click();
    await manager
      .getByRole("button", { name: "Удалить канал", exact: true })
      .click();
    await expect(
      manager.getByText("У узла пока нет каналов", { exact: true }),
    ).toBeVisible();
    await page.setViewportSize({ width: 320, height: 740 });
    expect(
      await manager.evaluate((e) => e.scrollWidth <= e.clientWidth + 1),
    ).toBe(true);
  } finally {
    if (nodeID)
      await page.request.delete(`/api/nodes/${nodeID}?force=true`, { headers });
    const state = await (await page.request.get("/api/state")).json();
    for (const c of state.cores)
      if (
        (c.id === coreID || c.name === "E2E GUI node") &&
        !state.nodes.some((n: any) => n.core_id === c.id)
      )
        await page.request.delete(`/api/cores/${c.id}`, { headers });
  }
});

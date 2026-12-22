import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

test("owner grants a channel, tenant isolation and policy enforcement, revoke access", async ({
  page,
  browser,
}) => {
  test.setTimeout(90000);
  const headers = { "X-Vexus-Request": "panel" };
  const suffix = Date.now().toString();
  const username = "e2e-tenant-" + suffix;
  const first = "tenant-http-" + suffix,
    second = "other-port-" + suffix;
  let tenantContext: Awaited<ReturnType<typeof browser.newContext>> | undefined;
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
  const read = async () => await (await page.request.get("/api/state")).json();
  const snapshot = (core: any, backends: any[]) => {
    const ids = new Set(
      core.listeners.flatMap((l: any) =>
        l.routes.map((r: any) => r.backend_id),
      ),
    );
    return backends.filter((b) => ids.has(b.id));
  };
  try {
    let state = await read();
    const node = state.nodes.find((n: any) => n.id === "local-demo");
    await page.request.post("/api/nodes/local-demo/check", { headers });
    state = await read();
    const core = state.cores.find(
      (c: any) =>
        c.id === state.nodes.find((n: any) => n.id === node.id).core_id,
    );
    const makePool = (id: string) => ({
      id,
      name: "E2E Tenant " + id,
      algorithm: "round-robin",
      hash_ttl: 3600,
      targets: [
        {
          id: "target",
          address: "127.0.0.1:18080",
          weight: 1,
          enabled: true,
          load_url: "",
          proxy_protocol: "none",
        },
      ],
    });
    const poolA = makePool("pool-a-" + suffix),
      poolB = makePool("pool-b-" + suffix);
    const listeners = [
      ...core.listeners,
      {
        id: first,
        name: "E2E Tenant HTTP",
        bind: "127.0.0.1:19081",
        mode: "l7-http",
        protocol: "tcp",
        routes: [
          { backend_id: poolA.id, headers: { "X-Tenant": "alpha" } },
          { sni: "owner-private.example", backend_id: poolA.id, headers: { "X-Tenant": "owner-only" } },
        ],
      },
      {
        id: second,
        name: "E2E Other Port",
        bind: "127.0.0.1:19082",
        mode: "l4-sni",
        protocol: "tcp",
        routes: [{ sni: "owner-l4.example", backend_id: poolB.id }],
      },
    ];
    const seeded = await page.request.put("/api/node-routing/local-demo", {
      headers,
      data: {
        original_core: core,
        original_backends: snapshot(core, state.backends),
        listeners,
        backends: [...snapshot(core, state.backends), poolA, poolB],
      },
    });
    expect(seeded.status()).toBe(200);
    await page.getByRole("button", { name: "Обновить", exact: true }).click();
    const graph = page.getByRole("region", { name: "Схема маршрутизации" });
    await expect(
      graph.getByRole("group", { name: "Цели E2E Tenant HTTP", exact: true }),
    ).toHaveCount(1);
    await expect(
      graph.getByRole("group", { name: "Цели E2E Other Port", exact: true }),
    ).toHaveCount(1);
    await expect(
      graph
        .getByRole("group", { name: "Цели E2E Tenant HTTP", exact: true })
        .locator(".topology-endpoint strong"),
    ).toHaveText("127.0.0.1:18080");
    await expect(
      graph
        .getByRole("group", { name: "Цели E2E Other Port", exact: true })
        .locator(".topology-endpoint strong"),
    ).toHaveText("127.0.0.1:18080");
    await page
      .locator("nav")
      .getByRole("button", { name: "Клиенты", exact: true })
      .click();
    await page
      .getByRole("button", { name: "Создать клиента", exact: true })
      .click();
    const create = page.getByRole("dialog", { name: "Создать клиента" });
    await create.getByLabel("Логин клиента", { exact: true }).fill(username);
    const resultPromise = page.waitForResponse(
      (r) => r.url().endsWith("/api/users") && r.request().method() === "POST",
    );
    await create
      .getByRole("button", { name: "Создать логин и пароль" })
      .click();
    const credentials = await (await resultPromise).json();
    const details = page.getByRole("dialog", { name: "Данные для входа" });
    await expect(details).toBeVisible();
    await details.getByRole("button", { name: "Готово", exact: true }).click();
    await page
      .getByRole("button", { name: "Выдать канал", exact: true })
      .click();
    const policy = page.getByRole("dialog", { name: "Выдать канал клиенту" });
    await policy
      .getByLabel("Входящий канал для клиента", { exact: true })
      .selectOption(node.id + "/" + first);
    await policy.getByLabel("Разрешённые SNI", { exact: true }).fill("client-one.example\n*.client-two.example");
    await policy.getByLabel("Лимит скорости канала, Мбит/с", { exact: true }).fill("20");
    await policy
      .getByRole("button", { name: "Разрешить заголовок", exact: true })
      .click();
    await policy
      .getByLabel("Разрешённый заголовок 1", { exact: true })
      .fill("X-Tenant");
    await policy
      .getByLabel("Значения заголовка 1", { exact: true })
      .fill("alpha");
    await policy
      .getByLabel("Разрешить частные и локальные IP целей", { exact: true })
      .check();
    await page.screenshot({
      path: resolve("..", "screenshots", "24-channel-access-policy.png"),
    });
    await policy
      .getByRole("button", { name: "Сохранить доступ", exact: true })
      .click();
    await expect(policy).not.toBeVisible();
    await page.screenshot({
      path: resolve("..", "screenshots", "23-owner-clients.png"),
    });
    tenantContext = await browser.newContext({
      viewport: { width: 1440, height: 1100 },
    });
    const tenant = await tenantContext.newPage();
    await tenant.goto("http://127.0.0.1:5173/");
    await tenant
      .getByLabel("Имя пользователя", { exact: true })
      .fill(credentials.username);
    await tenant
      .getByLabel("Пароль", { exact: true })
      .fill(credentials.password);
    await tenant.getByRole("button", { name: "Войти в панель" }).click();
    await expect(
      tenant.getByRole("heading", { name: "Панель управления" }),
    ).toBeVisible();
    await expect(tenant.locator("nav").getByRole("button")).toHaveCount(3);
    await expect(tenant.getByRole("button", { name: "Узлы", exact: true })).toHaveCount(0);
    await expect(tenant.getByText("Состояние узлов", { exact: false })).toHaveCount(0);
    await expect(tenant.getByText(node.name, { exact: true })).toHaveCount(0);
    await expect(
      tenant.getByRole("button", { name: "Добавить узел", exact: true }),
    ).toHaveCount(0);
    await expect(
      tenant.getByRole("button", { name: "Добавить канал", exact: true }),
    ).toHaveCount(0);
    await expect(
      tenant.getByText("Ресурсы панели", { exact: true }),
    ).toHaveCount(0);
    const ownGraph = tenant.getByRole("region", {
      name: "Схема маршрутизации",
    });
    await expect(ownGraph.locator(".topology-channel")).toHaveCount(1);
    await expect(ownGraph.locator(".topology-channel div > span")).toHaveCount(0);
    await expect(
      ownGraph.getByRole("group", { name: "Цели E2E Other Port", exact: true }),
    ).toHaveCount(0);
    const tenantState = await (await tenant.request.get("/api/state")).json();
    expect(JSON.stringify(tenantState)).not.toContain("E2E Other Port");
    expect(JSON.stringify(tenantState)).not.toContain("owner-private.example");
    expect(JSON.stringify(tenantState)).not.toContain("owner-only");
    expect(tenantState.cores[0].listeners[0].routes).toHaveLength(1);
    expect(tenantState.system).toBeNull();
    expect("certificate" in tenantState.nodes[0]).toBe(false);
    expect(tenantState.nodes[0].name).toBe("Выданные каналы");
    expect(tenantState.access[0].policy.bandwidth_mbps).toBe(20);
    expect((await tenant.request.get("/api/users")).status()).toBe(403);
    expect(
      (
        await tenant.request.put("/api/node-routing/local-demo", {
          headers,
          data: {},
        })
      ).status(),
    ).toBe(403);
    await tenant.screenshot({
      path: resolve("..", "screenshots", "25-tenant-dashboard.png"),
      fullPage: true,
    });
    await tenant.locator("nav").getByRole("button", { name: "Разрешённые SNI", exact: true }).click();
    const allowed = tenant.getByRole("region", { name: "Список разрешённых SNI" });
    await expect(allowed.getByRole("list", { name: "Разрешённые домены" }).getByRole("listitem")).toHaveCount(2);
    await allowed.getByRole("searchbox", { name: "Поиск разрешённых SNI" }).fill("client-two");
    await expect(allowed.getByRole("listitem")).toHaveCount(1);
    await expect(allowed.getByRole("listitem")).toContainText("*.client-two.example");
    await allowed.getByRole("searchbox", { name: "Поиск разрешённых SNI" }).fill("not-in-allowlist");
    await expect(allowed.getByText("По вашему запросу ничего не найдено.")).toBeVisible();
    await allowed.getByRole("searchbox", { name: "Поиск разрешённых SNI" }).fill("");
    await tenant.setViewportSize({ width: 320, height: 850 });
    expect(await tenant.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await tenant.setViewportSize({ width: 1440, height: 1100 });
    await tenant.locator("nav").getByRole("button", { name: "Главная", exact: true }).click();
    await ownGraph
      .getByRole("button", { name: "Настроить Любой SNI", exact: true })
      .click();
    const rules = tenant.getByRole("dialog", { name: "Домены и цели" });
    await expect(rules.locator(".tenant-policy")).toContainText("20 Мбит/с в каждую сторону");
    await expect(rules.getByLabel("Лимит скорости канала, Мбит/с", { exact: true })).toHaveCount(0);
    await expect(rules.locator(".tenant-policy")).not.toContainText("client-one.example");
    await expect(rules.locator(".tenant-policy")).not.toContainText("*.client-two.example");
    await expect(rules.locator(".domain-dialog-header")).not.toContainText("127.0.0.1:19081");
    await expect(
      rules.getByText("Ограничения канала", { exact: true }),
    ).toBeVisible();
    await expect(
      rules.getByRole("button", { name: "Настройки канала ↗", exact: true }),
    ).toHaveCount(0);
    await rules
      .getByText("HTTP, TLS и условия маршрута", { exact: false })
      .click();
    await expect(
      rules
        .getByRole("combobox", { name: "ALPN backend", exact: true })
        .locator("option"),
    ).toHaveCount(1);
    await expect(
      rules
        .getByRole("combobox", { name: "Значение заголовка 1", exact: true })
        .locator("option"),
    ).toHaveCount(2);
    await rules
      .getByLabel("Имена SNI правила 1", { exact: true })
      .fill("not-permitted.example");
    await rules.getByRole("button", { name: "Сохранить маршруты" }).click();
    await expect(rules.getByRole("alert")).toContainText("SNI");
    await rules.getByLabel("Имена SNI правила 1", { exact: true }).fill("");
    await rules.getByLabel("Вес цели 1 правила 1", { exact: true }).fill("3");
    await tenant.screenshot({
      path: resolve("..", "screenshots", "26-tenant-route-editor.png"),
    });
    await rules.getByRole("button", { name: "Сохранить маршруты" }).click();
    await expect(rules).not.toBeVisible();
    const updated = await (await tenant.request.get("/api/state")).json();
    const ownerAfterSave = await read();
    const shared = ownerAfterSave.cores.flatMap((c: any) => c.listeners).find((l: any) => l.id === first);
    expect(shared.routes).toHaveLength(2);
    expect(shared.routes[1].sni).toBe("owner-private.example");
    expect(shared.routes[1].headers["X-Tenant"]).toBe("owner-only");
    const cleared = await tenant.request.put("/api/channel-routes/local-demo/" + first, {
      headers, data: { revision: updated.access[0].revision, routes: [], backends: [] },
    });
    expect(cleared.status()).toBe(200);
    await tenant.reload();
    await ownGraph.locator(".topology-channel").click();
    await expect(rules.getByText("У вас пока нет маршрутов на этом порту.", { exact: false })).toBeVisible();
    await expect(rules.getByRole("button", { name: "Добавить домен", exact: true })).toBeVisible();
    await rules.getByRole("button", { name: "Закрыть редактор доменов" }).click();
    const emptyState = await (await tenant.request.get("/api/state")).json();
    const restored = await tenant.request.put("/api/channel-routes/local-demo/" + first, {
      headers, data: { revision: emptyState.access[0].revision, routes: updated.cores[0].listeners[0].routes, backends: updated.backends },
    });
    expect(restored.status()).toBe(200);
    const revokedAttempt = await tenant.request.put(
      "/api/channel-routes/local-demo/" + second,
      {
        headers,
        data: {
          revision: updated.access[0].revision,
          routes: updated.cores[0].listeners[0].routes,
          backends: updated.backends,
        },
      },
    );
    expect(revokedAttempt.status()).toBe(404);
    const l4Grant = await page.request.put("/api/access/local-demo/" + second, {
      headers,
      data: { user_id: credentials.id, policy: {
        allowed_sni: ["client-l4.example"], allowed_schemes: ["https"],
        allowed_alpn: ["h2"], allow_private_targets: true,
      } },
    });
    expect(l4Grant.status()).toBe(200);
    await tenant.getByRole("button", { name: "Обновить", exact: true }).click();
    await ownGraph.locator(".topology-channel").filter({ hasText: "E2E Other Port" }).click();
    await rules.getByRole("button", { name: "Добавить домен", exact: true }).click();
    await rules.getByLabel("Адрес цели 1 правила 1", { exact: true }).fill("127.0.0.1");
    await rules.getByLabel("Порт цели 1 правила 1", { exact: true }).fill("18080");
    const l4Saved = tenant.waitForResponse((r) => r.url().endsWith("/api/channel-routes/local-demo/" + second) && r.request().method() === "PUT");
    await rules.getByRole("button", { name: "Сохранить маршруты", exact: true }).click();
    expect((await l4Saved).status()).toBe(200);
    await expect(rules).not.toBeVisible();
    const l4State = await (await tenant.request.get("/api/state")).json();
    const l4 = l4State.cores.flatMap((c: any) => c.listeners).find((l: any) => l.id === second);
    expect(l4.routes[0].sni).toBe("client-l4.example");
    expect(l4.routes[0].alpn).toBe("auto");
    expect(l4.routes[0].scheme).toBe("http");
    const l4Owner = (await read()).cores.flatMap((c: any) => c.listeners).find((l: any) => l.id === second);
    expect(l4Owner.routes[0].sni).toBe("owner-l4.example");
    const revokeL4 = await page.request.delete("/api/access/local-demo/" + second, { headers });
    expect(revokeL4.status()).toBe(200);
    await page.getByRole("button", { name: "Отозвать", exact: true }).click();
    await page
      .getByRole("dialog", { name: "Отозвать доступ к каналу?" })
      .getByRole("button", { name: "Подтвердить" })
      .click();
    await expect(
      tenant.getByText("Нет выданных каналов", { exact: true }),
    ).toBeVisible({ timeout: 10000 });
    expect((await tenant.request.get("/api/state")).status()).toBe(200);
    // A delayed owner response must never repaint owner data after this browser
    // logs out and signs in as a tenant (including background statistics loads).
    await tenant.getByRole("button", { name: "Выйти", exact: true }).click();
    await tenant.getByLabel("Имя пользователя", { exact: true }).fill("admin");
    await tenant
      .getByLabel("Пароль", { exact: true })
      .fill(
        readFileSync(resolve("..", "data/admin-password.txt"), "utf8").trim(),
      );
    await tenant.getByRole("button", { name: "Войти в панель" }).click();
    await expect(
      tenant
        .locator("nav")
        .getByRole("button", { name: "Клиенты", exact: true }),
    ).toBeVisible();
    let captured!: () => void;
    let release!: () => void;
    let held = false;
    const capturedPromise = new Promise<void>((resolve) => {
      captured = resolve;
    });
    const releasePromise = new Promise<void>((resolve) => {
      release = resolve;
    });
    await tenant.route("**/api/state", async (route) => {
      if (held) {
        await route.continue();
        return;
      }
      held = true;
      const response = await route.fetch();
      captured();
      await releasePromise;
      await route.fulfill({ response });
    });
    await tenant.getByRole("button", { name: "Обновить", exact: true }).click();
    await capturedPromise;
    await tenant.getByRole("button", { name: "Выйти", exact: true }).click();
    await tenant
      .getByLabel("Имя пользователя", { exact: true })
      .fill(credentials.username);
    await tenant
      .getByLabel("Пароль", { exact: true })
      .fill(credentials.password);
    await tenant.getByRole("button", { name: "Войти в панель" }).click();
    await expect(
      tenant.getByRole("heading", { name: "Панель управления" }),
    ).toBeVisible();
    release();
    await expect(
      tenant.getByText("Нет выданных каналов", { exact: true }),
    ).toBeVisible();
    await expect(
      tenant
        .locator("nav")
        .getByRole("button", { name: "Клиенты", exact: true }),
    ).toHaveCount(0);
    await expect(
      tenant.getByText("Ресурсы панели", { exact: true }),
    ).toHaveCount(0);
    await tenant.setViewportSize({ width: 320, height: 740 });
    expect(
      await tenant.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
  } finally {
    if (tenantContext) await tenantContext.close();
    const users = await (await page.request.get("/api/users")).json();
    for (const user of users.users || [])
      if (user.username === username)
        await page.request.delete("/api/users/" + user.id, { headers });
    const state = await read();
    const node = state.nodes.find((n: any) => n.id === "local-demo");
    const core = node && state.cores.find((c: any) => c.id === node.core_id);
    if (core) {
      const listeners = core.listeners.filter(
        (l: any) => ![first, second].includes(l.id),
      );
      const ids = new Set(
        listeners.flatMap((l: any) => l.routes.map((r: any) => r.backend_id)),
      );
      await page.request.put("/api/node-routing/local-demo", {
        headers,
        data: {
          original_core: core,
          original_backends: snapshot(core, state.backends),
          listeners,
          backends: state.backends.filter((b: any) => ids.has(b.id)),
        },
      });
      await page.request.post("/api/nodes/local-demo/check", { headers });
    }
  }
});

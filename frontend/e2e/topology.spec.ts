import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

test("domain graph opens atomic rule editor, preserves shared pools and fits mobile", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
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
  const original = await (await page.request.get("/api/state")).json();
  const core = original.cores.find(
    (c: any) =>
      c.id === original.nodes.find((n: any) => n.id === "local-demo").core_id,
  );
  const headers = { "X-Vexus-Request": "panel" };
  const initialIDs = new Set(original.backends.map((b: any) => b.id));
  const sourceRoute = core.listeners.find((l: any) => l.id === "sni-demo").routes[0];
  const addedTarget = original.backends.find((b: any) => b.id === sourceRoute.backend_id).targets.length + 1;
  try {
    const graph = page.getByRole("region", { name: "Схема маршрутизации" });
    await graph.getByRole("button", { name: "Развернуть схему" }).click();
    await graph.screenshot({
      path: resolve("..", "screenshots", "12-domain-topology.png"),
    });
    await graph.getByLabel("Фильтр слушателя").selectOption("tcp :1062");
    await expect(
      graph.getByText("web.vexus.test", { exact: true }),
    ).toBeVisible();
    await graph
      .getByRole("button", { name: /Настроить web.vexus.test/ })
      .click();
    const editor = page.getByRole("dialog", { name: "Домены и цели" });
    await expect(editor).toBeVisible();
    await editor
      .getByLabel("Имена SNI правила 1", { exact: true })
      .fill("web.vexus.test, static.vexus.test");
    await editor
      .getByLabel("Балансировка правила 1", { exact: true })
      .selectOption("first-alive");
    await editor
      .getByRole("button", { name: "Ещё цель", exact: true })
      .first()
      .click();
    await editor
      .getByLabel(`Адрес цели ${addedTarget} правила 1`, { exact: true })
      .fill("127.0.0.1");
    await editor
      .getByLabel(`Порт цели ${addedTarget} правила 1`, { exact: true })
      .fill("18444");
    await expect(
      editor.getByLabel("PROXY цели 1 правила 1", { exact: true }),
    ).toHaveValue("none");
    await page.screenshot({
      path: resolve("..", "screenshots", "13-domain-rules.png"),
    });
    await editor.getByRole("button", { name: "Сохранить маршруты" }).click();
    await expect(editor).not.toBeVisible();
    const updated = await (await page.request.get("/api/state")).json();
    const routes = updated.cores
      .find((c: any) => c.id === core.id)
      .listeners.find((l: any) => l.id === "sni-demo").routes;
    expect(routes[0].sni).toBe("web.vexus.test, static.vexus.test");
    expect(routes[0].backend_id).not.toBe(routes[1].backend_id);
    expect(
      updated.backends.find((b: any) => b.id === routes[0].backend_id)
        .algorithm,
    ).toBe("first-alive");
    expect(
      updated.backends.find((b: any) => b.id === routes[1].backend_id),
    ).toMatchObject(
      original.backends.find((b: any) => b.id === routes[1].backend_id),
    );
    await expect(
      graph.getByText("web.vexus.test, static.vexus.test", { exact: true }),
    ).toBeVisible();
    for (const mode of ["Онлайн", "Трафик", "Состояние"])
      await graph.getByRole("button", { name: mode, exact: true }).click();
    await graph
      .getByRole("button", { name: /Настроить web.vexus.test/ })
      .click();
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(editor).toBeVisible();
    await expect(
      editor.getByLabel("Имена SNI правила 1", { exact: true }),
    ).toBeVisible();
    expect(
      await editor.evaluate((e) => e.scrollWidth <= e.clientWidth + 1),
    ).toBe(true);
    await page.screenshot({
      path: resolve("..", "screenshots", "14-domain-mobile.png"),
    });
    await page.setViewportSize({ width: 320, height: 740 });
    expect(
      await editor.evaluate((e) => e.scrollWidth <= e.clientWidth + 1),
    ).toBe(true);
    await editor
      .getByRole("button", { name: "Закрыть редактор доменов" })
      .click();
    await graph.getByRole("button", { name: "Свернуть схему" }).click();
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    ).toBe(true);
    await graph
      .getByRole("button", { name: /Настроить web.vexus.test/ })
      .click();
    await editor
      .getByLabel("Имена SNI правила 1", { exact: true })
      .fill("discard.test");
    await editor
      .getByRole("button", { name: "Закрыть редактор доменов" })
      .click();
    await expect(
      editor.getByText("Есть несохранённые изменения.", { exact: false }),
    ).toBeVisible();
    await editor
      .getByRole("button", { name: "Закрыть без сохранения" })
      .click();
    expect(errors).toEqual([]);
  } finally {
    await page.request.put(`/api/cores/${core.id}`, { headers, data: core });
    const state = await (await page.request.get("/api/state")).json();
    for (const pool of state.backends)
      if (!initialIDs.has(pool.id))
        await page.request.delete(`/api/backends/${pool.id}`, { headers });
    await page.request.post("/api/nodes/local-demo/check", { headers });
  }
});

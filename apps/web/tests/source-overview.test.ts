import assert from "node:assert/strict";
import { test } from "node:test";
import { chromium, expect } from "@playwright/test";
import { fakeApi, FIXTURE_AT, startWebServer, visit } from "./web-server.ts";

test("source overview separates empty responses from unchanged feeds and old articles", async () => {
  const source = {
    enabled: true, mode: "editorial", health: "ok", intervalMinutes: 60, lastFetchAt: FIXTURE_AT,
    lastOkAt: FIXTURE_AT, nextFetchAt: null, runs: 2, failed: 0, previousRuns: 0, previousFailed: 0,
    emptyReads: 0, unchangedReads: 0, detailFailures: 0, discoveries: 0, added: 0, bodyFailures: 0,
    bodyExample: null, scored: 0, listed: 0, selected: 0, selectedScored: 0, selectionRate: null,
  };
  const web = await startWebServer(fakeApi(async url => {
    if (url.pathname === "/api/admin/me") return { name: "管理员", csrf: "fixture", overview: true };
    if (url.pathname === "/api/admin/nav-counts") return {};
    if (url.pathname === "/api/admin/overview") return {
      enabled: true, days: 1, through: FIXTURE_AT, from: FIXTURE_AT, sampledAt: FIXTURE_AT,
      steps: [], worker: null, queue: null, queuedJobs: null, issues: null, backup: null,
      mail: null, storage: null, dailyHistory: null, budgets: [], costs: [],
      sources: [
        { ...source, id: "empty", name: "空白刊物", emptyReads: 2 },
        { ...source, id: "unchanged", name: "未变刊物", unchangedReads: 2 },
        { ...source, id: "old", name: "旧稿刊物" },
      ],
    };
  }));
  const browser = await chromium.launch({ channel: "chromium" });
  try {
    const page = await browser.newPage({ viewport: { width: 360, height: 800 } });
    await visit(page, web.origin + "/admin");
    const choices = page.getByLabel("信源状态");
    await choices.selectOption("empty");
    await expect(page.getByText("空白刊物")).toBeVisible();
    await expect(page.getByText("未变刊物")).toHaveCount(0);
    await expect(page.getByText("旧稿刊物")).toHaveCount(0);
    await choices.selectOption("quiet");
    await expect(page.getByText("未变刊物")).toBeVisible();
    await expect(page.getByText("旧稿刊物")).toBeVisible();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  } finally {
    await browser.close();
    await web.stop();
  }
});

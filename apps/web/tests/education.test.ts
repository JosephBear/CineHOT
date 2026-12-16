import assert from "node:assert/strict";
import { test } from "node:test";
import { chromium, expect } from "@playwright/test";
import type { GuideDraft } from "@aihot/contracts/education";
import { fakeApi, FIXTURE_AT, itemDetail, startWebServer, visit } from "./web-server.ts";

const guide = {
  slug: "editing", title: "剪辑 · 从反应镜头找到节奏", intro: "同一场对话，换一个剪切点。", direction: "editing",
  steps: ["标出停顿", "切换视点", "比较节奏"], count: 1, updatedAt: FIXTURE_AT,
};
const course = {
  id: "lesson", kind: "item", title: "剪辑公开课", summary: "对话场景的镜头选择。", source: "片场课堂",
  url: "https://example.org/lesson", at: FIXTURE_AT, format: "course", speaker: "李老师", level: "入门",
};
const topic = { slug: "film-education", name: "影像教育", groupName: "教学", total: 0, recent: 0, poolTotal: 0, definition: "课程、讲座、教学与作品复盘。" };

function api() {
  return fakeApi(url => {
    if (url.pathname === "/api/site/topics/film-education") return { topic, modules: {}, items: [], page: 1, pageSize: 20, pageCount: 1 };
    if (url.pathname === "/api/site/education") {
      const filters = Object.fromEntries(["kind", "direction", "source", "q", "days"].map(k => [k, url.searchParams.get(k) ?? ""]));
      const items = filters.q === "空" ? [] : Array.from({ length: 12 }, (_, i) => ({ ...course, id: "lesson-" + i, title: course.title + " " + i }));
      return { guides: [guide], sources: [course.source], filters, items, page: 1, pageCount: 1, total: items.length };
    }
    if (url.pathname === "/api/site/education/editing") return { ...guide, refs: [{ ...course, note: "先听声音" }], latest: [] };
    if (url.pathname === "/api/site/items/lesson-8") return itemDetail({ id: "lesson-8", title: "剪辑公开课 8" });
  });
}

test("the feature switch leaves the original topic usable and hides the education entry", async () => {
  const web = await startWebServer(api(), { EDUCATION_ENABLED: "false" });
  try {
    const response = await fetch(web.origin + "/topics/film-education");
    assert.equal(response.status, 200);
    assert.doesNotMatch(await response.text(), /影像教育资料库/);
    for (const path of ["/education", "/education/editing"]) {
      assert.equal((await fetch(web.origin + path)).status, 404);
    }
  } finally {
    await web.stop();
  }
});

test("on a phone and desktop, open teaching guides, search and return to the same filtered place", async () => {
  const web = await startWebServer(api(), { EDUCATION_ENABLED: "true" });
  const browser = await chromium.launch({ channel: "chromium" });
  try {
    for (const width of [360, 1280]) {
      const page = await browser.newPage({ viewport: { width, height: 720 }, reducedMotion: "reduce" });
      page.setDefaultTimeout(6000);
      await visit(page, web.origin + "/topics/film-education");
      await page.getByRole("link", { name: /影像教育资料库/ }).click();
      await expect(page.getByRole("heading", { name: "影像教育资料库" })).toBeVisible();
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await page.getByLabel("教学类型").selectOption("course");
      await page.getByLabel("创作方向").selectOption("editing");
      await page.getByLabel("来源", { exact: true }).selectOption(course.source);
      await page.getByLabel("时间范围").selectOption("30");
      await page.getByLabel("关键词").fill("空");
      await page.getByRole("button", { name: "筛选" }).click();
      await expect(page.getByText("暂时没有找到教学资料")).toBeVisible();
      await page.getByLabel("关键词").fill("对话");
      await page.getByRole("button", { name: "筛选" }).click();
      await expect(page.getByRole("link", { name: "剪辑公开课 8" })).toBeVisible();
      const filtered = page.url();
      assert.deepEqual(Object.fromEntries(new URL(filtered).searchParams), { kind: "course", direction: "editing", source: course.source, days: "30", q: "对话" });
      await page.getByRole("link", { name: new RegExp(guide.title) }).click();
      await expect(page.getByText("先听声音")).toBeVisible();
      await expect(page.getByRole("link", { name: "阅读原文" })).toHaveAttribute("href", course.url);
      await page.getByRole("button", { name: /资料库/ }).click();
      await expect(page).toHaveURL(filtered);
      await expect(page.getByLabel("关键词")).toHaveValue("对话");
      const link = page.getByRole("link", { name: "剪辑公开课 8" });
      await link.scrollIntoViewIfNeeded();
      const y = await page.evaluate(() => scrollY);
      assert.ok(y > 0);
      await link.click();
      await expect(page).toHaveURL(web.origin + "/items/lesson-8");
      await page.goBack();
      await expect(page).toHaveURL(filtered);
      await expect(link).toBeInViewport();
      await expect(page.getByLabel("创作方向")).toHaveValue("editing");
      await page.close();
    }
  } finally {
    await browser.close();
    await web.stop();
  }
});

test("the admin can reorder and preview a saved draft while public education is closed", async () => {
  let revision = 0;
  let csrf: string | undefined;
  let content: GuideDraft = {
    title: guide.title, intro: guide.intro, steps: ["准备", "练习", "比较"], direction: "editing",
    refs: [{ kind: "item", id: "first", note: "先看画面" }, { kind: "item", id: "second", note: "再听声音" }],
  };
  const api = fakeApi(async (url, res, req) => {
    if (url.pathname === "/api/auth/logout") return res.writeHead(204).end();
    if (url.pathname === "/api/admin/me") return { name: "编审", csrf: "fixture-token" };
    if (url.pathname === "/api/admin/nav-counts") return {};
    if (url.pathname === "/api/admin/education/editing/save") {
      csrf = String(req.headers["x-csrf-token"]);
      let body = "";
      for await (const chunk of req) body += chunk;
      content = JSON.parse(body).draft;
      return { revision: ++revision };
    }
    if (url.pathname === "/api/admin/education") {
      const refs = content.refs.map(r => ({ ...course, ...r, title: r.id === "first" ? "画面分析" : "声音分析" }));
      return {
        enabled: false, guides: [guide], editor: { slug: "editing", content, current: 0, hasDraft: revision > 0, revision, versions: [],
          preview: { ...guide, count: 2, refs, latest: [] } },
      };
    }
  });
  const web = await startWebServer(api, { EDUCATION_ENABLED: "false" });
  const browser = await chromium.launch({ channel: "chromium" });
  try {
    const page = await browser.newPage({ reducedMotion: "reduce" });
    page.setDefaultTimeout(6000);
    await visit(page, web.origin + "/admin/education?slug=editing");
    await expect(page.getByText(/资料库尚未开放/)).toBeVisible();
    await page.getByRole("button", { name: "上移" }).last().click();
    await expect(page.getByLabel("第 1 条阅读提示")).toHaveValue("再听声音");
    await page.getByRole("button", { name: "保存草稿并预览" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.locator("textarea").fill("改为先听后看");
    await dialog.getByRole("button", { name: "保存草稿" }).click();
    await expect(page.getByRole("heading", { name: "草稿预览" })).toBeVisible();
    await expect(page.locator("article ol a[href^='/items/']").first()).toHaveText("声音分析");
    assert.equal(csrf, "fixture-token");
    assert.equal(revision, 1);
    assert.deepEqual(content.refs.map(r => r.id), ["second", "first"]);
    const logout = page.getByRole("button", { name: "退出登录" });
    await expect(logout).toBeVisible();
    await page.setViewportSize({ width: 360, height: 720 });
    await expect(logout).toBeVisible();
    const submitted = page.waitForRequest(web.origin + "/api/auth/logout");
    await logout.click();
    assert.equal((await submitted).method(), "POST");
  } finally {
    await browser.close();
    await web.stop();
  }
});

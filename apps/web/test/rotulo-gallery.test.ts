import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { Browser, Page } from "playwright";
import { installWcag } from "./contrast.ts";
import { PRESETS, SCREENS, openScreen } from "./gallery.ts";
import { bundle, launch, type Bundle } from "./pwa.ts";

let browser: Browser;
let built: Bundle;
before(async () => { [browser, built] = await Promise.all([launch(), bundle()]); });
after(() => browser?.close());

/**
 * Every visible run of text on the page, including form values, placeholders and ::before/::after
 * content, measured against the colours actually painted behind it, plus sideways scroll. Disabled
 * controls are exempt, as WCAG 1.4.3 exempts inactive components.
 */
async function lowContrast(page: Page) {
  await installWcag(page);
  return page.evaluate(() => {
    const { parse, over, backdrop, opacity, ratio, large } = window.wcag;
    const shown = (element: Element) => element.getClientRects().length > 0 && getComputedStyle(element).visibility === "visible" && opacity(element) > 0 && !element.closest(":disabled,[aria-disabled=true]");
    const label = (element: Element, text: string) => `${element.tagName.toLowerCase()}${[...element.classList].slice(0, 2).map((name) => `.${name}`).join("")} "${text.trim().slice(0, 32)}"`;
    const failures = new Set<string>();
    const check = (element: Element, text: string, style: CSSStyleDeclaration) => {
      if (!text.trim()) return;
      const behind = backdrop(element, true);
      if (!behind) return;
      const ink = parse(style.color);
      const value = ratio(over([ink[0], ink[1], ink[2], ink[3] * opacity(element)], behind), behind);
      const needed = large(style) ? 3 : 4.5;
      if (value < needed - .005) failures.add(`${label(element, text)} ${value.toFixed(2)}:1 < ${needed}:1`);
    };
    for (const element of document.body.querySelectorAll("*")) {
      if (!shown(element) || element.closest("svg,script,style,noscript")) continue;
      check(element, [...element.childNodes].filter((node) => node.nodeType === Node.TEXT_NODE).map((node) => node.textContent ?? "").join(""), getComputedStyle(element));
      for (const pseudo of ["::before", "::after"] as const) {
        const style = getComputedStyle(element, pseudo);
        if (/^".+"$/.test(style.content)) check(element, style.content.slice(1, -1), style);
      }
      if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement || element instanceof HTMLSelectElement) {
        if (element instanceof HTMLInputElement && ["checkbox", "radio", "range", "color", "hidden"].includes(element.type)) continue;
        const value = element instanceof HTMLSelectElement ? element.selectedOptions[0]?.text ?? "" : element.value;
        if (value) check(element, value, getComputedStyle(element));
        else if ("placeholder" in element && element.placeholder) check(element, element.placeholder, getComputedStyle(element, "::placeholder"));
      }
    }
    const width = document.documentElement.scrollWidth;
    return [...failures, ...(width > innerWidth + 1 ? [`page is ${width}px wide in a ${innerWidth}px window`] : [])];
  });
}

/**
 * The design system's non-text rules: 2px corners except pills and circles, frames of 2px or more and
 * meter tracks at 3:1 against what surrounds them (WCAG 1.4.11). A frame around a fill that already
 * stands out at 3:1 is not the boundary, and header rules are page decoration, so neither is measured.
 */
async function nonTextFindings(page: Page) {
  await installWcag(page);
  return page.evaluate(() => {
    const { parse, over, backdrop, ratio } = window.wcag;
    const name = (element: Element) => `${element.tagName.toLowerCase()}${[...element.classList].slice(0, 2).map((c) => `.${c}`).join("")}`;
    const found = new Set<string>();
    for (const element of document.body.querySelectorAll("*")) {
      const box = element.getBoundingClientRect();
      if (!box.width || !box.height || element.closest("svg") || element.matches("input[type=checkbox],input[type=radio],img,svg")) continue;
      const style = getComputedStyle(element);
      if (style.visibility !== "visible") continue;
      const outside = backdrop(element.parentElement)!;
      const fill = parse(style.backgroundColor);
      const standsOut = fill[3] > 0 ? ratio(over(fill, outside), outside) : 1;
      const bordered = ["top", "right", "bottom", "left"].some((side) => parseFloat(style.getPropertyValue(`border-${side}-width`)) >= 1);
      const radius = parseFloat(style.borderTopLeftRadius);
      if ((bordered || standsOut > 1.02) && radius > 2.5 && radius < Math.min(box.width, box.height) / 2 - 1) found.add(`shape ${name(element)} radius ${radius}px`);
      for (const side of element.matches("header") || standsOut >= 3 ? [] : ["top", "right", "bottom", "left"]) {
        if (parseFloat(style.getPropertyValue(`border-${side}-width`)) < 2 || style.getPropertyValue(`border-${side}-style`) === "none") continue;
        const value = ratio(over(parse(style.getPropertyValue(`border-${side}-color`)), outside), outside);
        if (value < 3) found.add(`rule ${name(element)} ${side} ${value.toFixed(2)}:1`);
      }
      if (element.matches(".budget-track,[role=progressbar],meter,progress")) {
        const edge = parseFloat(style.borderTopWidth) >= 1 ? ratio(over(parse(style.borderTopColor), outside), outside) : 0;
        if (Math.max(standsOut, edge) < 3) found.add(`track ${name(element)} ${Math.max(standsOut, edge).toFixed(2)}:1`);
      }
    }
    return [...found];
  });
}

for (const preset of PRESETS) {
  test(`${preset}: every gallery screen keeps readable text, the design system's shapes and non-text contrast, and fits its window`, async () => {
    const report: string[] = [];
    for (const screen of SCREENS) {
      const view = await openScreen(browser, built, screen, preset);
      try {
        assert.equal(await view.page.locator("html").getAttribute("data-preset"), preset);
        for (const finding of [...await lowContrast(view.page), ...await nonTextFindings(view.page)]) report.push(`${screen.key} · ${finding}`);
        assert.deepEqual(view.errors, [], screen.key);
      } finally { await view.close(); }
    }
    assert.deepEqual(report, []);
  });
}

test("at 200% text on a 390px phone, no gallery screen scrolls sideways", async () => {
  const report: string[] = [];
  for (const screen of SCREENS) {
    const view = await openScreen(browser, built, screen, "original", "largest", { width: 390, height: 844 });
    try {
      const width = await view.page.evaluate(() => document.documentElement.scrollWidth);
      if (width > 391) report.push(`${screen.key} is ${width}px wide`);
      assert.deepEqual(view.errors, [], screen.key);
    } finally { await view.close(); }
  }
  assert.deepEqual(report, []);
});

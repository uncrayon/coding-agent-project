import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { Browser, Page } from "playwright";
import { PRESETS, SCREENS, openScreen } from "./gallery.ts";
import { bundle, launch, type Bundle } from "./pwa.ts";

let browser: Browser;
let built: Bundle;
before(async () => { [browser, built] = await Promise.all([launch(), bundle()]); });
after(() => browser?.close());

/**
 * Every visible run of text on the page, including form values, placeholders and ::before/::after
 * content, measured against the colours actually painted behind it. Disabled controls are exempt,
 * as WCAG 1.4.3 exempts inactive components.
 */
function lowContrast(page: Page) {
  return page.evaluate(() => {
    type RGBA = [number, number, number, number];
    const parse = (value: string): RGBA => {
      const [r = 0, g = 0, b = 0, a = 1] = (value.match(/[\d.]+/g) ?? []).map(Number);
      return [r, g, b, value.startsWith("rgba") || value.includes("/") ? a : 1];
    };
    const over = (top: RGBA, under: RGBA): RGBA => {
      const a = top[3] + under[3] * (1 - top[3]);
      return [0, 1, 2].map((i) => a ? (top[i]! * top[3] + under[i]! * under[3] * (1 - top[3])) / a : 0).concat(a) as RGBA;
    };
    const backdrop = (element: Element | null): RGBA | null => {
      const layers: RGBA[] = [];
      for (; element; element = element.parentElement) {
        const style = getComputedStyle(element);
        if (style.backgroundImage !== "none" && !style.backgroundImage.startsWith("url(")) return null;
        const fill = parse(style.backgroundColor);
        if (fill[3] > 0) layers.push(fill);
        if (fill[3] >= 1) break;
      }
      return layers.reduceRight<RGBA>((under, top) => over(top, under), [255, 255, 255, 1]);
    };
    const opacity = (element: Element | null) => {
      let value = 1;
      for (; element; element = element.parentElement) value *= Number(getComputedStyle(element).opacity);
      return value;
    };
    const luminance = ([r, g, b]: RGBA) => {
      const [R, G, B] = [r, g, b].map((channel) => { const c = channel / 255; return c <= .03928 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4; });
      return .2126 * R! + .7152 * G! + .0722 * B!;
    };
    const ratio = (a: RGBA, b: RGBA) => { const [x, y] = [luminance(a), luminance(b)]; return (Math.max(x, y) + .05) / (Math.min(x, y) + .05); };
    const large = (style: CSSStyleDeclaration) => { const size = parseFloat(style.fontSize); return size >= 24 || (size >= 18.66 && Number(style.fontWeight) >= 700); };
    const shown = (element: Element) => {
      if (!element.getClientRects().length) return false;
      const style = getComputedStyle(element);
      return style.visibility === "visible" && opacity(element) > 0 && !element.closest(":disabled,[aria-disabled=true]");
    };
    const label = (element: Element, text: string) => `${element.tagName.toLowerCase()}${[...element.classList].slice(0, 2).map((name) => `.${name}`).join("")} "${text.trim().slice(0, 32)}"`;

    const failures: string[] = [];
    let skipped = 0;
    const check = (element: Element, text: string, style: CSSStyleDeclaration) => {
      if (!text.trim() || /^[\s​]*$/.test(text)) return;
      const behind = backdrop(element);
      if (!behind) { skipped++; return; }
      const ink = parse(style.color);
      const painted = over([ink[0], ink[1], ink[2], ink[3] * opacity(element)], behind);
      const value = ratio(painted, behind);
      const needed = large(style) ? 3 : 4.5;
      if (value < needed - .005) failures.push(`${label(element, text)} ${value.toFixed(2)}:1 < ${needed}:1`);
    };
    for (const element of document.body.querySelectorAll("*")) {
      if (!shown(element) || element.closest("svg,script,style,noscript")) continue;
      const own = [...element.childNodes].filter((node) => node.nodeType === Node.TEXT_NODE).map((node) => node.textContent ?? "").join("");
      check(element, own, getComputedStyle(element));
      for (const pseudo of ["::before", "::after"] as const) {
        const style = getComputedStyle(element, pseudo);
        const content = style.content;
        if (content && content !== "none" && content !== "normal" && /^".+"$/.test(content)) check(element, content.slice(1, -1), style);
      }
      if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement || element instanceof HTMLSelectElement) {
        if (element instanceof HTMLInputElement && ["checkbox", "radio", "range", "color", "hidden"].includes(element.type)) continue;
        const value = element instanceof HTMLSelectElement ? element.selectedOptions[0]?.text ?? "" : element.value;
        if (value) check(element, value, getComputedStyle(element));
        else if ("placeholder" in element && element.placeholder) check(element, element.placeholder, getComputedStyle(element, "::placeholder"));
      }
    }
    const overflow = document.documentElement.scrollWidth > innerWidth + 1 ? [`page is ${document.documentElement.scrollWidth}px wide in a ${innerWidth}px window`] : [];
    return { failures: [...new Set(failures)].concat(overflow), skipped };
  });
}

/**
 * The design system's non-text rules: 2px corners except pills and circles, frames of 2px or more and
 * meter tracks at 3:1 against what surrounds them (WCAG 1.4.11). A frame around a fill that already
 * stands out at 3:1 is not the boundary, and header rules are page decoration, so neither is measured.
 */
function nonTextFindings(page: Page) {
  return page.evaluate(() => {
    type RGBA = [number, number, number, number];
    const parse = (value: string): RGBA => {
      const [r = 0, g = 0, b = 0, a = 1] = (value.match(/[\d.]+/g) ?? []).map(Number);
      return [r, g, b, value.startsWith("rgba") || value.includes("/") ? a : 1];
    };
    const over = (top: RGBA, under: RGBA): RGBA => {
      const a = top[3] + under[3] * (1 - top[3]);
      return [0, 1, 2].map((i) => a ? (top[i]! * top[3] + under[i]! * under[3] * (1 - top[3])) / a : 0).concat(a) as RGBA;
    };
    const backdrop = (element: Element | null): RGBA => {
      const layers: RGBA[] = [];
      for (; element; element = element.parentElement) {
        const fill = parse(getComputedStyle(element).backgroundColor);
        if (fill[3] > 0) layers.push(fill);
        if (fill[3] >= 1) break;
      }
      return layers.reduceRight<RGBA>((under, top) => over(top, under), [255, 255, 255, 1]);
    };
    const luminance = ([r, g, b]: RGBA) => {
      const [R, G, B] = [r, g, b].map((channel) => { const c = channel / 255; return c <= .03928 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4; });
      return .2126 * R! + .7152 * G! + .0722 * B!;
    };
    const ratio = (a: RGBA, b: RGBA) => { const [x, y] = [luminance(a), luminance(b)]; return (Math.max(x, y) + .05) / (Math.min(x, y) + .05); };
    const name = (element: Element) => `${element.tagName.toLowerCase()}${[...element.classList].slice(0, 2).map((c) => `.${c}`).join("")}`;
    const found = new Set<string>();
    for (const element of document.body.querySelectorAll("*")) {
      const box = element.getBoundingClientRect();
      if (!box.width || !box.height || element.closest("svg") || element.matches("input[type=checkbox],input[type=radio],img,svg")) continue;
      const style = getComputedStyle(element);
      if (style.visibility !== "visible") continue;
      const outside = backdrop(element.parentElement);
      const fill = parse(style.backgroundColor);
      const bordered = ["Top", "Right", "Bottom", "Left"].some((side) => parseFloat(style.getPropertyValue(`border-${side.toLowerCase()}-width`)) >= 1);
      const radius = parseFloat(style.borderTopLeftRadius);
      if ((bordered || (fill[3] > 0 && ratio(over(fill, outside), outside) > 1.02)) && radius > 2.5 && radius < Math.min(box.width, box.height) / 2 - 1)
        found.add(`shape ${name(element)} radius ${radius}px`);
      const filled = fill[3] > 0 && ratio(over(fill, outside), outside) >= 3;
      for (const side of element.matches("header") || filled ? [] : ["top", "right", "bottom", "left"]) {
        if (parseFloat(style.getPropertyValue(`border-${side}-width`)) < 2 || style.getPropertyValue(`border-${side}-style`) === "none") continue;
        const line = parse(style.getPropertyValue(`border-${side}-color`));
        const value = ratio(over(line, outside), outside);
        if (value < 3) found.add(`rule ${name(element)} ${side} ${value.toFixed(2)}:1`);
      }
      if (element.matches(".budget-track,[role=progressbar],meter,progress")) {
        const value = ratio(over(fill, outside), outside);
        const edge = parseFloat(style.borderTopWidth) >= 1 ? ratio(over(parse(style.borderTopColor), outside), outside) : 0;
        if (Math.max(value, edge) < 3) found.add(`track ${name(element)} ${Math.max(value, edge).toFixed(2)}:1`);
      }
    }
    return [...found];
  });
}

for (const preset of PRESETS) {
  test(`${preset}: every gallery screen keeps the design system's shape and non-text contrast`, async () => {
    const report: string[] = [];
    for (const screen of SCREENS) {
      const view = await openScreen(browser, built, screen, preset);
      try { report.push(...(await nonTextFindings(view.page)).map((finding) => `${screen.key} · ${finding}`)); } finally { await view.close(); }
    }
    assert.deepEqual(report, []);
  });
}

for (const preset of PRESETS) {
  test(`${preset}: every gallery screen keeps its text readable and fits its window`, async () => {
    const report: string[] = [];
    for (const screen of SCREENS) {
      const view = await openScreen(browser, built, screen, preset);
      try {
        assert.equal(await view.page.locator("html").getAttribute("data-preset"), preset);
        const { failures } = await lowContrast(view.page);
        report.push(...failures.map((failure) => `${screen.key} · ${failure}`));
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

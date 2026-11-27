import type { Page } from "playwright";

export type RGBA = [number, number, number, number];

export interface Wcag {
  parse(value: string): RGBA;
  over(top: RGBA, under: RGBA): RGBA;
  backdrop(element: Element | null, nullUnderGradient?: boolean): RGBA | null;
  effectiveOpacity(element: Element | null): number;
  ratio(a: RGBA, b: RGBA): number;
  large(style: CSSStyleDeclaration): boolean;
}

declare global {
  interface Window { wcag: Wcag }
}

export function installWcag(page: Page) {
  return page.evaluate(() => {
    const parse = (value: string): RGBA => {
      const [r = 0, g = 0, b = 0, a = 1] = (value.match(/[\d.]+/g) ?? []).map(Number);
      return [r, g, b, value.startsWith("rgba") || value.includes("/") ? a : 1];
    };
    const over = (top: RGBA, under: RGBA): RGBA => {
      const a = top[3] + under[3] * (1 - top[3]);
      return [0, 1, 2].map((i) => a ? (top[i]! * top[3] + under[i]! * under[3] * (1 - top[3])) / a : 0).concat(a) as RGBA;
    };
    const luminance = ([r, g, b]: RGBA) => {
      const [R, G, B] = [r, g, b].map((channel) => { const c = channel / 255; return c <= .03928 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4; });
      return .2126 * R! + .7152 * G! + .0722 * B!;
    };
    window.wcag = {
      parse,
      over,
      backdrop(element, nullUnderGradient = false) {
        const layers: RGBA[] = [];
        for (; element; element = element.parentElement) {
          const style = getComputedStyle(element);
          if (nullUnderGradient && style.backgroundImage !== "none" && !style.backgroundImage.startsWith("url(")) return null;
          const fill = parse(style.backgroundColor);
          if (fill[3] > 0) layers.push(fill);
          if (fill[3] >= 1) break;
        }
        return layers.reduceRight<RGBA>((under, top) => over(top, under), [255, 255, 255, 1]);
      },
      effectiveOpacity(element) {
        let value = 1;
        for (; element; element = element.parentElement) value *= Number(getComputedStyle(element).opacity);
        return value;
      },
      ratio(a, b) { const [x, y] = [luminance(a), luminance(b)]; return (Math.max(x, y) + .05) / (Math.min(x, y) + .05); },
      large(style) { const size = parseFloat(style.fontSize); return size >= 24 || (size >= 18.66 && Number(style.fontWeight) >= 700); },
    };
  });
}

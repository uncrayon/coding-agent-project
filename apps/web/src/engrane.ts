import { h } from "preact";

// Engrane: the painted cog and envelope (24-unit grid). The body is currentColor, the keyline and the envelope flap
// are --icon-keyline and the hard offset, 2 units down and right, is --icon-shadow. Rótulo presets set both tokens in
// apps/desktop/ui/rotulo.css; Classic leaves the offset transparent and the keyline in the body colour, so the icon is
// flat there (shell.css). Size comes from the button it sits in (--control-icon in Rótulo).
/** One <path>'s attributes, in the order they are written. */
export type EngranePath = Readonly<Record<string, string>>;

const line = { "stroke-width": "1.25", "stroke-linejoin": "round" };
const gear = (hole: string) => `M9.4 4.34L9.31 1.9A9.25 9.25 0 0 1 12.69 1.9L12.6 4.34A6.85 6.85 0 0 1 14.58 5.16L16.24 3.38A9.25 9.25 0 0 1 18.62 5.76L16.84 7.42A6.85 6.85 0 0 1 17.66 9.4L20.1 9.31A9.25 9.25 0 0 1 20.1 12.69L17.66 12.6A6.85 6.85 0 0 1 16.84 14.58L18.62 16.24A9.25 9.25 0 0 1 16.24 18.62L14.58 16.84A6.85 6.85 0 0 1 12.6 17.66L12.69 20.1A9.25 9.25 0 0 1 9.31 20.1L9.4 17.66A6.85 6.85 0 0 1 7.42 16.84L5.76 18.62A9.25 9.25 0 0 1 3.38 16.24L5.16 14.58A6.85 6.85 0 0 1 4.34 12.6L1.9 12.69A9.25 9.25 0 0 1 1.9 9.31L4.34 9.4A6.85 6.85 0 0 1 5.16 7.42L3.38 5.76A9.25 9.25 0 0 1 5.76 3.38L7.42 5.16A6.85 6.85 0 0 1 9.4 4.34Z${hole}`;
const envelope = "M3.35 5H18.65Q19.75 5 19.75 6.1V16.15Q19.75 17.25 18.65 17.25H3.35Q2.25 17.25 2.25 16.15V6.1Q2.25 5 3.35 5Z";
const evenodd = { "fill-rule": "evenodd" };
const offset = (d: string, rule = {}): EngranePath => ({ class: "engrane-offset", d, transform: "translate(2 2)", ...rule, fill: "var(--icon-shadow)", stroke: "var(--icon-shadow)", ...line });
const body = (d: string, rule = {}): EngranePath => ({ class: "engrane-body", d, ...rule, fill: "currentColor", stroke: "var(--icon-keyline)", ...line });

/** The paths of each icon, also serialized by design/rotulo/build.mjs for the design-system samples. */
export const ENGRANE = {
  // The offset's hole sits under the body's hole (and is a little wider), so the hole shows the ground, not the offset.
  settings: [offset(gear("M12.53 9A3.525 3.525 0 1 0 5.47 9A3.525 3.525 0 1 0 12.53 9Z"), evenodd), body(gear("M13.9 11A2.9 2.9 0 1 0 8.1 11A2.9 2.9 0 1 0 13.9 11Z"), evenodd)],
  // The flap takes --icon-flap where a Classic ground sets one, so it still reads as a cut in the flat icon.
  inbox: [
    offset(envelope),
    body(envelope),
    { class: "engrane-flap", d: "M3.2 6.2 11 12.2 18.8 6.2", fill: "none", stroke: "var(--icon-flap, var(--icon-keyline))", "stroke-width": "1.6", "stroke-linecap": "round", "stroke-linejoin": "round" },
  ],
} as const satisfies Record<string, readonly EngranePath[]>;
export type EngraneName = keyof typeof ENGRANE;

export function Engrane({ name }: { name: EngraneName }) {
  return h("svg", { class: "engrane", "data-icon": name, viewBox: "0 0 24 24", "aria-hidden": "true" }, ENGRANE[name].map((attrs) => h("path", attrs)));
}

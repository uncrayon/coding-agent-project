import { appearance, type Appearance } from "../src/appearance.ts";

type Assert<Valid extends true> = Valid;
export type ValidPreference = Assert<{ style: "quiet"; textSize: "largest"; spacing: "compact" } extends Appearance ? true : false>;
export type UnsupportedStyleIsRejected = Assert<{ kind: "style"; style: "sepia" } extends Parameters<typeof appearance.change>[0] ? false : true>;
export type PartialPreferenceIsRejected = Assert<{ style: "original" } extends Appearance ? false : true>;

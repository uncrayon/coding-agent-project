// The Worker's real route table, loaded in Node: src/index.ts bundled with the two runtime-only
// imports stubbed, so a test walks every entry the dispatcher has. Plus a sample path per entry,
// generated from its own pattern, so a new route is walked without editing a test.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Auth, Route } from "../src/scope.ts";

export interface Entry {
  method: string;
  path: RegExp;
  auth: Auth;
  writes: boolean;
}

export interface IndexModule {
  ROUTES: Route[];
  cookieHeader(value: string, maxAge: number, url: URL): string;
}

export async function loadIndex(): Promise<IndexModule> {
  const { build } = await import("esbuild");
  const out = mkdtempSync(join(tmpdir(), "cp-routes-"));
  try {
    await build({
      entryPoints: [join(import.meta.dirname, "../src/index.ts")],
      outfile: join(out, "index.mjs"),
      bundle: true,
      format: "esm",
      platform: "neutral",
      target: "es2022",
      external: ["node:*"],
      logLevel: "warning",
      plugins: [
        {
          name: "stubs",
          setup(b) {
            b.onResolve({ filter: /^(cloudflare:workers|alethio:web-assets)$/ }, (a) => ({ path: a.path, namespace: "stub" }));
            b.onLoad({ filter: /.*/, namespace: "stub" }, (a) => ({
              contents: a.path === "cloudflare:workers" ? "export class DurableObject {}" : 'export const ASSETS = {}; export const CSP = "";',
              loader: "js",
            }));
          },
        },
      ],
    });
    return (await import(pathToFileURL(join(out, "index.mjs")).href)) as IndexModule;
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

export const entries = (m: IndexModule): Entry[] => m.ROUTES.map(([method, path, auth, writes]) => ({ method, path, auth, writes }));

/**
 * Paths `re` matches, for the regex subset the table uses: literals and escapes, classes, groups,
 * alternation (every branch), `?` (with and without) and other quantifiers (fewest repeats). A
 * capturing group whose source is a key of `values` becomes that value instead.
 */
export function samplePaths(re: RegExp, values: Record<string, string> = {}): string[] {
  const src = re.source;
  let i = 0;
  const cross = (a: string[], b: string[]) => a.flatMap((x) => b.map((y) => x + y));
  const alt = (): string[] => {
    const out = seq();
    while (src[i] === "|") {
      i++;
      out.push(...seq());
    }
    return out;
  };
  const seq = (): string[] => {
    let out = [""];
    while (i < src.length && src[i] !== "|" && src[i] !== ")") {
      const atom = one();
      const q = src[i];
      const min = quantifier();
      if (atom === null) continue;
      const reps = atom.map((a) => a.repeat(min));
      out = cross(out, q === "?" ? ["", ...atom] : reps);
    }
    return out;
  };
  const one = (): string[] | null => {
    const c = src[i]!;
    if (c === "^" || c === "$") {
      i++;
      return null;
    }
    if (c === "(") {
      i++;
      const capturing = !src.startsWith("?:", i);
      if (!capturing) i += 2;
      const inner = i;
      const v = alt();
      const body = src.slice(inner, i);
      i++;
      return capturing && body in values ? [values[body]!] : v;
    }
    if (c === "[") {
      const end = src.indexOf("]", i + 1);
      const cls = src.slice(i + 1, end);
      i = end + 1;
      return [cls.startsWith("^") ? "x" : cls.startsWith("\\d") ? "0" : cls[0]!];
    }
    if (c === "\\") {
      const e = src[i + 1]!;
      i += 2;
      return [e === "d" ? "0" : e === "w" ? "a" : e];
    }
    i++;
    return [c === "." ? "x" : c];
  };
  const quantifier = (): number => {
    const c = src[i];
    if (c === "?" || c === "*") return i++, 0;
    if (c === "+") return i++, 1;
    if (c !== "{") return 1;
    const end = src.indexOf("}", i);
    const min = Number(src.slice(i + 1, end).split(",")[0]);
    i = end + 1;
    return min;
  };
  const paths = [...new Set(alt())];
  for (const p of paths) if (!re.test(p)) throw new Error(`sample ${p} does not match ${re}`);
  return paths;
}

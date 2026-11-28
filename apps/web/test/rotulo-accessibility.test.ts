import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { REQ1, SESSION_ULID } from "../../../packages/protocol/ts/test/events.ts";
import { installWcag } from "./contrast.ts";
import { fixture } from "./design-fixtures.ts";
import { PRESETS, SCREENS, openScreen } from "./gallery.ts";
import { node, signedIn } from "./login-fixtures.ts";
import { bundle, launch, open, type Bundle } from "./pwa.ts";
import type { Browser, Page } from "playwright";
let browser: Browser;
let built: Bundle;
before(async () => { [browser,built] = await Promise.all([launch(),bundle()]); });
after(() => browser?.close());
const presets = ["Original","Quiet","Low-light"] as const;
async function choose(page: Page, preset: typeof presets[number], largest=false) {
  await page.goto("/settings#general");
  await page.getByRole("radio",{name:new RegExp(`^${preset}`)}).check();
  if(largest) await page.getByLabel("Text size",{exact:true}).selectOption("largest");
  await page.waitForFunction(({style,largest})=>document.documentElement.dataset.preset===style && (!largest || document.documentElement.dataset.textSize==="largest"),{style:preset.toLowerCase(),largest});
}
async function fits(page: Page) {
  const width=await page.evaluate(()=>({viewport:innerWidth,page:document.documentElement.scrollWidth}));
  assert.ok(width.page<=width.viewport+1,JSON.stringify(width));
}
for(const preset of presets) {
  test(`${preset} keeps task content and recorded approval choices usable on desktop and phone`,async()=>{
    for(const viewport of [{width:1440,height:900},{width:390,height:844},{width:320,height:844}]) {
      const data=fixture();
      const choices=[{option_id:"one-off-47",kind:"allow_once",name:"Allow this command once"},{option_id:"no-93",kind:"reject_once",name:"Reject this request"}];
      data.events=(data.events??[]).map(event=>event.type==="approval_request"?{...event,payload:{request_id:REQ1,tool_call_id:"toolu_design",options:choices,raw:{}}}:event);
      data.reply={...data.reply,[`POST /api/sessions/${SESSION_ULID}/approvals`]:{status:200,body:{seq:12}}};
      const view=await open(browser,built,data,"/settings#general",viewport);
      try {
        await choose(view.page,preset,viewport.width===320);
        await view.page.goto(`/s/${SESSION_ULID}`);
        await view.page.getByTestId("approval-option").first().waitFor();
        assert.equal(await view.page.locator("html").getAttribute("data-preset"),preset.toLowerCase());
        await fits(view.page);
        if(viewport.width<900) {
          await view.page.locator(".conversation-bottom").waitFor();
          const timeline=await view.page.locator(".timeline").boundingBox();
          const composer=await view.page.locator(".conversation-bottom").boundingBox();
          assert.ok(timeline&&composer);
          assert.ok(composer.y>=timeline.y+timeline.height-1,"conversation controls follow the complete enlarged thread without overlap");
        }
        assert.match(await view.page.locator(".approval-command").innerText(),/pnpm vitest run packages\/payments --reporter=dot/);
        await view.page.goto(`/s/${SESSION_ULID}/approval/${REQ1}`);
        const allow=view.page.getByRole("button",{name:"Allow this command once",exact:true});
        await allow.scrollIntoViewIfNeeded();
        const bounds=await allow.boundingBox();
        assert.ok(bounds && bounds.y>=0 && bounds.y+bounds.height<=viewport.height+1,JSON.stringify(bounds));
        if(viewport.width<900) assert.ok(bounds.height>=44);
        await fits(view.page);
        await allow.click();
        assert.deepEqual(view.seen.filter(r=>r.method==="POST" && r.path.endsWith("/approvals")).map(r=>r.body),[{request_id:REQ1,option_id:"one-off-47"}]);
        assert.deepEqual(view.errors,[]);
      } finally {await view.close();}
    }
  });
}
test("a closed phone drawer stays out of keyboard navigation and restores focus when closed",async()=>{
 const view=await open(browser,built,fixture(),"/",{width:390,height:844});
 try {
  const drawer=view.page.locator("#sessions-drawer");
  assert.equal(await drawer.evaluate(element=>element.hasAttribute("inert")),true);
  const menu=view.page.getByRole("button",{name:"Open navigation",exact:true});
  await menu.click();
  assert.equal(await drawer.evaluate(element=>element.hasAttribute("inert")),false);
  await view.page.keyboard.press("Shift+Tab");
  assert.equal(await drawer.getByRole("link",{name:"Settings",exact:true}).evaluate(element=>element===document.activeElement),true);
  await view.page.keyboard.press("Tab");
  assert.equal(await drawer.getByRole("button",{name:"Close navigation",exact:true}).evaluate(element=>element===document.activeElement),true);
  await view.page.keyboard.press("Escape");
  assert.equal(await drawer.evaluate(element=>element.hasAttribute("inert")),true);
  assert.equal(await menu.evaluate(element=>element===document.activeElement),true);
  assert.deepEqual(view.errors,[]);
 } finally {await view.close();}
});
test("phone bottom navigation consumes its real height at 200 percent text",async()=>{
 const view=await open(browser,built,fixture(),"/settings#general",{width:320,height:844});
 try {
  await choose(view.page,"Original",true);
  await view.page.goto("/");
  await view.page.getByTestId("pending-banner").waitFor();
  const scroll=await view.page.locator(".phone-sessions-scroll").boundingBox();
  const nav=await view.page.getByRole("navigation",{name:"Main",exact:true}).boundingBox();
  assert.ok(scroll&&nav);
  assert.ok(scroll.y+scroll.height<=nav.y+1,"session list never scrolls behind the navigation");
  assert.ok(nav.y+nav.height<=845);
  await fits(view.page);
  assert.deepEqual(view.errors,[]);
 } finally {await view.close();}
});

test("picker names stay stable when the visible selection marker changes",async()=>{
 const view=await open(browser,built,fixture(),"/new",{width:390,height:844});
 try {
  const machines=view.page.getByRole("radiogroup",{name:"Machine",exact:true});
  const laptop=machines.getByRole("radio",{name:"laptop",exact:true});
  await laptop.click();
  assert.equal(await laptop.isChecked(),true);
  const any=machines.getByRole("radio",{name:"Any capable machine",exact:true});
  await any.click();
  assert.equal(await any.isChecked(),true);
  assert.equal(await laptop.isChecked(),false);
  assert.deepEqual(view.errors,[]);
 } finally {await view.close();}
});

for(const preset of presets) {
  test(`${preset} settings navigation keeps every label, including the current section, readable on the rail`,async()=>{
    const view=await open(browser,built,fixture(),"/settings#general",{width:1440,height:900});
    try {
      await choose(view.page,preset);
      await view.page.locator(".settings-navigation [aria-current=page]").waitFor();
      await installWcag(view.page);
      const labels=await view.page.locator(".settings-navigation").evaluate(nav=>{
        const { parse, over, backdrop, ratio } = window.wcag;
        return [...nav.children].filter(element=>element instanceof HTMLElement&&element.innerText.trim()&&element.getClientRects().length).map(element=>{
          const behind=backdrop(element)!;
          return {label:(element as HTMLElement).innerText.trim(),current:element.getAttribute("aria-current")==="page",ratio:ratio(over(parse(getComputedStyle(element).color),behind),behind)};
        });
      });
      assert.ok(labels.some(label=>label.current),JSON.stringify(labels));
      assert.deepEqual(labels.filter(label=>label.ratio<4.5).map(label=>`${label.label}: ${label.ratio.toFixed(2)}:1`),[]);
      assert.deepEqual(view.errors,[]);
    } finally {await view.close();}
  });
}

async function contrasts(page: Page, selector: string, property: "color" | "backgroundColor" | "borderTopColor") {
  await installWcag(page);
  return page.locator(selector).evaluateAll((elements, property) => {
    const { parse, over, backdrop, ratio } = window.wcag;
    return elements.filter((element) => element.getClientRects().length).map((element) => {
      const behind = backdrop(element.parentElement)!;
      return { label: element.closest("a")?.textContent?.trim().slice(0, 40) ?? "", ratio: ratio(over(parse(getComputedStyle(element)[property]), behind), behind) };
    });
  }, property);
}

for(const preset of presets) {
  test(`${preset} sidebar status glyphs and machine dots stand out from the rail`,async()=>{
    const data=fixture();
    data.nodes=data.nodes!.map((node,index)=>index===1?{...node,online:false}:node);
    const view=await open(browser,built,data,"/settings#general",{width:1440,height:900});
    try {
      await choose(view.page,preset);
      await view.page.goto("/");
      await view.page.locator(".sidebar-machines .dot").first().waitFor();
      const glyphs=await contrasts(view.page,".app-sidebar .sidebar-session:not([aria-current=page]) .status-glyph","color");
      const online=await contrasts(view.page,".sidebar-machines .dot.on","backgroundColor");
      const offline=await contrasts(view.page,".sidebar-machines .dot:not(.on)","borderTopColor");
      assert.ok(glyphs.length>=4&&online.length===1&&offline.length===1,JSON.stringify({glyphs,online,offline}));
      const weak=[...glyphs.map(g=>({...g,kind:"glyph"})),...online.map(d=>({...d,kind:"online dot"})),...offline.map(d=>({...d,kind:"offline dot outline"}))].filter(item=>item.ratio<3);
      assert.deepEqual(weak.map(item=>`${item.kind} ${item.label}: ${item.ratio.toFixed(2)}:1`),[]);
      const shape=await view.page.locator(".sidebar-machines .dot:not(.on)").evaluate(dot=>({fill:getComputedStyle(dot).backgroundColor,border:parseFloat(getComputedStyle(dot).borderTopWidth)}));
      assert.ok(/rgba\(.*, 0\)$/.test(shape.fill)&&shape.border>=1,`offline dot is a visible hollow ring, not only another colour: ${JSON.stringify(shape)}`);
      assert.deepEqual(view.errors,[]);
    } finally {await view.close();}
  });
  test(`${preset} settings rail fills the window height while the page scrolls`,async()=>{
    const view=await open(browser,built,fixture(),"/settings#general",{width:1440,height:900});
    try {
      await choose(view.page,preset);
      for(const scroll of ["top","bottom"] as const) {
        await view.page.evaluate(where=>scrollTo(0,where==="top"?0:document.documentElement.scrollHeight),scroll);
        await view.page.waitForTimeout(50);
        const rail=await view.page.locator(".settings-navigation").boundingBox();
        assert.ok(rail&&rail.y<=1&&rail.y+rail.height>=899,`${scroll}: ${JSON.stringify(rail)}`);
      }
      assert.deepEqual(view.errors,[]);
    } finally {await view.close();}
  });
}

test("on a phone, every model group in New task shows in full without a hidden inner scroll",async()=>{
  for(const width of [320,390]) {
    const data=fixture();
    data.nodes=[node({name:"laptop",gateway:{"deepseek-flash":true,"openrouter/qwen3-coder":false},logins:signedIn()})];
    const view=await open(browser,built,data,"/new",{width,height:844});
    try {
      await view.page.locator("[data-testid=pick-harness] [data-value=codex]").click();
      await view.page.locator("[data-testid=model-group][data-source=openai]").waitFor();
      const box=await view.page.locator("[data-testid=pick-model] .picker-options").evaluate(list=>({groups:list.querySelectorAll("[data-testid=model-group]").length,scroll:list.scrollHeight,client:list.clientHeight}));
      assert.ok(box.groups>=2,JSON.stringify(box));
      assert.ok(box.scroll<=box.client+1,`${width}px: ${JSON.stringify(box)}`);
      assert.deepEqual(view.errors,[]);
    } finally {await view.close();}
  }
});

async function markedBeyondColour(page: Page, chosen: string, other: string) {
  return page.evaluate(([chosen, other]) => {
    const cue = (selector: string) => {
      const element = document.querySelector(selector);
      if (!element) throw new Error(`missing ${selector}`);
      const style = getComputedStyle(element);
      const marks = ["::before", "::after"].map((pseudo) => getComputedStyle(element, pseudo).content).join("") + element.textContent;
      return { underline: style.textDecorationLine.includes("underline"), check: marks.includes("✓"), edge: Math.max(...["Top", "Right", "Bottom", "Left"].map((side) => parseFloat(style.getPropertyValue(`border-${side.toLowerCase()}-width`)))), inset: style.boxShadow.includes("inset") };
    };
    const [a, b] = [cue(chosen!), cue(other!)];
    return (a.underline && !b.underline) || (a.check && !b.check) || a.edge >= b.edge + 1 || (a.inset && !b.inset);
  }, [chosen, other]);
}

for(const preset of presets) {
  test(`${preset} shows the current tab, filter and choice with more than colour`,async()=>{
    const cases: [string, string, string, string?][] = [
      ["/machines", ".tabs .tab.on", ".tabs .tab:not(.on)"],
      [`/trees/${SESSION_ULID}`, "[role=tab][aria-selected=true]", "[role=tab][aria-selected=false]"],
      [`/s/${SESSION_ULID}/events`, ".event-filter[aria-pressed=true]", ".event-filter[aria-pressed=false]"],
      ["/", ".session-filters button[aria-pressed=true]", ".session-filters button[aria-pressed=false]"],
      ["/settings#pairing", "[data-testid=pair-kind] [aria-checked=true]", "[data-testid=pair-kind] [aria-checked=false]"],
      ["/inbox", ".sidebar-action[aria-current=page]", ".sidebar-action:not([aria-current])"],
    ];
    const view=await open(browser,built,fixture(),"/settings#general",{width:1440,height:900});
    try {
      await choose(view.page,preset);
      const plain: string[] = [];
      for(const [path,chosen,other] of cases) {
        await view.page.goto(path);
        await view.page.locator(chosen).first().waitFor();
        if(!(await markedBeyondColour(view.page,chosen,other))) plain.push(`${path} ${chosen}`);
      }
      assert.deepEqual(plain,[]);
      assert.deepEqual(view.errors,[]);
    } finally {await view.close();}
  });
}

async function inkContrast(page: Page, selector: string) {
  const shots = await Promise.all((await page.locator(selector).all()).map((glyph) => glyph.screenshot({ animations: "disabled" })));
  await installWcag(page);
  return page.evaluate(async (images) => Promise.all(images.map(async (b64) => {
    const image = new Image();
    image.src = `data:image/png;base64,${b64}`;
    await image.decode();
    const canvas = Object.assign(document.createElement("canvas"), { width: image.width, height: image.height });
    const context = canvas.getContext("2d")!;
    context.drawImage(image, 0, 0);
    const { data } = context.getImageData(0, 0, image.width, image.height);
    const pixel = (i: number): [number, number, number, number] => [data[i]!, data[i + 1]!, data[i + 2]!, 1];
    const corner = pixel(0);
    let best = 1;
    for (let i = 0; i < data.length; i += 4) best = Math.max(best, window.wcag.ratio(pixel(i), corner));
    return best;
  })), shots.map((shot) => shot.toString("base64")));
}

for(const preset of presets) {
  test(`${preset} running and not-started glyphs render at 3:1`,async()=>{
    const view=await open(browser,built,fixture(),"/settings#general",{width:1440,height:900});
    try {
      await choose(view.page,preset);
      const weak: string[] = [];
      for(const [path,selector] of [["/",".status-glyph[data-state=running]"],[`/high/s/${SESSION_ULID}`,".high-step-glyph"]] as const) {
        await view.page.goto(path);
        await view.page.locator(selector).first().waitFor();
        for(const [i,value] of (await inkContrast(view.page,selector)).entries()) if(value<3) weak.push(`${path} ${selector}#${i} ${value.toFixed(2)}:1`);
      }
      assert.deepEqual(weak,[]);
    } finally {await view.close();}
  });
}

test("a blocked board task wears the blocked colour, not the failed one",async()=>{
  const view=await open(browser,built,fixture(),"/settings#general",{width:1440,height:900});
  try {
    await choose(view.page,"Original");
    await view.page.goto(`/trees/${SESSION_ULID}`);
    await view.page.getByTestId("tab-board").click();
    const pill=view.page.locator("[data-testid=board-task][data-status=blocked] .pill");
    assert.equal((await pill.innerText()).trim(),"blocked");
    assert.equal(await pill.evaluate(p=>getComputedStyle(p).color),"rgb(134, 58, 14)");
    assert.deepEqual(view.errors,[]);
  } finally {await view.close();}
});

test("reading preferences line up side by side with no stray rules",async()=>{
  const view=await open(browser,built,fixture(),"/settings#general",{width:1440,height:900});
  try {
    await view.page.getByLabel("Spacing",{exact:true}).waitFor();
    const [size,spacing]=await Promise.all(["Text size","Spacing"].map(name=>view.page.getByLabel(name,{exact:true}).boundingBox()));
    assert.ok(size&&spacing);
    assert.equal(Math.round(size.y),Math.round(spacing.y));
    const rules=await view.page.locator(".appearance-classic, .appearance-reading>label").evaluateAll(rows=>rows.map(row=>getComputedStyle(row).borderBottomWidth));
    assert.deepEqual(rules,["0px","0px","0px"]);
  } finally {await view.close();}
});

test("on a phone, a decision with two choices gives each a full-width button",async()=>{
  const view=await open(browser,built,fixture(),`/s/${SESSION_ULID}/approval/${REQ1}`,{width:390,height:844});
  try {
    await view.page.getByTestId("approval-option").first().waitFor();
    const widths=await view.page.getByTestId("approval-option").evaluateAll(buttons=>buttons.map(b=>[Math.round(b.getBoundingClientRect().width),Math.round(b.parentElement!.clientWidth-parseFloat(getComputedStyle(b.parentElement!).paddingLeft)-parseFloat(getComputedStyle(b.parentElement!).paddingRight))]));
    assert.deepEqual(widths.map(([button,row])=>button===row),[true,true],JSON.stringify(widths));
    assert.deepEqual(view.errors,[]);
  } finally {await view.close();}
});

test("High level shows each helper's and step's own state glyph",async()=>{
  const data=fixture();
  const tree=data.reply![`GET /api/trees/${SESSION_ULID}`]!.body as { agents: { pending_approvals: number }[] };
  tree.agents[0]!.pending_approvals=1;
  const view=await open(browser,built,data,"/settings#general",{width:1440,height:900});
  try {
    await choose(view.page,"Original");
    await view.page.goto(`/high/s/${SESSION_ULID}`);
    await view.page.getByTestId("high-plan-step").first().waitFor();
    const waiting=view.page.locator(".high-helper .high-step-glyph",{hasText:"◆"}).first();
    assert.notEqual(await waiting.evaluate(g=>getComputedStyle(g).webkitTextFillColor),"rgba(0, 0, 0, 0)","a helper waiting on a decision shows ◆, not the running ring");
    const blocked=view.page.locator("[data-testid=high-plan-step][data-status=blocked] .high-step-glyph");
    assert.equal(await blocked.innerText(),"○");
    assert.equal(await blocked.evaluate(g=>getComputedStyle(g).color),"rgb(134, 58, 14)");
  } finally {await view.close();}
});

test("on a phone, the High level Stop button is a full touch target",async()=>{
  const view=await open(browser,built,fixture(),"/settings#general",{width:390,height:844});
  try {
    await choose(view.page,"Original");
    await view.page.goto(`/high/s/${SESSION_ULID}`);
    const stop=view.page.locator(".high-header .btn",{hasText:"Stop"}).first();
    await stop.waitFor();
    assert.ok(((await stop.boundingBox())?.height??0)>=44);
  } finally {await view.close();}
});

test("between 761 and 899px the Settings rail does not push the content a screen down",async()=>{
  const view=await open(browser,built,fixture(),"/settings#general",{width:820,height:1000});
  try {
    await choose(view.page,"Original");
    await view.page.evaluate(()=>scrollTo(0,0));
    const rail=await view.page.locator(".settings-navigation").boundingBox();
    assert.ok(rail&&rail.height<500,JSON.stringify(rail));
  } finally {await view.close();}
});

for(const preset of presets) test(`${preset} meters keep 2px corners`,async()=>{
  const view=await open(browser,built,fixture(),"/settings#general",{width:1440,height:900});
  try {
    await choose(view.page,preset);
    const round: string[]=[];
    for(const [path,selector] of [[`/high/s/${SESSION_ULID}`,".high-task progress"],[`/s/${SESSION_ULID}`,".session-budget-track"],[`/trees/${SESSION_ULID}`,".budget-track"]] as const) {
      await view.page.goto(path);
      await view.page.locator(selector).first().waitFor();
      for(const r of await view.page.locator(selector).evaluateAll(els=>els.map(e=>parseFloat(getComputedStyle(e).borderTopLeftRadius)))) if(r>2) round.push(`${selector} ${r}px`);
    }
    assert.deepEqual(round,[]);
  } finally {await view.close();}
});

test("raw event column headings sit over their columns",async()=>{
  const view=await open(browser,built,fixture(),`/s/${SESSION_ULID}/events`,{width:1440,height:900});
  try {
    await view.page.getByTestId("event-row").first().waitFor();
    const lefts=await view.page.evaluate(()=>[".event-table-head",".event-columns:not(.event-table-head)"].map(s=>[...document.querySelector(s)!.children].map(c=>Math.round(c.getBoundingClientRect().left))));
    assert.deepEqual(lefts[0],lefts[1]);
  } finally {await view.close();}
});

// One control scale: controls that share a row (the same flex or grid parent, the composer bar or the page header)
// are one height, and controls of one kind (filled and outlined buttons, filters, tabs, pickers) share one padding and
// type size; on a phone every button is a full touch target and the decision buttons are a step larger.
async function buttonFindings(page: Page, phone: boolean) {
  return page.evaluate((phone) => {
    const name = (element: Element) => `${element.tagName.toLowerCase()}${[...element.classList].slice(0, 2).map((c) => `.${c}`).join("")} "${(element.textContent ?? "").trim().slice(0, 24)}"`;
    const shown = (element: Element) => element.getClientRects().length > 0 && getComputedStyle(element).visibility === "visible";
    const kinds = [".btn.ghost", ".btn", ".picker-trigger", ".recipe-selection-label", "select", ".session-filters button", ".chip.pick", ".event-filter", ".tab,[role=tab]"];
    const kind = (element: Element) => kinds.find((selector) => element.matches(selector))!;
    const found: string[] = [];
    if (phone) {
      for (const element of document.body.querySelectorAll("button,.btn,[role=button]")) {
        const { height } = element.getBoundingClientRect();
        if (shown(element) && height < 43.5) found.push(`${name(element)} is ${height.toFixed(1)}px tall`);
      }
      for (const element of document.body.querySelectorAll(":is(.approval-actions,.high-decision-actions)>.btn")) {
        const { height } = element.getBoundingClientRect();
        if (shown(element) && height < 47.5) found.push(`decision ${name(element)} is ${height.toFixed(1)}px tall`);
      }
    }
    const rows = new Map<Element, Element[]>();
    for (const control of document.body.querySelectorAll(kinds.join(","))) {
      if (!shown(control)) continue;
      const parent = control.parentElement!;
      const row = control.closest(".page-header,.session-head,.high-header,.events-header,.topbar,.settings-header,.composer-bar") ?? (/flex|grid/.test(getComputedStyle(parent).display) ? parent : null);
      if (row) rows.set(row, [...rows.get(row) ?? [], control]);
    }
    for (const controls of rows.values()) {
      const lines: Element[][] = [];
      for (const control of controls.sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top)) {
        const top = control.getBoundingClientRect().top;
        const line = lines.at(-1);
        if (line?.some((other) => top < other.getBoundingClientRect().bottom - 1)) line.push(control); else lines.push([control]);
      }
      for (const line of lines) for (const [index, first] of line.entries()) for (const other of line.slice(index + 1)) {
        const [a, b] = [first, other].map((element) => ({ height: element.getBoundingClientRect().height, style: getComputedStyle(element), kind: kind(element) }));
        if (Math.abs(a!.height - b!.height) > 1) found.push(`${name(first)} is ${a!.height.toFixed(1)}px but ${name(other)} beside it is ${b!.height.toFixed(1)}px`);
        if (a!.kind !== b!.kind || a!.kind === ".btn.ghost") continue;
        for (const property of ["fontSize", "paddingLeft", "paddingRight"] as const) if (a!.style[property] !== b!.style[property]) found.push(`${name(first)} ${property} ${a!.style[property]} but ${name(other)} beside it ${b!.style[property]}`);
      }
    }
    return found;
  }, phone);
}

// One class of control keeps one size on every screen, not only within a row: a filter alone on Raw events or a picker
// trigger alone under Task options is compared with the same class everywhere else at the same width.
const controlClasses = {
  // Filters, filter fields, pairing chips, compact chips and segmented tabs are one compact class: one height, type size and padding.
  "compact controls (filters, filter fields, chips, tabs)": ".session-filters button,.event-filter,.chip.pick:not(.picker-options *),.control-compact,.filter-field,.tab,[role=tab]",
  // Form fields set a value in a form or settings row and are as tall as a button.
  "form fields": ".form-field",
  "picker triggers": ".picker-trigger",
  buttons: ".btn:not(.ghost):not(:is(.approval-actions,.high-decision-actions)>.btn)",
  "decision buttons": ":is(.approval-actions,.high-decision-actions)>.btn:not(.ghost)",
};
type ControlSample = { group: string; name: string; height: string; fontSize: string; paddingLeft: string };
async function controlSamples(page: Page) {
  return page.evaluate((classes) => {
    const samples: ControlSample[] = [];
    for (const [group, selector] of Object.entries(classes)) for (const element of document.body.querySelectorAll(selector)) {
      if (element.getClientRects().length === 0 || getComputedStyle(element).visibility !== "visible") continue;
      const style = getComputedStyle(element);
      const name = `${element.tagName.toLowerCase()}${[...element.classList].slice(0, 2).map((c) => `.${c}`).join("")} "${(element.textContent ?? "").trim().slice(0, 24)}"`;
      samples.push({ group, name, height: `${Math.round(element.getBoundingClientRect().height)}px`, fontSize: style.fontSize, paddingLeft: style.paddingLeft });
    }
    return samples;
  }, controlClasses);
}

for(const preset of PRESETS) test(`${preset}: controls in one row share one size, one control class keeps one size across screens, and on a 390px phone every button is at least 44px tall and decisions 48px`,async()=>{
  const report: string[]=[];
  const seen=new Map<string,Map<string,string>>();
  for(const screen of SCREENS) for(const phone of screen.width<900?[true]:[false,true]) {
    const where=`${screen.key}${phone&&screen.width>=900?" @390":""}`;
    const view=await openScreen(browser,built,screen,preset,"normal",phone?{width:390,height:844}:{width:screen.width,height:screen.height});
    try {
      for(const finding of await buttonFindings(view.page,phone)) report.push(`${where} · ${finding}`);
      for(const sample of await controlSamples(view.page)) for(const property of ["height","fontSize","paddingLeft"] as const) {
        const key=`${sample.group} ${property} ${phone?"on a phone":"on a desk"}`;
        const values=seen.get(key) ?? new Map<string,string>();
        if(!values.has(sample[property])) values.set(sample[property],`${where} · ${sample.name}`);
        seen.set(key,values);
      }
      assert.deepEqual(view.errors,[],screen.key);
    } finally {await view.close();}
  }
  for(const [key,values] of seen) if(values.size>1) report.push(`${key} differs across screens: ${[...values].map(([value,example])=>`${value} (${example})`).join(", ")}`);
  assert.deepEqual([...new Set(report)],[]);
});

// Engrane icons: the Settings header button and the rail's inbox and Settings links draw the painted cog and envelope.
// In Rótulo the 2-unit offset is painted in the preset's --icon-shadow and the keyline in --icon-keyline; in Classic the
// offset is transparent and the keyline is the body colour, so the icon is flat in currentColor.
const ENGRANE_COLOURS = {
  original: { keyline: "rgb(22, 19, 15)", shadow: "rgb(255, 138, 0)", header: "rgb(18, 56, 196)" },
  quiet: { keyline: "rgb(255, 253, 248)", shadow: "rgb(232, 163, 58)", header: "rgb(30, 58, 168)" },
  "low-light": { keyline: "rgb(11, 18, 38)", shadow: "rgb(255, 92, 157)", header: "rgb(143, 173, 255)" },
} as const;
for(const style of [...PRESETS,"dark","light","system"] as const) test(`${style}: Settings and Inbox draw the Engrane shapes, ${style in ENGRANE_COLOURS?"with the painted offset":"flat with no offset"}`,async()=>{
  const view=await openScreen(browser,built,SCREENS.find((screen)=>screen.key==="sessions")!,style as typeof PRESETS[number]);
  try {
    assert.equal(await view.page.locator("html").getAttribute("data-preset"),style in ENGRANE_COLOURS?style:null);
    const icons=await view.page.evaluate(()=>Object.fromEntries(Object.entries({header:'[data-testid="open-settings"] svg',settings:'.sidebar-action[href="/settings"] svg',inbox:'.sidebar-action[href="/inbox"] svg'}).map(([where,selector])=>{
      const svg=document.querySelector(selector)!;
      const paint=(path: Element|null)=>path&&{d:path.getAttribute("d")!.slice(0,14),fill:getComputedStyle(path).fill,stroke:getComputedStyle(path).stroke,transform:path.getAttribute("transform")};
      const box=svg.getBoundingClientRect();
      return [where,{icon:svg.getAttribute("data-icon"),width:box.width,color:getComputedStyle(svg).color,offset:paint(svg.querySelector(".engrane-offset")),body:paint(svg.querySelector(".engrane-body")),flap:paint(svg.querySelector(".engrane-flap"))}];
    })));
    const colours=ENGRANE_COLOURS[style as keyof typeof ENGRANE_COLOURS];
    for(const [where,icon] of Object.entries(icons)) {
      const shape=where==="inbox"?"M3.35 5H18.65Q":"M9.4 4.34L9.31";
      assert.equal(icon.icon,where==="inbox"?"inbox":"settings",where);
      assert.ok(icon.width>=22,`${where} icon is ${icon.width}px`);
      assert.equal(icon.body?.d,shape,where);
      assert.equal(icon.offset?.d,shape,where);
      assert.equal(icon.offset?.transform,"translate(2 2)",where);
      assert.equal(icon.body?.fill,icon.color,`${where} body is currentColor`);
      assert.equal(Boolean(icon.flap),where==="inbox",where);
      if(colours) {
        assert.equal(icon.offset?.fill,colours.shadow,`${where} offset`);
        assert.equal(icon.body?.stroke,colours.keyline,`${where} keyline`);
        if(icon.flap) assert.equal(icon.flap.stroke,colours.keyline,`${where} flap`);
        if(where==="header") assert.equal(icon.color,colours.header,"header gear body is --accent");
      } else {
        assert.equal(icon.offset?.fill,"rgba(0, 0, 0, 0)",`${where} offset is transparent in Classic`);
        assert.equal(icon.offset?.stroke,"rgba(0, 0, 0, 0)",`${where} offset is transparent in Classic`);
        assert.equal(icon.body?.stroke,icon.color,`${where} keyline is the body colour in Classic`);
        if(icon.flap) assert.notEqual(icon.flap.stroke,icon.color,"the flap still reads as a cut in Classic");
      }
    }
    if(style==="original") {
      // Original's rail hover is cream: the hovered gear takes --accent rather than turning into an ink blob.
      await view.page.locator('.sidebar-action[href="/settings"]').hover();
      assert.equal(await view.page.locator('.sidebar-action[href="/settings"] svg').evaluate((svg)=>getComputedStyle(svg).color),colours!.header);
    }
    assert.deepEqual(view.errors,[]);
  } finally {await view.close();}
});

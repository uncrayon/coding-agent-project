import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { REQ1, SESSION_ULID } from "../../../packages/protocol/ts/test/events.ts";
import { fixture } from "./design-fixtures.ts";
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
      const labels=await view.page.locator(".settings-navigation").evaluate(nav=>{
        const rgb=(value:string)=>value.match(/[\d.]+/g)!.map(Number);
        const background=(element:Element|null):number[]=>{
          for(;element;element=element.parentElement){const fill=rgb(getComputedStyle(element).backgroundColor);if((fill[3]??1)>0)return fill.slice(0,3);}
          return [255,255,255];
        };
        const luminance=(fill:number[])=>{const [r,g,b]=fill.map(channel=>{const c=channel/255;return c<=.03928?c/12.92:((c+.055)/1.055)**2.4;});return .2126*r!+.7152*g!+.0722*b!;};
        return [...nav.children].filter(element=>element instanceof HTMLElement&&element.innerText.trim()&&element.getClientRects().length).map(element=>{
          const [a,b]=[luminance(rgb(getComputedStyle(element).color).slice(0,3)),luminance(background(element))];
          return {label:(element as HTMLElement).innerText.trim(),current:element.getAttribute("aria-current")==="page",ratio:(Math.max(a,b)+.05)/(Math.min(a,b)+.05)};
        });
      });
      assert.ok(labels.some(label=>label.current),JSON.stringify(labels));
      assert.deepEqual(labels.filter(label=>label.ratio<4.5).map(label=>`${label.label}: ${label.ratio.toFixed(2)}:1`),[]);
      assert.deepEqual(view.errors,[]);
    } finally {await view.close();}
  });
}

/** Contrast of each visible match's `property` colour against the first opaque background behind it. */
async function contrasts(page: Page, selector: string, property: "color" | "backgroundColor" | "borderTopColor") {
  return page.locator(selector).evaluateAll((elements, property) => {
    const rgb = (value: string) => value.match(/[\d.]+/g)!.map(Number);
    const behind = (element: Element | null): number[] => {
      for (; element; element = element.parentElement) { const fill = rgb(getComputedStyle(element).backgroundColor); if ((fill[3] ?? 1) > 0) return fill.slice(0, 3); }
      return [255, 255, 255];
    };
    const luminance = (fill: number[]) => { const [r, g, b] = fill.map((channel) => { const c = channel / 255; return c <= .03928 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4; }); return .2126 * r! + .7152 * g! + .0722 * b!; };
    return elements.filter((element) => element.getClientRects().length).map((element) => {
      const [a, b] = [luminance(rgb(getComputedStyle(element)[property]).slice(0, 3)), luminance(behind(element.parentElement))];
      return { label: element.closest("a")?.textContent?.trim().slice(0, 40) ?? "", ratio: (Math.max(a, b) + .05) / (Math.min(a, b) + .05) };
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

/** True when the chosen control differs from an unchosen one by more than colour: an underline, a ✓ or a thicker edge. */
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

/** The strongest contrast any rendered pixel of the element reaches against its corner pixel. */
async function inkContrast(page: Page, selector: string) {
  const shots = await Promise.all((await page.locator(selector).all()).map((glyph) => glyph.screenshot({ animations: "disabled" })));
  return page.evaluate(async (images) => Promise.all(images.map(async (b64) => {
    const image = new Image();
    image.src = `data:image/png;base64,${b64}`;
    await image.decode();
    const canvas = Object.assign(document.createElement("canvas"), { width: image.width, height: image.height });
    const context = canvas.getContext("2d")!;
    context.drawImage(image, 0, 0);
    const { data } = context.getImageData(0, 0, image.width, image.height);
    const luminance = (i: number) => { const [r, g, b] = [data[i]!, data[i + 1]!, data[i + 2]!].map((v) => { const c = v / 255; return c <= .03928 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4; }); return .2126 * r! + .7152 * g! + .0722 * b!; };
    const ground = luminance(0);
    let best = 1;
    for (let i = 0; i < data.length; i += 4) { const ink = luminance(i); best = Math.max(best, (Math.max(ink, ground) + .05) / (Math.min(ink, ground) + .05)); }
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
    const widths=await view.page.getByTestId("approval-option").evaluateAll(buttons=>buttons.map(b=>Math.round(b.getBoundingClientRect().width)));
    assert.equal(widths.length,2);
    assert.equal(widths[0],widths[1],JSON.stringify(widths));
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

"use strict";

const preset = document.getElementById("preset");
const device = document.getElementById("device");
const count = document.getElementById("count");

function update() {
  for (const view of document.querySelectorAll("[data-variant]")) {
    view.hidden = preset.value !== "all" && view.dataset.variant !== preset.value;
  }
  if (!device) return;
  const screens = [...document.querySelectorAll("[data-device]")];
  for (const screen of screens) screen.hidden = device.value !== "all" && screen.dataset.device !== device.value;
  for (const section of document.querySelectorAll("[data-catalog]")) {
    section.hidden = !section.querySelector("[data-device]:not([hidden])");
  }
  count.textContent = screens.filter(screen => !screen.hidden).length + " states shown";
}

preset.addEventListener("change", update);
device?.addEventListener("change", update);
update();

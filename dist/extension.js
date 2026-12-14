"use strict";
const pilotCore = require("./pilot-core.js");
const { registerCodeforcesOrganizer } = require("./cfOrganizer.js");

async function activate(context) {
  await pilotCore.activate(context);
  registerCodeforcesOrganizer(context);
}

async function deactivate() {
  if (typeof pilotCore.deactivate === "function") {
    await pilotCore.deactivate();
  }
}

module.exports = { activate, deactivate };

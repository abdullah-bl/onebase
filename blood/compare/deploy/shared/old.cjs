// As many packages on npm still are: Bun leaves its require() in the bundle.
const util = require("util");
const { v } = require("onebase/values");
exports.shown = util.format("%s and %d", "text", 7);
exports.validator = v.string();

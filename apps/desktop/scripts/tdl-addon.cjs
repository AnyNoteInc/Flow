// Stands in for node-gyp-build inside the bundle: tdl looks for its addon in node_modules, the
// application keeps it next to app.asar (scripts/tdlib.mjs). The core names the folder.
module.exports = () => require(require('node:path').join(process.env.FLOW_TDLIB, 'tdl.node'));

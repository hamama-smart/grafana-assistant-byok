// Jest setup provided by Grafana scaffolding
import './.config/jest-setup';

// React's scheduler prefers setImmediate and otherwise uses a MessageChannel,
// whose open port keeps Jest from exiting. jsdom hides Node's setImmediate, so
// put it back.
const timers = require('timers');
global.setImmediate = global.setImmediate || timers.setImmediate;
global.clearImmediate = global.clearImmediate || timers.clearImmediate;

// Waiting for the UI gives up after a second by default, too soon on a busy machine.
require('@testing-library/react').configure({ asyncUtilTimeout: 5000 });

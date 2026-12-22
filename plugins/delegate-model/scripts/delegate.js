#!/usr/bin/env node
'use strict';

/** Delegate a task to a local agent over ACP. Prints one JSON envelope on stdout. */

require('./core/run').start(process.argv.slice(2));

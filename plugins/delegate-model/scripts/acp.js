#!/usr/bin/env node
'use strict';

/** Kept for 1.0 callers: the same as `delegate.js custom`. */

require('./core/run').start(['custom'].concat(process.argv.slice(2)));

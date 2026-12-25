#!/usr/bin/env node
import { main } from '../src/cli.js';
// `lastleft resume | head` closes the pipe early. That is the reader's choice, not an error.
for (const s of [process.stdout, process.stderr]) s.on('error', (e) => { if (e.code === 'EPIPE' || e.code === 'EOF') process.exit(process.exitCode ?? 0); throw e; });
process.exitCode = await main(process.argv.slice(2));

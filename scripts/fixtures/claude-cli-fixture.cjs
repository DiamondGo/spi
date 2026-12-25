#!/usr/bin/env node
// Synthetic `claude` executable: answers only `--version`. Never imported or bundled by production.
if (process.argv[2] === '--version') { console.log((process.env.CLAUDE_FIXTURE_VERSION || '2.1.400') + ' (Claude Code)'); process.exit(0) }
process.exit(2)

// No Wrangler commands, remote bindings, credentials, or Cloudflare resource creation.
import { execFileSync } from 'node:child_process';
execFileSync(process.execPath,['scripts/check-customizations.mjs'],{stdio:'inherit'});
execFileSync(process.execPath,['--test','mail-worker/test/inbox/candidate.test.mjs','mail-worker/test/inbox/inbox-messages.test.mjs'],{stdio:'inherit'});

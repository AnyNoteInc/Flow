import { admin, main } from './index.js';

// `flow-team` starts the server. Administrator commands:
//   flow-team enroll-code <user name>   one-time code for a new device of this user
//   flow-team devices                   enrolled devices
//   flow-team revoke <device id>        the device's token stops working at once
//   flow-team revoke-codes <user name>  withdraws the user's unused codes
//   flow-team run <workflow id>         starts a run of the applied copy (until runs start from relay events), names its owner
//   flow-team release <workflow id>     frees a workflow id: copies deactivated, record and runs removed; refused while a run is open
//   flow-team support                   support archive in FLOW_HOME/logs/support: logs, config with references, summary
// Messages name only the failure, never a secret value.
const commands = ['enroll-code', 'devices', 'revoke', 'revoke-codes', 'run', 'release', 'support'] as const;
const [command, ...rest] = process.argv.slice(2);
const argument = rest.join(' ').trim();
const known = commands.find(item => item === command);
const run = known
  ? (async () => {
    if (known !== 'devices' && known !== 'support' && (!argument || argument.length > 128)) throw new Error('Usage: flow-team ' + known + ' <argument>');
    console.log(await admin(process.env, known, argument));
  })()
  : main().then(() => undefined);
run.catch((error: unknown) => {
  console.error('Team server failed:', error instanceof Error ? error.message : 'unknown error');
  process.exitCode = 1;
});

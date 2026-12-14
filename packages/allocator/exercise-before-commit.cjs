// Loaded only by the disposable service exercise. Stop the primary's
// COMMIT before pg can send it, after the real witness write has resolved.
const { Client } = require('pg');

let armed = process.env.EXERCISE_PAUSE_BOOTSTRAP === 'yes';
process.on('message', message => {
  if (message === 'arm-before-commit') {
    armed = true;
    process.send('armed-before-commit');
  }
});
process.channel.unref();

const query = Client.prototype.query;
Client.prototype.query = function (...args) {
  if (armed && args[0] === 'COMMIT' &&
      this.connectionParameters.application_name === process.env.EXERCISE_PRIMARY_SESSION) {
    armed = false;
    process.stderr.write(JSON.stringify({ type: 'beforeStoreCommit' }) + '\n');
    return new Promise(() => {});
  }
  return query.apply(this, args);
};

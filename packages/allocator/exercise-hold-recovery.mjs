// Loaded only by the disposable service exercise. Once armed, the next
// reconnection that installs a primary stays outstanding until that primary
// ends, so the exercise can lose the new primary while its recovery is still
// finishing.
import { FleetStore } from './dist/outbound-store.js';

let armed = false;
process.on('message', message => {
  if (message === 'hold-next-recovery') {
    armed = true;
    process.send('holding-next-recovery');
  }
});
process.channel.unref();

const recoverPrimary = FleetStore.prototype.recoverPrimary;
FleetStore.prototype.recoverPrimary = async function (...args) {
  await recoverPrimary.apply(this, args);
  const primary = this.writer?.state === 'owning' ? this.writer.primary : this.primary;
  if (!armed || !primary) return;
  armed = false;
  process.stderr.write(JSON.stringify({ type: 'recoveryHeldOpen' }) + '\n');
  await new Promise(resolve => primary.once('end', resolve));
  process.stderr.write(JSON.stringify({ type: 'recoveryReleased' }) + '\n');
};

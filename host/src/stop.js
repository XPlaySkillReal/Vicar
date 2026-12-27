// Ending the host of one state folder. A machine can have several: the one that
// systemd runs, and others with a VICAR_HOST_DIR of their own, as in a test.

import { setTimeout as sleep } from 'node:timers/promises';

/**
 * Stops the host that `probe` finds. Its service is only stopped when it is the
 * one that runs this host; systemd would start it again after a plain signal.
 * @param {{
 *   probe: () => Promise<{ pid: number } | null>,
 *   service?: { mainPid: () => number, stop: () => void } | null,  null: none is set up
 *   ownFolder?: boolean,  the caller named a folder, so a service that does not answer there is not meant
 *   kill?: (pid: number, signal: string) => void,
 * }} o
 * @returns {Promise<boolean>} whether one ran
 */
export async function stopHost({ probe, service = null, ownFolder = false, kill = process.kill.bind(process) }) {
  const up = await probe();
  // One that does not answer may still be starting, or fail and start over.
  if (service && (up ? service.mainPid() === up.pid : !ownFolder)) service.stop();
  const left = up && (await probe());
  if (left) {
    kill(left.pid, 'SIGTERM');
    for (let i = 0; i < 100 && (await probe()); i++) await sleep(100);
  }
  return Boolean(up);
}

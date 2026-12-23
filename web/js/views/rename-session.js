// Naming a session after its agent's last reply, from its header or the
// sidebar. A model reads the reply, so it takes a few seconds: until then
// every button for that session is busy.

import { h, icon } from '../dom.js';
import { post } from '../api.js';
import { emit } from '../store.js';
import { toast, toastError } from '../toast.js';
import { tr } from '../i18n.js';

const busy = new Set(); // session ids

export function renameButton(id, kind) {
  const title = busy.has(id) ? tr('Finding a name…') : tr('New name from the last reply');
  return h(`button.${kind}.session-rename${busy.has(id) ? '.busy' : ''}`, { type: 'button', title, 'aria-label': title, disabled: busy.has(id), onclick: () => rename(id) }, icon(busy.has(id) ? 'refresh' : 'edit'));
}

async function rename(id) {
  if (busy.has(id)) return;
  busy.add(id);
  emit('fleet'); // draws the header and the list again
  try {
    const { name } = await post(`/api/sessions/${encodeURIComponent(id)}/rename`);
    toast(tr('The session is now called “{name}”.', { name }), { timeout: 3000 });
  } catch (err) {
    toastError(err);
  } finally {
    busy.delete(id);
    emit('fleet');
  }
}

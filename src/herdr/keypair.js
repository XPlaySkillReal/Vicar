// A new SSH key pair. ssh2 writes about one ed25519 key in 270 in a form no
// one can read, itself included, so each is read back before it is used.

import ssh2 from 'ssh2';

export function newKeyPair(comment = '', generate = ssh2.utils.generateKeyPairSync) {
  for (let i = 0; i < 20; i++) {
    const pair = generate('ed25519', { comment });
    if (!(ssh2.utils.parseKey(pair.private) instanceof Error)) return pair;
  }
  throw new Error('Could not create an SSH key.');
}

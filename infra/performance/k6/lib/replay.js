// Split UUIDs into exact 32-bit values. k6 aggregates min and max across VUs.
export function replayWords(id) {
  return id
    .replace(/-/g, '')
    .match(/.{8}/g)
    .map((word) => parseInt(word, 16));
}

export function replayKey(digest) {
  return [
    digest.slice(0, 8),
    digest.slice(8, 12),
    '4' + digest.slice(13, 16),
    '8' + digest.slice(17, 20),
    digest.slice(20, 32),
  ].join('-');
}

export function replayMetric(slot, word) {
  return 'orderflow_replay_word{case:' + slot + ',word:' + word + '}';
}

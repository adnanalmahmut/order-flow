export function createPrng(seedInput = 20261202) {
  let state = (Number(seedInput) >>> 0) || 1;

  function nextUint32() {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (t ^ (t >>> 14)) >>> 0;
  }

  function nextFloat() {
    return nextUint32() / 4294967296;
  }

  function nextInt(min, max) {
    if (max < min) {
      throw new Error(`Invalid nextInt bounds: ${min}..${max}`);
    }
    if (max === min) return min;
    return min + (nextUint32() % (max - min + 1));
  }

  function pick(items) {
    if (!Array.isArray(items) || items.length === 0) {
      throw new Error('Cannot pick from an empty array');
    }
    return items[nextUint32() % items.length];
  }

  function nextBytes(length) {
    const out = new Uint8Array(length);
    for (let i = 0; i < length; i += 4) {
      const value = nextUint32();
      out[i] = (value >>> 24) & 0xff;
      if (i + 1 < length) out[i + 1] = (value >>> 16) & 0xff;
      if (i + 2 < length) out[i + 2] = (value >>> 8) & 0xff;
      if (i + 3 < length) out[i + 3] = value & 0xff;
    }
    return out;
  }

  function nextUuid() {
    const bytes = nextBytes(16);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
  }

  return {
    nextUint32,
    nextFloat,
    nextInt,
    pick,
    nextUuid,
  };
}

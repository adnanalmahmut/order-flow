import { randomBytes } from 'k6/crypto';
import { SharedArray } from 'k6/data';

export function loadManifest(manifestPath) {
  return new SharedArray(`manifest:${manifestPath}`, () => {
    const parsed = JSON.parse(open(manifestPath));
    return [parsed];
  })[0];
}

export function createVuPrng(baseSeed, vu = __VU, iter = __ITER) {
  let state = ((Number(baseSeed) ^ (vu * 0x9e3779b1) ^ (iter * 0x85ebca6b)) >>> 0) || 1;
  return {
    nextUint32() {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return (t ^ (t >>> 14)) >>> 0;
    },
    pick(list) {
      if (!list || list.length === 0) {
        throw new Error('Cannot pick from empty list');
      }
      return list[this.nextUint32() % list.length];
    },
  };
}

export function pickCustomer(manifest, slot) {
  const idx = Math.abs(slot) % manifest.customers.length;
  return manifest.customers[idx];
}

export function pickMerchant(manifest, slot) {
  const idx = Math.abs(slot) % manifest.merchants.length;
  return manifest.merchants[idx];
}

export function pickStore(manifest, slot) {
  const idx = Math.abs(slot) % manifest.stores.length;
  return manifest.stores[idx];
}

export function pickProduct(manifest, slot) {
  const idx = Math.abs(slot) % manifest.products.length;
  return manifest.products[idx];
}

export function pickMultiStoreProducts(manifest, slot, count = 2) {
  const chosen = [];
  const seenStores = {};
  const total = manifest.products.length;
  for (let offset = 0; offset < total && chosen.length < count; offset += 1) {
    const candidate = manifest.products[(Math.abs(slot) + offset) % total];
    if (!seenStores[candidate.storeId]) {
      seenStores[candidate.storeId] = true;
      chosen.push(candidate);
    }
  }
  return chosen;
}

export function pickSearchTerm(manifest, slot) {
  const idx = Math.abs(slot) % manifest.searchTerms.length;
  return manifest.searchTerms[idx];
}

export function createIdempotencyKey() {
  const bytes = new Uint8Array(randomBytes(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  let hex = '';
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

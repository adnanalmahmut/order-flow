export const DATASET_PROFILES = {
  smoke: {
    name: 'smoke',
    description: 'Small fast smoke dataset for CI and environment verification.',
    stores: 3,
    categories: 4,
    products: 18,
    customers: 20,
    historicalCheckouts: 10,
    initialStock: 500,
    flashSaleStock: 100,
  },
  standard: {
    name: 'standard',
    description: 'Standard baseline and regression benchmark dataset.',
    stores: 12,
    categories: 12,
    products: 240,
    customers: 250,
    historicalCheckouts: 500,
    initialStock: 50_000,
    flashSaleStock: 100,
  },
  'large-catalog': {
    name: 'large-catalog',
    description: 'Large catalog and historical-order dataset for query-plan experiments.',
    stores: 50,
    categories: 30,
    products: 10_000,
    customers: 500,
    historicalCheckouts: 15_000,
    initialStock: 10_000,
    flashSaleStock: 100,
  },
  'flash-sale': {
    name: 'flash-sale',
    description: 'Dedicated high-contention flash-sale dataset (100 units, >1000 distinct customers).',
    stores: 2,
    categories: 2,
    products: 10,
    customers: 1_050,
    historicalCheckouts: 0,
    initialStock: 10_000,
    flashSaleStock: 100,
  },
};

export const SEARCH_VOCABULARY = [
  'ceramic',
  'wireless',
  'espresso',
  'mechanical',
  'linen',
  'titanium',
  'bamboo',
  'insulated',
  'artisan',
  'ergonomic',
  'portable',
  'cotton',
  'stainless',
  'modular',
  'compact',
  'leather',
];

const ADJECTIVES = [
  'Artisan',
  'Compact',
  'Ergonomic',
  'Insulated',
  'Modular',
  'Portable',
  'Precision',
  'Durable',
  'Everyday',
  'Classic',
];

const MATERIALS = [
  'Ceramic',
  'Titanium',
  'Bamboo',
  'Linen',
  'Stainless',
  'Leather',
  'Cotton',
  'Aluminum',
];

const ITEMS = [
  'Mug',
  'Keyboard',
  'Kettle',
  'Backpack',
  'Lamp',
  'Notebook',
  'Bottle',
  'Organizer',
  'Grinder',
  'Stand',
  'Speaker',
  'Planter',
];

export function getDatasetProfile(name) {
  const profile = DATASET_PROFILES[name];
  if (!profile) {
    throw new Error(
      `Unknown dataset "${name}". Expected one of: ${Object.keys(DATASET_PROFILES).join(', ')}`,
    );
  }
  return profile;
}

export function buildCatalogTitles(prng, index) {
  const adj = ADJECTIVES[index % ADJECTIVES.length];
  const mat = MATERIALS[Math.floor(index / ADJECTIVES.length) % MATERIALS.length];
  const item = ITEMS[prng.nextInt(0, ITEMS.length - 1)];
  const keyword = SEARCH_VOCABULARY[index % SEARCH_VOCABULARY.length];
  const name = `${adj} ${mat} ${item} #${index + 1}`;
  const description = `Synthetic ${keyword} ${mat.toLowerCase()} ${item.toLowerCase()} crafted for reproducible OrderFlow performance testing.`;
  return { name, description };
}

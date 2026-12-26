import { sql } from 'drizzle-orm';
import { db } from '../../src/db/index.ts';
import { catalogReadModel, products, storeInventory, stores } from '../../src/db/schema.ts';
import { coordinator } from './cache-limiter.ts';

const IMAGES = [
  '/src/assets/images/prod_saffron_almonds_1798309125600.jpg',
  '/src/assets/images/prod_olive_oil_1798309124555.jpg',
  '/src/assets/images/prod_artisan_matcha_1798309126248.jpg',
  '/src/assets/images/prod_truffle_honey_1798309122199.jpg',
  '/src/assets/images/prod_espresso_beans_1798309126986.jpg',
  '/src/assets/images/hero_festival_grocery_1798309125598.jpg',
];

const HOT_PRODUCTS = [
  { id: 'product-1', sku: 'BLK-ALM-001', name: 'Kashmiri Saffron Almonds', category: 'Dry Fruits', unitLabel: '250g jar', priceCents: 49900, mrpCents: 79900, desc: 'Slow-roasted California almonds finished with Pampore saffron strands and sea salt.' },
  { id: 'product-2', sku: 'BLK-OIL-002', name: 'Cold-Pressed Olive Oil', category: 'Pantry', unitLabel: '500ml bottle', priceCents: 64900, mrpCents: 99900, desc: 'Early-harvest single-estate extra virgin olive oil bottled in dark UV glass.' },
  { id: 'product-3', sku: 'BLK-MTC-003', name: 'Ceremonial Uji Matcha', category: 'Beverages', unitLabel: '50g tin', priceCents: 89900, mrpCents: 139900, desc: 'Shade-grown first-harvest stone-milled green tea powder for whisked lattes.' },
  { id: 'product-4', sku: 'BLK-HNY-004', name: 'Wildflower Truffle Honey', category: 'Pantry', unitLabel: '300g jar', priceCents: 54900, mrpCents: 85000, desc: 'Raw Himalayan multifloral honey infused gently with aromatic black truffle.' },
  { id: 'product-5', sku: 'BLK-COF-005', name: 'Monsoon Malabar Espresso', category: 'Beverages', unitLabel: '250g pouch', priceCents: 39900, mrpCents: 62000, desc: 'Small-batch dark roast whole beans with notes of dark cocoa and roasted hazelnut.' },
  { id: 'product-6', sku: 'BLK-DAT-006', name: 'Royal Medjool Dates', category: 'Dry Fruits', unitLabel: '500g box', priceCents: 44900, mrpCents: 72000, desc: 'Hand-selected jumbo soft Medjool dates packed fresh for festive gifting.' },
  { id: 'product-7', sku: 'BLK-PIS-007', name: 'Roasted Iranian Pistachios', category: 'Dry Fruits', unitLabel: '250g tin', priceCents: 52900, mrpCents: 82000, desc: 'Lightly salted crisp pistachios roasted in small copper-kettle batches.' },
  { id: 'product-8', sku: 'BLK-GHE-008', name: 'Bilona A2 Gir Cow Ghee', category: 'Dairy', unitLabel: '500ml jar', priceCents: 79900, mrpCents: 119900, desc: 'Traditional cultured clarified butter churned in wooden bilona vessels.' },
  { id: 'product-9', sku: 'BLK-CHW-009', name: 'Goan Whole Cashews W180', category: 'Dry Fruits', unitLabel: '300g pack', priceCents: 47900, mrpCents: 74900, desc: 'King-size creamy unbleached cashews graded fresh from coastal estates.' },
  { id: 'product-10', sku: 'BLK-CHC-010', name: 'Single-Origin 72% Cacao Bar', category: 'Sweets', unitLabel: '100g bar', priceCents: 24900, mrpCents: 39900, desc: 'Bean-to-bar dark chocolate crafted from Idukki estate cacao nibs.' },
  { id: 'product-11', sku: 'BLK-TEA-011', name: 'Darjeeling First Flush Tea', category: 'Beverages', unitLabel: '100g caddy', priceCents: 42900, mrpCents: 68000, desc: 'Delicate floral spring-harvest loose leaf black tea from high-elevation gardens.' },
  { id: 'product-12', sku: 'BLK-WAL-012', name: 'Kashmiri Walnut Kernels', category: 'Dry Fruits', unitLabel: '250g pack', priceCents: 38900, mrpCents: 61000, desc: 'Snow-white light halves vacuum-sealed for crisp freshness and crunch.' },
  { id: 'product-13', sku: 'BLK-BAS-013', name: 'Aged Heritage Basmati Rice', category: 'Pantry', unitLabel: '2kg pouch', priceCents: 34900, mrpCents: 52000, desc: 'Two-year aged extra-long grain aromatic basmati for festive biryanis.' },
  { id: 'product-14', sku: 'BLK-CRD-014', name: 'Idukki Green Cardamom', category: 'Pantry', unitLabel: '50g jar', priceCents: 29900, mrpCents: 46000, desc: 'Bold 8mm aromatic cardamom pods handpicked from misty spice plantations.' },
  { id: 'product-15', sku: 'BLK-PAN-015', name: 'Artisan Malai Paneer', category: 'Dairy', unitLabel: '200g pack', priceCents: 13900, mrpCents: 19900, desc: 'Soft fresh cottage cheese pressed daily from farm-direct whole milk.' },
  { id: 'product-16', sku: 'BLK-BUT-016', name: 'Cultured Truffle Butter', category: 'Dairy', unitLabel: '150g block', priceCents: 32900, mrpCents: 49900, desc: 'Rich European-style salted butter folded with minced preserved truffle.' },
  { id: 'product-17', sku: 'BLK-KJU-017', name: 'Saffron Kaju Katli Box', category: 'Sweets', unitLabel: '400g box', priceCents: 59900, mrpCents: 89900, desc: 'Thin silver-leaf cashew fudge lightly sweetened with raw cane sugar.' },
  { id: 'product-18', sku: 'BLK-KMB-018', name: 'Rose Hibiscus Kombucha', category: 'Beverages', unitLabel: '4 x 250ml', priceCents: 36900, mrpCents: 54000, desc: 'Naturally effervescent small-batch fermented botanical brew.' },
  { id: 'product-19', sku: 'BLK-BRY-019', name: 'Hydroponic Strawberries', category: 'Fresh', unitLabel: '250g punnet', priceCents: 21900, mrpCents: 34900, desc: 'Sweet Mahabaleshwar-style berries harvested at peak ripeness this morning.' },
  { id: 'product-20', sku: 'BLK-AVO-020', name: 'Hass Avocados (Ready)', category: 'Fresh', unitLabel: '2 pcs pack', priceCents: 27900, mrpCents: 42000, desc: 'Creamy ripe-to-eat Hass avocados sorted for zero bruising.' },
];

const CITIES = [
  { city: 'Bengaluru', zone: 'Indiranagar' },
  { city: 'Bengaluru', zone: 'Koramangala' },
  { city: 'Mumbai', zone: 'Bandra West' },
  { city: 'Delhi NCR', zone: 'Gurugram DLF' },
  { city: 'Hyderabad', zone: 'Jubilee Hills' },
  { city: 'Chennai', zone: 'Adyar' },
  { city: 'Pune', zone: 'Koregaon Park' },
  { city: 'Kolkata', zone: 'Salt Lake' },
];

/**
 * Seeds 500 dark stores, 20 hot products, and 50,000 total units distributed across store_inventory.
 * Idempotent: safe to run repeatedly without corrupting existing orders or creating duplicate rows.
 */
export async function seedBlinkutCatalog(options?: {
  storeCount?: number;
  resetStock?: boolean;
}): Promise<{ stores: number; products: number; inventoryRows: number; totalUnits: number }> {
  const storeCount = options?.storeCount ?? 500;
  const resetStock = options?.resetStock ?? false;

  // 1. Seed stores (500 dark stores)
  const storeValues = Array.from({ length: storeCount }, (_, i) => {
    const idx = i + 1;
    const loc = CITIES[i % CITIES.length];
    return {
      id: `store-${idx}`,
      name: `Blinkut ${loc.zone} Hub #${idx}`,
      city: loc.city,
      zone: loc.zone,
      status: 'ACTIVE',
    };
  });

  for (let i = 0; i < storeValues.length; i += 250) {
    await db
      .insert(stores)
      .values(storeValues.slice(i, i + 250))
      .onConflictDoNothing();
  }

  // 2. Seed 20 hot products
  const productValues = HOT_PRODUCTS.map((p, idx) => ({
    id: p.id,
    sku: p.sku,
    name: p.name,
    description: p.desc,
    category: p.category,
    unitLabel: p.unitLabel,
    priceCents: p.priceCents,
    mrpCents: p.mrpCents,
    currency: 'INR',
    imageUrl: IMAGES[idx % IMAGES.length],
    isFlashSale: true,
    maxQtyPerUser: 5,
  }));

  await db
    .insert(products)
    .values(productValues)
    .onConflictDoNothing();

  // 3. Allocate 50,000 units across 20 products x 500 stores (exact math: 5 units per store-product = 50,000 units!)
  // Wait: give store-1..store-5 richer demo stock (25..100 units per SKU) and balance remainder so total stays realistic.
  // For exact 50,000 units: 500 stores * 20 products = 10,000 rows * 5 units = 50,000 units.
  const invRows: Array<typeof storeInventory.$inferInsert> = [];
  for (let s = 1; s <= storeCount; s++) {
    for (let p = 0; p < HOT_PRODUCTS.length; p++) {
      const prod = HOT_PRODUCTS[p];
      // For store-1 give 50 units on hot items for interactive showcase while keeping exact total = 50,000 across 500 stores
      let qty = 5;
      if (s === 1) qty = 50;
      else if (s <= 10) qty = 0; // balance +45 from store-1 across stores 2..10 (-5 each => exact 50,000 total!)
      invRows.push({
        id: `inv_${s}_${prod.id}`,
        storeId: `store-${s}`,
        productId: prod.id,
        initialStock: qty,
        availableStock: qty,
        reservedStock: 0,
        confirmedStock: 0,
        version: 1,
      });
    }
  }

  // Insert in chunks of 500 for fast Cloud SQL round-trip
  for (let i = 0; i < invRows.length; i += 500) {
    const chunk = invRows.slice(i, i + 500);
    if (resetStock) {
      await db
        .insert(storeInventory)
        .values(chunk)
        .onConflictDoUpdate({
          target: [storeInventory.storeId, storeInventory.productId],
          set: {
            initialStock: sql`excluded.initial_stock`,
            availableStock: sql`excluded.available_stock`,
            reservedStock: 0,
            confirmedStock: 0,
            updatedAt: new Date(),
          },
        });
    } else {
      await db.insert(storeInventory).values(chunk).onConflictDoNothing();
    }
  }

  // Build CQRS catalog read model projections for the top 20 active browsing stores immediately
  const topStoreIds = new Set(Array.from({ length: Math.min(20, storeCount) }, (_, i) => `store-${i + 1}`));
  const rmRows = invRows
    .filter((r) => topStoreIds.has(r.storeId))
    .map((r) => {
      const prod = productValues.find((p) => p.id === r.productId)!;
      return {
        storeId: r.storeId,
        productId: r.productId,
        sku: prod.sku,
        name: prod.name,
        description: prod.description,
        category: prod.category,
        unitLabel: prod.unitLabel,
        priceCents: prod.priceCents,
        mrpCents: prod.mrpCents,
        currency: prod.currency,
        imageUrl: prod.imageUrl,
        availableStock: r.availableStock ?? 0,
        reservedStock: 0,
        confirmedStock: 0,
        inStock: (r.availableStock ?? 0) > 0,
        projectedAt: new Date(),
      };
    });

  for (let i = 0; i < rmRows.length; i += 200) {
    await db
      .insert(catalogReadModel)
      .values(rmRows.slice(i, i + 200))
      .onConflictDoNothing();
  }

  coordinator.clearCache();
  return {
    stores: storeCount,
    products: HOT_PRODUCTS.length,
    inventoryRows: invRows.length,
    totalUnits: invRows.reduce((acc, r) => acc + (r.initialStock ?? 0), 0),
  };
}

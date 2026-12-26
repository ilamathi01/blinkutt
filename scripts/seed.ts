import dotenv from 'dotenv';
import { seedBlinkutCatalog } from '../server/services/seed.service.ts';
import { pool } from '../src/db/index.ts';

dotenv.config();

async function main() {
  const resetStock = process.argv.includes('--reset');
  const result = await seedBlinkutCatalog({ storeCount: 500, resetStock });
  console.log(JSON.stringify({ status: 'seeded', ...result }, null, 2));
  await pool.end();
}

main().catch((err) => {
  console.error('Seed failed:', err);
  process.exit(1);
});

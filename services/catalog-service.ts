import dotenv from 'dotenv';
dotenv.config();

import express from 'express';
import helmet from 'helmet';
import { pool } from '../src/db/index.ts';
import { getStoreProducts, listStores } from '../server/services/catalog.service.ts';

const app = express();
app.use(helmet());
app.use(express.json());

app.get('/healthz', (_req, res) => {
  res.json({ status: 'ok', service: 'catalog-service' });
});

app.get('/api/stores', async (_req, res) => {
  const stores = await listStores(40);
  res.json({ stores });
});

app.get('/api/stores/:storeId/products', async (req, res) => {
  const data = await getStoreProducts(String(req.params.storeId), {
    category: typeof req.query.category === 'string' ? req.query.category : undefined,
    search: typeof req.query.q === 'string' ? req.query.q : undefined,
    bypassCache: req.query.fresh === 'true',
  });
  res.json(data);
});

const port = Number(process.env.CATALOG_SERVICE_PORT || process.env.PORT || 3001);
const server = app.listen(port, '0.0.0.0', () => {
  console.log(JSON.stringify({ service: 'catalog-service', event: 'Started', port }));
});

process.once('SIGTERM', () => server.close(() => void pool.end().finally(() => process.exit(0))));

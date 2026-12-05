import { readFile } from 'node:fs/promises';
import { pool } from '../src/config/database.js';

// Cierre de caja con el delivery fuera de caja (lo lleva el entregador).
const client = await pool.connect();
try {
  await client.query('BEGIN');
  await client.query(await readFile(new URL('./migrations/20261205_cierre_delivery_fuera.sql', import.meta.url), 'utf8'));
  await client.query('COMMIT');
  console.log('Columna caja_gral.cierre_delivery_fuera instalada');
} catch (error) {
  await client.query('ROLLBACK');
  console.error(error.message);
  process.exitCode = 1;
} finally {
  client.release();
  await pool.end();
}

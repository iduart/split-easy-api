import { FastifyInstance } from 'fastify';
import fp from 'fastify-plugin';
import pg from 'pg';
import { getConfig } from '../config.js';

declare module 'fastify' {
  interface FastifyInstance {
    db: pg.Pool;
  }
}

async function dbPlugin(fastify: FastifyInstance) {
  const config = getConfig();

  const pool = new pg.Pool({
    connectionString: config.DATABASE_URL,
    max: 20,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
  });

  // Verify connection on startup
  const client = await pool.connect();
  client.release();
  fastify.log.info('Database connected');

  fastify.decorate('db', pool);

  fastify.addHook('onClose', async () => {
    await pool.end();
    fastify.log.info('Database pool closed');
  });
}

export default fp(dbPlugin, { name: 'db' });

import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import fp from 'fastify-plugin';
import * as jose from 'jose';
import { getConfig } from '../config.js';
import { UnauthorizedError } from '../utils/errors.js';

declare module 'fastify' {
  interface FastifyInstance {
    authenticate: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
  }
  interface FastifyRequest {
    userId: string;
  }
}

async function authPlugin(fastify: FastifyInstance) {
  const config = getConfig();
  const secret = new TextEncoder().encode(config.SUPABASE_JWT_SECRET);

  fastify.decorateRequest('userId', '');

  fastify.decorate('authenticate', async function (request: FastifyRequest, reply: FastifyReply) {
    // Support token in Authorization header or query param (for SSE)
    let token: string | undefined;

    const authHeader = request.headers.authorization;
    if (authHeader?.startsWith('Bearer ')) {
      token = authHeader.slice(7);
    } else if (typeof request.query === 'object' && request.query !== null) {
      token = (request.query as Record<string, string>).token;
    }

    if (!token) {
      throw new UnauthorizedError();
    }

    try {
      const { payload } = await jose.jwtVerify(token, secret, {
        issuer: `${config.SUPABASE_URL}/auth/v1`,
      });

      if (!payload.sub) {
        throw new UnauthorizedError('Token missing subject claim');
      }

      request.userId = payload.sub;
    } catch (err) {
      if (err instanceof UnauthorizedError) throw err;
      throw new UnauthorizedError('Invalid or expired token');
    }
  });
}

export default fp(authPlugin, { name: 'auth' });

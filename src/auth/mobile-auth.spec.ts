import 'reflect-metadata';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { UnauthorizedException } from '@nestjs/common';
import type { Request, Response } from 'express';
import type { Repository } from 'typeorm';
import { AUTH_COOKIE, UserRoleEnum, UserStatusEnum } from '../common/constants';
import { User } from '../entities/user.entity';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { JwtStrategy, invalidateUserSessionCache } from './jwt.strategy';
import { extractBearerToken } from './bearer-token';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { Reflector } from '@nestjs/core';

const jwt = new JwtService({ secret: 'tm2-synthetic-unit-secret', signOptions: { expiresIn: '1h' } });
const config = new ConfigService({ JWT_SECRET: 'tm2-synthetic-unit-secret', NODE_ENV: 'production' });
type AuthRecord = Pick<User, 'id' | 'email' | 'name' | 'role' | 'status' | 'currentSessionId'>;
const user: AuthRecord = { id: 'tm2-user', email: 'tm2@example.test', name: 'TM2', role: UserRoleEnum.SAILOR,
  status: UserStatusEnum.APPROVED, currentSessionId: 'active-session' };
const payload = { sub: user.id, email: user.email, sessionId: user.currentSessionId };
const token = jwt.sign(payload);
const request = (authorization?: string, cookie?: string) => ({
  headers: authorization ? { authorization } : {},
  cookies: cookie === undefined ? {} : { [AUTH_COOKIE]: cookie },
}) as Request;

function response() {
  const cookies: unknown[][] = [];
  const clears: unknown[][] = [];
  const res = { cookie: (...args: unknown[]) => cookies.push(args),
    clearCookie: (...args: unknown[]) => clears.push(args) } as unknown as Response;
  return { res, cookies, clears };
}

// Exercise passport-jwt's signature/expiry checks and the existing Nest guard's 401 mapping.
async function authenticate(req: Request, record: AuthRecord | null = { ...user }) {
  invalidateUserSessionCache(user.id);
  const repo = { findOne: async () => record } as unknown as Repository<User>;
  const strategy = new JwtStrategy(config, repo);
  const guard = new JwtAuthGuard(new Reflector());
  return new Promise<unknown>((resolve, reject) => {
    strategy.success = (resolved) => resolve(resolved);
    strategy.fail = (info) => {
      try { guard.handleRequest(null, false, info, {} as never); }
      catch (error) { reject(error); }
    };
    strategy.error = reject;
    strategy.authenticate(req);
  });
}

function assert401(error: unknown) {
  assert.ok(error instanceof UnauthorizedException);
  assert.equal(error.getStatus(), 401);
  return true;
}

describe('mobile auth response contract', () => {
  const publicUser = { id: user.id, email: user.email };
  const result = { user: publicUser, token };
  const service = { login: async () => result, register: async () => result,
    setupPassword: async () => result } as unknown as AuthService;
  const controller = new AuthController(service, config, jwt);
  const dto = { email: user.email, password: 'synthetic-test-password', token: 'synthetic-invite' };

  for (const method of ['login', 'register', 'setupPassword'] as const) {
    it(`${method}: mobile returns the token without setting a cookie`, async () => {
      const { res, cookies, clears } = response();
      assert.deepEqual(await controller[method](dto, res, 'mobile'), result);
      assert.deepEqual(cookies, []);
      assert.deepEqual(clears, []);
    });

    for (const clientType of [undefined, 'web', 'Mobile', 'mobile, web']) {
      it(`${method}: ${clientType ?? 'no header'} keeps the web response and cookie options`, async () => {
        const { res, cookies } = response();
        const actual = await controller[method](dto, res, clientType);
        assert.deepEqual(actual, { user: publicUser });
        assert.equal(cookies.length, 1);
        assert.deepEqual(cookies[0], [AUTH_COOKIE, token, {
          httpOnly: true, secure: true, sameSite: 'lax', path: '/', maxAge: 60 * 60 * 24 * 7 * 1000,
        }]);
      });
    }

    it(`${method}: headerless development web keeps the non-secure cookie options`, async () => {
      const development = new AuthController(service, new ConfigService({ NODE_ENV: 'development' }), jwt);
      const { res, cookies } = response();
      assert.deepEqual(await development[method](dto, res), { user: publicUser });
      assert.deepEqual(cookies, [[AUTH_COOKIE, token, {
        httpOnly: true, secure: false, sameSite: 'lax', path: '/', maxAge: 60 * 60 * 24 * 7 * 1000,
      }]]);
    });
  }

  it('pending registration does not issue a token or cookie for mobile', async () => {
    const pending = new AuthController({ register: async () => ({ user: publicUser }) } as unknown as AuthService, config, jwt);
    const { res, cookies } = response();
    assert.deepEqual(JSON.parse(JSON.stringify(await pending.register(dto, res, 'mobile'))), { user: publicUser });
    assert.equal(cookies.length, 0);
  });

  it('mobile header does not bypass rejected login credentials', async () => {
    const denied = new AuthController({ login: async () => { throw new UnauthorizedException(); } } as unknown as AuthService, config, jwt);
    const { res, cookies } = response();
    await assert.rejects(denied.login(dto, res, 'mobile'), assert401);
    assert.equal(cookies.length, 0);
  });
});

describe('shared Bearer parsing', () => {
  it('accepts case-insensitive Bearer scheme with whitespace', () => {
    assert.equal(extractBearerToken(request(`bEaReR\t${token} `)), token);
  });
  it('rejects missing, non-Bearer, incomplete, multiple and ambiguous credentials', () => {
    for (const header of [undefined, '', 'Basic abc', 'Bearer', 'Bearer ', 'Bearer a b', 'Bearer a, Bearer b', 'Bearer a,b']) {
      assert.equal(extractBearerToken(request(header)), null);
    }
    assert.equal(extractBearerToken({ headers: { authorization: ['Bearer a', 'Bearer b'] } } as unknown as Request), null);
  });
});

describe('JWT cookie and Bearer share validation', () => {
  it('valid cookie authenticates a protected controller call', async () => {
    const session = await authenticate(request(undefined, token));
    const controller = new AuthController({ getMe: async (id: string) => ({ id }) } as unknown as AuthService, config, jwt);
    assert.deepEqual(await controller.me(session as never), { user: { id: user.id } });
  });
  it('valid Bearer authenticates a protected controller call', async () => {
    const session = await authenticate(request(`Bearer ${token}`));
    const controller = new AuthController({ getMe: async (id: string) => ({ id }) } as unknown as AuthService, config, jwt);
    assert.deepEqual(await controller.me(session as never), { user: { id: user.id } });
  });
  it('cookie takes precedence over a bad Bearer token', async () => {
    await authenticate(request('Bearer broken', token));
  });
  it('invalid cookie does not fall through to valid Bearer', async () => {
    await assert.rejects(authenticate(request(`Bearer ${token}`, 'broken')), assert401);
  });
  for (const header of [undefined, 'Bearer broken', 'Basic abc', `Bearer ${jwt.sign(payload, { expiresIn: -1 })}`,
    `Bearer ${new JwtService({ secret: 'other-synthetic-secret' }).sign(payload)}`]) {
    it(`rejects absent, malformed, expired or wrong-signature credentials (${header?.length ?? 0}) with 401`, async () => {
      await assert.rejects(authenticate(request(header)), assert401);
    });
  }
  for (const cookie of [false, true]) {
    const req = cookie ? request(undefined, token) : request(`Bearer ${token}`);
    it(`${cookie ? 'cookie' : 'Bearer'} rejects stale session, suspended/rejected and missing user`, async () => {
      for (const record of [{ ...user, currentSessionId: 'new-session' },
        { ...user, status: UserStatusEnum.SUSPENDED }, { ...user, status: UserStatusEnum.REJECTED }, null]) {
        await assert.rejects(authenticate(req, record), assert401);
      }
    });
  }
});

describe('logout uses the same verified session for Bearer and cookie', () => {
  function fixture() {
    const record = { ...user, sessionLastActiveAt: new Date() as Date | null };
    let saves = 0;
    const repo = { findOne: async () => record, save: async () => { saves++; return record; } } as unknown as Repository<User>;
    const service = new AuthService(repo, jwt, {} as never);
    const controller = new AuthController(service, config, jwt);
    return { record, controller, saves: () => saves };
  }
  for (const cookie of [false, true]) {
    it(`${cookie ? 'cookie' : 'Bearer'} logout clears the active DB session and cookie`, async () => {
      const { controller, record, saves } = fixture();
      const { res, clears } = response();
      const req = cookie ? request(undefined, token) : request(`Bearer ${token}`);
      assert.deepEqual(await controller.logout(req, res), { ok: true });
      assert.equal(record.currentSessionId, null);
      assert.equal(record.sessionLastActiveAt, null);
      assert.equal(saves(), 1);
      assert.deepEqual(clears, [[AUTH_COOKIE, { path: '/' }]]);
    });
  }
  it('stale Bearer logout cannot clear the newer session', async () => {
    const { controller, record, saves } = fixture();
    record.currentSessionId = 'new-session';
    await controller.logout(request(`Bearer ${token}`), response().res);
    assert.equal(record.currentSessionId, 'new-session');
    assert.equal(saves(), 0);
  });
  it('cookie has precedence during logout too', async () => {
    const { controller, record, saves } = fixture();
    await controller.logout(request(`Bearer ${token}`, 'broken'), response().res);
    assert.equal(record.currentSessionId, 'active-session');
    assert.equal(saves(), 0);
  });
  it('invalid/expired/missing credentials clear cookie without mutating the session', async () => {
    for (const header of [undefined, 'Bearer broken', `Bearer ${jwt.sign(payload, { expiresIn: -1 })}`]) {
      const { controller, record, saves } = fixture();
      const { res, clears } = response();
      assert.deepEqual(await controller.logout(request(header), res), { ok: true });
      assert.equal(record.currentSessionId, 'active-session');
      assert.equal(saves(), 0);
      assert.equal(clears.length, 1);
    }
  });
});

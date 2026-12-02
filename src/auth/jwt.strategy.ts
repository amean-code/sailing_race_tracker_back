import { Injectable, UnauthorizedException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { PassportStrategy } from '@nestjs/passport';
import { ConfigService } from '@nestjs/config';
import { Request } from 'express';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { Repository } from 'typeorm';
import { AUTH_COOKIE } from '../common/constants';
import { SessionUser } from '../common/decorators/current-user.decorator';
import { User } from '../entities/user.entity';
import { UserStatusEnum } from '../common/constants';
import { extractBearerToken } from './bearer-token';

type JwtPayload = {
  sub: string;
  email: string;
  role: string;
  name: string | null;
  status?: string;
  sessionId?: string;
};

/** Short-lived in-memory user cache to avoid a DB hit on every authenticated request.
 *  Entries expire after USER_CACHE_TTL_MS milliseconds, so status changes propagate quickly. */
const USER_CACHE_TTL_MS = 10_000; // 10 seconds

type CachedUser = { user: SessionUser; expiresAt: number };
const userCache = new Map<string, CachedUser>();

function cacheKey(userId: string, sessionId?: string): string {
  return `${userId}:${sessionId || ''}`;
}

/** Drop cached session entries for a user (e.g. after login rotates sessionId). */
export function invalidateUserSessionCache(userId: string): void {
  for (const key of userCache.keys()) {
    if (key === userId || key.startsWith(`${userId}:`)) {
      userCache.delete(key);
    }
  }
}

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  constructor(
    config: ConfigService,
    @InjectRepository(User)
    private readonly usersRepo: Repository<User>,
  ) {
    super({
      jwtFromRequest: ExtractJwt.fromExtractors([
        (req: Request) => req?.cookies?.[AUTH_COOKIE] ?? null,
        extractBearerToken,
      ]),
      ignoreExpiration: false,
      secretOrKey: config.getOrThrow<string>('JWT_SECRET'),
    });
  }

  async validate(payload: JwtPayload): Promise<SessionUser> {
    if (!payload.sub || !payload.email) {
      throw new UnauthorizedException('Yetkisiz erişim');
    }

    const key = cacheKey(payload.sub, payload.sessionId);
    const cached = userCache.get(key);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.user;
    }

    const user = await this.usersRepo.findOne({
      where: { id: payload.sub },
      select: ['id', 'email', 'name', 'role', 'status', 'currentSessionId'],
    });
    if (!user) {
      invalidateUserSessionCache(payload.sub);
      throw new UnauthorizedException('Yetkisiz erişim');
    }
    if (user.status === UserStatusEnum.REJECTED || user.status === UserStatusEnum.SUSPENDED) {
      invalidateUserSessionCache(payload.sub);
      throw new UnauthorizedException(
        user.status === UserStatusEnum.REJECTED
          ? 'Hesabınız reddedildi. Lütfen yönetici ile iletişime geçin.'
          : 'Hesabınız askıya alındı. Lütfen yönetici ile iletişime geçin.',
      );
    }

    const sessionUser: SessionUser = {
      sub: user.id,
      email: user.email,
      role: user.role,
      name: user.name,
      status: user.status,
      sessionId: payload.sessionId,
    };

    if (user.role === 'SAILOR') {
      if (user.currentSessionId && user.currentSessionId !== payload.sessionId) {
        invalidateUserSessionCache(payload.sub);
        throw new UnauthorizedException('Oturumunuz başka bir cihazdan giriş yapıldığı için sonlandırıldı.');
      }
    }

    // Cache the resolved user for a short TTL to eliminate duplicate DB lookups
    // within the same page-load burst of parallel requests.
    userCache.set(key, { user: sessionUser, expiresAt: Date.now() + USER_CACHE_TTL_MS });

    return sessionUser;
  }
}

import { AsyncLocalStorage } from 'node:async_hooks';
import {
  type CallHandler,
  type CanActivate,
  createParamDecorator,
  type ExecutionContext,
  ForbiddenException,
  Injectable,
  type NestInterceptor,
  SetMetadata,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { AuthUser } from '@tunako/nest';
import type { Request } from 'express';
import { Observable } from 'rxjs';

export const ACT_AS_HEADER = 'x-tunako-act-as';
export const ACT_AS_ROLE = 'drive:act-as';
const ACCEPTS_ACT_AS = 'drive:acceptsActAs';

/** Marks an operation the contract lists `X-Tunako-Act-As` on. Everywhere else the header is refused. */
export const AcceptsActAs = () => SetMetadata(ACCEPTS_ACT_AS, true);

/** The person the call is made for. `via` is the service account that called, only when it acts for somebody. */
export type Actor = AuthUser & { via?: string };

const header = (req: Request): string | undefined => {
  const v = req.headers[ACT_AS_HEADER];
  return Array.isArray(v) ? v[0] : v;
};

/**
 * Who calls through a service account that holds `drive:act-as`, for the user named by the header.
 * `AuthUser` does not carry the `app_roles` claim yet, so it is read from the token here: AuthGuard (a global
 * guard, run before any parameter decorator) has already verified the signature of this very token.
 */
function appRoles(req: Request): string[] {
  const token = (req.headers.authorization ?? '').slice(7).trim();
  try {
    const claim = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8')).app_roles;
    return Array.isArray(claim) ? claim.filter((r) => typeof r === 'string') : [];
  } catch {
    return [];
  }
}

/** The effective user of an operation that accepts the header: the person named in it, or the caller. */
export const ActingUser = createParamDecorator((_data: unknown, ctx: ExecutionContext): Actor => {
  const req = ctx.switchToHttp().getRequest<Request & { user: AuthUser }>();
  const asked = header(req)?.trim();
  if (asked === undefined) return req.user;
  if (req.user.kind !== 'service' || !appRoles(req).includes(ACT_AS_ROLE))
    throw new ForbiddenException(`${ACT_AS_HEADER} needs an ID service account with the ${ACT_AS_ROLE} role`);
  if (!asked) throw new ForbiddenException(`${ACT_AS_HEADER} is empty`);
  // The audit trail reads "service X acting as user Y": Y is the author, X goes in `via`.
  const store = viaStore.getStore();
  if (store) store.via = req.user.id;
  return { ...req.user, id: asked, via: req.user.id };
});

/** Refuses the header on every operation that does not accept it (share and delete among them). */
@Injectable()
export class ActAsGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(ctx: ExecutionContext): boolean {
    const req = ctx.switchToHttp().getRequest<Request>();
    if (header(req) === undefined) return true;
    if (!this.reflector.getAllAndOverride<boolean>(ACCEPTS_ACT_AS, [ctx.getHandler(), ctx.getClass()]))
      throw new ForbiddenException(`${ACT_AS_HEADER} is not accepted on this operation`);
    return true;
  }
}

/**
 * The service account of the current request, for the activity log, which is written deep inside services
 * that only know a user id. The interceptor opens the store around the handler (parameter decorators run
 * inside it), `ActingUser` fills it.
 */
export const viaStore = new AsyncLocalStorage<{ via?: string }>();

@Injectable()
export class ViaInterceptor implements NestInterceptor {
  intercept(_ctx: ExecutionContext, next: CallHandler): Observable<unknown> {
    return new Observable((sub) => viaStore.run({}, () => next.handle().subscribe(sub)));
  }
}

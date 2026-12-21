import { createParamDecorator, ExecutionContext } from '@nestjs/common';

export type UserRoleName = 'admin' | 'chancellery' | 'buxgalter' | 'mini_bux' | 'user';

export interface CurrentUserPayload {
  id: string;
  login: string;
  role: UserRoleName;
  canSeeProtected?: boolean;
}

export const CurrentUser = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): CurrentUserPayload => {
    const req = ctx.switchToHttp().getRequest();
    return req.user;
  },
);

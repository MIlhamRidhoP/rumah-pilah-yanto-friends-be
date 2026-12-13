import { SetMetadata } from '@nestjs/common';
import type { GlobalRole } from '@green-community/types';

export const GLOBAL_ROLES_KEY = 'globalRoles';
export const Roles = (...roles: GlobalRole[]) => SetMetadata(GLOBAL_ROLES_KEY, roles);

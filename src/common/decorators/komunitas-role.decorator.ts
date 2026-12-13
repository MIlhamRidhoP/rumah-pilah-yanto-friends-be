import { SetMetadata } from '@nestjs/common';
import type { KomunitasRole } from '@green-community/types';

export const KOMUNITAS_ROLES_KEY = 'komunitasRoles';
/**
 * Guards a route so the caller must hold one of `roles` on the Komunitas
 * identified by the `:komunitasId` route param (or `komunitasId` body field).
 * A global admin (checked separately by RolesGuard/AllowGlobalAdmin) always bypasses this.
 */
export const KomunitasRoles = (...roles: KomunitasRole[]) => SetMetadata(KOMUNITAS_ROLES_KEY, roles);

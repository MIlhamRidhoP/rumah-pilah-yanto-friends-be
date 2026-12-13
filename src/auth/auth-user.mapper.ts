import type { AuthUser, GlobalRole, KomunitasRole } from '@green-community/types';

/** A Prisma `User` loaded with its `globalRoles` and (active) `memberships` + komunitas name. */
export interface UserWithRoles {
  id: string;
  email: string;
  name: string;
  avatarUrl: string | null;
  mustChangePassword?: boolean;
  globalRoles: { role: 'SUPER_ADMIN' | 'REGIONAL_ADMIN' }[];
  memberships: {
    id: string;
    komunitasId: string;
    role: 'PENGURUS' | 'PETUGAS' | 'ANGGOTA';
    memberCode: string | null;
    // C19: bila `verificationStatus` ikut dimuat, keanggotaan di komunitas yang belum/tidak APPROVED tidak masuk ke AuthUser.
    komunitas: { name: string; verificationStatus?: string };
  }[];
}

/**
 * Shapes a DB user row into the `AuthUser` the rest of the app authorizes against.
 * Shared by the login/refresh paths (AuthService) and by JwtStrategy, which re-runs it
 * on every request so role/membership changes don't wait for a re-login.
 */
export function toAuthUser(user: UserWithRoles): AuthUser {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    avatarUrl: user.avatarUrl,
    mustChangePassword: user.mustChangePassword ?? false,
    globalRole: (user.globalRoles[0]?.role as GlobalRole) ?? null,
    memberships: user.memberships
      .filter((m) => m.komunitas.verificationStatus === undefined || m.komunitas.verificationStatus === 'APPROVED')
      .map((m) => ({
        membershipId: m.id,
        komunitasId: m.komunitasId,
        komunitasName: m.komunitas.name,
        role: m.role as KomunitasRole,
        memberCode: m.memberCode
      }))
  };
}

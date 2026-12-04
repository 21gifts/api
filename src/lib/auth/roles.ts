import type { AccountRole } from '@/lib/auth/store';

/** Identity list of live roles in hierarchy order. */
export const ROLE_ORDER: readonly AccountRole[] = [
  'basis',
  'verified',
  'director',
  'moderator',
  'fond',
  'software_developer',
  'initiator',
  'founder',
];

const ROLE_RANK: Record<AccountRole, number> = {
  basis: 0,
  verified: 1,
  director: 2,
  moderator: 3,
  fond: 4,
  software_developer: 5,
  initiator: 6,
  founder: 7,
};

/**
 * Rank of `role` from the rank map (basis 0, verified 1, director 2,
 * moderator 3, fond 4, software_developer 5, initiator 6, founder 7).
 * {@link ROLE_ORDER} is the identity list.
 *
 * @param role - Live account role.
 * @returns Integer rank 0–7.
 */
export function roleRank(role: AccountRole): number {
  return ROLE_RANK[role];
}

/**
 * Whether `role` meets a minimum on the product hierarchy. A higher rank
 * can do everything a lower rank can; equal ranks can do the same things.
 * Every permission check, including the daily payout roster, names a
 * minimum role and uses this function; an equality test on the caller's
 * role is a defect. The one named exception is
 * {@link earnsModeratorGroupPay} (no moderator-group payout for
 * `software_developer`); that function excludes the `director` with the
 * normal minimum `roleAtLeast(role, 'moderator')`. The roster permission is
 * {@link canEditDailyPayoutRoster}.
 *
 * @param role - Caller's live role.
 * @param min - Minimum role that may proceed.
 * @returns Whether {@link roleRank} of `role` is ≥ that of `min`.
 */
export function roleAtLeast(role: AccountRole, min: AccountRole): boolean {
  return roleRank(role) >= roleRank(min);
}

/**
 * Whether an account may sign payouts for the one configured Fond account.
 *
 * True only for an account at least `fond`, the configured username after
 * trim and lower-case, and not the platform account.
 *
 * @param account - Role, platform flag, and optional username.
 * @param fondUsername - Configured `FOND_USERNAME`.
 * @returns `true` only for the one configured, non-platform Fond account.
 */
export function canSignFondPayouts(
  account: { role: AccountRole; isPlatform?: boolean; username?: string | null },
  fondUsername: string,
): boolean {
  if (
    !roleAtLeast(account.role, 'fond') ||
    account.isPlatform === true ||
    account.username === null ||
    account.username === undefined
  ) {
    return false;
  }
  return account.username.trim().toLowerCase() === fondUsername.trim().toLowerCase();
}

/**
 * Whether an account belongs to the closed Moderators group.
 *
 * Every account that is at least a director does. The director (film
 * director, rank 2) is a group member without any moderator permission
 * (user decision 2026-12-01); every moderator permission stays
 * `roleAtLeast(role, 'moderator')`. The platform account is a house
 * identity, not a person in the staff room, whatever role it carries.
 *
 * @param account - Role plus optional platform flag.
 * @returns `true` for a non-platform account that is at least a director.
 */
export function isModeratorGroupMember(account: {
  role: AccountRole;
  isPlatform?: boolean;
}): boolean {
  return account.isPlatform !== true && roleAtLeast(account.role, 'director');
}

/**
 * Whether an account earns the moderator-group spend ping.
 *
 * The software developer is a member of the closed Moderators group with
 * every moderator permission, but is not paid for moderator-group messages
 * (user decision 2026-11-09). This is the one named exception: no
 * moderator-group payout for `software_developer`. The director is a member
 * of the group without moderator permissions and is not paid for group
 * messages either (user decision 2026-12-01); the normal minimum
 * `roleAtLeast(role, 'moderator')` excludes it, so no second equality test is
 * needed. Every other {@link isModeratorGroupMember} earns it.
 *
 * @param account - Role plus optional platform flag.
 * @returns `true` for a non-platform account at least `moderator`, except
 *   `software_developer`.
 */
export function earnsModeratorGroupPay(account: {
  role: AccountRole;
  isPlatform?: boolean;
}): boolean {
  return (
    isModeratorGroupMember(account) &&
    roleAtLeast(account.role, 'moderator') &&
    account.role !== 'software_developer'
  );
}

/**
 * Whether the caller may read and edit the daily payout roster.
 *
 * True for at least `initiator`; every lower rank, including
 * `software_developer`, `fond`, `moderator` and `director`, cannot read or
 * edit the roster. This is the same rule as the app.
 *
 * @param role - Caller's live role.
 * @returns `true` for at least `initiator`.
 */
export function canEditDailyPayoutRoster(role: AccountRole): boolean {
  return roleAtLeast(role, 'initiator');
}

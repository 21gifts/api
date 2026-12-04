import { describe, expect, it } from 'vitest';
import type { Account, AccountRole } from '@/lib/auth/store';
import {
  accountTrust,
  buildTrustChain,
  isChainAccount,
  isProjectedTrustEdge,
  isStaffRole,
  pendingModeratorProposals,
  serializeTrustEdge,
  type TrustEdge,
} from '@/lib/trust';

function account(partial: Pick<Account, 'id' | 'role'> & Partial<Account>): Account {
  return {
    linkingKey: null,
    name: null,
    forumLawsDismissed: false,
    location: null,
    viewKey: 'a'.repeat(64),
    createdAt: 1,
    rulesAgreedAt: null,
    ...partial,
  };
}

function edge(
  partial: Pick<TrustEdge, 'id' | 'subjectId' | 'actorId' | 'kind'> & Partial<TrustEdge>,
): TrustEdge {
  return { createdAt: 1, ...partial };
}

describe('isStaffRole', () => {
  it('is true from moderator upwards only', () => {
    const roles: AccountRole[] = [
      'basis',
      'verified',
      'director',
      'moderator',
      'software_developer',
      'fond',
      'initiator',
      'founder',
    ];
    expect(roles.filter(isStaffRole)).toEqual([
      'moderator',
      'software_developer',
      'fond',
      'initiator',
      'founder',
    ]);
  });
});

describe('isChainAccount', () => {
  it('is true for every role at least verified', () => {
    const roles: AccountRole[] = [
      'basis',
      'verified',
      'director',
      'moderator',
      'software_developer',
      'fond',
      'initiator',
      'founder',
    ];
    expect(roles.filter((role) => isChainAccount(account({ id: role, role })))).toEqual([
      'verified',
      'director',
      'moderator',
      'software_developer',
      'fond',
      'initiator',
      'founder',
    ]);
  });
});

describe('isProjectedTrustEdge', () => {
  it('projects verify when the subject is undefined', () => {
    expect(
      isProjectedTrustEdge(
        edge({ id: 'e', subjectId: 'v', actorId: 'm', kind: 'verify' }),
        undefined,
      ),
    ).toBe(true);
  });

  it('projects moderator_appoint', () => {
    expect(
      isProjectedTrustEdge(
        edge({ id: 'e', subjectId: 'm', actorId: 'f', kind: 'moderator_appoint' }),
        account({ id: 'm', role: 'moderator' }),
      ),
    ).toBe(true);
  });

  it('projects moderator_propose when the subject is a moderator', () => {
    expect(
      isProjectedTrustEdge(
        edge({ id: 'e', subjectId: 'm', actorId: 'p', kind: 'moderator_propose' }),
        account({ id: 'm', role: 'moderator' }),
      ),
    ).toBe(true);
  });

  it.each(['software_developer', 'fond', 'initiator', 'founder'] as const)(
    'projects moderator_propose when the subject is promoted to %s',
    (role) => {
      const propose = edge({ id: 'e', subjectId: 's', actorId: 'p', kind: 'moderator_propose' });
      const subject = account({ id: 's', role });
      expect(isProjectedTrustEdge(propose, subject)).toBe(true);
      expect(
        buildTrustChain([account({ id: 'p', role: 'moderator' }), subject], [propose]).edges,
      ).toEqual([{ from: 'p', to: 's', kind: 'moderator_propose' }]);
    },
  );

  it.each(['software_developer', 'initiator', 'founder'] as const)(
    'keeps an older propose for a %s subject instead of dropping the edge',
    (role) => {
      const subject = account({ id: 's', role });
      const propose = edge({
        id: 'e-p',
        subjectId: 's',
        actorId: 'p',
        kind: 'moderator_propose',
        createdAt: 1,
      });
      const appoint = edge({
        id: 'e-a',
        subjectId: 's',
        actorId: 'f',
        kind: 'moderator_appoint',
        createdAt: 2,
      });
      expect(isProjectedTrustEdge(propose, subject, [propose, appoint])).toBe(true);
      expect(isProjectedTrustEdge(appoint, subject, [propose, appoint])).toBe(false);
    },
  );

  it('omits moderator_propose when the subject is a director (not a confirmed moderator)', () => {
    const propose = edge({ id: 'e', subjectId: 'd', actorId: 'p', kind: 'moderator_propose' });
    const director = account({ id: 'd', role: 'director' });
    expect(isProjectedTrustEdge(propose, director)).toBe(false);
    expect(
      buildTrustChain([account({ id: 'p', role: 'moderator' }), director], [propose]).edges,
    ).toEqual([]);
  });

  it('omits moderator_propose when the subject is verified', () => {
    expect(
      isProjectedTrustEdge(
        edge({ id: 'e', subjectId: 'v', actorId: 'm', kind: 'moderator_propose' }),
        account({ id: 'v', role: 'verified' }),
      ),
    ).toBe(false);
  });

  it('omits moderator_propose when the subject is undefined', () => {
    expect(
      isProjectedTrustEdge(
        edge({ id: 'e', subjectId: 'm', actorId: 'p', kind: 'moderator_propose' }),
        undefined,
      ),
    ).toBe(false);
  });

  it('omits moderator_confirm even when the subject is a moderator', () => {
    expect(
      isProjectedTrustEdge(
        edge({ id: 'e', subjectId: 'm', actorId: 'f', kind: 'moderator_confirm' }),
        account({ id: 'm', role: 'moderator' }),
      ),
    ).toBe(false);
  });

  it('omits moderator_reject even when the subject is a moderator', () => {
    expect(
      isProjectedTrustEdge(
        edge({ id: 'e', subjectId: 'm', actorId: 'f', kind: 'moderator_reject' }),
        account({ id: 'm', role: 'moderator' }),
      ),
    ).toBe(false);
  });

  it('omits appoint when an older verify sibling exists for a moderator', () => {
    const subject = account({ id: 'm', role: 'moderator' });
    const verify = edge({
      id: 'e-v',
      subjectId: 'm',
      actorId: 's',
      kind: 'verify',
      createdAt: 10,
    });
    const appoint = edge({
      id: 'e-a',
      subjectId: 'm',
      actorId: 'f',
      kind: 'moderator_appoint',
      createdAt: 20,
    });
    const siblings = [verify, appoint];
    expect(isProjectedTrustEdge(appoint, subject, siblings)).toBe(false);
    expect(isProjectedTrustEdge(verify, subject, siblings)).toBe(true);
  });

  it('omits verify when an older appoint sibling exists for a moderator', () => {
    const subject = account({ id: 'm', role: 'moderator' });
    const appoint = edge({
      id: 'e-a',
      subjectId: 'm',
      actorId: 'f',
      kind: 'moderator_appoint',
      createdAt: 10,
    });
    const verify = edge({
      id: 'e-v',
      subjectId: 'm',
      actorId: 's',
      kind: 'verify',
      createdAt: 20,
    });
    const siblings = [appoint, verify];
    expect(isProjectedTrustEdge(appoint, subject, siblings)).toBe(true);
    expect(isProjectedTrustEdge(verify, subject, siblings)).toBe(false);
  });

  it('projects only verify when it is older than propose and appoint for a moderator', () => {
    const subject = account({ id: 'm', role: 'moderator' });
    const verify = edge({
      id: 'e-v',
      subjectId: 'm',
      actorId: 's',
      kind: 'verify',
      createdAt: 10,
    });
    const propose = edge({
      id: 'e-p',
      subjectId: 'm',
      actorId: 'p',
      kind: 'moderator_propose',
      createdAt: 20,
    });
    const appoint = edge({
      id: 'e-a',
      subjectId: 'm',
      actorId: 'f',
      kind: 'moderator_appoint',
      createdAt: 30,
    });
    const siblings = [verify, propose, appoint];
    expect(isProjectedTrustEdge(verify, subject, siblings)).toBe(true);
    expect(isProjectedTrustEdge(propose, subject, siblings)).toBe(false);
    expect(isProjectedTrustEdge(appoint, subject, siblings)).toBe(false);
  });

  it('projects only propose when it is older than verify and appoint for a moderator', () => {
    const subject = account({ id: 'm', role: 'moderator' });
    const propose = edge({
      id: 'e-p',
      subjectId: 'm',
      actorId: 'p',
      kind: 'moderator_propose',
      createdAt: 10,
    });
    const verify = edge({
      id: 'e-v',
      subjectId: 'm',
      actorId: 's',
      kind: 'verify',
      createdAt: 20,
    });
    const appoint = edge({
      id: 'e-a',
      subjectId: 'm',
      actorId: 'f',
      kind: 'moderator_appoint',
      createdAt: 30,
    });
    const siblings = [propose, verify, appoint];
    expect(isProjectedTrustEdge(propose, subject, siblings)).toBe(true);
    expect(isProjectedTrustEdge(verify, subject, siblings)).toBe(false);
    expect(isProjectedTrustEdge(appoint, subject, siblings)).toBe(false);
  });

  it('projects appoint when a moderator has no verify or propose sibling', () => {
    const subject = account({ id: 'm', role: 'moderator' });
    const appoint = edge({ id: 'e-a', subjectId: 'm', actorId: 'f', kind: 'moderator_appoint' });
    expect(isProjectedTrustEdge(appoint, subject, [appoint])).toBe(true);
  });

  it('projects only the oldest propose when several propose rows exist', () => {
    const subject = account({ id: 'm', role: 'moderator' });
    const first = edge({
      id: 'e-p1',
      subjectId: 'm',
      actorId: 'a',
      kind: 'moderator_propose',
      createdAt: 1,
    });
    const second = edge({
      id: 'e-p2',
      subjectId: 'm',
      actorId: 'b',
      kind: 'moderator_propose',
      createdAt: 2,
    });
    const siblings = [first, second];
    expect(isProjectedTrustEdge(first, subject, siblings)).toBe(true);
    expect(isProjectedTrustEdge(second, subject, siblings)).toBe(false);
    const chainActors = new Set(['b']);
    expect(isProjectedTrustEdge(first, subject, siblings, chainActors)).toBe(false);
    expect(isProjectedTrustEdge(second, subject, siblings, chainActors)).toBe(true);
    expect(isProjectedTrustEdge(first, subject, siblings, new Set())).toBe(false);
    expect(isProjectedTrustEdge(second, subject, siblings, new Set())).toBe(false);
  });
});

describe('buildTrustChain', () => {
  it('returns empty arrays when there are no staff or verified accounts', () => {
    expect(buildTrustChain([account({ id: 'b', role: 'basis' })], [])).toEqual({
      nodes: [],
      edges: [],
    });
  });

  it('emits a node with role initiator', () => {
    expect(buildTrustChain([account({ id: 'i', role: 'initiator', name: 'I' })], []).nodes).toEqual(
      [{ id: 'i', name: 'I', role: 'initiator' }],
    );
  });

  it('sorts a director between moderator and verified', () => {
    const chain = buildTrustChain(
      [
        account({ id: 'v', role: 'verified', createdAt: 1, name: 'V' }),
        account({ id: 'dir', role: 'director', createdAt: 2, name: 'Dir' }),
        account({ id: 'm', role: 'moderator', createdAt: 3, name: 'M' }),
      ],
      [],
    );
    expect(chain.nodes.map((node) => node.id)).toEqual(['m', 'dir', 'v']);
    expect(chain.nodes[1]).toEqual({ id: 'dir', name: 'Dir', role: 'director' });
  });

  it('sorts founder, initiator, software developer, fond, moderator, then verified; oldest createdAt then id', () => {
    const verifiedLate = account({ id: 'v2', role: 'verified', createdAt: 3, name: 'V2' });
    const verifiedEarly = account({ id: 'v1', role: 'verified', createdAt: 2, name: 'V1' });
    const verifiedTieHigh = account({ id: 'v9', role: 'verified', createdAt: 2, name: 'V9' });
    const initiatorEarly = account({ id: 'i', role: 'initiator', createdAt: 4, name: 'Init' });
    const fond = account({ id: 'd', role: 'fond', createdAt: 5, name: 'Fond' });
    const developer = account({
      id: 's',
      role: 'software_developer',
      createdAt: 6,
      name: 'Dev',
    });
    const moderator = account({ id: 'm', role: 'moderator', createdAt: 9, name: 'Mod' });
    const founderLate = account({ id: 'f2', role: 'founder', createdAt: 8, name: 'F2' });
    const founderEarly = account({ id: 'f1', role: 'founder', createdAt: 1, name: 'F1' });
    const basis = account({
      id: 'b',
      role: 'basis',
      createdAt: 0,
      name: 'Basis',
      viewKey: 'b'.repeat(64),
      linkingKey: 'aa'.repeat(32),
    });
    const chain = buildTrustChain(
      [
        verifiedLate,
        verifiedTieHigh,
        verifiedEarly,
        initiatorEarly,
        fond,
        developer,
        moderator,
        founderLate,
        founderEarly,
        basis,
      ],
      [],
    );
    expect(chain.nodes.map((node) => node.id)).toEqual([
      'f1',
      'f2',
      'i',
      's',
      'd',
      'm',
      'v1',
      'v9',
      'v2',
    ]);
    expect(chain.nodes[2]).toEqual({ id: 'i', name: 'Init', role: 'initiator' });
    expect(chain.nodes[3]).toEqual({ id: 's', name: 'Dev', role: 'software_developer' });
    expect(chain.nodes[4]).toEqual({ id: 'd', name: 'Fond', role: 'fond' });
    expect(chain.nodes[0]).toEqual({ id: 'f1', name: 'F1', role: 'founder' });
    expect(chain.nodes[0]).not.toHaveProperty('lightningAddress');
    expect(chain.nodes[0]).not.toHaveProperty('viewKey');
    expect(chain.nodes[0]).not.toHaveProperty('linkingKey');
    const early = account({ id: 'va', role: 'verified', createdAt: 2 });
    const lateId = account({ id: 'vz', role: 'verified', createdAt: 2 });
    expect(buildTrustChain([lateId, early], []).nodes.map((node) => node.id)).toEqual(['va', 'vz']);
    expect(buildTrustChain([early, lateId], []).nodes.map((node) => node.id)).toEqual(['va', 'vz']);
    expect(chain.edges).toEqual([]);
  });

  it('keeps equal role, createdAt, and id as a sort tie', () => {
    const one = account({ id: 'same', role: 'founder', createdAt: 1, name: 'A' });
    const dup = account({ id: 'same', role: 'founder', createdAt: 1, name: 'B' });
    const chain = buildTrustChain([one, dup], []);
    expect(chain.nodes.map((node) => node.id)).toEqual(['same', 'same']);
  });

  it('projects stored public edges, omits confirm, and shows propose only for moderators', () => {
    const founder = account({ id: 'f', role: 'founder', name: 'F' });
    const proposer = account({ id: 'p', role: 'moderator', name: 'P', createdAt: 2 });
    const moderator = account({ id: 'm', role: 'moderator', name: 'M', createdAt: 3 });
    const verified = account({ id: 'v', role: 'verified', name: 'V' });
    const basis = account({ id: 'b', role: 'basis', name: 'B' });
    const disconnected = account({ id: 'd', role: 'verified', name: 'D' });
    const edges: TrustEdge[] = [
      edge({ id: 'e-verify', subjectId: 'v', actorId: 'm', kind: 'verify' }),
      edge({ id: 'e-pending', subjectId: 'v', actorId: 'm', kind: 'moderator_propose' }),
      edge({
        id: 'e-propose',
        subjectId: 'm',
        actorId: 'p',
        kind: 'moderator_propose',
        createdAt: 10,
      }),
      edge({
        id: 'e-confirm',
        subjectId: 'm',
        actorId: 'f',
        kind: 'moderator_confirm',
        createdAt: 15,
      }),
      edge({
        id: 'e-appoint',
        subjectId: 'm',
        actorId: 'f',
        kind: 'moderator_appoint',
        createdAt: 20,
      }),
      edge({ id: 'e-basis-actor', subjectId: 'v', actorId: 'b', kind: 'verify' }),
      edge({ id: 'e-basis-subject', subjectId: 'b', actorId: 'f', kind: 'verify' }),
    ];
    const chain = buildTrustChain(
      [founder, proposer, moderator, verified, basis, disconnected],
      edges,
    );
    expect(chain.nodes.map((node) => node.id)).toEqual(['f', 'p', 'm', 'd', 'v']);
    expect(chain.edges).toEqual([
      { from: 'm', to: 'v', kind: 'verify' },
      { from: 'p', to: 'm', kind: 'moderator_propose' },
    ]);
    expect(chain.edges.map((item) => item.kind)).not.toContain('moderator_confirm');
    expect(chain.edges.some((item) => item.to === 'd')).toBe(false);
  });

  it('omits founder appoint when another moderator already verified the subject', () => {
    const founder = account({ id: 'f', role: 'founder', createdAt: 1 });
    const verifier = account({ id: 's', role: 'moderator', createdAt: 2 });
    const subject = account({ id: 'r', role: 'moderator', createdAt: 3 });
    const chain = buildTrustChain(
      [founder, verifier, subject],
      [
        edge({ id: 'e-v', subjectId: 'r', actorId: 's', kind: 'verify', createdAt: 10 }),
        edge({
          id: 'e-a',
          subjectId: 'r',
          actorId: 'f',
          kind: 'moderator_appoint',
          createdAt: 11,
        }),
      ],
    );
    expect(chain.nodes.map((node) => node.id)).toEqual(['f', 's', 'r']);
    expect(chain.edges).toEqual([{ from: 's', to: 'r', kind: 'verify' }]);
  });
});

describe('accountTrust', () => {
  it('returns all-null when the subject has no edges', () => {
    expect(accountTrust('s', [account({ id: 's', role: 'basis' })], [])).toEqual({
      verifiedBy: null,
      proposedBy: null,
      confirmedBy: null,
      appointedBy: null,
    });
  });

  it('picks the latest edge of each kind by createdAt then id, with live actor names', () => {
    const subject = account({ id: 's', role: 'verified', name: 'Sub' });
    const ada = account({ id: 'ada', role: 'moderator', name: 'Ada' });
    const bob = account({ id: 'bob', role: 'founder', name: 'Bob' });
    const unnamed = account({ id: 'u', role: 'moderator', name: null });
    const edges: TrustEdge[] = [
      edge({ id: 'v-old', subjectId: 's', actorId: 'ada', kind: 'verify', createdAt: 1 }),
      edge({ id: 'v-new', subjectId: 's', actorId: 'bob', kind: 'verify', createdAt: 2 }),
      edge({ id: 'p-a', subjectId: 's', actorId: 'ada', kind: 'moderator_propose', createdAt: 5 }),
      edge({ id: 'p-b', subjectId: 's', actorId: 'bob', kind: 'moderator_propose', createdAt: 5 }),
      edge({ id: 'c1', subjectId: 's', actorId: 'u', kind: 'moderator_confirm', createdAt: 3 }),
      edge({
        id: 'a1',
        subjectId: 's',
        actorId: 'missing',
        kind: 'moderator_appoint',
        createdAt: 4,
      }),
      edge({ id: 'other', subjectId: 'x', actorId: 'ada', kind: 'verify', createdAt: 9 }),
    ];
    expect(accountTrust('s', [subject, ada, bob, unnamed], edges)).toEqual({
      verifiedBy: { id: 'bob', name: 'Bob' },
      proposedBy: { id: 'bob', name: 'Bob' },
      confirmedBy: { id: 'u', name: null },
      appointedBy: { id: 'missing', name: null },
    });
  });
});

describe('pendingModeratorProposals', () => {
  it('returns an empty list when there are no edges', () => {
    expect(pendingModeratorProposals([account({ id: 's', role: 'verified' })], [])).toEqual([]);
  });

  it('returns one row with live names for a propose on a verified subject', () => {
    const subject = account({ id: 's', role: 'verified', name: 'Ada' });
    const actor = account({ id: 'm', role: 'moderator', name: 'Mod' });
    const edges: TrustEdge[] = [
      edge({ id: 'v1', subjectId: 's', actorId: 'm', kind: 'verify', createdAt: 1 }),
      edge({
        id: 'p1',
        subjectId: 's',
        actorId: 'm',
        kind: 'moderator_propose',
        createdAt: 10,
      }),
    ];
    expect(pendingModeratorProposals([subject, actor], edges)).toEqual([
      {
        id: 'p1',
        subject: { id: 's', name: 'Ada', role: 'verified' },
        proposedBy: { id: 'm', name: 'Mod' },
        createdAt: 10,
      },
    ]);
  });

  it('sets subject.name to null when the verified subject name is null', () => {
    const subject = account({ id: 's', role: 'verified', name: null });
    const actor = account({ id: 'm', role: 'moderator', name: 'Mod' });
    const propose = edge({
      id: 'p1',
      subjectId: 's',
      actorId: 'm',
      kind: 'moderator_propose',
      createdAt: 10,
    });
    expect(pendingModeratorProposals([subject, actor], [propose])).toEqual([
      {
        id: 'p1',
        subject: { id: 's', name: null, role: 'verified' },
        proposedBy: { id: 'm', name: 'Mod' },
        createdAt: 10,
      },
    ]);
  });

  it('omits a propose whose subject is still basis', () => {
    const subject = account({ id: 's', role: 'basis', name: 'Ada' });
    const actor = account({ id: 'm', role: 'moderator', name: 'Mod' });
    const propose = edge({ id: 'p1', subjectId: 's', actorId: 'm', kind: 'moderator_propose' });
    expect(pendingModeratorProposals([subject, actor], [propose])).toEqual([]);
  });

  it('omits a propose when the subject also has a confirm edge', () => {
    const subject = account({ id: 's', role: 'verified', name: 'Ada' });
    const actor = account({ id: 'm', role: 'moderator', name: 'Mod' });
    const edges: TrustEdge[] = [
      edge({ id: 'p1', subjectId: 's', actorId: 'm', kind: 'moderator_propose' }),
      edge({ id: 'c1', subjectId: 's', actorId: 'f', kind: 'moderator_confirm' }),
    ];
    expect(pendingModeratorProposals([subject, actor], edges)).toEqual([]);
  });

  it('omits a propose when the subject also has an appoint edge', () => {
    const subject = account({ id: 's', role: 'verified', name: 'Ada' });
    const actor = account({ id: 'm', role: 'moderator', name: 'Mod' });
    const edges: TrustEdge[] = [
      edge({ id: 'p1', subjectId: 's', actorId: 'm', kind: 'moderator_propose' }),
      edge({ id: 'a1', subjectId: 's', actorId: 'f', kind: 'moderator_appoint' }),
    ];
    expect(pendingModeratorProposals([subject, actor], edges)).toEqual([]);
  });

  it('omits a propose when the subject account is missing', () => {
    const actor = account({ id: 'm', role: 'moderator', name: 'Mod' });
    const propose = edge({ id: 'p1', subjectId: 's', actorId: 'm', kind: 'moderator_propose' });
    expect(pendingModeratorProposals([actor], [propose])).toEqual([]);
  });

  it('sets proposedBy.name to null when the actor account is missing', () => {
    const subject = account({ id: 's', role: 'verified', name: 'Ada' });
    const propose = edge({
      id: 'p1',
      subjectId: 's',
      actorId: 'missing',
      kind: 'moderator_propose',
      createdAt: 4,
    });
    expect(pendingModeratorProposals([subject], [propose])).toEqual([
      {
        id: 'p1',
        subject: { id: 's', name: 'Ada', role: 'verified' },
        proposedBy: { id: 'missing', name: null },
        createdAt: 4,
      },
    ]);
  });

  it('sorts two pending proposes oldest createdAt first', () => {
    const early = account({ id: 's1', role: 'verified', name: 'Ada' });
    const late = account({ id: 's2', role: 'verified', name: 'Bob' });
    const actor = account({ id: 'm', role: 'moderator', name: 'Mod' });
    const edges: TrustEdge[] = [
      edge({
        id: 'p-late',
        subjectId: 's2',
        actorId: 'm',
        kind: 'moderator_propose',
        createdAt: 20,
      }),
      edge({
        id: 'p-early',
        subjectId: 's1',
        actorId: 'm',
        kind: 'moderator_propose',
        createdAt: 10,
      }),
    ];
    expect(
      pendingModeratorProposals([late, early, actor], edges).map((row) => row.subject.id),
    ).toEqual(['s1', 's2']);
  });

  it('omits founder and moderator subjects that still have a stale propose', () => {
    const founder = account({ id: 'f', role: 'founder', name: 'F' });
    const moderator = account({ id: 'm', role: 'moderator', name: 'M' });
    const actor = account({ id: 'a', role: 'founder', name: 'Actor' });
    const edges: TrustEdge[] = [
      edge({ id: 'pf', subjectId: 'f', actorId: 'a', kind: 'moderator_propose' }),
      edge({ id: 'pm', subjectId: 'm', actorId: 'a', kind: 'moderator_propose' }),
    ];
    expect(pendingModeratorProposals([founder, moderator, actor], edges)).toEqual([]);
  });

  it('omits a director subject that still has a stale propose', () => {
    const director = account({ id: 'd', role: 'director', name: 'D' });
    const actor = account({ id: 'a', role: 'founder', name: 'Actor' });
    const edges: TrustEdge[] = [
      edge({ id: 'pd', subjectId: 'd', actorId: 'a', kind: 'moderator_propose' }),
    ];
    expect(pendingModeratorProposals([director, actor], edges)).toEqual([]);
  });

  it('keeps the latest propose per subject by createdAt then id', () => {
    const subject = account({ id: 's', role: 'verified', name: 'Ada' });
    const ada = account({ id: 'ada', role: 'moderator', name: 'Ada Mod' });
    const bob = account({ id: 'bob', role: 'founder', name: 'Bob' });
    const edges: TrustEdge[] = [
      edge({
        id: 'p-old',
        subjectId: 's',
        actorId: 'ada',
        kind: 'moderator_propose',
        createdAt: 1,
      }),
      edge({
        id: 'p-a',
        subjectId: 's',
        actorId: 'ada',
        kind: 'moderator_propose',
        createdAt: 2,
      }),
      edge({
        id: 'p-new',
        subjectId: 's',
        actorId: 'bob',
        kind: 'moderator_propose',
        createdAt: 2,
      }),
      edge({
        id: 'p-aaa',
        subjectId: 's',
        actorId: 'ada',
        kind: 'moderator_propose',
        createdAt: 2,
      }),
    ];
    expect(pendingModeratorProposals([subject, ada, bob], edges)).toEqual([
      {
        id: 'p-new',
        subject: { id: 's', name: 'Ada', role: 'verified' },
        proposedBy: { id: 'bob', name: 'Bob' },
        createdAt: 2,
      },
    ]);
  });

  it('sorts equal createdAt by propose-edge id', () => {
    const first = account({ id: 's1', role: 'verified', name: 'Ada' });
    const second = account({ id: 's2', role: 'verified', name: 'Bob' });
    const third = account({ id: 's3', role: 'verified', name: 'Cam' });
    const actor = account({ id: 'm', role: 'moderator', name: 'Mod' });
    const edges: TrustEdge[] = [
      edge({ id: 'p-z', subjectId: 's2', actorId: 'm', kind: 'moderator_propose', createdAt: 5 }),
      edge({ id: 'p-a', subjectId: 's1', actorId: 'm', kind: 'moderator_propose', createdAt: 5 }),
      edge({ id: 'p-m', subjectId: 's3', actorId: 'm', kind: 'moderator_propose', createdAt: 5 }),
    ];
    expect(
      pendingModeratorProposals([second, first, third, actor], edges).map((row) => row.subject.id),
    ).toEqual(['s1', 's3', 's2']);
  });

  it('keeps equal createdAt and id as a sort tie', () => {
    const one = account({ id: 's1', role: 'verified', name: 'A' });
    const two = account({ id: 's2', role: 'verified', name: 'B' });
    const actor = account({ id: 'm', role: 'moderator', name: 'Mod' });
    const edges: TrustEdge[] = [
      edge({ id: 'same', subjectId: 's1', actorId: 'm', kind: 'moderator_propose', createdAt: 5 }),
      edge({ id: 'same', subjectId: 's2', actorId: 'm', kind: 'moderator_propose', createdAt: 5 }),
    ];
    expect(
      pendingModeratorProposals([one, two, actor], edges).map((row) => row.subject.id),
    ).toEqual(['s1', 's2']);
  });

  it('is empty after propose t1 then reject t2, then pending again on propose t3', () => {
    const subject = account({ id: 's', role: 'verified', name: 'Ada' });
    const first = account({ id: 'm', role: 'moderator', name: 'Mod' });
    const second = account({ id: 'f', role: 'founder', name: 'Founder' });
    const propose1 = edge({
      id: 'p1',
      subjectId: 's',
      actorId: 'm',
      kind: 'moderator_propose',
      createdAt: 1,
    });
    const reject = edge({
      id: 'r1',
      subjectId: 's',
      actorId: 'f',
      kind: 'moderator_reject',
      createdAt: 2,
    });
    const propose3 = edge({
      id: 'p3',
      subjectId: 's',
      actorId: 'f',
      kind: 'moderator_propose',
      createdAt: 3,
    });
    expect(pendingModeratorProposals([subject, first, second], [propose1, reject])).toEqual([]);
    expect(
      pendingModeratorProposals([subject, first, second], [propose1, reject, propose3]),
    ).toEqual([
      {
        id: 'p3',
        subject: { id: 's', name: 'Ada', role: 'verified' },
        proposedBy: { id: 'f', name: 'Founder' },
        createdAt: 3,
      },
    ]);
  });

  it('stays closed after confirm even when a later propose exists', () => {
    const subject = account({ id: 's', role: 'verified', name: 'Ada' });
    const actor = account({ id: 'm', role: 'moderator', name: 'Mod' });
    const edges: TrustEdge[] = [
      edge({ id: 'p1', subjectId: 's', actorId: 'm', kind: 'moderator_propose', createdAt: 1 }),
      edge({ id: 'c1', subjectId: 's', actorId: 'f', kind: 'moderator_confirm', createdAt: 2 }),
      edge({ id: 'p2', subjectId: 's', actorId: 'm', kind: 'moderator_propose', createdAt: 3 }),
    ];
    expect(pendingModeratorProposals([subject, actor], edges)).toEqual([]);
  });
});

describe('serializeTrustEdge', () => {
  it('emits ISO createdAt and the stored fields', () => {
    expect(
      serializeTrustEdge(
        edge({
          id: 'e1',
          subjectId: 's',
          actorId: 'a',
          kind: 'verify',
          createdAt: Date.parse('2026-09-12T00:00:00.000Z'),
        }),
      ),
    ).toEqual({
      id: 'e1',
      subjectId: 's',
      actorId: 'a',
      kind: 'verify',
      createdAt: '2026-09-12T00:00:00.000Z',
    });
  });
});

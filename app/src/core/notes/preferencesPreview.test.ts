import { expect, it } from 'vitest';
import { proposalDigest, sameProposalIds } from './preferencesPreview';
it('binds exactly the ordered proposal ids', () => {
  expect(proposalDigest(['a', 'b']), 'same ids give same token').toBe(proposalDigest(['a', 'b']));
  expect(proposalDigest(['a', 'b']), 'order changes token').not.toBe(proposalDigest(['b', 'a']));
  expect(proposalDigest(['a']), 'membership changes token').not.toBe(proposalDigest(['a', 'b']));
  expect(sameProposalIds(['a', 'b'], ['a', 'b']), 'same selection').toBe(true);
  expect(sameProposalIds(['a', 'b'], ['b', 'a']), 'different ordered selection').toBe(false);
});

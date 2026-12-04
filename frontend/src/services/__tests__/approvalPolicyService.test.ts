/**
 * approvalPolicyService: request shapes and the refusal to read a null list
 * as "no policies".
 */
const mockQuery = jest.fn();
const mockMutate = jest.fn();
jest.mock('../server', () => ({
  __esModule: true,
  default: {
    query: (...a: unknown[]) => mockQuery(...a),
    mutate: (...a: unknown[]) => mockMutate(...a),
  },
}));

import { approvalPolicyService } from '../approvalPolicyService';

beforeEach(() => jest.clearAllMocks());

describe('listApprovalPolicies', () => {
  test('asks for the organisation and the fields the page shows', async () => {
    mockQuery.mockResolvedValue({ listApprovalPolicies: [] });
    await approvalPolicyService.listApprovalPolicies('org-a');
    const [query, variables] = mockQuery.mock.calls[0];
    expect(variables).toEqual({ orgId: 'org-a' });
    expect(query).toContain('listApprovalPolicies(orgId: $orgId)');
    for (const field of ['policyId', 'version', 'valid', 'argMatch', 'timeoutSeconds']) {
      expect(query).toContain(field);
    }
  });

  test('returns the rows', async () => {
    mockQuery.mockResolvedValue({ listApprovalPolicies: [{ policyId: 'p' }] });
    await expect(approvalPolicyService.listApprovalPolicies('org-a')).resolves.toEqual([
      { policyId: 'p' },
    ]);
  });

  test.each([[{ listApprovalPolicies: null }], [{}], [null]])(
    'a null result (%p) is an error, not an empty list',
    async (data) => {
      mockQuery.mockResolvedValue(data);
      await expect(approvalPolicyService.listApprovalPolicies('org-a')).rejects.toThrow(
        'Failed to load approval policies',
      );
    },
  );
});

describe('putApprovalPolicy', () => {
  const input = { orgId: 'org-a', selector: { toolName: 'shell' }, action: 'deny' };

  test('sends the input unchanged and returns the saved policy', async () => {
    mockMutate.mockResolvedValue({ putApprovalPolicy: { policyId: 'p', version: 1 } });
    await expect(approvalPolicyService.putApprovalPolicy(input)).resolves.toEqual({
      policyId: 'p',
      version: 1,
    });
    expect(mockMutate.mock.calls[0][1]).toEqual({ input });
    expect(mockMutate.mock.calls[0][0]).toContain('putApprovalPolicy(input: $input)');
  });

  test('a null result is an error', async () => {
    mockMutate.mockResolvedValue({ putApprovalPolicy: null });
    await expect(approvalPolicyService.putApprovalPolicy(input)).rejects.toThrow(
      'The policy was not saved',
    );
  });

  test('a server error propagates for the page to explain', async () => {
    mockMutate.mockRejectedValue(new Error('ConflictError: stale'));
    await expect(approvalPolicyService.putApprovalPolicy(input)).rejects.toThrow('ConflictError');
  });
});

describe('deleteApprovalPolicy', () => {
  test('sends the organisation and the policy id', async () => {
    mockMutate.mockResolvedValue({
      deleteApprovalPolicy: { orgId: 'org-a', policyId: 'p', deleted: true },
    });
    await expect(approvalPolicyService.deleteApprovalPolicy('org-a', 'p')).resolves.toEqual({
      orgId: 'org-a',
      policyId: 'p',
      deleted: true,
    });
    expect(mockMutate.mock.calls[0][1]).toEqual({ orgId: 'org-a', policyId: 'p' });
  });

  test('a null result is an error', async () => {
    mockMutate.mockResolvedValue({ deleteApprovalPolicy: null });
    await expect(approvalPolicyService.deleteApprovalPolicy('org-a', 'p')).rejects.toThrow(
      'The policy was not deleted',
    );
  });
});

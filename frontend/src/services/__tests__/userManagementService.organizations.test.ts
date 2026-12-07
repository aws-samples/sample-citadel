/**
 * userManagementService (organisations) — enforcement mode fields on
 * listOrganizations and the setOrganizationEnforcementMode mutation.
 */
import * as fs from 'fs';
import * as path from 'path';
import { buildSchema, parse, validate } from 'graphql';

jest.mock('../server', () => ({
  __esModule: true,
  default: {
    query: jest.fn(),
    mutate: jest.fn(),
    subscribe: jest.fn(),
  },
}));

import serverService from '../server';
import { userManagementService } from '../userManagementService';

const mockQuery = serverService.query as jest.Mock;
const mockMutate = serverService.mutate as jest.Mock;

const SDL_PATH = path.resolve(__dirname, '../../../../backend/src/schema/schema.graphql');
const schema = buildSchema(`
  directive @aws_subscribe(mutations: [String!]!) on FIELD_DEFINITION
  directive @aws_cognito_user_pools(cognito_groups: [String]) on FIELD_DEFINITION | OBJECT
  directive @aws_iam on FIELD_DEFINITION | OBJECT
  directive @aws_api_key on FIELD_DEFINITION | OBJECT
  directive @aws_auth(cognito_groups: [String]) on FIELD_DEFINITION | OBJECT
  scalar AWSDateTime
  scalar AWSJSON
  scalar AWSEmail
  scalar AWSURL
  scalar AWSTimestamp
  ${fs.readFileSync(SDL_PATH, 'utf8')}
`);

function validationMessages(doc: string): string[] {
  return validate(schema, parse(doc)).map((e) => e.message);
}

describe('userManagementService organisations', () => {
  beforeEach(() => jest.clearAllMocks());
  afterEach(() => jest.restoreAllMocks());

  describe('listOrganizations', () => {
    it('selects enforcementMode and enforcementEffectiveAt', async () => {
      mockQuery.mockResolvedValue({ listOrganizations: [] });

      await userManagementService.listOrganizations();

      const doc = mockQuery.mock.calls[0][0] as string;
      expect(doc).toContain('enforcementMode');
      expect(doc).toContain('enforcementEffectiveAt');
    });

    it('selects trustedCrossAccountIds', async () => {
      mockQuery.mockResolvedValue({ listOrganizations: [] });

      await userManagementService.listOrganizations();

      expect(mockQuery.mock.calls[0][0]).toContain('trustedCrossAccountIds');
    });

    it('does not select the external id', async () => {
      mockQuery.mockResolvedValue({ listOrganizations: [] });

      await userManagementService.listOrganizations();

      expect(mockQuery.mock.calls[0][0]).not.toContain('externalId');
    });

    it('returns the override and cutoff on each organisation', async () => {
      const orgs = [
        {
          orgId: 'org-1',
          name: 'Acme',
          description: null,
          createdAt: '2026-01-01T00:00:00Z',
          enforcementMode: 'shadow',
          enforcementEffectiveAt: '2026-06-01T00:00:00Z',
        },
        {
          orgId: 'org-2',
          name: 'Beta',
          description: null,
          createdAt: '2026-01-02T00:00:00Z',
          enforcementMode: null,
          enforcementEffectiveAt: null,
        },
      ];
      mockQuery.mockResolvedValue({ listOrganizations: orgs });

      const result = await userManagementService.listOrganizations();

      expect(result).toEqual(orgs);
    });

    it('validates against the backend schema', async () => {
      mockQuery.mockResolvedValue({ listOrganizations: [] });
      await userManagementService.listOrganizations();

      expect(validationMessages(mockQuery.mock.calls[0][0])).toEqual([]);
    });
  });

  describe('setOrganizationEnforcementMode', () => {
    const updated = {
      orgId: 'org-1',
      name: 'Acme',
      description: null,
      createdAt: '2026-01-01T00:00:00Z',
      enforcementMode: 'strict',
      enforcementEffectiveAt: '2026-12-01T00:00:00Z',
    };

    it('sends the mutation with the org id and mode', async () => {
      mockMutate.mockResolvedValue({ setOrganizationEnforcementMode: updated });

      await userManagementService.setOrganizationEnforcementMode('org-1', 'strict');

      expect(mockMutate).toHaveBeenCalledTimes(1);
      expect(mockMutate).toHaveBeenCalledWith(
        expect.stringContaining('setOrganizationEnforcementMode'),
        { orgId: 'org-1', mode: 'strict' },
      );
    });

    it('sends a null mode to clear the override', async () => {
      mockMutate.mockResolvedValue({
        setOrganizationEnforcementMode: { ...updated, enforcementMode: null },
      });

      await userManagementService.setOrganizationEnforcementMode('org-1', null);

      expect(mockMutate.mock.calls[0][1]).toEqual({ orgId: 'org-1', mode: null });
    });

    it('returns the updated organisation', async () => {
      mockMutate.mockResolvedValue({ setOrganizationEnforcementMode: updated });

      const result = await userManagementService.setOrganizationEnforcementMode('org-1', 'strict');

      expect(result).toEqual(updated);
    });

    it('selects the mode and cutoff but not the external id', async () => {
      mockMutate.mockResolvedValue({ setOrganizationEnforcementMode: updated });

      await userManagementService.setOrganizationEnforcementMode('org-1', 'shadow');

      const doc = mockMutate.mock.calls[0][0] as string;
      expect(doc).toContain('enforcementMode');
      expect(doc).toContain('enforcementEffectiveAt');
      expect(doc).not.toContain('externalId');
    });

    it('validates against the backend schema', async () => {
      mockMutate.mockResolvedValue({ setOrganizationEnforcementMode: updated });
      await userManagementService.setOrganizationEnforcementMode('org-1', 'shadow');

      expect(validationMessages(mockMutate.mock.calls[0][0])).toEqual([]);
    });

    it('rethrows the server error so the caller can show it', async () => {
      jest.spyOn(console, 'error').mockImplementation(() => {});
      mockMutate.mockRejectedValue(new Error('Not authorized'));

      await expect(
        userManagementService.setOrganizationEnforcementMode('org-1', 'strict'),
      ).rejects.toThrow('Not authorized');
    });
  });

  describe('setOrganizationTrustedRoleArns', () => {
    const ARNS = [
      'arn:aws:iam::111111111111:role/citadel-access',
      'arn:aws:iam::222222222222:role/team/citadel-access',
    ];
    const updated = {
      orgId: 'org-1',
      name: 'Acme',
      description: null,
      createdAt: '2026-01-01T00:00:00Z',
      trustedCrossAccountRoleArns: ARNS,
      trustedCrossAccountIds: [],
    };

    it('sends the mutation with the org id and the role ARNs', async () => {
      mockMutate.mockResolvedValue({ setOrganizationTrustedRoleArns: updated });

      await userManagementService.setOrganizationTrustedRoleArns('org-1', ARNS);

      expect(mockMutate).toHaveBeenCalledTimes(1);
      expect(mockMutate).toHaveBeenCalledWith(
        expect.stringContaining('setOrganizationTrustedRoleArns'),
        { orgId: 'org-1', roleArns: ARNS },
      );
    });

    it('sends an empty list to clear the allowlist', async () => {
      mockMutate.mockResolvedValue({
        setOrganizationTrustedRoleArns: { ...updated, trustedCrossAccountRoleArns: [] },
      });

      await userManagementService.setOrganizationTrustedRoleArns('org-1', []);

      expect(mockMutate.mock.calls[0][1]).toEqual({ orgId: 'org-1', roleArns: [] });
    });

    it('returns the updated organisation', async () => {
      mockMutate.mockResolvedValue({ setOrganizationTrustedRoleArns: updated });

      const result = await userManagementService.setOrganizationTrustedRoleArns('org-1', ARNS);

      expect(result).toEqual(updated);
    });

    it('selects both lists but not the external id', async () => {
      mockMutate.mockResolvedValue({ setOrganizationTrustedRoleArns: updated });

      await userManagementService.setOrganizationTrustedRoleArns('org-1', []);

      const doc = mockMutate.mock.calls[0][0] as string;
      expect(doc).toContain('trustedCrossAccountRoleArns');
      expect(doc).toContain('trustedCrossAccountIds');
      expect(doc).not.toContain('externalId');
    });

    it('validates against the backend schema', async () => {
      mockMutate.mockResolvedValue({ setOrganizationTrustedRoleArns: updated });
      await userManagementService.setOrganizationTrustedRoleArns('org-1', []);

      expect(validationMessages(mockMutate.mock.calls[0][0])).toEqual([]);
    });

    it('rethrows the server error so the caller can show it', async () => {
      jest.spyOn(console, 'error').mockImplementation(() => {});
      mockMutate.mockRejectedValue(new Error('Not authorized'));

      await expect(
        userManagementService.setOrganizationTrustedRoleArns('org-1', []),
      ).rejects.toThrow('Not authorized');
    });

    it('no longer offers the retired account mutation', () => {
      expect(
        (userManagementService as unknown as Record<string, unknown>)
          .setOrganizationTrustedAccounts,
      ).toBeUndefined();
    });
  });

  describe('issueOrganizationExternalId', () => {
    const ID = 'Zk3-example-external-id-0123456789ab';

    it('queries organizationExternalId with the org id and returns the id', async () => {
      mockQuery.mockResolvedValue({ organizationExternalId: ID });

      const result = await userManagementService.issueOrganizationExternalId('org-1');

      expect(result).toBe(ID);
      expect(mockQuery.mock.calls[0][0]).toContain('organizationExternalId(orgId: $orgId)');
      expect(mockQuery.mock.calls[0][1]).toEqual({ orgId: 'org-1' });
    });

    it('validates against the backend schema', async () => {
      mockQuery.mockResolvedValue({ organizationExternalId: ID });
      await userManagementService.issueOrganizationExternalId('org-1');

      expect(validationMessages(mockQuery.mock.calls[0][0])).toEqual([]);
    });

    it('rejects when the server returns no id', async () => {
      jest.spyOn(console, 'error').mockImplementation(() => {});
      mockQuery.mockResolvedValue({ organizationExternalId: null });

      await expect(userManagementService.issueOrganizationExternalId('org-1')).rejects.toThrow(
        'No external id was returned',
      );
    });

    it('rethrows the server error so the caller can show it', async () => {
      jest.spyOn(console, 'error').mockImplementation(() => {});
      mockQuery.mockRejectedValue(new Error('Not authorized'));

      await expect(userManagementService.issueOrganizationExternalId('org-1')).rejects.toThrow(
        'Not authorized',
      );
    });

    it('never logs the id', async () => {
      const spies = [
        jest.spyOn(console, 'log').mockImplementation(() => {}),
        jest.spyOn(console, 'info').mockImplementation(() => {}),
        jest.spyOn(console, 'warn').mockImplementation(() => {}),
        jest.spyOn(console, 'error').mockImplementation(() => {}),
      ];
      mockQuery.mockResolvedValue({ organizationExternalId: ID });
      await userManagementService.issueOrganizationExternalId('org-1');
      mockQuery.mockResolvedValue({ organizationExternalId: null });
      await userManagementService
        .issueOrganizationExternalId('org-1')
        .catch(() => undefined);

      const logged = JSON.stringify(spies.flatMap((spy) => spy.mock.calls.map(String)));
      expect(logged).not.toContain(ID);
    });
  });

  describe('getOrganizationTrustPolicy', () => {
    const ID = 'Zk3-example-external-id-0123456789ab';
    const ROLE = 'arn:aws:iam::123456789012:role/DataStoreResolverRole';
    const policy = {
      orgId: 'org-1',
      externalId: ID,
      principals: [{ hop: 'datastore', roleArn: ROLE }],
      document: '{"Version":"2012-10-17"}',
    };

    it('queries organizationTrustPolicy with the org id and returns the policy', async () => {
      mockQuery.mockResolvedValue({ organizationTrustPolicy: policy });

      const result = await userManagementService.getOrganizationTrustPolicy('org-1');

      expect(result).toEqual(policy);
      expect(mockQuery.mock.calls[0][0]).toContain('organizationTrustPolicy(orgId: $orgId)');
      expect(mockQuery.mock.calls[0][1]).toEqual({ orgId: 'org-1' });
    });

    it('selects the principals and the document', async () => {
      mockQuery.mockResolvedValue({ organizationTrustPolicy: policy });
      await userManagementService.getOrganizationTrustPolicy('org-1');

      const doc = mockQuery.mock.calls[0][0] as string;
      expect(doc).toMatch(/principals\s*\{\s*hop\s+roleArn\s*\}/);
      expect(doc).toContain('document');
      expect(doc).toContain('externalId');
    });

    it('validates against the backend schema', async () => {
      mockQuery.mockResolvedValue({ organizationTrustPolicy: policy });
      await userManagementService.getOrganizationTrustPolicy('org-1');

      expect(validationMessages(mockQuery.mock.calls[0][0])).toEqual([]);
    });

    it('rejects when the server returns no policy', async () => {
      jest.spyOn(console, 'error').mockImplementation(() => {});
      mockQuery.mockResolvedValue({ organizationTrustPolicy: null });

      await expect(userManagementService.getOrganizationTrustPolicy('org-1')).rejects.toThrow(
        'No trust policy was returned',
      );
    });

    it('rejects a policy with no principals instead of showing an empty list', async () => {
      jest.spyOn(console, 'error').mockImplementation(() => {});
      mockQuery.mockResolvedValue({ organizationTrustPolicy: { ...policy, principals: [] } });

      await expect(userManagementService.getOrganizationTrustPolicy('org-1')).rejects.toThrow(
        'No trust policy was returned',
      );
    });

    it('rejects a policy with no document', async () => {
      jest.spyOn(console, 'error').mockImplementation(() => {});
      mockQuery.mockResolvedValue({ organizationTrustPolicy: { ...policy, document: '' } });

      await expect(userManagementService.getOrganizationTrustPolicy('org-1')).rejects.toThrow(
        'No trust policy was returned',
      );
    });

    it('rethrows the server error so the caller can show it', async () => {
      jest.spyOn(console, 'error').mockImplementation(() => {});
      mockQuery.mockRejectedValue(new Error('no execution role ARN is published for hop(s) datastore'));

      await expect(userManagementService.getOrganizationTrustPolicy('org-1')).rejects.toThrow(
        'no execution role ARN is published',
      );
    });

    it('never logs the id', async () => {
      const spies = [
        jest.spyOn(console, 'log').mockImplementation(() => {}),
        jest.spyOn(console, 'info').mockImplementation(() => {}),
        jest.spyOn(console, 'warn').mockImplementation(() => {}),
        jest.spyOn(console, 'error').mockImplementation(() => {}),
      ];
      mockQuery.mockResolvedValue({ organizationTrustPolicy: policy });
      await userManagementService.getOrganizationTrustPolicy('org-1');
      mockQuery.mockResolvedValue({ organizationTrustPolicy: null });
      await userManagementService.getOrganizationTrustPolicy('org-1').catch(() => undefined);

      const logged = JSON.stringify(spies.flatMap((spy) => spy.mock.calls.map(String)));
      expect(logged).not.toContain(ID);
    });
  });
});

/**
 * The dashboard's System Health card (CIT-849): ChartRow4 renders live data
 * through SystemHealthRows, and its source holds no constant that stands for a
 * health figure.
 */
import * as fs from 'fs';
import * as path from 'path';
import { render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';

jest.mock('../../hooks/usePlatformAlarms', () => ({ usePlatformAlarms: jest.fn() }));
jest.mock('../../contexts/OrganizationContext', () => ({ useOrganization: jest.fn() }));
jest.mock('../../services/server', () => ({
  __esModule: true,
  default: { getConfig: () => ({ appsyncRegion: 'us-east-1' }) },
}));

import { usePlatformAlarms } from '../../hooks/usePlatformAlarms';
import { useOrganization } from '../../contexts/OrganizationContext';
import ChartRow4 from '../dashboard/ChartRow4';

const sourcesOk = { agents: 'ok', workflows: 'ok', integrations: 'ok', dataStores: 'ok' } as const;

describe('ChartRow4 System Health card', () => {
  beforeEach(() => {
    (useOrganization as jest.Mock).mockReturnValue({ isAdmin: false });
    (usePlatformAlarms as jest.Mock).mockReturnValue({ status: 'loading', alarms: [], refresh: jest.fn() });
  });

  test('maps each list to its row (agents state, workflow status, integration status, data store status)', () => {
    render(
      <ChartRow4
        agents={[{ state: 'active' }, { state: 'inactive' }]}
        workflows={[{ status: 'PUBLISHED' }]}
        integrations={[{ status: 'CONNECTED' }, { status: 'CREATED' }, { status: 'CREATED' }]}
        dataStores={[{ status: 'CONNECTED' }, { status: 'CONNECTED' }, { status: 'ERROR' }, { status: 'ERROR' }]}
        sources={sourcesOk}
        onRetry={jest.fn()}
      />,
    );
    expect(screen.getByTestId('system-health-agents-value')).toHaveTextContent('1 of 2 active');
    expect(screen.getByTestId('system-health-workflows-value')).toHaveTextContent('1 of 1 published');
    expect(screen.getByTestId('system-health-integrations-value')).toHaveTextContent('1 of 3 connected');
    expect(screen.getByTestId('system-health-infrastructure-value')).toHaveTextContent('2 of 4 connected');
  });

  test('the card shows no percentage sign for any health figure', () => {
    render(
      <ChartRow4
        agents={[{ state: 'active' }]}
        workflows={[{ status: 'PUBLISHED' }]}
        integrations={[{ status: 'CONNECTED' }]}
        dataStores={[{ status: 'CONNECTED' }]}
        sources={sourcesOk}
        onRetry={jest.fn()}
      />,
    );
    const rows = ['overall', 'agents', 'workflows', 'integrations', 'infrastructure', 'security'];
    for (const id of rows) {
      expect(screen.getByTestId(`system-health-${id}-value`)).not.toHaveTextContent('%');
    }
  });

  test('a card with nothing loaded yet and nothing listed shows no figure', () => {
    render(
      <ChartRow4
        agents={[]}
        workflows={[]}
        integrations={[]}
        dataStores={[]}
        sources={{ agents: 'loading', workflows: 'loading', integrations: 'loading', dataStores: 'loading' }}
        onRetry={jest.fn()}
      />,
    );
    for (const id of ['agents', 'workflows', 'integrations', 'infrastructure']) {
      expect(screen.getByTestId(`system-health-${id}-value`)).not.toHaveTextContent(/\d/);
    }
  });
});

describe('ChartRow4 source', () => {
  const source = fs.readFileSync(path.resolve(__dirname, '..', 'dashboard', 'ChartRow4.tsx'), 'utf-8');
  const rows = fs.readFileSync(path.resolve(__dirname, '..', '..', 'components', 'SystemHealthRows.tsx'), 'utf-8');
  const readers = fs.readFileSync(path.resolve(__dirname, '..', '..', 'utils', 'systemHealth.ts'), 'utf-8');

  test.each([
    ['the weight of a component in the overall score', /\*\s*0\.(2|25|3)\b/],
    ['a security threshold taken from the integrations ratio', />=\s*95/],
    ['the badge scale of the overall score', /score\s*>=\s*(90|70|50)/],
    ['an invented extra item in a ratio', /\+\s*1\)\s*\|\|\s*1|connected\s*\+\s*1/],
    ['a percentage computed in the card', /healthPct|badgeLabel|Math\.round\(/],
    ['a security verdict computed from the integration count', /securityOk/],
  ])('no source of the card holds %s', (_name, pattern) => {
    expect(source).not.toMatch(pattern);
    expect(rows).not.toMatch(pattern);
    expect(readers).not.toMatch(pattern);
  });
});

/**
 * SystemHealthRows tests (CIT-849).
 *
 * Every row of the dashboard's System Health card shows a figure read from
 * live data (the entity lists the dashboard fetched, or the platform alarm
 * list for an administrator), or an honest state: loading, unavailable, empty,
 * or not available. No row renders a constant.
 */
import { render, screen, within, fireEvent } from '@testing-library/react';
import '@testing-library/jest-dom';

jest.mock('../../hooks/usePlatformAlarms', () => ({
  usePlatformAlarms: jest.fn(),
}));
jest.mock('../../contexts/OrganizationContext', () => ({
  useOrganization: jest.fn(),
}));
jest.mock('../../services/server', () => ({
  __esModule: true,
  default: { getConfig: () => ({ appsyncRegion: 'us-east-1' }) },
}));

import { usePlatformAlarms } from '../../hooks/usePlatformAlarms';
import { useOrganization } from '../../contexts/OrganizationContext';
import type { PlatformAlarm } from '../../services/platformAlarmsService';
import { SystemHealthRows } from '../SystemHealthRows';
import type { DashboardSources, HealthItem } from '../../utils/systemHealth';

const usePlatformAlarmsMock = usePlatformAlarms as jest.Mock;
const useOrganizationMock = useOrganization as jest.Mock;

const allOk: DashboardSources = { agents: 'ok', workflows: 'ok', integrations: 'ok', dataStores: 'ok' };

const alarm = (alarmName: string, state: PlatformAlarm['state'], subsystem: string | null): PlatformAlarm => ({
  alarmName,
  state,
  subsystem,
  category: subsystem ? 'slo' : 'dlq',
  queueDepth: null,
  reason: null,
});

const governanceOk = alarm('citadel-role-gate-mode-unresolved-dev', 'OK', 'governance');
const governanceAlarm = alarm('citadel-platform-admin-cross-org-write-dev', 'ALARM', 'governance');
const workflowOk = alarm('citadel-workflow-node-failure-dev', 'OK', 'workflow');
const apiOk = alarm('citadel-appsync-5xx-dev', 'OK', 'api');

interface Props {
  agents?: HealthItem[];
  workflows?: HealthItem[];
  integrations?: HealthItem[];
  dataStores?: HealthItem[];
  sources?: DashboardSources;
}

function renderRows(props: Props = {}, onRetry = jest.fn()) {
  render(
    <SystemHealthRows
      agents={props.agents ?? []}
      workflows={props.workflows ?? []}
      integrations={props.integrations ?? []}
      dataStores={props.dataStores ?? []}
      sources={props.sources ?? allOk}
      onRetry={onRetry}
    />,
  );
  return onRetry;
}

const value = (id: string) => screen.getByTestId(`system-health-${id}-value`);

describe('SystemHealthRows', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    useOrganizationMock.mockReturnValue({ isAdmin: false });
    usePlatformAlarmsMock.mockReturnValue({ status: 'loading', alarms: [], refresh: jest.fn() });
  });

  describe('Agents', () => {
    test('shows the active agents of the agents listed, not a computed percentage', () => {
      renderRows({
        agents: [{ state: 'active' }, { state: 'active' }, { state: 'inactive' }, { state: 'maintenance' }],
      });
      expect(value('agents')).toHaveTextContent('2 of 4 active');
      expect(within(value('agents')).queryByText(/%/)).toBeNull();
    });

    test('no agents is an empty state, not 0 percent', () => {
      renderRows({ agents: [] });
      expect(value('agents')).toHaveTextContent('No agents yet');
      expect(value('agents')).not.toHaveTextContent('%');
    });

    test('a failed list is Unavailable and does not show the last values', () => {
      renderRows({ agents: [{ state: 'active' }], sources: { ...allOk, agents: 'error' } });
      expect(value('agents')).toHaveTextContent('Unavailable');
      expect(value('agents')).not.toHaveTextContent('1 of 1');
    });

    test('a list still loading shows a skeleton and no number', () => {
      renderRows({ sources: { ...allOk, agents: 'loading' } });
      expect(within(value('agents')).getByTestId('system-health-agents-loading')).toBeInTheDocument();
      expect(value('agents')).not.toHaveTextContent(/\d/);
    });

    test('an empty row in the list is skipped, not counted', () => {
      renderRows({ agents: [null, { state: 'active' }] });
      expect(value('agents')).toHaveTextContent('1 of 1 active');
    });
  });

  describe('Workflows', () => {
    test('shows published workflows of the workflows listed (a draft is not 100 percent)', () => {
      renderRows({ workflows: [{ status: 'PUBLISHED' }, { status: 'DRAFT' }, { status: 'DRAFT' }] });
      expect(value('workflows')).toHaveTextContent('1 of 3 published');
    });

    test('no workflows is an empty state', () => {
      renderRows({ workflows: [] });
      expect(value('workflows')).toHaveTextContent('No workflows yet');
    });

    test('a failed list is Unavailable', () => {
      renderRows({ workflows: [{ status: 'PUBLISHED' }], sources: { ...allOk, workflows: 'error' } });
      expect(value('workflows')).toHaveTextContent('Unavailable');
    });
  });

  describe('Integrations', () => {
    test('shows connected integrations of those listed, without an invented extra one', () => {
      renderRows({
        integrations: [{ status: 'CONNECTED' }, { status: 'CONNECTED' }, { status: 'CONFIGURED' }, { status: 'CONNECTION_FAILED' }],
      });
      expect(value('integrations')).toHaveTextContent('2 of 4 connected');
      expect(value('integrations')).toHaveTextContent('1 failed');
    });

    test('every integration connected reads 1 of 1, which the old formula called 50 percent', () => {
      renderRows({ integrations: [{ status: 'CONNECTED' }] });
      expect(value('integrations')).toHaveTextContent('1 of 1 connected');
      expect(value('integrations')).not.toHaveTextContent('50');
    });

    test('no integrations is an empty state', () => {
      renderRows({ integrations: [] });
      expect(value('integrations')).toHaveTextContent('No integrations yet');
    });
  });

  describe('Infrastructure', () => {
    test('shows connected data stores of those listed and the stores in error', () => {
      renderRows({ dataStores: [{ status: 'CONNECTED' }, { status: 'ERROR' }, { status: 'CONNECTED' }] });
      expect(value('infrastructure')).toHaveTextContent('2 of 3 connected');
      expect(value('infrastructure')).toHaveTextContent('1 in error');
    });

    test('no data stores is an empty state, not 0 percent', () => {
      renderRows({ dataStores: [] });
      expect(value('infrastructure')).toHaveTextContent('No data stores yet');
    });

    test('a failed list is Unavailable', () => {
      renderRows({ dataStores: [{ status: 'CONNECTED' }], sources: { ...allOk, dataStores: 'error' } });
      expect(value('infrastructure')).toHaveTextContent('Unavailable');
    });
  });

  describe('Retry', () => {
    test('an Unavailable list row offers Retry, which reloads the lists', () => {
      const onRetry = renderRows({ sources: { ...allOk, agents: 'error' } });
      fireEvent.click(screen.getByRole('button', { name: 'Retry loading Agents' }));
      expect(onRetry).toHaveBeenCalledTimes(1);
    });
  });

  describe('Overall Health and Security Status for a non-admin (no alarm list)', () => {
    test('Overall Health is Not available, with no percentage and no badge', () => {
      renderRows({ agents: [{ state: 'active' }], workflows: [{ status: 'PUBLISHED' }], dataStores: [{ status: 'CONNECTED' }] });
      expect(value('overall')).toHaveTextContent('Not available');
      expect(value('overall')).not.toHaveTextContent('%');
      expect(screen.queryByText('Excellent')).toBeNull();
    });

    test('Security Status is Not available, never All Clear', () => {
      renderRows({ integrations: Array.from({ length: 30 }, () => ({ status: 'CONNECTED' })) });
      expect(value('security')).toHaveTextContent('Not available');
      expect(screen.queryByText('All Clear')).toBeNull();
    });

    test('the alarm query is not enabled and the Queues row stays hidden', () => {
      renderRows();
      expect(usePlatformAlarmsMock).toHaveBeenCalledWith({ enabled: false });
      expect(screen.queryByTestId('queue-health-row')).toBeNull();
    });
  });

  describe('Overall Health and Security Status for an administrator', () => {
    beforeEach(() => {
      useOrganizationMock.mockReturnValue({ isAdmin: true });
    });

    test('Overall Health counts the alarms that are OK of the alarms read', () => {
      usePlatformAlarmsMock.mockReturnValue({
        status: 'all-ok',
        alarms: [governanceOk, workflowOk, apiOk, alarm('citadel-registry-sync-dlq-dev', 'OK', null)],
        refresh: jest.fn(),
      });
      renderRows();
      expect(value('overall')).toHaveTextContent('4 of 4 alarms OK');
      expect(value('overall')).toHaveTextContent('Healthy');
    });

    test('an alarm in ALARM shows in Overall Health and in Security Status when it is governance', () => {
      usePlatformAlarmsMock.mockReturnValue({
        status: 'alarm',
        alarms: [governanceOk, governanceAlarm, workflowOk],
        refresh: jest.fn(),
      });
      renderRows();
      expect(value('overall')).toHaveTextContent('2 of 3 alarms OK');
      expect(value('overall')).toHaveTextContent('Alarm');
      expect(value('security')).toHaveTextContent('Warning');
      expect(value('security')).toHaveTextContent('1 of 2 alarms OK');
      expect(screen.queryByText('All Clear')).toBeNull();
    });

    test('an alarm in another subsystem does not turn Security Status to Warning', () => {
      usePlatformAlarmsMock.mockReturnValue({
        status: 'alarm',
        alarms: [governanceOk, alarm('citadel-workflow-node-failure-dev', 'ALARM', 'workflow')],
        refresh: jest.fn(),
      });
      renderRows();
      expect(value('security')).toHaveTextContent('All Clear');
      expect(value('overall')).toHaveTextContent('1 of 2 alarms OK');
    });

    test('governance alarms with no data are Not reporting, never All Clear', () => {
      usePlatformAlarmsMock.mockReturnValue({
        status: 'all-ok',
        alarms: [alarm('citadel-eval-drift-dev', 'INSUFFICIENT_DATA', 'governance')],
        refresh: jest.fn(),
      });
      renderRows();
      expect(value('security')).toHaveTextContent('Not reporting');
      expect(screen.queryByText('All Clear')).toBeNull();
    });

    test('Security Status is Not available when the platform lists no governance alarm', () => {
      usePlatformAlarmsMock.mockReturnValue({
        status: 'all-ok',
        alarms: [workflowOk, apiOk],
        refresh: jest.fn(),
      });
      renderRows();
      expect(value('security')).toHaveTextContent('Not available');
    });

    test('alarm monitoring not configured is Not available for both', () => {
      usePlatformAlarmsMock.mockReturnValue({ status: 'not-configured', alarms: [], refresh: jest.fn() });
      renderRows();
      expect(value('overall')).toHaveTextContent('Not available');
      expect(value('security')).toHaveTextContent('Not available');
    });

    test('while the alarm list loads both rows show a skeleton, no figure', () => {
      usePlatformAlarmsMock.mockReturnValue({ status: 'loading', alarms: [], refresh: jest.fn() });
      renderRows();
      expect(within(value('overall')).getByTestId('system-health-overall-loading')).toBeInTheDocument();
      expect(within(value('security')).getByTestId('system-health-security-loading')).toBeInTheDocument();
    });

    test('a rejected alarm query is Unavailable with Retry, which refreshes the alarms', () => {
      const refresh = jest.fn();
      usePlatformAlarmsMock.mockReturnValue({ status: 'unauthorised', alarms: [], refresh });
      renderRows();
      expect(value('overall')).toHaveTextContent('Unavailable');
      expect(value('security')).toHaveTextContent('Unavailable');
      fireEvent.click(screen.getByRole('button', { name: 'Retry loading Security Status' }));
      expect(refresh).toHaveBeenCalledTimes(1);
    });

    test('one alarm poll feeds the three alarm rows: the Queues row reads the same result and starts none', () => {
      usePlatformAlarmsMock.mockReturnValue({
        status: 'alarm',
        alarms: [alarm('citadel-registry-sync-dlq-dev', 'ALARM', null)],
        refresh: jest.fn(),
      });
      renderRows();
      const enabled = usePlatformAlarmsMock.mock.calls.filter(([options]) => options.enabled === true);
      const disabled = usePlatformAlarmsMock.mock.calls.filter(([options]) => options.enabled === false);
      // Per render: one enabled call (SystemHealthRows) and one disabled call (QueueHealthRow).
      expect(enabled.length).toBeGreaterThan(0);
      expect(disabled.length).toBe(enabled.length);
      expect(screen.getByTestId('queue-health-summary')).toHaveTextContent('1 queue needs attention');
    });
  });

  test('every row keeps its label', () => {
    renderRows();
    for (const label of ['Overall Health', 'Agents', 'Workflows', 'Integrations', 'Infrastructure', 'Security Status']) {
      expect(screen.getByText(label)).toBeInTheDocument();
    }
  });
});

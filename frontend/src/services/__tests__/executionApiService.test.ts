/**
 * executionApiService Tests
 * Tests for the execution GraphQL API service layer
 */

jest.mock('../server', () => ({
  __esModule: true,
  default: {
    query: jest.fn(),
    mutate: jest.fn(),
    subscribe: jest.fn(),
  },
}));

import serverService from '../server';
import { executionApiService } from '../executionApiService';

describe('executionApiService', () => {
  beforeEach(() => jest.clearAllMocks());

  describe('getExecution', () => {
    it('calls query with executionId and returns execution', async () => {
      const mockExecution = { executionId: 'exec-1', status: 'running' };
      (serverService.query as jest.Mock).mockResolvedValue({ getExecution: mockExecution });

      const result = await executionApiService.getExecution('exec-1');

      expect(serverService.query).toHaveBeenCalledWith(
        expect.stringContaining('getExecution'),
        { executionId: 'exec-1' }
      );
      expect(result).toEqual(mockExecution);
    });
  });

  describe('listExecutions', () => {
    it('calls query with workflowId and returns execution connection', async () => {
      const mockItems = [{ executionId: 'exec-1' }, { executionId: 'exec-2' }];
      (serverService.query as jest.Mock).mockResolvedValue({
        listExecutions: { items: mockItems, nextToken: null },
      });

      const result = await executionApiService.listExecutions('wf-1');

      expect(serverService.query).toHaveBeenCalledWith(
        expect.stringContaining('listExecutions'),
        { workflowId: 'wf-1' }
      );
      expect(result.items).toEqual(mockItems);
    });

    it('sends limit and nextToken only when given', async () => {
      (serverService.query as jest.Mock).mockResolvedValue({
        listExecutions: { items: [], nextToken: null },
      });

      await executionApiService.listExecutions('wf-1', { limit: 20, nextToken: 'tok-1' });

      expect(serverService.query).toHaveBeenCalledWith(
        expect.stringMatching(/\$limit: Int[\s\S]*\$nextToken: String/),
        { workflowId: 'wf-1', limit: 20, nextToken: 'tok-1' }
      );
    });
  });

  describe('startExecution', () => {
    it('calls mutate with workflowId and optional input', async () => {
      const mockExecution = { executionId: 'exec-new', status: 'pending', workflowId: 'wf-1' };
      (serverService.mutate as jest.Mock).mockResolvedValue({ startExecution: mockExecution });

      const inputPayload = JSON.stringify({ key: 'value' });
      const result = await executionApiService.startExecution('wf-1', inputPayload);

      expect(serverService.mutate).toHaveBeenCalledWith(
        expect.stringContaining('startExecution'),
        { workflowId: 'wf-1', input: inputPayload }
      );
      expect(result).toEqual(mockExecution);
    });

    it('calls mutate without input when not provided', async () => {
      const mockExecution = { executionId: 'exec-new', status: 'pending' };
      (serverService.mutate as jest.Mock).mockResolvedValue({ startExecution: mockExecution });

      const result = await executionApiService.startExecution('wf-1');

      expect(serverService.mutate).toHaveBeenCalledWith(
        expect.stringContaining('startExecution'),
        { workflowId: 'wf-1' }
      );
      expect(result).toEqual(mockExecution);
    });
  });

  describe('cancelExecution', () => {
    it('calls mutate with executionId and returns cancelled execution', async () => {
      const mockCancelled = { executionId: 'exec-1', status: 'cancelled' };
      (serverService.mutate as jest.Mock).mockResolvedValue({ cancelExecution: mockCancelled });

      const result = await executionApiService.cancelExecution('exec-1');

      expect(serverService.mutate).toHaveBeenCalledWith(
        expect.stringContaining('cancelExecution'),
        { executionId: 'exec-1' }
      );
      expect(result).toEqual(mockCancelled);
    });
  });

  describe('pauseExecution', () => {
    it('calls mutate with executionId and reason', async () => {
      const mockPaused = { executionId: 'exec-1', status: 'paused' };
      (serverService.mutate as jest.Mock).mockResolvedValue({ pauseExecution: mockPaused });

      const result = await executionApiService.pauseExecution('exec-1', 'Manual pause');

      expect(serverService.mutate).toHaveBeenCalledWith(
        expect.stringContaining('pauseExecution'),
        { executionId: 'exec-1', reason: 'Manual pause' }
      );
      expect(result).toEqual(mockPaused);
    });

    it('includes nodeId when provided', async () => {
      const mockPaused = { executionId: 'exec-1', status: 'paused' };
      (serverService.mutate as jest.Mock).mockResolvedValue({ pauseExecution: mockPaused });

      await executionApiService.pauseExecution('exec-1', 'Pause at node', 'node-5');

      expect(serverService.mutate).toHaveBeenCalledWith(
        expect.stringContaining('pauseExecution'),
        { executionId: 'exec-1', reason: 'Pause at node', nodeId: 'node-5' }
      );
    });
  });

  describe('approveExecution', () => {
    it('calls mutate with executionId and nodeId', async () => {
      const mockApproved = { executionId: 'exec-1', status: 'running' };
      (serverService.mutate as jest.Mock).mockResolvedValue({ approveExecution: mockApproved });

      const result = await executionApiService.approveExecution('exec-1', 'node-3');

      expect(serverService.mutate).toHaveBeenCalledWith(
        expect.stringContaining('approveExecution'),
        { executionId: 'exec-1', nodeId: 'node-3' }
      );
      expect(result).toEqual(mockApproved);
    });
  });

  describe('denyExecution', () => {
    it('calls mutate with executionId, nodeId, and reason', async () => {
      const mockDenied = { executionId: 'exec-1', status: 'failed' };
      (serverService.mutate as jest.Mock).mockResolvedValue({ denyExecution: mockDenied });

      const result = await executionApiService.denyExecution('exec-1', 'node-3', 'Not safe');

      expect(serverService.mutate).toHaveBeenCalledWith(
        expect.stringContaining('denyExecution'),
        { executionId: 'exec-1', nodeId: 'node-3', reason: 'Not safe' }
      );
      expect(result).toEqual(mockDenied);
    });
  });

  describe('listAwaitingApprovals', () => {
    it('calls query and returns execution connection', async () => {
      const mockItems = [{ executionId: 'exec-1', status: 'awaiting_approval' }];
      (serverService.query as jest.Mock).mockResolvedValue({
        listAwaitingApprovals: { items: mockItems, nextToken: null },
      });

      const result = await executionApiService.listAwaitingApprovals();

      expect(serverService.query).toHaveBeenCalledWith(
        expect.stringContaining('listAwaitingApprovals'),
        {}
      );
      expect(result.items).toEqual(mockItems);
    });

    it('passes limit and nextToken when provided', async () => {
      (serverService.query as jest.Mock).mockResolvedValue({
        listAwaitingApprovals: { items: [], nextToken: null },
      });

      await executionApiService.listAwaitingApprovals(10, 'tok-1');

      expect(serverService.query).toHaveBeenCalledWith(
        expect.stringContaining('listAwaitingApprovals'),
        { limit: 10, nextToken: 'tok-1' }
      );
    });
  });
});

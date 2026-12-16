/**
 * CostLink tests (CIT-845): the dashboard keeps one line that leads to the
 * Cost page, shown only where the cost API is configured (the old cost row was
 * hidden the same way).
 */
import { render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';
import { MemoryRouter } from 'react-router-dom';

jest.mock('../../../services/costService', () => ({
  costService: { isAvailable: jest.fn(), getSummary: jest.fn(), getSeries: jest.fn() },
}));

import { costService } from '../../../services/costService';
import CostLink from '../CostLink';

describe('CostLink', () => {
  beforeEach(() => jest.clearAllMocks());

  it('links to /cost when the cost API is configured', () => {
    (costService.isAvailable as jest.Mock).mockReturnValue(true);

    render(<MemoryRouter><CostLink /></MemoryRouter>);

    expect(screen.getByRole('link', { name: /cost/i })).toHaveAttribute('href', '/cost');
  });

  it('fetches no cost data itself', () => {
    (costService.isAvailable as jest.Mock).mockReturnValue(true);

    render(<MemoryRouter><CostLink /></MemoryRouter>);

    expect(costService.getSeries).not.toHaveBeenCalled();
    expect(costService.getSummary).not.toHaveBeenCalled();
  });

  it('renders nothing when the cost API is unconfigured', () => {
    (costService.isAvailable as jest.Mock).mockReturnValue(false);

    const { container } = render(<MemoryRouter><CostLink /></MemoryRouter>);

    expect(container).toBeEmptyDOMElement();
  });
});

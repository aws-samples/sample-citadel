import { render, screen, cleanup } from '@testing-library/react';
import '@testing-library/jest-dom';
import { CodeValidationNotice } from '../CodeValidationNotice';

describe('CodeValidationNotice (CIT-833)', () => {
  afterEach(cleanup);

  it('renders nothing when the record has no code validation (a tool)', () => {
    const { container } = render(<CodeValidationNotice validation={undefined} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('renders nothing when the validation is null', () => {
    const { container } = render(<CodeValidationNotice validation={null} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('says the code was not checked', () => {
    render(
      <CodeValidationNotice
        validation={{ state: 'NOT_CHECKED', findings: [], checkedAt: null }}
      />,
    );
    expect(screen.getByText(/code not checked/i)).toBeInTheDocument();
  });

  it('says the validator found nothing', () => {
    render(
      <CodeValidationNotice
        validation={{ state: 'PASSED', findings: [], checkedAt: '2026-12-16T11:00:00Z' }}
      />,
    );
    expect(screen.getByText(/no findings/i)).toBeInTheDocument();
  });

  it('lists every finding and counts them', () => {
    render(
      <CodeValidationNotice
        validation={{
          state: 'FINDINGS',
          findings: ["import of 'subprocess' is not allowed", 'use of eval is not allowed'],
          checkedAt: null,
        }}
      />,
    );
    expect(screen.getByText(/2 findings/i)).toBeInTheDocument();
    const items = screen.getAllByRole('listitem');
    expect(items).toHaveLength(2);
    expect(items[0]).toHaveTextContent("import of 'subprocess' is not allowed");
  });

  it('uses the singular for one finding', () => {
    render(
      <CodeValidationNotice
        validation={{ state: 'FINDINGS', findings: ['bad'], checkedAt: null }}
      />,
    );
    expect(screen.getByText(/1 finding\b/i)).toBeInTheDocument();
  });

  it('says the code changed after the check and shows no old finding', () => {
    render(
      <CodeValidationNotice
        validation={{ state: 'STALE', findings: ['old finding'], checkedAt: null }}
      />,
    );
    expect(screen.getByText(/changed since it was checked/i)).toBeInTheDocument();
    expect(screen.queryByText('old finding')).not.toBeInTheDocument();
  });

  it('renders a finding that contains markup as text, not as elements', () => {
    const hostile = '<img src=x onerror="alert(1)"><script>alert(2)</script><b>bold</b>';
    const { container } = render(
      <CodeValidationNotice
        validation={{ state: 'FINDINGS', findings: [hostile], checkedAt: null }}
      />,
    );
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('script')).toBeNull();
    expect(container.querySelector('b')).toBeNull();
    expect(screen.getByRole('listitem')).toHaveTextContent(hostile);
  });

  it('names its state in words, so colour is not the only signal', () => {
    render(
      <CodeValidationNotice
        validation={{ state: 'FINDINGS', findings: ['bad'], checkedAt: null }}
      />,
    );
    expect(screen.getByRole('note')).toHaveTextContent(/code validator/i);
  });
});

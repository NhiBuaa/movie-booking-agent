import { render, screen } from '@testing-library/react';
import type { ApiResponse } from '@platform/contracts';
import { describe, expect, it } from 'vitest';

function HarnessProbe() {
  return <button type="button">Customer Auth Ready</button>;
}

describe('customer-web vitest + RTL harness qualification', () => {
  it('renders React component in jsdom with jest-dom matchers and contracts alias', () => {
    render(<HarnessProbe />);
    const button = screen.getByRole('button', { name: 'Customer Auth Ready' });
    expect(button).toBeInTheDocument();

    const probe: ApiResponse<string> = {
      success: true,
      data: 'ok',
      timestamp: '2026-11-29T00:00:00.000Z',
    };
    expect(probe.data).toBe('ok');
  });
});

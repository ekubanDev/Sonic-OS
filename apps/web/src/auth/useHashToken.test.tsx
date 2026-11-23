import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { parseHashToken, useHashToken } from './useHashToken';

const T = 'A'.repeat(43);

function Probe() {
  return <span>{useHashToken() ?? 'none'}</span>;
}

describe('hash tokens', () => {
  it('parses only well-formed tokens', () => {
    expect(parseHashToken(`#token=${T}`)).toBe(T);
    expect(parseHashToken('#token=<script>')).toBeNull();
    expect(parseHashToken('')).toBeNull();
  });

  it('reads the token and strips it from the address bar', () => {
    window.history.replaceState(null, '', `/reset-password#token=${T}`);
    render(<Probe />);
    expect(screen.getByText(T)).toBeInTheDocument();
    expect(window.location.hash).toBe('');
    expect(window.location.pathname).toBe('/reset-password');
  });
});
